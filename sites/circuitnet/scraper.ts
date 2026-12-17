#!/usr/bin/env tsx
/**
 * web2rss scraper: circuitnet (Circuitnet - Electronics Manufacturing & Assembly News,
 * https://www.circuitnet.com/)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - 站点为传统静态 HTML CMS,无 JSON API、无 XHR 列表(bsk network 只见图片/统计脚本,
 *   全部内容服务端渲染;curl 直接 200,静态 HTML 完整)。
 * - 与用户关注「电子制造与组装行业:AOI与SMT、光学检测、缺陷检测的产品发布、
 *   行业动态与教程」最匹配的栏目为站内三个索引页(整页列表,均无分页):
 *     1. https://www.circuitnet.com/web/press.html  — "Press Release Index":
 *        厂商产品发布/行业动态新闻稿,约 100 条,条目结构:
 *        <div style="...border-bottom:1px dashed #C0C0C0;...">
 *          <月 日, 年><br><a href="..."><strong>标题</strong></a><br><strong>厂商</strong>
 *        部分条目链接指向厂商官网,部分指向站内 /press-files/*.pdf。
 *     2. https://www.circuitnet.com/web/news.html (302 → /news/) — "News":
 *        行业动态(EE Times/CNBC/Taipei Times 等外源链接),约 50 条,带日期与来源名。
 *     3. https://www.circuitnet.com/papers/papers.html — "Industry Paper Index":
 *        技术论文/教程(约 50 条),条目含日期、标题、1-2 句摘要与作者公司,
 *        条目以 <div style="padding-bottom:20px; border-bottom:1px dashed">#C0C0C0;</div>
 *        分隔,url 形如 /papers/<id>.html。
 * - 未使用「企业招聘、广告软文(首页/页边栏 Sponsor 广告位)、产品商城、论坛灌水」
 *   对应板块;本站在赞助广告以外无招聘/商城/论坛栏目。列表中的 sponsor 块
 *   (class 外的 "Sponsor" 行)不会命中索引 div 结构,天然被忽略;另加标题负则
 *   过滤招聘/周年/人事类 PR。
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch + 正则/DOM 解析(运行期无需浏览器)。
 *   共 3 个列表页请求(顺序执行、正常 User-Agent、单条失败重试 1 次,≤15 预算);
 *   任一栏目彻底失败则跳过并继续,至少需凑出 5 条,否则 exit(1)。
 *
 * 全文(content:encoded, 2026-12-14): 列表产出后,对**前 8 条**(一条不多,
 *   绝不碰第 9 条及以后)逐条抓原文,提取纯文本写入条目 `content` 字段:
 *   - /press-files/*.pdf 新闻稿 → 纯 JS PDF 解析(zlib 解压 + ToUnicode CMap,
 *     见 content.mjs;运行期禁子进程,不能调 pdftotext);
 *   - 厂商官网 HTML(如 xjtag.com)→ 正文容器提取;
 *   - 站内 /papers/*.html 落地页 → 正文即摘要(cms-content 容器);
 *   - 403/406/520/超时/空/过短(<200 字符)→ 该条 content 留空,不报错。
 *   串行、单条 15s 超时、请求间隔 ≥500ms、全文请求 ≤10 个、总耗时目标 ≤90s。
 *
 * 过滤: 标题(+摘要/来源)命中电子制造关键词(AOI/SPI/SMT/solder/inspection/x-ray/
 *   defect/flux/PCB/reflow/assembly/paste/BGA…)才保留;明显无关(通用 IT/AI、
 *   纯人事/周年 PR)丢弃;宁缺毋滥。
 * 只使用 node 内置模块(fetch 为 Node>=18 全局),无 npm 依赖。
 * 全文提取逻辑在 ./content.mjs(同样只用内置模块)。
 */

import { fetchEntryContent } from './content.mjs'

const BASE = 'https://www.circuitnet.com'
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

const LIST_PAGES = [
  { url: `${BASE}/web/press.html`, kind: 'press' as const, source: 'Circuitnet Press Releases' },
  { url: `${BASE}/web/news.html`, kind: 'news' as const, source: 'Circuitnet News' },
  { url: `${BASE}/papers/papers.html`, kind: 'papers' as const, source: 'Circuitnet Technical Papers' },
]

/** 电子制造/组装核心关键词(标题+摘要命中任一即保留) */
const KW_RE = /\b(aoi|spi|smt|x-?ray|xtreme|inspection|inspect|inspecting|inspected|defect|defects|solder|soldering|desolder|solderless|flux|reflow|wave|pwb|pcb|pcba|assembly|assembled|paste|paste|squeegee|bga|cga|qfn|dross|dewetting|wetting|underfill|depanel|depanelling|screen[- ]?print|jet[- ]?able|cleaning|cleanness|cleanliness|etch|coating|conformal|optical|imaging|laser|aoi|through-?hole|t-h|component|components|subassembly|substrate|substrates|electronic|electrolyte|plasma|aoi|thermal|thermal|wave|stencil|fiducial|rework|reballing|pick-?&?-place|pick[- ]?place|dispens|dispensing)\b/i

