#!/usr/bin/env tsx
/**
 * web2rss scraper: gongkong-vision (机器视觉频道 - 新闻动态)
 * 入口: https://www.gongkong.com/vison/ (机器视觉频道首页)
 *
 * 站点观察结论(2026-12-04, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - 频道导航: 首页 / 产品选型 / 新品速递 / 新闻动态 / 资料下载 / 技术文章 /
 *   品牌厂商 / 技术论坛。与用户关注「机器视觉、视觉检测、相机/镜头/光源/
 *   工业相机、机器视觉大模型、视觉算法等行业资讯」最匹配的是「新闻动态」。
 *   明确不用: 产品选型(产品商城)、技术论坛(bbs.gongkong.com 论坛灌水)、
 *   品牌厂商、资料下载; 频道内无招聘/视频栏目。
 * - 列表页 /vison/Pnews.html(新闻动态)为服务端渲染,静态 HTML 即含完整
 *   列表(bsk get-html 与 curl 对照一致,200/内容相同,无需浏览器);
 *   network 面板仅见广告/统计/登录类异步请求,列表与分页均不走 JSON API。
 * - 分页为普通 HTML 链接(P1 静态):
 *   http://www.gongkong.com/ProductNews/PNews?pageIndex=<n>&pageSize=6&firstId=<id>
 *   每页 6 条,共 390 页。firstId 从 P1 分页条中提取。
 * - 列表条目结构(左栏 main-left, 每个块从 <div class="recommend"> 开始,
 *   到 <div class="pagerbox"> 为止;右栏 maincontent-right 是「人气榜」
 *   推荐位,不含任何列表条目,须排除):
 *     recommend-title-index > a href="/news/YYYYMM/ID.html" title="标题"
 *     recommend-status > 标签: <a href="//tags.gongkong.com/tags/<标签名>" 多个
 *                + <span class="ctime">YYYY-MM-DD</span>(入网时间,仅日期)
 * - 文章详情页含精确发布时刻: <meta property="og:release_date"
 *   content="YYYY/M/D H:mm:ss">(北京时间),并有 meta description 摘要。
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch + 正则解析(运行期不需要浏览器)。
 *   1) fetch 新闻动态 P1(https://www.gongkong.com/vison/Pnews.html,6 条);
 *   2) 从 P1 分页条提取 firstId,fetch P2(再 6 条);两页按 url 去重;
 *   3) 对前 8 条逐条 fetch 文章详情页,补精确 pubDate(og:release_date)
 *      + meta description 摘要 + 原文全文 content(纯文本,≤6000 字符);
 *      失败则该条退回列表 ctime 日期/摘要缺省,全文缺省,绝不让整站失败;
 *   4) 只保留 www.gongkong.com/news/YYYYMM/ID.html 形态的文章(天然排除
 *      产品商城/论坛/招聘/视频等外部与站内其他栏目链接),输出 JSON 数组
 *      到 stdout。
 *
 * 产出: 12 条(满足 ≥5 条),url 均为 https 绝对地址,
 *   pubDate 形如 "YYYY/M/D H:mm:ss"(列表日期解析不出时刻时为 "YYYY/M/D");
 *   前 8 条含 content(原文纯文本全文,由 gen-rss.ts 写入 <content:encoded>)。
 * 请求预算: 2(列表页) + 8(详情页,仅前 8 条,硬上限) = 10 个请求,
 *   串行,间隔 ≥500ms,带普通 User-Agent,单条 15s 超时,总耗时目标 ≤90s。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const LIST_P1 = 'https://www.gongkong.com/vison/Pnews.html'
const P2_PAGE_INDEX = 2 // 额外抓取的分页页码(1 为基础页,已含在 P1)
const ARTICLE_FETCH_LIMIT = 8 // 硬约束:只对列表前 8 条抓原文,一条不多
const CONTENT_MAX = 6000 // 单条全文截断上限(字符)
const CONTENT_MIN = 200 // 低于此视为提取失败,content 留空
const TIMEOUT_MS = 15_000

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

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
      const buf = Buffer.from(await res.arrayBuffer())
      return buf.toString('utf8') // 已验证 <meta http-equiv=Content-Type charset=utf-8>
    } catch {
      if (i + 1 < attempts) await sleep(1000)
    }
  }
  return null
}

/** 解码常见 HTML 实体并压平空白,够解析标题/标签用 */
function clean(s: string): string {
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

interface ListEntry {
  title: string
  url: string
  tags: string[]
  listDate: string | null // "YYYY-MM-DD"(入网时间,仅日期)
  pubDate?: string // 详情页精确时刻(补全后写入)
  summary?: string // 详情页摘要(补全后写入)
  content?: string // 原文全文纯文本(仅前 8 条,详情页补全后写入)
}

/** 解析列表页:截取左栏 main-left(recommend 块)至 pagerbox,排除右栏人气榜 */
function parseListPage(html: string): ListEntry[] {
  const m = /<div class="msg-content"[\s\S]*?<div class="pagerbox">/.exec(html)
  const region = m ? m[0] : html
  const blocks = region.split(/<div class="recommend">/).slice(1)
  const out: ListEntry[] = []
  for (const b of blocks) {
    // 标题优先取 title 属性(比内联文本更干净),退回内联文本
    const tm = /<div class="recommend-title-index">\s*<a[^>]*\bhref="([^"]+)"[^>]*>/.exec(b)
    if (!tm) continue
    let url = clean(tm[1])
    if (!/^\/news\/\d{6}\/\d+\.html$/.test(url)) continue // 只收录站内新闻文章
    url = 'https://www.gongkong.com' + url
    const titleM = /title="([^"]*)"/.exec(b.slice(b.indexOf('recommend-title-index')))
    const innerM = /recommend-title-index">\s*<a[^>]*>([\s\S]*?)<\/a>/.exec(b)
    const title = clean(titleM?.[1] ?? innerM?.[1] ?? '')
    if (!title) continue
    // 标签列表(用于来源展示): //tags.gongkong.com/tags/<名>
    const tags = [...b.matchAll(/tags\.gongkong\.com\/tags\/([^"?&#]+)/g)].map((x) => clean(x[1]))
    // 入网时间(仅日期)
    const dm = /<span class="ctime">(\d{4})-(\d{1,2})-(\d{1,2})<\/span>/.exec(b)
    const listDate = dm ? `${dm[1]}-${dm[2]}-${dm[3]}` : null
    out.push({ title, url, tags, listDate })
  }
  return out
}

/** 从 P1 分页条提取 firstId(形如 &firstId=695);取不到返回 null(放弃 P2) */
function extractFirstId(html: string): string | null {
  const m = /firstId=(\d+)/.exec(html)
  return m?.[1] ?? null
}

/** 列表日期 "YYYY-MM-DD" → "YYYY/M/D"(无时刻信息,不伪造时间) */
function fmtListDate(d: string): string {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(d)
  if (!m) return ''
  return `${m[1]}/${Number(m[2])}/${Number(m[3])}`
}

/** 解析文章详情页:精确发布时刻(og:release_date,北京时间)+ meta description 摘要 */
function parseArticlePage(html: string): { pubDate?: string; summary?: string } {
  const out: { pubDate?: string; summary?: string } = {}
  const t = /<meta\s+property="og:release_date"\s+content="([^"]+)"/.exec(html)?.[1]
  const dm = t && /^(20\d{2})[/-](\d{1,2})[/-](\d{1,2})[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/.exec(t.trim())
  if (dm) {
    out.pubDate = `${dm[1]}/${Number(dm[2])}/${Number(dm[3])} ${dm[4]}:${dm[5]}:${dm[6] ?? '00'}`
  }
  const desc = /<meta\s+name="description"\s+content="([\s\S]*?)"/.exec(html)?.[1]
  if (desc) {
    const s = clean(desc)
    if (s.length >= 15) out.summary = s
  }
  return out
}

/** 去掉 script/style 块,避免正文混入代码/样式文本 */
function stripNonText(html: string): string {
  return html
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
}

/** 按 div 配对深度截取一个完整 <div class="..."> 块(自含) */
function extractDivBlock(html: string, openTag: string): string | null {
  const start = html.indexOf(openTag)
  if (start < 0) return null
  let depth = 0
  const re = /<div\b[^>]*>|<\/div>/gi
  re.lastIndex = start
  let m: RegExpExecArray | null
  while ((m = re.exec(html)) !== null) {
    depth += m[0].startsWith('</') ? -1 : 1
    if (depth === 0) return html.slice(start, m.index + m[0].length)
  }
  return null // 标签未闭合(异常页面)
}

/**
 * HTML 分支正文提取:解析 <article>/<main>/常见正文容器,去 nav/header/footer/
 * aside/script/style,块级换行、行内拼接、合并空白,保留段落。
 * 本站(2026-12-10 实测):文章正文位于 <div class="msg"> 内的 <div class="summary">
 * (baiduEditor 富文本,段落即 <p>),优先取 summary;通用容器仅作兜底。
 * 提取结果 <200 字符视为失败,返回 null(该条 content 留空,不报错)。
 */
function extractArticleText(html: string): string | null {
  const page = stripNonText(html)
  const candidates: string[] = []
  // 1) 站内专用:msg 容器内的 summary 块(正文本体,已排除分享/二维码/审核等杂项)
  const msg = extractDivBlock(page, '<div class="msg">')
  if (msg) {
    const summary = extractDivBlock(msg, '<div class="summary">')
    if (summary) candidates.push(summary)
  }
  // 2) 通用兜底:article/main/id|class 含 content|article|post|text|detail|entry 的容器
  if (candidates.length === 0) {
    const art = /<article\b[^>]*>[\s\S]*?<\/article>/i.exec(page)
    const main = /<main\b[^>]*>[\s\S]*?<\/main>/i.exec(page)
    if (art) candidates.push(art[0])
    if (main) candidates.push(main[0])
    for (const m of page.matchAll(/<div\b[^>]*(?:id|class)="[^"]*(?:content|article|post|text|detail|entry)[^"]*"[^>]*>/gi)) {
      const blk = extractDivBlock(page, m[0])
      if (blk) candidates.push(blk)
    }
  }
  let best: string | null = null
  for (const cand of candidates) {
    const txt = htmlBlockToText(cand)
    if (txt.length >= CONTENT_MIN && (!best || txt.length > best.length)) best = txt
  }
  if (!best) return null
  return best.slice(0, CONTENT_MAX)
}

/** HTML 块 → 纯文本:去导航类标签,块级元素转换行,<br> 转换行,合并空白 */
function htmlBlockToText(block: string): string {
  let s = block
  // 去除导航/页眉/页脚/侧栏类容器与无关标签(正文容器内一般不含,防御性处理)
  s = s.replace(/<(nav|header|footer|aside|form|button|select|input)\b[\s\S]*?<\/\1>/gi, '')
  s = s.replace(/<(nav|header|footer|aside)\b[^>]*>/gi, '')
  // 块级边界 → 换行
  s = s.replace(/<\/(p|div|li|tr|section|article|h[1-6])>/gi, '\n')
  s = s.replace(/<(br|hr)\b[^>]*>/gi, '\n')
  s = s.replace(/<(p|div|li|tr|section|article|h[1-6])\b[^>]*>/gi, '\n')
  // 去掉剩余全部标签(行内拼接),解实体
  s = s.replace(/<[^>]*>/g, '')
  s = decodeEntities(s)
  // 行内空白压缩;块级(换行)压缩,保留段落
  s = s
    .split('\n')
    .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n')
  return s.replace(/\n{3,}/g, '\n\n').trim()
}

/** 解码常见 HTML 实体(正文用;clean() 会压平空白,此处仅解实体) */
function decodeEntities(s: string): string {
  const named: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    hellip: '…', middot: '·', mdash: '—', ndash: '–', copy: '©',
    laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  }
  return s
    .replace(/&#(\d+);/g, (_, d) => {
      const c = Number(d)
      return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ' '
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => {
      const c = parseInt(h, 16)
      return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ' '
    })
    .replace(/&([a-zA-Z]+);/g, (m, name) => named[name.toLowerCase()] ?? m)
}

