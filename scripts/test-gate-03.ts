/**
 * 03-task 步骤 2.3(M6)verify 错峰闸门单测(node:test,临时库):
 *  - agent 轨空闲时 waitForAgentIdle 立即返回(不等)
 *  - agent 轨有 running 时等待,agent 让出后通过(等而不超时,无 30min 上限)
 * 跑法:cd web2rss && W2RSS_VERIFY_GATE_POLL_S=1 npx tsx --test scripts/test-gate-03.ts
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const DB_FILE = process.env.W2RSS_DB_FILE || '/tmp/w2rss-gate-03-test.db' // 2026-12-11 06-task 问题五#4:统一 env 兜底风格
for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
  try { fs.unlinkSync(f) } catch { /* 首次 */ }
}
process.env.W2RSS_DB_FILE = DB_FILE
process.env.W2RSS_VERIFY_GATE_POLL_S = '1' // 轮询 1s,测试不等 15s
// W2RSS_VERIFY_GATE_MAX_MIN 缺省 0 = 无限等(等而不超时)

const { createSite, getDb } = await import('../src/db.js')
const { enqueueTask, claimTask, finishTask } = await import('../src/tasks.js')
const { waitForAgentIdle } = await import('../src/worker.js')

before(() => {
  createSite({ slug: 'gate03', url: 'https://gate03.example.com/', interest: 'x' })
})
after(() => {
  for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
    try { fs.unlinkSync(f) } catch { /* ignore */ }
  }
})

test('M6:agent 轨空闲时 waitForAgentIdle 立即返回', async () => {
  const d = getDb()
  d.exec(`UPDATE tasks SET status = 'cancelled' WHERE status IN ('pending','running')`)
  const t0 = Date.now()
  await waitForAgentIdle('idle-test')
  assert.ok(Date.now() - t0 < 2000, 'agent 轨空闲应立即返回,不应等待')
})

test('M6:agent 轨有 running 时等待,agent 让出后通过(等而不超时)', async () => {
  const d = getDb()
  d.exec(`UPDATE tasks SET status = 'cancelled' WHERE status IN ('pending','running')`)
  // 造一条 agent running 任务占住 agent 轨
  enqueueTask('gate03', 'generate', {})
  const agentTask = claimTask('agent')!
  assert.ok(agentTask)
  // 后台:1.5s 后让出 agent 轨(模拟 agent 任务完成)
  const releaser = setTimeout(() => {
    finishTask(agentTask.id, { status: 'ok' })
  }, 1500)
  const t0 = Date.now()
  await waitForAgentIdle('busy-test')
  const elapsed = Date.now() - t0
  clearTimeout(releaser)
  // 等待语义:应等过 agent 占用的时间(>1s),agent 让出后通过
  assert.ok(elapsed >= 1000, `应等待 agent 让出(实际 ${elapsed}ms)`)
  assert.ok(elapsed < 10000, 'agent 让出后应及时通过,不应无限等(实际 elapsed ms)')
  // 收尾:确保 agent 任务已终态
  finishTask(agentTask.id, { status: 'ok' })
})
