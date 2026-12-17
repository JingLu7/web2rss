#!/usr/bin/env tsx
/**
 * web2rss scraper: solarbe (https://www.solarbe.com/ → 新闻频道 news.solarbe.com)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器 + curl 验证):
 * - 入口 https://www.solarbe.com/ 为 Nuxt SSR 首页(静态 HTML 已含内容,非纯 JS
 *   渲染),真正的新闻列表在其子站 news.solarbe.com。
 * - 栏目列表页为**服务端渲染的静态 HTML**(curl 直接抓取即可,无需浏览器):
 *     https://news.solarbe.com/<channel>/  ,分页 "?page=N"(1..9),每页 10 条。
 *   列表区结构(左栏 .detail-left > .recommendTheme):
 *     <div class="recommendTheme-item">
 *       <a href="https://news.solarbe.com/202612/04/50040716.html" ...>
 *       <a class="title2 ellipsis1" target="_blank">标题</a>
 *       <span class="introduction3">来源：xxx </span>
 *       <span class="introduction3">发布时间：2026-12-04 14:21:47</span>
 *       <p class="content3 ellipsis2">摘要(可能带 (N字) 尾巴)</p>
 *       <div class="recommend-tags"> 标签(与关注点无关,不采集) </div>
 *     右栏为"精选推荐/供求/招标招聘"等侧栏,全部忽略(只解析 .title2 条目)。
 * - 无 JSON API(网络面板仅有广告/埋点类 XHR:wg.solarbe.com/Adv、st.solarbe.com/statsis),
 *   列表与分页均不走 XHR。
 * - 栏目选择(匹配"光伏电站/组件、新能源行业动态与政策趋势"):
 *     要闻 /yaowen/  政策 /zhengce/  市场 /shichang/  项目 /xiangmu/  技术 /technology/
 *   明确不用:供需/供求(company.solarbe.com、/buy/)、招聘(hsolar.com、"找
 *   工作/找工作")、商城、会展活动(telecast/tv)及右栏"精选推荐/研究咨询"
 *   软文位(标题多为"XX怎么选/可查/硬实力"等广告软文)。
 * - 文章 URL 已是绝对地址 https://news.solarbe.com/YYYYMM/DD/ID.html。
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch + 正则解析。
 *   1) 5 个栏目各取前 2 页(page=1,2),共 10 个请求,串行、间隔 400ms,
 *      正常浏览器 User-Agent,总请求 ≤15;
 *   2) 每个 .recommendTheme-item 块提取 href/title/来源/发布时间/摘要;
 *      时间 "YYYY-MM-DD HH:mm:ss" 规范为 "YYYY/M/D H:mm:ss";
 *   3) 过滤:先排除广告软文/商城/供求/招聘/展会/灌水词,再要求命中
 *      光伏新能源关键词(宁缺毋滥);按 url 去重;
 *   4) 按时间倒序,封顶 30 条,输出 JSON 数组到 stdout。
 *
 * 产出: ~20-30 条,pubDate 精确到秒,url 绝对地址;前 8 条附原文全文 content。
 * 请求预算: 列表 10 个 HTML 请求 + 原文 ≤8 个,共 ≤18,全部串行。
 */

type Entry = {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
  content?: string
}

const NEWS_BASE = 'https://news.solarbe.com'
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'

// 抓取栏目:行业动态(要闻/市场/项目)+ 政策 + 技术
const CHANNELS = ['yaowen', 'zhengce', 'shichang', 'xiangmu', 'technology']
const PAGES = 2 // 每栏目页数 (?page=1,2)

// 排除:广告软文/商城/供求/招聘/展会/灌水(对应用户不关注项)
const EXCLUDE =
  /广告|软文|招商|赞助|品牌推广|商城|店铺|求购|供应|报价|采购公告|中标公告|招标|招聘|诚聘|招聘岗位|求职|找工作|找企业|内推|雇主|展会|博览会|会议|论坛|亮相|赴展|观展|扫码|扫码获取|小程序|优惠券|促销|怎么选|选择指南|选型指南|哪家强|哪个品牌|品牌排名|可查|硬实力|见证.*实力|再下一城|解决方案哪家|一站式解决方案|方案详解.*品牌|点击购买|下单|免费领|领取|灌水|灌水帖|求助回复|沙发|沙发坐/

