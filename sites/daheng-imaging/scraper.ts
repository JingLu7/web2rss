#!/usr/bin/env tsx
/**
 * web2rss scraper: daheng-imaging (大恒图像, https://www.daheng-imaging.com/)
 *
 * 站点观察结论(2026-12-06 首建;2026-12-10 复测更新):
 * - 站点带阿里云 WAF(aliyun_waf_aa + acw_sc__v2 挑战脚本),但**仅按 UA 特征拦截**:
 *   带完整 "Chrome/131..." UA 的请求返回 ~23KB 挑战页;简短 UA(如 "Mozilla/5.0")
 *   或无 UA 时直出真实页面(列表页 ~160KB、文章页 ~140KB,均为服务端直出)。
 * - 列表:`https://www.daheng-imaging.com/news/?page=N`(显示页1 = ?page=0,
 *   其后 ?page=2、?page=3 … 共 24 页,页间无重叠)。主列表在 `div.wrap.news_04`,
 *   每条 <li><a href="/show-43-…">,含日期/标题/摘要。
 * - 栏目:产品动态(catid=43, /news/)、市场活动(catid=44)、公司新闻(catid=45)。
 *   用户关注「工业相机:大恒图像相机/成像产品发布、行业动态与视觉检测案例」→
 *   抓 /news/ 产品动态列表;商城/招聘等不在列表内,仍做防御性过滤。
 * - 文章页正文容器:`div.wrap.nxq_02`(nxq_01 为标题区、nxq_04 为"相关推荐",
 *   均排除)。正文为服务端直出 HTML,纯 fetch 即可提取,无需 JS 渲染。
 *
 * 抓取分支(2026-12-10 起):
 *   A. 主分支:纯 fetch(简短 UA "Mozilla/5.0",15s 超时,串行,间隔 ≥500ms)。
 *      列表 3 页 + 前 8 条原文页,全站原文请求 ≤8(≤10 限额)。
 *   B. 兜底:若某 URL 的 fetch 命中 WAF 挑战页/失败,对该 URL 改用
 *      `chromium --headless=new --dump-dom`(同样传简短 UA)渲染后解析;
 *      单条兜底超时 30s,失败即跳过该条,绝不让整站失败。
 *      (2026-12-10 实测本机 chromium 网络栈对该站 SSL 握手被重置,兜底
 *       大概率失败,故仅作保险,不影响主分支产出。)
 *
 * 全文(content 字段):仅对列表前 8 条抓原文,提取纯文本(见 content.mjs),
 *   截断 6000 字符;<200 字符视为失败留空。gen-rss.mjs 写入 <content:encoded>。
 *
 * 运行方式: npx tsx sites/daheng-imaging/scraper.ts   (stdout = JSON 数组)
 */

import { execFileSync } from 'node:child_process'
import { extractArticleText, looksLikeWaf } from './content.mjs'
// 2026-12-11 10-task 批二 2.0:chromium 二进制收口(原先各站写死 /snap/bin/chromium,
// 本机 snap chromium 已坏;收口到 scripts/chromium-bin.ts,优先 google-chrome)。
import { resolveChromiumBin, chromiumProfileDir } from '../../scripts/chromium-bin.ts'

const UA = 'Mozilla/5.0' // 简短 UA 可过阿里云 WAF(完整 Chrome UA 会触发挑战页)
const CHROMIUM = resolveChromiumBin() ?? '/snap/bin/chromium'
const LIST_URL = 'https://www.daheng-imaging.com/news/?page='
const SOURCE = '大恒图像·产品动态'
const PAGES = [0, 2, 3] // 显示页 1、2、3(第一页的 query 值是 0)
const MIN_ITEMS = 5
const CONTENT_LIMIT = 8 // 只抓列表前 8 条原文(硬约束:绝不碰第 9 条及以后)
const FETCH_TIMEOUT_MS = 15_000
const CHROMIUM_TIMEOUT_MS = 30_000
const REQUEST_GAP_MS = 600 // ≥500ms 请求间隔

type Entry = {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
  content?: string
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** 用 headless chromium 取渲染后 DOM(WAF 兜底分支;传简短 UA) */
function dumpDom(url: string): string {
  return execFileSync(
    CHROMIUM,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--hide-scrollbars',
      // 2026-12-12 10-task 批二降权配套:chrome headless 在 bwrap 沙箱内必须显式
      // --user-data-dir(沙箱里 HOME 指站点可写区时 chrome 拒绝起,报「Failed to
      // create a unique user data directory」)。profile 固定到站内 .chrome-profile。
      `--user-data-dir=${chromiumProfileDir('daheng-imaging')}`,
      '--dump-dom',
      `--user-agent=${UA}`,
      '--virtual-time-budget=15000',
      url,
    ],
    {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      timeout: CHROMIUM_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  )
}

const cleanDate = (d: string) => {
  const m = d.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!m) return undefined
  // "2026-11-19" → "2026/11/19 00:00:00"
  return `${m[1]}/${Number(m[2])}/${Number(m[3])} 00:00:00`
}

