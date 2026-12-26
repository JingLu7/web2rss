import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

/** 项目根 = web2rss/ 目录本身。2026-12-11 06-task 执行书问题五#3:
 * 改用 fileURLToPath(new URL().pathname 在含空格/特殊字符的路径下 %20 不还原)。 */
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/**
 * 双端常量的单一事实源(2026-12-11 06-task 执行书问题四):
 * ../pipeline/shared-const.json,pipeline/watchdog.mjs 与这里都读它。
 * 心跳间隔/WAL 阈值/日志上限改一处,两端同变。env 覆盖优先级高于本文件。
 * 文件读不到(挪动/删除)时退回各常量内置默认,服务不因此起不来。
 */
function sharedConst(): Record<string, unknown> {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, '..', 'pipeline', 'shared-const.json'), 'utf8')) as Record<string, unknown>
  } catch {
    return {}
  }
}
const SHARED = sharedConst()
/**
 * 站点目录。默认 ROOT/sites;W2RSS_SITES_DIR 可覆盖(issue #2 测试隔离:
 * 测试入口把站点/日志/核验/库全部指进随机临时目录,不写真实 sites/)。
 * 生产不设该变量,行为与旧版完全一致。
 */
export const SITES_DIR = process.env.W2RSS_SITES_DIR || path.join(ROOT, 'sites')
export const TEMPLATES_DIR = path.join(ROOT, 'templates')
export const PUBLIC_DIR = path.join(ROOT, 'public')
/** 日志目录(2026-12-09 意见书#3:pino-roll transport 轮转的目标目录)。
 * W2RSS_LOGS_DIR 可覆盖(issue #2 测试隔离,同 SITES_DIR 语义)。 */
export const LOGS_DIR = process.env.W2RSS_LOGS_DIR || path.join(ROOT, 'logs')

/**
 * dsh 的 home。会话默认的 DSH_HOME(/data/taoming/.dsh)在挂载上是只读的,
 * headless profile 无法初始化,所以指向一个独立可写 home;
 * 首次运行前跑 `pnpm bootstrap` 完成初始化与凭据布置。
 */
export const DSH_HOME =
  process.env.W2RSS_DSH_HOME || '/data/taoming/.dsh-home'

/** dsh bin(从源码 checkout 的运行产物;不依赖 PATH 上有 `dsh`)。 */
export const DSH_BIN =
  process.env.W2RSS_DSH_BIN ||
  '/data/taoming/project/dsh/deepseek-harness/apps/cli/lib/bin.js'

/**
 * 单站生成任务的总超时(分钟)。agent 观察+写码+自跑,本地小模型一轮几十秒,
 * 整个任务可能 10–30 分钟,个别深站点更久;给 2h 封顶,宁可慢杀不要误杀。
 * (注意:这是"整任务总闸",与 dsh/ollama-model.patch.tmpl 里的 2h"单 LLM 流空闲超时"不同层——
 * 后者防止慢模型单次请求断流,正常不应先于总闸触发。)
 */
export const GENERATE_TIMEOUT_MIN = Number(process.env.W2RSS_GENERATE_TIMEOUT_MIN || 120)

/**
 * 全文优化任务的总超时(分钟)。这类任务不重新观察站点(脚本已存在),
 * 只是给 scraper 加正文提取,正常 5–20 分钟;45 分钟封顶,
 * 超时者由看门狗重排,避免一个深站卡死队列过夜。
 */
export const FULLTEXT_TIMEOUT_MIN = Number(process.env.W2RSS_FULLTEXT_TIMEOUT_MIN || 45)

/** bsk 观察会话的 idle 超时(毫秒),交给 agent 侧的 browser-skill 约定。 */
export const BSK_SESSION_IDLE_MS = 10 * 60 * 1000

export const PORT = Number(process.env.W2RSS_PORT || 8188)
/** 默认 0.0.0.0:内网可见(个人自用,无鉴权,只暴露在本机所在内网)。 */
export const HOST = process.env.W2RSS_HOST || '0.0.0.0'

// SSRF 防护(issue #29)的判定与放行逻辑在 lib/ssrf.ts(调用期读
// W2RSS_ALLOW_PRIVATE,不在 config.ts 定格)。