// 光伏新能源相关关键词(命中任一才保留)
const INCLUDE =
  /光伏|光储|光热|太阳能|新能源|风电|风力发电|储能|绿电|绿氢|氢|可再生能源|机制电价|电力市场|现货市场|中长期交易|分布式|户用|集中式|电站|并网|装机容量|装机|硅片|电池片|组件|逆变器|微逆|储能系统|钙钛矿|TOPCon|HJT|异质结|BC电池|光伏玻璃|支架|逆变器|光伏扶贫|整县|渔光|农光|水面光伏|漂浮光伏|大基地|沙戈荒|绿证|碳|双碳|碳达峰|碳中和|消纳|电价|电价|输配电|虚拟电厂|电网|配储|源网荷储|新型电力系统|风光/

// 站点 HTML 可能残留实体,先解码
const ENT: Record<string, string> = { quot: '"', amp: '&', lt: '<', gt: '>', apos: "'", nbsp: ' ' }
function decode(s: string, collapseWs = true): string {
  let out = String(s)
    .replace(/&#(\d+);/g, (_, n) => {
      const cp = Number(n)
      return Number.isFinite(cp) && cp > 0 && cp < 0x110000 ? String.fromCodePoint(cp) : ' '
    })
    .replace(/&([a-zA-Z]+);/g, (m, name) => ENT[name] ?? m)
  if (collapseWs) out = out.replace(/\s+/g, ' ').trim()
  return out
}

// "2026-12-04 14:21:47" → "2026/12/4 14:21:47"
function fmtDate(s: string | undefined): string | undefined {
  if (!s) return undefined
  const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/)
  if (!m) return undefined
  const [, y, mo, d, h, mi, se = '0'] = m
  return `${y}/${+mo}/${+d} ${+h}:${mi}:${se}`
}

