#!/usr/bin/env tsx
/**
 * web2rss scraper: semiengineering (Semiconductor Engineering)
 *
 * 抓取分支: A —— 列表/分页有 JSON API, 直接 fetch WordPress REST API(运行期无需浏览器)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - 站点为 WordPress(自定义主题 se_current)静态服务端渲染: bsk get-html 确认首屏
 *   HTML 已含完整文章列表, 非 JS 渲染; bsk network 面板未见列表专用 XHR。
 * - 但发现官方 JSON API: https://semiengineering.com/wp-json/wp/v2/posts
 *   (categories=ID&per_page=N&orderby=date&order=desc), 返回结构化 JSON
 *   (link/date/excerpt/title), 多个 category id 逗号分隔为 OR 查询,
 *   支持 _fields 精简 —— 故走分支 A, 比解析 HTML 更稳。
 * - 站内栏目(导航/分类)与用户关注「半导体制造:先进封装/测试/AOI与良率工程
 *   深度趋势、观点与技术动态」的匹配(分类 id 来自 /wp-json/wp/v2/categories):
 *     * 47213 Packaging                      封装技术
 *     * 44934 Chip, Package, System          封装/先进集成
 *     * 50533 Next-Generation Test           先进测试
 *     * 23935 Semiconductor Yield Management 良率工程
 *     * 9786  Test, Measurement and Analytics 测试/量测/分析
 *     * 47214 Manufacturing                  制造工艺
 *     * 145   Manufacturing, Packaging and Materials (技术内容大板块)
 *     * 63652 Perspectives & Analysis        观点/分析
 *     * 60954/44859/46941/38735 Manufacturing Solutions / IC Packaging
 *       Insights / IC Test & Lifecycle / Inspecting The Future (深度专栏)
 *   「广告软文、商城、招聘、灌水」对应栏目: /marketplace/ (商城)、
 *   /jobs/ (wp-job-manager 招聘)、/advertise/ (广告) —— 全部不抓;
 *   该站无论坛, 无灌水区。API 查询只针对上述技术类 category, 天然避开
 *   Business/Startups/Marketing 等商业分类。
 * - 日期: API 返回 UTC ISO(2026-11-30T13:57:15), 本脚本换算为北京时间(+8)
 *   输出 "YYYY/M/D H:mm:ss"(gen-rss 按 +0800 渲染, 故须先转换)。
 * - 过滤: 分类白名单之上再做关键词相关性过滤(封装(chiplet/HBM/TSV/UCIe/
 *   混合键合/扇出/2.5D·3D)、测试(scan/DFT/ATE/burn-in/pass-fail)、
 *   AOI/量测/缺陷检(defect/metrology/inspection)、良率(yield)、先进
 *   制造(litho/etch/CMP/wafer/fab 工艺)), 并丢弃明显商业软文/新闻
 *   (sponsored/press release/广告位), 宁缺毋滥。
 *
 * 请求预算: 4 个串行 API 请求(带常规 UA + Accept json), 请求间 400ms 间隔,
 * 远低于 ~15 上限; 不并发。
 *
 * 全文补充(content 字段, 2026-12-15):
 *   仅对列表产出前 8 条抓原文正文(硬约束:第 9 条及以后绝不抓), 纯文本
 *   ≤6000 字符写入 content, 由 gen-rss 写 <content:encoded>。
 *   - 主路径: 列表 API 请求带 content 字段(WordPress REST API 返回
 *     content.rendered 全文 HTML), 0 个额外请求即得全文; 由 content.mjs
 *     的 htmlToArticleText 纯文本化。
 *   - 兜底: 个别条目 content 缺失/为空(<200 字符)时, 按 url fetch 原文页
 *     提取(单条 15s 超时、请求间隔 600ms, 兜底请求 ≤8 个)。
 *   - 单条失败(超时/非 2xx/正文过短)该条留空 content, 不报错, 不拖垮整站。
 *   请求预算合计: 4(API) + ≤8(原文兜底) ≤ 12 个, 串行。
 */

import { htmlToArticleText, fetchArticleContent } from './content.mjs'

/** 只为前 8 条抓原文全文(硬约束:绝不触碰第 9 条及以后) */
const CONTENT_ITEMS = 8
/** 原文兜底请求间隔 ≥500ms,取 600ms 留余量 */
const CONTENT_GAP_MS = 600
/** 纯文本截断长度 */
const CONTENT_MAX_CHARS = 6000

const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

const API = 'https://semiengineering.com/wp-json/wp/v2/posts'
// content 字段一并取回: REST API 返回全文 HTML(content.rendered),
// 前 8 条免二次请求即得正文(_fields 用纯 content;带 ? 修饰的 compact
// 语法在本站点被静默丢弃)
const FIELDS = 'id,link,date,modified,title,excerpt,categories,content'

