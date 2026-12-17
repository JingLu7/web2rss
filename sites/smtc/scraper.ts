/**
 * web2rss scraper: smtc（SMTC Corporation 官网 https://www.smtc.com/，海外 EMS 电子制造服务商）
 *
 * 抓取分支: A —— 存在官方 RSS(XML) 列表源，直接 fetch，运行期不需要浏览器。
 *   浏览器观察结论(bsk): 站点为服务端渲染（Equisolve/IR 平台），新闻列表直接包含在静态 HTML 中，
 *   无列表/分页 XHR/JSON API（network 仅见 Google Analytics / 字体 / 主题资源等无关请求）。
 *   但页面内嵌官方 RSS: /news-media/in-the-news/rss（68 条）与 /news-media/press-releases/rss（10 条），
 *   字段完整（title/link/pubDate/guid/content:encoded 正文），比 HTML 解析更稳定、更省请求 → 直接抓官方 RSS。
 *   注意: in-the-news feed 的详情链接 path 拼写为 /detal/（站点笔误，会 302 回列表页），
 *   抓取时统一规范化为 /detail/（已实测 200）；2025 Frost&Sullivan 奖项条目指向 CloudFront PDF，保持原 URL。
 *
 * 数据源（共 2 个 RSS，串行请求; 无分页，feed 自身即全量列表）:
 *   1. https://www.smtc.com/news-media/in-the-news/rss   （In the News，68 条）
 *   2. https://www.smtc.com/news-media/press-releases/rss（Press Releases，10 条）
 *
 * 相关性过滤（宁缺毋滥，两级白名单; 命中即保留）:
 *   只保留与「半导体/电子制造装备、检测(AOI/视觉)产品与工艺、行业动态」相关的条目:
 *   自动光学检测(AOI)、检测/质量检测设备(Keyence/Nordson YESTECH/Koh Young)、选择性焊接、
 *   选择性涂覆(conformal coating)、测试维修工具(SigmaQuest) 为强信号(标题+正文均可命中);
 *   行业研究/行业奖项(Frost & Sullivan「Company of the Year」) 仅匹配标题——正文是公司 boilerplate,
 *   含 "circuit board assembly" 等词, 若对正文全量匹配会把财报/融资/会议类条目误收入。
 *   一律丢弃: 财务/投资(H.I.G.、财报、并购)、人事任命、会议出席、慈善/捐赠/高尔夫/马拉松/社区活动、
 *   环保举措(光伏/节水/回收)、精益生产(lean/incito 咨询)、人员招聘/实习、销售策略、
 *   数据存储/供应链软件(Actifio/RapidResponse)、军工资质(DCAA/AS9100/部队订单)、专访(PR interview)。
 *   站点无商城/招聘栏目; /about/careers 与 LinkedIn 入口一律不抓。
 *
 * 输出: JSON 数组到 stdout，元素 {title, url, pubDate?, summary?, source?}；
 *   url 为绝对地址; pubDate 为 "YYYY/M/D H:mm:ss"（北京时间，feed pubDate 为 RFC822，解析失败则缺省）。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36'

const FEEDS: { url: string; source: string }[] = [
  { url: 'https://www.smtc.com/news-media/in-the-news/rss', source: 'SMTC Corporation - In the News' },
  { url: 'https://www.smtc.com/news-media/press-releases/rss', source: 'SMTC Corporation - Press Releases' },
]

interface Entry {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
}

/** 强信号（命中 标题+正文 即保留）: AOI/检测设备/检测工艺等硬装备相关 */
const STRONG: RegExp[] = [
  /automated optical inspection/i,
  /\baoi\b/i,
  /optical inspection/i,
  /koh young/i,
  /nordson/i,
  /yestech/i,
  /keyence/i,
  /conformal coating/i,
  /selective soldering/i,
  /sigmaquest/i,
  /sigmasure/i,
  /repair insight/i,
]

