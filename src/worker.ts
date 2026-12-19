import fs from 'node:fs'
import path from 'node:path'
import pino from 'pino'
import { getDb, getSiteBySlug, patchSite, writeMetaMirror, resolveAlerts, finishRun } from './db.js'
import { claimTask, finishTask, listTasks, enqueueTask, QUEUES, type QueueName, type TaskRow } from './tasks.js'
import { runAgent, type RunInput } from './runner.js'
import { runRefresh } from './refresh.js'
import { scheduleDueSites, sweepStaleTasks, sweepAlerts, reconcileRuns, backfillFulltext, sweepFeedHealth } from './scheduler.js'
import { getMeta } from './store.js'
import { GENERATE_TIMEOUT_MIN, FULLTEXT_TIMEOUT_MIN, REFRESH_TIMEOUT_MS, AUTO_RETRY_MAX, AUTO_RETRY_COOLDOWN_MIN, REFRESH_RETRY_COOLDOWN_MIN, HEARTBEAT_INTERVAL_MS, SWEEP_INTERVAL_MS, SCHEDULER_INTERVAL_MS, ALERT_INTERVAL_MS, RECONCILE_INTERVAL_MS, STALE_GRACE_MIN, VERIFY_GATE_POLL_MS, VERIFY_GATE_MAX_MS, LOGS_DIR, ROOT } from './config.js'
import { notify } from './notify.js'
import { recordDegraded } from './diag.js'
import { runVerify, loadTask as loadVerifyState, verifyCountsOf } from '../scripts/verify.js'

/**
 * worker 进程(v2):独占任务执行。
 * 职责:启动清扫(接管上次进程死掉的残留) -> 心跳 -> pump 串行消费 tasks 表。
 * 与 api 进程的关系:api 只写 tasks 行,worker 只认领执行,SQLite 是唯一通道。
 *
 * 与旧 queue.ts 的关系:pump 从 queue-state.json 迁到 tasks 表;
 * generate/maintain/fulltext 的执行体仍是 runner.runAgent(spawn dsh headless)。
 */

// 心跳/清扫/调度/告警周期与超龄宽限已集中到 config.ts(2026-12-09 01-task #10)。

/**
 * worker 结构化日志(2026-12-11 05-task 执行书第 1 组,意见书一节):
 * 与 server.ts 同款 pino-roll transport(20MB/天/3 份),JSON 行带 level/time/msg,
 * 成功/心跳/启停=info、清扫/降级/等待错峰=warn、任务失败/异常=error——
 * `grep '"level":50' logs/worker.log` 即纯失败流。
 *
 * 注意(深度研究书发现三):pino 不接管 console——本文件原有 28 处
 * console.error 已逐处手工替换为 logger.* 调用;未替换的 console 输出
 * (runner/refresh/diag 的残留、崩溃栈)仍走 stderr 进 start-both 重定向的
 * worker.log,与 api 侧同形态(双轨),属已知特性,不做额外处理。
 * pino-roll 轮转 rename 后,重定向 fd 指向被 rename 的历史文件,此后
 * console 残留/崩溃栈会落进历史文件——排障时记得崩溃栈可能不在最新文件里。
 *
 * symlink:false(2026-12-14 05-task 执行书前置 5):api 与 worker 的 pino-roll
 * 共用 logs/ 目录,默认都建同目录同名的 current.log symlink 互相打架
 * (createSymlink 每次启动/轮转 unlink 再重建,链接指向谁取决于谁最后动它;
 * 实测 current.log 指向 worker.7.log 而 api 正在写 api.7.log)。worker 侧关掉,
 * current.log 语义恢复为"api 当前日志";worker 排障直接 tail worker.N.log。
 */
const logger = pino({
  level: 'info',
  transport: {
    target: 'pino-roll',
    options: {
      file: path.join(LOGS_DIR, 'worker.log'),
      size: '20m',
      frequency: 'daily',
      limit: { count: 3 },
      mkdir: true,
      symlink: false,
    },
  },
})

let stopping = false
let runningTasks = new Map<number, TaskRow>()

// ---------- 心跳 ----------

function heartbeat(): void {
  try {
    const d = getDb()
    const now = new Date().toISOString()
    const upsert = (key: string, value: string) =>
      d.prepare(`
        INSERT INTO worker_heartbeat(key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `).run(key, value, now)
    const runningIds = [...runningTasks.keys()].join(',')
    upsert('last_tick_at', now)
    upsert('running_task_ids', runningIds)
    upsert('running_count', String(runningTasks.size))
    upsert('pid', String(process.pid))
    // 内存指标(2026-12-11 04-task 步骤 2.1,排障快照口径):worker 是常驻长跑
    // 进程,无内存指标时泄漏只能等 OOM 崩溃发现。tsx 跑的 node 进程,Buffer/
    // 堆外内存在 rss 里诚实体现(深度研究书发现七)。成本可忽略(每 30s 一次
    // process.memoryUsage())。**验收按排障快照,不按预警**:sweepAlerts 只消费
    // fail_count 与空 feed,无内存消费规则;告警规则/趋势图是独立任务(讨论书遗留)。
    const mem = process.memoryUsage()
    upsert('rss_mb', String(Math.round(mem.rss / 1024 / 1024)))
    upsert('heap_used_mb', String(Math.round(mem.heapUsed / 1024 / 1024)))
  } catch (e) {
    logger.error({ err: e }, 'heartbeat error')
  }
}

