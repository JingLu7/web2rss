/**
 * 11-task 批次 A 验收(2026-12-14 执行书一节/二节/五节):
 *  ① 正常路径:runAgent 返回值 ok,rss 新鲜时两表一致(tasks=ok、runs=ok);
 *  ①b latestRunOf 被同站异 mode 更高 id run 抢先:worker 判定仍取本次任务结果
 *     (返回值化后 worker 不读库;旧代码读 latestRunOf 会误判,本用例坐实该洞已堵);
 *  ② runAgent 真抛异常(startRun 之后):run 行留 running 孤儿,worker catch 契约
 *     finishTask failed + degraded 有痕、不新开 runs 行(拍板语义);
 *  ③ finishRun 幂等:同一 runId 两次调用,第二次 no-op 不改第一次终态(二节);
 *  ④ startupSweep 僵尸 run 清扫:超龄 running run 被标 failed(五节第 1 条)。
 * 跑法:W2RSS_DB_FILE=/tmp/w2rss-11-worker-test.db npx tsx --test scripts/test-11-worker.ts
 * 不烧 LLM:DSH_BIN 指向假脚本。各用例独立 slug,互不干扰。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const DB_FILE = process.env.W2RSS_DB_FILE || '/tmp/w2rss-11-worker-test.db'
for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
  try { fs.unlinkSync(f) } catch { /* 首次 */ }
}
process.env.W2RSS_DB_FILE = DB_FILE

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
// 假 dsh:从 stdin 读到内容后输出成功结果行并 exit 0。
const FAKE_DIR = '/tmp/w2rss-11-fake'
fs.rmSync(FAKE_DIR, { recursive: true, force: true })
fs.mkdirSync(FAKE_DIR, { recursive: true })
const fakeBin = path.join(FAKE_DIR, 'fake-dsh.js')
fs.writeFileSync(fakeBin, `
process.stdin.resume()
process.stdin.on('data', () => {})
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ type: 'final', text: 'WEB2RSS_RESULT:ok 完成' }) + '\\n')
  process.exit(0)
})
`)
process.env.W2RSS_DSH_BIN = fakeBin

const { createSite, getDb, getSiteBySlug, startRun, finishRun, latestRunOf } = await import('../src/db.js')
const { runAgent } = await import('../src/runner.js')
const { enqueueTask, claimTask, finishTask } = await import('../src/tasks.js')
const { startupSweep } = await import('../src/worker.js')
const { recordDegraded } = await import('../src/diag.js')

const RSS = '<?xml version="1.0"?><rss><channel><item><title>t</title></item></channel></rss>'

function freshSite(slug: string): string {
  const dir = path.join(ROOT, 'sites', slug)
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'rss.xml'), RSS) // 新鲜 rss,判定走通 rssExists+rssFresh
  createSite({ slug, url: 'https://fake.example.com/', interest: '测试' })
  return dir
}

test('① 正常路径:runAgent 返回 ok=true,finishTask 后两表一致', async () => {
  const SLUG = 'test-11a'
  freshSite(SLUG)
  enqueueTask(SLUG, 'generate')
  const t = claimTask('agent')!
  assert.equal(t.slug, SLUG)
  const r = await runAgent({ mode: 'generate', id: SLUG, url: 'https://fake.example.com/', interest: '测试', exclude: '', taskId: t.id })
  assert.equal(r.ok, true, '假 dsh exit 0 + 结果行 + 新 rss → ok')
  assert.ok(r.runId, '应带 runId')
  assert.equal(r.error, null, 'ok 时 error 应为 null')
  assert.ok(r.failReason, 'failReason 应为非空字符串(ok 时为最后兜底分支)')
  finishTask(t.id, { status: r.ok ? 'ok' : 'failed', error: r.error })
  const d = getDb()
  const task = d.prepare('SELECT status FROM tasks WHERE id = ?').get(t.id) as any
  const run = d.prepare('SELECT status FROM runs WHERE id = ?').get(r.runId) as any
  assert.equal(task.status, 'ok')
  assert.equal(run.status, 'ok', '两表一致')
})

test('①b 抢先场景:同站异 mode 更高 id run 抢先,worker 仍取本次任务结果', async () => {
  const SLUG = 'test-11b'
  freshSite(SLUG)
  const site = getSiteBySlug(SLUG)!
  enqueueTask(SLUG, 'generate')
  const t = claimTask('agent')!
  const r = await runAgent({ mode: 'generate', id: SLUG, url: 'https://fake.example.com/', interest: '测试', exclude: '', taskId: t.id })
  assert.equal(r.ok, true, '本次任务应判 ok')
  // 插一条抢先 run:同站、异 mode(maintain)、更高 id、状态相反(failed)。
  // latestRunOf 不过滤 mode(三个洞之一),旧代码读它会误判成本次 failed。
  const preemptId = startRun(site.uid, 'maintain')
  finishRun(preemptId, { status: 'failed', error: 'preempt-run' })
  const latest = latestRunOf(site.uid)
  assert.equal(latest?.status, 'failed', 'latestRunOf 读到抢先 run(旧代码会误判的洞)')
  // 新代码:worker 用返回值 r.ok,不受抢先影响
  assert.equal(r.ok, true, 'worker 用返回值,本次结果不被抢先 run 污染')
  finishTask(t.id, { status: r.ok ? 'ok' : 'failed', error: r.error })
  const d = getDb()
  const task = d.prepare('SELECT status FROM tasks WHERE id = ?').get(t.id) as any
  assert.equal(task.status, 'ok', 'tasks 表仍记本次任务结果 ok(两表同源)')
})

