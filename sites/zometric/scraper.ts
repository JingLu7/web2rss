#!/usr/bin/env tsx
/**
 * web2rss scraper: zometric (Zometric / Factonity Systems, https://www.zometric.com/)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器 + curl 验证):
 * - 首页入口 https://www.zometric.com/ 会 302 跳转到 /en(Next.js App Router 站点,
 *   多语言 locale 前缀)。bsk 浏览器观察:列表区域为服务端渲染(SSR)的普通 HTML,
 *   无分页 XHR/JSON API(网络面板只见 _next 静态资源与 GA 埋点);curl 直接抓取
 *   即可拿到完整列表 DOM → 非 SPA 空壳,无需 headless 渲染。
 * - 站点没有独立「博客/新闻」列表页。与用户关注「视觉大模型/模型算法:边缘视觉AI
 *   模型与工业质检软件动态、研究进展」最匹配的栏目/板块:
 *     1) 产品页 /en/products/vision-ai-edge-models(Vision AI Edge 边缘视觉AI):
 *        页面内含两类可列表化卡片:
 *          a. 能力卡片 <article class="card flex flex-col gap-3"> → <h3>能力名</h3>
 *             + <p class="text-text-secondary">说明</p>(实测 10 张:Visual Defect
 *             Detection / Anomaly Detection / Pre-Trained & Custom Models / OCR
 *             & Code Reading / Line-Speed Inference / 100% On-Edge AI 等);
 *          b. 演示视频卡片 <article class="demo-video-card card
 *             demo-video-card--text"> → h3.demo-video-title + p.demo-video-desc
 *             (实测 4 张,均为真实产线视觉AI检测场景:包装印刷质检、燃气灶火焰
 *             颜色监测、缺失密封胶检测、PCB 缺件检测)。
 *     2) 产品页 meta description(工业质检软件动态):/en/products/inspection
 *        (来料/出货检验软件)、/en/products/in-process-quality-spc(实时 SPC 软件)。
 *     3) 文章列表页 /en/articles(资源栏目「Articles」,方法论/案例/研究笔记),
 *        该页提供官方 RSS:https://www.zometric.com/articles/rss.xml(带 RFC822
 *        pubDate,可直接解析出 YYYY/M/D H:mm:ss)。实测当前仅 2 篇文章,均与视觉
 *        质检无关(生物测定分析 / DOE 基础),按关键词规则会被过滤掉——宁缺毋滥。
 * - 明确不用的栏目:产品商城入口、Request a Demo 销售表单、视频频道 /en/videos
 *   (产品演示视频,偏 QMS/SPP 走查,非视觉模型/质检研究)、行业页、安全/隐私页;
 *   站点无招聘/论坛灌水栏目。
 * - 卡片无独立 URL(无锚点 id),条目 URL 采用「真实页面地址 + 描述性锚点」
 *   (#capability-<slug> / #demo-<slug>),保证绝对地址且可打开定位到对应板块;
 *   各条目 URL 互不相同。
 * - pubDate:RSS 条目解析 RFC822 后按 GMT→UTC+8 换算为本地墙钟;静态页面卡片
 *   站点不暴露日期 → 缺省(由 gen-rss 用当前时间)。
 *
 * 抓取分支: B. 静态 HTML 含列表(SSR)→ fetch + 正则/DOM 解析。
 *   只用 Node 内置模块(globalThis.fetch + AbortController)。顺序抓取、常规 UA,
 *   总请求 ≤ 5 个(1×RSS + 4×页面),无并发。
 *
 * 运行方式: npx tsx sites/zometric/scraper.ts  (stdout = JSON 数组)
 */

const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const BASE = 'https://www.zometric.com'
const VISION_PAGE = BASE + '/en/products/vision-ai-edge-models'
const INSPECTION_PAGE = BASE + '/en/products/inspection'
const SPC_PAGE = BASE + '/en/products/in-process-quality-spc'
const ARTICLES_RSS = BASE + '/articles/rss.xml'
const SOURCE_PRODUCT = 'Zometric 官网 · 产品页'
const SOURCE_ARTICLES = 'Zometric 官网 · Articles 文章'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

type Entry = { title: string; url: string; pubDate?: string; summary?: string; source?: string }

const NAMED_ENT: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
}

