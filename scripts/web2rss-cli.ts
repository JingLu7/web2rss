#!/usr/bin/env node
/**
 * web2rss 只读诊断 CLI(issue #22)。
 *
 * 定位:现有 Fastify API 的**薄客户端**——不 clone 仓库、不读远端 DB/日志/env、
 * 不启动服务,只通过只读 HTTP GET 查询某个真实实例的运行信息,供独立 Agent
 * 会话做远程开发、故障分析与提出有证据的 Issue。
 *
 * 运行:node <本文件> <命令> [参数](零依赖,Node >= 22.5;无需安装任何包)。
 * 发布形态即本文件单文件拷贝(独立分发,不依赖仓库其它文件)。
 *
 * 契约(详见 docs/agent-ops.md):
 *   - 所有查询命令支持 --json:stdout 只输出机器可解析 JSON,诊断信息走 stderr;
 *   - 退出码:0 = 命令成功(含空结果);2 = 参数/用法错误;3 = 连接失败或超时;
 *     4 = HTTP 错误(401/403/404/500 等,服务返回的错误体原样进 error 字段);
 *   - 空结果不等于失败;服务请求成功不等于实例健康(status 的 worker/queue 信号);
 *   - 结果含目标实例标识、观测时间、API 版本与真实服务版本/部署 commit
 *     (无法得知显式 null,不用客户端 checkout 冒充部署版本);
 *   - 只读:仅使用 GET,不触发任务/推理/写入;
 *   - 输出最小必要字段,凭据与日志内容一律脱敏(见 redact.ts 同口径的正则)。
 *
 * 连接配置(优先级从高到低):
 *   1. --base-url <url>
 *   2. --profile <name> → ~/.web2rss/profiles/<name>.json 的 baseUrl(可选 tokenEnv)
 *   3. W2RSS_BASE_URL 环境变量
 *   4. 默认 http://127.0.0.1:8188(本机部署默认端点)
 * 凭据:仅从环境变量读取(profile 里只存变量名,不存值);绝不进命令行/输出。
 *
 * 超时:--timeout-ms(默认 10000,上限 60000);连接失败/超时退出码 3,
 * 不静默重试、不显示旧缓存。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

/** 客户端版本(发布时与 package.json 同步)。 */
const CLIENT_VERSION = '0.1.0'
/** 本 CLI 实现/期望的只读诊断 API 契约版本;与服务端 /api/version 的 apiVersion 协商。 */
const API_VERSION = '1'
const DEFAULT_BASE_URL = 'http://127.0.0.1:8188'
const DEFAULT_TIMEOUT_MS = 10_000
const MAX_TIMEOUT_MS = 60_000
const DEFAULT_LIMIT = 50
const MAX_LIMIT = 500

/** 退出码契约(写进 --help 与 docs/agent-ops.md)。 */
const EXIT_OK = 0
const EXIT_USAGE = 2
const EXIT_CONN = 3
const EXIT_HTTP = 4

/** 支持的 API 契约版本(与目标实例协商;不匹配只警示不拒绝——只读查询向前兼容)。 */
const SUPPORTED_API_VERSIONS = ['1']

// ---------------------------------------------------------------------------
// 输出通道:stdout 只放 JSON;诊断/错误一律 stderr
// ---------------------------------------------------------------------------

function diag(msg: string): void {
  process.stderr.write(msg.endsWith('\n') ? msg : msg + '\n')
}

function emitJson(value: unknown): void {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n')
}

/** 统一错误输出(stderr 人类可读;json 模式 stdout 输出机器可读错误 JSON)。 */
function fail(code: number, message: string, json: boolean): never {
  if (json) {
    emitJson({ ok: false, error: { code, message } })
  } else {
    diag(`错误(${code}): ${message}`)
  }
  process.exit(code)
}

// ---------------------------------------------------------------------------
// 脱敏:与 src/model-config.ts maskCredentials 同口径的正则 + 常见凭据形态
// ---------------------------------------------------------------------------

/** URL userinfo 打码(http://user:pass@host → http://***@host;畸形 URL 也覆盖)。 */
export function maskUrlCredentials(url: string): string {
  return url.replace(/\/\/[^/@\s]*@/g, '//***@')
}

/**
 * 通用凭据/敏感字段打码。用于 detail/error/note 等自由文本字段——
 * 已知它们可能含 token/key/cookie/带凭据 URL;宁可多打码不可漏。
 * 返回 { text, redacted } 便于统计脱敏次数(测试与诊断用)。
 */
