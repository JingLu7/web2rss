/**
 * worker 进程单元测试(node:test,零依赖;runner 用临时站点验证)。
 * 跑法:W2RSS_DB_FILE=/tmp/w2rss-worker-test.db npx tsx --test scripts/test-worker.ts
 * 不真跑 dsh:用 startupSweep + claimTask + finishTask 的纯数据层验证。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const DB_FILE = process.env.W2RSS_DB_FILE || '/tmp/w2rss-worker-test.db'
for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
  try { fs.unlinkSync(f) } catch { /* 首次 */ }
}
process.env.W2RSS_DB_FILE = DB_FILE

const { createSite, getDb, patchSite } = await import('../src/db.js')
const { enqueueTask, claimTask, finishTask, listTasks } = await import('../src/tasks.js')
const { startupSweep } = await import('../src/worker.js')

before(() => {
  createSite({ slug: 'alpha', url: 'https://alpha.example.com/', interest: '测试' })
  createSite({ slug: 'beta', url: 'https://beta.example.com/', interest: '测试' })
})

after(() => {
  for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
    try { fs.unlinkSync(f) } catch { /* ignore */ }
  }
})

test('startupSweep:超龄 running 任务标 failed', () => {
  const d = getDb()
  // 造一个超龄 running 任务(started_at 在 3 小时前,generate 超时 120min+10min 宽限)
  enqueueTask('alpha', 'generate')
  const t = claimTask('agent')!
  const old = new Date(Date.now() - 3 * 3600_000).toISOString()
  d.prepare(`UPDATE tasks SET started_at = ? WHERE id = ?`).run(old, t.id)
  // 造一个 generating 站但无任务
  patchSite('beta', { status: 'generating' })

  const sweep = startupSweep()
  assert.ok(sweep.sweptTasks >= 1)
  assert.ok(sweep.sweptSites >= 1)
  const after = listTasks({ site: 'alpha' })
  assert.equal(after.find((x) => x.id === t.id)!.status, 'failed')
  const beta = d.prepare(`SELECT status FROM sites WHERE slug = ?`).get('beta') as any
  assert.equal(beta.status, 'failed')
})

test('startupSweep:未超龄 running 任务不动', () => {
  const d = getDb()
  d.exec(`UPDATE tasks SET status = 'ok' WHERE status IN ('running','pending')`)
  enqueueTask('alpha', 'refresh')
  const t = claimTask('refresh')!
  const sweep = startupSweep()
  const after = listTasks({ site: 'alpha' }).find((x) => x.id === t.id)!
  assert.equal(after.status, 'running')
  finishTask(t.id, { status: 'ok' })
})

test('claimTask 顺序:FIFO 按 id(同队列)', () => {
  const d = getDb()
  d.exec(`UPDATE tasks SET status = 'ok' WHERE status IN ('running','pending')`)
  enqueueTask('alpha', 'generate')
  enqueueTask('beta', 'generate')
  const t1 = claimTask('agent')!
  // agent 并发=1:t1 占满后第二个领不到;finish 后领 t2
  assert.equal(t1.slug, 'alpha')
  assert.equal(claimTask('agent'), null)
  finishTask(t1.id, { status: 'ok' })
  const t2 = claimTask('agent')!
  assert.ok(t2.id > t1.id)
  assert.equal(t2.slug, 'beta')
  finishTask(t2.id, { status: 'ok' })
})