// 与关注点匹配的栏目(category id → 名称), 逗号分隔 OR 查询
const QUERIES: { source: string; categories: string; perPage: number }[] = [
  { source: 'Semiconductor Engineering · Packaging / Yield', categories: '47213,44934,50533,23935', perPage: 12 },
  { source: 'Semiconductor Engineering · Test & Manufacturing', categories: '9786,47214', perPage: 12 },
  { source: 'Semiconductor Engineering · Mfg/Package Materials', categories: '145', perPage: 12 },
  { source: 'Semiconductor Engineering · Perspectives & Insights', categories: '63652,60954,44859,46941,38735', perPage: 8 },
]

const MAX_ITEMS = 12
const MIN_ITEMS = 5

// ---------- 工具 ----------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function decodeHtml(s: string): string {
  return s
    .replace(/\&(amp|lt|gt|quot|#0?39|#8217|#8220|#8221|#8230|nbsp|#8211|#8212|mdash);/g, (m, e) => {
      const map: Record<string, string> = {
        amp: '&', lt: '<', gt: '>', quot: '"', '#039': "'", '#39': "'",
        '#8217': '\u2019', '#8220': '\u201c', '#8221': '\u201d', '#8230': '\u2026',
        nbsp: ' ', '#8211': '\u2013', '#8212': '\u2014', mdash: '\u2014',
      }
      return map[e] ?? m
    })
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&amp;/g, '&')
}

function stripHtml(s: string): string {
  return decodeHtml(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
}

function cleanExcerpt(h: string): string {
  let t = h.replace(/<a[^>]*>.*?<\/a>/gi, ' ') // 去掉 read more 链接文字保留占位
  t = stripHtml(t)
  t = t.replace(/\s*›\s*|read\s*more\.?$/i, '').trim()
  return t.slice(0, 300)
}

/** WP UTC ISO → 北京时间字符串 "YYYY/M/D H:mm:ss"; 解析失败返回 '' */
function toCst(iso: string): string {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/)
  if (!m) return ''
  const [, y, mo, d, h, mi, s] = m.map(Number)
  const t = new Date(Date.UTC(y, mo - 1, d, h, mi, s) + 8 * 3600 * 1000)
  return `${t.getUTCFullYear()}/${t.getUTCMonth() + 1}/${t.getUTCDate()} ${t.getUTCHours()}:${String(
    t.getUTCMinutes(),
  ).padStart(2, '0')}:${String(t.getUTCSeconds()).padStart(2, '0')}`
}

// ---------- 相关性过滤 ----------

// 强命中: 先进封装 / 测试 / AOI·量测·缺陷 / 良率 —— 任一命中即保留
const STRONG = [
  /packag(e|ing|ed|es)/i, /\bchiplet/i, /\bucie\b|uci e/i, /\bhbm\b/i, /tsvs?\b/i,
  /interpos(er|it)/i, /hybrid[ -]?bond/i, /co[- ]packag/i, /fan[- ]?(out|less)/i,
  /2\.5[- ]?d\b|3[- ]?d\b|3d[- ]stack|2\.5[- ]d stack/i, /silicon[ -]?bridge/i,
  /embedded[ -]?multi[ -]?die|em?d\b/i,
  /\btest(ing|ed|s| chip| socket| equipment)?\b/i, /\bdft\b/i, /\bate\b/i,
  /burn[- ]?in/i, /wafer[- ]?sort/i, /scan[ -]?(chain|network|test)/i,
  /boundary[ -]?scan/i, /pass[/-]?fail/i, /silicon[ -]margin/i,
  /\bmargin(characteriz|ing| analysis|ing)/i, /\bemu\w* (test|verification)|emulat\w+ (test|platform)/i,
  /\baoi\b/i, /inspect(ion|ing|or|ed|able|ions)?/i, /metrolog\w*/i,
  /defect(-aware| detection| inspection| analysis| rate| density| mapping| aware)?\b/i,
  /machine[ -]vision/i, /die[- ]?(level|sort|inspection)/i,
  /yield( enhancement| management| loss| improvement)?/i, /die[- ]?bin(ning)?\b/i,
  /rework(able)?\b/i,
]
// 中等命中: 先进制造工艺/制造深度趋势(来自制造工艺类章节时保留)
const MEDIUM = [
  /lithograph\w*/i, /etch(ing| ed|es|ing process)?\b/i, /deposi(tion|ted|tor)s?\b/i,
  /\bcmp\b|chemical[ -]?mechanical/i, /wafer[- ](level|fab|process|sort)/i,
  /process( (integrat|control|engineer|improv|development|technology|node))?\b/i,
  /semiconductor (manufactur\w*|fab\w*|process\w*|production)/i,
  /\bnand\b|\bdr am\b|\bdram\b|\bgaa\b|gate[- ]all[- ]around/i,
  /patterning|double[ -]?patterning|euv/i, /plasma (process|chamber|etch|dep)/i,
]
// 明确排除: 广告软文 / 商业新闻软文 / 活动营销
const EXCLUDE = [
  /sponsored/i, /press release/i, /advertor/i, /promo(tional)?\b/i, /\bad (slot|feature|here)\b/i,
  /start[ -]up (funding|series|round)/i, /\bipo\b/i, /earnings (call|report|guidance)/i,
  /recruiting|\bjobs?\b(?! )/i, /webinar registr/i,
]

