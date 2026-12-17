#!/usr/bin/env tsx
/**
 * web2rss scraper: numimag (虚数科技 numimag 官网·新闻资讯)
 * 入口: https://m.numimag.com/  →  新闻资讯列表页(服务端渲染)
 *   https://m.numimag.com/sys-nr/?p=1&g=15&mid=5
 *
 * 站点观察结论(2026-12-07, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - m.numimag.com 为 FAISYS 建站(FAISYS 模板, jz/jqmobi 前端),页面为
 *   服务端渲染静态 HTML(bsk get-html 与 curl --compressed 静态抓取内容一致;
 *   curl 需带 Accept-Encoding,否则返回 gzip 原字节)。
 *   首页导航「新闻资讯」模块的"更多"指向 /sys-nr/?g=15(580 页×5 条);
 *   /sys-nr/?g=17 实际是「荣誉资质」栏目 —— 不用。
 *   「产品中心/解决方案(产品页)」「案例中心(外链 v.douyin.com,groupId=6)」、
 *   「荣誉资质(groupId=17,专利/软著/理事单位证书)」「下载中心」「联系我们」
 *   均不属于用户关注范围,不用。
 * - 列表/分页**不走 XHR JSON API**:bsk network 未抓到列表数据请求,
 *   点"下一页"仅触发页面重放;翻页是整页 SSR:
 *   /sys-nr/?p=<n>&g=15&mid=5,p 被忽略时返回第 1 页内容。每页 5 条,按时间倒序。
 * - 列表条目结构(module5 内每个块):
 *     <div id="newsList<id>" topClassname="top1" ... newsId="<id>" newsName="<标题>" ...>
 *       <a href="https://m.numimag.com/sys-nd/<id>.html" ...>
 *         <div class="ne_newsSort">识别监测|缺陷检测|视觉检测|DLIA工业缺陷检测平台|其他</div>
 *         <div class="ne_newsTime">2026-12-04</div>
 *     日期仅精确到天。首页"案例中心"模块的条目 href 指向 https://v.douyin.com/…
 *     (groupId=6),须按 href 域名+路径过滤掉。
 * - 文章页 https://m.numimag.com/sys-nd/<id>.html 同为 SSR 静态 HTML:
 *     <h1 class="textTitle">…</h1>
 *     <div class="newsCustom newsDate">2026-12-04</div>
 *     <div class="newsContent … richContent"><div ref-name="newsContent"><p>…正文…
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch + 正则解析(运行期不需要浏览器)。
 *   1) fetch 新闻资讯列表 p=1..3(共 15 条,按时间倒序);
 *   2) 只保留 href 为 m.numimag.com/sys-nd/<id>.html 的正文文章
 *      (天然排除抖音外链案例、荣誉资质、产品页、商城/下载类内容),
 *      标题再命中视觉检测相关关键词(视觉/缺陷/检测/AI/DLIA/质检/AOI 等)且
 *      未命中排除词(招聘/商城/加盟/参评/荣获/试用下载等)才保留 —— 宁缺毋滥;
 *   3) 按 url 去重后取前 CONTENT_FETCH_COUNT(8) 条,串行抓取文章页
 *      (每篇间隔 500ms)补 summary(正文前 ~220 字)、精确日期与全文 content
 *      (纯文本 ≤6000 字符;提取过短 <200 字符视为失败,该条 content 留空);
 *      文章页抓取失败时降级为无 summary/content、保留列表日期,不影响条目产出;
 *   4) 输出 JSON 数组到 stdout。
 *
 * 产出: 3 页合并去重后 15 条(该栏目为虚数科技 AI 视觉缺陷检测资讯专栏,
 *   基本全部相关),远满足 ≥5 条。url 均为 https 绝对地址,
 *   pubDate 形如 "YYYY/M/D 0:00:00"(站点日期仅精确到天),
 *   summary 取文章正文摘要,source="虚数科技numimag·新闻资讯"。
 * 请求预算: 3 个列表页 + 最多 8 个文章页 = ~11 个 GET,串行 + 500ms 间隔,
 *   带普通桌面 User-Agent,单站总耗时软上限 ~80s(超出则跳过后续全文抓取)。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const LIST_BASE = 'https://m.numimag.com/sys-nr/?p={p}&g=15&mid=5'
const PAGES = [1, 2, 3] // 取前 3 页(每页 5 条,时间倒序)
const CONTENT_FETCH_COUNT = 8 // 最多为前 8 条补抓全文 content
const CONTENT_MAX = 6000 // 全文截断上限(字符)
const CONTENT_MIN = 200 // 低于该长度视为提取失败,content 留空
const TIMEOUT_MS = 15_000
const DELAY_MS = 500
const TIME_BUDGET_MS = 80_000 // 全文补抓的总耗时软上限(~90s 预算内)

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** fetch 页面 UTF-8 文本;4xx/5xx 或网络失败返回 null(重试 1 次) */
async function fetchHtml(url: string): Promise<string | null> {
  for (let i = 0; i < 2; i++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          Accept:
            'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'Accept-Encoding': 'gzip, deflate', // 站点默认返回 gzip
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'follow',
      })
      if (!res.ok) break // 4xx/5xx 不重试
      const buf = Buffer.from(await res.arrayBuffer())
      try {
        return new TextDecoder('utf-8', { fatal: true }).decode(buf)
      } catch {
        return buf.toString('utf-8')
      }
    } catch {
      if (i + 1 < 2) await sleep(1000)
    }
  }
  return null
}

