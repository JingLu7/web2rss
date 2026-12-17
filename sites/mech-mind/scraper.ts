#!/usr/bin/env tsx
/**
 * web2rss scraper: mech-mind (梅卡曼德 Mech-Mind Robotics 国际站, https://www.mech-mind.com/)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器观察):
 * - Next.js (App Router, Turbopack) 站点,列表为服务端渲染(SSR):
 *   curl/Node fetch 直连返回的静态 HTML 中已包含完整新闻列表(含图片 alt、标题、
 *   摘要、日期)与分页链接 → 运行期无需浏览器。网络面板中除 /api/auth/me、
 *   /api/auth/refresh(登录态探测,401)外无新闻数据 XHR/JSON API → 分支 A 不适用。
 *   静态 HTML 非空、结构完整 → 分支 B 适用,不需要分支 C 的 headless 渲染。
 * - 栏目定位:导航「About Us → News」(页脚/顶栏入口),列表页
 *   https://www.mech-mind.com/news/news.html(「News — Stay updated with the latest
 *   from Mech-Mind」)。该频道是梅卡曼德官方新闻中心:全部内容均为 3D 视觉/
 *   机械臂引导(Eye-Brain-Hand)产品发布、展会动态、落地案例,与用户关注高度匹配;
 *   频道内无商城、招聘、广告软文、灌水(论坛在站外 community.mech-mind.com),
 *   仍保留标题黑名单兜底。
 * - 列表结构:每页 6 条,每条 <li><a href="/news/<slug>.html">… 内含
 *     标题  <h2 class="text-[22px] …">…</h2>
 *     摘要  <p class="text-[15px] text-[#64748b] … line-clamp-2 …">…</p>
 *     日期  <span class="text-xs text-[#94a3b8] …"><svg …>…</svg>MM/DD/YYYY</span>
 *   (首页另有 3 条精选横幅卡片,结构不同且不落在 <li><a 模式内,不会重复提取;
 *   最终仍按 url 去重。)
 * - 分页:静态数字分页 /news/news.html(第1页)、/news/news/002.html …
 *   /news/news/009.html(共 9 页 × 6 条)。本脚本取前 3 页,共 ~18 条候选。
 * - 日期为 «MM/DD/YYYY»(美式,无时间)→ 归一为 "YYYY/M/D H:mm:ss"(时间补 00:00:00)。
 * - 摘要直接取列表页 line-clamp 文本(已含摘要正文),不再逐条抓详情页,
 *   控制请求量。
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch + 正则解析(3 个列表页,单次运行 3 个请求;
 *   带正常 User-Agent,顺序请求 + 300ms 间隔,无并发)。
 *
 * 运行方式: npx tsx sites/mech-mind/scraper.ts  (stdout = JSON 数组)
 *   只使用 Node 内置 fetch;无 npm 依赖。
 */

const BASE = 'https://www.mech-mind.com'
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const SOURCE = '梅卡曼德 Mech-Mind 新闻中心'

/** 用户不关注 → 命中即丢弃(本频道以公司新闻中心为主,黑名单仅兜底) */
const EXCLUDE_RE = /recruiting|hiring|careers|job|store|shop|cart|sponsor|advert|advertorial|灌水|招聘|商城/i

const LIST_PAGES = ['/news/news.html', '/news/news/002.html', '/news/news/003.html']

type Entry = { title: string; url: string; pubDate?: string; summary?: string; source?: string }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** 与 bsk get-html 一致:先解码 HTML 实体,再剥标签取纯文本 */
function toText(html: string): string {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/\s+/g, ' ')
    .trim()
}

/** MM/DD/YYYY(或 YYYY/MM/DD 兜底)→ "YYYY/M/D H:mm:ss" */
function toPubDate(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  let m = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/) // MM/DD/YYYY(站点实际格式)
  let mo: number, d: number, y: number
  if (m) {
    mo = +m[1]; d = +m[2]; y = +m[3]
  } else if ((m = raw.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/))) {
    y = +m[1]; mo = +m[2]; d = +m[3]
  } else return undefined
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return undefined
  return `${y}/${mo}/${d} 00:00:00`
}

/** 从单个列表页 HTML 提取条目 */
function parsePage(html: string): Entry[] {
  const out: Entry[] = []
  const itemRe = /<li><a href="\/news\/((?!news)[^"]+\.html)"[^>]*>([\s\S]*?)<\/a><\/li>/g
  let m: RegExpExecArray | null
  while ((m = itemRe.exec(html))) {
    // href 形如 /news/<slug>.html,捕获组仅含 slug 部分
    const urlPath = `/news/${m[1]}`
    const body = m[2]

    const t = body.match(/<h2[^>]*>([\s\S]*?)<\/h2>/)
    const title = t ? toText(t[1]) : ''
    if (!title) continue

    const s = body.match(/<p[^>]*class="[^"]*text-\[15px\][^"]*"[^>]*>([\s\S]*?)<\/p>/)
    const summary = s ? toText(s[1]) : undefined
    if (summary && EXCLUDE_RE.test(summary)) continue

    const d = body.match(/<svg[\s\S]*?<\/svg>(\d{1,2}\/\d{1,2}\/\d{4})<\/span>/)
    const pubDate = toPubDate(d?.[1])

    out.push({
      title,
      url: new URL(urlPath, BASE).href,
      ...(pubDate ? { pubDate } : {}),
      ...(summary ? { summary } : {}),
      source: SOURCE,
    })
  }
  return out
}

async function fetchPage(path: string): Promise<string> {
  const res = await fetch(BASE + path, {
    signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
    headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml' },
    redirect: 'follow',
  })
  if (!res.ok) throw new Error(`GET ${path} → HTTP ${res.status}`)
  return res.text()
}

export async function main(): Promise<void> {
  const seen = new Set<string>()
  const entries: Entry[] = []
  for (const p of LIST_PAGES) {
    let html: string
    try {
      html = await fetchPage(p)
    } catch (e) {
      console.error(`warn: 抓取 ${p} 失败: ${(e as Error).message};跳过`)
      continue
    }
    for (const e of parsePage(html)) {
      if (EXCLUDE_RE.test(e.title)) continue
      if (seen.has(e.url)) continue
      seen.add(e.url)
      entries.push(e)
    }
    await sleep(300)
  }
  if (entries.length === 0) {
    throw new Error('未解析到任何条目,列表结构可能已变化')
  }
  process.stdout.write(JSON.stringify(entries, null, 2) + '\n')
}

// 直接执行入口(npx tsx scraper.ts)
const isMain =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  /scraper\.ts$/.test(process.argv[1])
if (isMain) {
  main().catch((e) => {
    console.error(`scraper failed: ${(e as Error).message}`)
    process.exit(1)
  })
}
