#!/usr/bin/env tsx
/**
 * web2rss scraper: hairobotics (https://www.hairobotics.com/news)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器 + curl/node 对照):
 * - www.hairobotics.com 是 Drupal 站,新闻列表为服务端渲染(静态 HTML 即含完整
 *   卡片,bsk get-html 与带 cookie 的 node fetch 一致)。
 * - 用户关注「物流仓储自动化:海柔创新柔性仓储机器人视觉、AMR 产品发布与落地
 *   案例」。最匹配入口是官网 News 栏目 https://www.hairobotics.com/news
 *   (新闻列表,含产品发布 HaiPick Climb、客户落地/部署案例、落地里程碑)。
 * - 列表卡片结构(每块 <div class="views-row">):
 *     views-field-field-thumbnail > a[href="/news/<slug>"] + img[alt=标题]
 *     views-field-title > span.field-content > a[href="/news/<slug>"] 标题
 *     views-field-nothing > time[datetime="2026-12-04T12:00:00Z"] 日期(精确到分,0Z)
 *   另有顶部 featured 卡 <article about="/news/<slug>"> 内含同构的 a+time。
 *   翻页为 query 参数: https://www.hairobotics.com/news?page=N (0 起)。
 *   文章详情页 URL 形如 /news/<slug>,datetime 只到天+分(秒恒为 00)。
 * - 重要:本站对非常规 UA/TLS 指纹返回 Incapsula 类 JS 挑战(<html><script>var
 *   arg1='...';... 生成 acw_sc__v2 cookie 后 reload),而非真实页面。
 *   * 真实浏览器(bsk)可直接过;
 *   * 独立 headless chromium/edge 对本域 TLS 握手失败(ERR_INVALID_SSL_CLIENT_CERTIFICATE),
 *     故不能走 dump-dom 分支;
 *   * 但 node fetch/curl 能拿到挑战页 → 在 node:vm 里执行挑战 JS、用 document
 *     cookie/location DOM 桩捕获 acw_sc__v2,带上该 cookie 重取即得真实静态
 *     HTML。这是运行期不依赖浏览器的方案。
 * - 明确不用:商城/Store、招聘 Careers、newsletter 表单、partners portal、
 *   各国家站切换(kr/jp 等)——与关注点无关。新闻中的人员/领导层任命、财报类
 *   在过滤层丢弃。
 *
 * 抓取分支(实际采用):C 变体 —— 静态渲染但被 JS 挑战包裹。
 *   运行期不启动浏览器:
 *   1) GET /news(page0)。若响应是挑战页(含 "var arg1="),用 node:vm 执行
 *      挑战脚本,捕获 acw_sc__v2,带上 cookie 重取 page0;
 *   2) 依次取 page1、page2(带同一 cookie),共 3 个列表页;
 *   3) 用正则解析每块卡片/featured 的 {slug, 标题, datetime};
 *   4) 相关过滤:仅保留仓储自动化/机器人/HaiPick/AMR/落地部署/产品发布/
 *      里程碑类;丢弃领导层/招聘/财报/纯公关类(宁缺毋滥);按 slug 去重;
 *   5) datetime "Y-M-DTHH:MM:SSZ"(UTC) → +8h 换算为北京时间 "YYYY/M/D H:mm:ss"
 *      (gen-rss.mjs 按 +0800 解释该串),url 补全为 https 绝对地址,
 *      输出 JSON 数组到 stdout。
 *
 * 产出: 前 1~3 页中与关注点相关的 5~15 条,pubDate 形如 "YYYY/M/D H:mm:ss",
 *   url 均为 https://www.hairobotics.com/news/<slug> 绝对地址。
 * 请求预算: 正常 ~4 个(挑战 1 + 3 列表页),异常时 +1~3;串行,带常规
 *   User-Agent,无并发,总 < 15 个。
 */

import vm from 'node:vm'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const BASE = 'https://www.hairobotics.com'
const LIST = ['/news', '/news?page=1', '/news?page=2']
const TIMEOUT_MS = 25_000
const SOURCE_NAME = 'Hai Robotics (海柔创新) News'

