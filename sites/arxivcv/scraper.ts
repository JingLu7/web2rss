#!/usr/bin/env tsx
/**
 * web2rss scraper: arxivcv (https://arxiv.org/list/cs.CV/recent)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器):
 * - /list/cs.CV/recent 为服务端渲染的静态 HTML(bsk 渲染结果与 curl 静态抓取一致,
 *   第 1 页条目数均为 50),列表/分页不走 JSON API(bsk network 面板仅 css/js/
 *   MathJax/公告 json 等静态资源请求),分页为普通 HTML 翻页链接(51-100、...)。
 * - 列表结构:<dl> 内交替 <dt>/<dd>:<dt> 含 arXiv 编号链接 href="/abs/ID";
 *   <dd> 含 list-title(标题)、list-authors、list-comments、list-subjects
 *   (其中 <span class="primary-subject"> 为第一学科)。
 *   每个公告批次前有一个 <h3> 日期标题,如
 *   "Fri, 4 Dec 2026 (showing first 50 of 292 entries )",该日期为 arXiv 公告日,
 *   仅作时间兜底。
 * - 论文详情页 /abs/ID:版本区含精确提交时刻 "Thu, 3 Dec 2026 18:59:57 UTC",
 *   meta citation_abstract 为摘要,可作补充。
 *
 * 目标板块:cs.CV recent 列表本身即"计算机视觉(CV)最新论文"的官方栏目,
 *   条目全部与用户关注的"视觉研究与基准:CV/多模态最新论文、模型算法与基准
 *   进展"相关;arXiv 站内不存在广告软文/商城/招聘/灌水栏目,故过滤仅一条:
 *   primary subject 必须是 cs.CV(剔除第一学科为其它领域的交叉挂列条目)。
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch + 正则解析(运行期不需要浏览器)。
 *   1) fetch https://arxiv.org/list/cs.CV/recent(最新公告批次第 1 页,50 条);
 *   2) 对最新 14 条串行 fetch /abs/ID,补精确提交时刻与摘要(其 HTML 同时缓存,
 *      供无全文版本的条目做摘要兜底);
 *   3) 仅保留 primary-subject 含 (cs.CV) 的条目,按 url 去重,输出 JSON 数组;
 *   4) 全文补充(2026-12-13):对产出前 8 条 CONTENT_MAX_ITEMS 串行 fetch 原文页
 *      —— 优先列表 <dt> 中的 /html/<id>v<n> LaTeXML 全文页,由 content.mjs 的
 *      extractBody() 提取正文纯文本(<article> 容器,MathML→alttext);无全文
 *      版本的论文回退用已缓存 abs 页的 extractAbstract() 摘要。截断 6000 字符
 *      写入条目 content 字段(gen-rss.ts 输出 <content:encoded>);提取不足 200
 *      字符视为失败,该条留空 content,单条失败不影响整站。
 *
 * 时间说明:arXiv 提交时刻为 UTC;gen-rss.mjs 对 pubDate 固定追加 +0800,
 *   故本脚本把 UTC 时刻换算成 UTC+8 墙钟再按 "YYYY/M/D H:mm:ss" 输出,
 *   RSS 里 pubDate 的绝对时刻才正确。
 * 请求预算: 1(列表) + 14(abs 详情,兼作全文兜底缓存) + 8(全文页,仅前 8 条,
 *   与 abs 详情同 ID 复用缓存则不重复请求)= 最多 23 个,全部串行、普通
 *   User-Agent,间隔 250ms;全文页单条 15s 超时,总耗时目标 ≤90s。
 */

import { extractBody, extractAbstract } from './content.mjs'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const LIST_URL = 'https://arxiv.org/list/cs.CV/recent' // 最新公告批次第 1 页(50 条)
const ABS_FETCH_LIMIT = 14 // 对最新 N 条抓详情页补精确时间 + 摘要
const TIMEOUT_MS = 20_000
const DELAY_MS = 250 // 详情页之间的轻量限速
// 全文补充参数(仅对产出前 8 条;单条失败跳过,绝不让整站失败)
const CONTENT_MAX_ITEMS = 8 // 只对列表产出前 8 条抓原文,一条不多
const CONTENT_TIMEOUT_MS = 15_000 // 单条原文页 15s 超时
const CONTENT_GAP_MS = 500 // 原文页请求间隔 ≥500ms
const CONTENT_MAX_CHARS = 6000 // 每条截断 6000 字符
const CONTENT_MIN_CHARS = 200 // 过短视为提取失败,留空不报错
const MONTHS: Record<string, number> = {
  Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6,
  Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12,
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** 仅用内置 fetch 抓取页面,返回 UTF-8 文本;4xx/5xx 不重试,网络异常退避重试 1 次 */
async function fetchText(url: string): Promise<string | null> {
  for (let i = 0; i < 2; i++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'follow',
      })
      if (!res.ok) break
      return Buffer.from(await res.arrayBuffer()).toString('utf8')
    } catch {
      if (i === 0) await sleep(1000)
    }
  }
  return null
}

