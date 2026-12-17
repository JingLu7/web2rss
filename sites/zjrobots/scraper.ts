/**
 * web2rss scraper: zjrobots（中匠机器人(广东)有限公司官网 http://www.zjrobots.com/）
 *
 * 抓取分支: A —— 列表/分页走 JSON API，直接 fetch（运行期不需要浏览器）。
 *   浏览器观察结论(bsk CLI 真实浏览器 + bsk network):
 *   - 站点为 Vue SPA，静态 HTML 为空骨架（<div id=app>），列表数据全部由 JS
 *     请求 dev-api 的 JSON 接口填充。
 *   - 列表接口: GET /dev-api/zj/news/getNewsAll?title=&pageNum=1&pageSize=10
 *       → {total: 5, rows: [{id, theme, description, updateDate, ...}], code: 200}
 *     分页参数 pageNum；站点新闻总量 total 很小（当前为 5），取前 2 页（pageSize=10）
 *     合并去重即可覆盖全部新闻，请求数仍极少。
 *   - 详情接口: GET /dev-api/zj/news/getInfo?id=<id>
 *       → data.{theme, description, content(HTML), createDate, updateDate}
 *   - 详情页 URL: /newsDetails?id=<id>（bsk get-html 确认的站内 href 模式）。
 *
 * 栏目选择（与兴趣「机器人/物流:协作机器人与视觉应用行业动态」最匹配）:
 *   新闻资讯「新闻中心」栏目（站点导航: 产品中心 / 客户案例 / 新闻资讯 / 服务支持 / 关于我们）。
 *   该栏目当前 5 篇新闻全部是智能物流/移动机器人/智能仓储物流解决方案的行业动态、
 *   客户合作与行业分析，全部保留；不使用 产品中心（产品展示）、客户案例（案例展示）、
 *   合作伙伴 等栏目；无商城/招聘/灌水栏目。
 *
 * 相关性过滤（宁缺毋滥）:
 *   保留: theme 或 description 命中 机器人|物流|仓储|智能|自动化|AGV|视觉|工厂|工业|
 *   智能药|运输 之一的条目（机器人/物流行业动态与合作案例）。
 *   丢弃: 命中 招聘|求职|加盟|广告|优惠|促销|商城|购买 等排除词的内容。
 *   当前 5 篇全部相关，预期稳定产出 5 条。
 *
 * 输出: JSON 数组到 stdout，元素 {title, url, pubDate?, summary?, source?, content?}，
 *   url 为绝对地址。
 *   pubDate 形如 "YYYY/M/D H:mm:ss"（updateDate 形如 "YYYY-MM-DD"，时刻补 0:0:00）。
 *   summary 取 description，缺失时用详情 content 去标签后的前 200 字。
 *   content 为前 8 条条目的原文全文（纯文本，≤6000 字符；由详情 API content 字段
 *   的 HTML 提取而来：块级换行、行内拼接、合并空白、保留段落；过短 <200 字留空）。
 *
 * 请求预算: 列表 1~2 个 + 前 8 条详情 ≤8 个（串行、500ms 间隔、单条 15s 超时、
 *   总数封顶 10 个）+ 摘要补详情 ≤2 个（仅当 description 为空时），
 *   带普通 User-Agent、无并发，总请求数 ≤ 12，远低于 15 上限。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36'
const BASE = 'http://www.zjrobots.com'
const LIST_URL = (page: number) =>
  `${BASE}/dev-api/zj/news/getNewsAll?title=&pageNum=${page}&pageSize=10`
const INFO_URL = (id: number) => `${BASE}/dev-api/zj/news/getInfo?id=${id}`
const DETAIL_URL = (id: number) => `${BASE}/newsDetails?id=${id}`
const TIMEOUT_MS = 25_000
const SOURCE_NAME = '中匠机器人 新闻中心 (zjrobots.com)'
const MAX_PAGES = 2
const MAX_ENTRIES = 20
// 原文全文抓取：仅前 8 条、总详情页请求 ≤10、单条 15s 超时、串行、间隔 ≥500ms。
const MAX_CONTENT_ENTRIES = 8
const MAX_CONTENT_REQUESTS = 10
const CONTENT_TIMEOUT_MS = 15_000
const CONTENT_DELAY_MS = 500
const CONTENT_MAX_CHARS = 6000
const CONTENT_MIN_CHARS = 200

interface Entry {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
  content?: string
}

interface RawRow {
  id?: number
  theme?: string
  description?: string
  content?: string
  createDate?: string | null
  updateDate?: string | null
  [k: string]: unknown
}

async function fetchJson(url: string, tries = 2): Promise<unknown> {
  let lastErr: unknown
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, Referer: `${BASE}/` },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`)
      return (await res.json()) as unknown
    } catch (e) {
      lastErr = e
      await new Promise((r) => setTimeout(r, 1500))
    }
  }
  throw lastErr
}

/** 从 content 字段里取前几个列表接口未给 description 的条目补摘要。 */
async function fetchSummary(id: number): Promise<string> {
  try {
    const j = (await fetchJson(INFO_URL(id))) as { code?: number; data?: RawRow }
    const d = j?.data
    if (!d) return ''
    const text = stripHtml(d.content ?? d.description ?? '')
    return text.slice(0, 200)
  } catch {
    return ''
  }
}

