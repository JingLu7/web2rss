#!/usr/bin/env tsx
/**
 * web2rss scraper: aq (https://cn.aqrose.com/ — 北京阿丘科技有限公司)
 *
 * 站点观察结论(2026-12-04, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - 站点为 Leadong 建站平台生成的企业官网。首页/新闻页均为**服务端渲染**,
 *   静态 HTML 即含完整列表(bsk 会话与 curl 抓取一致),列表/分页无 JSON API
 *   (network 面板仅见 leadongcdn 静态资源、tawk/GA 等第三方脚本)。
 * - 「新闻动态」栏目(与用户关注「工业视觉大模型」最匹配的频道,公司主营
 *   工业 AI 视觉/视觉大模型 AQ-VLM):列表页 https://cn.aqrose.com/ic3382726.html
 *   服务端渲染**前 12 条**(`<div class="ArtItem">` 块),totalRow=78,分页为
 *   前端 laypage 组件(?page=2 无效,返回同页内容),无服务端翻页 URL ——
 *   因此仅取第 1 页 12 条即可(全部为最新,满足 ≥5 条要求)。
 * - 列表条目结构(每个 `<div class="ArtItem">` 块):
 *     <h3 class="ArtH5"><a href="/idXXXX.html" title="...">标题</a></h3>
 *     <time>YYYY-MM-DD</time>
 *     <div class="articleList-summary ArtP paragraph1">摘要</div>
 * - 标题/摘要中的时间仅到**天级**;详情页 `<span class="article_val">` 亦只渲染
 *   "YYYY-MM-DD"(如 2026-07-17),无小时分钟 —— 对最新 3 条试抓详情页,若出现
 *   完整 "YYYY-MM-DD HH:mm" 则采用,否则按当天 00:00:00(北京时间)输出。
 * - 明确不用:产品中心(工业场景大模型/AQ-VLM 产品页,静态介绍页非资讯流)、
 *   资源中心(文档/视频/FAQ)、公司信息、招聘(钉钉外部链接) —— 均不抓取。
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch + 正则解析(运行期不需要浏览器)。
 *   1) fetch 新闻列表页 ic3382726.html(12 条,按时间倒序);
 *   2) 对最新 3 条 fetch 详情页,尝试补全天级 pubDate 的小时/分钟(克制,失败不影响);
 *   3) 保留与「工业视觉大模型」相关条目(标题含 大模型/视觉/缺陷/AI/AIDI/
 *      AQVision/智能体 等工业视觉领域关键词;本频道为公司 AI 视觉新闻流,
 *      纯无关条目会被关键词过滤丢弃),按 url 去重,输出 JSON 数组到 stdout。
 *
 * 产出: 最新 5~12 条,pubDate 形如 "YYYY/M/D H:mm:ss",url 均为绝对地址。
 * 请求预算: 1(列表) + 3(详情页,尽力而为) ≤ 15,串行,带普通 User-Agent。
 * 仅使用 Node 内置模块(fetch/Buffer/AbortSignal),无第三方依赖。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const SITE = 'https://cn.aqrose.com'
const LIST_URL = `${SITE}/ic3382726.html` // 新闻动态列表(服务端渲染前 12 条)
const DETAIL_FETCH_LIMIT = 3 // 对最新 N 条试补全天级时间的时/分
const TIMEOUT_MS = 20_000
const SOURCE_NAME = '阿丘科技'

/** 与「工业视觉大模型」相关的正向关键词(命中任一即保留) */
const RELEVANT = /大模型|视觉|缺陷|AI|AIDI|AIDG|AQVision|AQ-VLM|VLM|智能体|检测|生成式|Factory AI|机器视觉|视觉语言/i

