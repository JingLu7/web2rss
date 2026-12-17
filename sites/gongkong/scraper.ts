#!/usr/bin/env tsx
/**
 * web2rss scraper: gongkong (https://www.gongkong.com/)
 *
 * 站点观察结论(2026-12-04, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - 首页与新闻列表均为服务端渲染,静态 HTML 即含完整列表(bsk get-html 与
 *   curl 静态抓取均可见 23 条,无 JS 注入列表),无需浏览器。
 * - 列表/分页不走 JSON API(network 面板仅见广告/统计类异步请求),分页是
 *   普通 HTML 翻页: https://www.gongkong.com/news/list/<频道id>_<页码>.html
 * - 新闻中心频道映射(栏目名 -> 频道id,来自列表页导航 <li>):
 *     0=业界动态 1=新品速递 2=市场评论 3=人物专访 4=产业政策 5=封面人物 6=人物专访(旧)
 * - 目标栏目「业界动态」= https://www.gongkong.com/news/list/0_1.html,
 *   即用户关注的"工业自动化/智能制造/数字化新闻资讯,优先业界动态最新文章"。
 *   明确不用:视频新闻(video.gongkong.com)、论坛(bbs.gongkong.com)、
 *   产品商城/选产品/入网产品、会议厅、招聘 — 均不抓取。
 * - 列表条目结构(每个 <div class="recommend"> 块):
 *     recommend-title-index > a href="http://www.gongkong.com/news/YYYYMM/ID.html" 标题
 *     recommend-status > a(栏目/厂商名) + <p> 相对时间(刚刚 / N小时前 / N天前)
 *   相对时间为服务端渲染文本,可本地按抓取时刻换算为绝对时间(分钟级精度)。
 * - 文章详情页含精确发布时刻 "YYYY/M/D H:mm:ss" 与 meta description 摘要。
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch + 正则解析(运行期不需要浏览器)。
 *   1) fetch 业界动态列表第 1 页(已含 20+ 条,分页够用;仅取 1 页控制请求数);
 *   2) 对最新的前 10 条逐条 fetch 详情页,补精确 pubDate + summary(失败则该条
 *      退回列表相对时间估计,摘要缺省);详情页响应按 url 缓存;
 *   3) 只保留 www.gongkong.com/news/ 下的文章(自动排除视频/论坛/商城等栏目),
 *      按 url 去重,输出 JSON 数组到 stdout。
 *
 * 原文全文(content:encoded)分支(2026-12-09 增补):
 *   - 仅对产出列表的前 8 条(COUNT=8)补 content 字段,绝不抓第 9 条及以后;
 *   - 复用上面已抓的详情页缓存,不产生额外请求(全站原文请求 ⊆ 10 个);
 *   - 正文容器:站点已知结构 <div class="msg"> 内 <div class="summary">
 *     (纯 <p>/<img>,无嵌套 div);通用回退:article/main/id|class 含
 *     content|article|post|text|detail|entry 的容器;
 *   - 清洗为纯文本:去 script/style/nav 等,块级转换行、行内拼接、逐行合并
 *     空白、去空行;单条截断 6000 字符;<200 字符视为提取失败,content 缺省;
 *   - 单条失败(超时/非 2xx/为空)静默跳过,不影响整站产出。
 *
 * 产出: 业界动态最新 10~22 条(满足 ≥5 条),pubDate 形如 "YYYY/M/D H:mm:ss",
 *   url 均为 https 绝对地址;前 8 条尽量带 content 全文。
 * 请求预算: 1(列表) + 10(详情页) = 11 个请求,串行,间隔 ≥500ms,普通 User-Agent。
 */

// 2026-12-14 07-task 共享抓取工具库(M4 迁移试点·内联站):解码层换 lib 分层解码
// (声明 charset -> UTF-8 fatal -> GBK 回退)+ 二进制拒绝。gongkong 声明 UTF-8,
// 解码输出与改造前逐条一致(基线 diff 验证);换 lib 白拿二进制拒绝与分层解码健壮性。
import { decodeResponse } from '../../lib/decode.ts'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const LIST_URL = 'https://www.gongkong.com/news/list/0_1.html' // 业界动态 第1页
const ARTICLE_FETCH_LIMIT = 10 // 对最新 N 条补详细信息
const CONTENT_LIMIT = 8 // 只为产出列表的前 8 条补全文(硬约束:一条不多)
const TIMEOUT_MS = 15_000
const CONTENT_MAX_CHARS = 6_000 // 单条全文截断上限
const CONTENT_MIN_CHARS = 200 // 低于此长度视为提取失败,content 留空
const MIN_GAP_MS = 500 // 原文页请求间隔下限