export function redactSecrets(input: string): { text: string; redacted: number } {
  let text = input
  let redacted = 0
  // URL userinfo(任意位置)
  text = text.replace(/(\/\/)[^/@\s'"]*(@)/g, (_m, a: string, b: string) => {
    redacted++
    return `${a}***${b}`
  })
  // key=value / key: value 形态的凭据字段(值打码,保留键名供定位)
  const credKey = String.raw`(?:token|api[-_]?key|secret|password|passwd|cookie|authorization|access[-_]?key)`
  text = text.replace(new RegExp(`\\b(${credKey})\\b(\\s*[:=]\\s*)(["']?)([^\\s"',;}{)]+)\\3?`, 'gi'), (_m, k: string, sep: string) => {
    redacted++
    return `${k}${sep}***`
  })
  // Bearer/scheme 头形态
  text = text.replace(new RegExp(`\\b(bearer|basic)\\s+[A-Za-z0-9._~+/=-]{8,}`, 'gi'), (_m, scheme: string) => {
    redacted++
    return `${scheme} ***`
  })
  return { text, redacted }
}

/** 对任意对象做深拷贝脱敏(字符串值过 redactSecrets;键名不动)。 */
export function redactObject<T>(value: T): T {
  if (typeof value === 'string') return redactSecrets(value).text as unknown as T
  if (Array.isArray(value)) return value.map((v) => redactObject(v)) as unknown as T
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = redactObject(v)
    return out as unknown as T
  }
  return value
}

// ---------------------------------------------------------------------------
// 参数解析(手写,零依赖;支持 --flag、--key value、--key=value、子命令)
// ---------------------------------------------------------------------------

interface ParsedArgs {
  /** 位置参数(含子命令链,如 ['sites','list']) */
  positional: string[]
  /** 选项(--xxx),值统一为 string | true */
  opts: Record<string, string | true>
}

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = []
  const opts: Record<string, string | true> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--') {
      positional.push(...argv.slice(i + 1))
      break
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      if (eq > 2) {
        opts[a.slice(2, eq)] = a.slice(eq + 1)
      } else {
        const key = a.slice(2)
        const next = argv[i + 1]
        if (next !== undefined && !next.startsWith('--')) {
          opts[key] = next
          i++
        } else {
          opts[key] = true
        }
      }
    } else {
      positional.push(a)
    }
  }
  return { positional, opts }
}

function optStr(opts: Record<string, string | true>, key: string): string | undefined {
  const v = opts[key]
  return typeof v === 'string' && v !== '' ? v : undefined
}

function optInt(opts: Record<string, string | true>, key: string, fallback: number, min: number, max: number): number {
  const v = optStr(opts, key)
  if (v === undefined) return fallback
  const n = Number(v)
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new UsageError(`--${key} 必须是 ${min}-${max} 的整数,收到: ${v}`)
  }
  return n
}

class UsageError extends Error {}

// ---------------------------------------------------------------------------
// 连接配置解析
// ---------------------------------------------------------------------------

interface ConnConfig {
  baseUrl: string
  /** 凭据环境变量名(值不落地);未配置为 undefined */
  tokenEnv?: string
  /** profile 文件名(诊断输出用,不输出内容) */
  profileName?: string
}

function resolveConn(opts: Record<string, string | true>): ConnConfig {
  const baseUrlFlag = optStr(opts, 'base-url')
  const profileName = optStr(opts, 'profile')
  let baseUrl = baseUrlFlag
  let tokenEnv: string | undefined
  if (profileName) {
    const file = path.join(os.homedir(), '.web2rss', 'profiles', `${profileName}.json`)
    let parsed: { baseUrl?: unknown; tokenEnv?: unknown } = {}
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch (e) {
      throw new UsageError(`profile ${profileName} 读取失败(${file}): ${String(e)}`)
    }
    if (typeof parsed.baseUrl === 'string' && parsed.baseUrl) baseUrl = parsed.baseUrl
    if (typeof parsed.tokenEnv === 'string' && parsed.tokenEnv) tokenEnv = parsed.tokenEnv
    if (!baseUrl) throw new UsageError(`profile ${profileName} 缺少 baseUrl 字段`)
  }
  if (!baseUrl) baseUrl = process.env.W2RSS_BASE_URL || DEFAULT_BASE_URL
  // tokenEnv:profile 指定变量名;未指定时支持约定的 W2RSS_TOKEN_ENV?不——
  // 凭据只走 profile.tokenEnv 或直接 W2RSS_API_TOKEN(值在 env,不在命令行)。
  if (!tokenEnv && process.env.W2RSS_API_TOKEN) tokenEnv = 'W2RSS_API_TOKEN'
  if (!isValidHttpUrl(baseUrl)) {
    throw new UsageError(`baseUrl 不是合法的 http(s) 地址: ${maskUrlCredentials(baseUrl)}`)
  }
  return { baseUrl: baseUrl.replace(/\/+$/, ''), tokenEnv, profileName }
}

