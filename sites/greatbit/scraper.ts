#!/usr/bin/env tsx
/**
 * web2rss scraper: greatbit (苏州冠比特 GREAT-BIT, http://www.great-bit.com/)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk 真实浏览器 + curl 复核):
 * - 老式 ASP.NET WebForms 站点(.aspx),整页静态 HTML 直出 UTF-8,无 JS 渲染、
 *   无 XHR/JSON API(网络请求全是照片图片 + jQuery 静态资源)。
 * - 用户关注「光源与光学:机器视觉光源产品与行业技术动态」。站内无商城/招聘/灌水
 *   栏目(排除项不成立);两个相关入口:
 *   1) 新闻动态 news.aspx:服务端总列表直出全部 4 篇,每条带
 *      新闻分类(企业动态/行业动态/技术知识)+ 发布时间(2020年1月10日 格式)
 *      + 摘要 span.short,全部是机器视觉光源主题文章。
 *      注意:子栏目页 news.aspx?id=47/48/58 均显示「网站数据更新中,敬请期待!」
 *      (数据被清空),不可用,只抓 news.aspx 总列表。
 *   2) 产品中心→光源 Products.aspx?id=78:机器视觉光源全系产品(RX/CF/FC/F/PCX2/
 *      CX2-PG/CA/C/L4/L/R(高低角) 等 12 条/页,共 3 页 25 条,products_view.aspx?id=N)。
 *      分页是 AspNetPager 的 __doPostBack 整页表单提交:第 1 页 GET,第 2/3 页需
 *      POST 上一回响应里的 __VIEWSTATE/__VIEWSTATEGENERATOR,
 *      __EVENTTARGET=AspNetPager1, __EVENTARGUMENT=页码(已实测连通)。
 * - 产品卡片在列表页无发布日期;新闻有日期。
 *
 * 抓取分支: B. 静态 HTML 直出 → fetch + 正则解析(运行期不需要浏览器)。
 *   请求序列(共 4 个,全部带常规 UA,顺序执行):
 *     1) GET  news.aspx                 → 4 条新闻(新→旧)
 *     2) GET  Products.aspx?id=78(页1)  → 12 条光源产品
 *     3) POST Products.aspx?id=78(页2)  → 10 条
 *     4) POST Products.aspx?id=78(页3)  →  3 条
 * 全流程请求预算: 4(列表) + 8(前 8 条原文, 辅助模块 ./content.mjs) = 12 个, 串行。
 *
 * 全文补充(2026-12 增): 对列表产出「前 8 条」(一条不多)逐条抓原文正文,
 *   news_view 页正文在 <span class="newscontent">, products_view 页在
 *   <div class="productsdetails">(多为图片,纯文本常 <200 字 → 该条留空 content, 如实)。
 *   实现见 ./content.mjs: 纯文本化, 每条 ≤6000 字符, 单条失败不影响整体。
 *
 * 运行方式: npx tsx sites/greatbit/scraper.ts   (stdout = JSON 数组)
 */

import { attachContent } from './content.mjs'

const BASE = 'http://www.great-bit.com'
const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const SOURCE = '冠比特 GREAT-BIT'

type Entry = { title: string; url: string; pubDate?: string; summary?: string; source?: string; content?: string }

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms))

