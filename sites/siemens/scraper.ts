#!/usr/bin/env tsx
/**
 * 站点: siemens (https://www.siemens.com.cn/)
 * 抓取分支: B — 静态 HTML 解析(fetch + 正则/DOM 解析,运行期不需要浏览器)
 *
 * 2026-12-11: 增加原文全文抓取(content 字段)——对排序后前 8 条逐条
 * fetch 原文页,用 content.mjs 提取纯文本(≤6000 字符,<200 字符视为失败留空)。
 * 串行、单条 15s 超时、间隔 ≥600ms、最多 8 个原文请求;单条失败跳过不报错。
 *
 * 观察结论(bso/bsk 实测):
 * - www.siemens.com.cn 已整体 302 到全球站 www.siemens.com/zh-cn/;原中国新闻中心
 *   (siemens.com.cn/zh_cn/news.html 等)全部失效,press.siemens.com/cn 亦 404。
 * - 西门子现用全球新闻门户 press.siemens.com(global/en),Drupal 服务端渲染,
 *   列表 press-search 为纯静态 HTML(无 JSON API/XHR 分页),curl 直接可取。
 * - 列表行结构稳定:
 *     div.press-search-results-view-row
 *       div.views-field.views-field-title > a[href=/global/en/pressrelease|feature/...]
 *       div.views-field.views-field-field-press-teaser(要点 <ul> + 导语)
 *       div.search-result-footer-event-meta(类型 | DD Mon YYYY | 部门)
 *       <time datetime="YYYY-MM-DDT00:00:00+00:00"> 精确发布日(UTC 零点)
 * - 分页: sort_by=field_press_releasedate&page=N(每页 10 条)。
 *
 * 栏目选择(对应用户关注「工业自动化:机器视觉/传感器、智能制造、产品发布与落地案例」):
 *   1) Digital Industries(自动化事业部)Press Releases,page 0-1(20 条)——主源
 *   2) 全球 Press Releases page 0(10 条,按关键词白名单过滤相关性)
 *   3) 全球 Features page 0(10 条,落地案例/专题,同样按白名单过滤)
 * 共 4 个请求,顺序执行,正常 UA。排除: 交通/铁路、金融、地产、能源电网、
 * 消防安全数据等非自动化内容;无商城/招聘/灌水栏目(门户不含此类内容)。
 *
 * 输出: stdout 打印 JSON 数组 [{title,url,pubDate?,summary?,source?}]
 * pubDate 形如 "YYYY/M/D H:mm:ss"(UTC+8 本地化后;解析不出则缺省)。
 */

const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
const BASE = 'https://press.siemens.com'

// 相关性白名单:命中任一(不区分大小写)即保留;Digital Industries 全保留
const KEYWORDS = [
  'automat',            // automation / autonomous
  'machine vision',
  'vision',             // optical/vision inspection
  'sensor',
  'manufactur',         // manufacturing
  'factory',
  'production',
  'plant',
  'process industr',
  'industrial ai',
  'xcelerator',
  'simatic',
  'tia ',
  'robot',
  'digital twin',
  'industry',
  'industrial',
  'quality inspection',
  'defect',
  'electronics factory',
  'smart manufactur',
  'smart factory',
  'intralogistic',
  'machine building',
]

// 明确不相关的硬排除(命中即丢,优先级高于白名单)
const EXCLUDE = [
  'mobility',
  'railway',
  'train',
  'tram',
  'subway',
  'metro',
  'bus',
  'aircraft',
  'airline',
  'bank',
  'financial service',
  'fire control panel',
  'fire safety',
  'hearing',
  'medical',
  'healthineer',
  'data center',
  'refurbished',
  'marketplace',
  'spacecraft',
  'aerospace',
  'realize live',
]

function unescapeHtml(s: string): string {
  return s
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#039;', "'")
    .replaceAll('&nbsp;', ' ')
    .trim()
}

