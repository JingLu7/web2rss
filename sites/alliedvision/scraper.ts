#!/usr/bin/env tsx
/**
 * alliedvision — Allied Vision 新闻抓取
 *
 * 抓取分支: B (静态 HTML 解析)
 *   - 关注栏目: News 新闻列表页 https://www.alliedvision.com/en/company/news
 *     (由 https://www.alliedvision.com/news/ 重定向而来)。
 *     观察结果: 列表完整内嵌在服务端渲染的静态 HTML 中
 *     (<ul class="news-list"> → <li class="news_item_wrap">),无分页/加载更多,
 *     单页即含全部 24 条(2024-08 至今),列表页无任何 XHR/JSON API
 *     (bsk network 观察到的仅 GA/HubSpot/CMP 等第三方噪声请求)。
 *     运行期不需要浏览器,直接 fetch + 正则解析即可。
 *   - 排除栏目: 商城(Cart/bookmarks)、招聘、广告软文等未抓取;
 *     列表本身是官方 Newsroom(Product News / Corporate News 两类),
 *     再按「相机与成像:工业相机与成像传感器产品、视觉行业技术动态」关键词过滤,
 *     明显不相关的条目丢弃。
 *   - pubDate: 列表日期为 MM/DD/YYYY (site 本地时间),取当日 00:00:00。
 *   - summary: 直接取列表页 news_item_summary,不再逐条请求详情页(控制请求数)。
 *
 * 入口: main() → stdout 输出 JSON 数组 [{title, url, pubDate?, summary?, source?, content?}]
 * content: 前 8 条抓取的原文正文(纯文本,≤6000 字符),见 ./content.mjs。
 * 仅使用 Node 内置模块 (fetch)。总请求数: 1(列表页)+ ≤8(正文页),带常规 UA,无并发。
 */

import { fetchContents } from './content.mjs'

const BASE = 'https://www.alliedvision.com'
const LIST_URL = `${BASE}/en/company/news`
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

const decodeMap: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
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

interface Candidate {
  title: string
  url: string
  pubDate: string | undefined
  summary: string | undefined
}

/** 解析 news 列表页的 <li class="news_item_wrap"> 卡片 */
function parseListing(html: string): Candidate[] {
  const items: Candidate[] = []
  const liRe = /<li class="news_item_wrap">([\s\S]*?)<\/li>/g
  let m: RegExpExecArray | null
  while ((m = liRe.exec(html)) !== null) {
    const block = m[1]
    const a = block.match(/<a[^>]*href="([^"]+)"[^>]*class="news_item/)
    if (!a) continue
    const url = absolutize(a[1])
    // 日期形如 "11/18/2026 | Product News" 或 "07/06/2026 "(无类别)
    const d = block.match(/news_item_date">(\d{2})\/(\d{2})\/(\d{4})/)
    let pubDate: string | undefined
    if (d) {
      const mo = +d[1].replace(/^0/, '')
      const day = +d[2].replace(/^0/, '')
      const y = +d[3]
      if (mo >= 1 && mo <= 12 && day >= 1 && day <= 31) {
        pubDate = `${y}/${mo}/${day} 00:00:00`
      }
    }
    const t = block.match(/news_item_title[^>]*>([\s\S]*?)<\/h3>/)
    const title = t ? stripTags(t[1]) : ''
    const s = block.match(/news_item_summary[^>]*>([\s\S]*?)<\/p>/)
    const summary = s ? stripTags(s[1]) : undefined
    if (url && title) items.push({ title, url, pubDate, summary: summary || undefined })
  }
  return items
}

// —— 相关性过滤:必须命中「相机/成像/机器视觉」主题词 ——
const RELEVANT =
  /camera|imaging|image|machine vision|vision|sensor|lens|gig[e]?|100gige|10gige|coaxpress|swir|infrared|smart camera|frame grabber|fpga|sdk|software|ecosystem|inspect|automation/i
// 明确不相关(招聘/商城/纯软文)→ 丢弃
const IRRELEVANT = /\b(careers?|job|hiring|recruit|vacancy|sale|discount|coupon)\b/i

function isRelevant(it: Candidate): boolean {
  const text = `${it.title} ${it.summary ?? ''}`
  if (IRRELEVANT.test(text)) return false
  return RELEVANT.test(text)
}

async function main(): Promise<void> {
  const res = await fetch(LIST_URL, {
    signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
    headers: {
      'user-agent': UA,
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'accept-language': 'en-US,en;q=0.9',
    },
    redirect: 'follow',
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${LIST_URL}`)
  const html = await res.text()

  const candidates = parseListing(html)
  if (candidates.length === 0) {
    console.error('alliedvision: 列表页解析不到任何条目')
    process.exit(1)
  }

  const seen = new Set<string>()
  const out: Candidate[] = []
  for (const c of candidates) {
    if (seen.has(c.url)) continue
    seen.add(c.url)
    if (!isRelevant(c)) continue
    out.push(c)
  }

  if (out.length < 5) {
    console.error(`alliedvision: 相关条目不足 5 条 (candidates=${candidates.length}, out=${out.length})`)
    process.exit(1)
  }

  // 只抓前 8 条原文正文(串行、限流、单条失败不影响整体)
  const contents = await fetchContents(out.slice(0, 8))

  const final = out.map((c) => ({
    title: c.title,
    url: c.url,
    ...(c.pubDate ? { pubDate: c.pubDate } : {}),
    ...(c.summary ? { summary: c.summary.slice(0, 400) } : {}),
    source: 'Allied Vision',
    ...(contents.get(c.url) ? { content: contents.get(c.url)! } : {}),
  }))

  process.stdout.write(JSON.stringify(final, null, 2) + '\n')
}

main().catch((e) => {
  console.error('alliedvision: 抓取失败', e)
  process.exit(1)
})
