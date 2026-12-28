/**
 * SSRF 防护(issue #29,2026-12-26):私网/回环/链路本地地址拦截。
 *
 * 背景:服务无鉴权、默认监听 0.0.0.0,入站只校验 http(s) 协议——内网任意
 * 机器可提交指向 127.0.0.1 / 内网网段 / 169.254.169.254 的站点 url,scraper
 * 与 fetchArticleText 直抓,内容进 rss.xml 后经 /rss/:id 与 /sites 静态前缀
 * 对全内网可见(内网资源经 feed 外带)。
 *
 * 三个出口:
 *   1. assertPublicUrl(url):解析 url 的 IP(字面量直判;主机名 DNS 全量解析),
 *      命中私网/回环/链路本地/未指定段即抛 SsrfBlockedError。入站校验用
 *      (server.ts 的 POST/PATCH 订阅端点)。
 *   2. fetchGuarded(url, init, opts):手动逐跳跟随重定向,每一跳(含重定向
 *      目标)都过 assertPublicUrl;跨主机重定向记录目标。lib/extract 的
 *      fetchArticleText 改用它,redirect 不再是裸 'follow'。
 *   3. isPrivateIp(ip):纯判定函数(IPv4/IPv6,含 IPv4-mapped 形态),供上面
 *      两者与测试共用。
 *
 * 显式放行:W2RSS_ALLOW_PRIVATE=1(调用期读取,非模块加载期定格)整体放行,
 * 供本地开发/本地假服务测试;生产不设。
 *
 * 已知边界(不假装解决):
 *   - DNS rebinding(同一域名校验时解析公网、抓取时解析内网)不在本模块范围,
 *     完全防住需要连接 IP 钉扎,超出 issue 修法;
 *   - sites/<id>/scraper.ts 各自的裸 fetch 不在本模块范围(生产产物不代改);
 *     站点 url 本身已在入站校验拦掉私网目标。
 *
 * 零依赖:只用 node 内置(net/dns),与 lib/ 其它模块一致,可被 bwrap 沙箱内的
 * 站点代码 import(不 import src/,保持 lib/ 独立)。
 */
import dns from 'node:dns/promises'
import net from 'node:net'

/** 显式放行私网目标(W2RSS_ALLOW_PRIVATE=1)。调用期读取 env,改 env 即生效。 */
export function allowPrivate(): boolean {
  return process.env.W2RSS_ALLOW_PRIVATE === '1'
}

/** SSRF 拦截专用错误:入站层据此回 400,抓取层据此留痕后跳过单条。 */
export class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SsrfBlockedError'
  }
}

/** 去掉 IPv6 字面量的方括号与 zone id(fe80::1%eth0 → fe80::1)。 */
function stripBracketsZone(ip: string): string {
  const zi = ip.indexOf('%')
  const noZone = zi >= 0 ? ip.slice(0, zi) : ip
  return noZone.replace(/^\[|\]$/g, '')
}

/** IPv4 点分十进制 → 4 字节;非法返回 null。 */
function ipv4Bytes(ip: string): number[] | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  const bytes: number[] = []
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null
    const n = Number(p)
    if (n > 255) return null
    bytes.push(n)
  }
  return bytes
}

/**
 * IPv4 私网/回环/链路本地/本网段判定:
 *   0.0.0.0/8(本网段,含 0.0.0.0 这一经典 SSRF 目标)、10.0.0.0/8、127.0.0.0/8(回环)、
 *   169.254.0.0/16(链路本地,含 169.254.169.254 云元数据)、172.16.0.0/12、192.168.0.0/16。
 * 100.64/10(CGNAT)不在 issue 列举范围,且不属 RFC1918 私网,不拦(避免误伤
 * Tailscale 类组网的用户自建源)。
 */
function isPrivateIpv4(ip: string): boolean {
  const b = ipv4Bytes(ip)
  if (!b) return false
  const [a, c] = b
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 172 && c >= 16 && c <= 31) return true
  if (a === 192 && c === 168) return true
  if (a === 169 && c === 254) return true
  return false
}

/**
 * IPv6 展开成 8 个 16-bit 组(处理 :: 压缩与内嵌 IPv4 尾巴)。
 * 内嵌形态(::ffff:1.2.3.4 / ::1.2.3.4 / ::ffff:7f00:1)统一转成 hex 组,
 * 由 isPrivateIpv6 的 mapped 分支还原成 IPv4 再判。非法返回 null。
 */