/** 仅用内置 fetch 抓取页面,返回 UTF-8 文本;失败返回 null(克制:不重试轰炸) */
async function fetchText(url: string, attempts = 2): Promise<string | null> {
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'follow',
      })
      if (!res.ok) break // 4xx/5xx 不重试
      // 2026-12-14 07-task M4 迁移:盲 toString('utf8') 换 lib 分层解码(声明 charset
      // 优先 -> UTF-8 fatal -> GBK 回退)。gongkong 声明 UTF-8,解码输出与改造前一致。
      return await decodeResponse(res)
    } catch {
      if (i + 1 < attempts) await sleep(1000) // 轻微退避后重试 1 次
    }
  }
  return null
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** 解码常见 HTML 实体(数值 + 常用命名),够解析标题/摘要用 */
function decodeEntities(s: string): string {
  const named: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    hellip: '…', middot: '·', mdash: '—', ndash: '–', copy: '©',
    laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  }
  return s
    .replace(/&#(\d+);/g, (_, d) => {
      const c = Number(d)
      return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ''
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => {
      const c = parseInt(h, 16)
      return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ''
    })
    .replace(/&([a-zA-Z]+);/g, (m, name) => named[name.toLowerCase()] ?? m)
    .replace(/<[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 中国标准时间(UTC+8)格式化:YYYY/M/D H:mm:ss(与 gen-rss.mjs 输入约定一致) */
function toCstStr(ms: number): string {
  const d = new Date(ms + 8 * 3600_000)
  const p = (x: number) => String(x)
  return `${d.getUTCFullYear()}/${d.getUTCMonth() + 1}/${d.getUTCDate()} ${p(
    d.getUTCHours(),
  )}:${String(d.getUTCMinutes()).padStart(2, '0')}:${String(d.getUTCSeconds()).padStart(2, '0')}`
}

/** 列表相对时间 → 绝对毫秒时间戳;解析不出返回 null(条目 pubDate 将被省略)
 *  相对时间只有时/天粒度,分钟/秒不可信,统一取整到整点 :00:00,避免伪造秒数 */
function parseRelativeDate(label: string, now: number): number | null {
  const t = label.trim()
  const roundHour = (ms: number) => Math.floor(ms / 3_600_000) * 3_600_000
  if (t === '刚刚' || /^(?:1|[2-5])\s*分钟前$/.test(t)) return roundHour(now)
  let m = /^(\d+)\s*分钟前$/.exec(t)
  if (m) return roundHour(now - Number(m[1]) * 60_000)
  m = /^(\d+)\s*小时前$/.exec(t)
  if (m) return roundHour(now - Number(m[1]) * 3600_000)
  m = /^(\d+)\s*天前$/.exec(t)
  if (m) return roundHour(now - Number(m[1]) * 86_400_000)
  if (/^昨天/.test(t)) return roundHour(now - 86_400_000)
  // 兜底:绝对日期文本
  m = /^(\d{4})[/\-](\d{1,2})[/\-](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2}))?$/.exec(t)
  if (m) {
    return new Date(
      Number(m[1]),
      Number(m[2]) - 1,
      Number(m[3]),
      Number(m[4] ?? 12),
      Number(m[5] ?? 0),
    ).getTime()
  }
  return null
}

interface ListEntry {
  title: string
  url: string
  source?: string
  estDate: number | null
  order: number
}

