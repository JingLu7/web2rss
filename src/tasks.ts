import { getDb, getSiteBySlug } from './db.js'
import { QUEUE_CONCURRENCY } from './config.js'
import { recordDegraded } from './diag.js'

/**
 * 任务队列(数据层):tasks 表是唯一事实源,api 入队、worker 认领。
 * 设计取舍见 docs/web2rss-spec.md:不引入消息中间件,SQLite + 单条 UPDATE 认领
 * 即为全部基础设施;singleton 语义(同站同 mode 不重复排队)在入队侧保证。
 */

export type TaskMode = 'generate' | 'maintain' | 'fulltext' | 'refresh' | 'verify'
export type TaskStatus = 'pending' | 'running' | 'ok' | 'failed' | 'cancelled'
// ops 轨已删(2026-12-11 03-task 步骤 3.2,L7):无生产者(全项目无
// enqueueTask(..., 'ops') 调用方),queueLoop('ops') 每 10s 空转一次 claimTask
// 恒返回 null。DB tasks 表 queue 列有 DEFAULT 'agent',删类型不影响历史行。
export type QueueName = 'agent' | 'refresh' | 'verify'

/**
 * 队列定义(按资源分轨,仿 AIHOT 每队列独立并发):
 * - agent:  generate/maintain/fulltext。spawn dsh headless + bsk 浏览器会话独占,
 *           且 ollama 实测并发不提速(2026-12-09 压测),锁 1。
 * - refresh:重跑 scraper + gen-rss,纯网络 IO 无状态。主机压测(8 核)CPU 饱和点
 *           在 16 并发附近,且对目标站克制(同站同时只有 1 个 refresh),定 16。
 * - verify: 核验判定碰模型(ollama),串行防抢模型,定 1。
 * 并发数来源:2026-12-09 主机压测(8 核)见 docs/web2rss-design.md;refresh 16 并发内存实测见
 * docs/web2rss-spec.md(scripts/stress-refresh.ts);口径见 docs/web2rss-principles.md。
 * 2026-12-09 review#2 起可用 W2RSS_QC_* 环境变量覆盖(见 src/config.ts),改值需重测。
 */
export const QUEUES: Record<QueueName, { concurrency: number }> = {
  agent: { concurrency: QUEUE_CONCURRENCY.agent },
  refresh: { concurrency: QUEUE_CONCURRENCY.refresh },
  verify: { concurrency: QUEUE_CONCURRENCY.verify },
}

/** mode -> 队列轨道。新 mode 默认进 agent(最保守)。
 *  verify 进 verify 轨(2026-12-09 01-task #6:核验判定碰 ollama,串行防抢模型)。 */
export function queueForMode(mode: TaskMode): QueueName {
  if (mode === 'refresh') return 'refresh'
  if (mode === 'verify') return 'verify'
  return 'agent'
}

export interface TaskRow {
  id: number
  siteUid: string
  slug: string
  mode: TaskMode
  queue: QueueName
  payload: Record<string, unknown>
  status: TaskStatus
  attempts: number
  enqueuedAt: string
  startedAt: string | null
  finishedAt: string | null
  error: string | null
}

function rowToTask(r: any): TaskRow {
  let payload: Record<string, unknown> = {}
  try { payload = JSON.parse(r.payload ?? '{}') } catch {
    // 降级留痕(2026-12-09 01-task 执行书 #9):payload 损坏按空 {} 处理不再静默,
    // 记 degraded 留痕(带 task id),错误在更深处暴露前至少可回溯。
    recordDegraded('task-payload', `task ${r.id} (${r.slug ?? '?'}/${r.mode ?? '?'}) payload 损坏按空处理`, r.site_uid)
  }
  return {
    id: Number(r.id),
    siteUid: r.site_uid,
    slug: r.slug ?? '',
    mode: r.mode,
    queue: (r.queue ?? 'agent') as QueueName,
    payload,
    status: r.status,
    attempts: Number(r.attempts ?? 0),
    enqueuedAt: r.enqueued_at,
    startedAt: r.started_at ?? null,
    finishedAt: r.finished_at ?? null,
    error: r.error ?? null,
  }
}

// LEFT JOIN:verify 任务 site_uid 为 NULL(2026-12-09 01-task #6),INNER JOIN 会丢行。
const TASK_SELECT = `
  SELECT t.*, s.slug AS slug FROM tasks t LEFT JOIN sites s ON s.uid = t.site_uid
`