function isValidHttpUrl(s: string): boolean {
  try {
    const u = new URL(s)
    return u.protocol === 'http:' || u.protocol === 'https:'
  } catch {
    return false
  }
}

function authHeader(conn: ConnConfig): Record<string, string> | undefined {
  if (!conn.tokenEnv) return undefined
  const token = process.env[conn.tokenEnv]
  if (!token) {
    throw new UsageError(`凭据环境变量 ${conn.tokenEnv} 未设置(profile ${conn.profileName ?? '-'} 引用了它);凭据只走环境变量,不进命令行`)
  }
  return { authorization: `Bearer ${token}` }
}

// ---------------------------------------------------------------------------
// HTTP 客户端(仅 GET;AbortController 超时;错误体透传)
// ---------------------------------------------------------------------------

interface ApiResult {
  status: number
  body: unknown
}

/** 连接失败/超时(退出码 3)。main 统一按 --json 格式化输出。 */
class ConnFail extends Error {}

async function apiGet(conn: ConnConfig, apiPath: string, timeoutMs: number): Promise<ApiResult> {
  const url = conn.baseUrl + apiPath
  // 凭据缺失是用法错误(UsageError,退出码 2),不能被下面的连接错误 catch 吞掉
  // 变成 ConnFail(3)——headers 在 try 外解析。
  const headers: Record<string, string> = { accept: 'application/json', ...(authHeader(conn) ?? {}) }
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  let res: Response
  try {
    res = await fetch(url, {
      method: 'GET',
      headers,
      signal: ctrl.signal,
    })
  } catch (e) {
    clearTimeout(timer)
    const msg = (e as Error)?.name === 'AbortError'
      ? `连接超时(${timeoutMs}ms): ${maskUrlCredentials(url)}`
      : `连接失败: ${maskUrlCredentials(url)}(${String((e as Error)?.message ?? e)})`
    throw new ConnFail(msg)
  }
  clearTimeout(timer)
  let body: unknown = null
  const text = await res.text().catch(() => '')
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = { error: 'non-json response', raw: text.slice(0, 500) }
  }
  return { status: res.status, body }
}

// ---------------------------------------------------------------------------
// 命令实现
// ---------------------------------------------------------------------------

function nowIso(): string {
  return new Date().toISOString()
}

/** 实例标识块:目标、观测时间、API 版本、服务版本/部署 commit(未知显式 null)。 */
async function instanceMeta(conn: ConnConfig, timeoutMs: number, json: boolean): Promise<Record<string, unknown>> {
  const meta: Record<string, unknown> = {
    target: conn.baseUrl,
    observedAt: nowIso(),
    apiVersion: API_VERSION,
  }
  // 版本信息拿不到不阻塞主命令(显式 unknown);只有 /api/version 404 等才标 unknown。
  try {
    const r = await apiGet(conn, '/api/version', timeoutMs)
    if (r.status === 200 && r.body && typeof r.body === 'object') {
      const b = r.body as Record<string, unknown>
      meta.server = {
        version: typeof b.version === 'string' ? b.version : null,
        apiVersion: typeof b.apiVersion === 'string' ? b.apiVersion : null,
        deployCommit: typeof b.deployCommit === 'string' ? b.deployCommit : null,
      }
    } else {
      meta.server = { version: null, apiVersion: null, deployCommit: null, note: `HTTP ${r.status}` }
    }
  } catch {
    meta.server = { version: null, apiVersion: null, deployCommit: null, note: 'unknown' }
  }
  const sv = meta.server as { apiVersion?: string | null }
  if (sv?.apiVersion && !SUPPORTED_API_VERSIONS.includes(sv.apiVersion)) {
    diag(`警示: 目标实例 API 版本 ${sv.apiVersion} 不在本 CLI 支持列表 ${SUPPORTED_API_VERSIONS.join(',')};只读查询向前兼容,继续执行但字段可能缺失。`)
  }
  return meta
}

