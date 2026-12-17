#!/usr/bin/env tsx
/**
 * 站点: byd (https://www.byd.com/)
 * 抓取分支: A — 列表/分页直接走 JSON API(fetch,运行期不需要浏览器)
 *
 * 观察结论(bsk 实测,scope web2rss-byd):
 * - www.byd.com 重定向到 /cn(比亚迪汽车官方网站,ToC 消费站);新闻中心为
 *   https://www.byd.com/cn/news(页面 title「比亚迪新闻中心」),列表区由 JS 渲染,
 *   静态 HTML 为空(默认 tab 显示「暂无数据」)→ 静态抓取不可行。
 * - bsk network 实测列表数据走 XHR:
 *     POST https://cms-api.byd.com/es/search
 *     body: {"brandName":"byd","siteName":"cn","page":1,"size":12,
 *            "type":"news","sortField":"date","year":"","tags":[]}
 *     响应 200 application/json: {code:0,data:{records:[{id,type,title,description,
 *     url:"/cn/detailNNN",imageUrl,date:"YYYY-MM-DD HH:mm:ss",tags:[...] ,...}],
 *     total:173}};tags 仅一类「公司新闻」(消费者新闻,无独立栏目可过滤)。
 *   CORS 全开(origin: *),用 node:fetch 带 UA 即可直接调用,已实测可复现。
 * - 分页: page=1..N, size 上限实测 50 可用;全部公司新闻共 173 条(2023-01~2026-12)。
 * - 详情页 https://www.byd.com/cn/detailNNN 为 SSR 静态 HTML,正文首段位于
 *   div.cmp-news__detail-content(已实测 3 篇)→ 摘要无需浏览器即可取。
 *
 * 栏目/相关性策略(对应用户关注「新能源汽车制造:比亚迪视觉检测、工业视觉、
 * 智能制造行业动态与落地案例」;排除「广告软文、商城、招聘、灌水」):
 * - byd.com 官网只有公司新闻(ToC),无工业视觉/质量专区;按主题白名单过滤,
 *   保留「制造与供应链 + 前沿技术(智驾芯片/感知/智能制造/电池)」类行业动态
 *   与落地事件(下线里程碑、新工厂、智驾芯片、机器人/具身智能、核心电池与
 *   电子电气技术、国家级研发获奖、L3 自动驾驶牌照等);
 * - 纯销量月报/季报/年报、品牌广告与代言、体育/娱乐营销、公益慈善、车展
 *   参展、门店/经销商、荣誉奖(与研发制造无关)等一律丢弃(宁缺毋滥);
 * - 关键词黑名单兜底(代言/冠军/大使/公益/车展/门店/合作/伙伴/销量/销售额
 *   等),白名单不命中也直接丢弃。
 * - 摘要: 对保留条目按需抓取详情页(static SSR)取正文前 ~160 字;
 *   每个条目最多 1 次详情页请求,全程顺序执行,正常 UA。
 *
 * 请求预算: 列表 2 次(API) + 摘要 ≤12 次(详情页) ≤ 15 个总请求。
 * 输出: stdout 打印 JSON 数组 [{title,url,pubDate?,summary?,source?}]
 * pubDate 形如 "YYYY/M/D H:mm:ss"(API 的 date 已是北京时间;解析不出则缺省)。
 */

const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
const API = 'https://cms-api.byd.com/es/search'
const WEB = 'https://www.byd.com'

interface NewsRec {
  id?: string
  type?: string
  title?: string
  description?: string
  url?: string
  date?: string
  tags?: string[]
}

// ---- 相关性白名单(命中任一正则即视为与「制造/技术/智能制造」相关) ----
const KEEP: RegExp[] = [
  // 工厂 / 制造里程碑 / 供应链 / 落地
  /下线/,
  /工厂|基地|量产|产线|生产线|制造/,
  // 智驾与感知硬件(用户关注: 视觉检测/工业视觉/感知)
  /视觉/,
  /芯片|SiC|半导?体|4nm/,
  /激光(雷达|版)/,
  /雷达|传感器|感?知/,
  /智驾|智能驾驶|辅助驾驶|自动驾驶|天神之眼|城市领航|CNOA|领航/,
  // 电池 / 电子电气 / 核心平台
  /刀片电池|电池|云辇|e平台|超级e/,
  // 机器人 / 具身智能 / 智能制造科研
  /机器人|具身智能|智能实验室|专利|国家.?科技|科技进步奖/,
  // L3 牌照
  /L3/,
]

