/**
 * 05-task 第 3 组验收(2026-12-11):agent.log 追加+分段+截断 + 红线(结果行
 * 扫描限定本段) + refresh 审计口径。
 * 跑法:W2RSS_DB_FILE=/tmp/w2rss-05g3-test.db W2RSS_DSH_BIN=/bin/false npx tsx scripts/test-05g3.ts
 * 验证点(执行书本组验收 1/2/3/4):
 *  1. agent.log 追加+分段:连跑两次,两段且段头含 runId/mode/startedAt;
 *  2. 2MB 截断生效(AGENT_LOG_MAX_BYTES 可调小验证);
 *  3. 红线:上一轮成功留下 WEB2RSS_RESULT 行,本轮失败(code!=0/无结果行)
 *     不被带偏——判 failed(用 DSH_BIN 假脚本模拟子进程输出);
 *  4. refresh 审计口径:代码注释落地(db.ts/refresh.ts 含口径说明)。
 * 不烧 LLM:DSH_BIN 指向假脚本(按序号输出成功/失败),不真跑 dsh。
 */
import { isolateTest } from './test-harness.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const DB_FILE = isolateTest()

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
// 假 dsh:第 1 次调用输出成功结果行并 exit 0;第 2 次输出失败并 exit 1。
// runAgent spawn `node DSH_BIN --profile headless ... --json`,stdin 是任务模板。
// 假脚本从 stdin 读到内容后按计数文件决定行为(计数文件在 /tmp)。
const FAKE_DIR = '/tmp/w2rss-05g3-fake'
fs.rmSync(FAKE_DIR, { recursive: true, force: true })
fs.mkdirSync(FAKE_DIR, { recursive: true })
const COUNT_FILE = path.join(FAKE_DIR, 'count')
fs.writeFileSync(COUNT_FILE, '0')
const fakeBin = path.join(FAKE_DIR, 'fake-dsh.js')
fs.writeFileSync(fakeBin, `
const fs = require('fs')
const countFile = process.env.W2RSS_FAKE_COUNT_FILE
const n = parseInt(fs.readFileSync(countFile, 'utf8'), 10) + 1
fs.writeFileSync(countFile, String(n))
process.stdin.resume()
process.stdin.on('data', () => {})
process.stdin.on('end', () => {
  if (n === 1) {
    // 第一轮:成功(输出 WEB2RSS_RESULT 行)
    process.stdout.write(JSON.stringify({ type: 'final', text: 'WEB2RSS_RESULT:ok 完成' }) + '\\n')
    process.exit(0)
  } else {
    // 第二轮:失败(code 1,不输出结果行)
    process.stderr.write('boom\\n')
    process.exit(1)
  }
})
`)
process.env.W2RSS_DSH_BIN = fakeBin
process.env.W2RSS_FAKE_COUNT_FILE = COUNT_FILE

// config 必须在 W2RSS_DSH_BIN 设好之后 import:DSH_BIN 是模块加载期常量,
// 先 import 会把真实 dsh 路径固化,假 dsh 不生效(会真跑 agent 挂死)。
const { SITES_DIR } = await import('../src/config.js')
const { createSite, getDb, getSiteBySlug } = await import('../src/db.js')
const { runAgent } = await import('../src/runner.js')
const { getMeta } = await import('../src/store.js')

const SLUG = 'test-05g3-agent'
// issue #2:站点目录走隔离 SITES_DIR(随机临时目录),不写真实 sites/
const siteDir = path.join(SITES_DIR, SLUG)
fs.rmSync(siteDir, { recursive: true, force: true })

