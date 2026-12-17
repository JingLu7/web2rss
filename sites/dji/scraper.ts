/**
 * web2rss scraper: dji（大疆官网 https://www.dji.com/）
 *
 * 抓取分支: B —— 静态 HTML 含列表，fetch + 解析（运行期不需要浏览器）。
 *   浏览器观察结论(bsk):
 *   - 站点为 Next.js 服务端渲染；页面 HTML 内嵌 <script id="__NEXT_DATA__" type="application/json">，
 *     其中 props.initialState.page.data.components_data[] 里 slug=mediaListingSection 的组件
 *     携带 mediaListingData.data.news_reports[]（含 slug/title/published_at/excerpt/category/tags）。
 *   - 列表/分页无独立 XHR/JSON API；SSG 返回内容受 ?page 参数影响的预渲染变体:
 *     不带参数=最新变体(约 13 条近期), 任意 ?page=N=同一较早变体(约 13 条), total≈472。
 *     取 3 个请求(裸 URL + ?page=2 + ?page=3)合并去重即可获得约 26 条跨 2025-08~2026-11 的条目。
 *
 * 栏目选择（与兴趣「无人机视觉、机器视觉相机、农业/工业视觉方案产品发布与行业动态」最匹配）:
 *   https://www.dji.com/cn/media-center/announcements（媒体中心·新闻/公告，含产品发布 tag）
 *   不使用: 媒体报道(第三方软文)、行业新闻(跳 enterprise.dji.com)、农业新闻(跳 ag.dji.com)、
 *   商城(store.dji.com)、招聘(we.dji.com)、天空之城(bbs.dji.com) 与订阅/电商推广内容。
 *
 * 相关性过滤（宁缺毋滥）:
 *   保留: 标题/摘要命中 无人机|农业|Matrice|机场|Dock|运载|禅思|Laser|激光雷达|航测|图传|巡检|
 *   低空|行业 之一的条目（行业级/农业无人机、视觉感知与机器视觉载荷、行业产品发布与行业动态）。
 *   丢弃: Osmo/Mini/RS/Mic/Power 等纯消费级影像与储能产品发布、天空之城影像大赛（社区灌水）、
 *   影视节/电影节 PR、展会生态泛新闻、商城/广告类内容。
 *
 * 输出: JSON 数组到 stdout，元素 {title, url, pubDate?, summary?, source?}，url 为绝对地址。
 *   pubDate 形如 "YYYY/M/D H:mm:ss"。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36'

interface Entry {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
}

interface RawItem {
  slug?: string
  title?: string
  published_at?: string
  create_time?: string
  excerpt?: string
  category?: string
  tags?: string[]
}

async function fetchHtml(url: string): Promise<string> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    },
    redirect: 'follow',
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`)
  return await res.text()
}

/**
 * 从页面 HTML 提取 __NEXT_DATA__ JSON；
 * 主路径: components_data[] 中 slug=mediaListingSection 的 mediaListingData.data.news_reports。
 * 兜底: 对 script 文本直接按字段正则抓取，防止组件路径结构调整。
 */
function extractReports(html: string): RawItem[] {
  const i = html.indexOf('__NEXT_DATA__')
  if (i >= 0) {
    const s = html.indexOf('>', i) + 1
    const e = html.indexOf('</script>', s)
    if (s > 0 && e > s) {
      const raw = html.slice(s, e).trim()
      try {
        const obj = JSON.parse(raw)
        const collect: RawItem[] = []
        const walk = (o: unknown): void => {
          if (Array.isArray(o)) {
            for (const v of o) walk(v)
          } else if (o && typeof o === 'object') {
            const rec = o as Record<string, unknown>
            if (rec.slug === 'mediaListingSection') {
              const ml = rec.data as { mediaListingData?: { data?: { news_reports?: RawItem[] } } } | undefined
              const reps = ml?.mediaListingData?.data?.news_reports
              if (Array.isArray(reps)) collect.push(...reps)
            }
            for (const v of Object.values(rec)) walk(v)
          }
        }
        walk(obj)
        if (collect.length) return collect
      } catch {
        /* fall through to regex fallback */
      }
    }
  }
  // 兜底：news_reports 元素字段顺序稳定为 slug,title,published_at,...,excerpt
  const out: RawItem[] = []
  const re = /\{"slug":"([^"]+)","title":"([^"]+)","published_at":"([^"]+)"/g
  let m: RegExpExecArray | null
  while ((m = re.exec(html)) !== null) {
    // excerpt 在该对象内 excerpt 字段处
    const tail = html.slice(m.index, m.index + 2000)
    const em = tail.match(/"excerpt":"((?:[^"\\]|\\.)*)"/)
    out.push({ slug: m[1], title: m[2], published_at: m[3], excerpt: em ? em[1].replace(/\\"/g, '"') : undefined })
    if (out.length >= 60) break
  }
  return out
}

/** "YYYY-MM-DD HH:mm:ss" -> "YYYY/M/D H:mm:ss"；失败返回 undefined */
function toPubDate(s?: string): string | undefined {
  if (!s) return undefined
  const m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/)
  if (!m) return undefined
  const h = m[4] ?? '0'
  const mi = m[5] ?? '0'
  const se = m[6] ?? '0'
  return `${+m[1]}/${+m[2]}/${+m[3]} ${+h}:${mi}:${se}`
}

