import fs from 'node:fs'
import path from 'node:path'
import { getDb, countRssItems, countFulltextItems, latestFeedWrite, resolveAlerts } from './db.js'
import { enqueueTask, listTasks, finishTask } from './tasks.js'
import { SITES_DIR, LOG_IDLE_MS, AUTO_RETRY_MAX, BACKFILL_FULLTEXT_THRESHOLD, BACKFILL_FULLTEXT_MAX_RETRY, BACKFILL_FULLTEXT_COOLDOWN_MIN, FEED_DROP_RATIO, FEED_DROP_MIN_ITEMS, FEED_DRIFT_RATIO, FEED_STALE_FACTOR, FEED_STALE_MIN_HOURS, GENERATE_TIMEOUT_MIN, FULLTEXT_TIMEOUT_MIN, STALE_GRACE_MIN } from './config.js'
import { recordDegraded } from './diag.js'
import { notify } from './notify.js'
import { readAgentProc, isPidAlive, clearAgentProc } from './agent-proc.js'
import { feedStats, compareFeedStats, readFeedStats, staleHoursOf, checkRssXml, isFeedDrop, isFeedDrift, feedStaleThresholdHours, FEED_STATS_FILE, type FeedStats } from '../lib/feedcheck.ts'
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
 * 对账 running 任务:agent.log 超过 20min 无写入 = 疑似半截任务。
 * 标 failed 并记 alert(kind=stale_task),日志提示"待续会话"。
 * 注意:不自动续会话(那是人工/告警决策),只把状态收敛。
 *
 * 存活确认(2026-12-25 issue #25):日志静默只是疑似信号,标 failed 前必须确认
 * 子进程已死,否则三重伤害——① autoRequeue 吃掉一次重试预算,30min 后同一份
 * 工作再烧一遍 token;② 误标后真 agent 收尾写不回(finishTask 有 running 保护)
 * 但 runner 仍 writeMeta 标 ready → sites=ready/tasks=failed 矛盾;③ 同站互斥
 * (claimTask NOT EXISTS)被解除,只剩进程内 inFlight 兜底,重启/多 worker 下
 * 同站并发写。
 *
 * 判据:runner spawn 后把子进程 pid 登记到 sites/<slug>/agent-run.json,退出后
 * 清掉(见 agent-proc.ts)。清扫时对疑似任务先探测 pid:
 *  - 登记在且 pid 活着(可能是等 LLM 响应的合法空闲)→ 跳过,等下一轮;
 *  - 已死 / 登记缺失(子进程随旧 worker 死,重启残留)→ 标 failed;
 *  - 登记缺失且任务超龄(startupSweep 语义:mode 超时 + STALE_GRACE_MIN)→
 *    也标 failed(兜底:worker 重启后孤儿登记已清、无登记可依,超龄即死)。
 * 不杀子进程(活着就跳过,不存在"标 failed 时同步 SIGTERM"——活进程不标
 * failed,无需杀;真卡死由 runner 自身 mode 超时总闸 SIGTERM 收尾)。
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
    } catch { /* 日志不存在:按疑似卡死处理,由存活确认决定 */ }
    if (idleMs < LOG_IDLE_MS) continue
    // ---- 存活确认(issue #25):日志静默只是疑似信号 ----
    const reg = readAgentProc(SITES_DIR, t.slug)
    const alive = reg != null && isPidAlive(reg.pid)
    const startedMs = t.startedAt ? Date.parse(t.startedAt) : NaN
    const timeoutMin = t.mode === 'fulltext' ? FULLTEXT_TIMEOUT_MIN : GENERATE_TIMEOUT_MIN
    const agedOut = Number.isFinite(startedMs) && Date.now() - startedMs > (timeoutMin + STALE_GRACE_MIN) * 60_000
    if (alive) continue // 子进程活着(可能等 LLM 响应),不是半截,跳过
    // 死/无登记:无登记且未超龄时保守跳过(可能是刚 claim 还没登记完的窗口,
    // 或登记被外部删除),等下一轮;超龄则兜底标 failed(与 startupSweep 同判据,
    // 覆盖其漏网场景——startupSweep 循环异常被吞时由这里收敛)。
    if (reg == null && !agedOut) continue
    const why = reg != null
      ? `pid ${reg.pid} 已退出`
      : agedOut
        ? `agent-run 登记缺失且任务超龄(mode 超时 + ${STALE_GRACE_MIN}min 宽限)`
        : `agent-run 登记缺失`
    finishTask(t.id, { status: 'failed', error: `stale: agent.log 静默 ${Math.round(idleMs / 60000)}min(${why}),待续会话或重新生成` })
    // 清掉可能残留的 agent-run 登记(issue #25):进程已死,登记无主;
    // 清失败(权限等)无碍——残留登记下轮探测 pid 已死仍会走到这里。
    clearAgentProc(SITES_DIR, t.slug)
    recordAlert(t.siteUid, 'stale_task', `task ${t.id} (${t.mode}) agent.log 静默 ${Math.round(idleMs / 60000)}min(${why})`)
    swept++
    console.error(`[scheduler] sweep: task ${t.id} (${t.slug}/${t.mode}) 日志静默 ${Math.round(idleMs / 60000)}min(${why}),标 failed`)
    // 失败路径接 autoRequeue(2026-12-11 03-task 步骤 1.3):清扫只 finishTask
    // + recordAlert + notify,不调 autoRequeue——半截任务被清扫标 failed 后
    // 无自动补救,站点等下一轮 next_fetch_at(默认 12h)或人工,与「失败自动
    // 重排」设计意图(01-task #3)不一致。预算载体在 autoRequeue 内(步骤 1.2
    // 的 max(payload.retry, attempts)),同一站不会因预算重置无限重排。
    autoRequeue(t, `stale: agent.log 静默 ${Math.round(idleMs / 60000)}min(${why})`)
    void notify({
      title: `[web2rss] ${t.slug}/${t.mode} 半截任务`,
      detail: `agent.log 静默 ${Math.round(idleMs / 60000)}min(${why}),已标 failed;worker 会自动重排(限流),或人工续会话`,
      extra: { slug: t.slug, mode: t.mode, taskId: t.id, kind: 'stale_task' },
    })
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