async function cmdStatus(conn: ConnConfig, opts: Record<string, string | true>, json: boolean, timeoutMs: number): Promise<number> {
  const meta = await instanceMeta(conn, timeoutMs, json)
  const r = await apiGet(conn, '/api/health', timeoutMs)
  if (r.status !== 200) return httpFail(r, json, 'health')
  // 200 但响应体不是预期形状(如 text/html 错误页、非 JSON):不能当成功输出。
  // apiGet 已把 non-json 包成 {error:'non-json response'};这里再校验关键字段。
  const h = r.body as {
    api?: string
    worker?: { lastTickAt?: string | null; running?: unknown; heartbeatAgeSec?: number | null; alive?: boolean }
    queue?: { pending?: number; running?: number }
  } | null
  if (!h || typeof h !== 'object' || typeof h.api !== 'string') {
    return httpFail({ status: r.status, body: r.body }, json, 'health(响应体不是预期 JSON 形状)')
  }
  const worker = h.worker ?? {}
  // worker 判定:优先用服务端字段(新);旧服务端无该字段时按心跳年龄本地推算(判据同
  // watchdog:心跳间隔 × 4 = 120s)。失联 ≠ API 挂:api 字段独立报告。
  let workerAlive: boolean
  let ageSec: number | null
  if (typeof worker.alive === 'boolean') {
    workerAlive = worker.alive
    ageSec = typeof worker.heartbeatAgeSec === 'number' ? worker.heartbeatAgeSec : null
  } else if (worker.lastTickAt) {
    ageSec = Math.max(0, Math.round((Date.now() - Date.parse(worker.lastTickAt)) / 1000))
    workerAlive = ageSec * 1000 < 120_000
  } else {
    ageSec = null
    workerAlive = false
  }
  const overall = h.api === 'up' && workerAlive ? 'healthy' : workerAlive ? 'degraded' : 'unhealthy'
  const out = {
    ...meta,
    ok: true,
    status: {
      api: h.api === 'up' ? 'up' : 'unknown',
      worker: {
        alive: workerAlive,
        lastTickAt: worker.lastTickAt ?? null,
        heartbeatAgeSec: ageSec,
        running: worker.running ?? null,
      },
      queue: {
        pending: h.queue?.pending ?? null,
        running: h.queue?.running ?? null,
      },
      overall,
    },
  }
  emitJson(out)
  // 退出码:命令成功即 0(空结果/worker 失联不是命令失败;健康判定在 status 字段里)。
  return EXIT_OK
}

async function cmdSitesList(conn: ConnConfig, opts: Record<string, string | true>, json: boolean, timeoutMs: number): Promise<number> {
  const limit = optInt(opts, 'limit', DEFAULT_LIMIT, 1, MAX_LIMIT)
  const status = optStr(opts, 'status')
  const qs = new URLSearchParams()
  qs.set('limit', String(limit))
  if (status) qs.set('status', status)
  const meta = await instanceMeta(conn, timeoutMs, json)
  const r = await apiGet(conn, `/api/subscriptions?${qs.toString()}`, timeoutMs)
  if (r.status !== 200) return httpFail(r, json, 'subscriptions')
  // API 返回裸数组或 {sites, queryDegraded};统一成 {sites: [...]}。
  const raw = r.body as unknown
  const list = Array.isArray(raw) ? raw : ((raw as { sites?: unknown[] })?.sites ?? [])
  const sites = (list as Record<string, unknown>[]).map((s) => projectSite(s))
  emitJson({ ...meta, ok: true, count: sites.length, limit, ...(Array.isArray(raw) ? {} : { queryDegraded: !!(raw as { queryDegraded?: boolean })?.queryDegraded }), sites })
  return EXIT_OK
}

/** 站点列表/详情的最小投影:去掉正文/日志全文等重字段,保留定位所需证据。 */
function projectSite(s: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: s.id ?? s.slug ?? null,
    slug: s.slug ?? s.id ?? null,
    uid: s.uid ?? null,
    title: s.title ?? null,
    url: s.url != null ? redactSecrets(String(s.url)).text : null,
    status: s.status ?? null,
    hasRss: s.hasRss ?? null,
    rssItems: s.rssItems ?? null,
    rssUrl: s.rssUrl ?? null,
    createdAt: s.createdAt ?? null,
    updatedAt: s.updatedAt ?? null,
    lastRefreshAt: s.lastRefreshAt ?? null,
    lastRefreshOk: s.lastRefreshOk ?? null,
    failCount: s.failCount ?? null,
    nextFetchAt: s.nextFetchAt ?? null,
    intervalMinutes: s.intervalMinutes ?? null,
    error: s.error != null ? redactSecrets(String(s.error)).text : null,
  }
  return out
}

