/**
 * tasks 表与 sites 刷新列的单元测试(node:test,零依赖)。
 * 跑法:W2RSS_DB_FILE=/tmp/w2rss-test.db npx tsx --test scripts/test-tasks.ts
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const DB_FILE = process.env.W2RSS_DB_FILE || '/tmp/w2rss-test.db'
for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
  try { fs.unlinkSync(f) } catch { /* 首次 */ }
}

// 环境变量必须在 import db 之前生效
process.env.W2RSS_DB_FILE = DB_FILE

const { createSite, getDb } = await import('../src/db.js')
const { enqueueTask, claimTask, finishTask, cancelTask, listTasks, taskCounts } = await import('../src/tasks.js')

before(() => {
  const d = getDb()
  createSite({ slug: 'alpha', url: 'https://alpha.example.com/', interest: '测试' })
  createSite({ slug: 'beta', url: 'https://beta.example.com/', interest: '测试' })
  createSite({ slug: 'gamma', url: 'https://gamma.example.com/', interest: '测试' })
})

after(() => {
  for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
    try { fs.unlinkSync(f) } catch { /* ignore */ }
  }
})

test('enqueueTask 入队后 listTasks 可见 pending', () => {
  const r = enqueueTask('alpha', 'refresh')
  assert.equal(r.queued, true)
  assert.ok(r.id > 0)
  const tasks = listTasks({ site: 'alpha' })
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].status, 'pending')
  assert.equal(tasks[0].mode, 'refresh')
})

test('singleton:同站同 mode 二次入队不重复', () => {
  const first = enqueueTask('alpha', 'refresh')
  const second = enqueueTask('alpha', 'refresh')
  assert.equal(second.queued, false)
  assert.equal(second.id, first.id)
  // 不同 mode 不受影响
  const other = enqueueTask('alpha', 'maintain')
  assert.equal(other.queued, true)
})

test('claimTask 认领后 running,同站不并发,跨站可认领', () => {
  const d = getDb()
  d.exec(`UPDATE tasks SET status = 'ok' WHERE status IN ('running','pending')`)
  enqueueTask('alpha', 'generate')
  const t = claimTask('agent')
  assert.ok(t)
  assert.equal(t.status, 'running')
  assert.equal(t.slug, 'alpha')
  assert.equal(t.attempts, 1)
  // alpha 已有 running:同站不再认领
  assert.equal(claimTask('agent'), null)
  // 别的站可以认领(agent 并发=1 但 alpha 占的是"同站"名额? 不,并发上限也是 1)
  // 修正:agent 并发=1,alpha running 时任何认领都返回 null
  enqueueTask('beta', 'generate')
  assert.equal(claimTask('agent'), null, 'agent 并发上限 1')
  finishTask(t.id, { status: 'ok' })
  // finish 后 beta 可认领
  const t2 = claimTask('agent')
  assert.ok(t2)
  assert.equal(t2.slug, 'beta')
  finishTask(t2.id, { status: 'ok' })
})

test('agent 队列并发上限 1', () => {
  const d = getDb()
  d.exec(`UPDATE tasks SET status = 'ok' WHERE status IN ('running','pending')`)
  enqueueTask('alpha', 'generate')
  enqueueTask('beta', 'generate')
  const t1 = claimTask('agent')
  assert.ok(t1)
  assert.equal(claimTask('agent'), null, 'agent 并发=1,第二个不应被认领')
  finishTask(t1.id, { status: 'ok' })
})

test('refresh 队列并发 16,与 agent 轨互不阻塞', () => {
  const d = getDb()
  d.exec(`UPDATE tasks SET status = 'ok' WHERE status IN ('running','pending')`)
  enqueueTask('alpha', 'refresh')
  enqueueTask('beta', 'refresh')
  const r1 = claimTask('refresh')
  assert.ok(r1)
  assert.equal(r1.queue, 'refresh')
  const r2 = claimTask('refresh')
  assert.ok(r2, 'refresh 并发 16,第二个不同站应能认领')
  // agent 轨独立:refresh 占用不影响 agent 认领(用未占用的 gamma 站,避免同站约束干扰)
  enqueueTask('gamma', 'generate')
  const a1 = claimTask('agent')
  assert.ok(a1, 'agent 轨独立于 refresh 轨')
  finishTask(r1.id, { status: 'ok' })
  finishTask(r2.id, { status: 'ok' })
  finishTask(a1.id, { status: 'ok' })
})