/** 解码常见 HTML 实体并压平空白,供标题/摘要解析 */
function decodeEntities(s: string): string {
  const named: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    hellip: '…', middot: '·', mdash: '—', ndash: '–', copy: '©',
  }
  return s
    .replace(/&#(\d+);/g, (_, d) => {
      const c = Number(d)
      return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ''
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => {
      const c = parseInt(h, 16)
      return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ''
    })
    .replace(/&([a-zA-Z]+);/g, (m, name) => named[name.toLowerCase()] ?? m)
    .replace(/<[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** UTC 毫秒 → 北京时间(UTC+8)墙钟 "YYYY/M/D H:mm:ss"(gen-rss 再追加 +0800,恰好一致) */
function toCstStr(ms: number): string {
  const d = new Date(ms + 8 * 3600_000)
  const p2 = (x: number) => String(x).padStart(2, '0')
  return `${d.getUTCFullYear()}/${d.getUTCMonth() + 1}/${d.getUTCDate()} ${d.getUTCHours()}:${p2(
    d.getUTCMinutes(),
  )}:${p2(d.getUTCSeconds())}`
}

/** arXiv 提交时刻(UTC): "Thu, 3 Dec 2026 18:59:57 UTC (8,857 KB)" / "3 Dec 2026"
 *  → UTC 毫秒;解析不出返回 null */
function parseArxivUtcMs(t: string | undefined): number | null {
  if (!t) return null
  const m = /(\d{1,2})\s+([A-Z][a-z]{2})\s+(20\d{2})(?:\s+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/.exec(t)
  if (!m) return null
  const mon = MONTHS[m[2]]
  if (!mon) return null
  return Date.UTC(+m[3], mon - 1, +m[1], +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0))
}

interface RawEntry {
  arxivId: string
  title: string
  primarySubject: string
  batchDateMs: number | null // h3 公告批次日期(兜底,UTC 零点)
  order: number
  htmlUrl?: string // 列表 <dt> 内 "View HTML" 链接(LaTeXML 全文页,可能不存在)
}

/** 解析列表页:按 <h3>/<dt>/<dd> 出现顺序配对出条目 */
function parseListPage(html: string): RawEntry[] {
  const out: RawEntry[] = []
  let batchMs: number | null = null
  let pendingId: string | undefined
  let pendingHtmlUrl: string | undefined
  const tokens = [...html.matchAll(/<h3>([\s\S]*?)<\/h3>|<dt>([\s\S]*?)<\/dt>|<dd>([\s\S]*?)<\/dd>/g)]
  for (const t of tokens) {
    if (t[1] !== undefined) {
      const m = /([A-Z][a-z]{2}),\s*(\d{1,2})\s+([A-Z][a-z]{2})\s+(20\d{2})/.exec(t[1])
      if (m && MONTHS[m[3]]) batchMs = Date.UTC(+m[4], MONTHS[m[3]] - 1, +m[2])
    } else if (t[2] !== undefined) {
      // arXiv 编号形如 YYMM.NNNNN(如 2612.06322)
      const im = /href\s*=\s*["']\/abs\/(\d{4}\.\d{4,5})/.exec(t[2])
      pendingId = im ? im[1] : undefined
      // LaTeXML 全文页链接(如 https://arxiv.org/html/2612.17347v1);无则 undefined
      const hm = /href\s*=\s*["'](https:\/\/arxiv\.org\/html\/\d{4}\.\d{4,5}(?:v\d+)?)["']/.exec(t[2])
      pendingHtmlUrl = hm ? hm[1] : undefined
    } else if (t[3] !== undefined && pendingId) {
      const id = pendingId
      pendingId = undefined
      const tm = /class=['"]list-title[^'"]*['"][\s\S]*?<\/span>([\s\S]*?)<\/div>/.exec(t[3])
      const sm = /class="primary-subject">([^<]+)</.exec(t[3])
      const title = tm ? decodeEntities(tm[1]) : ''
      if (!title) continue
      out.push({
        arxivId: id,
        title,
        primarySubject: sm ? decodeEntities(sm[1]) : '',
        batchDateMs: batchMs,
        order: out.length,
        htmlUrl: pendingHtmlUrl,
      })
    }
  }
  return out
}

/** 解析 /abs/ID 详情页:精确提交时刻(UTC 毫秒)+ 摘要(citation_abstract) */
function parseAbsPage(html: string): { utcMs: number | null; summary: string } {
  let utcMs: number | null = null
  // 版本列表(ol arxiv-version)里最后一条 <br/> 前文本即最新版提交时刻 "... UTC"
  const verBlock = /<ol class="arxiv-version">([\s\S]*?)<\/ol>/.exec(html)?.[1] ?? html
  for (const m of verBlock.matchAll(/([A-Z][a-z]{2},\s*\d{1,2}\s+[A-Z][a-z]{2}\s+20\d{2}\s+\d{1,2}:\d{2}(?::\d{2})?\s+UTC)/g)) {
    const ms = parseArxivUtcMs(m[1])
    if (ms != null && (utcMs == null || ms > utcMs)) utcMs = ms
  }
  if (utcMs == null) {
    const submitted = /\[Submitted on ([^\]]+)\]/.exec(html)?.[1]
    utcMs = parseArxivUtcMs(submitted)
  }
  let summary = ''
  const am = /<meta\s+name="citation_abstract"\s+content="([\s\S]*?)"\s*\/?>/.exec(html)
  if (am) summary = decodeEntities(am[1])
  return { utcMs, summary }
}

interface OutEntry {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
  content?: string // 原文全文(纯文本,≤6000 字符;提取失败则缺省)
}

/** 带超时的 fetch:仅用于全文页,单条 15s;非 2xx 或异常返回 null(不重试,克制请求) */
async function fetchTextFast(url: string, timeoutMs: number): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'follow',
    })
    if (!res.ok) return null
    return Buffer.from(await res.arrayBuffer()).toString('utf8')
  } catch {
    return null
  }
}