// ---------- feed.sweep:feed 健康巡检(2026-12-18 issue #8 信源质量) ----------

/**
 * feed 健康巡检(区分「脚本就绪 / 最近执行结果 / Feed 实际可读性」三层):
 *  - feed_missing:ready 站没有可用 rss.xml(或 XML 严重损坏)——明确诊断输出,
 *    按真实数据决定补抓或维护(mvision/semiinsights 类,仓库快照与部署机核对一致);
 *  - feed_drop:条目骤减(50→1 类)——先告警待核验,不自动停用;
 *  - feed_stale:长期无更新——阈值按站点 interval_minutes 派生(低频站天然放宽),
 *    不强制停用;无 pubDate 可判时不告(无法判定不武断);
 *  - feed_drift:来源栏目变化——先告警待核验;来源基线为空(站点不发 source)不判。
 *
 * 事实源与基线(基线写权归本巡检,单一写方):
 *  - 「本次事实」= 当前 rss.xml 的实时统计(feedStats,确定性解析);
 *  - 「上次基线」= sites/<id>/feed-stats.json(readFeedStats),语义是「最近一次
 *    无告警状态」——只在本巡检没有记任何 feed 告警时重写;骤减/漂移/无更新命中
 *    时基线**保持不动**(旧基线是「上次已知良好状态」的参照,告警持续到内容恢复,
 *    下轮仍对着它判),内容恢复后基线才重锚、告警自动解除。
 *  - refresh 侧不写基线(若每轮成功都重锚,骤减永远检测不到——每轮都把基线刷成
 *    当前;基线由本巡检独占写入,refresh 只负责产出 rss.xml 与 feed_write)。
 *  - 无基线/基线损坏:首抓站不判骤减/漂移(没有参照点),直接锚到当前。
 *
 * 告警闭环(对齐 refresh_fail/empty_feed 惯例):
 *  - 同站同 kind 未解决不重复记(recordAlert 去重);
 *  - feed_missing:rss.xml 恢复可读即熄(下轮巡检发现文件在且良构 → resolveAlerts);
 *  - feed_drop/feed_drift:下轮不再满足判据(内容恢复)即熄——
 *    「正常恢复后告警可解除」;合法低频站不产生 feed_stale(阈值派生放宽);
 *  - 骤减/漂移/无更新只告警待核验,不自动停用站点(issue #8 建议修改第 3 条)。
 *
 * 排除口径:demo 前缀与 test-cat-flow 测试站不扫(对齐 backfillFulltext);
 * 非 ready 站不扫(queued/generating/failed/archived 各有生命周期,不属 feed 健康)。
 */
