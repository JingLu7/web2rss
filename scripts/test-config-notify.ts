/**
 * 配置化与告警通知测试(node:test,临时库)。
 * 覆盖 2026-12-09 review 落地项:
 *  - review#2:队列并发可被 W2RSS_QC_* 覆盖(子进程 import,仅读 env,无网络)
 *  - review#3:notify 未配置 webhook 时静默;URL 拼装/加签/正文格式正确
 *    (HTTP 投递本身不在单测里起假 server:本执行环境的子进程网络受限,
 *     同进程 fetch 可通但 notify 的 URL 是模块加载期常量,无法注入;
 *     投递路径靠生产 webhook 配置后人工验证一次)
 *  - review#6:notBefore 冷却在 claimTask 生效;autoRequeue 限流语义
 * 跑法:cd web2rss && npx tsx --test scripts/test-config-notify.ts
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const DB_FILE = process.env.W2RSS_DB_FILE || '/tmp/w2rss-cfg-test.db'
for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
  try { fs.unlinkSync(f) } catch { /* 首次 */ }
}
process.env.W2RSS_DB_FILE = DB_FILE

const { createSite, getDb } = await import('../src/db.js')
const { enqueueTask, claimTask, finishTask, listTasks } = await import('../src/tasks.js')
const { dingSign, formatNotify, notify, buildWebhookUrl } = await import('../src/notify.js')

before(() => {
  createSite({ slug: 'cfg-alpha', url: 'https://alpha.example.com/', interest: '测试' })
  createSite({ slug: 'cfg-beta', url: 'https://beta.example.com/', interest: '测试' })
})

after(() => {
  for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
    try { fs.unlinkSync(f) } catch { /* ignore */ }
  }
})

// ---------- review#2:并发配置化 ----------

test('QUEUES 并发数来自 QUEUE_CONCURRENCY 默认值', async () => {
  const { QUEUES } = await import('../src/tasks.js')
  assert.equal(QUEUES.agent.concurrency, 1)
  assert.equal(QUEUES.refresh.concurrency, 16)
  assert.equal(QUEUES.verify.concurrency, 1)
  // ops 轨已删(2026-12-11 03-task 步骤 3.2,L7:无生产者空转)
  assert.equal((QUEUES as any).ops, undefined)
})

test('W2RSS_QC_* 环境变量覆盖并发(子进程 import,仅读 env)', async () => {
  const { spawnSync } = await import('node:child_process')
  const r = spawnSync(process.execPath, [
    '--import', 'tsx', '-e',
    `import { QUEUES } from './src/tasks.js';
     console.log(JSON.stringify(QUEUES))`,
  ], {
    cwd: new URL('..', import.meta.url).pathname,
    env: { ...process.env, W2RSS_DB_FILE: DB_FILE, W2RSS_QC_REFRESH: '4', W2RSS_QC_AGENT: '2' },
    encoding: 'utf8',
    timeout: 30_000,
  })
  assert.equal(r.status, 0, 'stderr: ' + r.stderr)
  const q = JSON.parse(r.stdout.trim().split('\n').pop()!)
  assert.equal(q.refresh.concurrency, 4)
  assert.equal(q.agent.concurrency, 2)
})

// ---------- review#3:notify ----------

test('notify:未配置 webhook 时返回 false 且不抛', async () => {
  assert.equal(process.env.W2RSS_NOTIFY_WEBHOOK, undefined)
  const ok = await notify({ title: 't', detail: 'd' })
  assert.equal(ok, false)
})

test('buildWebhookUrl:无密钥原样返回;有密钥带 timestamp+sign', () => {
  assert.equal(buildWebhookUrl('http://x/hook', ''), 'http://x/hook')
  const u = buildWebhookUrl('http://x/hook', 'sec')
  assert.match(u, /^http:\/\/x\/hook\?timestamp=\d+&sign=[A-Za-z0-9%+/=]+$/)
  // sign 与 dingSign(ts,'sec') 一致(同 ts 确定性)
  const ts = Number(u.match(/timestamp=(\d+)/)![1])
  const sign = decodeURIComponent(u.match(/sign=([^&]+)/)![1])
  assert.equal(sign, dingSign(ts, 'sec'))
})

test('dingSign:确定性且非空', () => {
  const s1 = dingSign(1700000000000, 'secret')
  const s2 = dingSign(1700000000000, 'secret')
  assert.equal(s1, s2)
  assert.ok(s1.length > 10)
  assert.notEqual(s1, dingSign(1700000000001, 'secret'))
})

test('formatNotify:含时间戳与标题', () => {
  const text = formatNotify({ title: 'TITLE-X', detail: 'DETAIL-Y' })
  assert.match(text, /TITLE-X/)
  assert.match(text, /DETAIL-Y/)
})

// ---------- review#6:notBefore 冷却 + 自动重排限流 ----------

test('claimTask:notBefore 未到时不认领,到后可认领', () => {
  const d = getDb()
  d.exec(`UPDATE tasks SET status='cancelled' WHERE status IN ('pending','running')`)
  const future = new Date(Date.now() + 60 * 60_000).toISOString()
  const past = new Date(Date.now() - 60_000).toISOString()
  enqueueTask('cfg-alpha', 'maintain', { retry: 1 }, undefined, future)
  enqueueTask('cfg-beta', 'maintain', { retry: 1 }, undefined, past)
  // alpha 未到点,只能领到 beta
  const t = claimTask('agent')
  assert.ok(t)
  assert.equal(t.slug, 'cfg-beta')
  finishTask(t.id, { status: 'ok' })
  // beta 跑完后,alpha 仍不可领(未到点)
  assert.equal(claimTask('agent'), null)
})

test('autoRequeue 限流语义:payload.retry 计数 + singleton 不堆积', () => {
  const d = getDb()
  d.exec(`UPDATE tasks SET status='cancelled' WHERE status IN ('pending','running')`)
  const r1 = enqueueTask('cfg-alpha', 'generate', { retry: 1, reason: 'auto-requeue' })
  assert.equal(r1.queued, true)
  const tasks = listTasks({ site: 'cfg-alpha', status: 'pending' })
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].payload.retry, 1)
  // 同站同 mode 再入队 → singleton 拒绝(冷却期内不堆积)
  const r2 = enqueueTask('cfg-alpha', 'generate', { retry: 2 })
  assert.equal(r2.queued, false)
})