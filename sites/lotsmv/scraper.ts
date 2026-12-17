#!/usr/bin/env tsx
/**
 * web2rss scraper: lotsmv (https://www.lotsmv.com/)
 * 东莞乐视自动化科技 —— 机器视觉光源制造商官网。
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - 首页与栏目列表均为服务端渲染:静态 HTML 即含完整列表(bsk get-html 与
 *   curl 结果一致),无 JSON API(network 面板仅见百度统计/广告类异步请求),
 *   无需浏览器渲染。
 * - 栏目结构(首页"新闻资讯"导航,类目标号):
 *     /news/000001.html 公司新闻  /news/000002.html 行业资讯
 *     /news/000003.html 展会信息  /news/000004.html 技术文章
 *   详情页统一为 /newsview/<id>.html。
 * - 用户关注「机器视觉光源与照明产品、视觉系统行业信息」,最匹配栏目:
 *   * 行业资讯(000002):机器视觉检测技术/应用行业信息,20 条/页,共 18 页;
 *   * 技术文章(000004):光源产品技术文章(SWIR 光源、光纤光源、案例等)。
 *   公司通知类(放假通知等)在输出端按关键词丢弃;展会/招聘/商城/论坛不入抓取。
 * - 列表条目结构(.nlist 内每个 .lin 块):
 *     a.title[title][href=/newsview/N.html]  标题
 *     .demo > p                              摘要
 *     .time                                  发布日 "YYYY-MM-DD"(无时分秒)
 *   详情页 .timebox .time 亦只有日期,故 pubDate 取列表日期,时分秒置 0。
 * - 分页: ?pageno=N(服务端渲染),如 /news/000002.html?pageno=2#md。
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch + 正则解析(运行期不需要浏览器)。
 *   1) fetch 行业资讯 第 1、2 页 + 技术文章 第 1 页(共 3 个请求);
 *   2) 解析 .lin 块得 {title, url, summary, pubDate};
 *   3) 丢弃明显不相关条目(放假/通知/招聘/广告等),按 url 去重,
 *      按 pubDate 降序,截断到 30 条;输出 JSON 数组到 stdout。
 * 请求预算: 3 个请求,串行,带普通 User-Agent(远低于 15 上限)。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const BASE = 'https://www.lotsmv.com'
const TIMEOUT_MS = 20_000
const MAX_ITEMS = 30

// 用户关注「光源与光学:机器视觉光源与照明产品、视觉系统行业信息」
//   → 行业资讯(000002)+ 技术文章(000004);不用:公司新闻中的通知类、展会信息、
//     人才招聘(0000xx 中无商城/论坛页,招聘为"关于乐视"子栏,不抓取)。
const LIST_SOURCES: Array<{ cat: string; source: string }> = [
  { cat: '000002', source: '行业资讯' }, // pageno 1..2
  { cat: '000004', source: '技术文章' }, // pageno 1
]
const PAGES_PER_CAT: Record<string, number> = { '000002': 2, '000004': 1 }

/** 抓取页面文本,失败返回 null(克制:不重试轰炸)。 */
async function fetchText(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!res.ok) return null
    return await res.text()
  } catch {
    return null
  }
}

/** HTML 实体解码(本站常见 &amp; &lt; &gt; &quot; &#39; &nbsp;)。 */
function unescapeHtml(s: string): string {
  return s
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
}

type Item = { title: string; url: string; pubDate?: string; summary?: string; source?: string }

/** 解析列表页 .nlist 区,输出该页全部条目。 */
function parseList(html: string, source: string, pageUrl: string): Item[] {
  const out: Item[] = []
  // 按 .nbox 单元切分(含 imgbox/title/demo/time)
  const units = html.match(/<div class="nbox">[\s\S]*?<\/div>\s*<\/div>/g) ?? []
  for (const u of units) {
    const ta = u.match(/<a title="([^"]+)" href="(\/newsview\/\d+\.html)" class="title[^"]*">/)?.slice(1)
    if (!ta) continue
    const [rawTitle, href] = ta
    const summary = unescapeHtml(
      (u.match(/class="demo[^"]*">\s*<p>([\s\S]*?)<\/p>/)?.[1] ?? '').replace(/\s+/g, ' ').trim(),
    )
    const date = u.match(/class="time">(\d{4}-\d{1,2}-\d{1,2})</)?.[1] ?? ''
    const d = date.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/)
    const pubDate = d ? `${d[1]}/${d[2]}/${d[3]} 00:00:00` : ''
    out.push({
      title: unescapeHtml(rawTitle).trim(),
      url: new URL(href, pageUrl).href,
      ...(pubDate ? { pubDate } : {}),
      ...(summary ? { summary } : {}),
      source,
    })
  }
  return out
}

// 明显不相关/属于排除类的关键词(宁缺毋滥)
const EXCLUDE = /(放假|节假日|通知|招聘|诚聘|简历|广告|商城|购物车|友情链接)/

async function main() {
  const all: Item[] = []
  for (const { cat, source } of LIST_SOURCES) {
    for (let p = 1; p <= PAGES_PER_CAT[cat]; p++) {
      const url = p === 1 ? `${BASE}/news/${cat}.html` : `${BASE}/news/${cat}.html?pageno=${p}`
      const html = await fetchText(url)
      if (!html) continue
      all.push(...parseList(html, source, url))
    }
  }

  // 过滤 + 去重 + 排序
  const seen = new Set<string>()
  const items = all
    .filter((it) => it.title && !EXCLUDE.test(it.title))
    .filter((it) => (seen.has(it.url) ? false : (seen.add(it.url), true)))
    .sort((a, b) => (b.pubDate ?? '').localeCompare(a.pubDate ?? ''))
    .slice(0, MAX_ITEMS)

  if (items.length < 5) {
    console.error(`lotsmv scraper: 有效条目不足 5 条(${items.length}),检查站点结构是否变化`)
    process.exit(3)
  }
  console.log(JSON.stringify(items, null, 2))
}

main()
