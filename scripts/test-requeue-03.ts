/**
 * 03-task 第 1 组验收单测(node:test,临时库):
 *  - 步骤 1.1:verify running 不被 sweepStaleTasks 误标 failed(跳过 verify)
 *  - 步骤 1.2:attempts 预算载体——认领两次 attempts=2;预算到顶拒绝重排
 *  - 步骤 1.3:sweepStaleTasks 标 failed 后接 autoRequeue(出现重排 pending)
 *  - 步骤 1.4:startupSweep(启动)未超龄 running 记 degraded 留痕
 *  - 步骤 1.5:autoRequeue 被 singleton 挡掉记 degraded 留痕
 * 跑法:cd web2rss && npx tsx --test scripts/test-requeue-03.ts
 */
import { isolateTest } from './test-harness.js'
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

const DB_FILE = isolateTest()
process.env.W2RSS_AUTO_RETRY_MAX = '2'
// config.ts 在模块加载期读 env,必须在 import 前设置

const { createSite, getDb } = await import('../src/db.js')
const { enqueueTask, claimTask, finishTask, listTasks } = await import('../src/tasks.js')
const { sweepStaleTasks } = await import('../src/scheduler.js')
const { startupSweep, autoRequeue } = await import('../src/worker.js')
const { SITES_DIR } = await import('../src/config.js')
const { registerAgentProc } = await import('../src/agent-proc.js')

const SWEEP_SITE = 'test-03-sweep'

before(() => {
  createSite({ slug: SWEEP_SITE, url: 'https://sweep03.example.com/', interest: 'x' })
  createSite({ slug: 'singleton03', url: 'https://singleton03.example.com/', interest: 'x' })
})

after(() => {
  // issue #2:站点目录已在隔离 SITES_DIR 下,退出时随临时目录整体清理;
  // 这里只删测试站目录本身(保持与原逻辑一致,幂等)。
  try { fs.rmSync(path.join(SITES_DIR, SWEEP_SITE), { recursive: true, force: true }) } catch { /* ignore */ }
})

function setSiteStatus(slug: string, status: string) {
  getDb().prepare(`UPDATE sites SET status = ? WHERE slug = ?`).run(status, slug)
}

// ---------- 步骤 1.1:verify running 不被误标 ----------

test('步骤1.1:sweepStaleTasks 跳过 verify,running verify 不被误标 failed', () => {
  const d = getDb()
  d.exec(`UPDATE tasks SET status = 'cancelled' WHERE status IN ('pending','running')`)
  // 造一条 verify running 任务(site_uid NULL,slug 空串——verify 入队语义)
  const r = enqueueTask('', 'verify', { taskId: 'verify-03-test' })
  assert.equal(r.queued, true)
  const t = claimTask('verify')!
  assert.equal(t.mode, 'verify')
  assert.equal(t.status, 'running')
  // verify 不写 agent.log(sites/agent.log 不存在),旧代码会 idleMs=Infinity 误标 failed
  const res = sweepStaleTasks()
  assert.equal(res.swept, 0, 'verify 不应被 sweepStaleTasks 标 failed')
  const after = listTasks().find((x) => x.id === t.id)!
  assert.equal(after.status, 'running', 'verify running 应保持 running')
  finishTask(t.id, { status: 'ok' })
})

// ---------- 步骤 1.2:attempts 预算载体 ----------