function expandIpv6(rawIp: string): number[] | null {
  const s = stripBracketsZone(rawIp).toLowerCase()
  if (!s.includes(':')) return null
  let str = s
  // 内嵌 IPv4 尾巴(::ffff:1.2.3.4 / ::1.2.3.4):末段含 '.' → 拆成两个 16-bit 组
  const lastColon = str.lastIndexOf(':')
  const tail = str.slice(lastColon + 1)
  if (tail.includes('.')) {
    const b = ipv4Bytes(tail)
    if (!b) return null
    str = str.slice(0, lastColon + 1) + ((b[0] << 8) | b[1]).toString(16) + ':' + ((b[2] << 8) | b[3]).toString(16)
  }
  const dc = str.indexOf('::')
  const groups: number[] = []
  if (dc >= 0) {
    const left = str.slice(0, dc) ? str.slice(0, dc).split(':') : []
    const right = str.slice(dc + 2) ? str.slice(dc + 2).split(':') : []
    const parsed: number[] = []
    for (const g of [...left, ...right]) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null
      parsed.push(parseInt(g, 16))
    }
    const missing = 8 - parsed.length
    if (missing < 0) return null
    for (const g of left) groups.push(parseInt(g, 16))
    for (let i = 0; i < missing; i++) groups.push(0)
    for (const g of right) groups.push(parseInt(g, 16))
  } else {
    const parts = str.split(':')
    if (parts.length !== 8) return null
    for (const g of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null
      groups.push(parseInt(g, 16))
    }
  }
  return groups.length === 8 ? groups : null
}

/**
 * IPv6 私网/回环/链路本地/站点本地/未指定判定:
 *   ::(未指定)、::1(回环)、fe80::/10(链路本地)、fec0::/10(站点本地,已废弃)、
 *   fc00::/7(唯一本地 ULA),以及 IPv4-mapped/compatible 形态(::ffff:a.b.c.d /
 *   ::a.b.c.d,含 hex 形态 ::ffff:7f00:1)还原成 IPv4 后按 IPv4 规则判。
 */
function isPrivateIpv6(rawIp: string): boolean {
  const g = expandIpv6(rawIp)
  if (!g) return false
  // :: 未指定
  if (g.every((x) => x === 0)) return true
  // ::1 回环
  if (g[7] === 1 && g.slice(0, 7).every((x) => x === 0)) return true
  // fe80::/10 链路本地、fec0::/10 站点本地:首组前 10 bit 固定
  const g0 = g[0]
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true
  // fc00::/7 唯一本地:首组前 7 bit 固定
  if ((g0 & 0xfe00) === 0xfc00) return true
  // IPv4-mapped(::ffff:a.b.c.d):前 5 组为 0 且第 6 组为 0xffff
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return isPrivateIpv4(`${(g[6] >> 8) & 0xff}.${g[6] & 0xff}.${(g[7] >> 8) & 0xff}.${g[7] & 0xff}`)
  }
  // IPv4-compatible(::a.b.c.d,已废弃):前 6 组为 0(:: 与 ::1 已先行拦截)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return isPrivateIpv4(`${(g[6] >> 8) & 0xff}.${g[6] & 0xff}.${(g[7] >> 8) & 0xff}.${g[7] & 0xff}`)
  }
  return false
}

/**
 * IP 是否私网/回环/链路本地/未指定。接受带方括号/zone 的 IPv6 字面量与
 * IPv4-mapped 形态;非 IP 字符串返回 false(判定函数只认字面量)。
 */
export function isPrivateIp(rawIp: string): boolean {
  const ip = stripBracketsZone(String(rawIp).trim())
  const fam = net.isIP(ip)
  if (fam === 4) return isPrivateIpv4(ip)
  if (fam === 6) return isPrivateIpv6(ip)
  return false
}

/**
 * 校验 url 目标不是私网/回环/链路本地地址;命中抛 SsrfBlockedError。
 * - allowPrivate()(W2RSS_ALLOW_PRIVATE=1)时整体放行;
 * - 主机是 IP 字面量:直判,不做 DNS;
 * - 主机是域名:DNS 全量解析(all),任一地址命中私网即拒;
 * - 解析失败/无结果:拒(fail-closed——校验的契约是「确认目标非内网」,
 *   确认不了就拒;瞬时解析失败的合法站点可重试)。
 *
 * 测试接缝:opts.lookup 可注入解析器(本地假服务测试用,不真打 DNS);
 * 生产不传,走 node:dns 真实解析。
 */
