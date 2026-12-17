/**
 * web2rss scraper: superlead（SuperLead斯普锐官网 https://www.superlead.com/）
 *
 * 用户关注: 读码OCR:影像设备与扫码读码产品、行业应用动态
 * 用户不关注: 广告软文、商城、招聘、灌水
 *
 * 抓取分支: B —— 列表为静态 HTML（服务端渲染），fetch + 正则解析，运行期不需要浏览器。
 * 观察依据（bsk 真实浏览器）:
 *   - bsk open http://www.superlead.com/ 后 bsk network 仅有 js/css/图片等静态资源，
 *     无任何列表/分页 XHR/JSON API；captcha.html 属于联系表单验证码，与列表无关。
 *   - 列表页均为服务端渲染静态 HTML:
 *       /news.html     公司新闻（服务端分页 ?page=1..4，共 43 条）
 *       /news02.html   展会新闻（单页 12 条，div.pages 为空、无分页）
 *   - 条目 DOM: div.nnewslist .conn > div.item > a[href=/news<数字>/NN.html]
 *       h3 标题 | div.date 日期(YYYY-MM-DD，无时分秒) | p 摘要(可为空) | div.bq 分类
 *   - 分页是服务端 URL 参数 ?page=N，不是 JS 渲染，因此无需 headless chromium。
 *
 * 栏目选取与相关性过滤（宁缺毋滥）:
 *   - 只抓「公司新闻 /news.html」全部 4 页（43 条）；
 *     「展会新闻 /news02.html」整类为参展邀请、展会指南、展会回顾等广告软文，整类不抓。
 *   - 先按分类白名单（仅「公司新闻」），再对标题过排除正则（团建/拓展/年会/乔迁/年会庆典/
 *     感恩/放假/节日贺词/专利诉讼/渠道声明/销售动员等公司内务与水贴），
 *     最后过包含正则（扫码/条码/二维码/读码/扫描/产品型号/乘车/过闸/公交/地铁/磁悬浮/
 *     智慧交通/智慧医院/物流/零售/新品/开票/智能分类等读码产品与行业应用关键词）；须命中才保留。
 *   - 不使用页脚「官方商城·天猫/京东」等商城入口；站点无招聘/灌水栏目，无需处理。
 *
 * 输出: JSON 数组到 stdout，元素 {title, url, pubDate?, summary?, source?}，url 为绝对地址。
 * 请求克制: 共 4 个请求（4 个分页页），串行、常规 User-Agent。
 */

const BASE = 'https://www.superlead.com'
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36'

interface Entry {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
}

interface ParsedItem {
  href: string
  title: string
  date: string
  summary: string
  category: string
}

/** 站点常用 HTML 具名实体 */
const NAMED: Record<string, string> = {
  lt: '<',
  gt: '>',
  quot: '"',
  amp: '&',
  apos: "'",
  nbsp: ' ',
  ldquo: '\u201C',
  rdquo: '\u201D',
  lsquo: '\u2018',
  rsquo: '\u2019',
  mdash: '\u2014',
  ndash: '\u2013',
  hellip: '\u2026',
  middot: '\u00B7',
  bull: '\u2022',
  trade: '\u00AE',
}

/** 解码 HTML 实体（数字/十六进制引用 + 常见具名实体） */
function decodeEntities(s: string): string {
  let out = s.replace(/&#x([0-9a-f]+);/gi, (_, h: string) => {
    const cp = parseInt(h, 16)
    return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '_'
  })
  out = out.replace(/&#(\d+);/g, (_, d: string) => {
    const cp = parseInt(d, 10)
    return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '_'
  })
  return out.replace(/&([a-zA-Z]{2,10});/g, (m, n: string) => NAMED[n.toLowerCase()] ?? m)
}

/** 去标签、实体解码、压空白 */
function plain(html: string): string {
  return decodeEntities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
}

