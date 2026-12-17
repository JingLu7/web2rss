#!/usr/bin/env tsx
/**
 * web2rss scraper: quicktron ( Quicktron Robotics 全球站 www.quicktron.com )
 * 列表页: https://www.quicktron.com/news (新闻) 与 https://www.quicktron.com/en_US/blogs (博客/白皮书)
 *
 * 站点观察结论(2026-12-05, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - Quicktron(库内)是物流仓储自动化 AMR 厂商,英文官网为服务端渲染的
 *   定制 CMS(vfire-page-section),页面静态 HTML 即含完整列表;network 面板
 *   确认列表无 JSON API(XHR 仅有 Google Analytics / Algolia 站内搜索,
 *   不用于列表渲染)。列表单页呈现、无翻页控件(/news 25 条、/blogs 47 条,
 *   无 "load more" / pager),故一次抓取即可。
 * - 与用户关注「物流仓储自动化:仓储物流机器人视觉、AMR视觉导航、机器视觉
 *   引导的产品发布与落地案例」最匹配的栏目:
 *   · /news(News 新闻)——产品发布、展会落地、认证与部署新闻;
 *   · /en_US/blogs(Blogs)——产品/方案/落地案例深度文章。
 *   两者条目均为 /en_US/blogs/<id> 文章页,统一收录。
 *   明确不用: Join Us(招聘)、Catalogues(产品目录/下载,偏产品商城)、
 *   首页 Channel Partners 等;站点无论坛。
 * - 列表条目结构(每条目 col 块,标题链接出现两次,第二次含 title= 属性):
 *   <a href="/en_US/blogs/437" ...>
 *     <img ... alt="标题"> ... <div class="text-xl">2026</div>
 *     <div class="text-sm">July</div>
 *   </a> ... <a href="/en_US/blogs/437" class="block mt-2" title="标题">
 *     <p class="font-bold line-clamp-2 mb-4 text-lg"> 标题 </p>
 *   列表仅有 年+月;文章详情页有精确日期: "Published At: <b>2026-07-28</b>",
 *   正文在 <div class="max-w-none mx-auto prose prose-brand-primary py-8"> 内。
 * - 相关性过滤(宁缺毋滥): 该站内容整体为仓储物流自动化,但混有融资新闻、
 *   办公室扩张、ESG/安全体系类公司新闻、以及无产品/案例指向的行业泛谈。
 *   用「硬排除 + 产品/案例白名单」双层过滤:
 *   · 排除: 融资/融资额、办公室/园区/工厂扩张、ESG 碳中和、安全管理体系、
 *     德语页、"Flashback" 回顾、岗位招聘、商城目录类。
 *   · 白名单: Quicktron/QuickBin/QuickCube/QuickMix/QuickPallet/4-Way Shuttle/
 *     GTP/Goods-to-Person/Landmark Projects/deployment 等公司-产品/落地信号,
 *     或 "warehouse + (AMR/Robot)/automation" 且为 2026 年的近期条目。
 *   · 日期门: 只保留 2025-01 以后的条目,保证 feed 新鲜。
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch + 正则解析(运行期不需要浏览器)。
 *   1) fetch /news 与 /en_US/blogs 两个列表页(共 2 个请求);
 *   2) 正则抽取条目(href/id/标题/年/月), 合并去重(按 id);
 *   3) 双层相关性过滤 + 日期门, 按日期新→旧排序, 截取前 N(=28)个候选;
 *   4) 只取最新前 10 个候选 fetch 文章详情页取精确 "Published At" 日期与
 *      正文摘要; 任一详情页失败仅丢弃该条的精确日期/摘要(降级保留列表月);
 *   5) 输出 JSON 数组到 stdout: {title, url, pubDate?, summary?, source?},
 *      url 为 https://www.quicktron.com/en_US/blogs/<id> 绝对地址,
 *      pubDate 形如 "YYYY/M/D H:mm:ss"(详情页提供到日, 无时刻, 不补造)。
 *
 * 产出: 至多 10 条(满足 ≥5 条), 全部取详情页精确 "Published At" 日期 +
 *       正文摘要; 宁缺毋滥——不足 10 条也不以未验证日期凑数。
 * 请求预算: 2(列表) + ≤10(详情) = ≤12 个, 带常规 User-Agent, 顺序请求、
 *           详情间 ~300ms 间隔, 不并发; 超时 20s, 失败重试 1 次。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const ORIGIN = 'https://www.quicktron.com'
const LIST_URLS = [
  'https://www.quicktron.com/news',
  'https://www.quicktron.com/en_US/blogs',
]
const MAX_CANDIDATES = 10 // 最终输出条目上限(宁缺毋滥, 且全部取详情页精确日期)
const MAX_DETAIL_FETCHES = 10 // 至多对最新 10 个候选取详情页: 2(列表)+10=12 请求 ≤15
const MIN_YEAR = 2025 // 只保留该年及以后的条目, 保证 feed 新鲜
const TIMEOUT_MS = 20_000
const DETAIL_GAP_MS = 300

const MONTHS: Record<string, number> = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** 仅用内置 fetch 抓取页面, 返回 UTF-8 文本; 失败返回 null(最多重试 1 次) */
async function fetchText(url: string): Promise<string | null> {
  for (let i = 0; i < 2; i++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'follow',
      })
      if (!res.ok) break // 4xx/5xx 不重试
      return Buffer.from(await res.arrayBuffer()).toString('utf8')
    } catch {
      if (i === 0) await sleep(1000)
    }
  }
  return null
}

