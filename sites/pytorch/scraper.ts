#!/usr/bin/env tsx
/**
 * web2rss scraper: pytorch (https://www.pytorch.org/ — PyTorch 基金会官网)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - pytorch.org 为 WordPress(Salient 主题)站点,Blog 列表为**服务端渲染静态
 *   HTML**:浏览器 network 面板未见列表类 XHR/JSON API;wp-json REST API
 *   (wp/v2/posts)返回 404 rest_no_route,不可用。curl 裸 fetch(仅 UA)即可拿到
 *   完整列表 HTML,无需 headless 浏览器。
 * - 列表页: https://pytorch.org/blog/ 每页 20 条 <article>;
 *   分页: /blog/page/2/、/blog/page/3/(rel="next"),静态可翻。
 *   每条目结构:
 *     <article id="post-N" class="... pt_project-deepspeed pt_project-pytorch ...">
 *       ... <a class="entire-meta-link" href="URL"><span class="screen-reader-text">TITLE</span></a>
 *       ... <span class="meta-category"><a class="blog" href="https://pytorch.org/blog/category/blog/">Blog</a></span>
 *       ... <h3 class="title"><a href="URL">TITLE</a></h3>
 *       ... <div class="excerpt">摘要…</div>
 *       ... <div class="grav-wrap">…<a rel="author">作者</a><span>December 4, 2026</span></div>
 *   category 只有三个: Blog(技术博客)、Announcements(公告/公关)、Ambassador Post(大使社区)。
 * - 辅助源: WordPress RSS feed https://pytorch.org/feed/ (10 条,含精确
 *   pubDate(RFC822 UTC)与完整 description),用于给最新条目补准时间。
 * - 与关注点「深度学习框架与视觉模型算法:PyTorch视觉/CV模型动态、教程与研究进展」
 *   最匹配的栏目即 **Blog**(/blog/,框架动态/研究进展)以及其中与视觉/CV/
 *   机器人感知、媒体编解码相关的条目(如 TorchCodec、ExecuTorch 机器人策略、
 *   ExecuTorch 边缘部署等)。
 * - 明确不用: Announcements 中的 PR/公关(会员加入、获奖、大使、会议日程、
 *   CFP、Meetup/Conference 回顾)、Ambassador Post 社区灌水——均属「广告软文/灌水」
 *   范畴,负向关键词过滤丢弃。
 * - 文章页正文(2026-12 观察):WordPress+Salient 主题,正文在
 *     <div class="post-content"> → <div class="content-inner"> … <!--/post-content-->
 *   开头常带 <section class="pt-post-projects"> "Featured projects" 推广块需剔除。
 *   由同目录 content.mjs 提取纯文本(无第三方依赖)。
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch + 解析(正则,运行期不需要浏览器)。
 *   1) 串行 fetch /blog/ 与 /blog/page/2/ 两页静态 HTML,各取 20 条;
 *   2) fetch /feed/ RSS(10 条)建 url→{pubDate, description} 映射,按 URL
 *      合并,补精确发布时间与更完整摘要;
 *   3) 过滤: 负向词(PR/会议/活动/会员/颁奖/大使/SIG/hackathon 回顾)命中丢弃;
 *      正向词(框架/编译器/kernel/训练/推理/边缘/视觉/CV/机器人/开源模型等)
 *      不命中且 category 为 Announcements/Ambassador Post 的再丢弃;宁可少取;
 *   4) 按发布时间倒序、按 URL 去重;
 *   5) 对**排序后前 8 条**逐条 fetch 原文页(串行,单条 15s 超时,间隔 ≥500ms),
 *      用 content.mjs 提取正文纯文本,截断 6000 字符写入 content 字段;
 *      <200 字符视为提取失败,该条留空 content;单条失败(超时/非 2xx/为空)
 *      跳过该条 content,绝不让整站失败。
 *
 * 产出: 约 18~25 条,pubDate 形如 "YYYY/M/D H:mm:ss"(feed 提供的精确到秒,
 *        UTC→+0800;仅列表页日期的条目时间为 00:00:00),url 均为绝对地址。
 *        前 8 条含 content 全文字段(纯文本,≤6000 字符)。
 * 请求预算: 3(两页 HTML + 1 feed)+ 8(前 8 条原文,串行)= 11 ≤ 15,
 *           带正常 User-Agent,不并发。
 * 仅使用 Node 内置模块(fetch/AbortSignal)与本地 content.mjs,无第三方依赖。
 */