async function cmdSitesGet(conn: ConnConfig, positional: string[], opts: Record<string, string | true>, json: boolean, timeoutMs: number): Promise<number> {
  // positional = ['sites','get',<id>]:id 在第三位。
  const id = positional[2]
  if (!id) throw new UsageError('用法: web2rss sites get <id>')
  const meta = await instanceMeta(conn, timeoutMs, json)
  const r = await apiGet(conn, `/api/subscriptions/${encodeURIComponent(id)}`, timeoutMs)
  if (r.status === 404) {
    return notFoundFail(id, json)
  }
  if (r.status !== 200) return httpFail(r, json, `subscriptions/${id}`)
  const s = r.body as Record<string, unknown>
  // 详情比列表多:最近任务(runs 投影)、最近 feed 写入、失败原因。
  // 不默认带 logTail(原始 agent.log 全文)——issue 要求安全摘要投影。
  const runs = Array.isArray(s.runs) ? (s.runs as Record<string, unknown>[]).slice(0, 10).map((run) => ({
    id: run.id ?? null,
    mode: run.mode ?? null,
    status: run.status ?? null,
    exitCode: run.exitCode ?? null,
    startedAt: run.startedAt ?? null,
    finishedAt: run.finishedAt ?? null,
    durationMs: run.durationMs ?? null,
    error: run.error != null ? redactSecrets(String(run.error)).text : null,
  })) : []
  const lastFeedWrite = s.lastFeedWrite && typeof s.lastFeedWrite === 'object' ? {
    writer: (s.lastFeedWrite as Record<string, unknown>).writer ?? null,
    at: (s.lastFeedWrite as Record<string, unknown>).at ?? null,
    items: (s.lastFeedWrite as Record<string, unknown>).items ?? null,
    note: (s.lastFeedWrite as Record<string, unknown>).note != null
      ? redactSecrets(String((s.lastFeedWrite as Record<string, unknown>).note)).text : null,
  } : null
  emitJson({
    ...meta,
    ok: true,
    site: {
      ...projectSite(s),
      interest: s.interest != null ? String(s.interest) : null,
      notes: s.notes != null ? String(s.notes) : null,
      tags: Array.isArray(s.tags) ? s.tags : [],
      categories: Array.isArray(s.categories) ? s.categories : [],
      lastRun: s.lastRun && typeof s.lastRun === 'object' ? {
        ok: (s.lastRun as Record<string, unknown>).ok ?? null,
        finishedAt: (s.lastRun as Record<string, unknown>).finishedAt ?? null,
        error: (s.lastRun as Record<string, unknown>).error != null
          ? redactSecrets(String((s.lastRun as Record<string, unknown>).error)).text : null,
      } : null,
      runs,
      lastFeedWrite,
    },
  })
  return EXIT_OK
}

async function cmdTasksList(conn: ConnConfig, positional: string[], opts: Record<string, string | true>, json: boolean, timeoutMs: number): Promise<number> {
  const limit = optInt(opts, 'limit', DEFAULT_LIMIT, 1, MAX_LIMIT)
  const status = optStr(opts, 'status')
  // positional = ['tasks','list'(可选),<site>(可选)]:site 只认 --site 或第三位
  // (第二位是子命令名 list,不能当 site)。
  const site = optStr(opts, 'site') ?? (positional[1] === 'list' ? positional[2] : positional[1])
  const qs = new URLSearchParams()
  qs.set('limit', String(limit))
  if (status) qs.set('status', status)
  if (site) qs.set('site', site)
  const meta = await instanceMeta(conn, timeoutMs, json)
  const r = await apiGet(conn, `/api/tasks?${qs.toString()}`, timeoutMs)
  if (r.status !== 200) return httpFail(r, json, 'tasks')
  const b = r.body as { tasks?: unknown[]; pending?: number; running?: number }
  const tasks = (Array.isArray(b.tasks) ? b.tasks : []).map((t) => projectTask(t as Record<string, unknown>))
  emitJson({ ...meta, ok: true, count: tasks.length, limit, pending: b.pending ?? null, running: b.running ?? null, tasks })
  return EXIT_OK
}

function projectTask(t: Record<string, unknown>): Record<string, unknown> {
  return {
    id: t.id ?? null,
    slug: t.slug ?? null,
    mode: t.mode ?? null,
    queue: t.queue ?? null,
    status: t.status ?? null,
    attempts: t.attempts ?? null,
    enqueuedAt: t.enqueuedAt ?? null,
    startedAt: t.startedAt ?? null,
    finishedAt: t.finishedAt ?? null,
    // 失败分类:status=failed 的 error 摘要(脱敏截断),不返回完整请求体/payload。
    error: t.error != null ? redactSecrets(String(t.error)).text.slice(0, 500) : null,
  }
}

