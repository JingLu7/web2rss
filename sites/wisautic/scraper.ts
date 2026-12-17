// wisautic (深圳市汇奥德技术有限公司) 抓取脚本
// 关注: 光源与光学:视觉光源、影像检测与标定产品行业信息
// 排除: 广告软文、商城、招聘、灌水(公司新闻/庆典/认证/招聘等一律不取)
//
// 抓取分支: B (静态 HTML 含列表)
// 观察记录(bsk 真实浏览器, 2026-12-06):
//   - 官网纯服务端渲染, 静态 HTML 即完整列表; 无 XHR/JSON API; 列表/分页均为普通静态页。
//   - 栏目结构: "新闻资讯"(news_lists_533, 共3页18条) 为总入口,
//     下设 "行业资讯"(news_lists_592, 1页6条) 与 "技术资讯"(news_lists_593, 1页6条) 两个子栏目。
//   - 列表条目结构: <div class="news_list clearfix"> 内含
//       <a href="http://www.wisautic.com/news_view_\d+.html" title="...">标题</a>
//       <span class="news_date">YYYY-MM-DD</span>
//   - 详情页含 JSON-LD (WebPage): headline / description / datePublished("YYYY-MM-DD HH:MM:SS");
//     正文容器 <div class="news_content"> (部分文章正文只有图片, 需回退 JSON-LD description)。
//   - 站点没有独立"广告软文/商城/招聘"栏目; 相关性按标题关键词(视觉光源/光源/机器视觉/标定)过滤,
//     公司庆典/认证/融资类与通用机械/仪表/半导体类文章剔除。
//
// 请求预算(运行期): 3 个列表页 + 最多 7 个详情页 = 10 个, 串行 + 400ms 间隔, 普通 UA。
//
// 输出: stdout 打印 JSON 数组 [{title, url, pubDate, summary, source}]
//   pubDate = "YYYY/M/D H:mm:ss" (JSON-LD datePublished 优先, 列表日期兜底)

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

const BASE = 'http://www.wisautic.com'

// 新闻资讯总列表 3 页(含全部 18 条; 子栏目 592/593 为其子集, 不必重复抓)
const LIST_PAGES = [
  `${BASE}/news_lists_533.html`,
  `${BASE}/news_lists_533_p2.html`,
  `${BASE}/news_lists_533_p3.html`,
]

// 相关性: 视觉光源 / 影像检测 / 标定 主题(宁缺毋滥)
const RELEVANCE = /视觉光源|机器视觉|光源|标定|视觉成像|相机标定|影像检测/

const DETAIL_CAP = 7 // 最多抓 7 个详情页取精确日期与摘要

interface RawEntry {
  url: string
  title: string
  date: string // YYYY-MM-DD (列表)
}

interface OutItem {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
}

function log(...a: unknown[]): void {
  console.error('[wisautic]', ...a)
}

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;?/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&middot;/g, '·')
    .replace(/&ldquo;/g, '“')
    .replace(/&rdquo;/g, '”')
    .replace(/&mdash;/g, '—')
    .trim()
}

// 从 news_content 开头做 div 深度扫描, 取第一个闭合 </div> 之前的正文,
// 避免正文为空时窗口滑入页脚(导航文案)造成污染
function bodyText(html: string, startIdx: number, maxLen = 220): string {
  const endBound = Math.min(html.length, startIdx + 12000)
  let depth = 0
  let i = startIdx
  let end = endBound
  while (i < endBound) {
    const open = html.indexOf('<div', i)
    const close = html.indexOf('</div>', i)
    if (close === -1) break
    if (open !== -1 && open < close) {
      depth++
      i = open + 4
    } else {
      depth--
      i = close + 6
      if (depth === 0) {
        end = close
        break
      }
    }
  }
  let t = html.slice(startIdx, end).replace(/<img[^>]*>/g, ' ')
  t = t.replace(/<[^>]+>/g, ' ')
  t = decodeEntities(t)
  t = t.replace(/\s+/g, ' ').trim()
  return t.slice(0, maxLen)
}

