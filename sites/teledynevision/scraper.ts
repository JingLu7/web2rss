#!/usr/bin/env tsx
/**
 * teledynevision — Teledyne Vision Solutions 新闻抓取
 *
 * 抓取分支: B (静态 HTML 解析)
 *   - 关注栏目: COMPANY → News 列表页 https://www.teledynevisionsolutions.com/company/news/
 *     Sitecore 站点,列表为服务端渲染,每页 9 条 <div class="Grid-cell ... ArticleSectionBlock-item"> 卡片。
 *     分页走 /api/ArticleListingPage/GetFilteredArticles?currentPageId=502013&page=N,
 *     但返回的并非 JSON 而是同结构的 HTML 片段 —— 统一按分支 B 的 HTML 解析处理(运行期不需要浏览器)。
 *   - 排除栏目: Careers(招聘)/cart(商城)等未抓取;News 栏目内按标题关键词过滤,只保留
 *     与「工业相机与成像:机器视觉相机/成像产品发布、行业动态」相关的条目。
 *   - pubDate: 列表页无日期,逐条访问文章页从 JSON-LD NewsArticle.datePublished 获取(尽力而为,失败可缺省)。
 *   - summary: 文章正文首段(去 HTML)。
 *
 * 入口: main() → stdout 输出 JSON 数组 [{title, url, pubDate?, summary?, content?, source?}]
 * 仅使用 Node 内置模块 (fetch)。总请求数: 列表 3 页 + 文章 ≤12 ≈ 15 以内,串行、带常规 UA。
 *
 * 全文(content): 对列表前 8 条(经相关性过滤后的输出集合前 8 条)复用同一批文章页
 * 请求,用 ./content.mjs 的 safeFullText 提取正文纯文本(截断 6000 字符);
 * 过短(<200)/失败 → 该条留空 content,不影响其它字段。
 */

import { safeFullText } from './content.mjs'

const BASE = 'https://www.teledynevisionsolutions.com'
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const LIST_PAGES = 3 // 列表前 3 页 × 9 条 = 27 条候选

