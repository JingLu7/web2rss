import fs from 'node:fs'
import path from 'node:path'
import { getDb, countRssItems, countFulltextItems, latestFeedWrite } from './db.js'
import { enqueueTask, listTasks, finishTask } from './tasks.js'
import { ROOT, SITES_DIR, LOG_IDLE_MS, AUTO_RETRY_MAX, BACKFILL_FULLTEXT_THRESHOLD, BACKFILL_FULLTEXT_MAX_RETRY, BACKFILL_FULLTEXT_COOLDOWN_MIN } from './config.js'
import { recordDegraded } from './diag.js'
import { notify } from './notify.js'
// autoRequeue 接入(2026-12-11 03-task 步骤 1.3):清扫标 failed 后接自动重排,
// 补「失败自动重排」设计意图(01-task #3)的重试真空。worker.ts 已 import 本
// 模块,互为引用沿用 diag.ts↔db.ts 先例(双方只在函数体内调用对方导出,
// 不在模块初始化时调用,ESM 函数声明提升下安全)。
import { autoRequeue } from './worker.js'

/**
 * 定时模块(v2):worker 内的三个周期任务。只生产任务/写告警,绝不执行任务
 * (执行归 pump)。所有函数是纯数据操作,可单测。
 */

// ---------- scheduler.tick:到期站入队 refresh ----------

/**
 * 扫 status=ready 且 next_fetch_at 过期(或为空)的站,每站入队一个 refresh。
 * singleton 语义由 enqueueTask 保证(同站已有 pending refresh 则跳过)。
 * 入队成功后把 next_fetch_at 推后 interval_minutes,防风暴。
 */
export function scheduleDueSites(): { enqueued: number } {
  const d = getDb()
  const now = new Date().toISOString()
  const rows = d.prepare(`
    SELECT uid, slug FROM sites
    WHERE status = 'ready' AND (next_fetch_at IS NULL OR next_fetch_at <= ?)
    ORDER BY next_fetch_at NULLS FIRST, updated_at DESC
    LIMIT 40
  `).all(now) as { uid: string; slug: string }[]
  let enqueued = 0
  for (const r of rows) {
    const res = enqueueTask(r.slug, 'refresh')
    if (res.queued) {
      enqueued++
      const site = d.prepare(`SELECT interval_minutes FROM sites WHERE uid = ?`).get(r.uid) as { interval_minutes: number }
      const next = new Date(Date.now() + Number(site.interval_minutes ?? 720) * 60_000).toISOString()
      d.prepare(`UPDATE sites SET next_fetch_at = ? WHERE uid = ?`).run(next, r.uid)
    }
  }
  return { enqueued }
}

// ---------- health.sweep:半截任务对账 ----------

// LOG_IDLE_MS 已集中到 config.ts(2026-12-09 01-task #10):判"日志静默"。

/**
 * 对账 running 任务:agent.log 超过 20min 无写入 = LLM 卡死或进程已死。
 * 标 failed 并记 alert(kind=stale_task),日志提示"待续会话"。
 * 注意:不自动续会话(那是人工/告警决策),只把状态收敛。
 */
export function sweepStaleTasks(): { swept: number } {
  const d = getDb()
  const running = listTasks({ status: 'running' })
  let swept = 0
  for (const t of running) {
    // refresh 有 10min 超时总闸,不算半截;verify 不写 agent.log(2026-12-11
    // 03-task 步骤 1.1):verify 任务 site_uid=NULL、slug='',logPath 会拼成不存在的
    // sites/agent.log → statSync 抛异常 → idleMs=Infinity → 必被误标 failed,且
    // 误标后 recordAlert(site_uid=NULL) 撞 alerts.site_uid NOT NULL 约束抛异常、
    // verify 又不在任何 autoRequeue 路径里。跳过 verify 同时堵住这三条连带伤害。
    if (t.mode === 'refresh' || t.mode === 'verify') continue
    const logPath = path.join(SITES_DIR, t.slug, 'agent.log')
    let idleMs = Infinity
    try {
      idleMs = Date.now() - fs.statSync(logPath).mtimeMs
    } catch { /* 日志不存在:按卡死处理 */ }
    if (idleMs >= LOG_IDLE_MS) {
      finishTask(t.id, { status: 'failed', error: `stale: agent.log 静默 ${Math.round(idleMs / 60000)}min,待续会话或重新生成` })
      recordAlert(t.siteUid, 'stale_task', `task ${t.id} (${t.mode}) agent.log 静默 ${Math.round(idleMs / 60000)}min`)
      swept++
      console.error(`[scheduler] sweep: task ${t.id} (${t.slug}/${t.mode}) 日志静默 ${Math.round(idleMs / 60000)}min,标 failed`)
      // 失败路径接 autoRequeue(2026-12-11 03-task 步骤 1.3):清扫只 finishTask
      // + recordAlert + notify,不调 autoRequeue——半截任务被清扫标 failed 后
      // 无自动补救,站点等下一轮 next_fetch_at(默认 12h)或人工,与「失败自动
      // 重排」设计意图(01-task #3)不一致。预算载体在 autoRequeue 内(步骤 1.2
      // 的 max(payload.retry, attempts)),同一站不会因预算重置无限重排。
      autoRequeue(t, `stale: agent.log 静默 ${Math.round(idleMs / 60000)}min`)
      void notify({
        title: `[web2rss] ${t.slug}/${t.mode} 半截任务`,
        detail: `agent.log 静默 ${Math.round(idleMs / 60000)}min,已标 failed;worker 会自动重排(限流),或人工续会话`,
        extra: { slug: t.slug, mode: t.mode, taskId: t.id, kind: 'stale_task' },
      })
    }
  }
  return { swept }
}