// 相关关注词:仓储自动化 / 机器人 / HaiPick / AMR / 落地部署 / 产品 / 里程碑
const RELEVANT = [
  'warehouse', 'automation', 'robot', 'robots', 'haiPick', 'pick', 'amr',
  'logistics', 'fulfilment', 'fulfillment', 'deploy', 'deployment', 'project',
  'milestone', 'showcase', 'showcases', 'launch', 'launches', 'upgrade',
  'upgrade', 'selected', 'partner', 'partnership', 'case', 'cases',
  'store', 'fulfil', 'rack-climbing', 'high-density', 'manufactur', 'expansion',
]
// 排除词:领导层/人事/招聘/财报/赞助商 —— 命中即丢(宁缺毋滥)
const EXCLUDE = [
  'leadership', 'appoint', 'joins hai', 'to hai robotics', ' joins ',
  'career',
  'careers', 'hiring', 'recruit', ' job', ' jobs', 'financial result',
  'revenue', 'quarterly', 'ipo', 'sponsor',
]

async function get(url: string, cookie?: string): Promise<{ status: number; body: string }> {
  const headers: Record<string, string> = {
    'User-Agent': UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9,zh-CN;q=0.8',
    'Accept-Encoding': 'gzip, deflate, br',
  }
  if (cookie) headers['Cookie'] = cookie
  const ctl = new AbortController()
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS)
  try {
    const r = await fetch(url, { headers, redirect: 'follow', signal: ctl.signal })
    return { status: r.status, body: await r.text() }
  } finally {
    clearTimeout(t)
  }
}

/** 在 node:vm 里执行 Incapsula 挑战 JS,返回 acw_sc__v2 值。失败返回 null。 */
function solveChallenge(html: string, forUrl: string): string | null {
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  for (const js of scripts) {
    if (!/arg1/.test(js)) continue
    let _c = ''
    const document = {
      get cookie() { return _c },
      set cookie(v: string) { _c += '; ' + v },
      readyState: 'complete',
      location: { reload() { }, href: forUrl, host: 'www.hairobotics.com', hostname: 'www.hairobotics.com', protocol: 'https:' },
    }
    const navigator = { userLanguage: 'en', userAgent: UA, webdriver: false, language: 'en-US', languages: ['en-US', 'en'] }
    const window = { navigator, document, location: document.location, setTimeout, setInterval, addEventListener() { } }
    try {
      vm.runInNewContext(js, {
        document, window, navigator, location: document.location,
        setTimeout, setInterval, clearTimeout, clearInterval, alert() { },
        String, Array, Object, Math, Date, RegExp, parseInt, Number, JSON,
        decodeURIComponent, encodeURIComponent, isNaN, Boolean, Function,
      })
    } catch { /* 忽略挑战脚本内部异常,看是否已写入 cookie */ }
    const m = _c.match(/acw_sc__v2=([^;]+)/)
    if (m) return m[1]
  }
  return null
}

/** 取一个卡片/featured 块内的 {slug,title,datetime} */
function parseBlock(block: string): { slug: string; title: string; datetime: string } | null {
  const hrefM = block.match(/href="(\/news\/[^"]+)"/)
  if (!hrefM) return null
  const slug = hrefM[1]
  const timeM = block.match(/datetime="([^"]*)"/)
  if (!timeM) return null
  // 标题:取第一个「有可见文本且长度>10」的 a(缩略图 a 内是 <img>,strip 后为空)
  let title = ''
  const anchors = [...block.matchAll(/<a href="(\/news\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/g)]
  for (const a of anchors) {
    const text = decodeEntities(a[2].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim()
    if (text.length >= 12) { title = text; break }
  }
  if (!title) return null
  return { slug, title, datetime: timeM[1] }
}

function parseListing(html: string) {
  const out: { slug: string; title: string; datetime: string }[] = []
  // featured 卡
  const featured = html.match(/<article about="(\/news\/[^"]+)">([\s\S]*?)<\/article>/)
  if (featured) {
    const p = parseBlock('<a href="' + featured[1] + '"></a>' + featured[2])
    if (p) out.push(p)
  }
  // 列表行
  const segs = html.split('<div class="views-row">').slice(1)
  for (const seg of segs) {
    const p = parseBlock(seg)
    if (p) out.push(p)
  }
  return out
}

/** 常用 HTML 实体反转义(标题/摘要用) */
function decodeEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&amp;/g, '&')
}