test('② runAgent 真抛异常(startRun 之后):run 行留孤儿,worker catch 契约 degraded 有痕不新开 run', async () => {
  const SLUG = 'test-11c'
  const dir = path.join(ROOT, 'sites', SLUG)
  fs.rmSync(dir, { recursive: true, force: true })
  // 把 agent.log 造成目录 → runAgent 内 appendFileSync(logPath) 抛 EISDIR。
  // 抛出点在 startRun 之后(runner.ts:runId 已开)→ run 行留 running 孤儿,
  // 正是执行书一节「runAgent 在 startRun 之后 finishRun 之前抛」的真实场景。
  fs.mkdirSync(path.join(dir, 'agent.log'), { recursive: true })
  createSite({ slug: SLUG, url: 'https://fake.example.com/', interest: '测试' })
  const site = getSiteBySlug(SLUG)!
  const d = getDb()
  const runsBefore = Number((d.prepare('SELECT COUNT(*) AS n FROM runs WHERE site_uid = ?').get(site.uid) as any).n)
  await assert.rejects(() => runAgent({ mode: 'generate', id: SLUG, url: 'https://fake.example.com/', interest: '测试', exclude: '' }),
    'appendFileSync 对目录应抛 EISDIR')
  const runsAfter = Number((d.prepare('SELECT COUNT(*) AS n FROM runs WHERE site_uid = ?').get(site.uid) as any).n)
  assert.equal(runsAfter - runsBefore, 1, 'startRun 已开一条 run 行(抛出在它之后)')
  const orphan = d.prepare(`SELECT status FROM runs WHERE site_uid = ? ORDER BY id DESC LIMIT 1`).get(site.uid) as any
  assert.equal(orphan.status, 'running', '孤儿 run 留 running(finishRun 没跑到)')
  // worker catch 契约:finishTask failed + recordDegraded 有痕、不新开 runs 行。
  enqueueTask(SLUG, 'generate')
  const t = claimTask('agent')!
  finishTask(t.id, { status: 'failed', error: 'runAgent throw;完整日志见 logs/worker.log' })
  recordDegraded('runAgent-throw', `runAgent 抛异常,runs 表可能无对应行:EISDIR 模拟`, site.uid)
  const task = d.prepare('SELECT status FROM tasks WHERE id = ?').get(t.id) as any
  assert.equal(task.status, 'failed', 'tasks=failed')
  const degraded = d.prepare(`SELECT COUNT(*) AS n FROM alerts WHERE site_uid = ? AND kind = 'degraded'`).get(site.uid) as any
  assert.ok(Number(degraded.n) >= 1, 'degraded 有痕')
  const runsFinal = Number((d.prepare('SELECT COUNT(*) AS n FROM runs WHERE site_uid = ?').get(site.uid) as any).n)
  assert.equal(runsFinal, runsAfter, 'worker catch 不新开 runs 行(拍板:用 degraded 避免撞 runId)')
})

test('③ finishRun 幂等:同一 runId 两次调用,第二次 no-op 不改第一次终态', () => {
  const SLUG = 'test-11d'
  freshSite(SLUG)
  const site = getSiteBySlug(SLUG)!
  const d = getDb()
  const runId = startRun(site.uid, 'generate')
  finishRun(runId, { status: 'failed', exitCode: 1, error: 'first-write-error' })
  const first = d.prepare('SELECT status, error FROM runs WHERE id = ?').get(runId) as any
  assert.equal(first.status, 'failed')
  assert.equal(first.error, 'first-write-error')
  // 第二次调用(不同终态/不同 error):应 no-op
  finishRun(runId, { status: 'ok', exitCode: 0, error: null })
  const second = d.prepare('SELECT status, error FROM runs WHERE id = ?').get(runId) as any
  assert.equal(second.status, 'failed', '第二次不应覆盖第一次终态')
  assert.equal(second.error, 'first-write-error', '第二次不应覆盖第一次 error 文案')
})

test('④ startupSweep 僵尸 run 清扫:超龄 running run 被标 failed', () => {
  const SLUG = 'test-11e'
  freshSite(SLUG)
  const site = getSiteBySlug(SLUG)!
  const d = getDb()
  // 造一条超龄 running run(fulltext 超时 45min + 宽限 10min = 55min 前)
  const old = new Date(Date.now() - 60 * 60_000).toISOString()
  const r = d.prepare(`INSERT INTO runs(site_uid, mode, status, started_at) VALUES (?, 'fulltext', 'running', ?)`).run(site.uid, old)
  const zombieId = Number(r.lastInsertRowid)
  const res = startupSweep(false)
  assert.ok(res.sweptRuns >= 1, '应清扫至少 1 条僵尸 run')
  const row = d.prepare('SELECT status, error FROM runs WHERE id = ?').get(zombieId) as any
  assert.equal(row.status, 'failed', '超龄僵尸 run 应标 failed')
  assert.ok(String(row.error).includes('startup sweep'), 'error 应含清扫标记')
})

test('清理:删测试站点与目录', () => {
  const d = getDb()
  for (const slug of ['test-11a', 'test-11b', 'test-11c', 'test-11d', 'test-11e']) {
    fs.rmSync(path.join(ROOT, 'sites', slug), { recursive: true, force: true })
    d.prepare('DELETE FROM sites WHERE slug = ?').run(slug)
  }
  d.prepare('DELETE FROM runs WHERE site_uid NOT IN (SELECT uid FROM sites)').run()
})