// ---------- alert.sweep:失败与空 feed 告警 ----------

interface AlertRow {
  id: number
  siteUid: string
  kind: string
  detail: string | null
  createdAt: string
  resolved: number
}

function recordAlert(siteUid: string, kind: string, detail: string): void {
  const d = getDb()
  // 同站同 kind 未解决的告警不重复记
  const existing = d.prepare(`SELECT id FROM alerts WHERE site_uid = ? AND kind = ? AND resolved = 0`).get(siteUid, kind)
  if (existing) return
  d.prepare(`INSERT INTO alerts(site_uid, kind, detail, created_at) VALUES (?, ?, ?, ?)`)
    .run(siteUid, kind, detail, new Date().toISOString())
}

/**
 * 失败形态归类(2026-12-11 07-task M7,意见书 M7 轻量方案):
 * refresh_fail 告警原文案「可能站点改版/反爬」一档切不出两种处置——
 * 「站点改版」该走 maintain 修解析,「站点下线/被劫持」该换源或归档,
 * 处置完全不同。refresh.log 的 stderr 段已有线索(mvision 劫持判定/
 * chuandong 超时/0 条解析),这里读最后一个失败段归类,告警 detail 带上一行。
 *
 * 归类顺序即优先级(先具体后泛化):劫持/停放 -> 反爬 -> 解析 0 条 -> 网络/超时。
 * 只读文件、无副作用;读不到日志/无失败段返回 null(告警退回原文案,不漏告)。
 * 导出供 scripts/test-07-m7.ts 验证归类语义。
 */