/** 显式排除:招聘/人事/周年庆典类 PR(用户不关注) */
/** 显式排除:招聘/人事/周年庆典/品牌公关类 PR(用户不关注) */
const DROP_RE = /\b(careers?|recruit|vacanc|job|jobs|hiring|resume|appoint(?:ment)?s?|anniversary|welcomes?)\b|\bdirector of\b|\bchief executive\b|debuts new brand|brand identity|portfolio/i

type Entry = { title: string; url: string; pubDate?: string; summary?: string; source?: string; content?: string }

let requests = 0

async function fetchHtml(url: string, retries = 1): Promise<string> {
  for (let i = 0; i <= retries; i++) {
    try {
      requests++
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' },
        redirect: 'follow',
        signal: AbortSignal.timeout(30000),
      })
      if (res.ok) return await res.text()
    } catch { /* retry */ }
    if (i < retries) await new Promise((r) => setTimeout(r, 1500))
  }
  throw new Error(`fetch failed: ${url}`)
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#8217;/g, "'")
    .replace(/&#8211;/g, ' -')
    .replace(/&#8212;/g, ' —')
}

function cleanText(s: string): string {
  return decodeEntities(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
}

const MONTHS: Record<string, number> = {
  Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6,
  Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12,
}
/** "Dec 4, 2026" → "2026/12/4 00:00:00" */
function parseDate(s: string): string | undefined {
  const m = s.match(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{1,2})[ ]*,[ ]*(\d{4})\b/)
  if (!m) return undefined
  const mo = MONTHS[m[1]]
  return `${+m[3]}/${mo}/${+m[2]} 00:00:00`
}

function absUrl(href: string): string {
  try { return new URL(href, BASE).toString() } catch { return href }
}

const DATE_RE = /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2}, \d{4}/
const LINK_RE = /<a href="([^"]+)"[^>]*>\s*<(?:strong|b)>([^<]+?)<\/(?:strong|b)>\s*<\/a>/

/** press/news: 每条以 <div style="...border-bottom:1px dashed..."> 开头 */
function parseDashedList(html: string, kind: 'press' | 'news'): Entry[] {
  const out: Entry[] = []
  const segs = html.split(/<div style="[^"]*border-bottom:1px dashed[^"]*">/)
  for (const seg of segs.slice(1)) {
    const body = seg.slice(0, seg.indexOf('</div>'))
    const dateM = body.match(DATE_RE)
    const linkM = body.match(LINK_RE)
    if (!dateM || !linkM) continue
    const after = body.slice(linkM.index + linkM[0].length)
    let source = ''
    let publisher = ''
    if (kind === 'press') {
      const bolds = [...after.matchAll(/<(?:strong|b)>([^<]+)<\/(?:strong|b)>/g)].map((m) => m[1].trim())
      publisher = bolds.length ? decodeEntities(bolds[bolds.length - 1]) : ''
    } else {
      source = cleanText(after.replace(/^\s*<br>|<\/?(?:br|b|strong)>/gi, ' ')).slice(-60)
    }
    out.push({
      title: cleanText(linkM[2]),
      url: absUrl(decodeEntities(linkM[1])),
      pubDate: parseDate(dateM[0]),
      source: publisher || source || undefined,
    })
  }
  return out
}

/** papers: 每条以 <div style="padding-bottom:20px; border-bottom:1px dashed #C0C0C0;"></div> 收尾(分隔在条目之后) */
function parsePapers(html: string): Entry[] {
  const out: Entry[] = []
  // 从 "Industry Paper Index" 标题起解析, 避免页眉/左侧广告区的首个虚线分隔块
  const anchor = html.indexOf('Industry Paper Index')
  const body = anchor >= 0 ? html.slice(anchor) : html
  // 注意: 分隔 div 在条目之后, segs[0] 即第一条, 故从 0 开始遍历
  const segs = body.split(/<div style="[^"]*padding-bottom:20px; border-bottom:1px dashed[^"]*"\s*>\s*<\/div>/)
  for (const seg of segs) {
    const dateM = seg.match(DATE_RE)
    const linkM = seg.match(LINK_RE)
    if (!dateM || !linkM) continue
    const after = seg.slice(linkM.index + linkM[0].length, seg.indexOf('</div>') > -1 ? seg.indexOf('</div>') : undefined)
    const bolds = [...seg.matchAll(/<b>([^<]+)<\/b>/g)].map((m) => cleanText(m[1]))
    const publisher = bolds.length > 1 ? bolds[bolds.length - 1] : ''
    let summary = cleanText(after)
    if (publisher && summary.endsWith(publisher)) summary = summary.slice(0, -publisher.length)
    summary = summary.trim()
    out.push({
      title: cleanText(linkM[2]),
      url: absUrl(decodeEntities(linkM[1])),
      pubDate: parseDate(dateM[0]),
      summary: publisher ? `${summary} (by ${publisher})` : summary || undefined,
    })
  }
  return out
}

