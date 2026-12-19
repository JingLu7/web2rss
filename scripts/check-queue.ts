#!/usr/bin/env node
/**
 * web2rss 队列自检(只读,零副作用)。
 *
 * 用途:长批次(6 站串行,每站可达 1-2h)期间,隔一段时间跑一次,
 * 确认队列在推进而不是停摆。输出 JSON 到 stdout,快照按时间戳归档
 * web2rss/logs/check-*.json,并更新 logs/last-check.json 供下次对比
 * (2026-12-11 06-task 执行书问题五#1:从 /tmp 挪来——/tmp 跨重启丢、
 * 并发写同名文件互相覆盖;logs 目录被 .gitignore 覆盖,不入库)。
 *
 * 判定:
 *  - server-down        服务不可达(队列停摆,需重启服务;队列会自动恢复)
 *  - stuck              队列非空且忙标志=false,但队头等待超过 10min(pump 异常)
 *  - stalled            正在跑的任务 agent.log 超过 20min 无新事件(LLM 卡死;
 *                       runner 的 120min 门最终会 SIGTERM,之后队列自动继续)
 *  - ok                 其它(有进展,或队列本来就空)
 *
 * 退出码:0 = ok 或仅有 stalled 提示;1 = server-down / stuck。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// 2026-12-11 06-task 执行书问题五#2/问题二:地址收口——OLLAMA_URL/W2RSS_API
// 等默认值读 pipeline/.env(loadEnvFile 不覆盖已存在 env,显式传入优先)。
try { process.loadEnvFile(path.join(ROOT, '..', 'pipeline', '.env')) } catch { /* 无 .env 用内置默认 */ }
const BASE = process.env.W2RSS_BASE ?? process.env.W2RSS_API ?? 'http://127.0.0.1:8188'
// 快照落 web2rss/logs/(2026-12-11 06-task 执行书问题五#1):跨重启不丢、
// 每轮新文件不互相覆盖;目录不存在则建(logs 被 .gitignore 覆盖)。
// 目录与 src/config.ts 的 LOGS_DIR 同语义:env 可覆盖(issue #2 测试隔离)。
const CHECK_DIR = process.env.W2RSS_LOGS_DIR || path.join(ROOT, 'logs')
// 站点目录与 src/config.ts 的 SITES_DIR 同语义:W2RSS_SITES_DIR 可覆盖
// (issue #2 测试隔离/重定向部署;生产不设该变量,行为与旧版一致)。
// 否则 refresh/runner 把 rss.xml 写进重定向目录,本自检仍扫旧目录,
// 会把 ready 站误报成缺文件。
const SITES_ROOT = process.env.W2RSS_SITES_DIR || path.join(ROOT, 'sites')
fs.mkdirSync(CHECK_DIR, { recursive: true })
const ARCHIVE_FILE = path.join(CHECK_DIR, 'check-' + new Date().toISOString().slice(0, 16).replace(/[-:]/g, '') + '.json')
const LAST_FILE = path.join(CHECK_DIR, 'last-check.json') // 固定指针,供下次对比

// 2026-12-11 07-task M8:人工诊断工具,独立判定——阈值与 worker 的
// config.LOG_IDLE_MS 同值(20min)但实现独立,不读 worker 状态;worker 侧
// sweepStaleTasks 是运行期判死+告警的权威路径,本脚本只在人工排障时用。
const IDLE_WARN_MS = 20 * 60_000   // 日志 20min 无事件 = stalled(告警)
const QUEUE_STUCK_MS = 10 * 60_000 // 队列非空且不忙,队头等 10min = stuck

interface SiteView { id: string; status?: string; hasRss?: boolean; lastRun?: { error?: string } }
interface QueueView { busy: boolean; queue: Array<{ id?: string; enqueuedAt?: string }> }
interface TasksView { tasks: Array<{ status?: string; slug?: string; mode?: string; enqueuedAt?: string }>; pending: number; running: number }

const now = Date.now()
const problems: string[] = []
let server = 'up'
let sites: SiteView[] = []
let queue: QueueView = { busy: false, queue: [] }

try {
  const rSites = await fetch(BASE + '/api/subscriptions', { signal: AbortSignal.timeout(5000) })
  if (!rSites.ok) throw new Error('subscriptions HTTP ' + rSites.status)
  sites = (await rSites.json()) as SiteView[]
  const rQueue = await fetch(BASE + '/api/queue', { signal: AbortSignal.timeout(5000) })
  if (!rQueue.ok) throw new Error('queue HTTP ' + rQueue.status)
  queue = (await rQueue.json()) as QueueView
} catch (e) {
  server = 'down'
  problems.push(`server-down: ${(e as Error).message}`)
}

// v2:tasks 表视图(/api/tasks)。服务挂掉时拿不到,只影响 stuck 判定的精确度。
let tasksView: TasksView = { tasks: [], pending: 0, running: 0 }
if (server === 'up') {
  try {
    const rTasks = await fetch(BASE + '/api/tasks', { signal: AbortSignal.timeout(5000) })
    if (rTasks.ok) tasksView = (await rTasks.json()) as TasksView
  } catch { /* 降级用 /api/queue */ }
}