test('步骤1.2:任务被认领两次(模拟重排链路)attempts 递增,预算到顶拒绝重排', () => {
  const d = getDb()
  d.exec(`UPDATE tasks SET status = 'cancelled' WHERE status IN ('pending','running')`)
  // 第一次认领:attempts=1
  enqueueTask(SWEEP_SITE, 'generate', { retry: 0 })
  const t1 = claimTask('agent')!
  assert.equal(t1.attempts, 1)
  finishTask(t1.id, { status: 'failed', error: 'boom' })
  // 模拟重排:新行 payload.retry=1,认领后旧行 attempts 停 1、新行 attempts=1
  const r = enqueueTask(SWEEP_SITE, 'generate', { retry: 1, reason: 'auto-requeue' }, undefined,
    new Date(Date.now() - 1000).toISOString())
  assert.equal(r.queued, true)
  const t2 = claimTask('agent')!
  assert.equal(t2.attempts, 1)
  assert.equal(Number(t2.payload.retry), 1)
  finishTask(t2.id, { status: 'failed', error: 'again' })
  // 预算判断 max(payload.retry=1, attempts=1)=1 < AUTO_RETRY_MAX=2 → 可重排
  const before = listTasks({ site: SWEEP_SITE, status: 'pending' }).length
  autoRequeue(t2, 'again')
  const after = listTasks({ site: SWEEP_SITE, status: 'pending' })
  assert.equal(after.length, before + 1, '预算未到顶应重排')
  assert.equal(Number(after[after.length - 1].payload.retry), 2)
  // 预算到顶:max(payload.retry=2, attempts)=2 >= AUTO_RETRY_MAX=2 → 拒绝重排
  const t3row = after[after.length - 1]
  const before2 = listTasks({ site: SWEEP_SITE, status: 'pending' }).length
  autoRequeue(t3row, 'exhausted')
  assert.equal(listTasks({ site: SWEEP_SITE, status: 'pending' }).length, before2, '预算到顶应拒绝重排')
  // 预算载体关键路径:旧行 attempts 抬高预算(attempts=2 而 payload.retry=0 时也拒绝)
  const fakeOldRow = { ...t2, payload: {}, attempts: 2 } as any
  const before3 = listTasks({ site: SWEEP_SITE, status: 'pending' }).length
  autoRequeue(fakeOldRow, 'attempts-exhausted')
  assert.equal(listTasks({ site: SWEEP_SITE, status: 'pending' }).length, before3, 'attempts 到顶应拒绝重排(预算不重置)')
})

// ---------- 步骤 1.3:sweepStaleTasks 失败路径接 autoRequeue ----------

test('步骤1.3:sweepStaleTasks 标 failed 后接 autoRequeue(出现重排 pending)', async () => {
  const d = getDb()
  d.exec(`UPDATE tasks SET status = 'cancelled' WHERE status IN ('pending','running')`)
  setSiteStatus(SWEEP_SITE, 'generating')
  // 造一条 generate running 任务 + 30min 前的 agent.log(日志静默超 20min 阈值)。
  // issue #25 后静默只是疑似信号:登记一个已死 pid(真半截)才会标 failed。
  const siteDir = path.join(SITES_DIR, SWEEP_SITE)
  fs.mkdirSync(siteDir, { recursive: true })
  const logPath = path.join(siteDir, 'agent.log')
  fs.writeFileSync(logPath, 'old log\n')
  const old = new Date(Date.now() - 30 * 60_000)
  fs.utimesSync(logPath, old, old)
  enqueueTask(SWEEP_SITE, 'generate', {})
  const t = claimTask('agent')!
  // 构造已死 pid:起一个立即退出的子进程,等它退出
  const dead = await new Promise<number>((resolve) => {
    const child = spawn('node', ['-e', 'process.exit(0)'])
    const pid = child.pid!
    child.on('close', () => resolve(pid))
  })
  registerAgentProc(SITES_DIR, SWEEP_SITE, dead, 'generate')
  const res = sweepStaleTasks()
  assert.ok(res.swept >= 1, '静默 agent.log 且子进程已死的 running 应被 sweep')
  const swept = listTasks().find((x) => x.id === t.id)!
  assert.equal(swept.status, 'failed')
  // autoRequeue 被接上:出现一条重排 pending(notBefore 冷却后)
  const pending = listTasks({ site: SWEEP_SITE, status: 'pending' })
  assert.equal(pending.length, 1, 'sweep 标 failed 后应自动重排')
  assert.equal(Number(pending[0].payload.retry), 1)
  assert.ok(pending[0].payload.notBefore, '重排应带 notBefore 冷却')
  // 预算留痕:重排预算来自 max(payload.retry, attempts),不是从 0 起新预算
  // (此任务 attempts=1、retry=0 → 预算 1 < 2,重排一次后 retry=2 到顶)
  fs.rmSync(siteDir, { recursive: true, force: true })
})