/** 解析列表页(recommend 块),返回按发布时间倒序的条目 */
function parseListPage(html: string): ListEntry[] {
  const blocks = html.split(/<div class="recommend">/).slice(1)
  const out: ListEntry[] = []
  for (const b of blocks) {
    const tm =
      /<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(
        b.match(/<div class="recommend-title-index">[\s\S]*?<\/div>/)?.[0] ?? b,
      )
    if (!tm) continue
    let url = decodeEntities(tm[1]).trim()
    let title = decodeEntities(tm[2])
    if (!title || !/^https?:\/\/www\.gongkong\.com\/news\/\d{6}\/\d+\.html$/.test(url)) {
      continue // 只收录站内新闻文章,天然排除视频/论坛/商城/广告跳转
    }
    url = url.replace(/^http:\/\//, 'https://')
    // status 内还含嵌套 <div>(栏目/厂商链接),需跨越内层 </div>,到 recommend-right 为止
    let sm = /<div class="recommend-status">([\s\S]*?)(?=<div class="recommend-right">)/.exec(b)
    if (!sm) sm = /<div class="recommend-status">([\s\S]*?)<div class="recommend-title-index">/.exec(b)
    if (!sm) sm = /<div class="recommend-status">([\s\S]*?)<\/div>\s*<\/div>\s*<\/div>/.exec(b)
    let source: string | undefined
    let relDate: string | undefined
    if (sm) {
      const srcs = [...sm[1].matchAll(/<a[^>]*>([\s\S]*?)<\/a>/g)].map((x) => decodeEntities(x[1]))
      source = srcs.find((s) => s && s !== '工控网') ?? '工控网'
      const pm = /<p[^>]*>\s*([^<]*?)\s*<\/p>/.exec(sm[1])
      relDate = pm ? decodeEntities(pm[1]) : undefined
    }
    out.push({
      title: title.replace(/_中国工控网$/, ''),
      url,
      source,
      estDate: relDate ? parseRelativeDate(relDate, Date.now()) : null,
      order: out.length,
    })
  }
  // 列表本身按时间倒序;无日期者排到已排序条目之后(保持原序)
  return out
}

/** 解析文章详情页:精确发布时刻(CST 时区,直接算 epoch,不做 ISO 字符串回转)
 *  + meta description 摘要。发布时刻优先取 og:release_date(正文区可能残留
 *  编辑/转载时间等非发布时间),取不到再退回页面首个 "YYYY/M/D H:mm:ss"。 */
function parseArticlePage(html: string): { pubDate?: string; epoch?: number; summary?: string } {
  const out: { pubDate?: string; epoch?: number; summary?: string } = {}
  const fromText = (t?: string): { pubDate: string; epoch: number } | null => {
    const dm = /^(20\d{2})[/\-](\d{1,2})[/\-](\d{1,2})[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/.exec((t ?? '').trim())
    if (!dm) return null
    const y = Number(dm[1]); const mo = Number(dm[2]); const d = Number(dm[3])
    const h = Number(dm[4]); const mi = Number(dm[5]); const s = Number(dm[6] ?? 0)
    if (y < 2000 || y > 2035 || mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return null
    // 页面时间为北京时间 UTC+8
    const epoch = Date.UTC(y, mo - 1, d, h, mi, s) - 8 * 3_600_000
    return { pubDate: `${y}/${mo}/${d} ${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}:${String(s).padStart(2, '0')}`, epoch }
  }
  const og = /<meta\s+property="og:release_date"\s+content="([^"]+)"\s*\/?>/.exec(html)?.[1]
  const pick = fromText(og) ?? fromText(/(20\d{2}[/\-]\d{1,2}[/\-]\d{1,2}[ T]\d{1,2}:\d{1,2}(?::\d{1,2})?)/.exec(html)?.[1])
  if (pick) {
    out.pubDate = pick.pubDate
    out.epoch = pick.epoch
  }
  const desc = /<meta\s+name="description"\s+content="([\s\S]*?)"\s*\/?>/.exec(html)?.[1]
  if (desc) {
    const s = decodeEntities(desc)
    if (s.length >= 15) out.summary = s
  }
  return out
}

/* ---------- 原文正文提取(content 字段,仅用于产出列表前 8 条) ---------- */

/** 平衡元素抽取:从 <tag ...> 起按嵌套深度截到匹配的 </tag>(完整含 >);不闭合返回 null */
function balancedElement(html: string, openStart: number, tag: string): string | null {
  const openTag = new RegExp(`^<${tag}\\b`, 'i').exec(html.slice(openStart))
  if (!openTag) return null
  let depth = 1
  // 匹配完整标签(含属性与 >),避免切片停在 "</div" 半截导致残留文本
  const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi')
  re.lastIndex = openStart + openTag[0].length
  let m: RegExpExecArray | null
  while (depth > 0 && (m = re.exec(html))) {
    depth += m[1] ? -1 : 1
    if (depth === 0) return html.slice(openStart, m.index + m[0].length)
  }
  return null
}

/** 去掉 script/style/noscript 与 nav/header/footer/aside(平衡抽取,防嵌套误伤) */
function stripNoise(html: string): string {
  let s = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript)\b[\s\S]*?<\/\1>/gi, ' ')
  for (const tag of ['nav', 'header', 'footer', 'aside']) {
    const re = new RegExp(`<${tag}\\b[^>]*>`, 'gi')
    let out = ''
    let last = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(s))) {
      const block = balancedElement(s, m.index, tag)
      if (!block) continue // 结构异常则不动,交给下游候选选择
      out += s.slice(last, m.index)
      last = m.index + block.length
      re.lastIndex = last
    }
    s = out + s.slice(last)
  }
  return s
}

