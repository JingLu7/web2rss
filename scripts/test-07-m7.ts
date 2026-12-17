/**
 * M7 验收:refresh_fail 告警失败形态归类(2026-12-11 07-task 执行书第四节)。
 * 覆盖执行书验收:「sweepAlerts 触发的 refresh_fail 告警 detail 里带得上线索行;
 * 告警能区分『站点改版』与『站点下线』两类」。
 *
 * 归类语义在 classifyRefreshFailure(导出),这里测:
 *  1. 劫持/停放段 -> 归类「被劫持/停放/改用途」
 *  2. 解析 0 条段 -> 归类「站点可能改版」
 *  3. 网络/超时段 -> 归类「网络/超时」
 *  4. 无失败段/无日志 -> null(退回原文案,不漏告)
 *  5. sweepAlerts 集成:fail_count>=3 时告警 detail 带归类线索
 *
 * 跑法: cd web2rss && npx tsx --test scripts/test-07-m7.ts
 * (临时库 + 临时 sites 目录,不碰生产 sites/ 与 web2rss.db)
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const DB_FILE = process.env.W2RSS_DB_FILE || '/tmp/w2rss-m7-test.db'
for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
  try { fs.unlinkSync(f) } catch { /* 首次 */ }
}
process.env.W2RSS_DB_FILE = DB_FILE

const { createSite, getDb } = await import('../src/db.js')
const { sweepAlerts, listOpenAlerts, classifyRefreshFailure } = await import('../src/scheduler.js')

// 临时 sites 目录:classifyRefreshFailure 读 ROOT/sites/<slug>/refresh.log,
// ROOT 在 config.ts 是硬编码项目根,不能换;测试用生产 sites/ 下不存在的 slug
// 前缀 test-m7-* 造临时目录,after 清理,不碰真实站。
const SITES_TMP = path.join(ROOT, 'sites')
const created: string[] = []

function writeRefreshLog(slug: string, segment: string): void {
  const dir = path.join(SITES_TMP, slug)
  fs.mkdirSync(dir, { recursive: true })
  created.push(slug)
  fs.writeFileSync(path.join(dir, 'refresh.log'), segment)
}

before(() => {
  createSite({ slug: 'm7-hijack', url: 'https://hijack.example.com/', interest: 'x' })
  createSite({ slug: 'm7-revamp', url: 'https://revamp.example.com/', interest: 'x' })
  createSite({ slug: 'm7-network', url: 'https://net.example.com/', interest: 'x' })
  createSite({ slug: 'm7-nolog', url: 'https://nolog.example.com/', interest: 'x' })
})

after(() => {
  for (const slug of created) {
    try { fs.rmSync(path.join(SITES_TMP, slug), { recursive: true, force: true }) } catch { /* 已清 */ }
  }
  for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
    try { fs.unlinkSync(f) } catch { /* ignore */ }
  }
})

function setFail(slug: string, n: number) {
  const d = getDb()
  // sweepAlerts 只扫 status='ready' 的站(scheduler.ts 查询条件);测试站默认
  // queued,必须置 ready 才进得了告警扫描(与生产语义一致:ready 站才会刷新失败)
  d.prepare(`UPDATE sites SET status = 'ready', fail_count = ?, last_refresh_ok = 0 WHERE slug = ?`).run(n, slug)
}

// ---------- 归类语义 ----------

test('classifyRefreshFailure:劫持/停放段 -> 疑似被劫持', () => {
  writeRefreshLog('m7-hijack', [
    '=== refresh 1 2026-12-11T00:00:00.000Z (exit 1) ===',
    '--- stderr ---',
    '[m7-hijack] 判定: 域名仍处于伪装型博彩劫持/冒用状态, 无相关内容。',
    '  - 处置: 不伪造条目、不抓劫持页, 输出空数组; 建议上游标记该源失效/被劫持并替换。',
    '--- stdout ---',
    '[]',
  ].join('\n'))
  const r = classifyRefreshFailure('m7-hijack')
  assert.ok(r, '应归类出线索')
  assert.match(r!, /劫持|停放/)
})

test('classifyRefreshFailure:解析 0 条段 -> 疑似站点改版', () => {
  writeRefreshLog('m7-revamp', [
    '=== refresh 2 2026-12-11T00:00:00.000Z (exit 1) ===',
    '--- stderr ---',
    'm7-revamp: 过滤后共 0 条',
    'm7-revamp: fatal 未解析到任何相关条目',
    '--- stdout ---',
    '[]',
  ].join('\n'))
  const r = classifyRefreshFailure('m7-revamp')
  assert.ok(r)
  assert.match(r!, /改版|解析 0 条/)
})

test('classifyRefreshFailure:网络/超时段 -> 网络失败', () => {
  writeRefreshLog('m7-network', [
    '=== refresh 3 2026-12-11T00:00:00.000Z (exit 1) ===',
    '--- stderr ---',
    'm7-network: 抓取失败 https://net.example.com/a.html: The operation was aborted due to timeout',
    '--- stdout ---',
  ].join('\n'))
  const r = classifyRefreshFailure('m7-network')
  assert.ok(r)
  assert.match(r!, /网络|超时/)
})

test('classifyRefreshFailure:无日志/无失败段 -> null(退回原文案)', () => {
  assert.equal(classifyRefreshFailure('m7-nolog'), null, '无 refresh.log 应返回 null')
  // 有日志但最后一段是成功(exit 0):不归类
  writeRefreshLog('m7-nolog', [
    '=== refresh 4 2026-12-11T00:00:00.000Z (exit 0) ===',
    '--- stderr ---',
    '--- stdout ---',
    '[{"title":"x","url":"https://x/"}]',
  ].join('\n'))
  assert.equal(classifyRefreshFailure('m7-nolog'), null, '最后一段成功不应归类')
})

// ---------- sweepAlerts 集成:告警 detail 带归类线索 ----------

test('sweepAlerts:refresh_fail 告警 detail 带失败形态线索', () => {
  // m7-hijack 已写劫持段;fail_count>=3 触发
  setFail('m7-hijack', 3)
  const r = sweepAlerts()
  assert.ok(r.newAlerts >= 1)
  const alerts = listOpenAlerts().filter((a) => a.kind === 'refresh_fail')
  const hijack = alerts.find((a) => a.detail?.includes('m7-hijack'))
  assert.ok(hijack, '应有 m7-hijack 的 refresh_fail 告警')
  assert.match(hijack!.detail!, /连续失败 3 次/, '告警 detail 应保留原文案')
  assert.match(hijack!.detail!, /劫持|停放/, '告警 detail 应带归类线索(区分下线/劫持)')
})

test('sweepAlerts:无日志站告警退回原文案(不漏告)', () => {
  setFail('m7-nolog', 3)
  sweepAlerts()
  const alerts = listOpenAlerts().filter((a) => a.kind === 'refresh_fail')
  const nolog = alerts.find((a) => a.detail?.includes('m7-nolog'))
  assert.ok(nolog, '无日志站也应告(不漏告)')
  assert.match(nolog!.detail!, /连续失败 3 次/)
  assert.ok(!nolog!.detail!.includes(';'), '无日志时 detail 不应带归类线索(原文案不变)')
})
