/**
 * issue #25 验收单测(node:test,临时库):sweepStaleTasks 存活确认。
 * 旧行为:agent.log 静默 20min 就标 failed(不看进程死活),误杀等 LLM 响应的
 * 合法空闲任务。新行为:标 failed 前探测 agent-run.json 登记的子进程 pid。
 * 覆盖分支:
 *  ① 日志静默 + 登记 pid 活着 → 跳过(不标 failed,不烧重试预算)
 *  ② 日志静默 + 登记 pid 已死 → 标 failed(真半截)
 *  ③ 日志静默 + 无登记 + 任务未超龄 → 跳过(保守,等下一轮)
 *  ④ 日志静默 + 无登记 + 任务超龄 → 标 failed(兜底,startupSweep 同语义)
 *  ⑤ runAgent 运行中登记活 pid,结束后清理(假 dsh 睡 1.5s,不烧 LLM)
 * 跑法:npx tsx --test scripts/test-sweep-stale.ts
 */
import { isolateTest } from './test-harness.js'
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

const DB_FILE = isolateTest()
process.env.W2RSS_AUTO_RETRY_MAX = '2' // 固定预算上限,防宿主 env 干扰

// 假 dsh:stdin 读完睡 1.5s 再 exit 0(不写 rss.xml,runAgent 判 failed 无碍;
// 睡 1.5s 让测试能在运行中观察登记)。config 必须在 W2RSS_DSH_BIN 设好后 import。
const FAKE_DIR = '/tmp/w2rss-sweep-stale-fake'
fs.rmSync(FAKE_DIR, { recursive: true, force: true })
fs.mkdirSync(FAKE_DIR, { recursive: true })
const fakeBin = path.join(FAKE_DIR, 'fake-dsh.js')
fs.writeFileSync(fakeBin, `
process.stdin.resume()
process.stdin.on('data', () => {})
process.stdin.on('end', () => setTimeout(() => process.exit(0), 1500))
`)
process.env.W2RSS_DSH_BIN = fakeBin

const { SITES_DIR } = await import('../src/config.js')
const { createSite, getDb } = await import('../src/db.js')
const { enqueueTask, claimTask, finishTask, listTasks } = await import('../src/tasks.js')
const { sweepStaleTasks } = await import('../src/scheduler.js')
const { registerAgentProc, clearAgentProc, readAgentProc, isPidAlive } = await import('../src/agent-proc.js')
const { runAgent } = await import('../src/runner.js')

const SLUG = 'test-sweep-stale'

before(() => {
  createSite({ slug: SLUG, url: 'https://stale.example.com/', interest: 'x' })
})

/** 造一条 running generate 任务 + 静默 30min 的 agent.log,返回任务行。
 *  startedAtMs 可指定 started_at(超龄分支需要更早的时刻)。 */
function makeStaleRunningTask(slug: string, startedAtMs: number) {
  const d = getDb()
  d.exec(`UPDATE tasks SET status = 'cancelled' WHERE status IN ('pending','running')`)
  const siteDir = path.join(SITES_DIR, slug)
  fs.mkdirSync(siteDir, { recursive: true })
  const logPath = path.join(siteDir, 'agent.log')
  fs.writeFileSync(logPath, 'old log\n')
  const old = new Date(Date.now() - 30 * 60_000)
  fs.utimesSync(logPath, old, old)
  enqueueTask(slug, 'generate', {})
  const t = claimTask('agent')!
  assert.equal(t.status, 'running')
  d.prepare(`UPDATE tasks SET started_at = ? WHERE id = ?`)
    .run(new Date(startedAtMs).toISOString(), t.id)
  return listTasks().find((x) => x.id === t.id)!
}

/** 起一个立即退出的子进程,等它退出后返回 pid——用于构造"死 pid"。 */
function deadPid(): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn('node', ['-e', 'process.exit(0)'])
    const pid = child.pid!
    child.on('close', () => resolve(pid))
  })
}

test('① 日志静默 + 登记 pid 活着 → 跳过,不标 failed', () => {
  const t = makeStaleRunningTask(SLUG, Date.now())
  // 登记一个活着的 pid(本测试进程自己,必活)
  registerAgentProc(SITES_DIR, SLUG, process.pid, 'generate')
  const res = sweepStaleTasks()
  assert.equal(res.swept, 0, '子进程活着不应标 failed')
  const after = listTasks().find((x) => x.id === t.id)!
  assert.equal(after.status, 'running', '活着应保持 running(等 LLM 响应的合法空闲)')
  clearAgentProc(SITES_DIR, SLUG)
  finishTask(t.id, { status: 'ok' })
})

test('② 日志静默 + 登记 pid 已死 → 标 failed(真半截)', async () => {
  const dead = await deadPid()
  assert.equal(isPidAlive(dead), false, '前置:构造的 pid 应已死')
  const t = makeStaleRunningTask(SLUG, Date.now())
  registerAgentProc(SITES_DIR, SLUG, dead, 'generate')
  const res = sweepStaleTasks()
  assert.equal(res.swept, 1, '子进程已死应标 failed')
  const after = listTasks().find((x) => x.id === t.id)!
  assert.equal(after.status, 'failed')
  assert.match(after.error ?? '', /pid \d+ 已退出/, 'error 应说明 pid 已退出')
})

test('③ 日志静默 + 无登记 + 任务未超龄 → 跳过(保守)', () => {
  const t = makeStaleRunningTask(SLUG, Date.now()) // started_at=now,未超龄
  clearAgentProc(SITES_DIR, SLUG) // 无登记
  const res = sweepStaleTasks()
  assert.equal(res.swept, 0, '无登记且未超龄应保守跳过')
  const after = listTasks().find((x) => x.id === t.id)!
  assert.equal(after.status, 'running')
  finishTask(t.id, { status: 'ok' })
})

test('④ 日志静默 + 无登记 + 任务超龄 → 标 failed(兜底)', () => {
  // started_at = 200min 前 > generate 超时 120min + 宽限 10min
  const t = makeStaleRunningTask(SLUG, Date.now() - 200 * 60_000)
  clearAgentProc(SITES_DIR, SLUG)
  const res = sweepStaleTasks()
  assert.equal(res.swept, 1, '无登记且超龄应兜底标 failed')
  const after = listTasks().find((x) => x.id === t.id)!
  assert.equal(after.status, 'failed')
  assert.match(after.error ?? '', /登记缺失且任务超龄/)
})

test('⑤ runAgent 运行中登记活 pid,结束后清理', async () => {
  const slug = 'test-sweep-stale-run'
  const siteDir = path.join(SITES_DIR, slug)
  fs.rmSync(siteDir, { recursive: true, force: true })
  fs.mkdirSync(siteDir, { recursive: true })
  createSite({ slug, url: 'https://fake.example.com/', interest: '测试' })
  // 不 await:假 dsh 睡 1.5s,期间应能观察到登记
  const p = runAgent({ mode: 'generate', id: slug, url: 'https://fake.example.com/', interest: '测试', exclude: '' })
  const t0 = Date.now()
  let reg = null as ReturnType<typeof readAgentProc>
  while (Date.now() - t0 < 5000) {
    reg = readAgentProc(SITES_DIR, slug)
    if (reg) break
    await new Promise((r) => setTimeout(r, 50))
  }
  assert.ok(reg, 'runAgent 运行中应登记 agent-run.json')
  assert.ok(isPidAlive(reg!.pid), '登记的 pid 应是活着的子进程')
  await p
  assert.equal(readAgentProc(SITES_DIR, slug), null, 'runAgent 结束后应清掉 agent-run 登记')
})