export function sweepFeedHealth(): { scanned: number; alerts: { kind: string; slug: string }[]; resolved: number } {
  const d = getDb()
  const rows = d.prepare(`
    SELECT uid, slug, interval_minutes FROM sites
    WHERE status = 'ready' AND slug NOT LIKE 'demo%' AND slug != 'test-cat-flow'
  `).all() as { uid: string; slug: string; interval_minutes: number }[]
  let scanned = 0
  const alerts: { kind: string; slug: string }[] = []
  let resolved = 0
  for (const s of rows) {
    scanned++
    // 站点目录走 config.SITES_DIR(与 sweepStaleTasks/classifyRefreshFailure 同
    // 口径):生产不设 W2RSS_SITES_DIR 时 = ROOT/sites 行为不变;测试/重定向
    // 部署时 rss.xml 写哪巡检扫哪,不出现「写重定向目录、扫旧目录」的错位。
    const siteDir = path.join(SITES_DIR, s.slug)
    const rssPath = path.join(siteDir, 'rss.xml')
    // ---- 第一层:rss.xml 存在性与可读性(明确诊断,区分三种形态) ----
    if (!fs.existsSync(rssPath)) {
      // ready 站缺 rss.xml:要么 scraper 坏(refresh 失败链),要么从未产出。
      // 诊断指向最近一次刷新结果(tasks 表),按真实数据决定补抓或维护。
      const lastFail = d.prepare(`
        SELECT status, error, finished_at FROM tasks
        WHERE site_uid = ? AND mode = 'refresh' ORDER BY id DESC LIMIT 1
      `).get(s.uid) as { status: string; error: string | null; finished_at: string | null } | undefined
      const hint = lastFail && lastFail.status === 'failed'
        ? `最近刷新失败(${(lastFail.finished_at ?? '').slice(0, 16).replace('T', ' ')}):${(lastFail.error ?? '').slice(0, 120)}`
        : lastFail
          ? `最近刷新 ${lastFail.status},但 rss.xml 仍不存在`
          : '无刷新记录'
      const before = countOpenAlerts(s.uid, 'feed_missing')
      recordAlert(s.uid, 'feed_missing', `${s.slug} 标为 ready 但无可用 rss.xml;${hint};处置:maintain 修脚本后重刷,或换源/归档`)
      if (countOpenAlerts(s.uid, 'feed_missing') > before) {
        alerts.push({ kind: 'feed_missing', slug: s.slug })
        void notify({
          title: `[web2rss] ${s.slug} 无可用 RSS`,
          detail: `标为 ready 但 rss.xml 不存在;${hint};可 POST /api/subscriptions/${s.slug}/maintain 触发修复,或核对后换源/归档`,
          extra: { slug: s.slug, kind: 'feed_missing' },
        })
      }
      continue
    }
    let xml: string
    try {
      xml = fs.readFileSync(rssPath, 'utf8')
    } catch {
      // 存在但读不了(权限/损坏):同样按无可用 RSS 诊断,不重复告(同站同 kind 去重)
      const before = countOpenAlerts(s.uid, 'feed_missing')
      recordAlert(s.uid, 'feed_missing', `${s.slug} rss.xml 存在但读取失败;处置:核对文件权限/磁盘,必要时 maintain 重建`)
      if (countOpenAlerts(s.uid, 'feed_missing') > before) alerts.push({ kind: 'feed_missing', slug: s.slug })
      continue
    }
    const xmlErr = checkRssXml(xml)
    if (xmlErr) {
      // 严重格式错误:gen-rss 发布侧已拒绝(坏内容不会落盘),走到这里说明
      // 文件被外部改写或历史遗留。告警待核验,不自动动文件。
      const before = countOpenAlerts(s.uid, 'feed_missing')
      recordAlert(s.uid, 'feed_missing', `${s.slug} rss.xml 严重格式错误(${xmlErr});处置:npx tsx scripts/validate-feed.ts ${s.slug} 核对,必要时 maintain 重建`)
      if (countOpenAlerts(s.uid, 'feed_missing') > before) alerts.push({ kind: 'feed_missing', slug: s.slug })
      continue
    }
    // rss.xml 可读且良构:feed_missing 若还开着说明已恢复,熄掉(告警闭环)
    if (countOpenAlerts(s.uid, 'feed_missing') > 0) {
      resolved += resolveAlerts(s.uid, 'feed_missing')
    }
    // ---- 第二层:内容异常判据(对着基线算) ----
    const nowStats = feedStats(xml)
    const baseline = readFeedStats(siteDir)
    // 基线语义 = 「最近一次无告警状态」(见函数头注释),单一写方是本巡检:
    //  - 骤减/漂移/无更新任一命中:基线**保持不动**(旧基线是参照点,告警持续到
    //    内容恢复;下轮仍对着它判,不重锚就不存在「告警自我解除」);
    //  - 全都没命中:基线重锚到当前(内容正常更新后,下轮对着新基线判;骤减告警
    //    若还开着且新文件不再满足判据 → 下方 else 分支自动解除)。
    // 无基线/基线损坏:首抓站不判骤减/漂移(没有参照点),直接锚到当前。
    const dropHit = isFeedDrop(baseline, nowStats, FEED_DROP_RATIO, FEED_DROP_MIN_ITEMS)
    const driftHit = isFeedDrift(baseline, nowStats, FEED_DRIFT_RATIO)
    const staleH = staleHoursOf(nowStats)
    const threshold = feedStaleThresholdHours(Number(s.interval_minutes ?? 720), FEED_STALE_FACTOR, FEED_STALE_MIN_HOURS)
    const staleHit = staleH !== null && staleH > threshold
    if (!dropHit && !driftHit && !staleHit) {
      writeFeedStatsBaseline(s.slug, xml, baseline) // 写盘失败不阻断,下轮再试
    }
    // 骤减:本次 < 基线 × 比例 且绝对减少 ≥ 下限(双条件防小站波动误报)
    if (dropHit) {
      const before = countOpenAlerts(s.uid, 'feed_drop')
      recordAlert(s.uid, 'feed_drop', `${s.slug} 条目骤减:${baseline!.items}→${nowStats.items}(阈值 ${FEED_DROP_RATIO}/减幅≥${FEED_DROP_MIN_ITEMS});先核验是否真丢内容,站点安静或改版走 maintain`)
      if (countOpenAlerts(s.uid, 'feed_drop') > before) {
        alerts.push({ kind: 'feed_drop', slug: s.slug })
        void notify({
          title: `[web2rss] ${s.slug} 条目骤减`,
          detail: `条目 ${baseline!.items}→${nowStats.items};先核验内容是否真丢(可能站点安静/改版),合法低频或正常收缩可忽略;告警在内容恢复后自动解除`,
          extra: { slug: s.slug, kind: 'feed_drop', from: baseline!.items, to: nowStats.items },
        })
      }
    } else if (countOpenAlerts(s.uid, 'feed_drop') > 0) {
      // 不再满足骤减判据(内容恢复):告警自动解除
      resolved += resolveAlerts(s.uid, 'feed_drop')
    }
    // 栏目漂移:来源集合变化(双方都有来源基线才判)
    if (driftHit) {
      const before = countOpenAlerts(s.uid, 'feed_drift')
      const added = nowStats.sources.filter((x) => !baseline!.sources.includes(x))
      const removed = baseline!.sources.filter((x) => !nowStats.sources.includes(x))
      recordAlert(s.uid, 'feed_drift', `${s.slug} 来源栏目变化(+${added.join(',') || '-'}/-${removed.join(',') || '-'});先核验是否站点改版,误判可忽略`)
      if (countOpenAlerts(s.uid, 'feed_drift') > before) {
        alerts.push({ kind: 'feed_drift', slug: s.slug })
        void notify({
          title: `[web2rss] ${s.slug} 来源栏目变化`,
          detail: `来源集合变化(新增 ${added.join(',') || '无'}/消失 ${removed.join(',') || '无'});核验是否站点改版;告警在来源稳定后自动解除`,
          extra: { slug: s.slug, kind: 'feed_drift', added, removed },
        })
      }
    } else if (countOpenAlerts(s.uid, 'feed_drift') > 0) {
      resolved += resolveAlerts(s.uid, 'feed_drift')
    }
    // 长期无更新:最近文章时间距今 > 阈值(interval 派生,低频站放宽)。
    // 无 pubDate 可判(staleH null)不告——无法判定不武断。
    if (staleHit) {
      const before = countOpenAlerts(s.uid, 'feed_stale')
      recordAlert(s.uid, 'feed_stale', `${s.slug} 最近文章已 ${Math.round(staleH!)}h 无更新(阈值 ${Math.round(threshold)}h,按刷新间隔派生);核验站点是否停更,低频站属正常可忽略`)
      if (countOpenAlerts(s.uid, 'feed_stale') > before) {
        alerts.push({ kind: 'feed_stale', slug: s.slug })
        void notify({
          title: `[web2rss] ${s.slug} 长期无更新`,
          detail: `最近文章距今 ${Math.round(staleH!)}h,超阈值 ${Math.round(threshold)}h;核验站点是否停更;低频站属正常,告警在恢复更新后自动解除`,
          extra: { slug: s.slug, kind: 'feed_stale', staleHours: Math.round(staleH!), thresholdHours: Math.round(threshold) },
        })
      }
    } else if (countOpenAlerts(s.uid, 'feed_stale') > 0) {
      // 恢复更新(或无日期可判):告警自动解除
      resolved += resolveAlerts(s.uid, 'feed_stale')
    }
  }
  return { scanned, alerts, resolved }
}

