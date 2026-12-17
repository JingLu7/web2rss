/**
 * 定时模块测试(node:test,临时库)。
 * 跑法:W2RSS_DB_FILE=/tmp/w2rss-sched-test.db npx tsx --test scripts/test-scheduler.ts
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const DB_FILE = process.env.W2RSS_DB_FILE || '/tmp/w2rss-sched-test.db'
for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
  try { fs.unlinkSync(f) } catch { /* 首次 */ }
}
process.env.W2RSS_DB_FILE = DB_FILE

const { createSite, getDb, patchSite } = await import('../src/db.js')
const { listTasks, claimTask, finishTask } = await import('../src/tasks.js')
const { scheduleDueSites, sweepAlerts, listOpenAlerts } = await import('../src/scheduler.js')

before(() => {
  createSite({ slug: 'due', url: 'https://due.example.com/', interest: 'x' })
  createSite({ slug: 'notdue', url: 'https://notdue.example.com/', interest: 'x' })
})

after(() => {
  for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
    try { fs.unlinkSync(f) } catch { /* ignore */ }
  }
})

function setSite(slug: string, patch: Record<string, any>) {
  const d = getDb()
  const sets = Object.keys(patch).map((k) => `${k} = ?`).join(', ')
  d.prepare(`UPDATE sites SET ${sets} WHERE slug = ?`).run(...Object.values(patch), slug)
}

test('scheduleDueSites:只入队到期站并推后 next_fetch_at', () => {
  patchSite('due', { status: 'ready' })
  patchSite('notdue', { status: 'ready' })
  // due 已过期,notdue 未到期
  setSite('due', { next_fetch_at: new Date(Date.now() - 3600_000).toISOString() })
  setSite('notdue', { next_fetch_at: new Date(Date.now() + 3600_000).toISOString() })

  const r = scheduleDueSites()
  assert.equal(r.enqueued, 1)
  const tasks = listTasks({ status: 'pending' })
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].slug, 'due')
  assert.equal(tasks[0].mode, 'refresh')
  // next_fetch_at 被推后
  const d = getDb()
  const due = d.prepare(`SELECT next_fetch_at FROM sites WHERE slug = ?`).get('due') as any
  assert.ok(Date.parse(due.next_fetch_at) > Date.now())
})

test('scheduleDueSites:singleton 不重复入队', () => {
  const r1 = scheduleDueSites()
  assert.equal(r1.enqueued, 0) // 已有 pending refresh
  const tasks = listTasks({ status: 'pending', site: 'due' })
  assert.equal(tasks.length, 1)
})

test('sweepAlerts:fail_count>=3 记告警,不重复', () => {
  setSite('due', { fail_count: 3, last_refresh_ok: 0 })
  const r1 = sweepAlerts()
  assert.ok(r1.newAlerts >= 1)
  const r2 = sweepAlerts()
  assert.equal(r2.newAlerts, 0) // 同站同 kind 不重复
  const alerts = listOpenAlerts()
  assert.ok(alerts.some((a) => a.kind === 'refresh_fail'))
})

// 02-task #1b:empty_feed 内容判据。
// 注意:empty_feed 候选条件本身是 last_refresh_ok=0 && fail_count>=2(执行书口径),
// 内容判据只在这个候选内放行「rss.xml 有 1+ 条目」的站。
// 「上次刷新成功但 rss 空条目」不可达(刷新成功必然产出 >=1 条,runRefresh 验证)。
// 本用例只覆盖「rss.xml 不存在 → countRssItems -1 → 无法确认仍告」分支:
// countRssItems 读的是真实 sites/ 目录(config.ROOT 硬编码,临时库不换目录),
// 不存在的 slug 必然 ENOENT → -1,正是要测的分支;有 rss 放行分支靠人工核验
// (china-vision/chuandong 不再误报)与第 3 组 feed_writes 同源化后覆盖。
test('sweepAlerts:empty_feed rss.xml 缺失仍告(无法确认不漏告)', () => {
  // 'due' 在 sites/ 下无目录(rss.xml 不存在),fail_count>=2 且 last_refresh_ok=0
  setSite('due', { fail_count: 2, last_refresh_ok: 0 })
  sweepAlerts()
  const open = listOpenAlerts().filter((a) => a.kind === 'empty_feed')
  assert.equal(open.length, 1, 'rss.xml 缺失应按无法确认告 empty_feed')
  assert.match(open[0].detail ?? '', /rss\.xml 无条目或不存在/)
})