test('finishTask 落终态,幂等', () => {
  const d = getDb()
  d.exec(`UPDATE tasks SET status = 'ok' WHERE status IN ('running','pending')`)
  enqueueTask('beta', 'maintain')
  const t = claimTask('agent')!
  finishTask(t.id, { status: 'ok' })
  const done = listTasks({ site: t.slug }).find((x) => x.id === t.id)!
  assert.equal(done.status, 'ok')
  finishTask(t.id, { status: 'failed', error: 'x' })
  const done2 = listTasks({ site: t.slug }).find((x) => x.id === t.id)!
  assert.equal(done2.status, 'ok')
})

test('cancelTask 仅 pending 可撤', () => {
  const d = getDb()
  d.exec(`UPDATE tasks SET status = 'ok' WHERE status IN ('running','pending')`)
  const e = enqueueTask('beta', 'fulltext')
  assert.equal(cancelTask(e.id), true)
  assert.equal(cancelTask(e.id), false)
  enqueueTask('alpha', 'generate')
  const running = claimTask('agent')
  assert.ok(running)
  assert.equal(cancelTask(running.id), false)
  finishTask(running.id, { status: 'ok' })
})

test('sites 刷新列默认值', () => {
  const d = getDb()
  const r = d.prepare(`SELECT next_fetch_at, interval_minutes, fail_count, last_refresh_at, last_refresh_ok FROM sites WHERE slug = ?`).get('alpha') as any
  assert.equal(r.next_fetch_at, null)
  assert.equal(Number(r.interval_minutes), 720)
  assert.equal(Number(r.fail_count), 0)
  assert.equal(r.last_refresh_at, null)
  assert.equal(r.last_refresh_ok, null)
})

test('taskCounts 计数正确', () => {
  const c = taskCounts()
  assert.ok(c.pending >= 0 && c.running >= 0)
  assert.equal(typeof c.ok, 'number')
})

// ---------- 03-task 步骤 2.2(H1):同站不并发语义两条单测 ----------
// 钉死「同站 refresh running 挡同站 agent(rss.xml 互斥保护)但不挡别站(不是全局闸)」,
// 同时否定意见书的"全局闸"误判与讨论书的"收窄拆互斥"修法(深度研究书实测)。

test('H1:同站 refresh running 挡同站 agent 候选(rss.xml 互斥保护仍在)', () => {
  const d = getDb()
  d.exec(`UPDATE tasks SET status = 'ok' WHERE status IN ('running','pending')`)
  enqueueTask('alpha', 'refresh')
  const rr = claimTask('refresh')
  assert.ok(rr, 'refresh 应被认领')
  enqueueTask('alpha', 'generate')
  // alpha 有 refresh running:同站 generate 候选被 NOT EXISTS 挡(rss.xml 同站互斥)
  assert.equal(claimTask('agent'), null, '同站 refresh running 应挡同站 agent 候选')
  finishTask(rr.id, { status: 'ok' })
})

test('H1:同站 refresh running 不挡别站 agent 候选(不是全局闸)', () => {
  const d = getDb()
  d.exec(`UPDATE tasks SET status = 'ok' WHERE status IN ('running','pending')`)
  enqueueTask('alpha', 'refresh')
  const rr = claimTask('refresh')
  assert.ok(rr)
  enqueueTask('beta', 'generate')
  // alpha 的 refresh running 只挡 alpha;beta 的 agent 候选照常认领(NOT EXISTS 按 site_uid 匹配)
  const t = claimTask('agent')
  assert.ok(t, '别站 agent 候选应能认领(不是全局闸)')
  assert.equal(t.slug, 'beta')
  finishTask(t.id, { status: 'ok' })
  finishTask(rr.id, { status: 'ok' })
})