/**
 * 12-task B1 验收脚本(存活探测,防双 worker):隔离环境跑真实 pipeline/watchdog.mjs。
 * 跑法:cd web2rss && npx tsx scripts/test-12-b1.ts
 * 隔离手段:W2RSS_ROOT/W2RSS_DB_FILE 指临时目录、PIPELINE_ROOT 指临时目录
 * (watchdog.log/watchdog-last.json 都落临时目录),不碰生产库/生产日志;
 * restart-worker 的 spawn cwd 也在临时根(无 node_modules,spawn 即失败,
 * 不会真拉起 worker)。只读生产 api(8188)不受本脚本影响。
 *
 * 用例(执行书三节):
 *  1. 旧 worker 存活 + 心跳停 → 不拉第二个,记 worker-stale-alive(带存活 pid)
 *  2. 探测失败(pid 不存在)→ 照常拉起(fail-open),记 worker-dead
 *  3. pid 读不到(无 pid key)→ 照常拉起(现状不回归),记 worker-dead
 *  4. 心跳新鲜 → 无 worker 事件(回归:健康 worker 不被碰)
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const W2RSS_ROOT = path.resolve(HERE, '..')
const WATCHDOG = path.resolve(W2RSS_ROOT, '..', 'pipeline', 'watchdog.mjs')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'w2rss-12-b1-'))
const ISO_ROOT = path.join(TMP, 'w2rss')
const PIPELINE = path.join(TMP, 'pipeline')
fs.mkdirSync(path.join(ISO_ROOT, 'logs'), { recursive: true })
fs.mkdirSync(PIPELINE, { recursive: true })
const DB = path.join(ISO_ROOT, 'web2rss.db')
const WD_LOG = path.join(PIPELINE, 'watchdog.log')

// 临时库:worker_heartbeat 最小 schema(与 src/db.ts 同列名)
type DbSync = { prepare: (sql: string) => { run: (...a: unknown[]) => void; get: () => unknown; all: () => unknown[] }; exec: (sql: string) => void; close: () => void }
const { DatabaseSync } = (await import('node:sqlite')) as unknown as { DatabaseSync: new (p: string) => DbSync }
{
  const d = new DatabaseSync(DB)
  d.exec(`CREATE TABLE IF NOT EXISTS worker_heartbeat (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)`)
  d.close()
}

function setHeartbeat(vals: Record<string, string>) {
  const d = new DatabaseSync(DB)
  d.exec(`DELETE FROM worker_heartbeat`)
  for (const [k, v] of Object.entries(vals)) {
    d.prepare(`INSERT INTO worker_heartbeat(key, value, updated_at) VALUES (?, ?, ?)`).run(k, v, new Date().toISOString())
  }
  d.close()
}

async function runWatchdog(): Promise<any[]> {
  fs.writeFileSync(WD_LOG, '')
  const r = spawnSync(process.execPath, [WATCHDOG], {
    env: { ...process.env, PIPELINE_ROOT: PIPELINE, W2RSS_ROOT: ISO_ROOT },
    timeout: 60_000,
    encoding: 'utf8',
  })
  assert.equal(r.status, 0, `watchdog 退出码 ${r.status}: ${r.stderr}`)
  const lines = fs.readFileSync(WD_LOG, 'utf8').trim().split('\n').filter(Boolean)
  const snap = JSON.parse(lines.at(-1)!)
  return snap.events as Array<{ evt: string; detail: string }>
}

const evts = (events: Array<{ evt: string; detail?: string }>, name: string) => events.filter((e) => e.evt === name)
const detailOf = (events: Array<{ evt: string; detail?: string }>, name: string) =>
  evts(events, name)[0]?.detail ?? ''

after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* ignore */ }
})

test('用例1:旧 worker 存活 + 心跳停 → 不拉起,记 worker-stale-alive', async () => {
  // 造一个活着的「旧 worker」进程(sleep 60 占住 pid)
  const fake = spawn('sleep', ['60'])
  const stale = new Date(Date.now() - 10 * 60_000).toISOString() // 10min 前 > 2min 阈值
  setHeartbeat({ last_tick_at: stale, pid: String(fake.pid) })
  const events = await runWatchdog()
  assert.equal(evts(events, 'worker-stale-alive').length, 1, '应有 worker-stale-alive 事件')
  assert.ok(detailOf(events, 'worker-stale-alive').includes(`pid=${fake.pid}`), 'detail 应带存活 pid')
  assert.equal(evts(events, 'restart-worker').length, 0, '不应拉起(不拉第二个 worker)')
  assert.equal(evts(events, 'worker-dead').length, 0, '不应记 worker-dead')
  fake.kill('SIGKILL')
})

test('用例2:探测失败(pid 不存在)→ fail-open 照常拉起', async () => {
  const stale = new Date(Date.now() - 10 * 60_000).toISOString()
  setHeartbeat({ last_tick_at: stale, pid: '999999' }) // 不存在的 pid
  const events = await runWatchdog()
  assert.equal(evts(events, 'worker-dead').length, 1, '应记 worker-dead')
  assert.ok(detailOf(events, 'worker-dead').includes('探测已死'), 'detail 应说明探测已死')
  assert.equal(evts(events, 'restart-worker').length, 1, '应照常拉起(fail-open)')
  assert.equal(evts(events, 'worker-stale-alive').length, 0)
})

test('用例3:pid 读不到(无 pid key)→ 照常拉起(现状不回归)', async () => {
  const stale = new Date(Date.now() - 10 * 60_000).toISOString()
  setHeartbeat({ last_tick_at: stale }) // 无 pid key
  const events = await runWatchdog()
  assert.equal(evts(events, 'worker-dead').length, 1, '应记 worker-dead')
  assert.ok(detailOf(events, 'worker-dead').includes('pid 读不到'), 'detail 应说明 pid 读不到')
  assert.equal(evts(events, 'restart-worker').length, 1, '应照常拉起')
})

test('用例4:心跳新鲜 → 无 worker 事件(回归)', async () => {
  const fresh = new Date(Date.now() - 10_000).toISOString() // 10s 前 < 2min 阈值
  setHeartbeat({ last_tick_at: fresh, pid: String(process.pid) })
  const events = await runWatchdog()
  assert.equal(evts(events, 'worker-dead').length, 0, '心跳新鲜不应判死')
  assert.equal(evts(events, 'worker-stale-alive').length, 0)
  assert.equal(evts(events, 'restart-worker').length, 0, '不应拉起')
})