/** 相关性 + 排除过滤 */
function keep(e: Entry): boolean {
  const text = `${e.title} ${e.summary ?? ''} ${e.source ?? ''}`
  if (DROP_RE.test(text)) return false
  return KW_RE.test(text)
}

/** 每来源条数上限(控制 feed 体量,宁缺毋滥) */
const LIMITS: Record<string, number> = { press: 8, news: 5, papers: 15 }

async function main(): Promise<void> {
  const byKind: Record<string, Entry[]> = { press: [], news: [], papers: [] }
  const sources: Record<string, string> = {}
  for (const page of LIST_PAGES) {
    sources[page.kind] = page.source
    let html: string
    try {
      html = await fetchHtml(page.url)
    } catch (e) {
      console.error(`[circuitnet] 跳过 ${page.url}: ${(e as Error).message}`)
      continue
    }
    const items =
      page.kind === 'papers'
        ? parsePapers(html)
        : parseDashedList(html, page.kind as 'press' | 'news')
    const filtered = items.filter((e) => keep(e)).slice(0, LIMITS[page.kind])
    for (const e of filtered) e.source = page.source
    byKind[page.kind].push(...filtered)
    console.error(`[circuitnet] ${page.kind}: ${items.length} parsed, ${filtered.length} kept`)
  }
  if (requests > 15) console.error(`[circuitnet] request budget exceeded: ${requests}`)

  const seen = new Set<string>()
  const out: Entry[] = []
  for (const kind of ['papers', 'press', 'news']) {
    for (const e of byKind[kind]) {
      if (seen.has(e.url)) continue
      seen.add(e.url)
      out.push(e)
    }
  }
  const ts = (e: Entry) => {
    const m = (e.pubDate ?? '').match(/^(\d{4})\/(\d{1,2})\/(\d{1,2}) (\d{1,2}):(\d{2})/)
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : 0
  }
  out.sort((a, b) => ts(b) - ts(a))

  if (out.length < 5) {
    console.error(`[circuitnet] 过滤后条目不足 5(=${out.length}),拒绝输出`)
    process.exit(1)
  }

  // ---- 全文(content:encoded):只对前 8 条抓原文,一条不多 ----
  const FULLTEXT_LIMIT = 8
  const FULLTEXT_MAX_REQ = 10
  const FULLTEXT_TOTAL_BUDGET_MS = 120_000
  const t0 = Date.now()
  let contentReq = 0
  let withContent = 0
  const top = Math.min(FULLTEXT_LIMIT, out.length)
  const tryOne = async (e: Entry, tag: string): Promise<boolean> => {
    contentReq++
    const text = await fetchEntryContent(e.url, { ua: UA, timeoutMs: 25_000, maxChars: 6000, minChars: 200 })
    if (text) {
      e.content = text
      withContent++
      console.error(`[circuitnet] content ${tag} ok ${text.length} chars: ${e.url}`)
      return true
    }
    console.error(`[circuitnet] content ${tag} 跳过(提取失败/过短/不可达): ${e.url}`)
    return false
  }
  for (let i = 0; i < top; i++) {
    if (contentReq >= FULLTEXT_MAX_REQ) break
    if (Date.now() - t0 > FULLTEXT_TOTAL_BUDGET_MS) {
      console.error(`[circuitnet] 全文抓取超时预算(${FULLTEXT_TOTAL_BUDGET_MS}ms),已抓 ${withContent} 条,收尾`)
      break
    }
    if (i > 0) await new Promise((r) => setTimeout(r, 500)) // 请求间隔 ≥500ms
    await tryOne(out[i], `[${i}]`)
  }
  // 补抓一轮:仅对提取失败的条目(预算/前 8 条范围内,总请求 ≤10),大 PDF 网络抖动时有效
  // (content.mjs 内已对 PDF 做 Range 分片补全,单条超时 25s,总预算 120s 仍远低于 30min 硬限)
  const failed = out.slice(0, top).filter((e) => !e.content)
  if (failed.length && contentReq < FULLTEXT_MAX_REQ && Date.now() - t0 < FULLTEXT_TOTAL_BUDGET_MS) {
    console.error(`[circuitnet] 补抓失败条目 ${failed.length} 个`)
    for (const e of failed) {
      if (contentReq >= FULLTEXT_MAX_REQ) break
      if (Date.now() - t0 > FULLTEXT_TOTAL_BUDGET_MS) {
        console.error(`[circuitnet] 全文抓取超时预算(${FULLTEXT_TOTAL_BUDGET_MS}ms),收尾`)
        break
      }
      await new Promise((r) => setTimeout(r, 500))
      await tryOne(e, '[retry]')
    }
  }
  console.error(`[circuitnet] 全文: 请求 ${contentReq} 个, 成功 ${withContent}/${Math.min(FULLTEXT_LIMIT, out.length)} 条, 耗时 ${Date.now() - t0}ms`)

  process.stdout.write(JSON.stringify(out, null, 2) + '\n')
}

main().catch((e) => {
  console.error(`[circuitnet] fatal: ${(e as Error).message}`)
  process.exit(1)
})