async function main(): Promise<void> {
  const listHtml = await fetchText(LIST_URL)
  if (!listHtml) {
    console.error('[arxivcv] 列表页抓取失败: ' + LIST_URL)
    process.exit(1)
  }
  const parsed = parseListPage(listHtml)
  const entries = parsed.filter((e) => e.primarySubject.includes('(cs.CV)'))
  if (entries.length === 0) {
    console.error('[arxivcv] 列表页无 cs.CV 条目(解析出 ' + parsed.length + ' 条),页面结构可能已变化')
    process.exit(1)
  }

  // 对最新 N 条补精确提交时刻 + 摘要(串行,克制请求);HTML 一并缓存,
  // 供无全文版本的条目做摘要兜底,避免重复请求 abs 页。
  const head = entries.slice(0, ABS_FETCH_LIMIT)
  const detail = new Map<string, { utcMs: number | null; summary: string }>()
  const absHtmlCache = new Map<string, string>()
  for (const e of head) {
    const absHtml = await fetchText(`https://arxiv.org/abs/${e.arxivId}`)
    if (absHtml) absHtmlCache.set(e.arxivId, absHtml)
    detail.set(e.arxivId, absHtml ? parseAbsPage(absHtml) : { utcMs: null, summary: '' })
    await sleep(DELAY_MS)
  }

  const seen = new Set<string>()
  const result: OutEntry[] = []
  for (const e of entries) {
    const url = `https://arxiv.org/abs/${e.arxivId}`
    if (seen.has(url)) continue
    seen.add(url)
    const d = detail.get(e.arxivId)
    const utcMs = d?.utcMs ?? e.batchDateMs
    const item: OutEntry = {
      title: e.title,
      url,
      source: 'arXiv',
    }
    if (utcMs != null && Number.isFinite(utcMs)) item.pubDate = toCstStr(utcMs)
    if (d?.summary) item.summary = d.summary
    result.push(item)
  }

  if (result.length < 5) {
    console.error(`[arxivcv] 有效条目不足 (${result.length} < 5),拒绝产出`)
    process.exit(1)
  }

  // 全文补充:仅对产出前 8 条(CONTENT_MAX_ITEMS),串行、单条 15s 超时、
  // 间隔 ≥500ms。优先列表给出的 /html/<id>v<n> LaTeXML 全文页;无全文版本
  // 的论文回退用已缓存 abs 页的摘要。单条失败/提取过短只跳过该条 content。
  const rawById = new Map(entries.map((e) => [e.arxivId, e]))
  let contentFetched = 0
  for (const item of result.slice(0, CONTENT_MAX_ITEMS)) {
    const id = item.url.replace('https://arxiv.org/abs/', '')
    try {
      let text: string | null = null
      const htmlUrl = rawById.get(id)?.htmlUrl
      if (htmlUrl) {
        contentFetched++
        const html = await fetchTextFast(htmlUrl, CONTENT_TIMEOUT_MS)
        text = html ? extractBody(html) : null
      }
      if (!text) {
        // 回退:abs 页摘要(仅当前 8 条已缓存的 abs HTML,不新增请求)
        const absHtml = absHtmlCache.get(id)
        if (absHtml) text = extractAbstract(absHtml)
      }
      if (text && text.length >= CONTENT_MIN_CHARS) {
        let c = text.slice(0, CONTENT_MAX_CHARS)
        // 截断可能恰好劈开代理对(emoji 等),剔除尾部孤立高代理,保证 JSON/XML 合法
        if (/[\uD800-\uDBFF]$/.test(c)) c = c.slice(0, -1)
        item.content = c
        console.error(`[arxivcv] content OK ${item.url} ${item.content.length} 字符`)
      } else {
        console.error(`[arxivcv] content 跳过 ${item.url}(提取 ${text ? text.length : 0} 字符)`)
      }
    } catch (err) {
      console.error(
        `[arxivcv] content 失败 ${item.url}: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    await sleep(CONTENT_GAP_MS)
  }
  console.error(`[arxivcv] 全文请求 ${contentFetched} 个,前 ${Math.min(result.length, CONTENT_MAX_ITEMS)} 条处理完毕`)

  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
}

// 仅使用 Node 内置模块(fetch/Buffer),无第三方依赖
main().catch((e: unknown) => {
  console.error('[arxivcv] 抓取异常:', e instanceof Error ? e.message : String(e))
  process.exit(1)
})