async function cmdQueue(conn: ConnConfig, opts: Record<string, string | true>, json: boolean, timeoutMs: number): Promise<number> {
  const meta = await instanceMeta(conn, timeoutMs, json)
  const r = await apiGet(conn, '/api/queue', timeoutMs)
  if (r.status !== 200) return httpFail(r, json, 'queue')
  const q = r.body as { busy?: boolean; queue?: unknown[] }
  const queue = (Array.isArray(q.queue) ? q.queue : []).map((p) => ({
    id: (p as Record<string, unknown>).id ?? null,
    mode: (p as Record<string, unknown>).mode ?? null,
    enqueuedAt: (p as Record<string, unknown>).enqueuedAt ?? null,
  }))
  emitJson({ ...meta, ok: true, busy: q.busy ?? null, count: queue.length, queue })
  return EXIT_OK
}

async function cmdAlertsList(conn: ConnConfig, opts: Record<string, string | true>, json: boolean, timeoutMs: number): Promise<number> {
  const meta = await instanceMeta(conn, timeoutMs, json)
  const r = await apiGet(conn, '/api/alerts', timeoutMs)
  if (r.status !== 200) return httpFail(r, json, 'alerts')
  const b = r.body as { alerts?: unknown[] }
  const alerts = (Array.isArray(b.alerts) ? b.alerts : []).map((a) => ({
    id: (a as Record<string, unknown>).id ?? null,
    siteUid: (a as Record<string, unknown>).siteUid ?? null,
    kind: (a as Record<string, unknown>).kind ?? null,
    createdAt: (a as Record<string, unknown>).createdAt ?? null,
    // detail 是自由文本(可能含 URL/凭据),脱敏后输出;不返回原始日志全文。
    detail: (a as Record<string, unknown>).detail != null
      ? redactSecrets(String((a as Record<string, unknown>).detail)).text.slice(0, 500) : null,
  }))
  emitJson({ ...meta, ok: true, count: alerts.length, alerts })
  return EXIT_OK
}

async function cmdVerifyList(conn: ConnConfig, opts: Record<string, string | true>, json: boolean, timeoutMs: number): Promise<number> {
  const meta = await instanceMeta(conn, timeoutMs, json)
  const r = await apiGet(conn, '/api/verify/tasks', timeoutMs)
  if (r.status !== 200) return httpFail(r, json, 'verify/tasks')
  const list = r.body as unknown
  const tasks = (Array.isArray(list) ? list : []).map((t) => ({
    taskId: (t as Record<string, unknown>).taskId ?? null,
    interest: (t as Record<string, unknown>).interest ?? null,
    model: (t as Record<string, unknown>).model ?? null,
    createdAt: (t as Record<string, unknown>).createdAt ?? null,
    done: (t as Record<string, unknown>).done ?? null,
    sites: (t as Record<string, unknown>).sites ?? null,
    items: (t as Record<string, unknown>).items ?? null,
    counts: (t as Record<string, unknown>).counts ?? null,
  }))
  emitJson({ ...meta, ok: true, count: tasks.length, tasks })
  return EXIT_OK
}

