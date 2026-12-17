/**
 * web2rss scraper: ppxmv（磐鑫自动化 PPX 光源官网 https://ppxmv.com/）
 *
 * 抓取分支: B —— 静态 HTML 含列表，fetch + 正则解析（运行期不需要浏览器）。
 *
 * 浏览器观察结论(bsk): 站点为服务端渲染，新闻列表完整包含在静态 HTML 中；
 *   network 面板未见列表/分页相关的 XHR/JSON API（仅统计/客服等无关请求）。
 *   栏目「新闻资讯」含两个板块（无分页）:
 *     - 公司新闻  https://ppxmv.com/news/ncid-1.html （「推荐新闻」轮播，7 条）
 *     - 行业知识  https://ppxmv.com/news/ncid-3.html （列表，4 条行业文章）
 *   两页的「推荐新闻」轮播内容相同，按 url 去重。
 *
 * 列表卡片结构（两种）:
 *   轮播: <div class="time">2026-03-19</div>
 *         <a href="/news-detail/nid-61.html" class="name block text-line2">标题</a>
 *         <div class="brief text-line2 block">摘要</div>
 *   列表: <div class="list">…<div class="t2 gibo…">2023.12</div>
 *         <a href="/news-detail/nid-38.html" class="name …">标题</a>
 *         <div class="brief text-line2 trans">摘要</div>…
 *   列表页无分页（未见“下一页”/page 控件）。
 *
 * 相关性过滤（宁缺毋滥，只保留用户关注: 机器视觉光源产品与工业视觉行业信息）:
 *   - 排除词丢弃: 招聘/商城/广告/促销/优惠/秒杀/灌水 类；
 *   - 标题+摘要需命中相关词: 光源/光学/视觉/成像/镜头/相机/检测/照明 等。
 *   （如公司团建旅游、厂房动工等 PR 信息不命中相关词而被丢弃）
 *
 * 输出: JSON 数组到 stdout，元素 {title, url, pubDate?, summary?, source?}，
 *   pubDate 形如 "YYYY/M/D H:mm:ss"（列表只给到日期，时分秒为 00:00:00），url 为绝对地址。
 *   总请求数: 2（两个板块各 1 页，串行）。
 */

const BASE = 'https://ppxmv.com'
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36'

const LIST_URLS = [
  `${BASE}/news/ncid-1.html`, // 公司新闻（推荐新闻轮播）
  `${BASE}/news/ncid-3.html`, // 行业知识（列表）
]

interface Entry {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
}

