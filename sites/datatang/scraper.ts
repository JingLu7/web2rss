#!/usr/bin/env tsx
/**
 * web2rss scraper: datatang (数据堂)
 * 栏目: 新闻中心 (https://www.datatang.com/news)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - www.datatang.com 是「数据堂」(Datatang, AI 训练数据服务企业) 官网,
 *   Nuxt 3 (Vue) SSR 架构。顶部导航: 训练数据集 / 数据定制服务 /
 *   行业解决方案 / 数据平台 / 关于我们。
 * - 与用户关注「AI训练数据服务:数据标注、视觉数据标注行业的产品发布、
 *   行业动态与案例」最匹配的是「新闻中心」(/news, 页脚「关于我们」下的
 *   新闻中心): 数据堂官方新闻流, 覆盖数据标注/数据采集/具身智能/
 *   视觉数据集的产品发布、行业动态(标准研制、行业会议、专访)与案例
 *   分享, 每页 9 条, 共约 41 页 / 366 篇(sitemap.xml 可佐证)。
 *   明确不用: 商城/数据集售卖页(数据集商城属「商城」排除项)、
 *   「人才招募」(/join-us)招聘页、「数据竞赛」/ 活动落地页。
 * - 列表页为**服务端渲染**: 裸 curl https://www.datatang.com/news
 *   (无 JS 执行) 即返回 9 条完整 news-item 块(href=/news/<id>、
 *   news-item-time="YYYY-MM-DD"、news-item-title)。SSR 不识别任何
 *   分页 query/path 变体(?page=2、/news/page/2 等一律仍返回第 1 页);
 *   JS 里虽存在 getNewsList → GET /api/news/en/list?page=&limit=,
 *   但公网直接调用恒返回 {code:0, list:[], totalCount:0}(内部 CMS
 *   接口, 不可用)。故分页不可达 → 只取 SSR 第 1 页最新 9 条。
 * - 详情页 /news/<id> 同为 SSR: 正文容器 <div class="news-detail-content">
 *   (depth 匹配可精确定位), 头部含「发布时间：YYYY-MM-DD」;
 *   可从中抽取正文前段作为 summary。
 *
 * 抓取分支: B. 静态/服务端渲染 HTML 含列表 → fetch + 正则解析。
 *   1) GET 列表页 /news(常规 UA, 15s 超时, 失败重试 1 次);
 *   2) 正则解析 news-item 块: href="/news/<id>" / news-item-time /
 *      news-item-title(HTML 实体反转义); 相对路径补全为绝对 URL;
 *   3) 对去重后的 ≤9 条逐条 GET 详情页(串行, 页间 400ms 间隔,
 *      15s 超时, 失败重试 1 次), div-depth 匹配截取
 *      news-detail-content 容器, 去标签/实体后取前 300 字作 summary,
 *      并从「发布时间：」兜底解析 pubDate(仅列表无日期时);
 *   4) 相关性过滤(宁缺毋滥): 命中招聘(/人才|招聘|校招|社招|内推|实习/)
 *      即丢(新闻中心基本不涉, 防御性保留); 白名单(数据|标注|AI|
 *      人工智能|大模型|具身|视觉|智能|机器|采集|行业|发布|案例|模型|
 *      平台|设备|标准|Workshop|ML|SLM)须命中;
 *   5) 日期 "YYYY-MM-DD" → "YYYY/M/D 00:00:00"(仅日期, 不伪造时刻);
 *   6) 按 url 去重, 至多 12 条, 输出 JSON 数组到 stdout:
 *      {title, url, pubDate?, summary?, source?}; 不足 5 条则 exit 1。
 *
 * 产出: ≤12 条(≥5 条, 不足则 exit 1)。
 * 请求预算: 1(列表) + ≤9(详情) = ≤10 个, 远小于 ~15 上限, 串行无并发。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const BASE = 'https://www.datatang.com'
const LIST_URL = `${BASE}/news`
const TIMEOUT_MS = 15_000
const DETAIL_DELAY_MS = 400
const MAX_SUMMARY_LEN = 300
const MAX_ITEMS = 12
const MIN_ITEMS = 5

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function getHtml(url: string, referer?: string): Promise<string | null> {
  for (let i = 0; i < 2; i++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          ...(referer ? { Referer: referer } : {}),
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'follow',
      })
      if (!res.ok) break
      return Buffer.from(await res.arrayBuffer()).toString('utf8')
    } catch {
      if (i === 0) await sleep(1000)
    }
  }
  return null
}

/** 反转义常见 HTML 实体并压平空白 */
function unescape(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
}

