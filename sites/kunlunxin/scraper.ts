#!/usr/bin/env tsx
/**
 * web2rss scraper: kunlunxin (昆仑芯官网, www.kunlunxin.com)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - WordPress 站(wp-pagenavi 主题), 静态 HTML 即含列表, 首屏无需 JS 渲染。
 * - 首页导航: 首页/产品信息/智能计算/新闻中心/公司介绍/加入我们(→外站 zhiye.com 招聘, 不用)。
 * - 新闻中心列表页: https://www.kunlunxin.com/news
 *   栏目 tab: 全部新闻 / ?cat_id=60 用芯指南 / ?cat_id=2 芯见闻 / ?cat_id=3 芯进展。
 *   * 「全部新闻」与「芯见闻(cat_id=2, 行业动态: 大会/战略合作/行业案例)」「
 *     芯进展(cat_id=3, 产品/技术进展: 模型适配/生态认证)」均为服务端静态列表,
 *     每页 4 条, 结构: <li class="clear left_li"> <a class="img">…</a>
 *     <div class="font"> <a class="p1">标题</a> <p class="p2">YYYY-MM-DD HH:mm</p>
 *     <p class="p3">摘要…</p> … 每页仅 4 条, 无分页链接(「更多新闻」按钮走
 *     POST /wp-admin/admin-ajax.php?action=new_get_news_list, 返回 {status,html,paged}
 *     的 JSON —— 但实测该 admin-ajax 端点被 WAF 以 403 封禁(普通 curl、浏览器内
 *     fetch、真实按钮点击均 403), 不可用; wp-json 也被禁用(rest_cannot_acess 403)。
 *     故只能靠 3 个静态列表页拿到的条目(去重后 11 条带日期)。
 *   * 「用芯指南(cat_id=60)」为产品使用/教程类, 列表无日期且与产品发布、行业动态
 *     相关性弱, 按要求(宁缺毋滥)不抓取。
 * - 每个列表页右侧「相关文章」边栏: 3 条仅有标题+链接、无日期,
 *   结构 <div class="part1 part"><p class="p1">相关文章</p><ul class="main">
 *   <li><a class="img">…</a><a class="p2">标题</a></li>…
 *   其发布日期可从详情页获得: /news/<id>.html 中
 *   <div class="detail"><p class="p1">标题</p><p class="p2"><span>栏目</span>
 *   <em>发布于 YYYY-MM-DD HH:mm</em></p><div class="simple-article">正文…
 *   (详情页静态 HTML 可 curl 直取, 实测 200)。
 * - 栏目选择(用户关注「AI芯片:昆仑芯边缘视觉/智能计算产品发布与行业动态」):
 *     只抓新闻中心「全部新闻 + 芯见闻 + 芯进展」三个列表页(含各页相关文章边栏);
 *     明确不用: 加入我们(招聘外站 zhiye.com)、产品信息(纯产品页, 非新闻)、
 *     用芯指南(教程/指南, 无日期)、页面内广告轮播与注册登录推广位。
 *     标题命中 招聘|招聘|加盟|优惠|秒杀|抢购|促销|扫码下单|商城|带货|活动报名 等
 *     排除词则丢弃(宁缺毋滥)。
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch + 正则/DOM 解析(运行期不需要浏览器;
 *   分页 JSON API 被 WAF 封禁, 见上, 故不用 browser/chromium)。
 *   1) 串行 GET 3 个列表页(全部/芯见闻/芯进展), 常规 User-Agent, 15s 超时,
 *      失败重试 1 次, 请求间隔 400ms;
 *   2) 对边栏「相关文章」中无日期的条目, 逐个抓详情页取
 *      「发布于 YYYY-MM-DD HH:mm」与正文首段摘要(至多 8 个);
 *   3) 合计请求 = 3 列表页 + ≤8 详情页 ≤ 11 个, 远小于 ~15 上限;
 *   4) 相关性过滤: 排除 招聘/优惠/秒杀/扫码/商城/带货/报名 等软文词;
 *   5) 日期 "YYYY-MM-DD HH:mm(:ss)" → "YYYY/M/D H:mm:ss";
 *   6) 按 url 去重, 按日期倒序(无日期垫底), 至多产出 15 条(≥5 条, 不足则 exit 1),
 *      输出 JSON 数组到 stdout: {title, url, pubDate?, summary?, source?}。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const BASE = 'https://www.kunlunxin.com'
const LIST_PAGES: Array<{ url: string; source: string }> = [
  { url: `${BASE}/news`, source: '昆仑芯·新闻中心/全部新闻' },
  { url: `${BASE}/news?cat_id=2`, source: '昆仑芯·新闻中心/芯见闻' },
  { url: `${BASE}/news?cat_id=3`, source: '昆仑芯·新闻中心/芯进展' },
]
const MAX_DETAIL_FETCH = 8 // 边栏条目最多补 8 个详情页
const MAX_ITEMS = 15
const MIN_ITEMS = 5
const TIMEOUT_MS = 15_000
const GAP_MS = 400

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

let requestsMade = 0

/** 带重试的 GET HTML, 失败返回 null */
async function getHTML(url: string): Promise<string | null> {
  for (let i = 0; i < 2; i++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          Referer: `${BASE}/news`,
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'follow',
        // 只用 node 内置模块, 不跟随无限链
      })
      requestsMade++
      if (!res.ok) break
      return (await res.arrayBuffer().then((b) => Buffer.from(b).toString('utf8'))).normalize('NFC')
    } catch {
      if (i === 0) await sleep(1000)
    }
  }
  return null
}