async function fetchText(url: string): Promise<string> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
    headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' },
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`)
  return res.text()
}

function parsePage(html: string): Entry[] {
  const out: Entry[] = []
  // 只取每个 recommendTheme-item 块(title2 是主列表的专属类名,
  // 区分于侧栏"精选推荐"的 title3 与供求/招聘块)
  const blocks = html.split(/class="recommendTheme-item"/).slice(1)
  for (const b of blocks) {
    // 截到下一个主题块边界(下一块的图或右侧栏),防止吞掉过多内容
    const seg = b.slice(0, 4000)
    const hm = seg.match(/href="(https?:\/\/news\.solarbe\.com\/\d{6}\/\d{2}\/\d+\.html)"/)
    const tm = seg.match(/class="title2 ellipsis1"[^>]*>([^<]+)</)
    if (!hm || !tm) continue
    const sm = seg.match(/来源：([^<]+)</)
    const dm = seg.match(/发布时间：(\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?)/)
    const cm = seg.match(/class="content3 ellipsis2"[^>]*>([^<]+)</)
    const title = decode(tm[1])
    const url = hm[1]
    const source = sm ? decode(sm[1]) : undefined
    let summary = cm ? decode(cm[1]) : undefined
    if (summary) summary = summary.replace(/\（\d+字\)\s*$/, '').replace(/（\d+字）\s*$/, '')
    out.push({ title, url, pubDate: fmtDate(dm?.[1]), summary: summary || undefined, source })
  }
  return out
}

// ---- 原文正文提取(content:encoded)----
// 文章页 https://news.solarbe.com/YYYYMM/DD/ID.html 为静态 HTML,正文在裸
// <article> 标签内(实测 58 个 <p>),备选 <main> 与 id/class 含
// content|article|post|text|detail|entry 的容器。仅对列表前 8 条抓取:
// 串行、单条 15s 超时、间隔 600ms、阶段总预算 80s;每条截断 6000 字符,
// <200 字符视为失败留空;单条失败只跳过该条,绝不让整站失败。

// 这些标签整块丢弃(含标签内所有内容)
const DROP_TAGS = new Set(['script', 'style', 'nav', 'header', 'footer', 'aside', 'iframe', 'noscript', 'form', 'button'])
// 这些标签仅丢标签、保留内部文本(行内拼接)
const INLINE_TAGS = new Set(['span', 'a', 'strong', 'b', 'em', 'i', 'small', 'sub', 'sup', 'u', 'code', 'label'])
// 块级标签:其后补换行,形成段落分隔(br/hr 单独处理)
const BLOCK_TAGS = new Set([
  'p', 'div', 'section', 'article', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'ul', 'ol',
  'blockquote', 'table', 'tr', 'td', 'th', 'figure', 'figcaption', 'pre',
])

// 从 html 中截取 start 处的平衡元素片段。单次扫描,正确处理:
// 同名标签嵌套、自闭合标签、注释、CDATA/原始文本(script/style)。
function sliceElement(html: string, start: number, tagName: string): string {
  const lower = tagName.toLowerCase()
  let depth = 0
  let i = start
  const n = html.length
  outer: while (i < n) {
    const lt = html.indexOf('<', i)
    if (lt < 0) break
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4)
      i = end < 0 ? n : end + 3
      continue
    }
    const gt = html.indexOf('>', lt)
    if (gt < 0) break
    const tag = html.slice(lt + 1, gt)
    const m = tag.match(/^\/\s*([a-zA-Z][a-zA-Z0-9-]*)\s*$/)
    if (m) {
      if (m[1].toLowerCase() === lower && --depth === 0) return html.slice(start, gt + 1)
    } else {
      const tm = tag.match(/^([a-zA-Z][a-zA-Z0-9-]*)/)
      if (tm && tm[1].toLowerCase() === lower) {
        if (tag.trimEnd().endsWith('/')) continue // 自闭合不计深度
        depth++
      }
      // script/style 的原始文本里若出现 "</div>" 等会误判,先整体跳过其内容
      if (tm && /^(script|style)$/i.test(tm[1])) {
        const close = html.toLowerCase().indexOf(`</${tm[1].toLowerCase()}`, gt + 1)
        i = close < 0 ? n : close + 1
        continue
      }
    }
    i = gt + 1
  }
  return html.slice(start)
}

// 把片段 HTML 清洗为纯文本(段落保留、行内拼接、合并空白)
function htmlToText(html: string): string {
  let s = html
  // 注释整块删除
  s = s.replace(/<!--[\s\S]*?-->/g, ' ')
  // 丢弃块
  for (const tag of DROP_TAGS) {
    s = s.replace(new RegExp(`<${tag}(?=[\\s>/])[^>]*>[\\s\\S]*?</${tag}\\s*>`, 'gi'), ' ')
    s = s.replace(new RegExp(`<${tag}(?=[\\s>/])[^>]*/?>`, 'gi'), ' ')
  }
  // 块级/行内边界 → 换行标记
  s = s.replace(/<(br|hr)\s*\/?\s*>/gi, '\n')
  for (const tag of BLOCK_TAGS) {
    s = s.replace(new RegExp(`</?${tag}(?=[\\s>/])[^>]*>`, 'gi'), '\n')
  }
  for (const tag of INLINE_TAGS) {
    s = s.replace(new RegExp(`</?${tag}(?=[\\s>/])[^>]*>`, 'gi'), '')
  }
  // 其余未识别标签一律去壳保文本
  s = s.replace(/<[^>]+>/g, '')
  // 实体解码(不压缩空白,保留段落换行,后面统一清洗)
  s = decode(s, false)
  // 合并空白:多空格/空行压缩,连续换行压成空行,去首尾
  s = s
    .replace(/[ \t\u00A0]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{2,}/g, '\n\n')
    .trim()
  return s
}

// 从文章页 HTML 提取正文纯文本;<200 字符视为失败,返回 undefined
function extractArticleText(html: string): string | undefined {
  // 候选容器按优先级:裸 <article> → <main> → 常见正文容器
  const candidates: { tag: string; re: RegExp }[] = [
    { tag: 'article', re: /<article(?=[\s>])/i },
    { tag: 'main', re: /<main(?=[\s>])/i },
    {
      tag: 'div',
      re: /<div(?=[\s>])[^>]*(?:id|class)="[^"]*(?:content|article|post|text|detail|entry)[^"]*"[^>]*>/i,
    },
  ]
  for (const { tag, re } of candidates) {
    const m = re.exec(html)
    if (!m) continue
    const seg = sliceElement(html, m.index, tag)
    const text = htmlToText(seg)
    if (text.length >= 200) return text.slice(0, 6000)
  }
  return undefined
}

// 抓单条原文:15s 超时,失败/过短返回 undefined,绝不抛出
const CONTENT_BUDGET_MS = 80_000 // 原文抓取阶段总预算
async function fetchContent(e: Entry, deadline: number): Promise<void> {
  if (Date.now() > deadline) return // 阶段预算耗尽,后续条目直接留空
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 15_000)
  try {
    const res = await fetch(e.url, {
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' },
      signal: ctrl.signal,
    })
    if (!res.ok) {
      console.error(`warn: content HTTP ${res.status} for ${e.url}`)
      return
    }
    const text = extractArticleText(await res.text())
    if (text) e.content = text
    else console.error(`warn: content too short/empty for ${e.url}`)
  } catch (err) {
    console.error(`warn: content fetch failed for ${e.url}: ${(err as Error).message}`)
  } finally {
    clearTimeout(timer)
  }
}

function relevant(e: Entry): boolean {
  const text = `${e.title} ${e.source ?? ''} ${e.summary ?? ''}`
  if (EXCLUDE.test(text)) return false
  return INCLUDE.test(text)
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

let requestCount = 0
async function fetchChannelPage(ch: string, page: number): Promise<Entry[]> {
  requestCount++
  const url = page === 1 ? `${NEWS_BASE}/${ch}/` : `${NEWS_BASE}/${ch}/?page=${page}`
  const html = await fetchText(url)
  return parsePage(html)
}

async function main() {
  const seen = new Map<string, Entry>()
  for (const ch of CHANNELS) {
    for (let p = 1; p <= PAGES; p++) {
      try {
        for (const it of await fetchChannelPage(ch, p)) {
          if (!it.url || seen.has(it.url)) continue
          if (!relevant(it)) continue
          seen.set(it.url, it)
        }
      } catch (e) {
        console.error(`warn: channel ${ch} page ${p} failed: ${(e as Error).message}`)
      }
      if (p < PAGES) await sleep(400)
    }
    await sleep(400)
  }

  const entries = [...seen.values()]
  // "YYYY/M/D H:mm:ss" 同格式串按字典序即时间序
  entries.sort((a, b) => (b.pubDate ?? '').localeCompare(a.pubDate ?? ''))
  // 无时间的条目放最后
  entries.sort((a, b) => Number(!!b.pubDate) - Number(!!a.pubDate))
  const top = entries.slice(0, 30)

  if (top.length < 5) {
    console.error(`fail: 仅 ${top.length} 条通过过滤,不足 5 条(请求 ${requestCount} 次)`)
    process.exit(1)
  }

  // 原文全文:仅前 8 条,串行,间隔 ≥600ms,单条失败跳过,阶段预算 80s
  const contentDeadline = Date.now() + CONTENT_BUDGET_MS
  let contentOk = 0
  for (const e of top.slice(0, 8)) {
    await fetchContent(e, contentDeadline)
    if (e.content) contentOk++
    if (e !== top[7]) await sleep(600)
  }

  console.error(`info: 请求 ${requestCount} 次,产出 ${top.length} 条,全文 ${contentOk}/8 条`)
  console.log(JSON.stringify(top, null, 2))
}

main().catch((e) => {
  console.error(`fail: ${(e as Error).stack ?? e}`)
  process.exit(1)
})
