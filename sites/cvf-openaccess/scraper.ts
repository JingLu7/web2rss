#!/usr/bin/env tsx
/**
 * web2rss scraper: cvf-openaccess (https://openaccess.thecvf.com/)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器):
 * - 入口 https://openaccess.thecvf.com/ 302 跳到 /menu,静态 HTML(HTML 4.01 +
 *   Bootstrap3/jQuery,无框架),列出不走 XHR:bsk network 面板仅 css/js/图片等
 *   静态资源请求,无 JSON API → 分支 B(静态 HTML → fetch + 正则解析)。
 * - /menu 按时间倒序列出 CVF 赞助会议,每行带 Main Conference / Findings /
 *   Workshops 相对链接(如 /CVPR2026、/ICCV2025)及 "Published: <日期>"。
 *   最新一届为 CVPR 2026(Published 2026-05-23),ICCV 2025 次之(2025-10-14)。
 * - 会议主页(https://openaccess.thecvf.com/CVPR2026)列出论文按"报告日"分组的
 *   链接:`/CVPR2026?day=2026-06-05` … 以及 day=all(慢,不用)。
 * - 报告日列表页(如 ?day=2026-06-07,约 2.6-4MB)为服务端完整渲染的静态 HTML:
 *   每条论文结构固定:
 *     <dt class="ptitle"><br><a href="/content/CVPR2026/html/<Key>_..._CVPR_2026_paper.html">标题</a></dt>
 *     <dd> 作者搜索表单(每个作者 <input name="query_author" value="...">)
 *     <dd> [pdf] [supp] [arXiv] 链接 + bibtex 折叠块(author/title/booktitle/
 *          month/year/pages)
 *   列表按第一作者姓氏字母序排列,无 JSON、无 XHR(浏览器网络面板确认)。
 * - 论文详情页(/content/<CONF>/html/<Key>_..._paper.html)为静态页,含
 *   <div id="papertitle">标题</div>、<div id="authors">作者;会议名, 年, pp.
 *   x-y</div>、<div id="abstract">摘要</div>。
 *
 * 目标板块:用户关注"视觉研究与基准:CVPR/ICCV/ECCV 等顶会论文与基准"。
 *   本站整站即 CVF 顶会开放获取论文库,无广告软文/商城/招聘/灌水栏目,
 *   故取最新两届会议 —— CVPR 2026 与 ICCV 2025 —— 各自最后一个报告日
 *   (最近的报告日,新鲜度最高)作为列表源。
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch + 正则解析(运行期不需要浏览器)。
 *   1) fetch 两届会议的 hub 页,正则解析 day 链接,取最后一个真实报告日
 *      (排除 day=all);
 *   2) fetch 各会议该报告日的列表页,正则切分 <dt class="ptitle"> 条目块,
 *      每会议取前 30 条(共 ~60 条);
 *   3) 对每会议前 2 条串行 fetch 详情页补摘要(abstract);
 *   4) 按 url 去重,输出 JSON 数组到 stdout(诊断信息走 stderr)。
 *
 * 时间说明:页面不给出逐篇投稿/接收时间,可得的可靠日期是"报告日"(?day=)。
 *   本脚本以报告日作为 pubDate("YYYY/M/D 0:0:0"),gen-rss.mjs 按 +0800
 *   解释,与会议所在时区的墙钟日一致(同一天的 RSS 排序正确即可)。
 * 请求预算: 2(hub) + 2(报告日列表, 2.6-4MB/页) + 4(详情补摘要) = 8 个,
 *   全部串行,普通 User-Agent,每次间隔 300ms 限速,无并发。
 */

import process from 'node:process'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const BASE = 'https://openaccess.thecvf.com'
const TIMEOUT_MS = 60_000
const DELAY_MS = 300
const PER_CONF_LIMIT = 30 // 每会议最多取条目数
const ABSTRACTS_PER_CONF = 2 // 每会议抓详情页补摘要的条数

/** 用户关注:视觉研究与基准(CVPR/ICCV/ECCV 等顶会论文与基准)。
 *  本站整站均为 CVF 顶会论文,无广告/商城/招聘/灌水栏目;过滤仅保留:
 *  标题非空、链接为 /content/<CONF>/html/ 论文详情页的条目。 */
const KEEP_RE = new RegExp(
  `^/content/(CVPR|ICCV|ECCV|WACV)[A-Z0-9]*/html/.*\\.html$`,
)

interface Entry {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
  _authors?: string[]
  _arxiv?: string
  _day?: string
}

let lastFetch = 0
async function get(url: string): Promise<string> {
  const wait = lastFetch + DELAY_MS - Date.now()
  if (wait > 0) await new Promise((r) => setTimeout(r, wait))
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'user-agent': UA, accept: 'text/html' },
      redirect: 'follow',
    })
    lastFetch = Date.now()
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`)
    return await res.text()
  } finally {
    clearTimeout(t)
  }
}

function decodeEntities(s: string): string {
  return s
    .replace(/&#x27;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
}
function cleanText(s: string): string {
  return decodeEntities(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
}

/** hub 页 → 最后一个真实报告日(排除 day=all) */
function latestDay(hubHtml: string, key: string): string | null {
  const days: string[] = []
  const re = new RegExp(
    `href="/${key}\\?day=([^"&<]+)"`,
    'g',
  )
  let m: RegExpExecArray | null
  while ((m = re.exec(hubHtml))) {
    if (m[1] !== 'all' && /^\d{4}-\d{2}-\d{2}$/.test(m[1])) days.push(m[1])
  }
  return days.length ? days[days.length - 1] : null
}