async function cmdCapabilities(conn: ConnConfig | null, opts: Record<string, string | true>, json: boolean, timeoutMs: number): Promise<number> {
  const commands = [
    { name: 'status', args: [], readOnly: true, summary: 'api 存活、worker 心跳年龄、队列深度;区分 worker 失联与 API 在线;含部署版本与观测时间' },
    { name: 'sites list', args: ['--status <st>', '--limit <n>'], readOnly: true, summary: '站点列表:状态、RSS 可用性/条目数、刷新时间、失败计数' },
    { name: 'sites get <id>', args: [], readOnly: true, summary: '单站详情:最近任务、最近 feed 写入、失败原因(不含原始日志全文)' },
    { name: 'tasks list', args: ['--status <st>', '--site <id>', '--limit <n>'], readOnly: true, summary: '任务列表:状态/任务 ID/时间/失败分类(有界分页)' },
    { name: 'queue', args: [], readOnly: true, summary: '队列快照:busy 与 pending 列表' },
    { name: 'alerts list', args: [], readOnly: true, summary: '未解决告警:抓取失败/内容异常/长期无更新/欠全文降级/状态对账(仅输出已有信号)' },
    { name: 'verify list', args: [], readOnly: true, summary: '核验任务状态(不发起核验、不重新判定)' },
    { name: 'capabilities', args: [], readOnly: true, summary: '命令、参数、只读属性、支持的 API 版本、已知限制' },
  ]
  const out: Record<string, unknown> = {
    ok: true,
    client: { name: 'web2rss-cli', version: CLIENT_VERSION, apiVersion: API_VERSION },
    supportedApiVersions: SUPPORTED_API_VERSIONS,
    commands,
    exitCodes: { 0: '命令成功(含空结果)', 2: '参数/用法错误', 3: '连接失败或超时', 4: 'HTTP 错误(401/403/404/500 等)' },
    limits: { defaultLimit: DEFAULT_LIMIT, maxLimit: MAX_LIMIT, defaultTimeoutMs: DEFAULT_TIMEOUT_MS, maxTimeoutMs: MAX_TIMEOUT_MS },
    knownLimitations: [
      '只读:仅 GET,不触发任务/推理/写入;不实现 refresh/maintain/fulltext、删除/重建、配置写入',
      '服务版本/部署 commit 来自目标实例 /api/version;未注入 W2RSS_DEPLOY_COMMIT 时为 null(unknown),不用客户端版本冒充',
      'worker 失联判定 = 心跳年龄 > 120s(心跳间隔 × 4,与 watchdog 同口径);服务端新字段优先',
      '输出为最小必要投影:不含原始 agent.log 全文、完整请求体;凭据/URL userinfo 一律打码',
      '跨环境实测(另一台主机)需已授权的私有网络/SSH 隧道;无授权链路时报阻塞,不擅自改生产监听',
    ],
  }
  if (conn) {
    // capabilities 也尝试带目标实例信息(拿不到不阻塞)。
    out.target = await instanceMeta(conn, timeoutMs, json)
  }
  emitJson(out)
  return EXIT_OK
}

// ---------------------------------------------------------------------------
// 错误出口
// ---------------------------------------------------------------------------

function httpFail(r: ApiResult, json: boolean, what: string): number {
  const body = r.body
  const msg = body && typeof body === 'object' && 'error' in body
    ? redactSecrets(String((body as { error: unknown }).error)).text
    : `HTTP ${r.status}`
  if (json) {
    emitJson({ ok: false, error: { code: EXIT_HTTP, httpStatus: r.status, message: msg, what } })
  } else {
    diag(`错误(${EXIT_HTTP}): ${what} 返回 HTTP ${r.status}: ${msg}`)
  }
  return EXIT_HTTP
}

function notFoundFail(id: string, json: boolean): number {
  if (json) {
    emitJson({ ok: false, error: { code: EXIT_HTTP, httpStatus: 404, message: `no such site: ${id}`, what: `subscriptions/${id}` } })
  } else {
    diag(`错误(${EXIT_HTTP}): 站点不存在: ${id}`)
  }
  return EXIT_HTTP
}

// ---------------------------------------------------------------------------
// --help
// ---------------------------------------------------------------------------

const HELP = `web2rss 只读诊断 CLI(issue #22)——现有 API 的薄客户端,零依赖单文件。

用法:
  node web2rss-cli.ts <命令> [参数] [选项]

命令(全部只读,仅 GET):
  status                     api/worker/队列健康 + 部署版本 + 观测时间
  sites list [--status st] [--limit n]
  sites get <id>             单站详情(最近任务/feed 写入/失败原因)
  tasks list [--status st] [--site id] [--limit n]
  queue                      队列快照
  alerts list                未解决告警(抓取失败/内容异常/无更新/降级/对账)
  verify list                核验任务状态
  capabilities               命令/参数/只读属性/API 版本/已知限制

连接:
  --base-url <url>           目标实例地址(默认 $W2RSS_BASE_URL 或 http://127.0.0.1:8188)
  --profile <name>           ~/.web2rss/profiles/<name>.json {baseUrl, tokenEnv}
  --timeout-ms <n>           超时(默认 ${DEFAULT_TIMEOUT_MS},上限 ${MAX_TIMEOUT_MS})

输出:
  --json                     stdout 只输出机器可解析 JSON(诊断走 stderr)
  --version / -V             客户端版本
  --help / -h                本帮助

退出码:0 成功(含空结果) | 2 参数错误 | 3 连接失败/超时 | 4 HTTP 错误
凭据:只走环境变量(profile.tokenEnv 指定变量名,或 W2RSS_API_TOKEN);不进命令行/输出。

示例(远程实例,经已授权隧道):
  node web2rss-cli.ts status --json --base-url http://10.0.0.5:8188
  node web2rss-cli.ts tasks list --status failed --site gongkong --json
  node web2rss-cli.ts alerts list --json --profile prod
`

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

