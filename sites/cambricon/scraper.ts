#!/usr/bin/env tsx
/**
 * web2rss scraper: cambricon (寒武纪, https://www.cambricon.com/)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器观察):
 * - 静态 PHP CMS(ThinkCMF 风格, index.php?m=content&c=index&a=lists&catid=X),
 *   浏览器网络面板确认: 列表页/分页均无 XHR/JSON API, 纯静态 SSR HTML → 分支 B。
 * - 「新闻中心」只有一个可用栏目: 公司新闻 catid=127(媒体报道 tab 已被注释掉),
 *   共 22 条、4 页(每页 6 条), 分页 URL: ...&catid=127&page=2。
 *   列表页条目: <div class="item"><a href="?...a=show&catid=127&id=N">
 *     首条(page-news-top)带 <h3>标题</h3><span class="time">YYYY-MM-DD</span><p>摘要</p>;
 *     其余(col-sm-4 网格)<h3>标题</h3><span class="day">D</span><span class="year">Mon<br>YYYY</span>,
 *     列表页只有「日」级日期。
 * - 详情页 ...&a=show&catid=127&id=N 为静态 HTML(非 JS 渲染, curl 直取 200):
 *     <h1>标题</h1><span class="time">YYYY-MM-DD HH:MM:SS</span><span class="source">来源：X</span>
 *     正文在 <div class="body">…</div>(含 &ldquo; 等实体与 span 样式嵌套)。
 * - 用户关注「AI芯片:寒武纪边缘AI/视觉AI芯片产品发布、边缘视觉部署动态」,不关注广告软文、
 *   商城、招聘、灌水。本站无商城/论坛; 筛选策略(宁缺毋滥):
 *     1) 强相关(边缘AI/边缘端AI/思元220/MLU220/边缘计算/高交会/思元270 产品发布/
 *        思元270 亮相类/落地案例适配如 Paddle Lite)→ 保留;
 *     2) 招聘(校园招聘/虚假招聘声明)、纯公司/投资声明(公司声明、冒用名义理财)、
 *        纯云端产品(MLU370-X8 训练卡/云端思元270 发布/云端 BANG 语言)、
 *        纯商务签约(金山云签约)、人物/峰会承办类(CIO 出席双创周、承办 WAIC、
 *        MLU370-X8 训练卡)→ 丢弃;
 *     3) WAIC 参展报道(2021/2022)因内容为「云边端全线产品 + 多行业落地案例」的部署动态 → 保留;
 *        「思元270 入选世界互联网领先科技成果,思元220 箭在弦上」含思元220 边缘产品预热 → 保留;
 *        「与中国电信签约共筑 5G/AI 和边缘计算生态」为边缘部署生态动态 → 保留;
 *        「与百度飞桨 Paddle Lite 完成适配 加速 AI 多场景落地」为边缘/多场景落地 → 保留;
 *        「2019 世界互联网大会思元270 成热点」以云端芯片为主 → 丢弃(宁缺毋滥)。
 * - 请求预算: 4 个列表页 + ≤7 个详情页(强相关候选) ≤ 11 个, 串行 + 固定 UA, 远低于 15。
 * - 原文全文(content → <content:encoded>): 仅对最终列表前 8 条(CONTENT_LIMIT)提取,
 *   一条不多。详情页在候选过滤循环中已抓取过一次, 正文提取直接复用该 HTML 缓存
 *   (零额外请求); 缓存未命中才补抓(15s 超时/串行/间隔≥600ms/全站原文请求≤10/
 *   总耗时保护≤80s)。提取纯文本 ≤6000 字, <200 字视为提取失败留空, 单条失败
 *   绝不让整站失败。提取逻辑见同目录 content.mjs。
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch + 正则解析(列表页取条目, 强相关条目再取
 *   详情页补全秒级时间与摘要; 前 8 条详情页 HTML 复用为正文全文)。
 *   只用 Node 内置模块(globalThis.fetch); 无浏览器依赖。
 *
 * 运行方式: npx tsx sites/cambricon/scraper.ts  (stdout = JSON 数组)
 */