async function main(): Promise<void> {
  const p1 = await fetchText(LIST_P1)
  if (!p1) {
    console.error('[gongkong-vision] 列表页抓取失败: ' + LIST_P1)
    process.exit(1)
  }
  let entries = parseListPage(p1)

  // P2: 从 P1 分页条提取 firstId 后翻页(失败不致命,P1 已 6 条)
  const firstId = extractFirstId(p1)
  if (firstId) {
    const p2url = `https://www.gongkong.com/ProductNews/PNews?pageIndex=${P2_PAGE_INDEX}&pageSize=6&firstId=${firstId}`
    const p2 = await fetchText(p2url)
    if (p2) entries = entries.concat(parseListPage(p2))
  }

  // 按 url 去重(保持列表时间倒序)
  const seen = new Set<string>()
  const uniq: ListEntry[] = []
  for (const e of entries) {
    if (!e.title || seen.has(e.url)) continue
    seen.add(e.url)
    uniq.push(e)
  }
  if (uniq.length === 0) {
    console.error('[gongkong-vision] 列表页无有效条目,页面结构可能已变化')
    process.exit(1)
  }

  // 对最新 N 条补精确时间/摘要/原文全文(串行 + 轻量限速;仅前 8 条,硬上限)
  // 任一条失败(超时/非 2xx/为空/提取过短)只跳过该条 content,绝不让整站失败
  for (const e of uniq.slice(0, ARTICLE_FETCH_LIMIT)) {
    const art = await fetchText(e.url)
    if (art) {
      const extra = parseArticlePage(art)
      if (extra.pubDate) e.pubDate = extra.pubDate
      if (extra.summary) e.summary = extra.summary
      try {
        const text = extractArticleText(art)
        if (text && text.length >= CONTENT_MIN) e.content = text
      } catch {
        // 提取异常不影响该条其余字段与整站
      }
    }
    await sleep(500) // 请求间隔 ≥500ms
  }

  const result: { title: string; url: string; pubDate?: string; summary?: string; source?: string; content?: string }[] = []
  for (const e of uniq) {
    const item: { title: string; url: string; pubDate?: string; summary?: string; source?: string; content?: string } = {
      title: e.title,
      url: e.url,
    }
    // 精确时刻优先,否则退回列表入网日期;都无则缺省
    if (e.pubDate) item.pubDate = e.pubDate
    else if (e.listDate) {
      const f = fmtListDate(e.listDate)
      if (f) item.pubDate = f
    }
    if (e.summary) item.summary = e.summary
    if (e.content) item.content = e.content
    item.source = e.tags.length ? e.tags.join(' | ') : '工控网机器视觉频道'
    result.push(item)
  }

  if (result.length < 5) {
    console.error(`[gongkong-vision] 有效条目不足 (${result.length} < 5),拒绝产出`)
    process.exit(1)
  }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
}

// 仅使用 Node 内置模块(fetch/Buffer 等),无需 npm 安装第三方依赖
main().catch((e: unknown) => {
  console.error('[gongkong-vision] 抓取异常:', e instanceof Error ? e.message : String(e))
  process.exit(1)
})
