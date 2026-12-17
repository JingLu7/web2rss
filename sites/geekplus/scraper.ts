#!/usr/bin/env tsx
/**
 * web2rss scraper: geekplus (https://www.geekplus.com/)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - www.geekplus.com 是 HubSpot CMS 站点,列表为服务端渲染(静态 HTML 即含完整
 *   新闻卡片,bsk get-html 与 curl 抓取一致,无需 JS 渲染)。
 * - bsk network 未见列表/分页 XHR JSON API(仅 GA/HubSpot 统计与表单类异步
 *   请求),列表页为普通 HTML 翻页: https://www.geekplus.com/resources/news/page/N
 * - 用户关注「物流仓储自动化:极智嘉仓储机器人视觉、物流AMR/视觉导航产品发布
 *   与落地案例」。最匹配入口是官网 News & Updates 栏目
 *   https://www.geekplus.com/resources/news(新闻中心,含公司新闻/产品发布/
 *   客户落地案例,可按行业/地区/年份筛选)。
 * - 关键发现:该栏目自带官方 RSS 源(页面页脚/相关区提供链接):
 *     https://www.geekplus.com/resources/news/rss.xml
 *   含最新 10 条新闻,带 RFC822 pubDate、绝对链接、分类、HTML 摘要 —— 结构化
 *   第一方数据,直接 fetch 即得。
 * - 列表卡片结构(备查/降级用,每块 <div class="mix blog-item ...">):
 *     imagediv > a[href=".../resources/news/<slug>"] + img alt=标题
 *     contentdiv > h3 > a 标题; p.blog-date "6 November, 2026"(日期无时刻)
 *   文章详情页 URL 形如 /resources/news/<slug>。
 * - 明确不用:Partner Portal、Get in Touch 表单、Investors(ir.geekplus.com)、
 *   Virtual Warehouse Tour、Downloads 资料包(含表单)—— 与关注点无关且偏
 *   营销/商务。新闻中的人员任命/招聘、财报类条目在过滤层丢弃。
 *
 * 抓取分支: A. 直接 fetch 官方 RSS(结构化 feed,运行期不需要浏览器)。
 *   1) fetch rss.xml → 解析 <item>(title/link/pubDate/description/category);
 *   2) pubDate 由 RFC822(GMT)换算为北京时间 "YYYY/M/D H:mm:ss"
 *      (gen-rss.mjs 按 +0800 解释该串,故此处已加 8h);
 *   3) 摘要取 <description>:去 HTML 标签、反转义实体、压空白、截断;
 *   4) 若 feed 请求失败或解析后 <5 条 → 降级分支 B:抓取静态列表第 1~2 页
 *      正则解析卡片(日期只到天,时刻补 00:00:00);
 *   5) 相关过滤:丢弃人事任命/招聘类与财报类(非产品发布/落地案例),
 *      仅保留 /resources/news/<slug> 正文页,按 url 去重,输出 JSON 数组到 stdout。
 *
 * 产出: 官方 feed 最新新闻中 5~10 条(本次观察下 8 条),pubDate 形如
 *   "YYYY/M/D H:mm:ss",url 均为 https 绝对地址。
 * 请求预算: 正常 1 个(feed);最坏 3 个(feed 失败 + 列表 2 页),串行,
 *   带普通 User-Agent,无并发。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const FEED_URL = 'https://www.geekplus.com/resources/news/rss.xml' // 官方 RSS(首选)
const LIST_PAGE_1 = 'https://www.geekplus.com/resources/news' // 静态列表 第1页(降级)
const LIST_PAGE_2 = 'https://www.geekplus.com/resources/news/page/2' // 静态列表 第2页(降级)
const TIMEOUT_MS = 20_000

const SOURCE_NAME = 'Geek+ (极智嘉) News & Updates'

interface Entry {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** 仅用内置 fetch 抓取文本,UTF-8 解码;失败返回 null(克制:不重试轰炸) */
async function fetchText(url: string, attempts = 2): Promise<string | null> {
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          Accept: 'application/rss+xml, application/xml;q=0.9, text/html;q=0.8, */*;q=0.7',
          'Accept-Language': 'en-US,en;q=0.9,zh-CN;q=0.8',
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'follow',
      })
      if (!res.ok) break // 4xx/5xx 不重试
      const buf = Buffer.from(await res.arrayBuffer())
      return buf.toString('utf8')
    } catch {
      if (i + 1 < attempts) await sleep(1000) // 轻微退避后重试 1 次
    }
  }
  return null
}