/** 相对链接 → 绝对 URL */
function absUrl(href: string): string | null {
  const h = href.trim()
  if (!h || h.startsWith('#') || h.startsWith('javascript:')) return null
  if (/^https?:\/\//i.test(h)) return h
  return BASE + (h.startsWith('/') ? h : `/${h}`)
}

async function fetchHtml(url: string): Promise<string> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'zh-CN,zh;q=0.9',
    },
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`)
  return res.text()
}

/** 从静态 HTML 中解析新闻列表条目（div.item 卡片结构） */
function parseList(html: string): ParsedItem[] {
  const items: ParsedItem[] = []
  const re =
    /<div class="item">\s*<a href="([^"]+)">[\s\S]*?<div class="text">\s*<h3>([\s\S]*?)<\/h3>\s*<div class="date">([\s\S]*?)<\/div>\s*<p>([\s\S]*?)<\/p>[\s\S]*?<div class="bq">([\s\S]*?)<\/div>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(html))) {
    items.push({
      href: m[1],
      title: plain(m[2]),
      date: plain(m[3]),
      summary: plain(m[4]),
      category: plain(m[5]),
    })
  }
  return items
}

/**
 * 分类白名单: 仅保留「公司新闻」。
 * 「展会新闻」整类为参展邀请/展会指南/展会回顾等广告软文（用户不关注），直接丢弃。
 */
function inAllowedCategory(category: string): boolean {
  return category === '公司新闻'
}

/** 排除: 明显不相关的公司内务/水贴/诉讼/贺词/销售动员等 */
const EXCLUDE_RE =
  /团建|拓展|年会|乔迁|庆典|感恩|放假|端午|父亲节|大声说出爱|销售团队|声明|抵制|侵权|专利|瞪羚|合作伙伴|凝聚共识|迎战|同舟共济|挥洒斗志/

/** 保留: 读码OCR 影像设备与扫码读码产品、行业应用动态 */
const INCLUDE_RE =
  /扫码|条码|二维码|读码|扫描|乘车码|乘车|过闸|公交|地铁|磁悬浮|智慧交通|智慧医院|物流|仓储|零售|新品|开票|性能升级|智能分类|相机|影像|摄像头|7100|7180|7200|7208|7280|3300/

function relevant(title: string, category: string): boolean {
  if (!inAllowedCategory(category)) return false
  if (EXCLUDE_RE.test(title)) return false
  return INCLUDE_RE.test(title)
}

/** "2026-04-29" → "2026/4/29 0:0:00"（站点日期只到日，时分秒缺省为 0） */
function fmtDate(d: string): string | undefined {
  const m = d.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/)
  if (!m) return undefined
  return `${m[1]}/${Number(m[2])}/${Number(m[3])} 0:0:00`
}

async function main(): Promise<void> {
  const entries: Entry[] = []
  const seen = new Set<string>()

  // 公司新闻共 4 页（?page=1..4），串行抓取
  const pageUrls = [
    `${BASE}/news.html`,
    `${BASE}/news.html?page=2`,
    `${BASE}/news.html?page=3`,
    `${BASE}/news.html?page=4`,
  ]
  for (const url of pageUrls) {
    const html = await fetchHtml(url)
    for (const it of parseList(html)) {
      const u = absUrl(it.href)
      if (!u || !it.title) continue
      if (seen.has(u)) continue
      if (!relevant(it.title, it.category)) continue
      seen.add(u)
      entries.push({
        title: it.title,
        url: u,
        pubDate: fmtDate(it.date),
        summary: it.summary || undefined,
        source: 'SuperLead斯普锐官网',
      })
    }
  }

  if (entries.length === 0) {
    throw new Error('未解析到任何相关条目（站点结构可能已变化）')
  }
  process.stdout.write(JSON.stringify(entries, null, 2) + '\n')
}

main().catch((err) => {
  console.error(`superlead scraper failed: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
})