async function fetchHtml(url: string): Promise<string> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'zh-CN,zh;q=0.9',
    },
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`)
  return await res.text()
}

/** 解码常见 HTML 实体（含 &nbsp;） */
function decode(s: string): string {
  return s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

/** 相对链接 → 绝对地址 */
function absUrl(href: string): string {
  const h = decode(href.trim())
  if (/^https?:\/\//i.test(h)) return h
  if (h.startsWith('//')) return `https:${h}`
  return BASE + (h.startsWith('/') ? h : `/${h}`)
}

/** "2026-03-19" / "2023.12" → "2026/3/19 00:00:00"；解析失败返回 undefined */
function parseDate(s: string): string | undefined {
  const m = s.trim().match(/(\d{4})[./-](\d{1,2})(?:[./-](\d{1,2}))?/)
  if (!m) return undefined
  const y = m[1]
  const mo = +m[2]
  const d = m[3] ? +m[3] : 1
  return `${y}/${mo}/${d} 00:00:00`
}

/** 用户不关注: 广告软文、商城、招聘、灌水 */
const EXCLUDE = /招聘|诚聘|加盟|商城|广告|促销|优惠|秒杀|优惠券|灌水|求职/i

/** 相关: 机器视觉光源产品与工业视觉行业信息 */
const RELEVANT = /光源|光学|视觉|成像|镜头|相机|传感器|检测|照明|光电|机器视觉/i

function isRelevant(title: string, summary: string): boolean {
  const text = `${title} ${summary}`
  return !EXCLUDE.test(text) && RELEVANT.test(text)
}

interface Raw {
  title: string
  url: string
  pubDate?: string
  summary?: string
}

/** 解析「推荐新闻」轮播: 日期 + 标题链接 + 摘要 */
function parseCarousel(html: string): Raw[] {
  const out: Raw[] = []
  const re =
    /<div class="time">(\d{4}[-/]\d{1,2}[-/]\d{1,2})<\/div>\s*<a href="([^"]+)"[^>]*class="name[^"]*"[^>]*>([\s\S]*?)<\/a>\s*<div class="brief[^"]*"[^>]*>([\s\S]*?)<\/div>/g
  for (const m of html.matchAll(re)) {
    const title = decode(m[3]).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
    const summary = decode(m[4]).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
    if (!title) continue
    out.push({ title, url: absUrl(m[2]), pubDate: parseDate(m[1]), summary })
  }
  return out
}

/** 解析行业知识「列表」: 每块一个 <div class="list"> */
function parseList(html: string): Raw[] {
  const out: Raw[] = []
  const segStart = html.indexOf('new_content')
  if (segStart < 0) return out
  const seg = html.slice(segStart, html.indexOf('</section>', segStart))
  for (const blk of seg.split('<div class="list"').slice(1)) {
    const hrefM = blk.match(/<a href="([^"]+)"[^>]*class="name[^"]*"/)
    if (!hrefM) continue
    const nameM = blk.match(/class="name[^"]*"[^>]*>([\s\S]*?)<\/a>/)
    const title = nameM ? decode(nameM[1]).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : ''
    const summaryM = blk.match(/class="brief[^"]*"[^>]*>([\s\S]*?)<\/div>/)
    const summary = summaryM ? decode(summaryM[1]).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : ''
    // 精确日期优先（m-time），否则大字日期 t1(日)+t2(年月)
    let pubDate: string | undefined
    const mtime = blk.match(/class="m-time[^"]*"[^>]*>(\d{4}[-/.]\d{1,2}[-/.]\d{1,2})</)
    if (mtime) {
      pubDate = parseDate(mtime[1])
    } else {
      const t1 = blk.match(/class="t1[^"]*"[^>]*>(\d{1,2})<\/div>/)
      const t2 = blk.match(/class="t2[^"]*"[^>]*>(\d{4})[./](\d{1,2})<\/div>/)
      if (t1 && t2) pubDate = parseDate(`${t2[1]}-${t2[2]}-${t1[1]}`)
    }
    if (!title) continue
    out.push({ title, url: absUrl(hrefM[1]), pubDate, summary })
  }
  return out
}

async function main() {
  const seen = new Set<string>()
  const entries: Entry[] = []

  // 串行抓取 2 个板块（共 2 个请求，克制抓取）
  for (const url of LIST_URLS) {
    const html = await fetchHtml(url)
    for (const raw of [...parseCarousel(html), ...parseList(html)]) {
      if (seen.has(raw.url)) continue
      if (!isRelevant(raw.title, raw.summary ?? '')) continue
      seen.add(raw.url)
      entries.push({
        title: raw.title,
        url: raw.url,
        pubDate: raw.pubDate,
        summary: raw.summary,
        source: '磐鑫自动化PPX官网 · 新闻资讯',
      })
    }
  }

  // 按日期倒序（新→旧）
  entries.sort((a, b) => (b.pubDate ?? '').localeCompare(a.pubDate ?? ''))

  if (entries.length === 0) throw new Error('未解析到任何相关条目，页面结构可能已变化')
  process.stdout.write(JSON.stringify(entries, null, 2) + '\n')
}

main().catch((err) => {
  console.error(`[ppxmv scraper] ${String(err?.stack ?? err)}`)
  process.exit(1)
})
