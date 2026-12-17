/**
 * web2rss site: autohome (汽车之家)
 *
 * 分支 B —— 静态 HTML 抓取(fetch + 正则/DOM 解析),运行期不需要浏览器。
 *
 * 观察结论(2026-12):
 * - 首页 www.autohome.com.cn 是车型导购入口(选车/报价/经销商),与关注点无关。
 * - 导航区存在「行业」栏目,列表页 https://www.autohome.com.cn/hangye/list/,
 *   标题「最新汽车行业资讯」;分页为 /hangye/list/N/(纯静态 HTML,无 JSON API,
 *   bsk network 观察到的 XHR 全部是广告上报/pv 统计,与列表无关)。
 * - 页面编码 GBK,列表项结构:
 *     <li data-artidanchor="ID">
 *       <a href="//www.autohome.com.cn/news/YYYYMM/ID.html#pvareaid=...">
 *         <h3>标题</h3>
 *         <div class="article-bar"><span class="fn-left">相对/绝对日期</span>...
 *         <p>[汽车之家 行业] 摘要...</p>
 * - 日期形如 "1天前" / "2026-11-28 23:06:28"。
 *
 * 抓取策略: 取 行业 频道前 3 页(3 个请求,顺序执行,带 UA),
 * 只保留与「智能驾驶、车载视觉感知、汽车制造质检」相关的行业动态/落地案例;
 * 「购车手册/导购/价格」类一律丢弃;宁缺毋滥,≥5 条才输出。
 */

const BASE = 'https://www.autohome.com.cn'
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const PAGES = 3

// 关注:智能驾驶、车载视觉感知、汽车制造质检 的行业动态与落地案例
const KWS = [
  '智驾', '智能驾驶', '自动驾驶', '无人驾驶', '无人', '高阶', '领航',
  '端到端', '无图', '泊车', '车位', 'VLA', '世界模型', '智能体',
  '激光雷达', '感知', '视觉', '摄像头', '毫米波', '冗余',
  '座舱', '智舱', '车机', '语音交互',
  '算力', '芯片', '智能计算',
  '质检', '智能制造', '产线', '工厂', '自动化生产',
]
// 明确排除:购车导购/价格促销类标题(用户不关注)
const EXCLUDE = ['购车手册', '值得买', '限时', '起售', '预售']

const entities: Record<string, string> = {
  '&quot;': '"', '&amp;': '&', '&lt;': '<', '&gt;': '>',
  '&#183;': '·', '&hearts;': '♥', '&nbsp;': ' ',
}
function decode(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&[a-z0-9#]+;/g, (m) => entities[m] ?? m)
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function toAbsUrl(href: string): string | null {
  if (!href) return null
  try {
    const u = new URL(href.startsWith('//') ? 'https:' + href : href, BASE)
    if (!u.hostname.endsWith('autohome.com.cn')) return null
    u.hash = ''
    return u.toString().replace(/^http:/, 'https:')
  } catch {
    return null
  }
}

// "2026-11-28 23:06:28" / "2026-11-28" → "2026/M/D H:mm:ss";相对时间按今天推算
function parseDate(raw: string): string | undefined {
  const abs = raw.match(/^(\d{4})[-/\.](\d{1,2})[-/\.](\d{1,2})(?:\s+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/)
  if (abs) {
    const [, y, m, d, h = '12', mi = '0', s = '0'] = abs
    return `${y}/${m}/${d} ${h}:${mi}:${s}`
  }
  const rel = raw.match(/^(\d+)\s*天前$/)
  if (rel) {
    const d = new Date(Date.now() - +rel[1] * 86400000)
    const pad = (x: number) => String(x).padStart(2, '0')
    return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}:00`
  }
  return undefined
}

export function isRelevant(title: string, summary: string): boolean {
  const t = title
  if (EXCLUDE.some((k) => t.includes(k))) return false
  const blob = title + ' ' + summary
  return KWS.filter((k) => blob.includes(k)).length > 0
}

async function fetchPage(n: number): Promise<string> {
  const url = n === 1 ? `${BASE}/hangye/list/` : `${BASE}/hangye/list/${n}/`
  const res = await fetch(url, {
    signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
    headers: { 'user-agent': UA, accept: 'text/html', 'accept-language': 'zh-CN,zh;q=0.9' },
    redirect: 'follow',
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`)
  const buf = new Uint8Array(await res.arrayBuffer())
  return new TextDecoder('gbk').decode(buf)
}

export interface Entry {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
}

export async function scrapePage(n: number): Promise<Entry[]> {
  const html = await fetchPage(n)
  const re =
    /<li\s+data-artidanchor="(\d+)"[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g
  const out: Entry[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(html))) {
    const href = toAbsUrl(m[2])
    if (!href) continue
    const inner = m[3]
    const t = inner.match(/<h3[^>]*>([\s\S]*?)<\/h3>/)
    const d = inner.match(/<span\s+class="fn-left"[^>]*>([\s\S]*?)<\/span>/)
    const s = inner.match(/<p[^>]*>([\s\S]*?)<\/p>/)
    if (!t) continue
    const title = decode(t[1])
    const summary = s ? decode(s[1]).replace(/^\[汽车之家[^\]]*\]\s*/, '') : undefined
    if (!title || title.length < 6) continue
    out.push({
      title,
      url: href,
      pubDate: d ? parseDate(decode(d[1])) : undefined,
      summary: summary ? summary.slice(0, 500) : undefined,
      source: 'autohome',
    })
  }
  return out
}

export async function main(): Promise<void> {
  const all: Entry[] = []
  const seen = new Set<string>()
  for (let n = 1; n <= PAGES; n++) {
    let page: Entry[]
    try {
      page = await scrapePage(n)
    } catch (e) {
      console.error(`scraper: page ${n} failed: ${(e as Error).message}`)
      continue
    }
    for (const e of page) {
      if (!seen.has(e.url)) {
        seen.add(e.url)
        all.push(e)
      }
    }
    // 克制:小停顿,避免并发轰炸
    if (n < PAGES) await new Promise((r) => setTimeout(r, 800))
  }
  const items = all.filter((e) => isRelevant(e.title, e.summary ?? ''))
  if (items.length < 5) {
    console.error(`scraper: 相关条目不足(${items.length}<5),放弃输出`)
    process.exit(1)
  }
  process.stdout.write(JSON.stringify(items, null, 2))
}

// 仅当作为入口运行时执行(被 import 时不跑)
const isMain =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  (process.argv[1].endsWith('scraper.ts') || process.argv[1].endsWith('scraper.js'))
if (isMain) {
  main().catch((e) => {
    console.error(`scraper: ${e?.message ?? e}`)
    process.exit(1)
  })
}
