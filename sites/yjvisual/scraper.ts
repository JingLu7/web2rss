#!/usr/bin/env tsx
/**
 * web2rss scraper: yjvisual (宇骏视觉, https://yjvisual-ai.com/ -> www.yjvisual-ai.com)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器观察):
 * - 单页营销官网(深圳宇骏视觉, 工业视觉AI检测设备厂商), 无 XHR/JSON 分页 API,
 *   无新闻/资讯/博客/动态栏目; sitemap.xml 仅 3 个 URL(首页/mobile/campus2026 招聘)。
 * - 页面内容由静态 JSON 驱动: /content/site-content.json(由 app.js fetch 无鉴权加载,
 *   无分页、无鉴权、curl/Node fetch 直连 200 完整)→ 分支 A: 直接 fetch 该 JSON, 运行期无需浏览器。
 * - 栏目定位: 用户关注「视觉大模型/缺陷检测: 工业视觉AI检测设备与落地案例动态」。
 *   站点最匹配的板块是「产品系统」(产品系列与解决方案):
 *   site-content.json -> productCatalog(5 大系列 / 23 台检测设备: 电容、熔断器/安规、
 *   电池与新能源、食品智能检测、精密量测), 逐台列出型号、检测对象、缺陷项与关键指标,
 *   即「工业视觉AI检测设备动态」的等价数据源; 「核心技术」板块 technologyData 含
 *   YJ-AI-L 工业视觉大模型, 直接命中「视觉大模型」。
 * - 落地案例情况: 「客户实践」仅匿名现场视频 + 客户 logo 墙(Yageo/KEMET/Panasonic/TDK 等 25 家),
 *   无逐条可链接案例 → 不产出案例类条目(宁缺毋滥)。
 * - 条目 URL: 渲染后 DOM 中每个产品有唯一锚点 <button id="catalog-model-<id>"
 *   data-catalog-model="<id>" aria-controls="catalog-detail">,
 *   故条目 URL = https://www.yjvisual-ai.com/#catalog-model-<id>(绝对地址、逐条唯一)。
 * - 日期: 条目无发布时间; 尽力解析渲染图文件名中的 YYYYMMDD(assets/catalog/*-render-YYYYMMDD.png),
 *   解析不出(11 条)则缺省 pubDate, 由 gen-rss 用当前时间兜底。
 * - 排除: 站点无广告软文/商城/招聘/灌水栏目(招聘仅在 campus2026, 不抓);
 *   23 条产品全部为检测装备, 无黑名单命中; 仍保留标题兜底过滤。
 *
 * 抓取分支: A. 静态 JSON 数据接口 /content/site-content.json → 直接 fetch(无分页),
 *   单次运行仅 1 个请求; 带正常 User-Agent。
 *
 * 运行方式: npx tsx sites/yjvisual/scraper.ts  (stdout = JSON 数组)
 *   只使用 Node 内置 fetch;无 npm 依赖。
 */

const FEED_URL = 'https://www.yjvisual-ai.com/content/site-content.json'
const PAGE_BASE = 'https://www.yjvisual-ai.com/'
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const SOURCE = '宇骏视觉·产品系统'