/**
 * 写 feed 统计基线(sites/<id>/feed-stats.json)。与 refresh 侧写盘同一形态
 * (readFeedStats 是单一读取方),额外带 prevItems/prevLinks/note 供人看。
 * 写失败只记日志(基线丢了下轮重建,不阻断巡检)。
 */
function writeFeedStatsBaseline(slug: string, xml: string, prev: FeedStats | null): void {
  try {
    const siteDir = path.join(SITES_DIR, slug) // 与 sweepFeedHealth 读取口径一致
    const now = feedStats(xml)
    const cmp = compareFeedStats(prev, now)
    const note = [
      `items ${prev ? prev.items : '?'}→${now.items}`,
      `链接 ${prev ? prev.validLinks : '?'}→${now.validLinks}(新增 ${cmp.newLinks}/丢失 ${cmp.lostLinks})`,
      cmp.sourcesChanged ? `来源变化(+${cmp.addedSources.join(',') || '-'}/-${cmp.removedSources.join(',') || '-'})` : '来源无变化',
    ].join(';')
    const payload = { ...now, prevItems: prev?.items ?? null, prevLinks: prev?.validLinks ?? null, note }
    fs.writeFileSync(path.join(siteDir, FEED_STATS_FILE), JSON.stringify(payload, null, 2) + '\n')
  } catch (e) {
    console.error(`[scheduler] feed-stats 基线落盘失败 ${slug}:`, e)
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