function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&([a-z]+);/gi, (m, name: string) => NAMED_ENT[name.toLowerCase()] ?? m)
}

function stripTags(s: string): string {
  return decodeEntities(s.replace(/<[^>]*>/g, ''))
}

function cleanText(s: string): string {
  return stripTags(s).replace(/\s+/g, ' ').trim()
}

async function fetchText(url: string): Promise<string> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 30_000)
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
      redirect: 'follow',
      signal: ctrl.signal,
    })
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`)
    const text = await res.text()
    console.error(`[zometric] GET ${url} -> ${res.status} (${text.length}B)`)
    return text
  } finally {
    clearTimeout(timer)
  }
}

function absUrl(u: string): string {
  if (u.startsWith('http')) return u
  return BASE + (u.startsWith('/') ? u : '/' + u)
}

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
}

/** RFC822 时间(GMT)→ "YYYY/M/D H:mm:ss"(按 +0800 墙钟换算;解析失败返回 undefined) */
function rfc822ToCnWall(s: string | undefined): string | undefined {
  if (!s) return undefined
  const t = Date.parse(s)
  if (Number.isNaN(t)) return undefined
  const d = new Date(t + 8 * 3600 * 1000) // GMT → UTC+8 墙钟
  const pad = (x: number) => String(x).padStart(2, '0')
  return `${d.getUTCFullYear()}/${d.getUTCMonth() + 1}/${d.getUTCDate()} ${pad(
    d.getUTCHours(),
  )}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
}

/** 抓单个页面的 <title> + meta description(站点标题后缀 " · Zometric") */
function pageMeta(html: string): { title: string; summary: string } {
  const title = (html.match(/<title>([\s\S]*?)<\/title>/) ?? [])[1]
    ? cleanText(html.match(/<title>([\s\S]*?)<\/title>/)![1]).replace(/\s*·\s*Zometric\s*$/, '')
    : ''
  const desc = (html.match(/<meta\s+name="description"\s+content="([^"]*)"/) ?? [])[1]
  return { title, summary: cleanText((desc ?? '') + '') }
}

/* ---------- 解析:Vision AI Edge 产品页卡片 ---------- */

function parseVisionCapabilities(html: string, pageUrl: string): Entry[] {
  const out: Entry[] = []
  const re = /<article class="card flex flex-col gap-3">([\s\S]*?)<\/article>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(html))) {
    const block = m[1]
    const h3 = block.match(/<h3>([\s\S]*?)<\/h3>/)
    const p = block.match(/<p class="text-text-secondary"[^>]*>([\s\S]*?)<\/p>/)
    const title = h3 ? cleanText(h3[1]) : ''
    const desc = p ? cleanText(p[1]) : ''
    if (!title) continue
    out.push({
      title: `Vision AI Edge — ${title}`,
      url: `${pageUrl}#capability-${slugify(title)}`,
      summary: desc,
      source: SOURCE_PRODUCT,
    })
  }
  return out
}

function parseVisionDemoCards(html: string, pageUrl: string): Entry[] {
  const out: Entry[] = []
  const re = /<article class="demo-video-card card demo-video-card--text"[\s\S]*?>([\s\S]*?)<\/article>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(html))) {
    const block = m[1]
    const h3 = block.match(/<h3 class="demo-video-title">([\s\S]*?)<\/h3>/)
    const p = block.match(/<p class="demo-video-desc">([\s\S]*?)<\/p>/)
    const title = h3 ? cleanText(h3[1]) : ''
    const desc = p ? cleanText(p[1]) : ''
    if (!title) continue
    out.push({
      title: `Vision AI Edge 产线演示 — ${title}`,
      url: `${pageUrl}#demo-${slugify(title)}`,
      summary: desc,
      source: SOURCE_PRODUCT,
    })
  }
  return out
}

/* ---------- 解析:Articles 官方 RSS(带日期) ---------- */

// 与「边缘视觉AI模型/工业质检软件动态/研究进展」相关:保留
const KEEP_RE =
  /\b(vision|visual|inspect\w*|defect\w*|anomal\w*|model\w*|inferen\w*|machine[\s-]?learning|deep[\s-]?learning|neural|\bai\b|machine vision|industrial|camera|imagery?|ocr|code[\s-]?read\w*|quality control|inline inspection|defect detection)\b/i