interface Entry {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

// 排除兜底: 招聘/广告/商城/灌水类标题(本数据源不应命中)
const BLOCK_RE = /(招聘|简历|校招|实习|广告|推广|优惠|促销|商城|购物车|登录|论坛|灌水|灌水|抽奖)/

/** 从渲染图文件名提取 YYYY/MM/D 日期(尽力, 失败返回 undefined) */
function imageDate(image?: string): string | undefined {
  const m = /(\d{4})(\d{2})(\d{2})/.exec(image ?? '')
  if (!m) return undefined
  if (+m[1] < 1999 || +m[1] > 2099) return undefined
  return `${+m[1]}/${+m[2]}/${+m[3]} 00:00:00`
}

/** 把 metrics(二维 [k,v])拼成简短指标串 */
function metricsLine(metrics?: string[][]): string {
  if (!Array.isArray(metrics) || metrics.length === 0) return ''
  return metrics
    .slice(0, 4)
    .map((kv) => (kv ?? []).map((s) => String(s).trim()).filter(Boolean).join(':'))
    .filter(Boolean)
    .join(' | ')
}

function summarize(
  zh: { title?: string; copy?: string; metrics?: string[][] },
  code: string,
): string {
  const copy = String(zh?.copy ?? '').trim()
  const ml = metricsLine(zh?.metrics)
  let out = copy
  if (ml) out = out ? `${out.replace(/[。.\s]+$/, '')} ${ml}` : ml
  return out.slice(0, 500)
}

/** 解析 "YYYY/M/D H:mm:ss" → 毫秒时间戳(用于排序, 失败返 0) */
function tsOf(s?: string): number {
  const m = /(\d{4})\/(\d{1,2})\/(\d{1,2})/.exec(s ?? '')
  if (!m) return 0
  return Date.UTC(+m[1], +m[2] - 1, +m[3])
}

async function main(): Promise<void> {
  const res = await fetch(FEED_URL, {
    headers: { 'user-agent': UA, accept: 'application/json' },
    signal: AbortSignal.timeout(30_000),
  })
  if (!res.ok) {
    console.error(`yjvisual: fetch ${FEED_URL} -> ${res.status}`)
    process.exit(1)
  }
  let data: any
  try {
    data = await res.json()
  } catch (e: any) {
    console.error(`yjvisual: JSON 解析失败: ${e?.message}`)
    process.exit(1)
  }

  const catalog = data?.productCatalog
  const items: any[] = Array.isArray(catalog?.items) ? catalog.items : []
  const tech: any = data?.technologyData ?? {}
  if (items.length === 0) {
    console.error('yjvisual: site-content.json 无 productCatalog.items, 结构可能已变化')
    process.exit(1)
  }

  const seen = new Set<string>()
  const entries: Entry[] = []
  const push = (e: Entry | null) => {
    if (!e?.title || !e?.url) return
    if (BLOCK_RE.test(e.title)) return
    if (seen.has(e.url)) return
    seen.add(e.url)
    entries.push(e)
  }

  for (const it of items) {
    const zh = it?.zh ?? {}
    const id = String(it?.id ?? '').trim()
    if (!id) continue
    const code = String(it?.code ?? '').trim() || id
    const rawTitle = String(zh.title ?? '').trim()
    // code 已是标题前缀(如「30 / 35g 果冻 小杯果冻高速异物检测线」)则不重复拼接
    const title =
      code && rawTitle.toLowerCase().startsWith(code.toLowerCase())
        ? rawTitle
        : [code, rawTitle].filter(Boolean).join(' ')
    const url = `${PAGE_BASE}#catalog-model-${id}`
    push({
      title,
      url,
      pubDate: imageDate(it?.image),
      summary: summarize(zh, code) || undefined,
      source: SOURCE,
    })
    await sleep(50) // 礼貌间隔, 本地已无请求, 仅为未来扩展留口
  }

  // 核心技术: 仅保留 YJ-AI-L 工业视觉大模型(tech tab 无逐条锚点, 共用 #technology 锚点;
  // 取与大模型最直接相关的一条, 避免同 URL 被 gen-rss 去重)
  const ai = tech?.ai?.zh
  if (ai?.title) {
    push({
      title: `${String(ai.code ?? '').trim() || 'YJ-AI-L'} ${String(ai.title).trim()}`.replace(/\s+/g, ' ').trim(),
      url: `${PAGE_BASE}#technology`,
      pubDate: undefined,
      summary: String(ai.summary ?? '').trim() || undefined,
      source: `${SOURCE.replace('产品系统', '核心技术')}`,
    })
  }

  // 带日期的在前(新→旧), 无日期的其后, 保持原目录序稳定
  entries.sort((a, b) => {
    const da = tsOf(a.pubDate)
    const db = tsOf(b.pubDate)
    if (da !== db) return db - da
    return 0
  })

  if (entries.length < 5) {
    console.error(`yjvisual: 仅得到 ${entries.length} 条, 不足 5 条`)
    process.exit(1)
  }
  process.stdout.write(JSON.stringify(entries, null, 2) + '\n')
}

main().catch((e) => {
  console.error(`yjvisual: 抓取失败: ${e?.message ?? e}`)
  process.exit(1)
})