// 判断是否为导航/页脚污染文本
function isNavGarbage(t: string): boolean {
  return t.startsWith('网站首页') || t.slice(0, 40).includes('联系我们')
}

async function get(url: string): Promise<string> {
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), 20000)
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
      redirect: 'follow',
      signal: ctrl.signal,
    })
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`)
    const buf = Buffer.from(await res.arrayBuffer())
    return new TextDecoder('utf-8').decode(buf)
  } finally {
    clearTimeout(t)
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function main(): Promise<void> {
  // 1) 抓 3 个列表页, 收集全部条目
  const raw: RawEntry[] = []
  const seenUrl = new Set<string>()
  for (const page of LIST_PAGES) {
    const html = await get(page)
    const re =
      /<a href="(http:\/\/www\.wisautic\.com\/news_view_\d+\.html)"[^>]*>\s*([^<]+?)\s*<\/a>\s*<span class="news_date">\s*([0-9]{4}-[0-9]{2}-[0-9]{2})\s*<\/span>/g
    let m: RegExpExecArray | null
    while ((m = re.exec(html)) !== null) {
      if (seenUrl.has(m[1])) continue
      seenUrl.add(m[1])
      raw.push({ url: m[1], title: decodeEntities(m[2]), date: m[3] })
    }
    log(`list ${page} ok, total ${raw.length}`)
    await sleep(400)
  }

  // 2) 相关性过滤(宁缺毋滥), 按日期降序, 限量
  const relevant = raw
    .filter((e) => RELEVANCE.test(e.title))
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
    .slice(0, DETAIL_CAP)
  log(
    `relevant: ${relevant.map((e) => e.title).join(' | ')}`,
  )
  if (relevant.length < 5) {
    throw new Error(`相关条目不足 5 条(仅 ${relevant.length}), 拒绝产出低质 feed`)
  }

  // 3) 逐个抓详情页: 精确日期 + 摘要
  const out: OutItem[] = []
  for (const e of relevant) {
    try {
      const html = await get(e.url)
      // JSON-LD
      const head = html.match(/"headline"\s*:\s*"([^"]*)"/)
      const desc = html.match(/"description"\s*:\s*"((?:[^"\\]|\\.)*)"/)
      const pub = html.match(/"datePublished"\s*:\s*"(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})"/)
      // 正文(深度扫描到 content div 闭合处)
      const ci = html.indexOf('<div class="news_content">')
      let summary = ci >= 0 ? bodyText(html, ci + '<div class="news_content">'.length) : ''
      // 正文污染/过短(如正文只有图片) → 回退 JSON-LD description, 仍不行则留空
      if (!summary || isNavGarbage(summary) || summary.length < 15) {
        summary = desc ? decodeEntities(desc[1].replace(/\\r\\n/g, ' ')) : ''
        if (summary.length < 5) summary = ''
      }
      summary = summary.slice(0, 200)

      let pubDate: string | undefined
      if (pub) {
        const [, y, mo, d, h, mi, se] = pub
        pubDate = `${+y}/${+mo}/${+d} ${+h}:${mi}:${se}`
      } else {
        const [, y, mo, d] = e.date.split('-')
        pubDate = `${+y}/${+mo}/${+d} 00:00:00`
      }

      out.push({
        title: head ? decodeEntities(head[1]) : e.title,
        url: e.url,
        pubDate,
        summary,
        source: '深圳市汇奥德技术有限公司',
      })
      log(`detail ${e.url} ok`)
    } catch (err) {
      // 详情页失败时回退列表信息, 仍保留该条目
      log(`detail ${e.url} failed: ${(err as Error).message}; fallback to list data`)
      const [, y, mo, d] = e.date.split('-')
      out.push({
        title: e.title,
        url: e.url,
        pubDate: `${+y}/${+mo}/${+d} 00:00:00`,
        summary: '',
        source: '深圳市汇奥德技术有限公司',
      })
    }
    await sleep(400)
  }

  process.stdout.write(JSON.stringify(out, null, 2))
  log(`done, ${out.length} items`)
}

main().catch((err) => {
  console.error('[wisautic] FATAL:', err)
  process.exit(1)
})