// ---------- 启动清扫 ----------

/**
 * gen-rss.mjs 临时垫片自清理(2026-12-11 08-task#2,深度研究书主方案):
 * 垫片是 004 第 9 条改名过渡(gen-rss.mjs -> gen-rss.ts)的临时保护,旧 worker
 * 还在 spawn 它,约定「worker 重启后删除」但一直无主。改为 worker 启动路径幂等
 * 自清理。
 *
 * 判据(2026-12-12 执行中暴露缺陷后收紧,两层):
 *  ① 测试守卫:W2RSS_DB_FILE 已设置 = 测试上下文(生产拉起不设该变量,db.ts:75),
 *     测试子进程一律不碰生产垫片。2026-12-11 深夜回归测试的 worker 子进程就是
 *     缺这一层守卫,把宿主旧 worker 还要 spawn 的垫片误删了(已 revert 恢复)。
 *  ② 旧 worker 已死:心跳表里本进程启动前记录的 pid(可能是旧 worker)若仍存活,
 *     说明旧代码进程还在、还在 spawn 垫片,不删。
 * 执行书原「rss_mb key 存在」判据保留但降级为必要条件之一(rss_mb 由 04-task
 * 步骤 2.1 起的心跳写入,本进程 heartbeat() 先跑、此刻必在);单独用它不充分——
 * 任何新代码进程(含测试子进程)都会写 rss_mb,不能证明宿主 worker 本体已换新。
 * 删除失败(如权限)只记日志,不阻断 worker 启动。
 */
function cleanupGenRssShim(prevWorkerPid: number | null): void {
  try {
    if (process.env.W2RSS_DB_FILE) return // 测试上下文,不碰生产垫片
    const shim = path.join(ROOT, 'scripts', 'gen-rss.mjs')
    if (!fs.existsSync(shim)) return
    const d = getDb()
    const rss = d.prepare(`SELECT value FROM worker_heartbeat WHERE key = 'rss_mb'`).get() as { value: string } | undefined
    if (!rss) return // 判据未达成:不该走到这里(heartbeat 先写 rss_mb),保守不删
    if (prevWorkerPid !== null && prevWorkerPid !== process.pid) {
      try {
        process.kill(prevWorkerPid, 0) // 存活探测
        logger.warn({ prevWorkerPid }, '旧 worker 进程仍存活,垫片 gen-rss.mjs 暂不清理')
        return
      } catch { /* ESRCH:旧进程已死,可删 */ }
    }
    fs.unlinkSync(shim)
    logger.info('垫片 gen-rss.mjs 已自清理(worker 本体已跑新代码)')
  } catch (e) {
    logger.error({ err: e }, '垫片 gen-rss.mjs 自清理失败(不阻断启动)')
  }
}


/**
 * 上次进程死掉的残留:
 *  - tasks 表 running 且 started_at 超龄(对应 mode 超时 + 宽限)-> 标 failed
 *  - tasks 表 running 且未超龄 -> 记 degraded 留痕(2026-12-11 03-task 步骤 1.4,
 *    H3-3c 换写法):进程重启后这些 running 实际已死(dsh 子进程随 worker 死),
 *    但状态停在 running,直到 sweepStaleTasks(agent.log 静默 20min 判)收敛。
 *    中间窗口该站同队列 pending 被同站不并发条件挡。记 degraded 留痕(一行,
 *    零风险);标 failed 交给 sweepStaleTasks 的日志静默判定——20min 后 dsh 若
 *    还活着会继续写 agent.log,静默判定自然不触发(天然带"孤儿检测"语义)。
 *    不直接标 failed + 重排:有孤儿 dsh 风险(worker 被单独重启而子进程存活时,
 *    标 failed 后重排的新任务与孤儿 dsh 并发写同一站点目录)。
 *  - sites 表 generating 但无 running 任务 -> 标 failed(旧"启动清扫"语义收敛到这里)
 *  - runs 表 running 且 started_at 超龄 -> 标 failed(2026-12-14 11-task 五节第 1 条:
 *    僵尸 run 清扫。worker 被 kill 后 runAgent 的 promise 永挂,finishRun 没机会跑,
 *    run 119/126 至今 running 无人收敛——sweepStaleTasks 只收敛 tasks 不收敛 runs。
 *    与四节对账巡检形成闭环:清扫收敛存量、对账捕获新增)
 *
 * isStartup 参数(2026-12-11 03-task 步骤 1.4):本函数也被周期 sweepTimer 每
 * 10min 调一次;「未超龄 running 记 degraded」只在进程启动时成立(重启后这些
 * running 实际已死),周期清扫时 running 是本进程正在管的任务,记 degraded 是
 * 告警垃圾。故 degraded 留痕仅 isStartup=true 时记。runs 清扫不受 isStartup
 * 影响(超龄判据与 tasks 清扫同语义,每轮都该查)。
 */