const http = {
  async get(url: string): Promise<string> {
    const res = await fetch(url, {
      headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8' },
      redirect: 'follow',
      signal: AbortSignal.timeout(15_000), // 单请求 15s 超时
    })
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`)
    return res.text()
  },
  async tryGet(url: string): Promise<string | null> {
    try {
      return await this.get(url)
    } catch {
      return null
    }
  },
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function absolutize(href: string): string {
  if (!href) return ''
  if (/^https?:/i.test(href)) return href
  if (href.startsWith('/')) return BASE + href
  try {
    return new URL(href, BASE).href
  } catch {
    return ''
  }
}

/** 解析列表页(或其分页片段)中的新闻卡片 */
function parseListing(html: string): { title: string; url: string }[] {
  const items: { title: string; url: string }[] = []
  // 注意:只解析 <body> 之后的内容(避免 CSS 里同名的类名干扰)
  const body = html.includes('<body') ? html.split('<body').pop() : html
  const cardRe =
    /<div class="Grid-cell[^"]*ArticleSectionBlock-item[^"]*">[\s\S]*?<a[^>]*class="Article-img"[^>]*href="([^"]+)"[\s\S]*?<h4 class="Article-title">(?:<[^>]+>)*([^<]+?)<\/h4>/g
  let m: RegExpExecArray | null
  while ((m = cardRe.exec(body)) !== null) {
    const url = absolutize(m[1].trim())
    const title = decodeEntities(m[2].trim())
    if (url && title) items.push({ title, url })
  }
  return items
}

/** 从文章页 JSON-LD 解析 datePublished (YYYY-MM-DD) → "YYYY/M/D H:mm:ss" */
function parsePubDate(articleHtml: string): string | undefined {
  const m = articleHtml.match(/"datePublished"\s*:\s*"(\d{4})-(\d{2})-(\d{2})"/)
  if (!m) return undefined
  const y = +m[1]
  const mo = +m[2]
  const d = +m[3]
  if (!m[2] || !m[3] || mo < 1 || mo > 12 || d < 1 || d > 31) return undefined
  return `${y}/${mo}/${d} 00:00:00`
}

const decodeMap: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&ndash;': '–',
  '&mdash;': '—',
  '&hellip;': '…',
  '&trade;': '™',
  '&reg;': '®',
  '&micro;': 'µ',
  '&nbsp;': ' ',
}
function decodeEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&[a-z]+;/gi, (e) => decodeMap[e] ?? e)
    .replace(/\s+/g, ' ')
    .trim()
}

function stripTags(html: string): string {
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  )
}

/** 取文章正文首段作为 summary */
function parseLead(articleHtml: string): string | undefined {
  const i = articleHtml.indexOf('<article')
  const seg = articleHtml.slice(i >= 0 ? i : 0, (i >= 0 ? i : 0) + 6000)
  // 取第一个有实质内容的 <p>(有些文章首个段落为空)
  for (const pm of seg.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)) {
    const lead = stripTags(pm[1])
    if (lead.length > 40) return lead.slice(0, 400)
  }
  return undefined
}

// —— 相关性过滤:必须命中「相机/成像/机器视觉」主题词 ——
const RELEVANT =
  /camera|imaging|image|machine vision|machine-vision|lens|sensor|line scan|hyperspectral|infrared|thermal|optics|inspection|semiconductor|dalsa|e2v|lumenera|flir|princeton instruments|acton|judson|x-ray|3d vision/i
// 明确不相关(招聘/商城/纯人事)→ 丢弃
const IRRELEVANT = /\b(careers?|job|hiring|recruit|vacancy)\b/i

function isRelevant(title: string): boolean {
  if (IRRELEVANT.test(title)) return false
  return RELEVANT.test(title)
}

async function main(): Promise<void> {
  // 1) 抓取列表前 3 页(页 1 走 HTML 页面,页 2+ 走分页接口——返回同为 HTML 片段)
  const candidates: { title: string; url: string }[] = []
  const seen = new Set<string>()
  const listUrls = [
    `${BASE}/company/news/`,
    `${BASE}/api/ArticleListingPage/GetFilteredArticles?currentPageId=502013&page=2`,
    `${BASE}/api/ArticleListingPage/GetFilteredArticles?currentPageId=502013&page=3`,
  ]
  for (let i = 0; i < listUrls.length; i++) {
    const html = await http.tryGet(listUrls[i])
    if (!html) continue
    for (const c of parseListing(html)) {
      if (seen.has(c.url)) continue
      seen.add(c.url)
      candidates.push(c)
    }
    if (i < listUrls.length - 1) await sleep(500)
  }

  if (candidates.length === 0) {
    console.error('teledynevision: 列表页解析不到任何条目')
    process.exit(1)
  }

  // 2) 过滤相关性。条目集合保持不变(与改造前一致:详情页请求上限 12,供 pubDate/summary);
  //    原文全文只对输出前 8 条补充(硬约束:绝不抓第 9 条及以后),复用同一批文章页请求,零额外请求。
  const relevant = candidates.filter((c) => isRelevant(c.title))
  const detailCap = 12
  const picked = relevant.slice(0, detailCap)
  const contentCap = 8 // 输出条目前 8 条补全文(一条不多)

  const out: { title: string; url: string; pubDate?: string; summary?: string; content?: string; source: string }[] = []
  for (let i = 0; i < picked.length; i++) {
    const c = picked[i]
    const art = await http.tryGet(c.url)
    const pubDate = art ? parsePubDate(art) : undefined
    const summary = art ? parseLead(art) : undefined
    // 输出前 8 条提取正文纯文本(其余条目留空);失败/过短 → 留空 content,不报错
    const content = art && i < contentCap ? safeFullText(art) : undefined
    out.push({
      title: c.title,
      url: c.url,
      ...(pubDate ? { pubDate } : {}),
      ...(summary ? { summary } : {}),
      ...(content ? { content } : {}),
      source: 'Teledyne Vision Solutions',
    })
    await sleep(500)
  }

  if (out.length < 5) {
    console.error(`teledynevision: 相关条目不足 5 条 (candidates=${candidates.length}, relevant=${relevant.length}, out=${out.length})`)
    process.exit(1)
  }

  process.stdout.write(JSON.stringify(out, null, 2) + '\n')
}

main().catch((e) => {
  console.error('teledynevision: 抓取失败', e)
  process.exit(1)
})
