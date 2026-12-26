/**
 * web2rss 共享正文提取模块(2026-12-14 07-task 共享抓取工具库,本人拍板立项)。
 *
 * 解决两类问题:
 *  1. 二进制混入正文(2026-12-14 编码体检 C 步实锤):vatoptec/smtc 的 content:encoded
 *     是 PDF/图片字节流被当文本抓出 2 万+ U+FFFD。本模块的 fetchArticleText 在解码
 *     前做**二进制拒绝**:Content-Type 非 text/* 或字节流魔数是 PDF/PNG/JPEG/GIF 时
 *     直接判非正文,返回空串(宁缺毋滥,不把二进制塞进 content)。
 *  2. 25 份 content.mjs 重复实现(执行书 M4:4005 行/22 import):抽通用清洗 + 常量
 *     + 单条 fetch 超时/重试/间隔,站点 content.mjs 可逐步迁到 import 本模块。
 *
 * 克制协议默认值(执行书 M5/H1 拍板,全项目统一):
 *   单条 15s 超时 + 串行 + 请求间隔 ≥500ms + 单条失败跳过(绝不让整站失败);
 *   截断 6000 字符;<200 字符视为提取失败(返回空串)。
 *
 * 只依赖 node 内置;解码委托 lib/decode.ts 分层解码。
 */

import { decodeResponse, decodeBytes } from './decode.ts'
import { fetchGuarded } from './ssrf.ts'

export const CONTENT_TRUNCATE_LIMIT = 6000
export const CONTENT_MIN_LENGTH = 200
export const FETCH_TIMEOUT_MS = 15_000
export const REQUEST_INTERVAL_MS = 500

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** 二进制魔数:命中即判非正文(PDF/PNG/JPEG/GIF/ZIP) */
const BINARY_MAGIC: Array<[number[], string]> = [
  [[0x25, 0x50, 0x44, 0x46], 'PDF'], // %PDF
  [[0x89, 0x50, 0x4e, 0x47], 'PNG'],
  [[0xff, 0xd8, 0xff], 'JPEG'],
  [[0x47, 0x49, 0x46, 0x38], 'GIF'], // GIF8
  [[0x50, 0x4b, 0x03, 0x04], 'ZIP'],
]

/** 字节流是否像二进制资源(魔数命中) */
export function looksBinary(buf: Buffer): string | null {
  for (const [magic, name] of BINARY_MAGIC) {
    if (buf.length >= magic.length && magic.every((b, i) => buf[i] === b)) return name
  }
  return null
}