function relevant(title: string, summary: string, cats: number[]): boolean {
  const text = `${title} ${summary}`
  if (EXCLUDE.some((r) => r.test(text))) return false
  if (STRONG.some((r) => r.test(text))) return true
  // 中等相关项仅在接受制造工艺章节的条目上生效
  const mfgSection = cats.some((c) => [145, 47214, 60954, 23935].includes(c))
  if (mfgSection && MEDIUM.some((r) => r.test(text))) return true
  return false
}

// ---------- 主流程 ----------

async function fetchJson(url: string, tries = 2): Promise<unknown> {
  let lastErr: unknown
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
        headers: { 'User-Agent': UA, Accept: 'application/json' },
        redirect: 'follow',
      })
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`)
      return (await res.json()) as unknown
    } catch (e) {
      lastErr = e
      if (i + 1 < tries) await sleep(800)
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
}

interface WpPost {
  id: number
  link: string
  date: string
  title: { rendered: string }
  excerpt: { rendered: string }
  categories: number[]
  /** _fields 追加 content 后返回全文 HTML(compact);被站点裁剪时缺省 */
  content?: { rendered: string; protected?: boolean }
}

async function main(): Promise<void> {
  const all = new Map<number, WpPost>()
  let requests = 0

  for (const q of QUERIES) {
    const url = `${API}?categories=${q.categories}&per_page=${q.perPage}&orderby=date&order=desc&_fields=${FIELDS}`
    const data = (await fetchJson(url)) as WpPost[]
    requests++
    for (const p of data) {
      if (p && p.link && !all.has(p.id)) all.set(p.id, p)
    }
    if (q !== QUERIES[QUERIES.length - 1]) await sleep(400)
  }

  const posts = [...all.values()]
  posts.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))

  interface OutItem {
    title: string
    url: string
    pubDate?: string
    summary?: string
    source: string
    content?: string
  }
  const out: OutItem[] = []
  for (const p of posts) {
    const title = stripHtml(p.title?.rendered ?? '')
    if (!title) continue
    const summary = cleanExcerpt(p.excerpt?.rendered ?? '')
    if (!relevant(title, summary, p.categories ?? [])) continue
    const pubDate = toCst(p.date)
    const item: OutItem = {
      title,
      url: p.link, // API 返回绝对地址
      ...(pubDate ? { pubDate } : {}),
      ...(summary ? { summary } : {}),
      source: 'Semiconductor Engineering',
    }
    // 全文(仅前 8 条): API 已带 content.rendered 全文 HTML, 免二次请求;
    // <200 字符视为提取失败, 留空交给下方 HTML 兜底。
    if (out.length < CONTENT_ITEMS && p.content && !p.content.protected && p.content.rendered) {
      const text = await htmlToArticleText(p.content.rendered)
      if (text.length >= 200) item.content = text.slice(0, CONTENT_MAX_CHARS)
    }
    out.push(item)
    if (out.length >= MAX_ITEMS) break
  }

  if (out.length < MIN_ITEMS) {
    console.error(`semiengineering: 过滤后仅 ${out.length} 条 (<${MIN_ITEMS}), 视为抓取失败`)
    process.exit(1)
  }

  // HTML 兜底: API content 缺失/过短的条目才 fetch 原文页(仍只前 8 条,
  // 串行, 请求间隔 600ms); 单条失败跳过, 绝不让整站失败。
  let fallback = 0
  for (let i = 0; i < out.length && i < CONTENT_ITEMS; i++) {
    if (out[i].content) continue
    const text = await fetchArticleContent(out[i].url)
    if (text) {
      out[i].content = text
      fallback++
    }
    await sleep(CONTENT_GAP_MS)
  }

  const withContent = out.filter((e) => e.content).length
  console.error(
    `semiengineering: ${requests} 个 API 请求, 原始 ${posts.length} 篇, 输出 ${out.length} 条, ` +
      `全文 ${withContent} 条(HTML 兜底 ${fallback} 条)`,
  )
  console.log(JSON.stringify(out, null, 2))
}

main().catch((e) => {
  console.error(`semiengineering: 抓取失败: ${e instanceof Error ? e.message : String(e)}`)
  process.exit(1)
})