export function startupSweep(isStartup = false): { sweptTasks: number; sweptSites: number; sweptRuns: number } {
  const d = getDb()
  // WAL 启动 TRUNCATE(2026-12-11 04-task 步骤 2.2):重启后收回 WAL 残留磁盘
  // (实测 4.1MB,checkpoint 默认不缩文件)。只在进程启动时做(isStartup):
  // 此时 worker 还没领任务,是唯一可能撞读者的时刻;运行期再做就是讨论书否决
  // 的「定期 checkpoint」(autocheckpoint 复用页,WAL 平台化在约 4MB,官方文档
  // 「vast majority of cases, applications need not worry about the WAL file」)。
  // TRUNCATE 会阻塞 busy-handler 直到读者用完 WAL(深度研究书发现四):server 侧
  // 8s 轮询可能撞上,窗口毫秒到几十毫秒级、撞上仅某个请求慢一下,可接受。
  // 不改 PASSIVE——不保证截断,起不到重启归零作用。周期清扫(isStartup=false)
  // 不做,避免每 10min 一次的写阻塞窗口。
  if (isStartup) {
    try {
      d.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } catch (e) {
      // checkpoint 失败不阻断启动(库可能正被外部进程写);留痕即可
      logger.warn({ err: e }, 'startup wal_checkpoint(TRUNCATE) 失败')
      recordDegraded('wal-checkpoint', `启动 WAL TRUNCATE 失败: ${String(e).slice(0, 200)}`)
    }
  }
  let sweptTasks = 0
  let sweptSites = 0
  const now = Date.now()
  const running = listTasks({ status: 'running' })
  for (const t of running) {
    const timeoutMin = t.mode === 'fulltext' ? FULLTEXT_TIMEOUT_MIN : GENERATE_TIMEOUT_MIN
    const staleMs = (timeoutMin + STALE_GRACE_MIN) * 60_000
    const started = t.startedAt ? Date.parse(t.startedAt) : 0
    if (started && now - started > staleMs) {
      finishTask(t.id, { status: 'failed', error: `worker restart sweep: running > ${timeoutMin + STALE_GRACE_MIN}min` })
      sweptTasks++
      logger.child({ slug: t.slug, taskId: t.id, mode: t.mode }).warn('sweep: 超龄标 failed')
    } else if (isStartup) {
      // 未超龄 running:进程重启后实际已死,记 degraded 留痕(不直接标 failed,
      // 孤儿 dsh 风险见函数头注释;标 failed 交给 sweepStaleTasks 静默判定)。
      // verify 也记:启动时所有 running 都是上一进程孤儿,verify 同样已死,
      // 留痕真实有用(verify 不在 sweepStaleTasks 收敛路径里,孤儿只能靠人工)。
      logger.child({ slug: t.slug, taskId: t.id, mode: t.mode }).warn('sweep: running 未超龄,记 degraded(等 sweepStaleTasks 静默判定收敛)')
      recordDegraded('startup-sweep', `重启后 running 未超龄:task ${t.id}(${t.slug}/${t.mode}),dsh 子进程已随旧 worker 死,等 agent.log 静默判定收敛`, t.siteUid)
    }
  }
  // generating 站但无对应 running 任务 -> failed(可手动重新触发)
  const runningSlugs = new Set(listTasks({ status: 'running' }).map((t) => t.slug))
  const sites = d.prepare(`SELECT slug FROM sites WHERE status = 'generating'`).all() as { slug: string }[]
  for (const s of sites) {
    if (!runningSlugs.has(s.slug)) {
      patchSite(s.slug, { status: 'failed' })
      sweptSites++
      logger.child({ slug: s.slug }).warn('sweep: site generating 无任务,标 failed')
    }
  }
  // runs 表僵尸清扫(2026-12-14 11-task 执行书五节第 1 条):runs 表 running 且
  // started_at 超龄(mode 超时 + STALE_GRACE_MIN 宽限,与 tasks 清扫同语义)->
  // 标 failed。12-09 worker 被 kill 后 runAgent 的 promise 永挂、finishRun 没机会
  // 跑,run 119(cambricon fulltext)/run 126(d1ev maintain)至今 status=running
  // 无人收敛——sweepStaleTasks 只收敛 tasks 不收敛 runs。本清扫与四节对账巡检
  // 形成闭环:清扫收敛存量、对账捕获新增。
  // 注:agent 轨并发 1、任务串行,running 的 run 只可能是本进程正在管的任务;
  // 但超龄即说明该任务已死(本进程没在等它),标 failed 安全——finishRun 有
  // AND status='running' 保护(二节),与 runner 正常收尾撞不上(撞了也 no-op)。
  const runningRuns = d.prepare(`
    SELECT id, site_uid, mode, started_at FROM runs WHERE status = 'running'
  `).all() as { id: number; site_uid: string; mode: string; started_at: string }[]
  let sweptRuns = 0
  for (const r of runningRuns) {
    const timeoutMin = r.mode === 'fulltext' ? FULLTEXT_TIMEOUT_MIN : GENERATE_TIMEOUT_MIN
    const staleMs = (timeoutMin + STALE_GRACE_MIN) * 60_000
    const started = r.started_at ? Date.parse(r.started_at) : 0
    if (started && now - started > staleMs) {
      finishRun(r.id, { status: 'failed', error: `worker startup sweep: running 超龄 > ${timeoutMin + STALE_GRACE_MIN}min` })
      sweptRuns++
      logger.child({ runId: r.id, mode: r.mode }).warn('sweep: run running 超龄,标 failed')
    }
  }
  return { sweptTasks, sweptSites, sweptRuns }
}

