#!/usr/bin/env tsx
import { parseHTML as __parseHTML } from 'linkedom'
if (!(globalThis as any).DOMParser) {
  ;(globalThis as any).DOMParser = class DOMParser {
    parseFromString(html: string, _m: string) { return __parseHTML(html).document }
  }
}

/**
 * web2rss scraper: catl(宁德时代 https://www.catl.com/)
 *
 * 站点观察结论 (2026-12-06, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - 访问 https://www.catl.com/ 被重定向到英文站 /en/(服务端渲染静态 HTML);
 *   中文站在根域名 https://www.catl.com/(lang=zh-CN),jQuery 老式静态页，非 SPA。
 * - bsk network 检查:列表/翻页请求全部是静态资源 (图片、CSS、mp4) 与统计埋点
 *   (GTM/gtag),列表与分页没有走 XHR/JSON API → 判定为静态 HTML 列表。
 * - 栏目结构 (网站导航):
 *     /news/        新闻中心 (公司发布):分页为静态页 /news/index_2.html … index_9.html,
 *                   每页约 9-10 条，按时间倒序;条目结构固定:
 *                   <a href="/news/<id>.html" class="mc_e1_lisbox">
 *                     <p class="mc_e1_txt">标题</p>
 *                   <div class="mc_e1_date">YYYY-MM-DD</div></a>
 *     /manufacture/ 制造 (品牌介绍页：文字 + 视频，无日期文章列表)
 *     /research/*   研发 (创新理念/前沿技术，静态介绍页，无文章列表)
 *     /ess/         储能系统 (产品介绍页，无文章列表)
 *   → 唯一带日期的文章列表是 /news/,即本脚本抓取对象。
 * - 详情页含 <meta name="description" content="全文摘要">,可补 summary。
 * - 排除栏目 (对应用户排除项「广告软文、商城、招聘、灌水」):
 *   宁家服务 (售后/换电服务品牌，ningjia/宁家服务条目)、零碳科普 (CSR 科普活动)、
 *   加入我们 (talent.catl.com 招聘)、宁德好物商城 (catlqbj.com 商城)、
 *   投资者关系/供应商门户 — 一律不抓;新闻列表中 CSR 获奖/科普/服务网点开张类
 *   PR 稿在标题级过滤中丢弃。
 *
 * 抓取分支：B. 静态 HTML 含列表 → fetch + 正则解析 (运行期不需要浏览器)。
 *   列表页取 /news/ 前 3 页 (约 27 条),标题关键词过滤:
 *   保留——电池/储能/新能源/制造/质检相关及对应行业动态 (签约供货、产能基地、
 *   电网/公交/船舶应用、零碳/双碳、产品与技术发布);
 *   丢弃——招聘、CSR 获奖、科普、体验中心开业、服务品牌条目等软文/无关项。
 *   宁缺毋滥：模糊的"战略合作"若无电池/储能/能源等实质关键词则丢弃。
 *
 * 新增：正文抓取
 *   对前 8 条逐条 fetch 详情页全文，提取 page 正文容器到 content 字段。
 * 产出：JSON 数组到 stdout，元素 {title, url, pubDate, summary?, content?, source};
 * 请求预算：3 个列表页 + 最多 8 个正文 +10 个 summary=<=21 个，串行 (间隔 500ms),
 *   带正常 User-Agent，无并发。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const TIMEOUT_MS = 20_000
const CONTENT_TIMEOUT_MS = 15_000
const CONTENT_TRUNCATE_LIMIT = 6000
const CONTENT_MIN_LENGTH = 200
const BASE = 'https://www.catl.com'
const LIST_PAGES = [`${BASE}/news/`, `${BASE}/news/index_2.html`, `${BASE}/news/index_3.html`]
const MAX_DETAIL_FETCHES = 10
const MAX_ITEMS = 20
const CONTENT_FETCH_LIMIT = 8

/** "2026-12-04" → "2026/12/4 0:00:00"(gen-rss 接受);解析失败返回 '' */
function toPubDate(s: string): string {
  const m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/)
  if (!m) return ''
  return `${m[1]}/${+m[2]}/${+m[3]}`
}

/** HTML 实体解码 */
function decodeEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .trim()
}

/** 用户排除项：招聘/PR 获奖/科普/服务品牌网点开张/商城 → 命中即丢 */
const EXCLUDE_RE =
  /(招聘|招贤|人才|加入我们|科普|CSR|荣获|获奖|荣誉|典范|体验中心|开业|宁家服务|商城|购物车|采购供应商|供应商平台)/