/** 候选正文容器评分:优先站点已知结构 .msg>.summary,其次 article/main/常见容器 */
function pickContentHtml(clean: string): string | null {
  // 1) 站点已知结构:<div class="msg"> 内 <div class="summary">
  //    (summary 在站内是"正文容器",含 <p> 段落;先于泛化关键词,避免误中评论框)
  //    .msg 存在即认定其为正文区:即使本条正文只有图片(纯文本 <200 字)也返回它,
  //    不再回退泛化关键词容器——后者会误抓侧栏"相关阅读"等推荐标题,产生垃圾内容。
  for (const mm of clean.matchAll(/<div\b[^>]*class\s*=\s*"[^"]*\bmsg\b[^"]*"[^>]*>/gi)) {
    const block = balancedElement(clean, mm.index, 'div')
    if (!block) continue
    const sm = /<div\b[^>]*class\s*=\s*"[^"]*\bsummary\b[^"]*"[^>]*>/i.exec(block)
    if (sm) {
      const inner = balancedElement(block, sm.index, 'div')
      if (inner) return inner
    }
  }
  // 2) article / main
  for (const tag of ['article', 'main']) {
    const re = new RegExp(`<${tag}\\b[^>]*>`, 'gi')
    let m: RegExpExecArray | null
    while ((m = re.exec(clean))) {
      const block = balancedElement(clean, m.index, tag)
      if (!block) continue
      re.lastIndex = m.index + block.length
      if (plainFromHtml(block).length >= CONTENT_MIN_CHARS) return block
    }
  }
  // 3) id/class 含 content|article|post|text|detail|entry 的容器,取文本最多者
  let best: string | null = null
  let bestLen = CONTENT_MIN_CHARS
  for (const mm of clean.matchAll(
    /<(div|section|td|article|main)\b[^>]*(?:id|class)\s*=\s*["'][^"']*(?:content|article|post|text|detail|entry)[^"']*["'][^>]*>/gi,
  )) {
    const tag = mm[1].toLowerCase()
    const block = balancedElement(clean, mm.index, tag)
    if (!block) continue
    const t = plainFromHtml(block)
    if (t.length > bestLen) {
      bestLen = t.length
      best = block
    }
  }
  return best
}

/** 正文 HTML → 纯文本:去标签、实体解码、块级转行、行内拼接、合并空白、去空行 */
function plainFromHtml(html: string): string {
  let s = stripNoise(html)
  s = s
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(br|hr)\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|article|li|h[1-6]|tr|blockquote|td|th|ul|ol|table|figure)\s*>/gi, '\n')
    .replace(/<(p|div|section|article|li|h[1-6]|tr|blockquote|td|th|ul|ol|table|figure)\b[^>]*>/gi, '')
    .replace(/<[^>]+>/g, '')
  s = decodeEntitiesMulti(s)
  const lines = s
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length > 0)
  return lines.join('\n').trim()
}

