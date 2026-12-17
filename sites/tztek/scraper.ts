#!/usr/bin/env tsx
/**
 * web2rss scraper: tztek (苏州天准科技, https://www.tztek.com/)
 *
 * 站点观察结论(2026-12-05, browser-skill / bsk CLI 真实浏览器观察):
 * - 传统服务端渲染(SVR)PHP 站点,非 SPA:列表/详情全部在首屏静态 HTML 中
 *   (无 JS 渲染依赖,无 XHR/JSON 数据接口,仅 baidu/sensors 统计脚本)→ 分支 A 不适用。
 * - curl/Node fetch 直连返回 200 且内容完整(无 WAF/瑞数验证)→ 分支 B:
 *   fetch + 正则/DOM 解析即可,运行期无需浏览器。
 * - 栏目定位:顶部导航「新闻资讯」→ https://www.tztek.com/news(「新闻中心」)。
 *   该频道全部为机器视觉/工业测量/缺陷检测领域的产品方案、落地案例与行业动态,
 *   与用户关注高度匹配;频道内不含招聘、广告软文、商城(商城为独立 taobao 链接)、
 *   论坛、视频入口,无需额外排除栏目(仍保留标题黑名单兜底)。
 * - 列表结构(每页 3 条精选横幅 + 12 条标准列表,共 15 条 /news/<id>):
 *     标准列表: <li class="ncbu-le ..."><a href="/news/131" class="ncbu-le-link">
 *                 <div class="nllb-time ..."><p>2026年12月02日</p></div>
 *                 <div class="nllb-tit std-word1">标题</div>
 *                 <div class="nllb-par ..."><p></p></div></a></li>   (列表中无摘要正文)
 *     横幅:     <li class="ys-slick-item ..."><a href="/news/105" class="ncbc-link">
 *                 <div class="nlrb-time ..."><p>…</p></div>
 *                 <div class="nlrb-tit std-h5">标题</div>…</a></li>
 * - 分页:静态分页 <a data-page="2" href="/news-2"> … <a … href="/news-3">,
 *   即 /news、/news-2、/news-3,各页条目不重叠(横幅 3 条可能与其他页重复,按 url 去重)。
 * - 摘要:列表页 nllb-par 为空 → 对前 10 条(按页序/最新优先)抓详情页:
 *     正文容器 <div class="tcbl-editor …">,取其中前若干非空 <p>;
 *     详情页日期 <div class="tcbl-time-par std-word2">2026年12月02日</div>。
 * - 日期格式「YYYY年MM月DD日」(无时间)→ 归一为 "YYYY/M/D H:mm:ss"(时间补 00:00:00)。
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch + 正则解析(列表 3 页 + 前 10 条详情摘要,
 *   单次运行 ~13 个请求;带正常 User-Agent,顺序请求 + 300ms 间隔,无并发)。
 *
 * 运行方式: npx tsx sites/tztek/scraper.ts  (stdout = JSON 数组)
 *   只使用 Node 内置 fetch;无 npm 依赖。
 */

const BASE = 'https://www.tztek.com'
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const SOURCE = '天准科技·新闻资讯'

/** 用户不关注 → 标题黑名单;命中即丢弃 */
const EXCLUDE_RE = /招聘|校招|社招|实习|采购公告|投标|商城|购物车|视频|花絮|广告|软文|展会直播|直播回放/

const LIST_PAGES = ['/news', '/news-2', '/news-3']
const MAX_SUMMARY_FETCHES = 10

type Entry = { title: string; url: string; pubDate?: string; summary?: string; source?: string }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

let requests = 0
async function get(url: string): Promise<string | null> {
  requests++
  try {
    const res = await fetch(url, {
    signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
    headers: { 'user-agent': UA, accept: 'text/html' } })
    if (!res.ok) {
      console.error(`tztek: GET ${url} -> ${res.status}`)
      return null
    }
    return await res.text()
  } catch (e) {
    console.error(`tztek: GET ${url} failed: ${(e as Error).message}`)
    return null
  }
}