// ---- 黑名单兜底:命中即丢弃(广告软文/营销代言/体育/公益/商业合作/销量月报) ----
const DROP: RegExp[] = [
  /销售额|销量|销售/, // 销量月报/数字销售播报(官网销量标题均含 销售/销量 字样)
  /世界500强|财富》?世界|财富?世界500|BrandZ|品牌价值|品牌奖|世界品牌/,
  /形象大使|代言|签约.*队|球队|米兰|欧洲杯|美洲杯|APEC|ANOC|CCTV|合作伙伴|战略合作|合作/,
  /公益|慈善|捐款|驰援|教育基金|奖学金/,
  /车展|博览会|亮相|闪耀|登陆|上市欧洲|欧洲上市|进入.*(市场|国家)/,
  /门店|经销|直营|赛车场|开业|试驾|车主|俱乐部|CLUB|D-TALK|D-Talk|我迪|龙队|龙舟|皮划艇|滑板队|黑神话|乐高/,
  /ESG|可持续发展|绿色出行报告|环保|COP28|降温|碳中和/,
  /财报|财务报告|业绩|年度报告|季报|半年度|一图读懂|一图看懂/,
  /运输船|滚装船|启航|交付.*船|船/,
  /充电|兆瓦|闪充站|小桔|新电途|充电桩/,
  /皮卡|SHARK|海狮|豹力|方程豹产品/,
  /门店查询|预约|订购/,
]

function relevant(title: string): boolean {
  if (DROP.some((re) => re.test(title))) return false
  return KEEP.some((re) => re.test(title))
}

// ---- "YYYY-MM-DD HH:mm:ss" → "YYYY/M/D H:mm:ss"(北京时间,原样输出) ----
function toPubDate(s: string | undefined): string | undefined {
  if (!s) return undefined
  const m = s.trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/)
  if (!m) return undefined
  const [, y, mo, d, h = '0', mi = '0', se = '0'] = m
  return `${+y}/${+mo}/${+d} ${+h}:${mi.padStart(2, '0')}:${se.padStart(2, '0')}`
}

function absUrl(u: string): string {
  if (u.startsWith('http://') || u.startsWith('https://')) return u
  return WEB + (u.startsWith('/') ? u : `/${u}`)
}

function stripTags(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

// 从详情页 HTML 取正文前 ~160 字
function extractSummary(html: string, title: string): string {
  const i = html.indexOf('cmp-news__detail-content')
  if (i < 0) return ''
  const g = html.indexOf('>', i) // 跳过 class="..." 属性本身
  if (g < 0) return ''
  const seg = html.slice(g + 1, g + 9000)
  let txt = stripTags(seg)
  const ti = txt.indexOf(title)
  if (ti >= 0) txt = txt.slice(ti + title.length)
  return txt.slice(0, 160)
}

async function fetchPage(page: number): Promise<NewsRec[]> {
  const res = await fetch(API, {
    signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
    headers: {
      'user-agent': UA,
      accept: 'application/json, text/plain, */*',
      'content-type': 'application/json',
      origin: WEB,
      referer: `${WEB}/cn/news`,
    },
    body: JSON.stringify({
      brandName: 'byd',
      siteName: 'cn',
      page,
      size: 80,
      type: 'news',
      sortField: 'date',
      year: '',
      tags: [],
    }),
    method: 'POST',
  })
  if (!res.ok) throw new Error(`es/search HTTP ${res.status} (page ${page})`)
  const j = await res.json()
  const recs: NewsRec[] = j?.data?.records ?? j?.records ?? []
  return Array.isArray(recs) ? recs : []
}

async function fetchText(url: string): Promise<string> {
  const res = await fetch(url, {
  signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
  headers: { 'user-agent': UA, accept: 'text/html' } })
  if (!res.ok) throw new Error(`detail HTTP ${res.status}`)
  return res.text()
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function main() {
  // 列表取前 2 页(各 80 条,按日期倒序),覆盖足够历史以凑足相关条目;顺序请求
  const recs: NewsRec[] = []
  for (const p of [1, 2]) {
    recs.push(...(await fetchPage(p)))
    await sleep(300)
  }
  const unique = new Map<string, NewsRec>()
  const all = recs.filter(
    (r) => r && typeof r.title === 'string' && r.title && typeof r.url === 'string'
  )
  for (const r of all) if (!unique.has(r.url!)) unique.set(r.url!, r)
  // 按日期倒序(API sortField=date 已倒序,保险起见再排一次)
  const list = [...unique.values()].sort((a, b) =>
    String(b.date ?? '').localeCompare(String(a.date ?? ''))
  )

  const out: { title: string; url: string; pubDate?: string; summary?: string; source?: string }[] = []
  for (const r of list) {
    if (out.length >= 12) break
    if (!relevant(r.title!)) continue
    const url = absUrl(r.url!)
    if (!(r.date ?? '').match(/^\d{4}-\d{1,2}-\d{1,2}/)) continue // 必须有可解析日期
    // 摘要:尽力抓取详情页 SSR 正文前段;失败则留空
    let summary: string | undefined
    try {
      summary = extractSummary(await fetchText(url), r.title!)
    } catch {
      /* 摘要失败不致命 */
    }
    out.push({
      title: r.title!.trim(),
      url,
      pubDate: toPubDate(r.date),
      summary: summary || undefined,
      source: '比亚迪汽车官网-新闻中心',
    })
    await sleep(400) // 克制:顺序 + 间隔
  }

  process.stdout.write(JSON.stringify(out, null, 2) + '\n')
}

main().catch((e) => {
  console.error(`byd scraper failed: ${e?.message ?? e}`)
  process.exit(1)
})