/** 去掉 HTML 标签、解码常见实体并压平空白 */
function clean(s: string): string {
  return (s ?? '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&[a-z]+;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** "YYYY-MM-DD HH:mm[:ss]" → "YYYY/M/D H:mm:ss" */
function parseDate(raw: string | null | undefined): string | undefined {
  const m = /(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/.exec((raw ?? '').trim())
  if (!m) return undefined
  const y = +m[1], mo = +m[2], d = +m[3]
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || y < 2000 || y > 2100) return undefined
  const h = +(m[4] ?? 0), mi = +(m[5] ?? 0), se = +(m[6] ?? 0)
  if (h > 23 || mi > 59 || se > 59) return undefined
  return `${y}/${mo}/${d} ${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}:${String(se).padStart(2, '0')}`
}

/** 日期排序键(补零 YYYYMMDDHHmmss; 无日期 → 0, 垫底) */
function dateKey(raw: string | null | undefined): string {
  const p = parseDate(raw)
  if (!p) return '0'
  const m = /(\d{4})\/(\d{1,2})\/(\d{1,2}) (\d{1,2}):(\d{1,2}):(\d{1,2})$/.exec(p)
  if (!m) return '0'
  const pad = (s: string, w = 2) => s.padStart(w, '0')
  return `${m[1]}${pad(m[2])}${pad(m[3])}${pad(m[4])}${pad(m[5])}${pad(m[6])}`
}

/* ---------- 相关性过滤(宁缺毋滥) ---------- */

/** 广告软文/商城/招聘/灌水类排除词: 直接丢弃 */
const EXCLUDE_RE =
  /(招聘|招募|诚聘|求职|简历|校招|社招|实习|加盟|优惠|秒杀|促销|抢购|打折|折扣|特价|扫码|下单|购物车|商城|购买|带货|活动报名|报名通道|限时免费|抽奖|中奖|福利码)/

interface Entry {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source: string
}

/** 解析列表页主列表: <a class="p1">标题</a> <p class="p2">日期</p> <p class="p3">摘要</p> */
function parseMainList(html: string, source: string): Entry[] {
  const out: Entry[] = []
  const re = /<a href="(https:\/\/www\.kunlunxin\.com\/news\/\d+\.html)"\s+class="p1">([^<]+)<\/a>\s*<p class="p2">([^<]*)<\/p>\s*<p class="p3">([^<]*)<\/p>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(html))) {
    const [, url, title, date, summary] = m
    const t = clean(title)
    const s = clean(summary).replace(/\.\.\.$/, '')
    out.push({ url, title: t, summary: s || undefined, pubDate: parseDate(date), source })
  }
  return out
}