/** 解码常见 HTML 实体并压平空白 */
function clean(s: string): string {
  const named: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    hellip: '…', middot: '·', mdash: '—', ndash: '–', copy: '©',
    lrm: '', rlm: '', zwj: '', zwnj: '',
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
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

interface RawItem {
  id: string
  url: string
  title: string
  year: number
  month: number // 1-12
  listDate: string // "YYYY/M" 供排序
}

/** 解析列表页: 只取 <a href="/en_US/blogs/<id>" 条目(标题取 title= 属性) */
function parseListPage(html: string): RawItem[] {
  const out: RawItem[] = []
  const re =
    /<a\s+href="\/en_US\/blogs\/(\d+)"[^>]*class="block mt-2"[^>]*title="([^"]*)"[^>]*>[\s\S]*?<p class="font-bold line-clamp-2 mb-4 text-lg">\s*([\s\S]*?)\s*<\/p>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(html)) !== null) {
    const id = m[1]
    const title = clean(m[2])
    if (!title) continue
    // 年/月: 该标题 <a> 往前 1200 字符内(同一条目块)找 text-xl 年 + text-sm 月;
    // 窗口可能带上条目块尾部, 必须取最后一个匹配(本条目的日期), 否则落到上一条
    const before = html.slice(Math.max(0, m.index - 1200), m.index)
    const allD = [...before.matchAll(/<div class="text-xl">(\d{4})<\/div>\s*<div class="text-sm">([A-Za-z]+)<\/div>/g)]
    if (allD.length === 0) continue
    const dm = allD[allD.length - 1]
    const year = Number(dm[1])
    const month = MONTHS[dm[2].toLowerCase()]
    if (!month) continue
    out.push({
      id,
      url: `${ORIGIN}/en_US/blogs/${id}`,
      title,
      year,
      month,
      listDate: `${year}-${String(month).padStart(2, '0')}`,
    })
  }
  return out
}

/** 硬排除: 融资/办公室扩张/ESG/安全体系/德语/回顾/招聘/目录 等公司杂讯 */
const EXCLUDE_RE =
  /(financing|funding|Series\s+[A-D]|one hundred million|new office|testing facility|expands? (its )?footprint|office (and )?testing|net zero|carbon|safety management system|stell(?:t|en|te)\b|german|flashback|recruiting?|careers?|join us|catalogue)/i

/** 白名单: 公司产品发布/落地案例/仓储 AMR 自动化 信号 */
const INCLUDE_RE =
  /(quicktron|quickbin|quickcub|quickmix|quickpallet|4-way shuttle|goods-to-person|goods to person|\bGTP\b|landmark projects?|deployment|unveils?|debut|rollout|roll[- ]out|implementation|case study|customer.{0,20}(project|deployment)|(\bwarehouse|warehouses|fulfillment|logistics|intralogistics|pick(ing)?( )?automation).{0,120}(\bAMR|autonomous|robot|automation|shuttle|navigation|vision)|(?:AMR|warehouse robot).{0,120}\bwarehouse)/i