/** 行业信号（仅匹配标题）: 行业研究/行业奖项（正文含 PCBA 等公司业务描述，不能单独作为依据） */
const TITLE_ONLY: RegExp[] = [
  /company of the year/i,
  /frost\s*(?:&|and)\s*sullivan/i,
]

async function fetchText(url: string): Promise<string> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
    headers: { 'User-Agent': UA, Accept: 'application/rss+xml, application/xml, text/xml, */*' },
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`)
  return await res.text()
}

/** 解 XML/HTML 实体（含常见命名单元）; 处理 CDATA */
const NAMED: Record<string, string> = {
  ndash: '–',
  mdash: '—',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  hellip: '…',
  reg: '®',
  copy: '©',
  nbsp: ' ',
}

function unescapeXml(s: string): string {
  let t = s.trim()
  t = t.replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '')
  return t
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&([a-z]+);/gi, (m, name: string) => NAMED[name.toLowerCase()] ?? m)
    .replace(/&amp;/g, '&')
}

/** 剥 HTML 标签 → 纯文本摘要 */
function htmlToText(s: string): string {
  return unescapeXml(s.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim()
}

/** RFC822 → "YYYY/M/D H:mm:ss"（北京 +08:00）; 解析失败返回 undefined */
function toBeijing(s: string | undefined): string | undefined {
  if (!s) return undefined
  const d = new Date(s.trim())
  if (Number.isNaN(d.getTime())) return undefined
  const b = new Date(d.getTime() + 8 * 3600 * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${b.getUTCFullYear()}/${b.getUTCMonth() + 1}/${b.getUTCDate()} ${pad(b.getUTCHours())}:${pad(
    b.getUTCMinutes(),
  )}:${pad(b.getUTCSeconds())}`
}

function normUrl(u: string): string {
  return u.replace(/\/in-the-news\/detal\//, '/in-the-news/detail/')
}

function parseFeed(xml: string, source: string): Entry[] {
  const items = xml.match(/<item>[\s\S]*?<\/item>/g) ?? []
  const out: Entry[] = []
  for (const m of items) {
    const g = (tag: string) => {
      const r = m.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`))
      return r ? r[1] : undefined
    }
    const title = unescapeXml(g('title') ?? '').replace(/\s+/g, ' ').trim()
    const link = (g('link') ?? g('guid') ?? '').trim()
    if (!title || !link) continue
    const url = normUrl(link)
    if (!/^https?:/i.test(url)) continue
    const pubDate = toBeijing(g('pubDate'))
    const encoded = g('content:encoded')
    const summary = encoded ? htmlToText(encoded).slice(0, 400) || undefined : undefined
    out.push({ title, url, pubDate, summary, source })
  }
  return out
}

export async function main() {
  const all: Entry[] = []
  for (const feed of FEEDS) {
    try {
      const xml = await fetchText(feed.url)
      all.push(...parseFeed(xml, feed.source))
    } catch (e) {
      console.error(`warn: 抓取失败 ${feed.url}: ${String(e)}`)
    }
  }

  // 相关性白名单过滤（宁缺毋滥: 强信号看标题+正文, 行业信号只看标题）
  const kept = all.filter((e) => {
    const body = e.summary ?? ''
    const titleHit = TITLE_ONLY.some((re) => re.test(e.title))
    const strongHit = STRONG.some((re) => re.test(e.title) || re.test(body))
    return titleHit || strongHit
  })

  // 去重（按 url），保持 feed 原始顺序（新→旧）
  const seen = new Set<string>()
  const result = kept.filter((e) => (seen.has(e.url) ? false : (seen.add(e.url), true)))

  if (result.length < 5) {
    console.error(`warn: 过滤后条目不足 5 条（${result.length}）`)
  }
  console.log(JSON.stringify(result, null, 2))
}

main().catch((e) => {
  console.error(`smtc scraper failed: ${String(e)}`)
  process.exit(1)
})