export async function assertPublicUrl(
  rawUrl: string,
  opts: { lookup?: (host: string) => Promise<{ address: string; family: number }[]> } = {},
): Promise<void> {
  if (allowPrivate()) return
  let u: URL
  try {
    u = new URL(rawUrl)
  } catch {
    throw new SsrfBlockedError(`URL 非法,无法校验: ${String(rawUrl).slice(0, 200)}`)
  }
  if (!/^https?:$/.test(u.protocol)) {
    throw new SsrfBlockedError(`协议非 http(s): ${u.protocol}`)
  }
  // URL.hostname 对 IPv6 字面量带方括号(且内嵌 IPv4 会被规范化,如
  // [::ffff:127.0.0.1] → [::ffff:7f00:1]),先去括号再判 isIP。
  const host = u.hostname.replace(/^\[|\]$/g, '')
  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      throw new SsrfBlockedError(`目标 ${host} 是私网/回环/链路本地地址`)
    }
    return
  }
  let addrs: { address: string; family: number }[]
  if (opts.lookup) {
    try {
      addrs = await opts.lookup(host)
    } catch (e) {
      throw new SsrfBlockedError(`域名解析失败,无法确认非内网地址: ${host}(${(e as Error).message})`)
    }
  } else {
    try {
      addrs = await dns.lookup(host, { all: true })
    } catch (e) {
      throw new SsrfBlockedError(`域名解析失败,无法确认非内网地址: ${host}(${(e as Error).message})`)
    }
  }
  if (!addrs.length) {
    throw new SsrfBlockedError(`域名无解析结果,无法确认非内网地址: ${host}`)
  }
  for (const a of addrs) {
    if (isPrivateIp(a.address)) {
      throw new SsrfBlockedError(`域名 ${host} 解析到私网/回环/链路本地地址 ${a.address}`)
    }
  }
}

/** 重定向状态码(303 对 GET 无方法切换语义差异,本模块只发 GET)。 */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

export interface GuardedFetchOptions {
  /** 最大重定向跳数,默认 5。超过抛错(与 redirect:'follow' 的超限行为对齐)。 */
  maxRedirects?: number
  /**
   * 每跳目标校验,默认 (url) => assertPublicUrl(url, { lookup })。
   * 测试接缝:本地假服务验证「重定向到私网目标被拦」而不访问外部站点时注入。
   */
  checkUrl?: (url: string) => Promise<void> | void
  /** 域名解析器(透传给 assertPublicUrl 的 lookup;测试用本地假解析,不真打 DNS)。 */
  lookup?: (host: string) => Promise<{ address: string; family: number }[]>
  /** 跨主机重定向的记录出口,默认 console.error(issue 修法「记录重定向目标」)。 */
  log?: (message: string) => void
}

/**
 * 带 SSRF 防护的 fetch:手动逐跳跟随重定向,每一跳(含首个目标与每个重定向
 * 目标)都过 checkUrl(默认私网拦截);跨主机重定向经 log 记录目标。
 * 替代裸 fetch 的 redirect:'follow'——后者会把请求带到任意私网地址。
 */
export async function fetchGuarded(
  url: string,
  init: RequestInit = {},
  opts: GuardedFetchOptions = {},
): Promise<Response> {
  const maxRedirects = opts.maxRedirects ?? 5
  const check = opts.checkUrl ?? ((u: string) => assertPublicUrl(u, { lookup: opts.lookup }))
  const log = opts.log ?? ((m: string) => console.error(m))
  let current = url
  for (let hop = 0; hop <= maxRedirects; hop++) {
    await check(current)
    const res = await fetch(current, { ...init, redirect: 'manual' })
    if (!REDIRECT_STATUSES.has(res.status)) return res
    const loc = res.headers.get('location')
    if (!loc) return res
    let next: string
    try {
      next = new URL(loc, current).toString()
    } catch {
      return res // Location 非法:按原样返回,由调用方处理
    }
    const curHost = new URL(current).host
    const nextHost = new URL(next).host
    if (curHost !== nextHost) log(`[ssrf] 重定向跨主机: ${current} -> ${next}`)
    current = next
  }
  throw new Error(`重定向超过 ${maxRedirects} 跳: ${url}`)
}