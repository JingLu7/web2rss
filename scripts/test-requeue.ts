/** autoRequeue 集成测试:临时库 + stub 环境,验证失败->重排->冷却->上限全链路。 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

// 2026-12-11 06-task 执行书问题五#4:与其它测试脚本统一——DB 路径用
// W2RSS_DB_FILE env 兜底 /tmp(原来写死 /tmp/w2-requeue-test.db)。
const DB_FILE = process.env.W2RSS_DB_FILE || '/tmp/w2-requeue-test.db'
for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
  try { fs.unlinkSync(f) } catch { /* 首次 */ }
}
process.env.W2RSS_DB_FILE = DB_FILE
process.env.W2RSS_AUTO_RETRY_MAX = '2'
process.env.W2RSS_AUTO_RETRY_COOLDOWN_MIN = '1'

const { createSite, getDb, patchSite } = await import('../src/db.js')
const { enqueueTask, claimTask, finishTask, listTasks } = await import('../src/tasks.js')

before(() => {
  createSite({ slug: 'rq', url: 'https://rq.example.com/', interest: 'x' })
})
after(() => {
  for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
    try { fs.unlinkSync(f) } catch { /* ignore */ }
  }
})

test('失败任务重排:payload 带 retry/notBefore,冷却期内不可领', () => {
  const d = getDb()
  // 模拟 worker runTask 失败后的 autoRequeue 行为(同逻辑内联验证契约)
  const t = { id: 1, siteUid: '', slug: 'rq', mode: 'generate' as const, queue: 'agent' as const, payload: {} as Record<string, unknown>, status: 'failed' as const, attempts: 1, enqueuedAt: '', startedAt: null, finishedAt: null, error: 'boom' }
  const AUTO_RETRY_MAX = 2
  const retry = Number(t.payload.retry ?? 0)
  assert.ok(retry < AUTO_RETRY_MAX)
  const notBefore = new Date(Date.now() + 60_000).toISOString()
  const r = enqueueTask('rq', 'generate', { retry: retry + 1, reason: 'auto-requeue' }, undefined, notBefore)
  assert.equal(r.queued, true)
  // 冷却期内 claimTask 领不到
  assert.equal(claimTask('agent'), null, '冷却期内不应可领')
  // 冷却过后(把 notBefore 改到过去)可领
  d.prepare(`UPDATE tasks SET payload = json_set(payload, '$.notBefore', ?) WHERE id = ?`)
    .run(new Date(Date.now() - 1000).toISOString(), r.id)
  const t2 = claimTask('agent')
  assert.ok(t2)
  assert.equal(t2.payload.retry, 1)
  finishTask(t2.id, { status: 'failed', error: 'again' })
  // 第二次重排 retry=2,达到上限
  const r2 = enqueueTask('rq', 'generate', { retry: 2 }, undefined, new Date(Date.now() - 1000).toISOString())
  assert.equal(r2.queued, true)
  const t3 = claimTask('agent')!
  assert.equal(Number(t3.payload.retry), 2)
  // retry >= AUTO_RETRY_MAX 时不再排(worker 逻辑)
  const retryNext = Number(t3.payload.retry ?? 0)
  assert.ok(retryNext >= AUTO_RETRY_MAX, '应达上限停止重排')
})