/** 解析列表页右侧「相关文章」边栏: 仅 标题+链接, 无日期 */
function parseSidebar(html: string, source: string): Entry[] {
  const i = html.indexOf('相关文章')
  if (i < 0) return []
  const seg = html.slice(i, html.indexOf('</ul>', i) + 5)
  const out: Entry[] = []
  const re = /<a href="(https:\/\/www\.kunlunxin\.com\/news\/\d+\.html)"\s+class="p2">([^<]+)<\/a>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(seg))) {
    const t = clean(m[2])
    if (t) out.push({ url: m[1], title: t, source })
  }
  return out
}

/** 详情页: 取「发布于 YYYY-MM-DD HH:mm」与正文首段摘要 */
async function fetchDetail(url: string): Promise<{ dateRaw?: string; summary?: string }> {
  const html = await getHTML(url)
  if (!html) return {}
  const r: { dateRaw?: string; summary?: string } = {}
  // 详情页: <p class="p2"><span>栏目</span><em>发布于 2026-11-19 10:30</em></p>
  const dm = /发布于\s*(\d{4}-\d{1,2}-\d{1,2}\s+\d{1,2}:\d{1,2}(?::\d{1,2})?)/.exec(html)
  if (dm) r.dateRaw = dm[1].replace(/\s+/g, ' ')
  const sm = html.indexOf('simple-article')
  if (sm > 0) {
    const seg = html.slice(sm, sm + 3000)
    const pm = /<p[^>]*>(.{0,600}?)<\/p>/s.exec(seg)
    if (pm) r.summary = clean(pm[1]).slice(0, 200)
  }
  return r
}

async function main() {
  const all: Entry[] = []
  for (const p of LIST_PAGES) {
    const html = await getHTML(p.url)
    if (!html) {
      console.error(`[kunlunxin] 列表页抓取失败: ${p.url}`)
      continue
    }
    all.push(...parseMainList(html, p.source), ...parseSidebar(html, p.source))
    await sleep(GAP_MS)
  }

  // 按 url 去重(同一条目可能出现在多个列表/边栏, 优先保留带日期的)
  const byUrl = new Map<string, Entry>()
  for (const e of all) {
    const old = byUrl.get(e.url)
    if (!old || (!old.pubDate && e.pubDate)) byUrl.set(e.url, e)
  }

  // 边栏条目无日期 → 抓详情页补日期+摘要(至多 MAX_DETAIL_FETCH 个)
  const noDate = [...byUrl.values()].filter((e) => !e.pubDate && e.summary == null).slice(0, MAX_DETAIL_FETCH)
  for (const e of noDate) {
    const d = await fetchDetail(e.url)
    if (d.dateRaw) e.pubDate = parseDate(d.dateRaw)
    if (d.summary) e.summary = d.summary
    await sleep(GAP_MS)
  }

  // 相关性过滤 + 汇总
  const seen = new Set<string>()
  const items: Entry[] = []
  for (const e of byUrl.values()) {
    if (!e.title || !e.url || seen.has(e.url)) continue
    if (e.title.length < 6) continue
    if (EXCLUDE_RE.test(e.title)) continue
    seen.add(e.url)
    items.push(e)
  }

  // 日期倒序, 无日期垫底
  items.sort((a, b) => dateKey(b.pubDate).localeCompare(dateKey(a.pubDate)))
  const out = items.slice(0, MAX_ITEMS)

  if (out.length < MIN_ITEMS) {
    console.error(`[kunlunxin] 过滤后仅 ${out.length} 条(<${MIN_ITEMS}), 放弃生成`)
    process.exit(1)
  }

  console.error(
    `[kunlunxin] 列表页 ${LIST_PAGES.length} 个 + 详情页 ${noDate.length} 个, 共 ${requestsMade} 次请求` +
      `(候选 ${byUrl.size} 条, 输出 ${out.length} 条)`,
  )
  const rss = out.map(({ title, url, pubDate, summary, source }) => ({
    title,
    url,
    ...(pubDate ? { pubDate } : {}),
    ...(summary ? { summary } : {}),
    source,
  }))
  process.stdout.write(JSON.stringify(rss, null, 2))
}

main().catch((e) => {
  console.error('[kunlunxin] 抓取失败:', e?.message ?? e)
  process.exit(1)
})