/**
 * 用户关注：新能源动力电池与储能——产品发布、行业动态、制造/质检 (含视觉检测) 案例。
 * 标题命中任一实质业务关键词即保留;仅泛泛"战略合作"而无实质词则丢 (宁缺毋滥)。
 */
const INCLUDE_RE =
  /(储能|储电|家储|电池|电芯|锂离子|锂 |钠 |固态|半固态|快充|超充|换电|动力电池|动力|麒麟|神行|骁遥|零碳|碳中和|双碳|光储|充电桩？|充电|电驱|电源|光伏|风电|风光|电网|虚拟电厂|绿电|工厂|基地|生产|扩产|投产|制造 |质检 |检测|质量|品质|产线|产能|下线|量产|发布|技术|GWh|MWh|kWh|公交|客车|重卡|卡车|商用车|物流车|船舶|电动重卡)/

function isRelevant(title: string): boolean {
  if (EXCLUDE_RE.test(title)) return false
  return INCLUDE_RE.test(title)
}

interface RawItem {
  id: string
  title: string
  date: string
}

/** 解析列表页 HTML，返回页面内条目 (模板结构固定，正则即可) */
function parseList(html: string): RawItem[] {
  const items: RawItem[] = []
  const re =
    /<a\s+href="(\/news\/(\d+)\.html)"\s+class="mc_e1_lisbox">[\s\S]*?<p class="mc_e1_txt">([\s\S]*?)<\/p>\s*<div class="mc_e1_date">(\d{4}-\d{1,2}-\d{1,2})<\/div>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(html))) {
    items.push({ id: m[2], title: decodeEntities(m[3]), date: m[4] })
  }
  return items
}

/** 从元素递归提取纯文本 */
function extractTextFromElement(el: Element | null | undefined): string {
  const tagName = el?.tagName?.toLowerCase().trim()
  const excluded = ['nav', 'header', 'footer', 'aside', 'script', 'style', 'iframe', 'noscript']
  if (!el || excluded.includes(tagName)) {
    return ''
  }
  if (!el.childNodes || el.childNodes.length === 0) {
    return ''
  }
  let text = ''
  for (const child of el.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) {
      const t = child.textContent.trim()
      if (t) {
        text += t + ' '
      }
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      const childText = extractTextFromElement(child as Element)
      if (childText) {
        text += childText + ' '
      }
    }
  }
  return text
}

/** 正文容器选择器 */
const MAIN_CONTAINERS = [
  'article',
  'main',
  '#article',
  '#main',
  '#content',
  '#post',
  '#text',
  '#detail',
  '#entry',
  '.article',
  '.main',
  '.content',
  '.post',
  '.text',
  '.detail',
  '.entry',
  '.article-content',
  '.article-body',
  '.post-content',
  '.post-body',
]

/** 正文内需剔除的类名模式 */
const EXCLUDE_CLASS_RE = /\b(advertisement|ad|advert|广告 |sponsor|推广 |招聘简历 |加入我们 |contact|联系方式 |map|地图)/i

/** 从 HTML 中提取正文内容 */
function extractArticleContent(html: string): string {
  const parser = new DOMParser()
  const doc = parser.parseFromString(html, 'text/html')

  // 优先查找 <article> 或 <main>
  let articleEl = doc.querySelector('article')
  if (articleEl) {
    const text = extractTextFromElement(articleEl)
    if (text && text.length > 50) return text
  }

  let mainEl = doc.querySelector('main')
  if (mainEl) {
    const text = extractTextFromElement(mainEl)
    if (text && text.length > 50) return text
  }

  // 尝试匹配其他正文容器
  for (const selector of MAIN_CONTAINERS) {
    const el = doc.querySelector(selector)
    if (el) {
      const text = extractTextFromElement(el)
      if (text && text.length > 50) {
        return text
      }
    }
  }

  // 兜底：尝试从 p 标签组合
  const paras = Array.from(doc.querySelectorAll('p'))
  let text = ''
  for (const p of paras) {
    const className = p.className || ''
    if (EXCLUDE_CLASS_RE.test(className)) continue
    // 检查 p 的开头是否像正文内容
    const firstWord = p.textContent.trim().split(' ')[0]?.toLowerCase()
    if (['a','href','img','span','strong','em','b','i','br'].includes(firstWord || '')) continue
    text += p.textContent + ' '
  }
  if (text && text.length > 50) {
    return decodeEntities(text.slice(0, CONTENT_TRUNCATE_LIMIT))
  }

  return ''
}

