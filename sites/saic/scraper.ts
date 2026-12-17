#!/usr/bin/env tsx
/**
 * 站点: saic (https://www.saicmotor.com/)
 * 抓取分支: B — 静态 HTML 含列表,fetch + 正则解析(运行期不需要浏览器)
 *
 * 观察结论(bsk 实测,scope web2rss-saic):
 * - https://www.saicmotor.com/ 默认重定向到英文版 /english/index.shtml,
 *   顶部「中文版」链接进入中文站 https://www.saicmotor.com/chinese/index.shtml。
 * - 新闻中心 https://www.saicmotor.com/chinese/xwzx/index.shtml 下有子栏目:
 *     xwk(上汽新闻,公司官方新闻)、mtbd(媒体报道)、jcspjtp(图片视频)、
 *     kjcx(科技创新,纯图文介绍页无新闻列表)、gjjy(国际经营)、
 *     ydcxhfw(移动出行和服务)、sqjr(上汽金融)。
 *   与「汽车制造:智能驾驶视觉/车载视觉感知/智能制造检测行业动态与案例」
 *   最匹配的列表源是「上汽新闻」(xwk):公司官方科技与制造动态都发在这里,
 *   页面为服务端渲染的静态 HTML(curl 实测 200 且含完整列表)。
 * - bsk network 确认列表无 JSON API;分页由 ias.js 无限滚动触发,
 *   实际是预生成的静态文件,页脚隐藏区标注分页:
 *       /chinese/xwzx/xwk/index.shtml      (第1页)
 *       /chinese/xwzx/xwk/index_2.shtml   (第2页)
 *       /chinese/xwzx/xwk/index_3.shtml   (第3页,最后一页)
 *   每页 20 条,共 3 页(2026 全年)。
 * - 列表项结构(每页实测一致):
 *     <div class="item-panel">
 *       <div class="item-box">
 *         <h3><a href="/chinese/xwzx/xwk/2026/NNNNN.shtml" title="标题">…</a></h3>
 *         …<div class="abstract"><a …>摘要</a></div>
 *       <span class="date">YYYY-M-D</span>
 * - 详情页正文由 JS 渲染(静态 HTML 的 .content 为空),因此摘要直接复用
 *   列表自带的 abstract 文本,不再请求详情页,总请求数 = 3。
 *
 * 栏目/相关性策略(用户关注「智能驾驶视觉、车载视觉感知、智能制造检测行业
 * 动态与案例」;排除「广告软文、商城、招聘、灌水」):
 * - xwk 约 2/3 是月度销量通报/财报/品牌营销/展会快讯/购物节活动,与关注点
 *   无关;「世界技能大赛」系列(技能竞赛赞助)、车展营销、销量月报、
 *   财务报告、营销 IP、国宾车、500强等命中黑名单一律丢弃;
 * - 白名单(标题+摘要命中任一即保留):智驾/智能驾驶、智能网联/自动驾驶、
 *   智驾计算芯片、人形机器人/具身智能/量产线、智能制造、工博会(智能
 *   经济·智造无界)、世界新能源汽车大会、世界智能网联汽车大会、技术大会;
 * - 实测命中 6 条(≥5):智驾计算芯片前瞻布局、世界智能网联大会、工博会
 *   智能制造展、世界新能源汽车大会(全球首款AI原生汽车)、MG 英国技术大会
 *   (智电技术出海案例)、人形机器人量产线上线(车规级具身智能+视觉感知)。
 *
 * 请求预算: 3 个列表页请求,顺序执行,正常 UA,无并发。
 * 输出: stdout 打印 JSON 数组 [{title,url,pubDate?,summary?,source?}]
 *       url 绝对地址;pubDate "YYYY/M/D H:mm:ss"(列表只有日期,时间补 00:00:00;
 *       解析不出则缺省)。
 */

const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

const BASE = 'https://www.saicmotor.com'
const LIST_PAGES = [
  `${BASE}/chinese/xwzx/xwk/index.shtml`,
  `${BASE}/chinese/xwzx/xwk/index_2.shtml`,
  `${BASE}/chinese/xwzx/xwk/index_3.shtml`,
];
const SOURCE = '上汽集团官网·新闻中心'