/** 报告日列表页 → 条目块解析(标题/详情 url/作者/arXiv) */
function parseDayPage(html: string, base: string): Entry[] {
  const out: Entry[] = []
  const chunks = html.split('<dt class="ptitle">').slice(1)
  for (const chunk of chunks) {
    const m = /<a\s+href="([^"]+)"\s*>([\s\S]*?)<\/a>\s*<\/dt>/.exec(chunk)
    if (!m) continue
    let path: string
    try {
      path = new URL(m[1], base).pathname
    } catch {
      continue
    }
    if (!KEEP_RE.test(path)) continue // 只保留会议论文详情页
    const abs = new URL(m[1], base).href
    const title = cleanText(m[2])
    if (!title) continue
    const authors = Array.from(
      chunk.matchAll(/name="query_author" value="([^"]+)"/g),
      (x) => decodeEntities(x[1]),
    )
    const arxiv = (chunk.match(/https:\/\/arxiv\.org\/abs\/[\d.]+/u) || [])[0]
    out.push({ title, url: abs, _authors: authors, _arxiv: arxiv })
    if (out.length >= PER_CONF_LIMIT) break
  }
  return out
}

/** 详情页 → 摘要(瞬时失败重试 1 次) */
async function fetchAbstract(e: Entry): Promise<void> {
  let html: string
  try {
    html = await get(e.url)
  } catch (err) {
    try {
      console.error(`info: 重试一次 ${e.url} (${(err as Error).message})`)
      await new Promise((r) => setTimeout(r, 500))
      html = await get(e.url)
    } catch (err2) {
      console.error(`warn: 摘要抓取失败 ${e.url}: ${(err2 as Error).message}`)
      return
    }
  }
  const m = /<div id="abstract">\s*([\s\S]*?)\s*<\/div>/.exec(html)
  if (m) {
    const abs = cleanText(m[1])
    if (abs) e.summary = abs
  }
}

async function scrapeConf(
  key: string,
  label: string,
  sourceName: string,
): Promise<Entry[]> {
  const hub = `${BASE}/${key}`
  const hubHtml = await get(hub)
  const day = latestDay(hubHtml, key)
  if (!day) {
    throw new Error(`${key}: hub 页未找到 day 链接`)
  }
  const dayUrl = `${hub}?day=${day}`
  const dayHtml = await get(dayUrl)
  const total = (dayHtml.match(/<dt class="ptitle">/g) || []).length
  const entries = parseDayPage(dayHtml, BASE)
  if (entries.length === 0) {
    throw new Error(`${key}: 列表页未解析到条目`)
  }
  console.error(`info: ${label} 报告日 ${day}(共 ${total} 篇),取前 ${entries.length} 条`)
  const [y, mo, d] = day.split('-')
  for (const e of entries) {
    e.pubDate = `${+y}/${+mo}/${+d} 0:0:0`
    e.source = sourceName
  }
  for (const e of entries.slice(0, ABSTRACTS_PER_CONF)) {
    await fetchAbstract(e)
  }
  // 组装 summary:摘要(若有) + 作者行
  for (const e of entries) {
    const authors = (e._authors || []).slice(0, 6).join(', ')
    const authorsLine = authors
      ? `Authors: ${authors}${(e._authors?.length || 0) > 6 ? ' et al.' : ''}`
      : ''
    const parts = [e.summary, authorsLine].filter(Boolean)
    e.summary = parts.length ? parts.join('\n') : undefined
  }
  return entries
}

async function main(): Promise<void> {
  const confs: Array<[string, string, string]> = [
    ['CVPR2026', 'CVPR 2026', 'CVF Open Access (CVPR 2026)'],
    ['ICCV2025', 'ICCV 2025', 'CVF Open Access (ICCV 2025)'],
  ]
  const all: Entry[] = []
  for (const [key, label, sourceName] of confs) {
    try {
      all.push(...(await scrapeConf(key, label, sourceName)))
    } catch (err) {
      console.error(`warn: ${key} 抓取失败: ${(err as Error).message}`)
    }
  }
  const seen = new Set<string>()
  const out: Entry[] = []
  for (const e of all) {
    if (seen.has(e.url)) continue
    seen.add(e.url)
    const clean: { title: string; url: string; pubDate?: string; summary?: string; source?: string } = {
      title: e.title,
      url: e.url,
    }
    if (e.pubDate) clean.pubDate = e.pubDate
    if (e.summary) clean.summary = e.summary
    if (e.source) clean.source = e.source
    out.push(clean)
  }
  if (out.length < 5) {
    throw new Error(`条目不足 5(${out.length})`)
  }
  process.stdout.write(JSON.stringify(out, null, 2) + '\n')
}

main().catch((err) => {
  console.error(`fatal: ${(err as Error).stack ?? err}`)
  process.exit(1)
})