function cleanText(s: string): string {
  return unescape(s.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim()
}

interface Item {
  id: string
  title: string
  url: string
  date: string | null // "YYYY-MM-DD" (来自列表)
}

/** 从列表页解析 news-item 块(NSSR 结构: a → img div → content div(time/title)) */
function parseList(html: string): Item[] {
  const out: Item[] = []
  // 以每条 <div class="news-item"> 为切片起点, 取到下一块或分页区为止
  const blocks = html.split('<div class="news-item">').slice(1)
  for (const b of blocks) {
    const end = b.slice(0, b.indexOf('class="pagination"'))
    const href = /href="\/news\/(\d+)"/.exec(end)
    if (!href) continue
    const time = /class="news-item-time">([\d]{4}-[\d]{1,2}-[\d]{1,2})</.exec(end)
    const title = /class="news-item-title">([\s\S]*?)<\/div>/.exec(end)
    if (!title) continue
    const cleanTitle = cleanText(title[1])
    if (!cleanTitle) continue
    out.push({
      id: href[1],
      title: cleanTitle,
      url: `${BASE}/news/${href[1]}`,
      date: time ? time[1] : null,
    })
  }
  return out
}

/** 按 div depth 精确截取 <div class="news-detail-content"> 容器内容 */
function extractDetailBody(html: string): string {
  const startMark = '<div class="news-detail-content">'
  const start = html.indexOf(startMark)
  if (start < 0) return ''
  let depth = 0
  let end = -1
  const re = /<div\b[^>]*>|<\/div>/g
  re.lastIndex = start
  let m: RegExpExecArray | null
  while ((m = re.exec(html))) {
    if (m[0].startsWith('</')) {
      depth -= 1
      if (depth === 0) {
        end = m.index
        break
      }
    } else {
      depth += 1
    }
  }
  if (end < 0) return ''
  return html.slice(start + startMark.length, end)
}

/** 详情正文 → summary(前 MAX_SUMMARY_LEN 字) */
function toSummary(bodyHtml: string): string {
  let s = cleanText(bodyHtml)
  // 去掉常见结尾营销引导语, 保持信息性
  if (s.length > MAX_SUMMARY_LEN) s = s.slice(0, MAX_SUMMARY_LEN).replace(/[\s,，。;；:：!！?？]+$/, '')
  return s
}

/** "YYYY-MM-DD" → "YYYY/M/D 00:00:00"(仅日期, 不伪造时刻) */
function parseDate(raw: string | null): string | undefined {
  if (!raw) return undefined
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(raw.trim())
  if (!m) return undefined
  const y = +m[1]
  const mo = +m[2]
  const d = +m[3]
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return undefined
  return `${y}/${mo}/${d} 00:00:00`
}

/** 硬性排除: 招聘/广告软文/商城类(防御性, 新闻中心一般不涉) */
const EXCLUDE_RE =
  /(招聘|招人|人才招募|校招|社招|内推|实习|岗位|简历|薪资|商城|购物车|促销|秒杀|抢购|下单|扫码|购买|优惠券|直播预告|赞助|冠名|广告|软文)/

/** 相关性白名单: AI 训练数据/数据标注/视觉行业(标题判定, 宁缺毋滥) */
const INCLUDE_RE =
  /(数据|标注|AI|人工智能|大模型|具身|视觉|智能|机器|采集|行业|发布|案例|模型|平台|设备|标准|Workshop|MLC|SLM|灵巧手|机器人|多模态|数据集)/

function isRelevant(e: Item): boolean {
  if (EXCLUDE_RE.test(e.title)) return false
  return INCLUDE_RE.test(e.title)
}

async function main(): Promise<void> {
  // 1. 列表页(SSR 第 1 页)
  const listHtml = await getHtml(LIST_URL)
  if (!listHtml) {
    console.error('[datatang] 列表页抓取失败')
    process.exit(1)
  }
  let items = parseList(listHtml)
  if (items.length === 0) {
    console.error('[datatang] 列表页解析出 0 条, 结构可能已变化')
    process.exit(1)
  }
  console.error(`[datatang] 列表页解析出 ${items.length} 条`)

  // 去重(保序)
  const seen = new Set<string>()
  const unique: Item[] = []
  for (const it of items) {
    if (seen.has(it.url)) continue
    seen.add(it.url)
    if (!isRelevant(it)) continue
    unique.push(it)
  }

  // 2. 详情页 → summary / 日期兜底(串行, 克制请求)
  for (let i = 0; i < unique.length; i++) {
    const it = unique[i]
    const html = await getHtml(it.url, LIST_URL)
    if (html) {
      const body = extractDetailBody(html)
      const summary = toSummary(body)
      if (summary.length >= 8) (it as Item & { summary?: string }).summary = summary
      if (!it.date) {
        const m = /发布时间：(\d{4}-\d{1,2}-\d{1,2})/.exec(html)
        if (m) it.date = m[1]
      }
    } else {
      console.error(`[datatang] 详情 ${it.url} 抓取失败, 保留无 summary 条目`)
    }
    if (i < unique.length - 1) await sleep(DETAIL_DELAY_MS)
  }

  // 3. 组装输出(列表已按时间倒序)
  const result: { title: string; url: string; pubDate?: string; summary?: string; source?: string }[] = []
  for (const it of unique.slice(0, MAX_ITEMS)) {
    const item: { title: string; url: string; pubDate?: string; summary?: string; source?: string } = {
      title: it.title,
      url: it.url,
    }
    const pub = parseDate(it.date)
    if (pub) item.pubDate = pub
    const sum = (it as Item & { summary?: string }).summary
    if (sum) item.summary = sum
    item.source = '数据堂'
    result.push(item)
  }

  if (result.length < MIN_ITEMS) {
    console.error(`[datatang] 相关条目不足 (${result.length} < ${MIN_ITEMS}), 拒绝产出`)
    process.exit(1)
  }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
}

// 仅使用 Node 内置模块(fetch/Buffer 等), 无需 npm 安装第三方依赖
main().catch((e: unknown) => {
  console.error('[datatang] 抓取异常:', e instanceof Error ? e.message : String(e))
  process.exit(1)
})