export const ID_RE = /^[a-z0-9_-]{2,64}$/

// ---------- 队列并发(2026-12-09 review#2:配置化,默认值来自压测) ----------
// 默认值 = 2026-12-09 主机压测结论(8 核,docs/web2rss-design.md):
// refresh 取 CPU 饱和点 16;agent 锁 1(浏览器会话独占 + ollama 并发不提速);
// verify 锁 1。改值前先重测;W2RSS_QUEUE_CONCURRENCY refresh=8,agent=1 形式覆盖。
// ops 轨已删(2026-12-11 03-task 步骤 3.2,L7:无生产者空转)。

function envConcurrency(name: string, fallback: number): number {
  const v = Number(process.env[name])
  return Number.isFinite(v) && v >= 1 ? Math.floor(v) : fallback
}

export const QUEUE_CONCURRENCY = {
  agent: envConcurrency('W2RSS_QC_AGENT', 1),
  refresh: envConcurrency('W2RSS_QC_REFRESH', 16),
  verify: envConcurrency('W2RSS_QC_VERIFY', 1),
} as const

// ---------- 失败任务自动重排(2026-12-09 review#6) ----------

/** agent 轨任务失败后自动重排的每站次数上限(0 = 关闭自动重排)。 */
export const AUTO_RETRY_MAX = Number(process.env.W2RSS_AUTO_RETRY_MAX ?? 2)
/** 自动重排冷却:失败后等这么久才重新入队(防立即重试打满 agent 轨)。 */
export const AUTO_RETRY_COOLDOWN_MIN = Number(process.env.W2RSS_AUTO_RETRY_COOLDOWN_MIN ?? 30)

/**
 * refresh 失败自动重排冷却(分钟)(2026-12-09 01-task 执行书 #3)。
 * 与 agent 轨的 AUTO_RETRY_COOLDOWN_MIN(30min)分开:refresh 不烧 LLM,
 * 可比 agent 轨激进。取舍:refresh 失败短期重试 AUTO_RETRY_MAX 次(默认 2,
 * 即单站最多 3 次尝试:首次 + 2 次重排),之后靠 fail_count≥3 告警人工介入。
 * 时序核算(深度研究书深挖发现 3):10min 冷却下 3 次失败 ~20min 凑满,
 * sweepAlerts 30min 一轮,告警 30–50min 内触发,满足 1h 验收。
 * 若沿用 30min 冷却,3 次要 60min + 扫描周期 = 60–90min,压线,故必须 ≤10min。
 */
export const REFRESH_RETRY_COOLDOWN_MIN = Number(process.env.W2RSS_REFRESH_RETRY_COOLDOWN_MIN ?? 10)

// ---------- 欠全文自动重排(2026-12-14 13-task 执行书二节) ----------
// backfillFulltext 三常量集中在此、env 可覆盖(对齐 config.ts 现有风格;
// 未来「站数增长动态调整冷却」属意见书十节观察项,无需改代码)。

/** 欠全文判据阈值:rss.xml 内 <content:encoded> 元素数 < 此值即欠全文。
 *  与 empty_feed 告警阈值(1)区分:一个判「feed 完全空」,一个判「全文不够」。
 *  沿用 ops 手册第 6 节查询口径,改阈值属判据变更需单独拍板(13-task 不做清单)。 */
export const BACKFILL_FULLTEXT_THRESHOLD = Number(process.env.W2RSS_BACKFILL_FULLTEXT_THRESHOLD ?? 3)
/** 每站 backfill 入队次数上限(sites.fulltext_retry_count 封顶)。 */
export const BACKFILL_FULLTEXT_MAX_RETRY = Number(process.env.W2RSS_BACKFILL_FULLTEXT_MAX_RETRY ?? 3)
/** backfill 冷却(分钟):记「入队时刻」,冷却窗内任务失败由 autoRequeue 的
 *  30min notBefore 继续管,backfill 不重复插手(13-task 执行书一节 #3)。
 *  按 fulltext 实测平均 14.3min/中位 7.8min/最大 41.4min(23 样本)取值,
 *  60min 余量宽裕(深度研究书发现三)。 */