/** decodeEntities 的宽松版:只解实体,不删标签、不压空白(保留块级结构) */
function decodeEntitiesMulti(s: string): string {
  const named: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    hellip: '…', middot: '·', mdash: '—', ndash: '–', copy: '©',
    laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  }
  return s
    .replace(/&#(\d+);/g, (_, d) => {
      const c = Number(d)
      return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ''
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => {
      const c = parseInt(h, 16)
      return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ''
    })
    .replace(/&([a-zA-Z]+);/g, (m, name) => named[name.toLowerCase()] ?? m)
}

/** 从详情页 HTML 提取正文纯文本;过短(<200)视为失败返回空串 */
function extractContent(html: string): string {
  try {
    const clean = stripNoise(html)
    const block = pickContentHtml(clean)
    let text = block ? plainFromHtml(block) : ''
    // 剔除 XML 1.0 不允许的控制字符(源站偶发,如 0x1E),防 content:encoded 破坏 XML 良构
    text = text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F\uFFFE\uFFFF]/g, '')
    if (text.length < CONTENT_MIN_CHARS) return ''
    return text.length > CONTENT_MAX_CHARS ? text.slice(0, CONTENT_MAX_CHARS) : text
  } catch {
    return ''
  }
}

/* ---------- 主流程 ---------- */

async function main(): Promise<void> {
  const listHtml = await fetchText(LIST_URL)
  if (!listHtml) {
    console.error('[gongkong] 列表页抓取失败: ' + LIST_URL)
    process.exit(1)
  }
  const entries = parseListPage(listHtml)
  if (entries.length === 0) {
    console.error('[gongkong] 列表页无有效条目,页面结构可能已变化')
    process.exit(1)
  }

  // 对最新 N 条补精确时间与摘要(串行,克制请求);详情页 HTML 按 url 缓存,
  // 供下方前 8 条提取全文复用,不产生额外请求
  const artCache = new Map<string, string>()
  const head = entries.slice(0, ARTICLE_FETCH_LIMIT)
  for (const e of head) {
    const art = await fetchText(e.url)
    if (art) {
      artCache.set(e.url, art)
      const extra = parseArticlePage(art)
      if (extra.epoch !== undefined) e.estDate = extra.epoch
      if (extra.summary) e.summary = extra.summary
    }
    await sleep(MIN_GAP_MS + 50) // 限速 ≥500ms
  }

  const seen = new Set<string>()
  interface OutItem { title: string; url: string; pubDate?: string; summary?: string; source?: string; content?: string }
  const result: OutItem[] = []
  for (const e of entries) {
    if (seen.has(e.url)) continue
    seen.add(e.url)
    if (!e.title || !e.url) continue
    const item: OutItem = {
      title: e.title,
      url: e.url,
    }
    if (e.estDate != null && Number.isFinite(e.estDate)) item.pubDate = toCstStr(e.estDate)
    if (e.summary) item.summary = e.summary
    if (e.source) item.source = e.source
    result.push(item)
  }

  // 仅为产出列表的前 8 条补原文全文(硬约束:一条不多,绝不碰第 9 条及以后)。
  // 复用详情页缓存;缓存缺失(如列表页新增条目)才补抓,串行 + ≥500ms 间隔 + 15s 超时。
  let contentCount = 0
  for (let i = 0; i < Math.min(CONTENT_LIMIT, result.length); i++) {
    const it = result[i]
    let art = artCache.get(it.url)
    if (!art) {
      art = await fetchText(it.url)
      if (art) artCache.set(it.url, art)
      await sleep(MIN_GAP_MS + 50)
    }
    if (!art) continue // 单条失败静默跳过,content 留空
    const content = extractContent(art)
    if (content) {
      it.content = content
      contentCount++
    }
  }
  console.error(`[gongkong] 条目 ${result.length} 条,前 ${Math.min(CONTENT_LIMIT, result.length)} 条补全文,成功 ${contentCount} 条`)

  if (result.length < 5) {
    console.error(`[gongkong] 有效条目不足 (${result.length} < 5),拒绝产出` )
    process.exit(1)
  }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
}

// 仅使用 Node 内置模块(fetch 等),无需 npm 安装第三方依赖
main().catch((e: unknown) => {
  console.error('[gongkong] 抓取异常:', e instanceof Error ? e.message : String(e))
  process.exit(1)
})
