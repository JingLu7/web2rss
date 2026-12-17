/**
 * web2rss scraper: keyence（基恩士中国官网 https://www.keyence.com.cn/）
 *
 * 抓取分支: B —— 静态 HTML 含列表，fetch + 正则/DOM 解析（运行期不需要浏览器）。
 *   浏览器观察结论(bsk): 站点为服务端渲染，静态 HTML 直接包含列表内容；
 *   列表/分页未走 XHR/JSON API（network 仅见 accessLog、udesk 客服等无关请求）。
 *   /news-events/（新闻与活动）与 /products/new-products/（新产品）均为单页列表，
 *   无翻页，无需取多页。
 *
 * 数据源（共 3 个列表页，串行请求）:
 *   1. https://www.keyence.com.cn/news-events/
 *      主题列表 ul.prd-topicList: 最新 5 条「新产品/展会」，含月份（如 2026年11月）+ 分类
 *   2. https://www.keyence.com.cn/
 *      新闻与活动模块 div.home-cardNews: 最新 4 条新闻，含精确日期（如 2026年11月09日）+ 分类
 *   3. https://www.keyence.com.cn/products/new-products/
 *      新产品卡片 section.prd-newProductCard: 12 条，含产品大类（如「视觉系统 / 图像传感器」）、
 *      标题、链接、卖点列表（作 summary）
 *   合并去重: 同一 URL 优先取精确日期（home-cardNews），其次月份日期（topicList），
 *   均无则缺省 pubDate。
 *
 * 相关性过滤（宁缺毋滥）:
 *   只保留 category 或标题命中 视觉/图像/影像/显微/成像/3D/读码/条码/二维码/OCR/相机/镜头/光源/检测
 *   的条目（机器视觉、视觉检测、工业相机与成像、3D视觉、读码OCR、缺陷检测相关新品与信息）。
 *   产品大类为 控制系统/流量/静电消除/激光打标/传感器 等的条目丢弃。
 *   不使用「招聘中心」「有奖活动」「抖音/视频」等入口；展会日程表等与视觉无关的条目按关键词过滤。
 *
 * 输出: JSON 数组到 stdout，元素 {title, url, pubDate?, summary?, source?}，url 为绝对地址。
 */

const BASE = 'https://www.keyence.com.cn'
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36'

interface Entry {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
}