export const BACKFILL_FULLTEXT_COOLDOWN_MIN = Number(process.env.W2RSS_BACKFILL_FULLTEXT_COOLDOWN_MIN ?? 60)

// ---------- feed 健康判据(2026-12-18 issue #8 信源质量) ----------
// 骤减/无更新/栏目漂移的阈值集中在此、env 可覆盖(对齐本文件既有风格)。
// 判据语义见 lib/feedcheck.ts 与 scheduler.sweepFeedHealth 注释。

/**
 * 条目骤减比例阈值:本次 < 基线 × 此比例 且 绝对减少 ≥ FEED_DROP_MIN_ITEMS
 * 才记 feed_drop 告警(双条件防小站 3→1 这类正常波动误报)。
 * 0.5 = 掉一半以上才算骤减;低频站条目本来就少,靠 minItems 兜底。
 */
export const FEED_DROP_RATIO = Number(process.env.W2RSS_FEED_DROP_RATIO ?? 0.5)
/** 条目骤减的绝对减少下限(条):基线减本次 < 此值不告(小站波动容忍)。 */
export const FEED_DROP_MIN_ITEMS = Number(process.env.W2RSS_FEED_DROP_MIN_ITEMS ?? 5)
/**
 * 栏目漂移的变化占比阈值:差异来源数(新增+消失)≥ 基线来源数 × 此比例 才记
 * feed_drift 告警。真实站点大量是多来源/按文章波动的集合(csdn 40 条 36 个
 * source、gitee 20、juejin 17),来源随抓取内容逐轮变化;若任意差异即判漂移,
 * 这类站会常态误报、每轮巡检重发通知、且长期压着基线不重锚。占比阈值让判据
 * 随站点来源规模缩放:小来源集(单一来源站)换 1 个来源即触发(1 ≥ 1×0.5),
 * 大来源集(多来源波动站)需换掉一半以上才触发,防正常抓取波动误报。默认 0.5。
 */
export const FEED_DRIFT_RATIO = Number(process.env.W2RSS_FEED_DRIFT_RATIO ?? 0.5)
/**
 * 长期无更新阈值倍数:最近文章时间距今 > interval_minutes/60 × 此倍数(小时)
 * 才记 feed_stale 告警。按站点自己的刷新间隔派生——低频站 interval 大、阈值
 * 天然放宽,不被强制停用(issue #8「为低频站点保留可调阈值」);全局倍数 env 可覆盖。
 */
export const FEED_STALE_FACTOR = Number(process.env.W2RSS_FEED_STALE_FACTOR ?? 4)
/** feed_stale 阈值下限(小时):interval 很小的站也不低于此值,防抖动误报。 */
export const FEED_STALE_MIN_HOURS = Number(process.env.W2RSS_FEED_STALE_MIN_HOURS ?? 24)

// ---------- 重试/超时/卡死判定常量集中(2026-12-09 01-task 执行书 #10) ----------
// 「哪个数字判什么」集中在这一个区块,各模块引用同一来源,改一个值只动这里。
// watchdog.mjs 是纯 JS 读不到 config.ts,用同名环境变量覆盖(W2RSS_* / WD_*)。
//
// 卡死口径(语义不同,数值关系写明,避免下一轮又漂):
//  - LOG_IDLE_MS(scheduler):agent.log 静默多久判半截任务(20min)。判"日志静默"。
//  - STALE_GRACE_MIN(worker):running 任务超龄 = 对应 mode 超时 + 宽限(10min)。判"任务超龄"。
//  - watchdog queue-stuck:队头等待 > mode 超时 + 15min 判卡死(7eb333e 已修复,与任务超时挂钩)。
//  三者语义不同:日志静默 ≠ 任务超龄 ≠ 队列卡死,数值各自独立,不再要求一致。

/** refresh 单任务总超时(毫秒)。scraper + gen-rss 正常 ~10s,10min 封顶防卡死。 */
export const REFRESH_TIMEOUT_MS = Number(process.env.W2RSS_REFRESH_TIMEOUT_MIN ?? 10) * 60_000

/** worker 心跳间隔(毫秒)(2026-12-11 06-task 执行书问题四:默认值读
 * shared-const.json,与 watchdog 同源;env W2RSS_HEARTBEAT_INTERVAL_S 可覆盖)。
 * watchdog 判死阈值 = 此值 × 4(容错)。 */