/** 获取正文内容 */
async function fetchContent(id: string): Promise<string | null> {
  if (!id) {
    console.error('catl: 缺少 article id')
    return null
  }

  const url = `${BASE}/news/${id}.html`
  const html = await fetchText(url)
  if (!html) return null

  const text = extractArticleContent(html)
  const trimmed = text.trim()

  if (trimmed.length < CONTENT_MIN_LENGTH) {
    console.debug(`catl: ${url} 正文过短 (${trimmed.length}字)`)
    return null
  }

  return trimmed.slice(0, CONTENT_TRUNCATE_LIMIT)
}

/** 详情页 <meta name="description"> 作为摘要;截断 200 字符 */
async function fetchSummary(id: string): Promise<string> {
  const html = await fetchText(`${BASE}/news/${id}.html`)
  if (!html) return ''
  const m = html.match(/<meta name="description" content="([\s\S]*?)">/)
  if (!m) return ''
  return decodeEntities(m[1]).slice(0, 200)
}

interface Entry {
  title: string
  url: string
  pubDate?: string
  summary?: string
  content?: string
  source?: string
  _ts: number
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function fetchText(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: 'follow',
    })
    if (!res.ok) {
      console.error(`catl: ${url} HTTP ${res.status}`)
      return null
    }
    return new TextDecoder('utf-8').decode(await res.arrayBuffer())
  } catch (e) {
    console.error(`catl: ${url} 抓取失败：${(e instanceof Error && e.message) || e}`)
    return null
  }
}

async function main() {
  // 1) 抓 3 个列表页 (串行，克制请求)
  const raw: RawItem[] = []
  for (let i = 0; i < LIST_PAGES.length; i++) {
    const html = await fetchText(LIST_PAGES[i])
    if (html) {
      const items = parseList(html)
      console.error(`catl: ${LIST_PAGES[i]} 解析 ${items.length} 条`)
      raw.push(...items)
    }
    if (i < LIST_PAGES.length - 1) await sleep(600)
  }
  if (raw.length === 0) {
    console.error('catl: 列表页解析到 0 条，页面结构可能已变化')
    process.exit(1)
  }

  // 2) 去重 + 相关性过滤
  const seen = new Set<string>()
  const filtered: Entry[] = []
  for (const r of raw) {
    const url = `${BASE}/news/${r.id}.html`
    if (seen.has(url)) continue
    seen.add(url)
    if (!isRelevant(r.title)) {
      console.error(`catl: 过滤丢弃：${r.title}`)
      continue
    }
    const d = new Date(`${r.date}T00:00:00+08:00`).getTime()
    filtered.push({
      title: r.title,
      url,
      pubDate: toPubDate(r.date),
      source: '宁德时代',
      _ts: Number.isFinite(d) ? d : 0,
    })
  }
  filtered.sort((a, b) => b._ts - a._ts)
  const kept = filtered.slice(0, MAX_ITEMS)
  console.error(`catl: 过滤后保留 ${kept.length} 条 (原始 ${raw.length} 条)`)

  // 3) 前 8 条抓正文内容 (串行，克制请求，单条 15s 超时)
  const contentLimit = Math.min(CONTENT_FETCH_LIMIT, kept.length)
  console.error(`catl: 对前${contentLimit}条进行正文提取`)
  for (let i = 0; i < contentLimit; i++) {
    const id = kept[i].url.match(/\/(\d+)\.html$/)?.[1]
    if (!id) {
      console.debug('catl: 无法解析详情 id')
      continue
    }
    // 间隔 500ms
    if (i > 0) await sleep(500)
    const content = await fetchContent(id)
    if (content) {
      kept[i].content = content
      console.error(`catl: kept[${i}] 正文提取成功 (${content.length}字)`)
    } else {
      console.error(`catl: kept[${i}] 正文提取失败`)
    }
  }

  // 4) 最新 N 条抓详情页补 summary(串行，失败不阻塞)
  const summaryLimit = Math.min(MAX_DETAIL_FETCHES, kept.length)
  for (let i = 0; i < summaryLimit; i++) {
    const id = kept[i].url.match(/\/(\d+)\.html$/)?.[1]
    if (!id) continue
    const summary = await fetchSummary(id)
    if (summary) kept[i].summary = summary
    if (i < summaryLimit - 1) await sleep(500)
  }

  for (const e of kept) delete e._ts

  if (kept.length < 5) {
    console.error(`catl: 合格条目不足 (${kept.length} < 5),视为失败`)
    process.exit(1)
  }
  console.log(JSON.stringify(kept, null, 2))
}

main().catch((e) => {
  console.error(`catl: 抓取异常：${(e instanceof Error && e.message) || e}`)
  process.exit(1)
})