export async function main(argv: string[]): Promise<number> {
  let parsed: ParsedArgs
  try {
    parsed = parseArgs(argv)
  } catch (e) {
    fail(EXIT_USAGE, String((e as Error)?.message ?? e), false)
  }
  const { positional, opts } = parsed
  const json = opts['json'] === true || opts['json'] === ''
  // 全局选项先于子命令解析(连接配置对所有命令生效)。
  let conn: ConnConfig | null = null
  let timeoutMs = DEFAULT_TIMEOUT_MS
  try {
    timeoutMs = optInt(opts, 'timeout-ms', DEFAULT_TIMEOUT_MS, 1000, MAX_TIMEOUT_MS)
  } catch (e) {
    fail(EXIT_USAGE, (e as Error).message, json)
  }
  if (opts['version'] === true || opts['V'] === true) {
    if (json) emitJson({ ok: true, client: { name: 'web2rss-cli', version: CLIENT_VERSION, apiVersion: API_VERSION } })
    else process.stdout.write(`${CLIENT_VERSION}\n`)
    return EXIT_OK
  }
  if (positional.length === 0 || opts['help'] === true || opts['h'] === true) {
    if (json && positional.length === 0) {
      emitJson({ ok: false, error: { code: EXIT_USAGE, message: 'missing command; see --help' } })
      return EXIT_USAGE
    }
    process.stdout.write(HELP)
    return EXIT_OK
  }
  const cmd = positional[0]
  try {
    if (cmd === 'capabilities') {
      // capabilities 本地即可答(零连接);仅当显式给了连接选项时才附目标实例信息。
      const hasConnOpt = Boolean(optStr(opts, 'base-url') || optStr(opts, 'profile') || process.env.W2RSS_BASE_URL)
      conn = hasConnOpt ? resolveConn(opts) : null
      return await cmdCapabilities(conn, opts, json, timeoutMs)
    }
    conn = resolveConn(opts)
    switch (cmd) {
      case 'status':
        return await cmdStatus(conn, opts, json, timeoutMs)
      case 'sites': {
        const sub = positional[1]
        if (sub === 'list') return await cmdSitesList(conn, opts, json, timeoutMs)
        if (sub === 'get') return await cmdSitesGet(conn, positional, opts, json, timeoutMs)
        throw new UsageError(`未知 sites 子命令: ${sub ?? '(空)'};支持 list / get <id>`)}
      case 'tasks': {
        const sub = positional[1]
        if (sub === 'list' || sub === undefined) return await cmdTasksList(conn, positional, opts, json, timeoutMs)
        throw new UsageError(`未知 tasks 子命令: ${sub};支持 list`)}
      case 'queue':
        return await cmdQueue(conn, opts, json, timeoutMs)
      case 'alerts': {
        const sub = positional[1]
        if (sub === 'list' || sub === undefined) return await cmdAlertsList(conn, opts, json, timeoutMs)
        throw new UsageError(`未知 alerts 子命令: ${sub};支持 list`)}
      case 'verify': {
        const sub = positional[1]
        if (sub === 'list' || sub === undefined) return await cmdVerifyList(conn, opts, json, timeoutMs)
        throw new UsageError(`未知 verify 子命令: ${sub};支持 list`)}
      default:
        throw new UsageError(`未知命令: ${cmd};见 --help`)}
  } catch (e) {
    if (e instanceof UsageError) {
      fail(EXIT_USAGE, e.message, json)
    }
    if (e instanceof ConnFail) {
      fail(EXIT_CONN, e.message, json)
    }
    // 未预期错误:CLI 自身 bug 属实现错误,用 1 区分于用法错误(2);
    // json 模式带 code 1,诊断细节进 stderr。
    diag(`CLI 内部错误: ${String((e as Error)?.message ?? e)}`)
    if (json) emitJson({ ok: false, error: { code: 1, message: 'CLI internal error' } })
    return 1
  }
}

// 直接执行(非被 import 时)。测试通过 import { main } 调用,不触发此分支。
const isDirectRun = process.argv[1] && import.meta.url === `file://${path.resolve(process.argv[1])}`
if (isDirectRun) {
  main(process.argv.slice(2)).then((code) => process.exit(code)).catch((e) => {
    diag(`CLI 内部错误: ${String((e as Error)?.message ?? e)}`)
    process.exit(1)
  })
}