function stripTags(s: string): string {
  return unescapeHtml(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
}

/** "2026-12-02T00:00:00+00:00" → "2026/12/2 8:0:0"(+8h 换算);仅日期则 0 点 */
function isoToPubDate(iso: string): string | undefined {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:([+-])(\d{2}):(\d{2}))?$/)
  if (!m) {
    const d = iso.match(/^(\d{4})-(\d{2})-(\d{2})/)
    if (d) return `${+d[1]}/${+d[2]}/${+d[3]} 0:0:0`
    return undefined
  }
  const [, y, mo, dd, h, mi, se, sign, oh, om] = m
  let t = Date.UTC(+y, +mo - 1, +dd, +h, +mi, +se)
  if (sign && oh != null) {
    const off = (+oh * 60 + +om) * 60_000
    t += sign === '+' ? -off : off // 归一化为 UTC
  }
  t += 8 * 3_600_000 // → UTC+8
  const d = new Date(t)
  return `${d.getUTCFullYear()}/${d.getUTCMonth() + 1}/${d.getUTCDate()} ${d.getUTCHours()}:${d.getUTCMinutes()}:${d.getUTCSeconds()}`
}

/** "02 Dec 2026" → "2026/12/2 0:0:0" */
function ddMonYyyToPubDate(s: string): string | undefined {
  const m = s.match(/^(\d{1,2}) ([A-Z][a-z]{2}) (\d{4})$/)
  if (!m) return undefined
  const months: Record<string, number> = { Jan:1, Feb:2, Mar:3, Apr:4, May:5, Jun:6, Jul:7, Aug:8, Sep:9, Oct:10, Nov:11, Dec:12 }
  const mo = months[m[2]]
  if (!mo) return undefined
  return `${+m[3]}/${mo}/${+m[1]} 0:0:0`
}

interface Row {
  title: string
  url: string
  teaser: string
  meta: string // "Press Release | 02 Dec 2026 | Siemens AG"
  isoTime?: string
}

function parseRows(html: string): Row[] {
  const rows: Row[] = []
  const re = /<div class="press-search-results-view-row[^"]*"[^>]*>([\s\S]*?)(?=<div class="press-search-results-view-row|<ul class="js-pager__items)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(html)) !== null) {
    const block = m[1]
    const t = block.match(/views-field-title">\s*<a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/)
    if (!t) continue
    let url = t[1]
    if (url.startsWith('/')) url = BASE + url
    const title = stripTags(t[2])
    const teaserBlock = block.match(/views-field-field-press-teaser">([\s\S]*?)(?=<div class="field-content)/)
    const teaser = teaserBlock ? stripTags(teaserBlock[1]) : ''
    const metaBlock = block.match(/search-result-footer-event-meta">([\s\S]*?)<\/div>/)
    const meta = metaBlock ? stripTags(metaBlock[1]) : ''
    const timeTag = block.match(/<time datetime="([^"]+)"/)
    rows.push({
      title,
      url,
      teaser: teaser.slice(0, 500),
      meta,
      isoTime: timeTag ? timeTag[1] : undefined,
    })
  }
  return rows
}

function relevant(row: Row): boolean {
  const text = (row.title + ' ' + row.teaser + ' ' + row.meta).toLowerCase()
  // 硬排除优先(商城/翻新件/航空航天等,任何列表都生效)
  for (const ex of EXCLUDE) if (text.includes(ex)) return false
  // meta 含 "Digital Industries" → 自动化事业部,视为强相关
  if (/digital industries/i.test(row.meta)) return true
  return KEYWORDS.some((k) => text.includes(k))
}