/** 「2026年12月02日」→ "2026/12/2 0:0:0" */
function normalizeDate(raw?: string | null): string | undefined {
  if (!raw) return undefined
  const m = raw.match(/(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/)
  if (!m) return undefined
  const dt = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]))
  if (isNaN(dt.getTime())) return undefined
  const [y, mo, d] = [m[1], +m[2], +m[3]]
  return `${y}/${mo}/${d} 00:00:00`
}

function stripTags(s: string): string {
  return s.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
}

/** 从一个列表页 HTML 中提取全部 /news/<id> 条目(横幅 + 标准列表) */
function parseListPage(html: string): { title: string; url: string; pubDate?: string }[] {
  const out: { title: string; url: string; pubDate?: string }[] = []
  // 逐个 <li …> … </li> 块;块内含 /news/<id> 且带标题即视为条目
  const liRe = /<li\b[^>]*>([\s\S]*?)<\/li>/g
  let m: RegExpExecArray | null
  while ((m = liRe.exec(html)) !== null) {
    const block = m[1]
    const href = block.match(/href="(\/news\/\d+)"/)
    if (!href) continue
    const rawDate = block.match(/(20\d{2})年(\d{1,2})月(\d{1,2})日/)
    const titleM = block.match(/class="n(?:ll|lr)b-tit[^"]*"[^>]*>([\s\S]*?)<\/div>/)
    const title = titleM ? stripTags(titleM[1]) : ''
    if (!title) continue
    out.push({
      title,
      url: BASE + href[1],
      pubDate: rawDate ? normalizeDate(rawDate[0]) : undefined,
    })
  }
  return out
}

/** 抓详情页正文,取前若干非空 <p> 作摘要;顺带兜底日期 */
async function fetchSummaryAndDate(url: string): Promise<{ summary?: string; pubDate?: string }> {
  const html = await get(url)
  if (!html) return {}
  const res: { summary?: string; pubDate?: string } = {}
  const dm = html.match(/tcbl-time-par[^>]*>[\s\S]*?(20\d{2})年(\d{1,2})月(\d{1,2})日/)
  if (dm) res.pubDate = normalizeDate(dm[2])
  const i = html.indexOf('tcbl-editor')
  if (i >= 0) {
    const seg = html.slice(i, i + 12000)
    const parts: string[] = []
    for (const p of seg.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)) {
      const t = stripTags(p[1])
      if (t && t !== '分享') parts.push(t)
      if (parts.join('').length >= 160) break
    }
    if (parts.length) res.summary = parts.join(' ').slice(0, 200)
  }
  return res
}

async function main() {
  const seen = new Set<string>()
  const entries: Entry[] = []
  for (const p of LIST_PAGES) {
    const html = await get(BASE + p)
    if (!html) {
      console.error(`tztek: list page ${p} 不可用,提前停止翻页`)
      break
    }
    for (const it of parseListPage(html)) {
      if (seen.has(it.url)) continue
      seen.add(it.url)
      entries.push({ ...it, source: SOURCE })
    }
    await sleep(300)
  }

  // 过滤:只保留相关条目
  const kept = entries.filter((e) => !EXCLUDE_RE.test(e.title))

  // 为前 10 条补摘要/核对日期(控制请求总量)
  const targets = kept.slice(0, MAX_SUMMARY_FETCHES)
  for (const e of targets) {
    const r = await fetchSummaryAndDate(e.url)
    if (r.summary) e.summary = r.summary
    if (r.pubDate && !e.pubDate) e.pubDate = r.pubDate
    await sleep(300)
  }

  if (kept.length === 0) {
    console.error('tztek: 过滤后无条目')
    process.exit(1)
  }
  console.error(`tztek: 列表 ${entries.length} 条,保留 ${kept.length} 条,共 ${requests} 个请求`)
  console.log(JSON.stringify(kept, null, 2))
}

main().catch((e) => {
  console.error('tztek: 异常', e)
  process.exit(1)
})