export const HEARTBEAT_INTERVAL_MS = Number(process.env.W2RSS_HEARTBEAT_INTERVAL_S ?? Number(SHARED.HEARTBEAT_INTERVAL_MS ?? 30_000) / 1000) * 1000
/** worker 心跳判死阈值(毫秒)= 心跳间隔 × 4。watchdog 侧同式派生(读同一文件)。 */
export const WORKER_DEAD_MS = HEARTBEAT_INTERVAL_MS * 4
/** worker 周期清扫间隔(毫秒)。 */
export const SWEEP_INTERVAL_MS = Number(process.env.W2RSS_SWEEP_INTERVAL_MIN ?? 10) * 60_000
/** scheduler 到期站入队扫描间隔(毫秒)。 */
export const SCHEDULER_INTERVAL_MS = Number(process.env.W2RSS_SCHEDULER_INTERVAL_MIN ?? 5) * 60_000
/** 告警扫描间隔(毫秒)。 */
export const ALERT_INTERVAL_MS = Number(process.env.W2RSS_ALERT_INTERVAL_MIN ?? 30) * 60_000

/**
 * 对账巡检间隔(毫秒)(2026-12-14 11-task 执行书四节/B1):tasks 终态与 runs
 * 状态对账的独立低频周期。独立于 SWEEP_INTERVAL_MS(10min)——对账是事后审计
 * 不是实时告警,10min 对不会再变的历史矛盾行只产生重复告警噪音;1h 折中
 * (讨论书四节建议独立低频周期,深度研究书取 1h)。env W2RSS_RECONCILE_INTERVAL_MIN
 * 可覆盖。worker 启动时先跑一次全量。
 */
export const RECONCILE_INTERVAL_MS = Number(process.env.W2RSS_RECONCILE_INTERVAL_MIN ?? 60) * 60_000

/** running 任务超龄宽限(分钟):超龄判定 = 对应 mode 超时 + 此宽限。判"任务超龄"。 */
export const STALE_GRACE_MIN = Number(process.env.W2RSS_STALE_GRACE_MIN ?? 10)
/** agent.log 静默判半截任务的阈值(毫秒)。判"日志静默",与 STALE_GRACE_MIN 语义不同。 */
export const LOG_IDLE_MS = Number(process.env.W2RSS_LOG_IDLE_MIN ?? 20) * 60_000

// ---------- 子进程输出有界化(2026-12-11 04-task 执行书第 1 组) ----------
// worker 两个子进程轨道(agent 轨 120min 窗口、refresh 轨 10min 窗口)的输出
// 缓冲全部收进有界内存;三处数字集中在此,runner.ts/refresh.ts 引用同一来源。

/**
 * stderr 尾窗上限(字节):runner/refresh 两处子进程 stderr 只保留尾部 64KB
 * (TailBuffer,proc-buf.ts)。消费方只取末尾切片(runner failReason slice(-800)),
 * 尾窗足够;全量驻留 120min 窗口的 stderr 是内存风险(意见书 #1/#2)。
 */
export const STDERR_TAIL_BYTES = 64 * 1024

/**
 * NDJSON 单行上限(字节):超过记 degraded 留痕(不截断不杀任务——10MB 单行
 * 本身是要人看的异常信号,深度研究书发现二)。阈值依据:全部 104 站点实测
 * 最长行 9.7KB(sites/zometric/agent.log tool_result 事件),余量约 1000 倍,
 * 不会误伤任何已知正常事件。
 */
export const NDJSON_LINE_MAX_BYTES = 10 * 1024 * 1024

/**
 * refresh scraper stdout 上限(字节):保险丝,防异常 scraper 死循环输出
 * (无上限时 10min 超时窗口可攒 6GB,16 并发 = 93.8GB 远超物理内存,
 * 深度研究书发现三)。超限 SIGKILL + 明确 error,不截断(截断产出坏 JSON
 * 走到「非 JSON 数组」报错,排障信息误导,讨论书补漏项判定)。
 * 峰值评估:50MB × 16 并发 = 816MB,15GB 主机可接受;正常输出最大 rss.xml
 * 168KB 量级,完全不受影响。stdout 本体本来就要全量驻留做 JSON.parse
 * (瞬时 2 倍是数据本体所需),保险丝只封「异常无界」。
 * env 覆盖(测试用):W2RSS_REFRESH_STDOUT_MAX_BYTES。
 */