/** 反转义常见 XML/HTML 实体 */
function decodeEntities(s: string): string {
  s = decodeEntities0(s)
  // &nbsp; 等非命名实体
  s = s.replace(/&nbsp;/gi, ' ')
  return s
}

function decodeEntities0(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      const cp = parseInt(h, 16)
      return Number.isFinite(cp) && cp > 0 ? String.fromCodePoint(cp) : ''
    })
    .replace(/&#(\d+);/g, (_, d) => {
      const cp = parseInt(d, 10)
      return Number.isFinite(cp) && cp > 0 ? String.fromCodePoint(cp) : ''
    })
}

/** 去 HTML 标签 + 实体反转义 + 压缩空白,截断到 maxLen */
function toSummary(raw: string, maxLen = 280): string {
  // 先解码实体(源里是 &lt;div&gt; 形式),再去剩余的真实标签,再解码一次残余实体
  let s = decodeEntities(raw)
  s = s.replace(/<[^>]*>/g, ' ')
  s = decodeEntities(s)
  s = s.replace(/\s+/g, ' ').trim()
  return s.length > maxLen ? s.slice(0, maxLen - 1).trimEnd() + '…' : s
}

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
}

/**
 * RFC822(GMT/UTC)→ 北京时间 "YYYY/M/D H:mm:ss"。
 * 用 Date.UTC + 手动 +8h(不经过本机时区/Date.parse 解析文本,避免坑)。
 * 解析失败返回 undefined。
 */
function rfc822ToCst(s: string | undefined): string | undefined {
  if (!s) return undefined
  const m = s
    .trim()
    .match(/^(?:[A-Za-z]{3},\s+)?(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})\s+(?:GMT|UTC|Z)\s*$/)
  if (!m) return undefined
  const [, d, mon, y, hh, mi, ss] = m
  const mo = MONTHS[mon.toLowerCase()]
  if (!mo) return undefined
  const epoch = Date.UTC(+y, mo - 1, +d, +hh, +mi, +ss) + 8 * 3600 * 1000
  const t = new Date(epoch)
  const pad = (x: number) => String(x)
  return `${t.getUTCFullYear()}/${t.getUTCMonth() + 1}/${t.getUTCDate()} ${t.getUTCHours()}:${pad(t.getUTCMinutes())}:${pad(t.getUTCSeconds())}`
}

/** "6 November, 2026" → "2026/11/6 0:0:00"(列表页日期无时刻,补零) */
function blogDateToCst(s: string | undefined): string | undefined {
  if (!s) return undefined
  const m = s.trim().match(/^(\d{1,2})\s+([A-Za-z]+),?\s+(\d{4})$/)
  if (!m) return undefined
  const mo = MONTHS[m[2].toLowerCase()]
  if (!mo) return undefined
  return `${+m[3]}/${mo}/${+m[1]} 0:0:00`
}

/** 相关过滤:用户关注「物流仓储自动化:仓储机器人/AMR/视觉导航产品发布与落地案例」 */
function isRelevant(title: string): boolean {
  const t = title.toLowerCase()
  // 人事任命/招聘类(灌水/HR 新闻,非产品发布或落地案例)
  if (/\bmeet\b.*\b(head|join|joins|team|director|vice)\b/.test(t)) return false
  if (/\b(appoint|appointment|recruit|recruiting|careers?|hiring|job opportunity)\b/.test(t)) return false
  // 财报/资本市场类(非产品发布/落地案例,宁缺毋滥)
  if (/\b(interim|annual)\b.*\b(results|report)/.test(t)) return false
  if (/\b(ipo|revenue|profitabilit\w*)\b/.test(t)) return false
  // 本栏目整体即仓储物流自动化新闻中心,其余保留
  return true
}

