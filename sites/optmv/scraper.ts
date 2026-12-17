/**
 * web2rss scraper: optmv（奥普特 OPT 官网 https://www.optmv.com/）
 *
 * 抓取分支: B —— 静态 HTML 含列表，fetch + 正则解析（运行期不需要浏览器）。
 *   浏览器观察结论(bsk): 站点为服务端渲染（Thymeleaf 模板，Th:utext 残留可见），
 *   新闻列表完整包含在静态 HTML 中；network 面板未见列表/分页相关的 XHR/JSON API
 *   （仅 userLogin、百度统计/客服等无关请求）。分页为纯服务端页面跳转：
 *   /journalism/activity_list.html?pageIndex=N（pageSize 可选 12/24/36）。
 *
 * 数据源（新闻中心「新闻活动」单一栏目，共约 47 条，12 条/页，取前 3 页，串行请求）:
 *   1. https://www.optmv.com/journalism/activity.html
 *   2. https://www.optmv.com/journalism/activity_list.html?pageIndex=2
 *   3. https://www.optmv.com/journalism/activity_list.html?pageIndex=3
 *   列表卡片结构:
 *     <div class="activity-card …">
 *       <a href="/content/details215_xxxx.html">
 *         <div class="activity-card-date fnt_12">2026-07-10</div>
 *         <h3 class="activity-card-title fnt_16">标题</h3>
 *       </a>
 *     </div>
 *
 * 相关性过滤（宁缺毋滥，只保留用户关注: 奥普特光源/相机等产品发布、行业动态、视觉检测案例）:
 *   - 先按排除词丢弃: 经营情况/财报(投资者向)、周年庆典、冠名/女篮(体育PR)、
 *     官网上线(内部PR)、ESG/绿色工厂(企业宣传)、防伪/品牌资产(营销合作)、招聘/商城。
 *   - 再要求标题命中相关词: 视觉/光影/光源/灯光/相机/读码/码/条码/二维码/3D/
 *     镜头/测量/检测/检测/具身/AI（产品发布、视觉技术合作、行业展会与案例类新闻）。
 *   两条件同时满足才保留；「行业解决方案」静态页为产品分类页（无文章/日期），不纳入。
 *
 * 输出: JSON 数组到 stdout，元素 {title, url, pubDate?, summary?, source?}，
 *   pubDate 形如 "YYYY/M/D H:mm:ss"（列表只给到日期，时分秒为 00:00:00），url 为绝对地址。
 */

const BASE = 'https://www.optmv.com'
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36'

const LIST_URLS = [
  `${BASE}/journalism/activity.html`,
  `${BASE}/journalism/activity_list.html?pageIndex=2`,
  `${BASE}/journalism/activity_list.html?pageIndex=3`,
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

/** "2026-07-10" → "2026/7/10 00:00:00"；解析失败返回 undefined */
function parseDate(s: string): string | undefined {
  const m = s.trim().match(/(\d{4})-(\d{1,2})-(\d{1,2})/)
  if (!m) return undefined
  return `${m[1]}/${+m[2]}/${+m[3]} 00:00:00`
}

/** 排除: 投资者财报、企业庆典/体育冠名/官网/ESG/品牌防伪营销、招聘商城等 */
const EXCLUDE = /经营情况|财务|财报|业绩|周年|庆典|冠名|女篮|篮球|官网上线|ESG|绿色工厂|防伪|品牌资产|招聘|商城|询价/

/** 相关: 光源/相机等产品、视觉检测、3D、读码、镜头、测量、行业动态(具身/AI/视觉合作) */
const RELEVANT = /视觉|光影|光源|灯光|相机|读码|读[码]器|条码|二维码|3\s?D|镜头|测量|检测|具身|AI/i

function isRelevant(title: string): boolean {
  return !EXCLUDE.test(title) && RELEVANT.test(title)
}

/** 解析单页所有列表卡片: {title, url, pubDate} */
function parseCards(html: string) {
  const out: { title: string; url: string; pubDate?: string }[] = []
  const re =
    /<div class="activity-card[^"]*">\s*<a href="([^"]+)"[\s\S]*?activity-card-date[^"]*">(\d{4}-\d{2}-\d{2})<\/div>\s*<h3 class="activity-card-title[^"]*">([\s\S]*?)<\/h3>/g
  for (const m of html.matchAll(re)) {
    const title = decode(m[3].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
    if (!title) continue
    out.push({ title, url: absUrl(m[1]), pubDate: parseDate(m[2]) })
  }
  return out
}

async function main() {
  const seen = new Set<string>()
  const entries: Entry[] = []

  // 串行抓取前 3 页（共 3 个请求，克制抓取）
  for (const url of LIST_URLS) {
    const html = await fetchHtml(url)
    for (const card of parseCards(html)) {
      if (seen.has(card.url)) continue
      if (!isRelevant(card.title)) continue
      seen.add(card.url)
      entries.push({
        title: card.title,
        url: card.url,
        pubDate: card.pubDate,
        source: 'OPT奥普特官网 · 新闻中心/新闻活动',
      })
    }
  }

  if (entries.length === 0) throw new Error('未解析到任何相关条目，页面结构可能已变化')
  process.stdout.write(JSON.stringify(entries, null, 2) + '\n')
}

main().catch((err) => {
  console.error(`[optmv scraper] ${String(err?.stack ?? err)}`)
  process.exit(1)
})
