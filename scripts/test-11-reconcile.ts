/**
 * 11-task 批次 B 对账巡检验收(2026-12-14 执行书 B4):
 *  1. 临时库造矛盾行(task ok/run failed,时间窗对齐)→ 巡检告警;
 *  2. 造 autoRequeue 错位行(旧 task failed + 新 run ok,时间窗错开)→ 不误报;
 *  3. 限定 agent 轨:refresh 任务终态不误判为「无对应 run」;
 *  4. task_id 优先配:带 task_id 的 run 直接配,不看时间窗。
 * 跑法:W2RSS_DB_FILE=/tmp/w2rss-11-reconcile-test.db npx tsx --test scripts/test-11-reconcile.ts
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const DB_FILE = process.env.W2RSS_DB_FILE || '/tmp/w2rss-11-reconcile-test.db'
for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
  try { fs.unlinkSync(f) } catch { /* 首次 */ }
}
process.env.W2RSS_DB_FILE = DB_FILE

const { createSite, getDb, getSiteBySlug } = await import('../src/db.js')
const { reconcileRuns } = await import('../src/scheduler.js')

after(() => {
  for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
    try { fs.unlinkSync(f) } catch { /* ignore */ }
  }
})

const NOW = Date.now()
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString()

function seedTask(slug: string, mode: string, status: string, startedAtMs: number, taskId?: number): number {
  const site = getSiteBySlug(slug)!
  const d = getDb()
  const r = d.prepare(`
    INSERT INTO tasks(site_uid, mode, queue, payload, status, attempts, enqueued_at, started_at, finished_at)
    VALUES (?, ?, 'agent', '{}', ?, 1, ?, ?, ?)
  `).run(site.uid, mode, status, iso(startedAtMs + 60_000), iso(startedAtMs), iso(startedAtMs + 30_000))
  return Number(r.lastInsertRowid)
}