// ---------- 任务执行 ----------

function inputForTask(t: TaskRow): RunInput | null {
  const meta = getMeta(t.slug)
  if (!meta) return null
  // startedAtMs:任务开始时刻(claimTask 写入的 started_at),供 runner 做 rss.xml
  // 新鲜度判定(2026-12-09 01-task #5a)。
  // taskId:落 runs.task_id(2026-12-11 02-task #6),排障可追溯触发任务。
  const base = { mode: t.mode as RunInput['mode'], id: meta.id, url: meta.url, interest: meta.interest, exclude: meta.exclude, startedAtMs: t.startedAt ? Date.parse(t.startedAt) : undefined, taskId: t.id }
  if (t.mode === 'maintain') return { ...base, sessionId: meta.sessionId }
  return base
}

/**
 * 失败任务自动重排(2026-12-09 review#6 + 01-task 执行书 #3):
 * 任务失败后,若该站未超重试上限,延迟冷却分钟重新入队同 mode 任务
 * (payload 记 retry 计数)。agent 轨(generate/maintain/fulltext)与 refresh
 * 轨都走这里,但冷却分开:agent 轨 AUTO_RETRY_COOLDOWN_MIN(30min,重试烧
 * LLM 要保守),refresh 轨 REFRESH_RETRY_COOLDOWN_MIN(10min,不烧 LLM 可激进)。
 * 人工重新入队会重置 retry 计数(payload 无 retry 字段从 0 起),视为人工接管
 * (01-task 补 C:接受该语义,不做跨任务计数)。
 * 限流:每站累计重排 <= AUTO_RETRY_MAX 次;notBefore 冷却避免立即重试打满。
 * 重排事件推送 webhook(若配置)。
 *
 * 预算载体(2026-12-11 03-task 步骤 1.2,M5+H3 合并):预算判断从 payload.retry
 * 改为 max(payload.retry, 旧任务行 attempts)。attempts 是跨重启唯一可靠的计数
 * (claimTask 认领即 +1);autoRequeue 重排是新任务行(payload.retry 从 0 起),
 * 旧行的 attempts 停在被认领次数。用 max 两者堵住「清扫→重排→又卡死」每轮
 * 新预算的洞。注意:单行 attempts 只反映这一行被认领几次,不聚合站级预算
 * (深度研究书第四节;站级聚合缓做,等真出现"同站反复烧预算"场景再加)。
 *
 * singleton 被挡时记 degraded(2026-12-11 03-task 步骤 1.5,M4 场景 2):
 * enqueueTask 返回 queued=false(同站同 mode 已有 pending)时留痕,防预算被吞。
 *
 * 导出供 scheduler.sweepStaleTasks 调用(2026-12-11 03-task 步骤 1.3):
 * worker.ts↔scheduler.ts 互为引用,沿用 diag.ts↔db.ts 先例——双方都只在
 * 函数体内调用对方导出,不在模块初始化时调用,ESM 函数声明提升下安全。
 */
export function autoRequeue(t: TaskRow, error: string): void {
  const log = logger.child({ slug: t.slug, taskId: t.id, mode: t.mode })
  if (AUTO_RETRY_MAX <= 0) return
  const retry = Number(t.payload?.retry ?? 0)
  const budget = Math.max(retry, t.attempts ?? 0)
  if (budget >= AUTO_RETRY_MAX) {
    log.error(`失败且已达重排上限 ${AUTO_RETRY_MAX}(retry=${retry},attempts=${t.attempts ?? 0}),不再自动重试:${(error ?? '').slice(0, 120)}`)
    return
  }
  const cooldownMin = t.mode === 'refresh' ? REFRESH_RETRY_COOLDOWN_MIN : AUTO_RETRY_COOLDOWN_MIN
  const notBefore = new Date(Date.now() + cooldownMin * 60_000).toISOString()
  const r = enqueueTask(t.slug, t.mode, { retry: retry + 1, reason: 'auto-requeue' }, undefined, notBefore)
  if (r.queued) {
    log.warn(`失败,第 ${retry + 1}/${AUTO_RETRY_MAX} 次自动重排(${cooldownMin}min 后):${(error ?? '').slice(0, 120)}`)
    void notify({
      title: `[web2rss] ${t.slug}/${t.mode} 失败,自动重排 ${retry + 1}/${AUTO_RETRY_MAX}`,
      detail: `原因:${(error ?? '').slice(0, 200)};${cooldownMin} 分钟后重试;完整日志见 logs/worker.log 与 sites/${t.slug}/`,
      extra: { slug: t.slug, mode: t.mode, retry: retry + 1 },
    })
  } else {
    // singleton 挡掉(同站同 mode 已有 pending):记 degraded 留痕防预算被吞
    // (03-task 步骤 1.5;与 01-task #9 留痕风格一致)。
    log.warn('重排被 singleton 挡掉(同站同 mode 已有 pending),记 degraded')
    recordDegraded('auto-requeue', `重排被 singleton 挡掉:${t.slug}/${t.mode}(task ${t.id}),该站同 mode 已有 pending`, t.siteUid)
  }
}