import { extractBody } from './content.mjs'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const BLOG_PAGES = [
  'https://pytorch.org/blog/',
  'https://pytorch.org/blog/page/2/',
]
const FEED_URL = 'https://pytorch.org/feed/'
const TIMEOUT_MS = 25_000
const CONTENT_TIMEOUT_MS = 15_000
const CONTENT_MAX_ITEMS = 8
const CONTENT_MAX_CHARS = 6000
const CONTENT_MIN_CHARS = 200
const CONTENT_GAP_MS = 600
const MIN_ITEMS = 5
const SOURCE = 'PyTorch 官网 Blog (pytorch.org)'

type Entry = {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
  content?: string
}

type RawArticle = {
  title: string
  url: string
  dateText: string
  category: string
  excerpt: string
  epoch: number
}

function decodeEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
}

function tidy(s: string): string {
  return decodeEntities(s).replace(/\s+/g, ' ').trim()
}

/** 内置 fetch 文本;失败退避重试 1 次,仍失败返回 null */
async function fetchText(url: string): Promise<string | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.9' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'follow',
      })
      if (!res.ok) return null
      return await res.text()
    } catch {
      if (attempt === 0) await new Promise((r) => setTimeout(r, 2000))
    }
  }
  return null
}

const MONTHS: Record<string, number> = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
}

/** "December 4, 2026" → epoch ms(本地日历日 00:00,UTC 换算)或 NaN */
function parseListDate(s: string): number {
  const m = s.match(/^([A-Z][a-z]+) (\d{1,2}), (\d{4})$/)
  if (!m || !MONTHS[m[1].toLowerCase()]) return NaN
  return Date.UTC(+m[3], MONTHS[m[1].toLowerCase()] - 1, +m[2])
}

/** epoch ms → "YYYY/M/D H:mm:ss"(+0800 墙上钟) */
function fmtPlus8(ms: number): string {
  const d = new Date(ms + 8 * 3600 * 1000)
  return `${d.getUTCFullYear()}/${d.getUTCMonth() + 1}/${d.getUTCDate()} ${d.getUTCHours()}:${d.getUTCMinutes()}:${d.getUTCSeconds()}`
}

/** 解析 /blog/ 页里的 <article> 块 */
function parseArticles(html: string): RawArticle[] {
  const out: RawArticle[] = []
  const blocks = html.match(/<article[\s\S]*?<\/article>/g) ?? []
  for (const b of blocks) {
    const titleM =
      b.match(/<h3 class="title"><a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/) ??
      b.match(/class="entire-meta-link" href="([^"]+)"[^>]*><span class="screen-reader-text">([\s\S]*?)<\/span>/)
    if (!titleM) continue
    const url = tidy(titleM[1])
    const title = tidy(titleM[2])
    if (!url.startsWith('http') || !title) continue
    const catM = b.match(/class="meta-category"><a[^>]*>([^<]+)<\/a>/)
    const excerptM = b.match(/<div class="excerpt">([\s\S]*?)<\/div>/)
    const dateM = b.match(/<div class="text">[\s\S]*?<span>([A-Z][a-z]+ \d{1,2}, \d{4})<\/span>/)
    out.push({
      title,
      url,
      dateText: dateM ? tidy(dateM[1]) : '',
      category: catM ? tidy(catM[1]) : '',
      excerpt: tidy(excerptM ? excerptM[1] : ''),
      epoch: dateM ? parseListDate(tidy(dateM[1])) : NaN,
    })
  }
  return out
}