function clean(s?: string): string {
  return (s ?? '').replace(/\s+/g, ' ').trim()
}

function main(): void {
  try {
    ;(async () => {
      // 观察结论: 不带 page 参数返回最新 SSG 变体(约 13 条近期条目);
      // 任意 ?page=N 返回同一较早变体(约 13 条)。取 3 个请求合并去重覆盖约 26 条。
      const pages = ['', '?page=2', '?page=3']
      const byUrl = new Map<string, Entry>()
      const byIso = new Map<string, string>()

      for (const page of pages) {
        const url = `https://www.dji.com/cn/media-center/announcements${page}`
        let html: string
        try {
          html = await fetchHtml(url)
        } catch (err) {
          console.error(`dji: fetch failed ${url}: ${String(err)}`)
          continue
        }
        const items = extractReports(html)
        for (const it of items) {
          const abs = it.slug ? `https://www.dji.com/cn/media-center/announcements/${it.slug}` : ''
          if (!abs) continue
          const rawText =
            `${it.title ?? ''} ${it.excerpt ?? ''} ${(it.tags ?? []).join(' ')} ${it.category ?? ''}`.replaceAll(/\s+/g, ' ')
          // 明确丢弃: 社区活动/影视节 PR/纯消费级产品（相机、运动相机、稳定器、航拍消费机、储能、麦克风）
          const drop = /天空之城|影像大赛|电影节|Osmo|Mini 5|RS 5|Power 1000|Nano|Neo 2|稳定器|运动相机|航拍机|麦克风|消费级/i.test(rawText)
          if (drop) continue
          // 保留: 行业级/农业无人机、视觉感知与机器视觉载荷（禅思/激光雷达/航测）、机场/Dock、图传、运载、低空经济与行业动态
          const keep = /无人机|农业|Matrice|机场|Dock|运载|禅思|Laser|激光雷达|航测|图传|巡检|低空|行业|农业无人机/i.test(rawText)
          if (!keep) continue
          const iso = (it.published_at ?? it.create_time ?? '').slice(0, 19)
          const entry: Entry = {
            title: clean(it.title),
            url: abs,
            pubDate: toPubDate(it.published_at) ?? toPubDate(it.create_time),
            summary: clean(it.excerpt).slice(0, 400),
            source: 'DJI 大疆官网',
          }
          if (!entry.title) continue
          const prev = byUrl.get(abs)
          // 同一条目取更精确（含时间）的日期
          if (!prev || (iso && !byIso.get(abs))) byUrl.set(abs, entry)
          if (iso) byIso.set(abs, iso)
        }
        // 克制抓取: 串行 + 小延迟
        await new Promise((r) => setTimeout(r, 1500))
      }

      const entries = [...byUrl.entries()]
        .map(([url, e]) => ({ e, k: byIso.get(url) ?? '' }))
        .sort((a, b) => b.k.localeCompare(a.k))
        .map((x) => x.e)
      console.log(JSON.stringify(entries, null, 2))
      if (entries.length < 5) {
        console.error(`dji: 过滤后仅 ${entries.length} 条 (<5)`)
        process.exitCode = 1
      }
    })()
  } catch (e) {
    console.error('dji: unexpected error', e)
    process.exitCode = 1
  }
}

main()