export const REFRESH_STDOUT_MAX_BYTES = Number(process.env.W2RSS_REFRESH_STDOUT_MAX_BYTES ?? 50) * 1024 * 1024

/** verify 错峰闸门:轮询间隔(毫秒)与最长等待(毫秒)。等 agent 轨让出 ollama。
 *  VERIFY_GATE_MAX_MS 默认 0 = 无限等(2026-12-11 03-task 步骤 2.3,M6「等而不
 *  超时」:旧 30min 上限与 agent 轨 20-120min 任务对撞几乎必然超时照跑,与
 *  「串行防抢模型」意图相反)。设 >0 = 降级开关,最多等这么久照跑(旧行为)。 */
export const VERIFY_GATE_POLL_MS = Number(process.env.W2RSS_VERIFY_GATE_POLL_S ?? 15) * 1000
export const VERIFY_GATE_MAX_MS = Number(process.env.W2RSS_VERIFY_GATE_MAX_MIN ?? 0) * 60_000

// ---------- 日志治理常量(2026-12-11 05-task 执行书第 2/3 组) ----------
// 数字集中在此(01-task 收尾批惯例)。watchdog.mjs 是纯 JS 读不到 config.ts,
// 用同名环境变量覆盖(W2RSS_*)。

/**
 * pipeline watchdog.log 单文件上限(字节):超过则 rename 成 .1(覆盖旧历史)。
 * 依据(05-task 深度研究书发现一/四):watchdog.mjs 每轮 spawn 新进程、
 * appendFileSync 写完即退,不持长跑 fd,rename 安全;实测 251KB/天,5MB
 * 约 20 天轮转一次。2026-12-11 06-task:默认值与 watchdog 侧同读
 * shared-const.json 的 WATCHDOG_LOG_MAX_MB(env W2RSS_WATCHDOG_LOG_MAX_MB 可覆盖)。
 */
export const WATCHDOG_LOG_MAX_BYTES = Number(process.env.W2RSS_WATCHDOG_LOG_MAX_MB ?? SHARED.WATCHDOG_LOG_MAX_MB ?? 5) * 1024 * 1024

/**
 * sites/<id>/agent.log 单文件上限(字节):追加+段头分段后超过则截掉最旧段。
 * 依据(05-task 执行书第 3 组):实测最大单段 423KB,2MB 约容 4-5 段;
 * 与 refresh.log 的 1MB 上限同语义(按段保留)。
 */
export const AGENT_LOG_MAX_BYTES = Number(process.env.W2RSS_AGENT_LOG_MAX_MB ?? 2) * 1024 * 1024

/**
 * 告警 webhook:未配置时为空串(只落 alerts 表 + 首页红点)。
 * 配置后,新告警(含自动重排事件)以 POST JSON 推送;
 * 钉钉/飞书兼容格式见 src/notify.ts(text.content + 可选加签)。
 */
export const NOTIFY_WEBHOOK_URL = process.env.W2RSS_NOTIFY_WEBHOOK ?? ''
/** 钉钉加签密钥(可选);飞书自定义机器人用 keyword 时留空。 */
export const NOTIFY_WEBHOOK_SECRET = process.env.W2RSS_NOTIFY_SECRET ?? ''

// ---------- meta.json 镜像退役(2026-12-09 review#1) ----------

/**
 * sites/<id>/meta.json 兼容镜像的写入开关。
 * 外部 pipeline 脚本已全部改读 DB(scripts/db-read.ts / fulltext-fast.py /
 * tick.sh / maintain-task 模板),镜像只剩"人工 cat 一眼"的价值。
 * 默认 1=继续单向刷出(留一个版本周期的回退窗口);
 * 设 W2RSS_META_MIRROR=0 停止刷出,之后可跑 scripts/retire-meta-mirror.ts 批量删除存量。
 */
export const META_MIRROR_ENABLED = process.env.W2RSS_META_MIRROR !== '0'