/** 仅用内置 fetch 抓取页面,返回 UTF-8 文本;失败返回 null(不重试轰炸,最多 1 次退避重试) */
async function fetchText(url: string): Promise<string | null> {
  for (let i = 0; i < 2; i++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'follow',
      })
      if (!res.ok) break // 4xx/5xx 不重试
      const buf = Buffer.from(await res.arrayBuffer())
      return buf.toString('utf8')
    } catch {
      if (i === 0) await sleep(1500)
    }
  }
  return null
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** 解码常见 HTML 实体并压平标签/空白 */
function decodeEntities(s: string): string {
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
    .replace(/<[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 北京时区格式化:YYYY/M/D H:mm:ss */
function toCstStr(ms: number): string {
  const d = new Date(ms + 8 * 3600_000)
  const p = (x: number) => String(x).padStart(2, '0')
  return `${d.getUTCFullYear()}/${d.getUTCMonth() + 1}/${d.getUTCDate()} ${d.getUTCHours()}:${p(
    d.getUTCMinutes(),
  )}:${p(d.getUTCSeconds())}`
}

interface ListEntry {
  title: string
  url: string
  date: number | null // 毫秒时间戳(北京时区当天 0 点起)
  summary?: string
}

/** 解析列表页:ArtItem 块 → {title, url, 日期, 摘要} */
function parseListPage(html: string): ListEntry[] {
  const blocks = html.split(/<div class="ArtItem">/).slice(1)
  const out: ListEntry[] = []
  for (const b of blocks) {
    const tm =
      /<h3 class="ArtH5">\s*<a href="([^"]+)"[^>]*title="([^"]*)"/.exec(b) ??
      /<h3 class="ArtH5">\s*<a href="([^"]+)"[^>]*>([^<]*)</.exec(b)
    if (!tm) continue
    let url = decodeEntities(tm[1]).trim()
    let title = decodeEntities(tm[2]).trim()
    if (!title) continue
    if (url.startsWith('//')) url = 'https:' + url
    else if (url.startsWith('/')) url = SITE + url
    if (!/^https?:\/\/[^ ]+\/id\d+\.html$/.test(url)) continue // 只收录站内文章详情
    const dm = /<time>\s*(\d{4})-(\d{1,2})-(\d{1,2})\s*<\/time>/.exec(b.slice(0, 3000))
    let date: number | null = null
    if (dm) {
      // 固定按北京时间当天 0 点解释,避开本地时区偏移
      date = Date.UTC(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3])) - 8 * 3600_000
    }
    const sm = /class="articleList-summary[^"]*"[^>]*>([\s\S]*?)<\/div>/.exec(b)
    const summary = sm ? decodeEntities(sm[1]) : ''
    out.push({ title, url, date, summary: summary.length >= 8 ? summary : undefined })
  }
  // 无日期者排到末尾(保持原相对顺序);有日期者按时间倒序
  out.sort((a, z) => (z.date ?? 0) - (a.date ?? 0))
  return out
}

/** 解析详情页发布时间:带 "HH:mm" 时返回 "YYYY-M-D H:mm:ss",仅天级时返回 null */
function parseDetailDate(html: string): string | null {
  const m = /<span class="article_val[^"]*">\s*(\d{4})-(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*<\/span>/.exec(
    html,
  )
  if (!m) return null
  return `${m[1]}/${Number(m[2])}/${Number(m[3])} ${m[4].padStart(2, '0')}:${m[5]}:${(m[6] ?? '0').padStart(2, '0')}`
}

async function main(): Promise<void> {
  const listHtml = await fetchText(LIST_URL)
  if (!listHtml) {
    console.error('[aq] 列表页抓取失败: ' + LIST_URL)
    process.exit(1)
  }
  const entries = parseListPage(listHtml)
  if (entries.length === 0) {
    console.error('[aq] 列表页无有效条目,页面结构可能已变化(ArtItem 块未匹配到)')
    process.exit(1)
  }

  // 相关性过滤:只保留「工业视觉大模型」领域条目(宁缺毋滥,但本频道即 AI 视觉新闻流)
  const relevant = entries.filter((e) => RELEVANT.test(e.title))
  if (relevant.length < 5) {
    console.error(`[aq] 相关条目不足 (${relevant.length} < 5),拒绝产出`)
    process.exit(1)
  }

  // 对最新 N 条试抓详情页,补全天级时间的时/分(尽力而为,页面若无时刻则保留列表页日期)
  for (const e of relevant.slice(0, DETAIL_FETCH_LIMIT)) {
    const detail = await fetchText(e.url)
    if (detail) {
      const full = parseDetailDate(detail)
      if (full) {
        const dt = new Date(full.replace(' ', 'T') + '+08:00')
        if (Number.isFinite(dt.getTime())) e.date = dt.getTime()
      }
    }
    await sleep(400) // 轻量限速
  }

  const seen = new Set<string>()
  const result: { title: string; url: string; pubDate?: string; summary?: string; source?: string }[] = []
  for (const e of relevant) {
    if (seen.has(e.url)) continue
    seen.add(e.url)
    const item: { title: string; url: string; pubDate?: string; summary?: string; source?: string } = {
      title: e.title,
      url: e.url,
    }
    if (e.date != null && Number.isFinite(e.date)) item.pubDate = toCstStr(e.date)
    if (e.summary) item.summary = e.summary
    item.source = SOURCE_NAME
    result.push(item)
  }

  if (result.length < 5) {
    console.error(`[aq] 有效条目不足 (${result.length} < 5),拒绝产出`)
    process.exit(1)
  }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
}

main().catch((e: unknown) => {
  console.error('[aq] 抓取异常:', e instanceof Error ? e.message : String(e))
  process.exit(1)
})