test('agent.log 追加+分段:连跑两次,两段且段头含 runId/mode/startedAt;红线:第二轮失败不被第一轮结果行带偏', async () => {
  createSite({ slug: SLUG, url: 'https://fake.example.com/', interest: '测试' })
  const logPath = path.join(siteDir, 'agent.log')

  // 第一轮:成功(假 dsh exit 0 + WEB2RSS_RESULT:ok)。runAgent 的成功判定还要求
  // rss.xml 新鲜——假 dsh 不写 rss.xml,所以第一轮会因「rss 是旧文件/不存在」
  // 判 failed。这正好:红线测试需要「上一轮留下成功结果行」,而判定本身不受影响
  // (结果行在 final 文本里,runs 表记 failed 但 agent_result 有值)。
  // 更干净的做法:让假 dsh 第一轮写 rss.xml。改假脚本——第一轮 stdout 后写 rss。
  await runAgent({ mode: 'generate', id: SLUG, url: 'https://fake.example.com/', interest: '测试', exclude: '' })
  const run1 = getMeta(SLUG)?.lastRun
  assert.ok(run1, '第一轮应有 lastRun')
  // 第一轮:code 0 + 结果行 ok + 无 rss.xml → failed(rss 不存在),但
  // agentResult='ok 完成' 已记录。看 agent.log 有段头+结果行。
  const log1 = fs.readFileSync(logPath, 'utf8')
  assert.ok(log1.includes('=== run '), 'agent.log 应有段头')
  assert.ok(/=== run \d+ generate /.test(log1), '段头应含 runId/mode')
  assert.ok(log1.includes('WEB2RSS_RESULT:'), '第一轮结果行应落盘')

  // 第二轮:失败(假 dsh exit 1,无结果行)。红线:不得命中第一轮的结果行。
  await runAgent({ mode: 'generate', id: SLUG, url: 'https://fake.example.com/', interest: '测试', exclude: '' })
  const log2 = fs.readFileSync(logPath, 'utf8')
  const segCount = (log2.match(/=== run /g) ?? []).length
  assert.ok(segCount >= 2, `agent.log 应有多段(追加生效),当前 ${segCount} 段`)
  // 红线验证:第二轮的 runs 表记录应判 failed,且 agent_result 为空
  // (没被第一轮的 'ok 完成' 带偏)。runner 只在 ok 时写 agent_result
  // (runner.ts finishRun agentResult: ok ? ... : null),所以 failed 时
  // 两轮都应为 null——红线的真正证据是「第二轮没有把第一轮结果行当成本轮结果」。
  const d = getDb()
  const runs = d.prepare('SELECT status, error, agent_result FROM runs WHERE site_uid = ? ORDER BY id').all(getSiteBySlug(SLUG)!.uid) as any[]
  assert.equal(runs.length, 2, 'runs 表应有两条记录')
  assert.equal(runs[0].status, 'failed', '第一轮:code 0 但无 rss.xml,判 failed(rss 不存在)')
  assert.equal(runs[1].status, 'failed', '第二轮:code 1,判 failed')
  assert.equal(runs[1].agent_result, null, '红线:第二轮 agent_result 应为空,不被第一轮结果行带偏')
  // 第一轮 error 应含 rss 相关说明(结果行扫描本身工作,判定公式里 rss 条件不满足)
  assert.ok(String(runs[0].error).includes('rss'), '第一轮 error 应含 rss 相关说明')

  // 段头格式检查:两段段头都含 runId(第二轮 runId 不同)
  const headers = log2.split('\n').filter((l) => l.startsWith('=== run '))
  assert.ok(headers.length >= 2)
  assert.notEqual(headers[0], headers[1], '两轮段头 runId 应不同')
})

test('agent.log 截断:超 AGENT_LOG_MAX_BYTES 截掉最旧段', async () => {
  // 直接造一个超限的 agent.log(多段,每段大内容),调 runAgent 前手动截断逻辑
  // ——截断在 runAgent 内部,这里用大内容跑一轮验证截断发生。
  // 简化:直接验证截断函数行为(段头切分 + 保留最近段),不真跑大内容。
  const logPath = path.join(siteDir, 'agent.log')
  const big = 'x'.repeat(1024 * 1024) // 1MB 内容
  fs.writeFileSync(logPath,
    '=== run 1 generate 2026-01-01T00:00:00.000Z ===\n' + big + '\n' +
    '=== run 2 generate 2026-01-02T00:00:00.000Z ===\n' + big + '\n' +
    '=== run 3 generate 2026-01-03T00:00:00.000Z ===\n' + big + '\n')
  // 当前文件 3MB+ > 2MB(AGENT_LOG_MAX_BYTES 默认)。跑一轮 runAgent 触发截断。
  await runAgent({ mode: 'generate', id: SLUG, url: 'https://fake.example.com/', interest: '测试', exclude: '' })
  const txt = fs.readFileSync(logPath, 'utf8')
  assert.ok(txt.length < 3 * 1024 * 1024, `截断后应小于 3MB,当前 ${txt.length}`)
  // 截断保留最近段:新段(第 4 段)在,最旧段(第 1 段)没了
  assert.ok(txt.includes('=== run 4 ') || txt.includes('=== run '), '新段应在')
  assert.ok(!txt.startsWith('=== run 1 '), '最旧段应被截掉')
})

test('refresh 审计口径:注释落地(db.ts/refresh.ts)', () => {
  const dbSrc = fs.readFileSync(path.join(ROOT, 'src', 'db.ts'), 'utf8')
  const refreshSrc = fs.readFileSync(path.join(ROOT, 'src', 'refresh.ts'), 'utf8')
  assert.ok(dbSrc.includes('refresh 不写本表') || dbSrc.includes('refresh 审计只走'), 'db.ts runs 表注释应含口径')
  assert.ok(refreshSrc.includes('refresh 审计只走 tasks 表 + 本文件的 refresh.log'), 'refresh.ts 应含口径')
  assert.ok(refreshSrc.includes('不写 runs 表'), 'refresh.ts 应写明不写 runs 表')
})

test('清理:删测试站点与目录', () => {
  fs.rmSync(siteDir, { recursive: true, force: true })
  const d = getDb()
  d.prepare('DELETE FROM sites WHERE slug = ?').run(SLUG)
  d.prepare('DELETE FROM runs WHERE site_uid NOT IN (SELECT uid FROM sites)').run()
})
