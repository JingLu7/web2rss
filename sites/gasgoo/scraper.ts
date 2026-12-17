#!/usr/bin/env tsx
/**
 * web2rss scraper: gasgoo (盖世汽车 https://www.gasgoo.com/)
 *
 * 原文全文(content:encoded)改造(2026-12-15):
 * - 对最终列表前 8 条,逐条 fetch 原文页(串行、间隔 ≥600ms、单条 15s 超时),
 *   提取纯文本写入 entry.content(≤6000 字符;<200 字符视为提取失败留空)。
 * - 正文提取逻辑在同目录 content.mjs(linkedom 解析 + 正则兜底)。
 * - 单条失败只跳过该条 content,绝不让整站失败;全站原文请求 ≤8 个。
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - https://www.gasgoo.com/ 307 重定向到 /robot/(盖世"具身智能"机器人门户:
 *   企业库/场景库/采购需求,属供需/商城类信息),真正的汽车资讯门户在
 *   https://auto.gasgoo.com/("盖世汽车资讯")。
 * - auto.gasgoo.com 首页为服务端渲染静态 HTML(article 链接形如
 *   https://auto.gasgoo.com/news/YYYYMM/<ID>C<栏目id>.shtml);bsk network
 *   未见列表/分页走 JSON-XHR(仅图片与统计埋点),列表为普通 HTML 翻页。
 * - 栏目映射(首页导航, /<slug>/C-<id>): 新能源=C-501 (/nev/),
 *   智能网联=C-601 (/smart-connected/), 新技术=C-409 (/new-tech/),
 *   行业=C-108, 车企=C-109, 供应链=C-103, 销量=C-110, 创投, 高端访谈。
 *   i.gasgoo.com(采购项目/配套企业库/社区)与 robot 门户场景库 = 商城/供需,不抓。
 * - 关键发现:站点提供官方 RSS — https://auto.gasgoo.com/Rss/Rss.html 列出各栏目
 *   feed: https://auto.gasgoo.com/Rss/ClassRss.aspx?ClassId=<栏目id>,
 *   每个 feed 含 100 条 <item>,字段齐全:id / upDate("YYYY-MM-DD HH:mm:ss") /
 *   title(CDATA) / link(CDATA,绝对 https) / description(CDATA 摘要),UTF-8,
 *   直接 fetch 解析即可,运行期无需浏览器。
 * - 取舍:C-409 新技术属泛科技 feed(实测 100 条中约一半是高校电池材料/化学等
 *   基础科研快讯,非"行业动态与落地案例"),按"宁缺毋滥"放弃该栏目,
 *   只抓两个与用户关注(新能源汽车、智能驾驶、车载视觉/机器视觉)直接对应的栏目。
 *
 * 抓取分支: A. 列表有结构化 feed(官方 RSS) → 直接 fetch feed 解析,运行期零浏览器。
 *   仅取与关注点直接匹配的两个栏目官方 feed(各 100 条):
 *     ClassId=501 新能源   —— 新能源汽车行业:整车/电池/充电/出海
 *     ClassId=601 智能网联 —— 智能驾驶(Robotaxi/端到端/激光雷达/毫米波)、
 *                             智能座舱、车载视觉/机器视觉相关传感器与方案
 *   不使用: robot 门户(供需/商城,排除项)、行业(C-108 泛新闻混召回/销量,相关性弱)、
 *   新技术(C-409 泛科研)、创投、高端访谈、i.gasgoo.com 采购/企业库(商城类)。
 *
 * 产出: 取最新 30 条(实测去重后 ≫5 条,满足 ≥5),pubDate 形如 "YYYY/M/D H:mm:ss"
 *   (取自 feed upDate),url 均为 https 绝对地址,summary 取 feed description。
 *   前 8 条另抓原文全文写入 content(纯文本 ≤6000 字符),供 gen-rss 写
 *   <content:encoded>;第 9 条及以后绝不抓原文(硬约束)。
 * 请求预算: 2 个 feed 请求 + 最多 8 个原文页请求,全部串行
 *   (feed 间隔 800ms,原文间隔 600ms),带普通 User-Agent。
 */

import { fetchArticleContent } from './content.mjs'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const TIMEOUT_MS = 20_000
const MAX_ITEMS = 30
/** 只为前 8 条抓原文全文(硬约束:绝不碰第 9 条及以后) */
const CONTENT_ITEMS = 8
/** 原文页请求间隔 ≥500ms,取 600ms 留余量 */
const CONTENT_GAP_MS = 600

const FEEDS: { classId: number; label: string }[] = [
  { classId: 501, label: '盖世汽车·新能源' },
  { classId: 601, label: '盖世汽车·智能网联' },
]