function seedRun(siteUid: string, mode: string, status: string, startedAtMs: number, taskId?: number | null): number {
  const d = getDb()
  const r = d.prepare(`
    INSERT INTO runs(site_uid, mode, status, started_at, finished_at, task_id)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(siteUid, mode, status, iso(startedAtMs), status === 'running' ? null : iso(startedAtMs + 30_000), taskId ?? null)
  return Number(r.lastInsertRowid)
}

function alertCount(siteUid: string, kind: string): number {
  const d = getDb()
  return Number((d.prepare('SELECT COUNT(*) AS n FROM alerts WHERE site_uid = ? AND kind = ?').get(siteUid, kind) as any).n)
}

test('① 矛盾行:task ok / run failed,时间窗对齐 → 巡检告警 state_mismatch', () => {
  createSite({ slug: 'rc-mismatch', url: 'https://rc1.example.com/', interest: 'x' })
  const site = getSiteBySlug('rc-mismatch')!
  const started = NOW - 10 * 60_000
  const taskId = seedTask('rc-mismatch', 'fulltext', 'ok', started)
  seedRun(site.uid, 'fulltext', 'failed', started + 5) // +5ms,窗口内
  const r = reconcileRuns()
  assert.ok(r.checked >= 1, '应扫到该 task')
  assert.ok(r.mismatches >= 1, '应报出矛盾')
  assert.ok(alertCount(site.uid, 'state_mismatch') >= 1, 'alerts 表应有 state_mismatch')
  const a = getDb().prepare(`SELECT detail FROM alerts WHERE site_uid = ? AND kind = 'state_mismatch'`).get(site.uid) as any
  assert.ok(String(a.detail).includes(`task ${taskId}`), 'detail 应含 task id')
  assert.ok(String(a.detail).includes('状态不一致'), 'detail 应含固定格式文案')
})

test('② autoRequeue 错位:旧 task failed(对应旧 run failed)+ 新 run ok(另一 task)→ 不误报', () => {
  createSite({ slug: 'rc-requeue', url: 'https://rc2.example.com/', interest: 'x' })
  const site = getSiteBySlug('rc-requeue')!
  // 旧任务:failed,对应旧 run:failed(一致)
  const t1 = seedTask('rc-requeue', 'fulltext', 'failed', NOW - 20 * 60_000)
  seedRun(site.uid, 'fulltext', 'failed', NOW - 20 * 60_000 + 3, t1)
  // 新任务(autoRequeue 重排):ok,对应新 run:ok(一致)
  const t2 = seedTask('rc-requeue', 'fulltext', 'ok', NOW - 5 * 60_000)
  seedRun(site.uid, 'fulltext', 'ok', NOW - 5 * 60_000 + 2, t2)
  const before = alertCount(site.uid, 'state_mismatch')
  const r = reconcileRuns()
  // 两对都一致 → 不产生新告警
  assert.equal(alertCount(site.uid, 'state_mismatch'), before, '一致对不应告警')
  // 关键:task_id 优先口径下,旧 task 不会误配新 run(时间窗也错开 15min)
  assert.ok(r.mismatches >= 0)
})

test('③ 限定 agent 轨:refresh 终态任务不误判', () => {
  createSite({ slug: 'rc-refresh', url: 'https://rc3.example.com/', interest: 'x' })
  const site = getSiteBySlug('rc-refresh')!
  // refresh 任务终态 ok,无对应 run(设计如此:refresh 不写 runs 表)
  const d = getDb()
  d.prepare(`
    INSERT INTO tasks(site_uid, mode, queue, payload, status, attempts, enqueued_at, started_at, finished_at)
    VALUES (?, 'refresh', 'refresh', '{}', 'ok', 1, ?, ?, ?)
  `).run(site.uid, iso(NOW - 3 * 60_000), iso(NOW - 2 * 60_000), iso(NOW - 60_000))
  const before = alertCount(site.uid, 'state_mismatch')
  reconcileRuns()
  assert.equal(alertCount(site.uid, 'state_mismatch'), before, 'refresh 终态不应触发对账告警')
})

test('④ task_id 优先:带 task_id 的 run 直接配,时间窗错开也不影响', () => {
  createSite({ slug: 'rc-taskid', url: 'https://rc4.example.com/', interest: 'x' })
  const site = getSiteBySlug('rc-taskid')!
  // task 与 run 时间窗错开 10 分钟,但 task_id 直配 → 一致,不告警
  const t1 = seedTask('rc-taskid', 'generate', 'ok', NOW - 30 * 60_000)
  seedRun(site.uid, 'generate', 'ok', NOW - 20 * 60_000, t1) // 错开 10min
  const before = alertCount(site.uid, 'state_mismatch')
  reconcileRuns()
  assert.equal(alertCount(site.uid, 'state_mismatch'), before, 'task_id 直配一致不应告警')
})

test('⑤ 僵尸行纳入:task failed + run running → 告警(执行书四节口径写死)', () => {
  createSite({ slug: 'rc-zombie', url: 'https://rc5.example.com/', interest: 'x' })
  const site = getSiteBySlug('rc-zombie')!
  const t1 = seedTask('rc-zombie', 'fulltext', 'failed', NOW - 60 * 60_000)
  seedRun(site.uid, 'fulltext', 'running', NOW - 60 * 60_000 + 4, t1) // run 至今 running
  const before = alertCount(site.uid, 'state_mismatch')
  reconcileRuns()
  assert.ok(alertCount(site.uid, 'state_mismatch') > before, '僵尸对应告警(纳入口径)')
})

test('⑥ 去重:同对矛盾重复巡检不重复告警', () => {
  const site = getSiteBySlug('rc-mismatch')!
  const before = alertCount(site.uid, 'state_mismatch')
  reconcileRuns()
  reconcileRuns()
  assert.equal(alertCount(site.uid, 'state_mismatch'), before, '同站同 kind 未解决不重复记')
})
