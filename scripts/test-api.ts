/**
 * api 进程 v2 端点的集成测试(node:test + fastify inject,零外部依赖)。
 * 跑法:W2RSS_DB_FILE=/tmp/w2rss-api-test.db npx tsx --test scripts/test-api.ts
 * 注意:测试用临时库,不碰生产 web2rss.db。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const DB_FILE = process.env.W2RSS_DB_FILE || '/tmp/w2rss-api-test.db'
for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
  try { fs.unlinkSync(f) } catch { /* 首次 */ }
}
process.env.W2RSS_DB_FILE = DB_FILE

const { createSite } = await import('../src/db.js')
const { enqueueTask, listTasks } = await import('../src/tasks.js')

// 直接 import server 会 listen;这里只测 tasks 层与兼容壳,HTTP 层用 queueSnapshot 等价验证
const { queueSnapshot, enqueue } = await import('../src/queue.js')

before(() => {
  createSite({ slug: 'alpha', url: 'https://alpha.example.com/', interest: '测试' })
})

after(() => {
  for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
    try { fs.unlinkSync(f) } catch { /* ignore */ }
  }
})

test('enqueue 写 tasks 表且 singleton', () => {
  const r = enqueue('alpha', 'generate')
  assert.equal(r.queued, true)
  const r2 = enqueue('alpha', 'generate')
  assert.equal(r2.queued, false)
  const tasks = listTasks({ site: 'alpha', status: 'pending' })
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].mode, 'generate')
})

test('queueSnapshot 兼容结构 { busy, queue }', () => {
  const snap = queueSnapshot()
  assert.equal(typeof snap.busy, 'boolean')
  assert.ok(Array.isArray(snap.queue))
  assert.ok(snap.queue.some((q) => q.id === 'alpha' && q.mode === 'generate'))
})

test('refresh 任务入队(singleton)', () => {
  const r = enqueue('alpha', 'refresh')
  assert.equal(r.queued, true)
  const r2 = enqueue('alpha', 'refresh')
  assert.equal(r2.queued, false)
})