/** 仅用内置 fetch 抓取文本;4xx/5xx 或网络失败返回 null(不重试轰炸) */
async function fetchText(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Accept: 'application/rss+xml, application/xml, text/xml, text/html, */*',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: 'follow',
    })
    if (!res.ok) return null
    const buf = Buffer.from(await res.arrayBuffer())
    // 响应声明 utf-8(bsk network 实测 content-type: application/xml; charset=utf-8)
    return buf.toString('utf8')
  } catch {
    return null
  }
}

/** 解码 XML 实体(官方 feed 字段均为 CDATA,兜底解码常见实体) */
function decode(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .trim()
}

/** 提取 CDATA 或普通文本字段值 */
function field(item: string, name: string): string {
  const m = item.match(new RegExp(`<${name}>(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([\\s\\S]*?))</${name}>`))
  if (!m) return ''
  return decode(m[1] ?? m[2] ?? '')
}

/** 去掉 HTML 标签并压缩空白(description 可能混有 <p> 等) */
function stripHtml(s: string): string {
  return s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
}

/** "2026-12-04 09:44:12" → "2026/12/4 9:44:12"(gen-rss 接受的格式);解析失败返回 '' */
function toPubDate(s: string): string {
  const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/)
  if (!m) return ''
  const [, y, mo, d, h, mi, se = '0'] = m
  return `${y}/${+mo}/${+d} ${+h}:${mi}:${se}`
}

interface Entry {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
  /** 原文全文纯文本(≤6000 字符),仅前 CONTENT_ITEMS 条;提取失败缺省 */
  content?: string
  /** 内部排序键(gasgoo 时区 +08:00),输出前删除 */
  _ts?: number
}

function parseItem(item: string, source: string): Entry | null {
  const title = field(item, 'title')
  const link = field(item, 'link')
  if (!title || !/^https?:\/\/\S+\.shtml$/i.test(link)) return null
  const upDate = field(item, 'upDate')
  const description = stripHtml(field(item, 'description'))
  const entry: Entry = { title, url: link, source }
  const pub = toPubDate(upDate)
  if (pub) entry.pubDate = pub
  if (description) entry.summary = description.slice(0, 400)
  entry._ts = (upDate && Date.parse(upDate.replace(' ', 'T') + '+08:00')) || 0
  return entry
}

async function scrapeFeed(src: { classId: number; label: string }): Promise<Entry[]> {
  const url = `https://auto.gasgoo.com/Rss/ClassRss.aspx?ClassId=${src.classId}`
  const xml = await fetchText(url)
  if (!xml) {
    console.error(`gasgoo: feed ClassId=${src.classId} 抓取失败,跳过`)
    return []
  }
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => m[1])
  const out: Entry[] = []
  for (const it of items) {
    const e = parseItem(it, src.label)
    if (e) out.push(e)
  }
  console.error(`gasgoo: ClassId=${src.classId} 解析 ${out.length}/${items.length} 条`)
  return out
}

async function main() {
  const entries: Entry[] = []
  // 串行抓取 2 个 feed(克制请求,间隔 800ms)
  for (let i = 0; i < FEEDS.length; i++) {
    entries.push(...(await scrapeFeed(FEEDS[i])))
    if (i < FEEDS.length - 1) await new Promise((r) => setTimeout(r, 800))
  }
  // 按 url 去重(同一稿件可能跨栏目发布),按 time 最新优先,取前 MAX_ITEMS 条
  const seen = new Set<string>()
  const unique: Entry[] = []
  for (const e of entries) {
    if (seen.has(e.url)) continue
    seen.add(e.url)
    unique.push(e)
  }
  unique.sort((a, b) => (b._ts || 0) - (a._ts || 0))
  const result = unique.slice(0, MAX_ITEMS)
  for (const e of result) delete e._ts // 内部键,不输出
  if (result.length < 5) {
    console.error(`gasgoo: 条目不足(${result.length} < 5),视为失败`)
    process.exit(1)
  }
  // 只为前 8 条抓原文全文;串行、间隔 600ms,单条失败跳过不影响整站
  const withContent = await fetchContents(result.slice(0, CONTENT_ITEMS))
  console.error(`gasgoo: 前 ${Math.min(CONTENT_ITEMS, result.length)} 条抓到全文 ${withContent} 条`)
  console.log(JSON.stringify(result, null, 2))
}

/** 逐条抓原文正文写入 content;返回成功条数。任何单条失败只跳过该条 */
async function fetchContents(targets: Entry[]): Promise<number> {
  let ok = 0
  for (let i = 0; i < targets.length; i++) {
    try {
      const text = await fetchArticleContent(targets[i].url)
      if (text && text.length >= 200) {
        targets[i].content = text
        ok++
      }
    } catch {
      // 单条异常跳过,继续下一条
    }
    if (i < targets.length - 1) await new Promise((r) => setTimeout(r, CONTENT_GAP_MS))
  }
  return ok
}

main().catch((e) => {
  console.error(`gasgoo: 抓取异常: ${e?.message ?? e}`)
  process.exit(1)
})
