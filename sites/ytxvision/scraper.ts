/**
 * web2rss scraper: ytxvision（南京颖图电子技术有限公司 官网 https://www.ytxvision.cn/）
 *
 * 抓取分支: B —— 静态 HTML 含列表，fetch + 正则解析（运行期不需要浏览器）。
 *
 * 浏览器观察结论（bsk, 2026-12-06）:
 *   - 站点由网页建站工具（ysjianzhan 系，页面为 /pageNNN.html 形式的静态层叠模板）
 *     服务端渲染，首页与栏目页完整包含在静态 HTML 中；bsk network 面板仅见
 *     图片/CSS/JS/统计等静态资源请求，列表/分页无任何 XHR/JSON API → 不需要浏览器。
 *   - 全站没有「新闻中心/行业动态」栏目（首页与导航均无 news/资讯/动态 链接，
 *     导航仅: 返回首页/公司概况/解决方案/视觉产品/联系我们/人才招聘），
 *     且无发布日期；「行业动向」在此站的最接近映射 = 视觉产品栏目页的产品线快照。
 *   - 用户关注「光源与光学:机器视觉产品与行业动态(颖图电子)」，最匹配的板块是
 *     顶部导航「视觉产品」(page160) 下的 6 个硬件产品栏目页（均为单页、无分页）:
 *       page214 工业相机 / page215 工业镜头 / page222 工业读码器 /
 *       page223 智能相机 / page224 光源 / page226 光源控制器
 *   - 用户不关注的「人才招聘」(/join、page156/172 等) 与商城/软文/灌水内容一律不取。
 *
 * 列表结构（静态 HTML）:
 *   - 产品主名: <div class="wp-title_content" style="...font-size: 31px;..."> 内的
 *     大字号(≥30px)层内文本（如「环形光源」「FA镜头」「ID5000系列智能读码器」）；
 *   - 部分栏目把产品放在 Tab 页签下: li onclick="setTab(...)" 里的 <span> 文本
 *     （如工业相机的「CU系列面阵相机」「CS系列面阵相机」）。
 *   - 解析规则: 优先取 ≥30px 层内大标题；同页再合并 Tab 标签（精确/子串包含
 *     去重，避免「SC3000系列」与「SC2000/SC3000系列智能相机」这类父子重复）；
 *     若页面没有大标题则退回 Tab 标签。再剔除导航/模板杂项文字。
 *
 * 输出: JSON 数组到 stdout，每个产品栏目页一条
 *   {title: '颖图电子·视觉产品:光源', url, summary(当前产品线快照), source}
 *   站点无发布日期 → pubDate 缺省，由 gen-rss 回退为当前时间；url 为绝对地址。
 *   共 6 条（≥5），6 个串行请求（远小于 15 请求上限），带常规 User-Agent。
 */

const BASE = 'https://www.ytxvision.cn'
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36'

/** [pageId, 栏目名] —— 视觉产品下 6 个硬件产品栏目页（顺序即输出顺序） */
const PAGES: [string, string][] = [
  ['224', '光源'],
  ['215', '工业镜头'],
  ['226', '光源控制器'],
  ['214', '工业相机'],
  ['223', '智能相机'],
  ['222', '工业读码器'],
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

/** 模板/导航杂项，出现即丢弃 */
const JUNK = /双击此处添加文字|产品型号|产品动态|产品介绍|欢迎进入|南京颖图电子|INTELLIGENT|友情链接|联系我们|手机\s*扫一扫|设为首页|加入收藏|返回首页|视觉产品|解决方案|人才招聘|公司概况/i

function plain(s: string): string {
  return s.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim()
}

/** ≥30px 的层内大标题文本（产品主名） */
function bigTitles(html: string): string[] {
  const out: string[] = []
  for (const m of html.matchAll(/<div class="wp-title_content"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/g)) {
    const t = m[1]
    const fs = t.match(/font-size:\s*([\d.]+)px/)
    const text = plain(t)
    if (fs && parseFloat(fs[1]) >= 30 && text && text.length < 30) out.push(text)
  }
  return out
}

/** setTab 页签里的标签文本（部分栏目的产品列表载体） */
function tabLabels(html: string): string[] {
  const out: string[] = []
  for (const m of html.matchAll(/onclick="setTab\([^"]*"[^>]*>(?:\s*<span>)?([^<]{2,40}?)<\/span>?<\/li>/g)) {
    const text = m[1].trim()
    if (text) out.push(text)
  }
  return out
}

/** 合并两批名称：精确去重 + 子串包含去重（父子同页只留更完整的表述） */
function mergeNames(primary: string[], extra: string[]): string[] {
  const names: string[] = []
  const add = (t: string) => {
    if (JUNK.test(t)) return
    if (names.some((n) => n === t || n.includes(t) || t.includes(n))) return
    names.push(t)
  }
  for (const t of primary) add(t)
  for (const t of extra) add(t)
  return names
}

async function main() {
  const entries: Entry[] = []

  for (const [pageId, cat] of PAGES) {
    const url = `${BASE}/page${pageId}`
    const html = await fetchHtml(url)
    const names = mergeNames(bigTitles(html), tabLabels(html))
    if (names.length === 0) {
      console.error(`[ytxvision] 页面 ${url} 未解析到产品名，跳过（结构可能已变化）`)
      continue
    }
    entries.push({
      title: `颖图电子·视觉产品:${cat}`,
      url,
      summary: `当前产品线: ${names.join('、')}。静态产品页,无发布时间,产品线若有变动以官网为准。`,
      source: '颖图电子官网 · 视觉产品',
    })
  }

  if (entries.length < 5) {
    throw new Error(`相关条目仅 ${entries.length} 条(<5),页面结构可能已变化`)
  }
  process.stdout.write(JSON.stringify(entries, null, 2) + '\n')
}

main().catch((err) => {
  console.error(`[ytxvision scraper] ${String(err?.stack ?? err)}`)
  process.exit(1)
})