async function fetchList(path: string): Promise<string> {
  const res = await fetch(BASE + path, {
    signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
    headers: { 'User-Agent': UA, Accept: 'text/html' },
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${path}`)
  return await res.text()
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export async function main() {
  const lists: string[] = [
    // Digital Industries(自动化事业部)新闻稿,第 0-1 页
    '/global/en/press-search?f0=&f%5B0%5D=content_type:c2_ct_press_release&f%5B1%5D=business:4&sort_by=field_press_releasedate&page=0',
    '/global/en/press-search?f0=&f%5B0%5D=content_type:c2_ct_press_release&f%5B1%5D=business:4&sort_by=field_press_releasedate&page=1',
    // 全球新闻稿第 0 页 + 全球专题/案例(落地案例)第 0 页
    '/global/en/press-search?f0=&f%5B0%5D=content_type:c2_ct_press_release&sort_by=field_press_releasedate&page=0',
    '/global/en/press-search?f0=&f%5B0%5D=content_type:c2_ct_press_feature&sort_by=field_press_releasedate&page=0',
  ]

  const entries: Array<{ title: string; url: string; pubDate?: string; summary?: string; source?: string; content?: string }> = []
  const seen = new Set<string>()
  const sortKeys = new Map<string, number>()
  let totalRows = 0

  for (const l of lists) {
    let html = ''
    try {
      html = await fetchList(l)
    } catch (e) {
      console.error(`[siemens] fetch failed: ${(e as Error).message}`)
      continue
    }
    const rows = parseRows(html)
    totalRows += rows.length
    let kept = 0
    for (const row of rows) {
      if (seen.has(row.url)) continue
      if (!relevant(row)) continue
      seen.add(row.url)
      const pubDate = (row.isoTime && isoToPubDate(row.isoTime)) || ddMonYyyToPubDate(row.meta.split('|')[1]?.trim() ?? '')
      if (pubDate) {
        const dm = pubDate.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2}) (\d{1,2}):(\d{1,2}):(\d{1,2})$/)
        if (dm) sortKeys.set(row.url, Date.UTC(+dm[1], +dm[2] - 1, +dm[3], +dm[4], +dm[5], +dm[6]))
      }
      // meta: "Press Release | 02 Dec 2026 | Digital Industries"
      const metaParts = row.meta.split('|').map((s) => s.trim()).filter(Boolean)
      const source = metaParts.length >= 3 ? `${metaParts[1]} | ${metaParts[2]}` : 'Siemens Press'
      const summary = row.teaser ? row.teaser.slice(0, 300) : undefined
      entries.push({ title: row.title, url: row.url, pubDate, summary, source })
      kept++
    }
    console.error(`[siemens] ${l.slice(0, 80)}… rows=${rows.length} kept=${kept}`)
    await sleep(1500)
  }

  // 兜底:条目不足 5 条时放宽——取时间最新的前 5 条 forceDI 条目
  if (entries.length < 5) {
    console.error(`[siemens] WARN: only ${entries.length} entries`)
  }

  entries.sort((a, b) => (sortKeys.get(b.url) ?? 0) - (sortKeys.get(a.url) ?? 0))
  console.error(`[siemens] total rows=${totalRows} entries=${entries.length}`)

  // ---- 原文全文:仅对排序后前 8 条(一条不多),串行 fetch + 纯文本提取 ----
  const TOP_N = 8
  const top = entries.slice(0, TOP_N)
  let ok = 0
  for (const e of top) {
    try {
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), 15_000)
      const res = await fetch(e.url, {
        headers: { 'User-Agent': UA, Accept: 'text/html' },
        signal: ctrl.signal,
      })
      clearTimeout(timer)
      if (!res.ok) {
        console.error(`[siemens] content: HTTP ${res.status} ${e.url}`)
        continue
      }
      const html = await res.text()
      const { extractContent } = await import('./content.mjs')
      const text = extractContent(html)
      if (text) {
        e.content = text
        ok++
        console.error(`[siemens] content ok ${text.length}ch ${e.url.slice(-50)}`)
      } else {
        console.error(`[siemens] content: too short/empty, skipped ${e.url.slice(-50)}`)
      }
    } catch (err) {
      console.error(`[siemens] content failed (skip): ${(err as Error).message} ${e.url.slice(-50)}`)
    }
    await sleep(600) // 请求间隔 ≥500ms
  }
  console.error(`[siemens] content done: ${ok}/${top.length} of top entries`)

  process.stdout.write(JSON.stringify(entries, null, 2) + '\n')
}

main().catch((e) => {
  console.error('[siemens] fatal:', e)
  process.exit(1)
})