/** 解码常见 HTML 实体并压平空白 */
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
    .replace(/\s+/g, ' ')
    .trim()
}

interface RawEntry {
  newsId: string
  title: string
  url: string
  sort: string // 栏目小分类: 识别监测/缺陷检测/视觉检测/…
  date: string // "2026-12-04"(仅到天)
}

/** 去掉所有标签,用于从文章正文提取纯文本摘要 */
function textOf(html: string): string {
  return clean(html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' '))
}

/** 提取正文纯文本: 块级标签换成空行(保留段落结构),行内标签直接拼接,
 *  去 script/style,实体解码,逐行压缩空白并去掉空行。 */
function htmlToText(html: string): string {
  const stripped = html
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style\s*>/gi, ' ')
    .replace(/<(?:br|\/p|\/div|\/h[1-6]|\/li|\/blockquote|\/tr|\/pre)\s*>/gi, '\n')
    .replace(/<[^>]+>/g, '') // 剩余(开/行内)标签去掉
  const lines: string[] = []
  for (const l of stripped.split('\n')) {
    const t = clean(l)
    if (t) lines.push(t)
  }
  return lines.join('\n').trim()
}

/** 解析单个列表页: 提取 newsList 块里的 {title,url,sort,date} */
function parseListPage(html: string): RawEntry[] {
  const out: RawEntry[] = []
  const re = /id="newsList(\d+)"[^>]*newsId="\1"[^>]*newsName="([^"]*)"/g
  let m: RegExpExecArray | null
  while ((m = re.exec(html))) {
    const head = m[0]
    const rest = html.slice(m.index + head.length, m.index + head.length + 2500)
    const am = /<a[^>]*\bhref="([^"]+)"/.exec(rest)
    if (!am) continue
    let url = clean(am[1])
    // 只收录本栏目正文文章 sys-nd/<id>.html;
    // 首页/列表混入的"案例中心"模块条目外链 v.douyin.com(groupId=6)直接排除
    if (!/sys-nd\/\d+\.html$/.test(url)) continue
    if (url.startsWith('//')) url = 'https:' + url
    else if (!url.startsWith('https://'))
      url = 'https://' + url.replace(/^http:\/\//, '')
    const sm = /<div class="ne_newsSort">([^<]*)<\/div>\s*<div class="ne_newsTime">([^<]*)<\/div>/.exec(rest)
    const title = clean(m[2])
    if (!title) continue
    out.push({
      newsId: m[1],
      title,
      url,
      sort: sm ? clean(sm[1]) : '',
      date: sm ? clean(sm[2]) : '',
    })
  }
  return out
}

/** 视觉检测相关关键词(用户关注: 视觉大模型/缺陷检测, AI 视觉检测平台落地案例与行业趋势) */
const POSITIVE_RE =
  /(视觉|缺陷|瑕疵|检测|质检|机器视觉|AI|AI视觉|DLIA|AOI|焊点|焊锡|识别|瑕疵|质量管控|无监督|缺陷识别|生产(线|流水)|图像|相机|光学|筛选)/i

/** 排除词: 招聘、商城/加盟、评选软文、下载试用推广、灌水(与用户「不关注」一致) */
const NEGATIVE_RE =
  /(招聘|诚聘|求职|简历|岗位|商城|加盟|代理招商|参评|荣获|获奖(公告|榜单)|维科杯|灌水|下载(客户端|试用)|在线支付|促销|折扣)/

/** 内容过滤: 命中排除词丢弃; 标题未命中视觉关键词也丢弃(宁缺毋滥) */
function isRelevant(e: RawEntry): boolean {
  const text = `${e.title} ${e.sort}`
  if (NEGATIVE_RE.test(text)) return false
  return POSITIVE_RE.test(text)
}

function toPubDate(d: string): string | undefined {
  const m = /^(\d{4})[/\-年.](\d{1,2})[/\-月.](\d{1,2})日?$/.exec(d.trim())
  if (!m) return undefined
  return `${m[1]}/${Number(m[2])}/${Number(m[3])} 0:00:00`
}

/** 定位并截取文章正文容器 HTML:
 *  优先 <div ref-name="newsContent">(div 深度计数到闭合);
 *  否则 class="newsContent …" 容器(带深度计数);
 *  再否则 main/article 容器;都没有返回 null。 */