const generating: Array<{ id: string; logIdleSec: number | null; lastEvent: string | null; hasRss: boolean }> = []
if (server === 'up') {
  for (const s of sites) {
    if (s.status !== 'generating') continue
    let logIdleSec: number | null = null
    let lastEvent: string | null = null
    try {
      const st = fs.statSync(path.join(SITES_ROOT, s.id, 'agent.log'))
      logIdleSec = Math.round((now - st.mtimeMs) / 1000)
      // 取最后一条 NDJSON 的 type 作为进展指纹
      const buf = Buffer.alloc(Math.min(1 << 16, st.size))
      const fd = fs.openSync(path.join(SITES_ROOT, s.id, 'agent.log'), 'r')
      fs.readSync(fd, buf, 0, buf.length, Math.max(0, st.size - buf.length))
      fs.closeSync(fd)
      const tail = buf.toString().trim().split('\n').pop() ?? ''
      try { lastEvent = (JSON.parse(tail).type) ?? tail.slice(0, 80) } catch { lastEvent = tail.slice(0, 80) }
    } catch { /* 日志还没建 */ }
    if (logIdleSec !== null && logIdleSec * 1000 >= IDLE_WARN_MS) {
      problems.push(`stalled: ${s.id} agent.log 已 ${Math.round(logIdleSec / 60)}min 无新事件(busy=${queue.busy});120min 门兜底,届时队列自动继续`)
    }
    generating.push({
      id: s.id,
      logIdleSec,
      lastEvent,
      hasRss: s.hasRss ?? fs.existsSync(path.join(SITES_ROOT, s.id, 'rss.xml')),
    })
  }

  const effectiveQueue = queue.queue.length ? queue.queue : []
  if (effectiveQueue.length && !queue.busy && !generating.length) {
    const head = effectiveQueue[0]
    const waited = head.enqueuedAt ? Math.round((now - Date.parse(head.enqueuedAt)) / 1000) : null
    if (waited !== null && waited >= QUEUE_STUCK_MS) {
      problems.push(`stuck: 队列剩 ${effectiveQueue.length} 个但 busy=false 且无任务在跑,队头 ${head.id} 已等待 ${Math.round(waited / 60)}min —— worker 可能异常,重启 worker 即可恢复`)
    }
  }
  // v2:tasks 表 stuck 判定——有 pending 但无 running 且队头等待超 10min
  const pendingTasks = tasksView.tasks.filter((t) => t.status === 'pending')
  if (pendingTasks.length && tasksView.running === 0) {
    const head = pendingTasks[pendingTasks.length - 1] // 最旧
    const waited = head.enqueuedAt ? Math.round((now - Date.parse(head.enqueuedAt)) / 1000) : null
    if (waited !== null && waited >= QUEUE_STUCK_MS) {
      problems.push(`stuck-tasks: tasks 有 ${pendingTasks.length} 个 pending 但无 running,队头 ${head.slug}(${head.mode}) 已等待 ${Math.round(waited / 60)}min —— worker 可能未启动或异常`)
    }
  }
}

const ready = sites.filter(s => s.status === 'ready').map(s => s.id)
const failed = sites.filter(s => s.status === 'failed').map(s => [s.id, s.lastRun?.error?.split('\n')[0]?.slice(0, 120)] as [string, string | undefined])

// 2026-12-10 意见书#9 收敛:verdict 是 problems 的单一映射点——所有判定
// (server-down/stuck/stalled)只在 problems 里落一次,这里不再重复扫描判定条件。
const verdict: 'server-down' | 'stuck' | 'stalled' | 'ok' = server === 'down' ? 'server-down'
  : problems.some(p => p.startsWith('stuck')) ? 'stuck'
  : problems.some(p => p.startsWith('stalled')) ? 'stalled'
  : 'ok'

interface Report {
  ts: string
  server: string
  verdict: string
  problems: string[]
  queue: { busy: boolean; pending: Array<{ id?: string; enqueuedAt?: string }> }
  tasks: { pending: number; running: number }
  generating: Array<{ id: string; logIdleSec: number | null; lastEvent: string | null; hasRss: boolean }>
  readyCount: number
  ready: string[]
  failed: Array<[string, string | undefined]>
  progressSinceLast?: { newReady: string[]; log: string }
}

const report: Report = {
  ts: new Date().toISOString(),
  server,
  verdict,
  problems,
  queue: { busy: queue.busy, pending: (Array.isArray(queue.queue) ? queue.queue : []) },
  tasks: { pending: tasksView.pending, running: tasksView.running },
  generating,
  readyCount: ready.length,
  ready,
  failed,
}

try {
  const prev = JSON.parse(fs.readFileSync(LAST_FILE, 'utf8')) as { ready?: string[]; readyCount?: number; ts?: string }
  report.progressSinceLast = {
    newReady: ready.filter(id => !(prev.ready ?? []).includes(id)),
    log: `${prev.readyCount ?? 0} → ${ready.length} ready (上次自检 ${prev.ts})`,
  }
} catch { /* 首次自检 */ }

fs.writeFileSync(ARCHIVE_FILE, JSON.stringify(report, null, 2) + '\n')
fs.writeFileSync(LAST_FILE, JSON.stringify(report, null, 2) + '\n')
console.log(JSON.stringify(report, null, 2))
process.exit(verdict === 'server-down' || verdict === 'stuck' ? 1 : 0)