/**
 * verify 错峰闸门(2026-12-09 01-task #6,从 server.ts 搬到 worker 侧):
 * verify 判定碰 ollama,与 agent 轨共用同一模型(NUM_PARALLEL=1),并发会互相
 * 拖慢。开跑前若 agent 轨有 running 任务则等待其让出(每 15s 查一次 tasks 表,
 * 跨进程可见)。
 *
 * 「等而不超时」(2026-12-11 03-task 步骤 2.3,M6):VERIFY_GATE_MAX_MS <= 0 时
 * 无限等,agent 轨空了自然跑。旧「最多等 30min 超时照跑」与 agent 轨 20-120min
 * 任务对撞几乎必然超时照跑,与「串行防抢模型」设计意图相反;verify 是人工触发
 * 的排队任务,晚跑几分钟无业务损失,并发抢 ollama 才是真代价。VERIFY_GATE_MAX_MS
 * 保留作降级开关:设 >0 = 最多等这么久照跑(旧行为),设 0 = 无限等(默认)。
 * VERIFY_GATE_* 已集中到 config.ts(01-task #10)。
 */

async function agentTrackBusy(): Promise<boolean> {
  const d = getDb()
  const n = Number((d.prepare(
    `SELECT COUNT(*) AS n FROM tasks WHERE queue = 'agent' AND status = 'running'`,
  ).get() as any)?.n ?? 0)
  return n > 0
}

// 导出供 03-task 步骤 2.3 闸门单测(scripts/test-gate-03.ts)验证等待语义。
export async function waitForAgentIdle(tag: string): Promise<void> {
  const t0 = Date.now()
  while (VERIFY_GATE_MAX_MS <= 0 || Date.now() - t0 < VERIFY_GATE_MAX_MS) {
    if (!(await agentTrackBusy())) return
    logger.warn({ verifyTag: tag }, `agent 轨在跑,等待错峰(已等 ${Math.round((Date.now() - t0) / 1000)}s)`)
    await new Promise((r) => setTimeout(r, VERIFY_GATE_POLL_MS))
  }
  logger.warn({ verifyTag: tag }, `等待错峰超降级上限 ${Math.round(VERIFY_GATE_MAX_MS / 60000)}min,照跑`)
}