/** 从 HTML 中解析 news_04 主列表条目(fetch 直出与 chromium 渲染 DOM 同构) */
function parseList(html: string): Entry[] {
  // 限定在主列表区段: news_04 之后、分页块 pagesfr1 之前
  const start = html.indexOf('news_04')
  const end = html.indexOf('pagesfr1', start)
  if (start === -1 || end === -1 || end <= start) return []
  const seg = html.slice(start, end)

  const entries: Entry[] = []
  const liRe = /<li>\s*<a href="([^"]+)">([\s\S]*?)<\/a>\s*<\/li>/g
  let m: RegExpExecArray | null
  while ((m = liRe.exec(seg)) !== null) {
    const href = m[1]
    const body = m[2]
    if (!/^\/show-43-\d+(-\d+)*\.html$/.test(href)) continue // 只要 catid=43 产品动态
    const dateM = body.match(/<span class="sp1"><i>(\d{4}-\d{2}-\d{2})<\/i>/)
    const titleM = body.match(/<span class="sp2">([\s\S]*?)<\/span>/)
    const summM = body.match(/<span class="sp3">([\s\S]*?)<\/span>/)
    const title = titleM ? decodeEntities(titleM[1]) : ''
    if (!title) continue
    const summary = summM ? decodeEntities(summM[1]).replace(/\.\.\.$/, '') : undefined
    const entry: Entry = {
      title,
      url: `https://www.daheng-imaging.com${href}`,
      pubDate: dateM ? cleanDate(dateM[1]) : undefined,
      source: SOURCE,
    }
    if (summary) entry.summary = summary
    entries.push(entry)
  }
  return entries
}

const decodeEntities = (s: string) =>
  s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

/** 防御性过滤:丢弃明显不相关条目(广告/商城/招聘/灌水);本列表页均为产品动态,
 *  这里只做轻量关键词兜底,防止栏目改版后混入无关内容。 */
function isRelevant(e: Entry): boolean {
  const t = e.title
  if (/招聘|诚聘|岗位|简历|实习|offer/i.test(t)) return false
  if (/商城|购物车|促销|优惠券|秒杀|代金券|折扣价/i.test(t)) return false
  if (/^广告$|赞助|软文/i.test(t)) return false
  // 必须是站内文章页
  if (!/^https:\/\/www\.daheng-imaging\.com\/show-\d+(-\d+)*\.html$/.test(e.url)) return false
  return true
}

/** 纯 fetch 一个 URL;WAF 挑战页/非 2xx/超时 → null(由调用方决定是否兜底) */
async function fetchPage(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' },
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    if (!res.ok) {
      console.error(`daheng-imaging: fetch ${url} HTTP ${res.status}`)
      return null
    }
    const html = await res.text()
    if (looksLikeWaf(html)) {
      console.error(`daheng-imaging: fetch ${url} 命中 WAF 挑战页(${html.length}b)`)
      return null
    }
    return html
  } catch (err) {
    console.error(`daheng-imaging: fetch ${url} 失败: ${(err as Error).message}`)
    return null
  }
}

/** 列表页:fetch 优先,命中 WAF/失败时 chromium 兜底;均失败返回 null */
async function fetchListPage(url: string): Promise<string | null> {
  const html = await fetchPage(url)
  if (html && html.includes('news_04')) return html
  try {
    const dom = dumpDom(url)
    if (dom.includes('news_04')) return dom
    console.error(`daheng-imaging: chromium 兜底 ${url} 无主列表标记`)
  } catch (err) {
    console.error(`daheng-imaging: chromium 兜底 ${url} 失败: ${(err as Error).message}`)
  }
  return null
}

/** 原文页:fetch 优先,WAF/失败时 chromium 兜底;提取纯文本(≤6000 字符),
 *  失败/过短返回 undefined(该条留空 content,不报错) */
async function fetchContent(url: string): Promise<string | undefined> {
  let html = await fetchPage(url)
  if (!html) {
    try {
      html = dumpDom(url)
    } catch (err) {
      console.error(`daheng-imaging: chromium 兜底 ${url} 失败: ${(err as Error).message}`)
      html = null
    }
  }
  if (!html) return undefined
  const text = extractArticleText(html)
  return text ?? undefined
}

async function main(): Promise<void> {
  const all: Entry[] = []
  for (const p of PAGES) {
    try {
      const html = await fetchListPage(`${LIST_URL}${p}`)
      if (html) all.push(...parseList(html))
    } catch (err) {
      console.error(`daheng-imaging: 抓取 ${LIST_URL}${p} 失败: ${(err as Error).message}`)
    }
    await sleep(REQUEST_GAP_MS) // 限速,顺序抓取,不并发
  }

  // 去重(按 url),保持列表页的新→旧顺序
  const seen = new Set<string>()
  const out: Entry[] = []
  for (const e of all) {
    if (seen.has(e.url)) continue
    seen.add(e.url)
    if (!isRelevant(e)) continue
    out.push(e)
  }

  if (out.length < MIN_ITEMS) {
    console.error(`daheng-imaging: 条目不足(${out.length} < ${MIN_ITEMS}),站点结构可能已变化或被 WAF 拦截`)
    process.exit(1)
  }

  // 原文全文:仅列表前 8 条(硬约束,一条不多;总数不足 8 则只抓现有条数)
  const top = out.slice(0, CONTENT_LIMIT)
  let got = 0
  for (const e of top) {
    try {
      const text = await fetchContent(e.url)
      if (text && text.length >= 200) {
        e.content = text
        got++
      }
    } catch (err) {
      console.error(`daheng-imaging: 正文提取 ${e.url} 异常: ${(err as Error).message}`)
    }
    await sleep(REQUEST_GAP_MS)
  }
  console.error(`daheng-imaging: 全文 ${got}/${top.length} 条(前 ${CONTENT_LIMIT} 条内)`)

  process.stdout.write(JSON.stringify(out, null, 2))
}

main().catch((err) => {
  console.error(`daheng-imaging: 抓取失败: ${(err as Error).stack ?? err}`)
  process.exit(1)
})