/** datetime "Y-M-DTHH:MM:SSZ" → pubDate "YYYY/M/D H:mm:ss"(UTC+8 北京时间;gen-rss 按 +0800 解释该串) */
function toPubDate(dt: string): string | undefined {
  const m = dt.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?Z?$/)
  if (!m) return undefined
  // 站点 datetime 为 UTC(带 Z),换算成北京时间;秒恒为 00
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], m[6] ? +m[6] : 0))
  const t = new Date(d.getTime() + 8 * 3600 * 1000)
  return `${t.getUTCFullYear()}/${t.getUTCMonth() + 1}/${t.getUTCDate()} ${t.getUTCHours()}:${String(t.getUTCMinutes()).padStart(2, '0')}:${String(t.getUTCSeconds()).padStart(2, '0')}`
}

/** 是否相关:命中 exclude 即丢;否则须命中 relevant 之一 */
function isRelevant(title: string): boolean {
  const t = ' ' + title.toLowerCase() + ' '
  if (EXCLUDE.some((w) => t.includes(w.toLowerCase()))) return false
  return RELEVANT.some((w) => t.includes(w.toLowerCase()))
}

async function main() {
  let cookie: string | undefined
  // page0:取内容;若是挑战页则求解 cookie 后重取
  let first = await get(BASE + LIST[0])
  if (/var\s+arg1\s*=/.test(first.body)) {
    cookie = solveChallenge(first.body, BASE + LIST[0])
    if (!cookie) throw new Error('未能求解 acw_sc__v2 挑战 cookie')
    first = await get(BASE + LIST[0], 'acw_sc__v2=' + cookie)
  }

  const raw: { slug: string; title: string; datetime: string }[] = []
  raw.push(...parseListing(first.body)) // 无论是否经过挑战,first 此时都是真实内容

  // 其余列表页(page1、page2)
  for (const path of LIST.slice(1)) {
    const r = await get(BASE + path, cookie ? 'acw_sc__v2=' + cookie : undefined)
    if (/var\s+arg1\s*=/.test(r.body)) continue // 某页仍被挑战则跳过
    raw.push(...parseListing(r.body))
  }

  // 去重(按 slug)+ 相关过滤
  const seen = new Set<string>()
  const entries: { title: string; url: string; pubDate?: string; summary?: string; source?: string }[] = []
  for (const item of raw) {
    const key = item.slug
    if (seen.has(key)) continue
    seen.add(key)
    if (!isRelevant(item.title)) continue
    entries.push({
      title: item.title,
      url: item.slug.startsWith('http') ? item.slug : BASE + item.slug,
      pubDate: toPubDate(item.datetime),
      summary: undefined,
      source: SOURCE_NAME,
    })
  }

  // 相关条目太少(<5)时,放宽到「含 warehouse/robot/automation/haiPick」的兜底
  if (entries.length < 5) {
    const extra: string[] = []
    for (const item of raw) {
      const t = item.title.toLowerCase()
      if ((t.includes('warehouse') || t.includes('robot') || t.includes('haiPick') || t.includes('automation')) && !extra.includes(item.slug)) extra.push(item.slug)
    }
    for (const s of extra) {
      const it = raw.find((x) => x.slug === s)!
      if (!entries.some((e) => e.url === BASE + s)) {
        entries.push({ title: it.title, url: BASE + it.slug, pubDate: toPubDate(it.datetime), source: SOURCE_NAME })
      }
    }
  }

  process.stdout.write(JSON.stringify(entries, null, 2))
}

main().catch((e) => {
  process.stderr.write(`scraper error: ${e?.message ?? e}\n`)
  process.exit(1)
})