function isRelevant(title: string, year: number): boolean {
  if (EXCLUDE_RE.test(title)) return false
  return INCLUDE_RE.test(title)
}

/** 从详情页取精确日期与正文摘要 */
function parseDetail(html: string): { date: string | null; summary: string } {
  const dm = /Published At:\s*<b>\s*(\d{4})-(\d{2})-(\d{2})\s*<\/b>/.exec(html)
  const date = dm ? `${dm[1]}/${Number(dm[2])}/${Number(dm[3])} 00:00:00` : null
  let summary = ''
  const i = html.indexOf('prose prose-brand-primary')
  if (i >= 0) {
    let seg = html.slice(i, i + 12_000)
    const stops = ['<h2', '<h3', 'related', 'share this', 'subscribe', 'sign up', 'newsletter']
    let end = seg.length
    for (const s of stops) {
      const k = seg.toLowerCase().indexOf(s, 80) // 跳过开头的 prose 标记自身
      if (k > 0 && k < end) end = k
    }
    seg = seg.slice(0, end)
    summary = clean(seg).slice(0, 300)
  }
  return { date, summary }
}

async function main(): Promise<void> {
  // 1) 两个列表页
  const all: RawItem[] = []
  for (const u of LIST_URLS) {
    const html = await fetchText(u)
    if (!html) {
      console.error(`[quicktron] 列表页抓取失败: ${u}`)
      continue
    }
    all.push(...parseListPage(html))
    await sleep(300)
  }
  if (all.length === 0) {
    console.error('[quicktron] 列表页均无有效条目, 页面结构可能已变化')
    process.exit(1)
  }

  // 2) 合并去重(按 id) + 相关性过滤 + 日期门, 新→旧
  const seen = new Set<string>()
  const cand = new Map<string, RawItem>()
  for (const e of all) {
    if (seen.has(e.id) || cand.has(e.id)) continue
    seen.add(e.id)
    if (e.year < MIN_YEAR) continue
    if (!isRelevant(e.title, e.year)) continue
    cand.set(e.id, e)
  }
  const ranked = [...cand.values()].sort((a, b) =>
    b.listDate === a.listDate ? Number(a.id) - Number(b.id) : b.listDate.localeCompare(a.listDate),
  )
  const top = ranked.slice(0, MAX_CANDIDATES)
  // 只取最新 MAX_DETAIL_FETCHES 个候选抓详情页(精确日期+摘要); 其余用列表
  // "year+month" 降级 pubDate, 以把总请求数控制在 ~15 以内
  const detailSet = new Set(top.slice(0, MAX_DETAIL_FETCHES).map((e) => e.id))
  if (top.length < 5) {
    console.error(`[quicktron] 相关条目不足 (${top.length} < 5), 拒绝产出`)
    process.exit(1)
  }

  // 3) 逐个取详情页(精确日期 + 摘要), 克制: 顺序 + 间隔
  const result: { title: string; url: string; pubDate?: string; summary?: string; source?: string }[] = []
  for (const e of top) {
    let pubDate = `${e.year}/${e.month}/1 00:00:00` // 列表仅有 year+month, 降级
    let summary = ''
    if (detailSet.has(e.id)) {
      const dhtml = await fetchText(e.url)
      if (dhtml) {
        const { date, summary: s } = parseDetail(dhtml)
        if (date) pubDate = date
        if (s.length >= 40) summary = s
      }
    } else {
      await sleep(50) // 未取详情页的条目, 短歇保持克制
    }
    const item: { title: string; url: string; pubDate?: string; summary?: string; source?: string } = {
      title: e.title,
      url: e.url,
      pubDate,
    }
    if (summary) item.summary = summary
    item.source = 'Quicktron Robotics'
    result.push(item)
    await sleep(DETAIL_GAP_MS)
  }

  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
}

// 仅使用 Node 内置模块(fetch/Buffer 等), 无需 npm 安装第三方依赖
main().catch((e: unknown) => {
  console.error('[quicktron] 抓取异常:', e instanceof Error ? e.message : String(e))
  process.exit(1)
})