/** 解析 /feed/ RSS: url → {epoch, description} */
function parseFeed(xml: string): Map<string, { epoch: number; description: string }> {
  const map = new Map<string, { epoch: number; description: string }>()
  const items = xml.match(/<item>[\s\S]*?<\/item>/g) ?? []
  for (const it of items) {
    const t = it.match(/<title>(?:\!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/)
    const l = it.match(/<link>([\s\S]*?)<\/link>/)
    const p = it.match(/<pubDate>([\s\S]*?)<\/pubDate>/)
    const d = it.match(/<description>(?:\!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/description>/)
    if (!t || !l) continue
    const url = tidy(l[1])
    if (!url.startsWith('http')) continue
    // 取 description 第一个 <p>(去掉 "The post ... appeared first on PyTorch." 尾巴)
    let desc = ''
    const pM = d?.[1].match(/<p>([\s\S]*?)<\/p>/)
    if (pM) desc = tidy(pM[1])
    const epoch = p ? Date.parse(p[1]) : NaN
    if (!Number.isNaN(epoch)) map.set(url, { epoch, description: desc })
  }
  return map
}

/** 负向: 会议/活动日程、会员公关、颁奖、大使、社区灌水、SIG 治理、hackathon 回顾 */
const DROP_RE = [
  /pytorch\s+day/i,
  /conference/i,
  /kubecon|cloudnativecon/i,
  /meetup/i,
  /\bagenda\b|\bschedule\b|call for proposals/i,
  /\brecap\b/i,
  /ambassador/i,
  /contributor award|awards\b|celebrat/i,
  /\bjoins?\b|\bjoined\b|welcomes|platinum member|new members/i,
  /community highlights/i,
  /special interest group|\bsig\b/i,
  /hackathon/i,
]

/** 正向: 深度学习框架动态、视觉/CV/机器人、训练推理、kernel/编译器、开源模型 */
const KEEP_RE = [
  /\brelease\b/i,
  /torch/i,
  /helion|vllm|deep speed|deepspeed|safetensors|\bray\b|triton|inductor|\bkernel|training|train|inference|\bedge\b|accelerator|compiler|\bbackend\b|\bmodel|multimodal|vision|computer vision|\bcv\b|\bimage|video|\bcodec|robot|open-weights|benchmark|performance|dynamo|sglang|\btpu\b|trainium|flydsl|titan/i,
]

function keep(entry: RawArticle): boolean {
  const text = `${entry.title} ${entry.excerpt}`
  if (DROP_RE.some((re) => re.test(text))) return false
  if (KEEP_RE.some((re) => re.test(text))) return true
  return entry.category === 'Blog'
}

async function main(): Promise<void> {
  const articles: RawArticle[] = []
  const failedPages: string[] = []
  for (const pageUrl of BLOG_PAGES) {
    const html = await fetchText(pageUrl)
    if (!html) {
      failedPages.push(pageUrl)
      continue
    }
    articles.push(...parseArticles(html))
  }
  if (articles.length === 0) {
    throw new Error(`未解析到任何 <article> 条目${failedPages.length ? `(失败页: ${failedPages.join(', ')})` : ',页面结构可能已变化'}`)
  }

  let feedMap: Map<string, { epoch: number; description: string }> = new Map()
  const feedXml = await fetchText(FEED_URL)
  if (feedXml) feedMap = parseFeed(feedXml)

  const seen = new Set<string>()
  const entries: (Entry & { epoch: number })[] = []
  for (const a of articles) {
    if (seen.has(a.url)) continue
    seen.add(a.url)
    if (!keep(a)) continue
    const feed = feedMap.get(a.url)
    const epoch = feed?.epoch ?? a.epoch
    const summary =
      feed?.description || (a.excerpt.replace(/\.\.\.$|…$/, '').trim() || undefined)
    entries.push({
      title: a.title,
      url: a.url,
      pubDate: Number.isNaN(epoch) ? undefined : fmtPlus8(epoch),
      summary: summary ? summary.slice(0, 400) : undefined,
      source: SOURCE,
      epoch: Number.isNaN(epoch) ? 0 : epoch,
    })
  }

  entries.sort((x, y) => y.epoch - x.epoch)
  for (const e of entries) delete e.epoch

  if (entries.length < MIN_ITEMS) {
    throw new Error(`过滤后仅 ${entries.length} 条(<${MIN_ITEMS}),结构或过滤条件可能有问题`)
  }

  // 原文全文: 仅对排序后前 8 条,串行逐条 fetch 原文页,提取纯文本。
  // 单条失败(超时/非 2xx/过短)跳过该条 content,绝不让整站失败;
  // 绝不抓取第 9 条及以后。
  const top = entries.slice(0, CONTENT_MAX_ITEMS)
  for (let i = 0; i < top.length; i++) {
    const e = top[i]
    try {
      if (i > 0) await new Promise((r) => setTimeout(r, CONTENT_GAP_MS))
      const res = await fetch(e.url, {
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        signal: AbortSignal.timeout(CONTENT_TIMEOUT_MS),
        redirect: 'follow',
      })
      if (!res.ok) {
        console.error(`[content] ${e.url} HTTP ${res.status},跳过`)
        continue
      }
      const html = await res.text()
      const text = extractBody(html)
      if (!text || text.length < CONTENT_MIN_CHARS) {
        console.error(`[content] ${e.url} 提取过短(${text ? text.length : 0} 字符),跳过`)
        continue
      }
      e.content = text.slice(0, CONTENT_MAX_CHARS)
      console.error(`[content] ${e.url} OK ${e.content.length} 字符`)
    } catch (err) {
      console.error(`[content] ${e.url} 失败: ${err instanceof Error ? err.message : String(err)},跳过`)
    }
  }

  process.stdout.write(JSON.stringify(entries, null, 2) + '\n')
}

main().catch((e) => {
  console.error(`pytorch scraper 失败: ${e instanceof Error ? e.message : String(e)}`)
  process.exit(1)
})