// ---------- 步骤 1.4:startupSweep 未超龄 running 记 degraded ----------

test('步骤1.4:startupSweep(启动)未超龄 running 记 degraded 留痕', () => {
  const d = getDb()
  d.exec(`UPDATE tasks SET status = 'cancelled' WHERE status IN ('pending','running')`)
  d.exec(`DELETE FROM alerts WHERE kind = 'degraded'`)
  // 造一条刚认领的 running 任务(未超龄)
  enqueueTask('singleton03', 'generate', {})
  const t = claimTask('agent')!
  // 启动清扫:未超龄不标 failed,但记 degraded
  const sweep = startupSweep(true)
  assert.equal(sweep.sweptTasks, 0, '未超龄不应标 failed')
  const still = listTasks().find((x) => x.id === t.id)!
  assert.equal(still.status, 'running', '未超龄 running 应保持 running')
  const degraded = d.prepare(`SELECT detail FROM alerts WHERE kind = 'degraded' AND detail LIKE ?`).all(`%task ${t.id}%`) as any[]
  assert.ok(degraded.length >= 1, '应有 degraded 留痕(alerts 表)')
  // 周期清扫(isStartup=false)不记 degraded(避免每 10min 给合法在跑任务刷告警)
  d.exec(`DELETE FROM alerts WHERE kind = 'degraded'`)
  startupSweep(false)
  const degraded2 = d.prepare(`SELECT detail FROM alerts WHERE kind = 'degraded' AND detail LIKE ?`).all(`%task ${t.id}%`) as any[]
  assert.equal(degraded2.length, 0, '周期清扫不应记 degraded')
  finishTask(t.id, { status: 'ok' })
})

// ---------- 步骤 1.5:autoRequeue 被 singleton 挡掉记 degraded ----------

test('步骤1.5:autoRequeue 被 singleton 挡掉时记 degraded 留痕', () => {
  const d = getDb()
  d.exec(`UPDATE tasks SET status = 'cancelled' WHERE status IN ('pending','running')`)
  d.exec(`DELETE FROM alerts WHERE kind = 'degraded'`)
  // 造一个 notBefore 30min 后的 refresh pending(singleton 会挡掉同站同 mode 重排)
  const future = new Date(Date.now() + 30 * 60_000).toISOString()
  const r = enqueueTask('singleton03', 'refresh', {}, undefined, future)
  assert.equal(r.queued, true)
  // 调 autoRequeue 重排同站 refresh:被 singleton 挡掉(queued=false)
  const fakeRow = {
    id: 999999, siteUid: (d.prepare(`SELECT uid FROM sites WHERE slug = ?`).get('singleton03') as any).uid,
    slug: 'singleton03', mode: 'refresh' as const, queue: 'refresh' as const,
    payload: {} as Record<string, unknown>, status: 'failed' as const, attempts: 1,
    enqueuedAt: '', startedAt: null, finishedAt: null, error: 'x',
  }
  autoRequeue(fakeRow, 'singleton-blocked')
  // 断言:没有新增 pending(被挡),且有 degraded 留痕
  const pending = listTasks({ site: 'singleton03', status: 'pending' })
  assert.equal(pending.length, 1, 'singleton 挡掉不应新增 pending')
  const degraded = d.prepare(`SELECT detail FROM alerts WHERE kind = 'degraded' AND detail LIKE ?`).all(`%singleton03%`) as any[]
  assert.ok(degraded.length >= 1, '被 singleton 挡掉应有 degraded 留痕')
})