// 用户明确不关注:广告软文、招聘、商城、灌水
const DROP_RE = /recruit\w*|career\w*|job opening|hiring|sponsored|adverti\w*|giveaway|webinar|shop|store|pricing|buy now|free trial|promo\w*|coupon/i

function parseArticlesRss(xml: string): Entry[] {
  const out: Entry[] = []
  const re = /<item>([\s\S]*?)<\/item>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(xml))) {
    const block = m[1]
    const pick = (tag: string) => {
      const mm = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`))
      return mm ? (mm[1].startsWith('<![CDATA[') ? mm[1].replace(/^<!\[CDATA\[[\s\S]*?\]\]>/, '$1') : mm[1]) : ''
    }
    const title = cleanText(pick('title'))
    const link = cleanText(pick('link'))
    const pub = cleanText(pick('pubDate'))
    const desc = cleanText(pick('description'))
    if (!title || !/^https?:/.test(absUrl(link))) continue
    const url = absUrl(link)
    const haystack = `${title} ${desc}`
    if (DROP_RE.test(haystack)) continue // 广告软文/招聘/商城一律剔除
    if (!KEEP_RE.test(haystack)) continue // 非视觉/质检/模型相关:宁缺毋滥
    out.push({
      title,
      url,
      pubDate: rfc822ToCnWall(pub),
      summary: desc,
      source: SOURCE_ARTICLES,
    })
  }
  return out
}

/* ---------- 主流程 ---------- */

async function main(): Promise<void> {
  const entries: Entry[] = []
  const seen = new Set<string>()
  const add = (e: Entry) => {
    const key = e.url
    if (!e.title || !e.url || seen.has(key)) return
    seen.add(key)
    entries.push(e)
  }

  // 1) Vision AI Edge 产品页(核心关注:边缘视觉AI模型 + 工业质检AI动态)
  const visionHtml = await fetchText(VISION_PAGE)
  const vm = pageMeta(visionHtml)
  add({
    title: vm.title || 'Vision AI Edge — 边缘视觉AI缺陷检测',
    url: VISION_PAGE,
    summary: vm.summary,
    source: SOURCE_PRODUCT,
  })
  for (const e of parseVisionCapabilities(visionHtml, VISION_PAGE)) add(e)
  for (const e of parseVisionDemoCards(visionHtml, VISION_PAGE)) add(e)
  await sleep(400)

  // 2) 工业质检软件动态:Inspection / 实时 SPC 产品页
  const inspHtml = await fetchText(INSPECTION_PAGE)
  const im = pageMeta(inspHtml)
  add({ title: im.title || 'Inspection 检验软件', url: INSPECTION_PAGE, summary: im.summary, source: SOURCE_PRODUCT })
  await sleep(400)
  const spcHtml = await fetchText(SPC_PAGE)
  const sm = pageMeta(spcHtml)
  add({ title: sm.title || 'In-Process Quality & SPC', url: SPC_PAGE, summary: sm.summary, source: SOURCE_PRODUCT })
  await sleep(400)

  // 3) Articles 文章栏目官方 RSS(带日期;当前多为统计/方法论内容,靠关键词过滤)
  try {
    const rss = await fetchText(ARTICLES_RSS)
    for (const e of parseArticlesRss(rss)) add(e)
  } catch (err) {
    console.error(`[zometric] 跳过 Articles RSS(非致命): ${(err as Error).message}`)
  }

  // 自检:视觉核心板块条目必须充足(overview + 卡片),且总数 ≥ 5
  const visionCount = entries.filter((e) => e.source === SOURCE_PRODUCT && e.url.startsWith(VISION_PAGE)).length
  if (visionCount < 4) throw new Error(`Vision AI Edge 页解析条目过少(${visionCount}),站点结构可能已变化`)
  if (entries.length < 5) throw new Error(`过滤后条目不足 5 条(当前 ${entries.length})`)

  process.stdout.write(JSON.stringify(entries, null, 2) + '\n')
  console.error(`[zometric] 输出 ${entries.length} 条(视觉板块 ${visionCount} 条)`)
}

main().catch((err) => {
  console.error(`[zometric] 抓取失败: ${(err as Error).stack ?? err}`)
  process.exit(1)
})