/** 执行一个已认领的任务。refresh 走零 token 刷新器,verify 走核验判定,其余走 runAgent。 */
async function runTask(t: TaskRow): Promise<void> {
  runningTasks.set(t.id, t)
  // 任务级 child binding(2026-12-11 05-task 执行书第 1 组):slug/taskId/mode
  // 绑一次,后续行自动携带,与 api 侧共享可 join 字段(意见书一节建议)。
  const log = logger.child({ slug: t.slug, taskId: t.id, mode: t.mode })
  if (t.mode === 'verify') {
    // verify 收编(2026-12-09 01-task #6):api 只入队,worker 认领执行。
    // verify.ts 继续管判定状态(verify/<taskId>.json 逐条写回),tasks 表只管
    // 调度与恢复;worker 认领后错峰(等 agent 轨让出 ollama),调 runVerify,
    // 结束 finishTask。重启可恢复:任务在 tasks 表,worker 重启后重新认领。
    const taskId = String(t.payload.taskId ?? '')
    const t0 = Date.now()
    try {
      await waitForAgentIdle(`verify ${taskId}`)
      // onProgress(2026-12-11 05-task 执行书第 1 组,意见书二节):逐条判定
      // 降 pino debug 级(全量一轮 2305 条/~338KB,逐条 info 会淹没"纯失败流",
      // 深度研究书发现六);每站完成写一行 info 汇总(见 verify.ts 站内计数),
      // 断点续跑排障:同站出现两次 done 行即说明重判了。
      await runVerify({
        taskId,
        interest: String(t.payload.interest ?? ''),
        exclude: String(t.payload.exclude ?? ''),
        sites: Array.isArray(t.payload.sites) ? (t.payload.sites as string[]) : undefined,
        limit: Number(t.payload.limit ?? 0) || 0,
        model: t.payload.model ? String(t.payload.model) : undefined,
      }, (vTaskId, sid, rec) => {
        log.debug({ verifyTaskId: vTaskId, site: sid, label: rec.label }, 'verify-item')
      }, (vTaskId, sid, items) => {
        const c = { PASS: 0, BLOCK: 0, UNKNOWN: 0 }
        for (const it of items) c[it.label]++
        log.info({ verifyTaskId: vTaskId, site: sid, items: items.length, ...c },
          `verify ${vTaskId} site ${sid} done: ${items.length} items (PASS=${c.PASS} BLOCK=${c.BLOCK} UNKNOWN=${c.UNKNOWN})`)
      })
      finishTask(t.id, { status: 'ok', error: null })
      // 完成行带全局统计(执行书第 1 组:counts 从 verify/<taskId>.json 现算,
      // 与 CLI 分支 verify.ts 同款逻辑;抽成导出函数 verifyCountsOf 复用)。
      const st = loadVerifyState(taskId)
      const counts = st ? verifyCountsOf(st) : { PASS: 0, BLOCK: 0, UNKNOWN: 0 }
      log.info({ verifyTaskId: taskId, durationMs: Date.now() - t0, ...counts }, `verify ${taskId} 完成 耗时 ${Math.round((Date.now() - t0) / 1000)}s`)
    } catch (e) {
      finishTask(t.id, { status: 'failed', error: `${String(e).slice(0, 500)};完整日志见 logs/worker.log(task ${t.id},${t.enqueuedAt})` })
      log.error({ err: e, verifyTaskId: taskId }, `verify ${taskId} 异常`)
    } finally {
      runningTasks.delete(t.id)
    }
    return
  }
  if (t.mode === 'refresh') {
    const t0 = Date.now()
    try {
      const r = await runRefresh(t.slug, String(t.id), t.enqueuedAt)
      finishTask(t.id, { status: r.ok ? 'ok' : 'failed', error: r.error ?? null })
      // 成功=info、失败=error(级别归位,意见书一节):grep level:50 即纯失败流
      const lvl = r.ok ? log.info.bind(log) : log.error.bind(log)
      lvl({ ok: r.ok, items: r.items, durationMs: Date.now() - t0, ...(r.error ? { error: r.error.slice(0, 200) } : {}) },
        `refresh ${t.slug} ok=${r.ok} items=${r.items} 耗时 ${Math.round((Date.now() - t0) / 1000)}s${r.error ? ' — ' + r.error.slice(0, 120) : ''}`)
      // refresh 失败限流重排(2026-12-09 01-task 执行书 #3):不烧 LLM,冷却
      // REFRESH_RETRY_COOLDOWN_MIN(10min),最多 AUTO_RETRY_MAX 次重排后靠
      // fail_count≥3 告警人工介入。成功路径不重排(scheduler 按 next_fetch_at 再排)。
      if (!r.ok) autoRequeue(t, r.error ?? 'refresh failed')
    } catch (e) {
      // 截断点带日志指针(2026-12-09 01-task 执行书 #4a):带 slug 与任务时间,避免翻到上一轮日志
      finishTask(t.id, { status: 'failed', error: `${String(e).slice(0, 500)};完整日志见 logs/worker.log 与 sites/${t.slug}/refresh.log(task ${t.id},${t.enqueuedAt})` })
      log.error({ err: e }, `refresh ${t.slug} 异常`)
      autoRequeue(t, String(e))
    } finally {
      runningTasks.delete(t.id)
    }
    return
  }
  patchSite(t.slug, { status: 'generating' })
  const input = inputForTask(t)
  if (!input) {
    finishTask(t.id, { status: 'failed', error: `site ${t.slug} meta 不存在` })
    patchSite(t.slug, { status: 'failed' })
    log.error('site meta 不存在')
    return
  }
  const t0 = Date.now()
  try {
    // 2026-12-14 11-task 主修(执行书一节):worker 不再读库落 tasks——runAgent
    // 返回判定结果,worker 用它 finishTask。此前 getMeta(slug).lastRun.ok 是
    // 「事后读」,latestRunOf 的三个洞(不过滤 mode/不认 task_id/事后读)让
    // 「最近一条」口径可能读到别的 run;12-09 的 8 对记反即此类结构性错位
    // (深度研究书发现一:旧版 worker 读迁移化石列冻结值落 tasks)。返回值化后
    // 两表同源,「重读错位」在类型上不可能再发生。
    const r = await runAgent(input, {})
    const ok = r.ok
    finishTask(t.id, { status: ok ? 'ok' : 'failed', error: ok ? null : r.error ?? 'agent failed' })
    const lvl = ok ? log.info.bind(log) : log.error.bind(log)
    lvl({ ok, durationMs: Date.now() - t0, ...(ok ? {} : { error: (r.error ?? 'agent failed').slice(0, 200) }) },
      `${t.mode} ${t.slug} 结束 ok=${ok} 耗时 ${Math.round((Date.now() - t0) / 1000)}s`)
    // 告警闭环(2026-12-09 意见书#11):generate/maintain/fulltext 成功熄同站
    // stale_task 告警(半截任务被重排跑通 = 告警所述问题已解决)。
    // 按类对齐,不跨类误熄;refresh 类告警由 refresh 成功路径熄(见 refresh.ts)。
    if (ok) {
      const site = getSiteBySlug(t.slug)
      if (site) {
        resolveAlerts(site.uid, 'stale_task')
        // 02-task #1a:agent 刚产出的 feed 不该被 scheduler 立即重排 refresh。
        // 成功收尾把 next_fetch_at 推到 now + interval_minutes(与 refresh 成功
        // 路径 recordRefresh 同款)。fail_count 不清:agent 成功不等于网络刷新成功,
        // 保留失败计数语义(refresh_fail 告警仍按 fail_count 走)。
        const intervalMin = Number(
          (getDb().prepare('SELECT interval_minutes FROM sites WHERE uid = ?').get(site.uid) as any)?.interval_minutes ?? 720,
        )
        getDb().prepare('UPDATE sites SET next_fetch_at = ? WHERE uid = ?')
          .run(new Date(Date.now() + intervalMin * 60_000).toISOString(), site.uid)
      }
    }
    if (!ok) autoRequeue(t, r.error ?? 'agent failed')
  } catch (e) {
    // 截断点带日志指针(2026-12-09 01-task 执行书 #4a):带 slug 与任务时间,避免翻到上一轮日志
    finishTask(t.id, { status: 'failed', error: `${String(e).slice(0, 500)};完整日志见 logs/worker.log 与 sites/${t.slug}/agent.log(task ${t.id},${t.enqueuedAt})` })
    log.error({ err: e }, `${t.mode} ${t.slug} runner 异常`)
    // 异常路径补 degraded 留痕(2026-12-14 11-task 执行书一节/A5):runAgent 抛
    // 异常且 finishRun 没跑到的路径,runs 表可能无对应行(两表数量对不上,排障
    // 查不到)。拍板:不在 catch 里新开 runs 行——runAgent 在 startRun 之后
    // finishRun 之前抛时 worker 拿不到已开 runId,再开一条会双 run 行撞行;
    // degraded 更简单无撞行风险。「每个 task 终态都有对应 run 行」的完整性由
    // 对账巡检(B 节)兜住——巡检发现「task 终态无对应 run」即告警。
    recordDegraded('runAgent-throw', `runAgent 抛异常,runs 表可能无对应行:${String(e).slice(0, 200)}`, t.siteUid)
    // 纵深防御(2026-12-09 01-task 收尾 5.1/#1):runAgent 抛异常时显式回写
    // sites.status,不留 generating 中间态。正常路径(runner 内部)已回写 status,
    // 这里只兜 runner 自身抛异常的情况(站点会停在 generating 靠周期清扫兜底,
    // 显式回写更快收敛)。maintain/fulltext 的 ready 回退在 runner 内部,不冲突。
    patchSite(t.slug, { status: 'failed' })
    autoRequeue(t, String(e))
  } finally {
    runningTasks.delete(t.id)
    writeMetaMirror(t.slug)
  }
}