/** 分支 A:解析官方 RSS 的 <item> */
function parseFeed(xml: string): Entry[] {
  const out: Entry[] = []
  const itemRe = /<item>([\s\S]*?)<\/item>/g
  let m: RegExpExecArray | null
  while ((m = itemRe.exec(xml)) !== null) {
    const block = m[1]
    const tag = (name: string) => {
      const r = new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`)
      return r.exec(block)?.[1]?.trim()
    }
    const title = tag('title')
    let link = tag('link') || tag('guid')
    const pubDate = tag('pubDate')
    const desc = tag('description')
    if (!title || !link) continue
    link = decodeEntities(link)
    if (!/^https?:\/\/[^/]+\//.test(link)) continue
    const entry: Entry = {
      title: decodeEntities(title),
      url: link,
      source: SOURCE_NAME,
    }
    const pub = rfc822ToCst(pubDate)
    if (pub) entry.pubDate = pub
    if (desc) entry.summary = toSummary(desc)
    out.push(entry)
  }
  return out
}

/** 分支 B 降级:解析静态列表页卡片 <div class="mix blog-item ..."> */
function parseListPage(html: string): Entry[] {
  const out: Entry[] = []
  const seen = new Set<string>()
  // 按卡片切块:从 "mix blog-item" 到下一个 "mix blog-item"(或尾部)
  const cardRe = /<div class="mix blog-item[\s\S]*?(?=<div class="mix blog-item|$)/g
  let m: RegExpExecArray | null
  while ((m = cardRe.exec(html)) !== null) {
    const block = m[0]
    // 正文链接:contentdiv 内 h3 > a
    const h3 = /<h3>\s*<a href="(https:\/\/www\.geekplus\.com\/resources\/news\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(block)
    // 备用:imagediv > a
    const img = /<div class="imagediv">\s*<a href="(https:\/\/www\.geekplus\.com\/resources\/news\/[^"]+)"/.exec(block)
    const link = h3?.[1] || img?.[1]
    let title = h3?.[2]?.trim()
    if (!link || !title) continue
    title = decodeEntities(title.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ')
    // 剔除导航/标签等伪卡片
    if (/\/(tag|page|all|rss)\b/.test(link)) continue
    const url = link.split('?')[0]
    if (seen.has(url)) continue
    seen.add(url)
    const date = /<p class="blog-date">([^<]+)<\/p>/.exec(block)?.[1]
    const entry: Entry = {
      title,
      url,
      source: SOURCE_NAME,
    }
    const pub = blogDateToCst(date)
    if (pub) entry.pubDate = pub
    const alt = /imagediv[\s\S]*?<img[^>]+alt="([^"]+)"/.exec(block)?.[1]
    if (alt && alt !== title) entry.summary = toSummary(decodeEntities(alt), 200)
    out.push(entry)
  }
  return out
}

async function main(): Promise<void> {
  const entries: Entry[] = []

  // ---- 分支 A:官方 RSS ----
  const feed = await fetchText(FEED_URL)
  if (feed) {
    for (const e of parseFeed(feed)) entries.push(e)
  }

  // ---- 分支 B 降级:静态列表页(仅在 feed 不足时触发) ----
  if (entries.length < 5) {
    for (const pageUrl of [LIST_PAGE_1, LIST_PAGE_2]) {
      const html = await fetchText(pageUrl)
      if (html) entries.push(...parseListPage(html))
      await sleep(500) // 克制:页间轻微停顿
    }
  }

  // ---- 过滤 + 去重 ----
  const seen = new Set<string>()
  const final: Entry[] = []
  for (const e of entries) {
    if (!e.title || !e.url) continue
    if (seen.has(e.url)) continue
    // 只保留新闻正文页(排除 /tag/ /page/ /all /rss.xml 等导航)
    if (!/geekplus\.com\/resources\/news\/[^/]+/.test(e.url)) continue
    if (!isRelevant(e.title)) continue
    seen.add(e.url)
    final.push(e)
  }

  process.stdout.write(JSON.stringify(final.slice(0, 20), null, 2) + '\n')
}

main().catch((err) => {
  console.error(`scraper error: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
})