/** 抓取页面 HTML（带常规 UA） */
async function fetchHtml(url: string): Promise<string> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
    headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'zh-CN,zh;q=0.9' },
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`)
  return await res.text()
}

/** 解码常见 HTML 实体 */
function decode(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

/** 去掉标签，压空白 */
function plain(html: string): string {
  return decode(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
}

/** 归一化 URL: 转绝对地址，去掉 ad_local 等跟踪参数 */
function normUrl(href: string): string | null {
  let h = decode(href.trim())
  if (!h || h.startsWith('javascript:') || h === '#') return null
  let abs: string
  if (/^https?:\/\//i.test(h)) abs = h
  else if (h.startsWith('//')) abs = `https:${h}`
  else abs = BASE + (h.startsWith('/') ? h : `/${h}`)
  try {
    const u = new URL(abs)
    u.searchParams.delete('ad_local')
    u.searchParams.delete('utm_source')
    u.searchParams.delete('utm_medium')
    u.searchParams.delete('utm_campaign')
    if (u.search === '?.') u.search = ''
    return u.toString()
  } catch {
    return null
  }
}

/** "2026年11月09日" → "2026/11/9 00:00:00"；"2026年11月" → "2026/11/1 00:00:00"；解析失败返回 undefined */
function parseCnDate(s: string): string | undefined {
  const m = s.trim().match(/^(\d{4})年(\d{1,2})月(?:(\d{1,2})日)?$/)
  if (!m) return undefined
  const day = m[3] ? Number(m[3]) : 1
  return `${m[1]}/${Number(m[2])}/${day} 00:00:00`
}

/** 相关性关键词: 机器视觉/成像/3D/读码OCR/检测 */
const RELEVANT = /视觉|图像|影像|显微|成像|3\s?D|读码|条码|二维码|OCR|相机|镜头|光源|检测|AI/i

function isRelevant(category: string, title: string): boolean {
  return RELEVANT.test(category) || RELEVANT.test(title)
}

/** 1) /news-events/ 主题列表: {date, category, title, url} */
function parseTopicList(html: string) {
  const out: { date?: string; category: string; title: string; url?: string }[] = []
  for (const m of html.matchAll(/<li class="prd-topicList-item">([\s\S]*?)<\/li>/g)) {
    const block = m[1]
    const datas = [...block.matchAll(/<span class="prd-topicList-data">([^<]+)<\/span>/g)].map((d) =>
      decode(d[1].trim()),
    )
    const link = block.match(/<a href="([^"]+)"[^>]*>[\s\S]*?prd-inlineLink-label">([^<]+)</)
    const title = link ? decode(link[2]).trim() : ''
    if (!title) continue
    out.push({
      date: datas[0] ? parseCnDate(datas[0]) : undefined,
      category: datas[1] ?? '',
      title,
      url: link ? normUrl(link[1]) ?? undefined : undefined,
    })
  }
  return out
}

/** 2) 首页 新闻与活动: {date, category, title, url} */
function parseHomeNews(html: string) {
  const out: { date?: string; category: string; title: string; url?: string }[] = []
  // 卡片内部无嵌套同名结构, 懒匹配到 cardNews-body 标题即可唯一框定一张卡片
  for (const m of html.matchAll(/<div class="home-cardNews">\s*<a href="([^"]+)"[\s\S]*?home-cardNews-body">\s*<p>([^<]+)</g)) {
    const block = m[0]
    const d = block.match(/home-cardNews-date">([^<]+)</)
    const c = block.match(/home-cardNews-category[^"]*">([^<]+)</)
    out.push({
      date: d ? parseCnDate(d[1]) : undefined,
      category: c ? decode(c[1]).trim() : '',
      title: decode(m[2]).trim(),
      url: normUrl(m[1]) ?? undefined,
    })
  }
  return out
}

/** 3) /products/new-products/ 新产品卡片 */
function parseProductCards(html: string) {
  const out: { category: string; title: string; url?: string; summary?: string }[] = []
  for (const m of html.matchAll(/<section class="prd-newProductCard">([\s\S]*?)<\/section>/g)) {
    const block = m[1]
    const cat = block.match(/<p class="prd-utility-marginBottom-0">\s*([^<]+?)\s*<\/p>/)
    const link = block.match(/<a class="prd-newProductCard-link" href="([^"]+)">/)
    const label = block.match(/<span class="prd-newProductCard-linkLabel">([^<]+)</)
    if (!link || !label) continue
    const bullets = [...block.matchAll(/<li class="prd-bulletedList-item">([\s\S]*?)<\/li>/g)].map((b) =>
      plain(b[1]),
    )
    out.push({
      category: cat ? decode(cat[1]).trim() : '',
      title: decode(label[1]).trim(),
      url: normUrl(link[1]) ?? undefined,
      summary: bullets.join(' | ') || undefined,
    })
  }
  return out
}

async function main() {
  // 串行抓取 3 个列表页（请求克制，不并发）
  const newsHtml = await fetchHtml(`${BASE}/news-events/`)
  const homeHtml = await fetchHtml(`${BASE}/`)
  const newProdHtml = await fetchHtml(`${BASE}/products/new-products/`)

  const entries = new Map<string, Entry>()

  // 以新产品卡片为主体（含 category/summary），按相关性过滤
  for (const card of parseProductCards(newProdHtml)) {
    if (!card.url) continue
    if (!isRelevant(card.category, card.title)) continue
    entries.set(card.url, {
      title: card.title,
      url: card.url,
      summary: card.summary,
      source: `KEYENCE 中国官网 · 新产品（${card.category || '未分类'}）`,
    })
  }

  // /news-events/ 主题列表: 已有同 URL 则补月份日期，否则按相关性新增
  for (const t of parseTopicList(newsHtml)) {
    if (t.url && entries.has(t.url)) {
      const e = entries.get(t.url)!
      if (!e.pubDate && t.date) e.pubDate = t.date
      continue
    }
    if (!t.url) continue
    if (!isRelevant(`[${t.category}]`, t.title)) continue
    entries.set(t.url, {
      title: t.title,
      url: t.url,
      pubDate: t.date,
      source: `KEYENCE 中国官网 · 新闻与活动（${t.category || '未分类'}）`,
    })
  }

  // 首页 新闻与活动: 精确日期，优先级最高
  for (const n of parseHomeNews(homeHtml)) {
    if (n.url && entries.has(n.url)) {
      const e = entries.get(n.url)!
      if (n.date) e.pubDate = n.date // 精确日期覆盖月份日期
      continue
    }
    if (!n.url) continue
    if (!isRelevant(`[${n.category}]`, n.title)) continue
    entries.set(n.url, {
      title: n.title,
      url: n.url,
      pubDate: n.date,
      source: `KEYENCE 中国官网 · 新闻与活动（${n.category || '未分类'}）`,
    })
  }

  const list = [...entries.values()].filter((e) => e.title && e.url)
  if (list.length === 0) throw new Error('未解析到任何相关条目，页面结构可能已变化')
  process.stdout.write(JSON.stringify(list, null, 2) + '\n')
}

main().catch((err) => {
  console.error(`[keyence scraper] ${String(err?.stack ?? err)}`)
  process.exit(1)
})
