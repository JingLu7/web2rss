#!/usr/bin/env tsx
/**
 * web2rss scraper: lusterinc (凌云光技术, https://www.lusterinc.com/)
 *
 * 站点观察结论(2026-12-05, browser-skill / bsk CLI 真实浏览器观察):
 * - 标准 WordPress 站点(主题 lusterinc,jQuery/swiper 前端),无 JS 渲染依赖,
 *   列表页静态 HTML 即完整;列表/分页不走 XHR API(仅 Baidu 统计类请求)。
 * - 但 WordPress 官方 REST API 开放:
 *     GET /wp-json/wp/v2/posts?per_page=30&page=N&orderby=date&order=desc
 *   返回 title/rendered、link、date(站点本地时间,北京时间)、excerpt/rendered,
 *   实测与「新闻资讯」列表页(/about-lusterinc/article/company-news/)条目、
 *   顺序、日期完全一致(首页前两条 2026-09-24/09-23 相同)→ 直接走 API。
 * - 栏目定位:用户关注「工业视觉:3D视觉、定位与测量、光源与光学的行业动态、
 *   落地案例与产品发布」。整站唯一资讯栏目就是「新闻资讯/公司新闻」
 *   (about-lusterinc/article/company-news/,分页 /page/N/,30+ 页),其内容即
 *   WP posts 主类型。「案例」页(/case-category/...)只是解决方案/产品导航,
 *   无独立资讯流,不单独抓取(应用案例类文章已在 news 流中以「应用案例|」
 *   形式发布)。招聘/商城/论坛/视频花絮均不存在于该站 posts 流,仅按标题做
 *   防御性过滤。
 * - 过滤策略:feed 绝大多数为机器视觉/AI+视觉检测/相机/光源/行业案例内容,
 *   用「负面关键词丢弃」(宁缺毋滥):元客视界元宇宙/体積視頻/XR-VR/LuStage/
 *   数字人/春晚/舞蹈 等 Luster 元宇宙(非工业视觉)线新闻、奖项汇总软文、
 *   称重/智能仓储等非视觉产品、招聘/商城/论坛/视频花絮类防御词。
 *
 * 抓取分支: A. 列表有 JSON API(WP REST /wp/v2/posts)→ 直接 fetch,
 *   运行期不需要浏览器。取前 2 页(60 条)→ 过滤 → 输出。总请求数 2。
 *
 * 运行方式: npx tsx sites/lusterinc/scraper.ts  (stdout = JSON 数组)
 */

const API = 'https://www.lusterinc.com/wp-json/wp/v2/posts'
const SOURCE = '凌云光技术 · 新闻资讯'
const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

type Entry = { title: string; url: string; pubDate?: string; summary?: string; source?: string }
type WpPost = {
  title: { rendered: string }
  link: string
  date: string
  excerpt?: { rendered?: string }
}

/** 负面丢弃:标题命中任一则过滤(元宇宙线/软文/非视觉产品/招聘商城论坛视频等) */
const DROP_PATTERNS: RegExp[] = [
  /招聘|诚聘|校招|社招|加入我们|人才招聘/, // 企业招聘
  /商城|商店|在线订购|购物车/, // 产品商城
  /论坛|灌水/, // 论坛灌水
  /视频花絮|花絮视频|幕后视频/, // 视频花絮
  /春晚|元宇宙|体积视频|体積視頻|4DGS|4D高斯|高斯光场|光场重建|数字人|LuStage|舞蹈|文旅|VR|XR|InfoComm|灵镜科技|灵视空间/, // 元客视界元宇宙/体積視頻线(非工业视觉)
  /荣誉上新|连获|荣获.{0,12}奖|殊荣/, // 奖项汇总软文
  /称重|四向车|智能仓储/, // 非视觉产品
  /TGV/, // 微纳工艺科普(非视觉)
]

const stripHtml = (s: string) =>
  s
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#\d+;/g, '')
    .replace(/\s+/g, ' ')
    .trim()

/** ISO(站点本地时间)→ "YYYY/M/D H:mm:ss" */
function toPubDate(iso: string): string | undefined {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/)
  if (!m) return undefined
  return `${+m[1]}/${+m[2]}/${+m[3]} ${m[4]}:${m[5]}:${m[6] ?? '00'}`
}

async function fetchPage(page: number): Promise<WpPost[]> {
  const url = `${API}?per_page=30&page=${page}&orderby=date&order=desc&_fields=title,link,date,excerpt`
  const r = await fetch(url, {
  signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
  headers: { 'User-Agent': UA } })
  if (!r.ok) throw new Error(`wp posts page ${page}: HTTP ${r.status}`)
  const data = (await r.json()) as WpPost[]
  return Array.isArray(data) ? data : []
}

async function main(): Promise<void> {
  // 取前 2 页(60 条),覆盖近 4 个月新闻;过滤后条目数远超 5 条
  const pages: WpPost[][] = []
  for (const p of [1, 2]) {
    try {
      const list = await fetchPage(p)
      if (list.length === 0) break
      pages.push(list)
    } catch (e) {
      console.error(`page ${p} 抓取失败: ${(e as Error).message}`)
      if (pages.length === 0) throw e
    }
  }

  const seen = new Set<string>()
  const entries: Entry[] = []
  for (const post of pages.flat()) {
    const title = stripHtml(post.title?.rendered ?? '')
    const url = post.link
    if (!title || !/^https?:\/\//.test(url)) continue
    if (seen.has(url)) continue
    if (DROP_PATTERNS.some((re) => re.test(title))) continue
    const summary = stripHtml(post.excerpt?.rendered ?? '')
    entries.push({
      title,
      url,
      pubDate: toPubDate(post.date),
      summary: summary || undefined,
      source: SOURCE,
    })
    seen.add(url)
  }

  // API 返回已按 date 倒序,过滤后顺序保持,无需再排

  if (entries.length < 5) {
    console.error(`fail: 有效条目不足 5 条(仅 ${entries.length} 条)`)
    process.exit(1)
  }
  process.stdout.write(JSON.stringify(entries, null, 2) + '\n')
  console.error(`ok: ${entries.length} entries`)
}

main().catch((e: Error) => {
  console.error(`fatal: ${e.message}`)
  process.exit(1)
})