const BASE = 'https://www.cambricon.com'
const LIST_URL = (page: number) =>
  `${BASE}/index.php?m=content&c=index&a=lists&catid=127&page=${page}`
const DETAIL_URL = (id: string) =>
  `${BASE}/index.php?m=content&c=index&a=show&catid=127&id=${id}`
const SOURCE = '寒武纪·公司新闻'
const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const PAGES = 4 // 公司新闻共 22 条、4 页, 全量取完(之后按相关性过滤)

type Entry = { title: string; url: string; pubDate?: string; summary?: string; source?: string; content?: string }

const { extractContent, MIN_CONTENT } = await import('./content.mjs')
const CONTENT_LIMIT = 8 // 只给最终列表前 8 条抓原文全文, 一条不多

const MONTHS: Record<string, number> = {
  Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6,
  Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12,
}

function unescapeHtml(s: string): string {
  return s
    .replaceAll('&mdash;', '—')
    .replaceAll('&ndash;', '–')
    .replaceAll('&nbsp;', ' ')
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#039;', "'")
    .replaceAll('&#8220;', '“')
    .replaceAll('&#8221;', '”')
    .replaceAll('&ldquo;', '“')
    .replaceAll('&rdquo;', '”')
}

function clean(s: string): string {
  return unescapeHtml(s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
}

async function getHtml(url: string, timeoutMs = 15000): Promise<string> {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA },
      redirect: 'follow',
      signal: ac.signal,
    })
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`)
    const buf = Buffer.from(await res.arrayBuffer())
    const utf8 = new TextDecoder('utf-8').decode(buf)
    if (utf8.includes('\uFFFD')) {
      return new TextDecoder('gb18030', { fatal: false }).decode(buf)
    }
    return utf8
  } finally {
    clearTimeout(timer)
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

interface ListItem { id: string; title: string; date: string; summary: string }

/** 解析一页列表 HTML → ListItem[](保留原顺序=日期倒序) */
function parseListPage(html: string): ListItem[] {
  const items: ListItem[] = []
  const itemRe =
    /<div class="item">\s*<a href="[^"]*a=show[^"]*id=(\d+)[^"]*">(.*?)(?=<div class="item">|<div class="scroll-nav|$)/gs
  let m: RegExpExecArray | null
  const body = html
  while ((m = itemRe.exec(body)) !== null) {
    const id = m[1]
    const seg = m[2]
    const h3 = seg.match(/<h3>\s*([\s\S]*?)\s*<\/h3>/)
    if (!h3) continue
    const title = clean(h3[1])
    if (!title) continue
    let date = ''
    const t = seg.match(/<span class="time">\s*([\d\-/]+)\s*<\/span>/)
    const d = seg.match(/<span class="day">\s*(\d{1,2})\s*<\/span>\s*<span class="year">([\s\S]*?)<\/span>/)
    if (t) {
      date = t[1].trim() // YYYY-MM-DD
    } else if (d) {
      const ym = clean(d[2]).replace(' ', ' ')
      const monMatch = ym.match(/([A-Za-z]{3})\s*(\d{4})/)
      if (monMatch && MONTHS[monMatch[1]]) {
        date = `${monMatch[2]}/${MONTHS[monMatch[1]]}/${d[1].replace(/^0+(?=\d)/, '')}`
      }
    }
    const p = seg.match(/<p>\s*([\s\S]*?)\s*<\/p>/)
    let summary = p ? clean(p[1]) : ''
    // 去掉列表页混进来的微信图标占位文本
    summary = summary.replace(/官方微信\s*$/, '').trim()
    items.push({ id, title, date, summary })
  }
  return items
}

/** 解析详情页 → {date: 'YYYY/MM/D H:mm', source, summary} */
function parseDetailPage(html: string): { date?: string; source?: string; summary?: string } {
  const out: { date?: string; source?: string; summary?: string } = {}
  const t = html.match(/<span class="time">\s*(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:\s+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?\s*<\/span>/)
  if (t) {
    const [, y, mo, d, h = '0', mi = '0', se = '0'] = t
    out.date = `${y}/${+mo}/${+d} ${+h}:${String(+mi).padStart(2, '0')}:${String(+se).padStart(2, '0')}`
  }
  const s = html.match(/<span class="source">[\s\S]*?<\/span>/)
  if (s) {
    const src = clean(s[0]).replace(/^来源：\s*/, '').trim()
    if (src) out.source = src
  }
  const b = html.match(/<div class="body">([\s\S]*?)<div class="right">/)
  if (b) {
    let text = clean(b[1])
    text = text.replace(/版权所有©[\s\S]*$/, '').trim()
    // 前 300 字作为摘要
    out.summary = text.slice(0, 300)
  }
  return out
}

/** 相关性判定: 返回 true 表示保留(与边缘AI/边缘视觉部署动态相关) */
function isRelevant(it: ListItem, detailText: string): boolean {
  const text = `${it.title} ${detailText}`
  // 显式丢弃: 招聘
  if (/校园招聘|虚假招聘|招聘声明|诚聘英才|招贤纳士/.test(it.title)) return false
  // 显式丢弃: 投资理财/冒用名义声明(公司声明,投资理财诈骗警告)
  if (/投资理财|投资理财APP/.test(text) && !/思元|MLU|芯片/.test(text)) return false
  // 显式保留(强相关白名单, 按标题)
  if (/思元220/.test(it.title) && !/思元270成关注热点/.test(it.title)) return true // 边缘AI芯片
  if (/边缘AI|边缘端AI|边缘计算|高交会/.test(it.title)) return true
  if (/Paddle Lite|飞桨/.test(it.title)) return true // 多场景(含边缘)落地适配
  // 显式丢弃: 纯云端产品/训练卡/人物/峰会承办
  if (/MLU370|训练卡|陈天石.*(双创周|出席)|承办世界人工智能大会|BANG语言|金山云/.test(it.title)) return false
  if (/思元270成关注热点/.test(it.title)) return false // 纯云端芯片热点报道(2019 WAIC)
  // WAIC 参展报道: 内容是云边端全线+行业落地案例部署动态 → 保留
  if (/WAIC|世界人工智能大会/.test(it.title) && /落地|案例|亮相|展会|产品实力/.test(text)) return true
  // 思元270 入选领先科技成果(含思元220 预热) → 保留
  if (/领先科技成果/.test(it.title)) return true
  // 其余宁缺毋滥
  return false
}

async function fetchWithRetry(url: string, retries = 2): Promise<string> {
  for (let i = 0; i <= retries; i++) {
    try {
      return await getHtml(url)
    } catch (e) {
      if (i === retries) throw e
      console.error(`[warn] retry ${i + 1} for ${url}: ${(e as Error).message}`)
      await sleep(1000 * (i + 1))
    }
  }
  throw new Error('unreachable')
}

async function main(): Promise<void> {
  // 1) 取全部列表页(4 页, 串行)
  const listItems: ListItem[] = []
  for (let p = 1; p <= PAGES; p++) {
    const html = await fetchWithRetry(LIST_URL(p))
    listItems.push(...parseListPage(html))
    await sleep(200)
  }

  if (listItems.length === 0) {
    console.error('[error] 列表页解析到 0 条, 网站结构可能已变化')
    process.exit(1)
  }

  // 2) 按日期归并去重, 日期倒序
  const seen = new Set<string>()
  const items: ListItem[] = []
  for (const it of listItems) {
    if (seen.has(it.id)) continue
    seen.add(it.id)
    items.push(it)
  }
  const dateKey = (s: string) => {
    const m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/)
    return m ? +`${m[1]}${+m[2] < 10 ? '0' + m[2] : m[2]}${+m[3] < 10 ? '0' + m[3] : m[3]}` : 0
  }
  items.sort((a, b) => dateKey(b.date) - dateKey(a.date))

  // 3) 候选 = 可能相关条目; 先按标题/列表摘要初筛, 再取详情页补全
  const isCandidate = (it: ListItem) =>
    /思元220|边缘AI|边缘计算|高交会|Paddle Lite|飞桨|WAIC|世界人工智能大会|领先科技成果|战略合作/.test(it.title)
  const candidates = items.filter(isCandidate)

  const kept: Entry[] = []
  const detailCache = new Map<string, string>() // id → 详情页 HTML(候选过滤时已抓, 供正文提取复用)
  for (const it of candidates) {
    let detailText = it.summary
    let date = it.date
    let summary = it.summary.slice(0, 300)
    let source: string | undefined
    try {
      const dhtml = await fetchWithRetry(DETAIL_URL(it.id))
      detailCache.set(it.id, dhtml)
      const d = parseDetailPage(dhtml)
      if (d.date) date = d.date
      if (d.summary) {
        detailText = d.summary
        summary = d.summary
      }
      if (d.source) source = d.source
    } catch (e) {
      console.error(`[warn] detail fetch failed id=${it.id}: ${(e as Error).message}`)
    }
    await sleep(200)
    if (!isRelevant(it, detailText)) continue
    kept.push({
      title: it.title,
      url: DETAIL_URL(it.id),
      pubDate: /^(\d{4})\//.test(date) ? date : undefined,
      summary,
      source: source ? `寒武纪 · ${source}` : SOURCE,
    })
  }

  if (kept.length < 5) {
    console.error(`[error] 保留条目仅 ${kept.length} 条(<5), 不满足最低产出`)
    process.exit(1)
  }

  // 4) 原文全文: 仅取最终列表前 8 条(一条不多)。详情页 HTML 优先复用候选过滤
  // 循环的缓存(零额外请求); 未命中才补抓: 单条 15s 超时, 串行, 间隔 ≥600ms,
  // 全站原文补抓请求 ≤10, 总耗时保护 ≤80s。单条失败跳过该条 content, 绝不让整站失败。
  const target = kept.slice(0, Math.min(CONTENT_LIMIT, kept.length))
  const contentStart = Date.now()
  let contentFetches = 0
  for (let i = 0; i < target.length; i++) {
    const e = target[i]
    const id = e.url.match(/[?&]id=(\d+)/)?.[1] ?? '' // 注意: 必须锚定 ?/& 前缀, 否则会先命中 catid=
    const t0 = Date.now()
    try {
      const cached = detailCache.get(id)
      let html = cached ?? ''
      let via = '缓存'
      if (!html && contentFetches < 10) {
        if (Date.now() - contentStart > 80000) {
          console.error(`[content] 总耗时保护, 停止抓第 ${i + 1} 条及以后`)
          break
        }
        html = await fetchWithRetry(e.url, 1) // 补抓: 15s 超时, 重试 1 次
        contentFetches++
        via = '补抓'
      }
      const content = html ? extractContent(html) : ''
      if (content.length >= MIN_CONTENT) {
        e.content = content
        console.error(
          `[content] ${i + 1}/${target.length} ok ${content.length}字 ` +
            `(${((Date.now() - t0) / 1000).toFixed(1)}s, ${via}) ${e.url}`,
        )
      } else {
        console.error(`[content] ${i + 1}/${target.length} 提取失败(${content.length}字), 跳过 ${e.url}`)
      }
    } catch (err) {
      console.error(`[content] ${i + 1}/${target.length} 抓取失败跳过: ${(err as Error).message} ${e.url}`)
    }
    if (i < target.length - 1) await sleep(600)
  }

  process.stdout.write(JSON.stringify(kept, null, 2) + '\n')
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