/** Content-Type 是否明确是非文本类型(text/* 与 xml/json 之外) */
export function isNonTextContentType(contentType: string | null | undefined): boolean {
  if (!contentType) return false // 无声明不武断拒绝,交给魔数判
  const ct = contentType.toLowerCase()
  if (/^text\//.test(ct)) return false
  if (/\/(xml|json|javascript|ecmascript)/.test(ct)) return false
  // image/ application/pdf application/zip application/octet-stream 等
  return /^(image|application\/(pdf|zip|octet-stream|gzip|x-.))/i.test(ct)
}

/**
 * 抓单篇正文 URL,返回纯文本正文(已截断);非正文/失败返回空串。
 * 二进制拒绝:Content-Type 非 text/* 或魔数命中 -> 空串(不进 content)。
 * 解码:分层(声明 charset -> UTF-8 fatal -> GBK 回退)。
 * 单条失败不抛错(克制协议:绝不让整站失败)。
 * SSRF 防护(issue #29):改走 fetchGuarded——初始目标与每一跳重定向目标都过
 * 私网拦截(命中私网/回环/链路本地即拒,单条失败跳过语义不变),跨主机重定向
 * 记录目标;W2RSS_ALLOW_PRIVATE=1 显式放行(本地假服务测试)。
 */
export async function fetchArticleText(
  url: string,
  opts: { timeoutMs?: number; referer?: string; lax?: boolean } = {},
): Promise<string> {
  const timeoutMs = opts.timeoutMs ?? FETCH_TIMEOUT_MS
  try {
    const res = await fetchGuarded(url, {
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        ...(opts.referer ? { Referer: opts.referer } : {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return ''
    // 二进制拒绝第一道:Content-Type
    if (isNonTextContentType(res.headers.get('content-type'))) return ''
    const buf = Buffer.from(await res.arrayBuffer())
    // 二进制拒绝第二道:魔数(防 Content-Type 谎报 text/html 实为 PDF)
    const magic = looksBinary(buf)
    if (magic) return ''
    // 分层解码(声明 charset -> UTF-8 fatal -> GBK)
    const headerCs = res.headers.get('content-type')
    const html = decodeBytes(buf, { declared: headerCs, lax: opts.lax })
    return extractTextFromHtml(html)
  } catch {
    return '' // 单条失败跳过,不抛错
  }
}

/**
 * 为 entries 前 topN 条补 content 字段(就地改)。
 * 串行、间隔 ≥500ms、单条失败跳过;全站原文请求 ≤maxRequests。
 * 绝不抛错影响整站(克制协议)。
 */
export async function fillTopContents(
  entries: Array<Record<string, unknown>>,
  opts: {
    topN?: number
    maxRequests?: number
    intervalMs?: number
    timeoutMs?: number
    referer?: string
    lax?: boolean
    logPrefix?: string
  } = {},
): Promise<Array<Record<string, unknown>>> {
  const topN = opts.topN ?? 8
  const maxRequests = opts.maxRequests ?? 10
  const intervalMs = opts.intervalMs ?? REQUEST_INTERVAL_MS
  const top = entries.slice(0, topN)
  let fetched = 0
  for (const e of top) {
    if (fetched >= maxRequests) break
    const url = typeof e.url === 'string' ? e.url : ''
    if (!url) continue
    try {
      const text = await fetchArticleText(url, {
        timeoutMs: opts.timeoutMs,
        referer: opts.referer,
        lax: opts.lax,
      })
      fetched++
      if (text) e.content = text
      const tag = opts.logPrefix ?? 'content'
      console.error(`[${tag}] ${url} -> ${text ? text.length + ' 字' : '未提取到/非正文'}`)
    } catch {
      // 单条失败:跳过该条 content,绝不让整站失败
    }
    await sleep(intervalMs)
  }
  return entries
}

// ---------- 轻量 HTML -> 纯文本(通用清洗,不依赖第三方库) ----------

const VOID_TAGS = new Set(['area','base','br','col','embed','hr','img','input','link','meta','param','source','track','wbr'])
const BLOCK_TAGS = new Set(['p','div','section','article','main','aside','header','footer','nav','h1','h2','h3','h4','h5','h6','ul','ol','li','table','tr','td','th','figure','figcaption','blockquote','pre','br','hr'])
const NOISE_TAGS = /^(script|style|noscript|iframe|form|button|select|nav|header|footer|aside)$/i

const ENT: Record<string, string> = {
  quot: '"', amp: '&', lt: '<', gt: '>', apos: "'", nbsp: ' ',
  mdash: '—', ndash: '–', hellip: '…', middot: '·', copy: '©',
  laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
}

/** 解码常见 HTML 实体 */
export function decodeEntities(s: string): string {
  return String(s)
    .replace(/&#(\d+);/g, (_, n) => {
      const cp = Number(n)
      return Number.isFinite(cp) && cp > 0 && cp < 0x110000 ? String.fromCodePoint(cp) : ' '
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => {
      const cp = parseInt(n, 16)
      return Number.isFinite(cp) && cp > 0 && cp < 0x110000 ? String.fromCodePoint(cp) : ' '
    })
    .replace(/&([a-zA-Z]+);/g, (m, name) => ENT[name] ?? m)
}

/** 去脚本/样式/噪声标签块 + 注释 */
function stripNoise(frag: string): string {
  return frag
    .replace(/<(script|style|noscript|iframe|form|button|select|nav|header|footer|aside)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
}

/** HTML -> 纯文本(块级标签转换行,压平空白,解实体) */
export function htmlToText(html: string): string {
  if (!html) return ''
  let s = stripNoise(html)
  // 块级标签前后加换行,保留段落结构
  s = s.replace(/<\/(p|div|section|article|li|tr|h[1-6]|blockquote|pre)>/gi, '\n')
  s = s.replace(/<(p|div|section|article|li|tr|h[1-6]|blockquote|pre)\b[^>]*>/gi, '\n')
  s = s.replace(/<br\s*\/?>/gi, '\n')
  // 去所有标签
  s = s.replace(/<[^>]+>/g, '')
  s = decodeEntities(s)
  // 压平:多空白合一,多换行合最多两个
  s = s.replace(/[ \t\r\f\v]+/g, ' ')
  s = s.replace(/\n{3,}/g, '\n\n')
  return s.trim()
}

/** 从 HTML 提取正文容器(常见 id/class 含 content|article|post|text|detail|entry),兜底整页 */
export function extractCandidateHtml(html: string): string {
  // 常见正文容器 id/class
  const containerRe = /<[^>]+(id|class)="[^"]*(content|article|post-body|post-content|article-body|entry-content|detail-content|text-content)[^"]*"[^>]*>/i
  const m = html.match(containerRe)
  if (m && typeof m.index === 'number') {
    // 从该开标签起截到同名闭标签(简化:截到下一个同级容器或文末,限长)
    const start = m.index
    const frag = html.slice(start, start + 60000)
    return frag
  }
  return html
}

/**
 * 主提取:HTML -> 纯文本正文(截断 6000;<200 视为失败返回空串)。
 * 这是共享提取的核心,站点 content.mjs 迁移后调它。
 */
export function extractTextFromHtml(html: string): string {
  if (!html) return ''
  try {
    const frag = extractCandidateHtml(html)
    const text = htmlToText(frag)
    if (text.replace(/\s+/g, '').length < CONTENT_MIN_LENGTH) return ''
    return text.slice(0, CONTENT_TRUNCATE_LIMIT)
  } catch {
    return ''
  }
}