/**
 * 每队列一个独立 worker 循环(仿 AIHOT boss.work(queue, {localConcurrency}))。
 * 各队列按自己的并发上限认领任务,互不阻塞:
 *  - agent 轨锁 1(浏览器会话独占 + ollama 串行)
 *  - refresh 轨 16 并发(主机压测饱和点,同站不并发由 claimTask 保证)
 *  - verify 1(ops 轨已删,2026-12-11 03-task 步骤 3.2,L7:无生产者空转)
 * 一个队列空转不影响其它队列领任务。
 */
const QUEUE_POLL_MS: Record<QueueName, number> = {
  agent: 5_000,
  refresh: 1_000,
  verify: 5_000,
}

async function queueLoop(queue: QueueName): Promise<void> {
  const pollMs = QUEUE_POLL_MS[queue]
  let inFlight = 0
  const cap = QUEUES[queue].concurrency
  while (!stopping) {
    if (inFlight >= cap) {
      await sleep(pollMs)
      continue
    }
    const t = claimTask(queue)
    if (!t) {
      await sleep(pollMs)
      continue
    }
    inFlight++
    // 同队列内并发执行(上限 cap);跨队列天然并行
    void runTask(t)
      .catch((e) => logger.error({ queue, taskId: t.id, slug: t.slug, mode: t.mode, err: e }, `${queue} task error`))
      .finally(() => { inFlight-- })
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// ---------- 入口 ----------

export async function startWorker(): Promise<void> {
  const sweep = startupSweep(true)
  // 来源标记(2026-12-15 12-task B2):启动日志行带 launchedBy,机器可读地回答
  // 「这个进程是谁拉的」(start-both / watchdog / unknown=人工直跑)。
  logger.info({ pid: process.pid, launchedBy: process.env.W2RSS_LAUNCHED_BY ?? 'unknown', sweptTasks: sweep.sweptTasks, sweptSites: sweep.sweptSites, sweptRuns: sweep.sweptRuns }, 'started')

  // 垫片自清理判据要在心跳覆盖 pid 之前取「上一个 worker 的 pid」(见 cleanupGenRssShim 注释)
  let prevWorkerPid: number | null = null
  try {
    const row = getDb().prepare(`SELECT value FROM worker_heartbeat WHERE key = 'pid'`).get() as { value: string } | undefined
    if (row) {
      const n = Number(row.value)
      if (Number.isFinite(n) && n > 0 && n !== process.pid) prevWorkerPid = n
    }
  } catch { /* 读不到就不做存活探测,退化为只查 rss_mb */ }

  const hb = setInterval(() => heartbeat(), HEARTBEAT_INTERVAL_MS)
  hb.unref()
  heartbeat()
  cleanupGenRssShim(prevWorkerPid)

  // 定期清扫(运行中的超龄任务;与启动清扫同一逻辑)
  const sweepTimer = setInterval(() => {
    try { startupSweep() } catch (e) {
      logger.error({ err: e }, 'sweep error')
      // 降级留痕(2026-12-09 01-task 执行书 #9):清扫异常不再只裸文本日志
      recordDegraded('sweep', `周期清扫异常: ${String(e).slice(0, 200)}`)
    }
    // 欠全文自动重排(2026-12-14 13-task):与 startupSweep 并列调用、各自
    // try/catch——一个炸不连累另一个;不改 startupSweep 返回契约。
    try { backfillFulltext() } catch (e) {
      logger.error({ err: e }, 'backfill sweep error')
      recordDegraded('backfill-fulltext', `欠全文重排清扫异常: ${String(e).slice(0, 200)}`)
    }
    // feed 健康巡检(2026-12-18 issue #8):与 backfill 并列调用、各自 try/catch。
    // 扫 ready 站的 rss.xml 存在性/可读性 + 内容异常(骤减/无更新/栏目漂移),
    // 告警自动闭环(恢复即熄)。与 sweepAlerts(30min)分开:feed 健康是 10min
    // 级巡检,骤减/漂移要尽快暴露,不等告警扫描周期。
    try { sweepFeedHealth() } catch (e) {
      logger.error({ err: e }, 'feed health sweep error')
      recordDegraded('feed-health', `feed 健康巡检异常: ${String(e).slice(0, 200)}`)
    }
  }, SWEEP_INTERVAL_MS)
  sweepTimer.unref()

  // 定时模块:到期站入队 refresh(只生产不执行)
  const schedulerTimer = setInterval(() => {
    try {
      const r = scheduleDueSites()
      if (r.enqueued) logger.info({ enqueued: r.enqueued }, 'scheduler: 入队 refresh')
    } catch (e) { logger.error({ err: e }, 'scheduler error') }
  }, SCHEDULER_INTERVAL_MS)
  schedulerTimer.unref()

  // 半截任务对账(agent.log 静默)
  const staleTimer = setInterval(() => {
    try { sweepStaleTasks() } catch (e) { logger.error({ err: e }, 'stale sweep error') }
  }, SWEEP_INTERVAL_MS)
  staleTimer.unref()

  // 告警扫描(fail_count/空 feed)
  const alertTimer = setInterval(() => {
    try { sweepAlerts() } catch (e) { logger.error({ err: e }, 'alert sweep error') }
  }, ALERT_INTERVAL_MS)
  alertTimer.unref()

  // 对账巡检(tasks 终态 vs runs 状态,2026-12-14 11-task 四节/B3):启动时先跑
  // 一次全量,之后每 RECONCILE_INTERVAL_MS(默认 1h)一次。独立低频周期不挂
  // SWEEP_INTERVAL_MS(10min)——对账是事后审计非实时告警,高频对不会再变的历史
  // 矛盾行只产生重复告警噪音。异常兜底:try/catch + recordDegraded。
  try {
    const r0 = reconcileRuns()
    logger.info({ checked: r0.checked, mismatches: r0.mismatches }, 'reconcile: 启动全量对账')
  } catch (e) {
    logger.error({ err: e }, 'reconcile: 启动全量对账异常')
    recordDegraded('reconcile', `启动全量对账异常: ${String(e).slice(0, 200)}`)
  }
  const reconcileTimer = setInterval(() => {
    try {
      const r = reconcileRuns()
      if (r.mismatches) logger.warn({ checked: r.checked, mismatches: r.mismatches }, 'reconcile: 发现状态不一致')
    } catch (e) {
      logger.error({ err: e }, 'reconcile error')
      recordDegraded('reconcile', `周期对账异常: ${String(e).slice(0, 200)}`)
    }
  }, RECONCILE_INTERVAL_MS)
  reconcileTimer.unref()

  const shutdown = async (sig: string) => {
    if (stopping) return
    stopping = true
    logger.info({ sig, running: runningTasks.size }, `${sig} received, 停止领新任务${runningTasks.size ? `,等 ${runningTasks.size} 个在跑任务收尾` : ''}`)
    // 等在跑任务:按任务类型分别计时(2026-12-10 意见书#12.2)——refresh 任务
    // 不再等 generate 的 130min 上限。每任务截止 = startedAt + 对应 mode 超时
    // + 宽限;全部收尾或全部到点即退出(runner 自身有超时总闸兜底)。
    const modeTimeoutMin = (mode: string): number =>
      mode === 'refresh' ? REFRESH_TIMEOUT_MS / 60_000
        : mode === 'fulltext' ? FULLTEXT_TIMEOUT_MIN
        : GENERATE_TIMEOUT_MIN
    const deadlineOf = (t: TaskRow): number => {
      const started = t.startedAt ? Date.parse(t.startedAt) : Date.now()
      return started + (modeTimeoutMin(t.mode) + STALE_GRACE_MIN) * 60_000
    }
    while (runningTasks.size) {
      const nowMs = Date.now()
      if ([...runningTasks.values()].every((t) => nowMs >= deadlineOf(t))) break
      await sleep(5_000)
    }
    if (runningTasks.size) {
      logger.warn({ running: runningTasks.size }, `停机等待到点,仍有 ${runningTasks.size} 个在跑任务,退出交给 runner 总闸收尾`)
    }
    logger.info('stopped')
    // transport 是异步写(pino worker 线程),退出前 flush 防最后一批日志丢失
    await new Promise<void>((resolve) => logger.flush(() => resolve()))
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))

  // 每队列一个独立循环(按资源分轨,各队列并发见 QUEUES)
  await Promise.all((Object.keys(QUEUES) as QueueName[]).map((q) => queueLoop(q)))
}

// 直接运行(this 模块作为入口)时启动 worker
const isMain = process.argv[1] && import.meta.url === `file://${path.resolve(process.argv[1])}`
if (isMain) {
  startWorker().catch(async (e) => {
    logger.error({ err: e }, 'fatal')
    await new Promise<void>((resolve) => logger.flush(() => resolve()))
    process.exit(1)
  })
}