function extractArticleHtml(html: string): string | null {
  const primary = /<(div)\b[^>]*\bref-name="newsContent"/.exec(html)
  if (primary) {
    const start = primary.index
    const seg = html.slice(start, start + 60_000)
    const end = findClosingDiv(seg)
    if (end > 0) return seg.slice(0, end)
  }
  const cls = /<(div)\b[^>]*\bclass="[^"]*\bnewsContent\b[^"]*"/.exec(html)
  if (cls) {
    const start = cls.index
    const seg = html.slice(start, start + 60_000)
    const end = findClosingDiv(seg)
    if (end > 0) return seg.slice(0, end)
  }
  // 兜底容器: main / article(本站 SSR 页面一般没有,仅防御)
  for (const tag of ['main', 'article']) {
    const o = new RegExp(`<${tag}\\b`, 'i').exec(html)
    if (o) {
      const seg = html.slice(o.index, o.index + 60_000)
      const c = new RegExp(`</${tag}\\s*>`, 'i').exec(seg)
      if (c) return seg.slice(0, c.index + c[0].length)
    }
  }
  return null
}

/** 从容器开头(第一个 <div> 开标签)起,统计 div 深度返回闭合处的偏移(含右标签) */
function findClosingDiv(seg: string): number {
  let depth = 0
  const tagRe = /<div\b|<\/div>/g
  let tm: RegExpExecArray | null
  while ((tm = tagRe.exec(seg))) {
    if (tm[0] === '<div') depth++
    else {
      depth--
      if (depth === 0) return tm.index + tm[0].length
    }
  }
  return -1
}

/** 抓文章页补摘要、日期与全文;失败返回 null(调用方降级) */
async function enrich(e: RawEntry): Promise<{ summary: string; content: string; date?: string } | null> {
  const html = await fetchHtml(e.url)
  if (!html) return null
  const dm = /<div class="newsCustom newsDate"[^>]*>([^<]+)</.exec(html)
  const date = dm ? clean(dm[1]) : undefined
  const art = extractArticleHtml(html)
  if (!art) return null
  const full = htmlToText(art)
  if (!full) return null
  const summary = full.replace(/\s+/g, ' ').slice(0, 220)
  // 全文: 超 6000 字截断;过短(<200 字符)视为提取失败,留空不报错
  const content =
    full.length < CONTENT_MIN ? '' : full.slice(0, CONTENT_MAX).replace(/\s+$/, '')
  return { summary, content, date }
}

async function main(): Promise<void> {
  const raw: RawEntry[] = []
  for (const p of PAGES) {
    const url = LIST_BASE.replace('{p}', String(p))
    const html = await fetchHtml(url)
    if (html) {
      const es = parseListPage(html)
      raw.push(...es)
      console.error(`[numimag] ${url} 解析到 ${es.length} 条`)
    } else {
      console.error(`[numimag] 抓取失败: ${url}`)
    }
    await sleep(DELAY_MS)
  }

  // 过滤 + 按 url 去重(保持时间倒序)
  const seen = new Set<string>()
  const filtered: RawEntry[] = []
  for (const e of raw) {
    if (seen.has(e.url)) continue
    seen.add(e.url)
    if (!isRelevant(e)) {
      console.error(`[numimag] 丢弃不相关: ${e.title}`)
      continue
    }
    filtered.push(e)
  }

  if (filtered.length < 5) {
    console.error(`[numimag] 有效条目不足 (${filtered.length} < 5),拒绝产出`)
    process.exit(1)
  }

  // 为前 N 条串行补抓全文/摘要(克制: 每篇间隔 500ms, 总耗时超软上限则跳过后续)
  const t0 = Date.now()
  const result: Array<{ title: string; url: string; pubDate?: string; summary?: string; content?: string; source?: string }> = []
  for (let i = 0; i < filtered.length; i++) {
    const e = filtered[i]
    let date = e.date
    let summary = ''
    let content = ''
    if (i < CONTENT_FETCH_COUNT) {
      let extra: { summary: string; content: string; date?: string } | null = null
      if (Date.now() - t0 > TIME_BUDGET_MS) {
        console.error(`[numimag] 全文补抓超总耗时预算,跳过: ${e.title}`)
      } else {
        extra = await enrich(e)
      }
      if (extra) {
        summary = extra.summary
        content = extra.content
        if (extra.date) date = extra.date
      } else if (Date.now() - t0 <= TIME_BUDGET_MS) {
        // 预算内仍失败才算"抓取/提取失败";预算外跳过不打日志
        console.error(`[numimag] 文章页抓取失败,降级为无摘要/全文: ${e.title}`)
      }
      await sleep(DELAY_MS)
    }
    result.push({
      title: e.title,
      url: e.url,
      ...(toPubDate(date ?? '') ? { pubDate: toPubDate(date ?? '') } : {}),
      ...(summary ? { summary } : {}),
      ...(content ? { content } : {}),
      source: '虚数科技numimag·新闻资讯',
    })
  }

  console.error(`[numimag] 过滤后保留 ${result.length} 条`)
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
}

// 仅使用 Node 内置模块(fetch/Buffer/TextDecoder 等),无需 npm 安装第三方依赖
main().catch((e: unknown) => {
  console.error('[numimag] 抓取异常:', e instanceof Error ? e.message : String(e))
  process.exit(1)
})
