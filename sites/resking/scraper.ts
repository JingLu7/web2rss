#!/usr/bin/env tsx
/**
 * web2rss scraper: resking (东莞锐星视觉, https://www.resking.com.cn/)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk 真实浏览器 + curl 静态验证):
 * - 纯静态 HTML 站点(nginx 直接发文件),无 JSON API / XHR 列表接口
 *   (bsk network 仅见静态资源与百度系跟踪脚本) → 不用分支 A/C,直接 fetch 静态 HTML。
 * - 「新闻资讯」下三个子栏目(均为站内 .html 页面,非整站统一列表):
 *   * News.html  公司新闻:条目数据内嵌 js/news.js 的 JS 数组,内容全部是
 *     节日祝福/公众号上线/放假通知等公司 PR 稿 → 属「广告软文」,排除;
 *   * ExNews.html 展会动态:列表区为空,且无对应数据源 JS(探测均 404),
 *     当前无任何条目,不抓;
 *   * SharedKnow.html 知识分享:11 篇光学/镜头技术文章**直接写在静态 HTML**
 *     (knowledge-card 卡片),全部是镜头参数解析(MTF/光圈/像差/景深/工作距离/
 *     倍率/NA/CCD 尺寸/远心镜头/畸变等) → 与「光源与光学:视觉光源/工业相机/
 *     镜头产品与行业技术动态」中的「镜头产品与行业技术动态」最匹配 ✓
 * - 卡片结构(SharedKnow.html):
 *     <a href="Knowledge/MTF.html" class="knowledge-card">
 *       <div class="knowledge-image"><img ...></div>
 *       <div class="knowledge-content">
 *         <h3>MTF（调制传递函数）解析</h3>
 *         <p>解析镜头成像质量关键参数...(尾部 "...")</p>
 *         <div class="knowledge-meta"><span>2025-5</span></div>
 *       </div>
 *     </a>
 *   日期仅精确到月(详情页亦只有「更新时间：2025年5月」)→ pubDate 取当月 1 日。
 * - 商城/产品页(ProductCenter.html 等)、下载中心、招聘等不在知识分享列表内;
 *   仍做防御性关键词过滤,防栏目改版混入无关内容。
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch SharedKnow.html + 正则解析卡片,
 *   输出 JSON 数组到 stdout。仅用 Node 内置 fetch(全局) + 字符串处理。
 *
 * 运行方式: npx tsx sites/resking/scraper.ts   (stdout = JSON 数组)
 *   总请求: 1 个列表页(无分页,单页 11 条)。远 < 15。
 */

const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const LIST_URL = 'https://www.resking.com.cn/SharedKnow.html'
const BASE = 'https://www.resking.com.cn'
const SOURCE = '锐星视觉·知识分享'
const MIN_ITEMS = 5

type Entry = { title: string; url: string; pubDate?: string; summary?: string; source?: string }

const decodeEntities = (s: string) =>
  s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()

/** "2025-5" / "2025-5-12" / "2025年5月" → "YYYY/M/D H:mm:ss"(无日/时分则补 1 日 0 点) */
const cleanDate = (d: string): string | undefined => {
  const m = d.replace(/年/g, '-').replace(/月/g, '-').replace(/日/g, '-').match(/^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?$/)
  if (!m) return undefined
  return `${m[1]}/${+m[2]}/${+(m[3] ?? 1)} 00:00:00`
}

/** 防御性过滤:丢弃与关注点无关或属于排除栏目的条目 */
function isRelevant(e: Entry): boolean {
  const t = e.title + ' ' + (e.summary ?? '')
  if (/招聘|诚聘|岗位|简历|实习|offer|纳士/i.test(t)) return false
  if (/商城|购物车|促销|优惠券|秒杀|代金券|折扣价|包邮/i.test(t)) return false
  if (/^广告$|赞助|软文/i.test(t)) return false
  if (!/^https:\/\/www\.resking\.com\.cn\/Knowledge\/[^/]+\.html$/.test(e.url)) return false
  return true
}

/** 从 SharedKnow.html 静态 HTML 解析知识分享卡片 */
function parseList(html: string): Entry[] {
  const entries: Entry[] = []
  // 限定在知识分享容器内,避免误取页脚等链接
  const start = html.indexOf('knowledge-grid')
  const end = html.indexOf('knowledge-grid', start + 1) // 不存在 → -1,则取到 script
  const seg = html.slice(start === -1 ? 0 : start, end === -1 ? html.indexOf('<script', start) : end)

  const cardRe = /<a\s+href="([^"]+)"\s+class="knowledge-card">([\s\S]*?)<\/a>/g
  let m: RegExpExecArray | null
  while ((m = cardRe.exec(seg)) !== null) {
    const href = m[1]
    const body = m[2]
    const titleM = body.match(/<h3>([\s\S]*?)<\/h3>/)
    const summM = body.match(/<p>([\s\S]*?)<\/p>/)
    const dateM = body.match(/knowledge-meta">[\s\S]*?<span>([^<]+)<\/span>/)
    const title = titleM ? decodeEntities(titleM[1]) : ''
    if (!title) continue
    const entry: Entry = {
      title,
      url: href.startsWith('http') ? href : `${BASE}/${href.replace(/^\//, '')}`,
      pubDate: dateM ? cleanDate(dateM[1]) : undefined,
      source: SOURCE,
    }
    const summary = summM ? decodeEntities(summM[1]).replace(/(…|\.{2,})$/u, '') : undefined
    if (summary) entry.summary = summary
    entries.push(entry)
  }
  return entries
}

async function main(): Promise<void> {
  const res = await fetch(LIST_URL, {
    headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'zh-CN,zh;q=0.9' },
    signal: AbortSignal.timeout(30_000),
  })
  if (!res.ok) {
    console.error(`resking: 抓取 ${LIST_URL} 失败: HTTP ${res.status}`)
    process.exit(1)
  }
  const html = await res.text()

  const out = parseList(html).filter(isRelevant)
  // 去重(按 url)
  const seen = new Set<string>()
  const items = out.filter((e) => (seen.has(e.url) ? false : (seen.add(e.url), true)))

  if (items.length < MIN_ITEMS) {
    console.error(`resking: 条目不足(${items.length} < ${MIN_ITEMS}),页面结构可能已变化`)
    process.exit(1)
  }
  process.stdout.write(JSON.stringify(items, null, 2))
}

main().catch((err) => {
  console.error(`resking: 抓取失败: ${(err as Error).stack ?? err}`)
  process.exit(1)
})