/**
 * 入队一个任务。同站同 mode 已有 pending 时不重复入队(singleton,防刷新风暴)。
 * 队列轨道由 mode 决定(queueForMode);显式 queue 参数供 verify 类内部任务用
 * (ops 轨已删,2026-12-11 03-task 步骤 3.2,L7)。
 * notBefore:ISO 时间串,任务在该时间前不可被认领(自动重排冷却用);缺省立即可认领。
 * 返回 { id, queued }:queued=false 表示已存在 pending。
 *
 * verify 任务(2026-12-09 01-task #6)不绑定单个站点:siteSlug 传空串时
 * site_uid 存 NULL,singleton 语义按 payload.taskId 判(同 taskId 有 pending
 * 不重复入队)。站点任务行为不变。
 *
 * 02-task #5b:「查重 + INSERT」包进一个事务,INSERT 撞部分唯一索引
 * (idx_tasks_pending_site_mode,见 db.ts ensurePendingUniqueIndex)时捕获
 * 异常返回已有 id——跨进程兜底路径(未来第二个写进程时应用层查重有窗口,
 * 索引兜底)。upsert 方案缓做(深挖点四 D)。
 */
export function enqueueTask(
  siteSlug: string,
  mode: TaskMode,
  payload: Record<string, unknown> = {},
  queue?: QueueName,
  notBefore?: string | null,
): { id: number; queued: boolean } {
  const d = getDb()
  const q = queue ?? queueForMode(mode)
  const fullPayload = JSON.stringify({ ...payload, ...(notBefore ? { notBefore } : {}) })
  if (mode === 'verify' || siteSlug === '') {
    // verify/无站点任务:site_uid 存 NULL,singleton 按 payload.taskId。
    // 注:json_extract 全表扫,任务量大后可在 payload 里冗余 verify_task_id
    // 列并加索引(02-task #10,当前量级无碍,记录不实施)。
    // NULL site_uid 不参与部分唯一索引,此分支无索引兜底,事务防交错写入。
    const taskId = String(payload.taskId ?? '')
    d.exec(`BEGIN`)
    try {
      if (taskId) {
        const existing = d
          .prepare(`SELECT id FROM tasks WHERE mode = 'verify' AND status = 'pending' AND json_extract(payload, '$.taskId') = ?`)
          .get(taskId) as { id: number } | undefined
        if (existing) {
          d.exec(`COMMIT`)
          return { id: Number(existing.id), queued: false }
        }
      }
      const r = d
        .prepare(`INSERT INTO tasks(site_uid, mode, queue, payload, status, enqueued_at) VALUES (NULL, ?, ?, ?, 'pending', ?)`)
        .run(mode, q, fullPayload, new Date().toISOString())
      d.exec(`COMMIT`)
      return { id: Number(r.lastInsertRowid), queued: true }
    } catch (e) {
      try { d.exec(`ROLLBACK`) } catch { /* 无活动事务 */ }
      throw e
    }
  }
  const site = getSiteBySlug(siteSlug)
  if (!site) throw new Error(`enqueueTask: no such site ${siteSlug}`)
  d.exec(`BEGIN`)
  try {
    const existing = d
      .prepare(`SELECT id FROM tasks WHERE site_uid = ? AND mode = ? AND status = 'pending'`)
      .get(site.uid, mode) as { id: number } | undefined
    if (existing) {
      d.exec(`COMMIT`)
      return { id: Number(existing.id), queued: false }
    }
    const r = d
      .prepare(`INSERT INTO tasks(site_uid, mode, queue, payload, status, enqueued_at) VALUES (?, ?, ?, ?, 'pending', ?)`)
      .run(site.uid, mode, q, fullPayload, new Date().toISOString())
    d.exec(`COMMIT`)
    return { id: Number(r.lastInsertRowid), queued: true }
  } catch (e) {
    try { d.exec(`ROLLBACK`) } catch { /* 无活动事务 */ }
    // 撞部分唯一索引(跨进程并发入队):返回已有 pending 的 id,语义同 singleton
    const msg = String((e as Error).message ?? '')
    if (/UNIQUE constraint failed: tasks\.site_uid, tasks\.mode/.test(msg)) {
      const existing = d
        .prepare(`SELECT id FROM tasks WHERE site_uid = ? AND mode = ? AND status = 'pending'`)
        .get(site.uid, mode) as { id: number } | undefined
      if (existing) return { id: Number(existing.id), queued: false }
    }
    throw e
  }
}

/**
 * 认领一个指定队列的任务(该队列并发满时返回 null)。
 * 并发控制:该队列 running 数 < QUEUES[queue].concurrency 才认领。
 * 同站防并发:该站已有 running 任务时跳过(同站不并发,防写竞争)。
 * 单条 UPDATE 认领 + 按 id 回读,防双进程重复领取。
 *
 * 02-task #5c:同站同 mode 允许 running + pending 并存——这是预期状态,
 * 不是 bug:running 任务执行中时新入队的 pending 由下面 NOT EXISTS
 * (该站已有 running 则跳过)挡住认领,pending 会等待到 running 结束;
 * 部分唯一索引(idx_tasks_pending_site_mode)只约束 pending 不重复,
 * 不约束 running+pending 并存。
 */