// ---- 黑名单:命中任一直接丢弃(广告软文/销量月报/营销/无关活动) ----
const DROP: RegExp[] = [
  /世技赛|世界技能大赛|世赛/, // 技能竞赛赞助(非智能制造)
  /国宾车/,
  /购物|乐购|新春|春节|购物节/, // 商城/促销软文
  /500强/,
  /亿位用户/,
  /合规/,
  /中欧/, // 贸易声明
  /合资续约/,
  /招聘/,
  /进博会/,
  /车展/, // 车展营销快讯
  /世界技能大赛选手/,
]

// ---- 白名单:命中任一即保留(智能驾驶/车载感知/智能制造方向) ----
const KEEP: RegExp[] = [
  /智能驾驶|智驾/,
  /智能网联|自动驾驶|车联网/,
  /智驾计算芯片|计算芯片/,
  /人形机器人|具身智能|机器人/,
  /智能制造|智能工厂|智能产线|量产线/,
  /视觉感知|视觉/,
  /工业博览|工博会/,
  /世界新能源汽车大会/,
  /世界智能网联汽车大会/,
  /技术大会/,
]

interface Item {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
}

const clean = (s: string) =>
  s
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim()

function formatDate(raw: string): string | undefined {
  // 列表日期形如 "2026-10-28" 或 "2026-10-05"
  const m = raw.trim().match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/)
  if (!m) return undefined
  return `${+m[1]}/${+m[2]}/${+m[3]} 00:00:00`
}

async function fetchPage(url: string, attempt = 0): Promise<string> {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'text/html' },
      signal: AbortSignal.timeout(30_000),
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.text()
  } catch (e) {
    if (attempt < 2) {
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)))
      return fetchPage(url, attempt + 1)
    }
    throw new Error(`fetch ${url} failed: ${(e as Error).message}`)
  }
}

function parseList(html: string): Item[] {
  const items: Item[] = []
  // 按 item-panel 切块,块内含 h3 链接 + 可选 abstract + date
  const chunks = html.split('<div class="item-panel"').slice(1)
  for (const c of chunks) {
    const h = c.match(/<h3><a href="([^"]+)"[^>]*title="([^"]*)"/)
    if (!h) continue
    const href = h[1]
    const title = clean(h[2])
    if (!href.startsWith('/chinese/xwzx/xwk/')) continue
    const abs = href.startsWith('http') ? href : BASE + href
    const d = c.match(/<span class="date">([^<]+)<\/span>/)
    const a = c.match(/<div class="abstract"><a[^>]*>([\s\S]*?)<\/a>/)
    items.push({
      title,
      url: abs,
      pubDate: d ? formatDate(d[1]) : undefined,
      summary: a ? clean(a[1]) || undefined : undefined,
      source: SOURCE,
    })
  }
  return items
}

const relevant = (it: Item) => {
  const text = `${it.title} ${it.summary ?? ''}`
  if (DROP.some((r) => r.test(text))) return false
  return KEEP.some((r) => r.test(text))
}

async function main() {
  const out: Item[] = []
  const seen = new Set<string>()
  for (const page of LIST_PAGES) {
    const html = await fetchPage(page)
    for (const it of parseList(html)) {
      if (seen.has(it.url)) continue
      if (!relevant(it)) continue
      seen.add(it.url)
      out.push(it)
    }
    // 克制:页间留 500ms
    await new Promise((r) => setTimeout(r, 500))
  }
  // 按日期倒序
  const ts = (s?: string) => {
    // "YYYY/M/D H:mm:ss" -> 数值时间,便于排序
    const m = s?.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2}) (\d{1,2}):(\d{2}):(\d{2})$/)
    return m
      ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])
      : 0
  }
  out.sort((a, b) => ts(b.pubDate) - ts(a.pubDate))
  const top = out.slice(0, 12)
  if (top.length < 5) {
    console.error(`[saic] 仅命中 ${top.length} 条相关条目(<5),放弃输出`)
    process.exit(1)
  }
  process.stdout.write(JSON.stringify(top, null, 2) + '\n')
}

main().catch((e) => {
  console.error(`[saic] fatal: ${(e as Error).stack ?? e}`)
  process.exit(1)
})