const fetchText = async (url: string, init?: RequestInit): Promise<string> => {
  const res = await fetch(url, {
    ...init,
    headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9', ...(init?.headers ?? {}) },
    redirect: 'follow',
    signal: AbortSignal.timeout(30_000),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`)
  return res.text()
}

const decodeEntities = (s: string) =>
  s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()

/** 新闻「2020年1月10日」→ "2020/1/10 00:00:00" */
const cleanCnDate = (y: string, m: string, d: string): string =>
  `${y}/${Number(m)}/${Number(d)} 00:00:00`

/** 解析 news.aspx 总列表:div.newslist 块(标题/摘要/发布时间) */
function parseNews(html: string): Entry[] {
  const out: Entry[] = []
  const re =
    /<div class="newslistleft"><a href="(news_view\.aspx\?id=\d+)" title="([^"]+)"[\s\S]*?<span class="short">([\s\S]*?)<\/span>[\s\S]*?发布时间：\s*(\d{4})年(\d{1,2})月(\d{1,2})日/g
  let m: RegExpExecArray | null
  while ((m = re.exec(html)) !== null) {
    const [, href, title, summary, y, mo, d] = m
    out.push({
      title: decodeEntities(title),
      url: `${BASE}/${href}`,
      summary: decodeEntities(summary).slice(0, 800),
      pubDate: cleanCnDate(y, mo, d),
      source: `${SOURCE}·新闻动态`,
    })
  }
  return out
}

/** 解析 Products.aspx?id=78 页内 25 条光源产品卡片 */
function parseProducts(html: string): Entry[] {
  const out: Entry[] = []
  const re = /<div class="productslist">[\s\S]*?<a href="(products_view\.aspx\?id=\d+)" class="imgs" title="([^"]+)"/g
  let m: RegExpExecArray | null
  while ((m = re.exec(html)) !== null) {
    const [, href, title] = m
    out.push({
      title: decodeEntities(title),
      url: `${BASE}/${href}`,
      source: `${SOURCE}·光源产品`,
    })
  }
  return out
}

const hidden = (html: string, name: string): string => {
  const m = html.match(new RegExp(`<input type="hidden" name="${name}"[^>]*value="([^"]*)"`, 'i'))
  return m ? m[1] : ''
}

/** POST 触发 AspNetPager postback 取第 pageN 页 */
async function fetchProductPage(prevHtml: string, pageN: number): Promise<string> {
  const body = new URLSearchParams({
    __VIEWSTATE: hidden(prevHtml, '__VIEWSTATE'),
    __VIEWSTATEGENERATOR: hidden(prevHtml, '__VIEWSTATEGENERATOR'),
    __EVENTTARGET: 'AspNetPager1',
    __EVENTARGUMENT: String(pageN),
  })
  if (!body.get('__VIEWSTATE')) throw new Error('未找到 __VIEWSTATE,分页 postback 不可用')
  return fetchText(`${BASE}/Products.aspx?id=78`, {
    method: 'POST',
    body,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: `${BASE}/Products.aspx?id=78` },
  })
}

/** 防御性过滤:丢弃排除项(广告软文/商城/招聘/灌水);该站无此类栏目,仅做关键词兜底 */
const isRelevant = (e: Entry): boolean => {
  const t = e.title
  if (/招聘|诚聘|岗位|简历|实习/i.test(t)) return false
  if (/商城|购物车|促销|优惠券|秒杀|折扣价|代金券/i.test(t)) return false
  if (/灌水|广告$|^广告/i.test(t)) return false
  if (!/^https?:\/\/www\.great-bit\.com\/(news_view\.aspx\?id=\d+|products_view\.aspx\?id=\d+)$/.test(e.url)) return false
  return true
}

async function main(): Promise<void> {
  const all: Entry[] = []

  // 1) 新闻总列表(该站新闻全量,4 条,新→旧)
  const newsHtml = await fetchText(`${BASE}/news.aspx`)
  all.push(...parseNews(newsHtml))
  await delay(1000)

  // 2) 光源产品列表 3 页(页1 GET,页2/3 postback)
  let prevHtml = await fetchText(`${BASE}/Products.aspx?id=78`)
  all.push(...parseProducts(prevHtml))
  await delay(1000)
  for (const pageN of [2, 3]) {
    prevHtml = await fetchProductPage(prevHtml, pageN)
    all.push(...parseProducts(prevHtml))
    await delay(1000)
  }

  // 去重(按 url)+ 相关性过滤,保持新→旧顺序
  const seen = new Set<string>()
  const out: Entry[] = []
  for (const e of all) {
    if (seen.has(e.url)) continue
    seen.add(e.url)
    if (!isRelevant(e)) continue
    out.push(e)
  }

  // 全文补充: 仅前 8 条(一条不多), 见 ./content.mjs
  await attachContent(out)

  if (out.length < 5) {
    console.error(`greatbit: 条目不足(${out.length} < 5),站点结构可能已变化`)
    process.exit(1)
  }
  process.stdout.write(JSON.stringify(out, null, 2))
}

main().catch((err) => {
  console.error(`greatbit: 抓取失败: ${(err as Error).stack ?? err}`)
  process.exit(1)
})