export function claimTask(queue: QueueName): TaskRow | null {
  const d = getDb()
  const cap = QUEUES[queue]?.concurrency ?? 1
  const runningCount = Number(
    (d.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE queue = ? AND status = 'running'`).get(queue) as any).n,
  )
  if (runningCount >= cap) return null
  const now = new Date().toISOString()
  // 候选:该队列最早 pending,满足两个防竞争条件:
  //  1. 该站已有 running 任务时跳过(同站不并发,防写竞争)
  //     语义澄清(2026-12-11 03-task 步骤 2.2,H1):NOT EXISTS 按 site_uid 匹配,
  //     一个站的 refresh running 只挡同站候选,其它站照常认领——不是全局闸
  //     (深度研究书实测)。同站 generate/maintain/fulltext 被同站 refresh 挡是
  //     刻意的 rss.xml 互斥:agent 任务与 refresh 同写 sites/<slug>/rss.xml
  //     (02-task #1 三写入方),并行会半新半旧并发重写同一 feed,比多等几分钟
  //     危险;讨论书的收窄 SQL(t.queue != 'agent' OR r.queue = t.queue)实测会
  //     拆掉这条互斥保护,不照抄。verify 因 site_uid=NULL,NOT EXISTS 对 NULL
  //     恒不匹配,天然不受影响。
  //  2. payload.notBefore 未到点时跳过(自动重排冷却,2026-12-09 review#6)
  //  ORDER BY t.id:同站失败重排的任务 id 递增排队尾,恢复速度被拖慢是有意
  //  取舍(2026-12-11 03-task M5):队列排空即恢复,不做失败站优先。
  const candidate = d.prepare(`
    SELECT t.id FROM tasks t
    WHERE t.queue = ? AND t.status = 'pending'
      AND NOT EXISTS (SELECT 1 FROM tasks r WHERE r.site_uid = t.site_uid AND r.status = 'running')
      AND (json_extract(t.payload, '$.notBefore') IS NULL OR json_extract(t.payload, '$.notBefore') <= ?)
    ORDER BY t.id LIMIT 1
  `).get(queue, now) as { id: number } | undefined
  if (!candidate) return null
  const r = d.prepare(`
    UPDATE tasks SET status = 'running', started_at = ?, attempts = attempts + 1
    WHERE id = ? AND status = 'pending'
  `).run(now, Number(candidate.id))
  if (Number(r.changes) === 0) return null // 被其它进程抢先
  const row = d.prepare(`${TASK_SELECT} WHERE t.id = ?`).get(Number(candidate.id))
  return row ? rowToTask(row) : null
}

/** 结束一个 running 任务。finishTask 幂等:已终态的任务重复调用不改动。 */
export function finishTask(id: number, patch: { status: 'ok' | 'failed'; error?: string | null }): void {
  const d = getDb()
  // 截断点统一带日志指针(2026-12-09 01-task 执行书 #4a):error 截 4000 字符,
  // 截断后附「完整日志见 logs/worker.log 或 sites/<slug>/」,调用方已在 error
  // 文案里带 slug/时间;这里兜底补指针,防个别路径漏写。
  let err = patch.error ?? null
  if (err && err.length > 4000) {
    err = err.slice(0, 4000) + ';完整日志见 logs/worker.log 或 sites/<slug>/'
  }
  d.prepare(`
    UPDATE tasks SET status = ?, finished_at = ?, error = ?
    WHERE id = ? AND status = 'running'
  `).run(patch.status, new Date().toISOString(), err, id)
}

/** 撤销任务:仅 pending 可撤,running/终态返回 false。 */
export function cancelTask(id: number): boolean {
  const d = getDb()
  const r = d.prepare(`UPDATE tasks SET status = 'cancelled', finished_at = ? WHERE id = ? AND status = 'pending'`)
    .run(new Date().toISOString(), id)
  return Number(r.changes) > 0
}

/** 任务列表(可按 status/site 过滤),新在前。 */
export function listTasks(opts: { status?: TaskStatus; site?: string; limit?: number } = {}): TaskRow[] {
  const d = getDb()
  let sql = `${TASK_SELECT} WHERE 1=1`
  const vals: any[] = []
  if (opts.status) { sql += ' AND t.status = ?'; vals.push(opts.status) }
  if (opts.site) { sql += ' AND s.slug = ?'; vals.push(opts.site) }
  sql += ' ORDER BY t.id DESC'
  if (opts.limit) { sql += ' LIMIT ?'; vals.push(opts.limit) }
  return (d.prepare(sql).all(...vals) as any[]).map(rowToTask)
}

/** 各状态计数(前端/health 用)。 */
export function taskCounts(): { pending: number; running: number; ok: number; failed: number; cancelled: number } {
  const d = getDb()
  const rows = d.prepare('SELECT status, COUNT(*) AS n FROM tasks GROUP BY status').all() as { status: string; n: number }[]
  const out = { pending: 0, running: 0, ok: 0, failed: 0, cancelled: 0 }
  for (const r of rows) (out as any)[r.status] = Number(r.n)
  return out
}