export function classifyRefreshFailure(slug: string): string | null {
  try {
    const p = path.join(SITES_DIR, slug, 'refresh.log')
    const t = fs.readFileSync(p, 'utf8')
    // 取最后一个非空段(与 appendRefreshLog 的段头格式一致)
    const segs = t.split(/(?==== refresh )/).filter((s) => s.trim())
    const last = segs[segs.length - 1]
    if (!last || !/\(exit [1-9]/.test(last)) return null
    if (/劫持|停放|改用途|博彩|冒用/.test(last)) return '疑似站点被劫持/停放/改用途(域名已不可用,建议换源或归档)'
    if (/WAF|429|反爬|挑战|HTTP 40[36]/.test(last)) return '疑似反爬拦截(403/429/WAF,可试 maintain 换分支)'
    if (/0 条|未解析|解析不到|无条目|过滤后共 0/.test(last)) return '解析 0 条(站点可能改版,适合 maintain 修解析)'
    if (/abort|timeout|ETIMEDOUT|ECONN|ENOTFOUND|EAI_AGAIN|fetch failed/.test(last)) return '网络/超时失败(站点可能暂时不可达,可稍后重刷)'
    return '失败原因未归类(见 sites/' + slug + '/refresh.log 最后一段)'
  } catch {
    return null // 日志不存在/读不了:退回原文案,不漏告
  }
}

/**
 * 扫两类异常:
 *  - refresh_fail:fail_count >= 3(连续失败 3 次)
 *  - empty_feed:内容判据(2026-12-11 02-task #1b)——fail_count>=2 且
 *    last_refresh_ok=0 只是候选;rss.xml 存在且 <item> 计数 >= 1 则放行
 *    (empty_feed 字面语义是「feed 无条目」,有 1 条就不该叫 empty;
 *    「feed 是否健康」由 stale 类告警回答,stale_feed 缺失记遗留)。
 *    文件读失败(countRssItems 返回 -1)按「无法确认」处理:宁可告警不可漏告警。
 *    mtime 判据放弃(深挖点一实测 china-vision/chuandong 仍误报,跨机器/时区不可靠)。
 * 已解决的告警(resolved=1)不重复;新异常自动记。
 * 新告警产生时若配置了 W2RSS_NOTIFY_WEBHOOK 则推送通知(review#3,fire-and-forget,失败不影响扫描)。
 */
export function sweepAlerts(): { newAlerts: number } {
  const d = getDb()
  let newAlerts = 0
  const sites = d.prepare(`
    SELECT uid, slug, fail_count, last_refresh_ok, last_refresh_at FROM sites
    WHERE status = 'ready' AND (fail_count >= 2 OR last_refresh_ok = 0)
  `).all() as { uid: string; slug: string; fail_count: number; last_refresh_ok: number | null; last_refresh_at: string | null }[]
  for (const s of sites) {
    if (Number(s.fail_count) >= 3) {
      const before = countOpenAlerts(s.uid, 'refresh_fail')
      // 失败形态归类(2026-12-11 07-task M7):告警带一行处置线索,
      // 区分「站点改版(走 maintain)」与「站点下线/被劫持(换源/归档)」
      const cls = classifyRefreshFailure(s.slug)
      recordAlert(s.uid, 'refresh_fail', `${s.slug} 连续失败 ${s.fail_count} 次${cls ? ';' + cls : ''}`)
      if (countOpenAlerts(s.uid, 'refresh_fail') > before) {
        newAlerts++
        void notify({
          title: `[web2rss] ${s.slug} 刷新连续失败 ${s.fail_count} 次`,
          detail: (cls ? cls + ';' : '可能站点改版/反爬;') + '可 POST /api/subscriptions/' + s.slug + '/maintain 触发 agent 修复',
          extra: { slug: s.slug, kind: 'refresh_fail', failCount: Number(s.fail_count) },
        })
      }
    }
    if (Number(s.last_refresh_ok) === 0 && Number(s.fail_count) >= 2) {
      // 02-task #1b 内容判据 + 第 3 组同源化:
      //  - 有 feed_write 记录(三写入方落盘后都记)→ 读最后一次写入的 items,
      //    >=1 放行;无记录或 items 为 null 按无法确认处理;
      //  - 无 feed_write 记录(存量站首条写入前)→ 回退文件判据:rss.xml 存在且
      //    <item> >= 1 放行;countRssItems -1(缺失/读失败)按无法确认仍告警。
      // 阈值 1(对齐 empty_feed 字面语义);mtime 判据放弃(深挖点一实测无效)。
      const fw = latestFeedWrite(s.uid)
      if (fw) {
        if (fw.items != null && fw.items >= 1) continue
      } else {
        if (countRssItems(s.slug) >= 1) continue
      }
      const before = countOpenAlerts(s.uid, 'empty_feed')
      recordAlert(s.uid, 'empty_feed', `${s.slug} rss.xml 无条目或不存在`)
      if (countOpenAlerts(s.uid, 'empty_feed') > before) {
        newAlerts++
        void notify({
          title: `[web2rss] ${s.slug} feed 无条目`,
          detail: '站点可能安静或结构变化;检查 sites/' + s.slug + '/rss.xml',
          extra: { slug: s.slug, kind: 'empty_feed' },
        })
      }
    }
  }
  return { newAlerts }
}

function countOpenAlerts(siteUid: string, kind: string): number {
  const d = getDb()
  const r = d.prepare(`SELECT COUNT(*) AS n FROM alerts WHERE site_uid = ? AND kind = ? AND resolved = 0`).get(siteUid, kind) as { n: number }
  return Number(r.n)
}

/**
 * 对账巡检(2026-12-14 11-task 执行书四节/B2,保底修法):tasks 终态与 runs 状态
 * 对账,不一致即记 state_mismatch 告警 + notify。
 *
 * 为什么需要:告警(sweepAlerts)与看板全部只读 tasks.status/sites.status/fail_count,
 * runs=failed 没有任何消费方;tasks=ok 意味着一切正常。arxivcv/d1ev 两站任务 ok +
 * site ready 从所有检查里消失——「欠全文站」被状态矛盾掩盖,fulltext 兜底真空
 * (13-task)因此没被发现。本巡检是「无人发现」的直接修法,判据即 13-task 需求
 * 方向明说可复用的「重排后两表一致」验收判据。
 *
 * 口径(四节定稿,深度研究书发现二预演验证零误报零漏报):
 *  - 限定 agent 轨(mode IN generate/maintain/fulltext):runs 表只记 agent 轨,
 *    refresh/verify 按设计不写 runs(db.ts 注释),不限定会误报 1150 条假矛盾。
 *  - 扫描范围:tasks 终态行(status IN ok/failed 且 finished_at 非空)。
 *  - 对齐口径:task_id 优先(12-11 后的运行),task_id=NULL 历史行用 started_at
 *    时间窗兜底(同站同 mode,±2s)。禁用「最近一条 run」口径——autoRequeue 重排
 *    会误配(circuitnet task1081 应对 run143 而非 run145)。
 *  - 前瞻提醒:当前 agent 轨并发=1、任务串行,相邻同 mode 起始差天然≥数分钟,
 *    ±2s 足够;若未来引入并发或重排间隔缩到秒级,时间窗需同步收紧。
 *  - 僵尸行口径写死:纳入(task 终态 + 对应 run 仍 running 的僵尸对,如 cambricon
 *    task106/run119)。cambricon 实例证明僵尸是真实故障而非理论隐患,纳入后与
 *    五节僵尸 run 清扫形成闭环——清扫收敛存量、对账捕获新增。
 *  - 告警 kind=state_mismatch(不与现有 refresh_fail/empty_feed/stale_task 混);
 *    detail 用固定格式不带时间戳/变化字段(靠 alerts.resolved 做生命周期,避免
 *    去重失效每轮产生新告警);notify fire-and-forget。
 */
export function reconcileRuns(): { checked: number; mismatches: number } {
  const d = getDb()
  const tasks = d.prepare(`
    SELECT t.id, t.site_uid, t.mode, t.status, t.started_at, t.finished_at,
           s.slug
    FROM tasks t LEFT JOIN sites s ON s.uid = t.site_uid
    WHERE t.mode IN ('generate', 'maintain', 'fulltext')
      AND t.status IN ('ok', 'failed')
      AND t.finished_at IS NOT NULL
  `).all() as { id: number; site_uid: string; mode: string; status: string; started_at: string; finished_at: string; slug: string | null }[]
  let checked = 0
  let mismatches = 0
  for (const t of tasks) {
    // task_id 优先:12-11 后的运行带 task_id,直接配。
    const byTaskId = d.prepare(`
      SELECT id, status FROM runs WHERE task_id = ?
    `).all(t.id) as { id: number; status: string }[]
    if (byTaskId.length) {
      for (const r of byTaskId) {
        checked++
        if (r.status !== t.status) {
          mismatches++
          flagMismatch(t, r, 'task_id')
        }
      }
      continue
    }
    // task_id=NULL 历史行:started_at 时间窗兜底(同站同 mode,±2s)。
    // 前瞻提醒见函数头注释:并发/秒级重排时需收紧。
    const ts = t.started_at ? Date.parse(t.started_at) : NaN
    if (!Number.isFinite(ts)) continue
    const inWindow = d.prepare(`
      SELECT id, status FROM runs
      WHERE site_uid = ? AND mode = ? AND task_id IS NULL
        AND ABS(strftime('%s', started_at) * 1000 - ?) <= 2000
    `).all(t.site_uid, t.mode, ts) as { id: number; status: string }[]
    for (const r of inWindow) {
      checked++
      if (r.status !== t.status) {
        mismatches++
        flagMismatch(t, r, 'time-window')
      }
    }
  }
  return { checked, mismatches }
}

function flagMismatch(t: { id: number; site_uid: string; mode: string; status: string; slug: string | null }, r: { id: number; status: string }, how: string): void {
  // detail 固定格式不带时间戳/变化字段:靠 alerts.resolved 做生命周期,
  // 去重靠 countOpenAlerts(同站同 kind resolved=0 不重复)。
  const detail = `task ${t.id} vs run ${r.id} 状态不一致(task=${t.status},run=${r.status})`
  const before = countOpenAlerts(t.site_uid, 'state_mismatch')
  recordAlert(t.site_uid, 'state_mismatch', detail)
  if (countOpenAlerts(t.site_uid, 'state_mismatch') > before) {
    console.error(`[scheduler] reconcile: ${t.slug ?? t.site_uid}/${t.mode} task ${t.id} vs run ${r.id} 状态不一致(task=${t.status},run=${r.status},对齐:${how})`)
    void notify({
      title: `[web2rss] ${t.slug ?? t.site_uid}/${t.mode} 状态对账不一致`,
      detail: `task ${t.id}(${t.status}) vs run ${r.id}(${r.status});对齐方式:${how};两表各读各的事实源或重排错位,详见 alerts 与 sites/${t.slug}/`,
      extra: { slug: t.slug, mode: t.mode, taskId: t.id, runId: r.id, kind: 'state_mismatch' },
    })
  }
}

/** 未解决告警列表(前端红点/health 用)。 */
export function listOpenAlerts(limit = 50): AlertRow[] {
  const d = getDb()
  return (d.prepare(`
    SELECT a.id, a.site_uid AS siteUid, a.kind, a.detail, a.created_at AS createdAt, a.resolved
    FROM alerts a JOIN sites s ON s.uid = a.site_uid
    WHERE a.resolved = 0 ORDER BY a.id DESC LIMIT ?
  `).all(limit) as any[]).map((r) => ({
    id: Number(r.id), siteUid: r.siteUid, kind: r.kind, detail: r.detail,
    createdAt: r.createdAt, resolved: Number(r.resolved),
  }))
}
// ---------- backfill.sweep:欠全文自动重排(2026-12-14 13-task) ----------

/**
 * fulltext 欠全文自动重排(13-task,收编退役 fulltext-watchdog 的 backfillHardPool):
 * 把「rss.xml 内 <content:encoded> < 3 的 ready 站」自动入队 fulltext,补
 * fulltext-watchdog 退役(5a473e1)后「从未入队过 fulltext 的站无人捞」的数据缺口。
 * 只生产任务不执行(执行归 pump),每 10min 由 worker sweepTimer 与 startupSweep
 * 并列调用(各自 try/catch,一个炸不连累另一个)。
 *
 * 语义分工(13-task 执行书一节 #2):autoRequeue 管「失败后的短期重试」
 * (30min 冷却、AUTO_RETRY_MAX 次封顶),backfill 管「从未入队过的站」,
 * 预算各自封顶不互相续杯。三层限流:每站 ≤3 次(fulltext_retry_count 封顶)
 * + 60min 冷却(fulltext_last_retry_at)+ singleton 索引(同站同 mode 不重复 pending)。
 *
 * 判据与边界(执行书二节伪代码定稿):
 *  - 只扫 status='ready' 站(generating 与 ready 互斥,不写冗余条件;failed 站
 *    先 maintain 再 fulltext);demo 前缀与 test-cat-flow 排除口径对齐退役实现;
 *  - rss.xml 读失败(countFulltextItems=-1)不捞——scraper 已坏的站(mvision/
 *    semiinsights 类,07-task 定性)fulltext 救不回,出口是 maintain/换源/归档;
 *  - 计数 ≥3 且 retry_count>0:清扫内自愈复位(不碰执行路径,且堵住「站只有 2
 *    条目补满仍 <3」的清零→再入队空转循环,讨论书二节建议 2);
 *  - 计数封顶仍欠全文:记 degraded——「自动机制放弃、需要人看」的唯一信号点;
 *  - 守卫:最近一条 fulltext failed 且预算耗尽且无 pending → 跳过(autoRequeue
 *    已封顶,backfill 不重复兜,讨论书二节建议 1);
 *  - 冷却记「入队时刻」;冷却窗内任务失败由 autoRequeue 的 30min notBefore 继续
 *    管,backfill 不重复插手;NULL 首捞可入队。
 * webhook 不单独处理(notify 未配置时静默,配置后入队事件经 recordDegraded/
 * 日志留痕,执行书一节 #8)。
 */
export function backfillFulltext(): { enqueued: number; skipped: number; enqueuedSlugs: string[] } {
  const d = getDb()
  // 排除口径对齐退役实现(fulltext-watchdog.mjs.retired-20261211:265):
  // demo 前缀测试站与 test-cat-flow 分类测试假站不捞。
  const rows = d.prepare(`
    SELECT s.uid, s.slug, s.fulltext_retry_count, s.fulltext_last_retry_at
    FROM sites s
    WHERE s.status = 'ready'
      AND s.slug NOT LIKE 'demo%' AND s.slug != 'test-cat-flow'
  `).all() as { uid: string; slug: string; fulltext_retry_count: number; fulltext_last_retry_at: string | null }[]
  let enqueued = 0
  let skipped = 0
  const enqueuedSlugs: string[] = []
  const nowMs = Date.now()
  for (const s of rows) {
    const n = countFulltextItems(s.slug)
    if (n === -1) continue // rss.xml 缺失/读失败不捞(scraper 已坏的站走 maintain 出口)
    const retryCount = Number(s.fulltext_retry_count ?? 0)
    // 自愈复位:全文已补齐(≥3)但计数残留 → 清零并跳过(执行侧零改动)
    if (n >= BACKFILL_FULLTEXT_THRESHOLD) {
      if (retryCount > 0) {
        d.prepare(`UPDATE sites SET fulltext_retry_count = 0 WHERE uid = ?`).run(s.uid)
        console.warn(`[scheduler] backfill: ${s.slug} 全文已补齐(计数 ${n}),retry_count 自愈复位 0`)
      }
      continue
    }
    // 计数封顶仍欠全文:自动机制放弃,记 degraded 等人处置(唯一信号点)
    if (retryCount >= BACKFILL_FULLTEXT_MAX_RETRY) {
      const before = countOpenAlerts(s.uid, 'degraded')
      recordDegraded('backfill-fulltext', `${s.slug} 烧满 ${BACKFILL_FULLTEXT_MAX_RETRY} 次预算仍欠全文(计数 ${n}/${BACKFILL_FULLTEXT_THRESHOLD}),自动机制放弃,需人工处置`, s.uid)
      if (countOpenAlerts(s.uid, 'degraded') > before) skipped++
      continue
    }
    // 守卫:最近一条 fulltext failed 且 autoRequeue 预算耗尽且无 pending → 跳过
    const lastFT = d.prepare(`
      SELECT status, attempts, payload FROM tasks
      WHERE site_uid = ? AND mode = 'fulltext' ORDER BY id DESC LIMIT 1
    `).get(s.uid) as { status: string; attempts: number; payload: string } | undefined
    if (lastFT && lastFT.status === 'failed') {
      let retryInPayload = 0
      try { retryInPayload = Number((JSON.parse(lastFT.payload ?? '{}') as any).retry ?? 0) } catch { /* 损坏按 0 */ }
      const budget = Math.max(retryInPayload, Number(lastFT.attempts ?? 0))
      const hasPending = !!d.prepare(`
        SELECT 1 FROM tasks WHERE site_uid = ? AND mode = 'fulltext' AND status = 'pending'
      `).get(s.uid)
      if (budget >= AUTO_RETRY_MAX && !hasPending) {
        skipped++
        continue // autoRequeue 已封顶,backfill 不重复兜
      }
    }
    // 冷却:入队时刻起 60min 内不再捞;NULL 首捞可入队
    if (s.fulltext_last_retry_at) {
      const last = Date.parse(s.fulltext_last_retry_at)
      if (Number.isFinite(last) && nowMs - last < BACKFILL_FULLTEXT_COOLDOWN_MIN * 60_000) {
        skipped++
        continue
      }
    }
    const r = enqueueTask(s.slug, 'fulltext', { reason: '欠全文重排(backfill)' })
    if (r.queued) {
      const newCount = retryCount + 1
      d.prepare(`UPDATE sites SET fulltext_retry_count = ?, fulltext_last_retry_at = ? WHERE uid = ?`)
        .run(newCount, new Date().toISOString(), s.uid)
      enqueued++
      enqueuedSlugs.push(s.slug)
      console.warn(`[scheduler] backfill: ${s.slug} fulltext retry ${newCount}/${BACKFILL_FULLTEXT_MAX_RETRY} 已入队(计数 ${n}/${BACKFILL_FULLTEXT_THRESHOLD},冷却 ${BACKFILL_FULLTEXT_COOLDOWN_MIN}min)`)
    } else {
      // singleton 挡掉(同站同 mode 已有 pending):记 degraded 留痕防预算被吞
      // (对齐 autoRequeue 的留痕语义,worker.ts autoRequeue)。
      console.warn(`[scheduler] backfill: ${s.slug} 欠全文重排被 singleton 挡掉(已有 pending fulltext),记 degraded`)
      recordDegraded('backfill-fulltext', `${s.slug}/fulltext 已有 pending fulltext,本次 backfill 跳过`, s.uid)
      skipped++
    }
  }
  return { enqueued, skipped, enqueuedSlugs }
}
