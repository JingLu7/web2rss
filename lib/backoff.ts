/**
 * web2rss 共享限流退避模块(2026-12-14 07-task 共享抓取工具库,本人拍板立项)。
 *
 * 抽取自 sites/github/scraper.ts:218-240(全项目唯一完整 429/Retry-After 实现),
 * 作为「被限流」的标准应对(反爬应对手册第六节指向本实现)。
 *
 * 语义(github 实测形态,原样保留):
 *   - 最多 4 次尝试(1 次正常 + 3 次重试);
 *   - 403/429 时读 Retry-After 头退避,无头则 attempt*15s 递增;
 *   - 退避封顶 120s;
 *   - 每次请求 45s 超时(AbortController,github 原值,大于克制协议 15s 因为 API 响应慢)。
 *
 * 只依赖 node 内置;fetch 由调用方传入(便于注入 headers/超时/测试桩)。
 */

export interface BackoffOptions {
  /** 最多尝试次数(含首次),默认 4 */
  maxAttempts?: number
  /** 单次请求超时 ms,默认 45_000(github 原值) */
  timeoutMs?: number
  /** 无 Retry-After 头时的递增退避基数 ms/attempt,默认 15_000 */
  baseBackoffMs?: number
  /** 退避封顶 ms,默认 120_000 */
  maxBackoffMs?: number
  /** 日志前缀,默认 'backoff' */
  logPrefix?: string
  /** 判定「需退避」的状态码,默认 403/429 */
  retryStatuses?: number[]
}

export interface BackoffResult<T> {
  ok: boolean
  status: number
  value: T | null
  attempts: number
  error?: string
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * 带限流退避的 fetch 包装。fetcher 收到 (url, signal) 返回 Response。
 * 403/429(或 retryStatuses 指定)时读 Retry-After 退避重试;其余状态码直接返回。
 * 网络异常:未达 maxAttempts 时退避重试,最后一次仍失败则抛出。
 */
export async function fetchWithBackoff<T>(
  url: string,
  fetcher: (url: string, signal: AbortSignal) => Promise<Response>,
  opts: BackoffOptions = {},
): Promise<BackoffResult<T>> {
  const maxAttempts = opts.maxAttempts ?? 4
  const timeoutMs = opts.timeoutMs ?? 45_000
  const baseBackoffMs = opts.baseBackoffMs ?? 15_000
  const maxBackoffMs = opts.maxBackoffMs ?? 120_000
  const logPrefix = opts.logPrefix ?? 'backoff'
  const retryStatuses = opts.retryStatuses ?? [403, 429]

  let status = 0
  let lastError: string | undefined
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let retryAfter: string | null = null
    try {
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), timeoutMs)
      try {
        const res = await fetcher(url, ctrl.signal)
        status = res.status
        retryAfter = res.headers.get('retry-after')
        if (res.ok) {
          const text = await res.text()
          let value: T
          try {
            value = JSON.parse(text) as T
          } catch {
            value = text as unknown as T
          }
          return { ok: true, status, value, attempts: attempt }
        }
        if (retryStatuses.includes(res.status)) {
          console.error(`[${logPrefix}] HTTP ${res.status}${retryAfter ? ` Retry-After=${retryAfter}s` : ''} (attempt ${attempt}/${maxAttempts})`)
        } else {
          // 非限流错误码(404/500 等):不退避,直接失败
          return { ok: false, status, value: null, attempts: attempt, error: `HTTP ${res.status}` }
        }
      } finally {
        clearTimeout(timer)
      }
    } catch (e) {
      lastError = (e as Error).message
      if (attempt < maxAttempts) {
        console.error(`[${logPrefix}] 请求异常: ${lastError} (attempt ${attempt}/${maxAttempts},退避重试)`)
      }
    }
    // 退避:有 Retry-After 用它,无则 attempt*baseBackoffMs,封顶 maxBackoffMs
    if (attempt < maxAttempts) {
      const ra = retryAfter && Number(retryAfter) > 0 ? Number(retryAfter) * 1000 : attempt * baseBackoffMs
      const wait = Math.min(ra, maxBackoffMs)
      await sleep(wait)
    }
  }
  return { ok: false, status, value: null, attempts: maxAttempts, error: lastError ?? `HTTP ${status} after ${maxAttempts} attempts` }
}