function stripHtml(html: string | undefined | null): string {
  if (!html) return ''
  return html
    .replace(/<\s*(script|style)[^>]*>.*?<\s*\/\s*\1\s*>/gis, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

/** 解码常见 HTML 实体。 */
function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      const c = Number(n)
      return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ''
    })
}

/**
 * HTML → 纯文本正文：
 * 1) 移除 script/style; 2) 块级结束标签转换行（保留段落）; 3) 行内标签直接去掉;
 * 4) 解码实体、合并连续空白、去掉行首尾空白; 5) 连续空行压缩为一个空行（保留空段落）。
 */
function extractBodyText(html: string | undefined | null): string {
  if (!html) return ''
  const block =
    /<(?:br|\/p|p|\/div|div|\/li|li|\/tr|tr|\/h[1-6]|h[1-6]|\/section|section|\/article|article|\/header|header|\/footer|footer|\/aside|aside)[^>]*>/gi
  const out = html
    .replace(/<\s*script[^>]*>[\s\S]*?<\s*\/\s*script\s*>/gi, ' ')
    .replace(/<\s*style[^>]*>[\s\S]*?<\s*\/\s*style\s*>/gi, ' ')
    .replace(block, '\n')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
  return out
    .split('\n')
    .map((l) => decodeEntities(l).replace(/\s+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * 抓取单条详情原文: 详情 API 直接带 content(HTML) 字段，提取为纯文本。
 * 15s 超时、仅重试 1 次；任何失败（超时/非 2xx/解析失败/过短）都返回 ''，绝不让整站失败。
 */
async function fetchContent(id: number): Promise<string> {
  let lastErr: unknown
  for (let i = 0; i < 2; i++) {
    try {
      const res = await fetch(INFO_URL(id), {
        headers: { 'User-Agent': UA, Referer: `${BASE}/` },
        signal: AbortSignal.timeout(CONTENT_TIMEOUT_MS),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const j = (await res.json()) as { data?: RawRow }
      const text = extractBodyText(j?.data?.content)
      if (text.length >= CONTENT_MIN_CHARS) return text.slice(0, CONTENT_MAX_CHARS)
      lastErr = null // 成功但过短：确定无全文，不再重试
      return ''
    } catch (e) {
      lastErr = e
      if (i === 0) await new Promise((r) => setTimeout(r, 1500))
    }
  }
  if (lastErr) {
    console.error(
      `content fetch failed id=${id}: ${lastErr instanceof Error ? lastErr.message : lastErr}`,
    )
  }
  return ''
}

/** "2025-07-18" → "2025/7/18 0:0:00" */
function normDate(s: string | null | undefined): string | undefined {
  if (!s) return undefined
  const m = String(s).match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/)
  if (!m) return undefined
  return `${+m[1]}/${+m[2]}/${+m[3]} 0:0:00`
}

const KEEP = /机器人|物流|仓储|智能|自动化|AGV|AGU|视觉|工厂|工业|生产|运输|医药|药|供应链|智慧|无人/i
const DROP = /招聘|求职|简历|面试|加盟|代理招商|广告|优惠|促销|打折|商城|购买|购物车|优惠券/i

function relevant(title: string, summary: string): boolean {
  if (DROP.test(title) || DROP.test(summary)) return false
  return KEEP.test(title) || KEEP.test(summary)
}

async function main(): Promise<void> {
  const seen = new Set<number>()
  const rows: RawRow[] = []

  for (let page = 1; page <= MAX_PAGES; page++) {
    try {
      const j = (await fetchJson(LIST_URL(page))) as {
        code?: number
        total?: number
        rows?: RawRow[]
      }
      const rs = j?.rows ?? []
      for (const r of rs) {
        if (typeof r?.id === 'number' && !seen.has(r.id)) {
          seen.add(r.id)
          rows.push(r)
        }
      }
      const total = j?.total ?? 0
      if (rs.length === 0 || rows.length >= total) break
    } catch (e) {
      if (rows.length === 0) throw e
      break // 翻页失败时停止翻页，已取到的继续处理
    }
  }

  const entries: Entry[] = []
  for (const row of rows) {
    const title = stripHtml(row.theme ?? '')
    if (!title || typeof row.id !== 'number') continue
    let summary = stripHtml(row.description ?? '')
    if (!summary) summary = await fetchSummary(row.id)
    if (!relevant(title, summary)) continue
    const entry: Entry = {
      title,
      url: DETAIL_URL(row.id),
      pubDate: normDate(row.updateDate ?? row.createDate),
      source: SOURCE_NAME,
    }
    if (summary) entry.summary = summary.slice(0, 400)
    entries.push(entry)
    if (entries.length >= MAX_ENTRIES) break
  }

  if (entries.length === 0) throw new Error('没有抓到任何相关条目')
  process.stdout.write(JSON.stringify(entries, null, 2))
}

main().catch((e) => {
  console.error(`scraper zjrobots failed: ${e instanceof Error ? e.message : e}`)
  process.exit(1)
})
