// eepw (电子产品世界) 机器视觉频道抓取脚本
// 关注: 机器视觉、工业相机、视觉传感器、边缘视觉的行业动态、产品发布与教程
// 排除: 广告软文、商城、招聘、灌水(论坛/求职/商城/活动页一律不取)
//
// 抓取分支: B (静态 HTML 含列表)
// 观察记录(bsk 真实浏览器, 2026-12-06):
//   - 首页与列表页均为服务端渲染, <title> 有值, 静态 HTML 即完整列表; 分页走 URL 非 XHR。
//   - 站点没有"机器视觉"独立频道, 但提供标签列表页:
//       https://www.eepw.com.cn/news/listbylabel/label/机器视觉   (约30条, 新→旧)
//       https://www.eepw.com.cn/news/listbylabel/label/工业相机   (约6条)
//       https://www.eepw.com.cn/news/listbylabel/label/图像传感器 (约30条, 混有手机/医疗/安防, 需相关性过滤)
//   - 列表页无日期, 无分页; 条目结构: <div class="labeltitle borderb"> 内
//       <h2><a href="https://www.eepw.com.cn/article/YYMM/id.htm">标题</a></h2>
//       <li class="f12glist">摘要…</li> (首个 li 为摘要, 其后 li 为关键字)
//   - 详情页含 JSON-LD (TechArticle): datePublished="2026-09-17T17:01:24+08:00", description=摘要。
//   - article URL 路径 /article/YYYYMM/ 含发布年月, 可作日期兜底。
//
// 请求预算(运行期): 3 个标签列表页 + 最多 12 个详情页(取最新且相关的 top12) = ~15 个, 串行 + 450ms 间隔, 普通 UA。
//
// 输出: stdout 打印 JSON 数组 [{title, url, pubDate, summary, source}]
//   pubDate = "YYYY/M/D H:mm:ss"(来自详情页 JSON-LD datePublished, +08:00; 解析失败时按 URL 年月兜底为月初)。



const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

const LABELS: { name: string; needRelevance: boolean }[] = [
  { name: '机器视觉', needRelevance: false },
  { name: '工业相机', needRelevance: false },
  { name: '图像传感器', needRelevance: true }, // 混入手机/医疗/安防 CMOS, 需过滤
]

const RELEVANCE_KW = [
  '机器视觉', '工业视觉', '机器人视觉', '机器', '工业', '机器人', '边缘',
  '相机', '视觉', '全局快门', '线扫', '自动驾驶', '车载', '视觉传感器',
]

const EXCLUDE_URL = /\/(thread|post|reply)\/|forum\.|job\.|space|passport|count\.eepw|share\.eepw|diagram\.eepw|seminar\.eepw|forum|edu\.|v\.eepw|emag\.|ad\.eepw/i

const TOP_N = 12

interface Item {
  title: string
  url: string
  summary?: string
  label: string
  // 排序用: yy*100+mm 降序, 其次 article id 降序
  yymm: number
  aid: number
}

function log(...a: unknown[]) {
  console.error('[eepw]', ...a)
}

async function get(url: string): Promise<string> {
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), 20000)
  try {
    const res = await fetch(url, {
      headers: { 'user-agent': UA, accept: 'text/html,*/*', 'accept-language': 'zh-CN,zh;q=0.9' },
      redirect: 'follow',
      signal: ctrl.signal,
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.text()
  } finally {
    clearTimeout(t)
  }
}

function decodeEntities(s: string): string {
  return s
    .replaceAll('&nbsp;', ' ')
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
}

// 注意: 老格式 URL 形如 /article/237947.htm(6 位纯 ID), 不能误匹配为年月!
function urlSortKey(url: string): { yymm: number; aid: number } {
  const m = url.match(/\/article\/(20[0-9]{2})(0[1-9]|1[0-2])\/?(\d*)(?:\.htm)?/)
  const m2 = url.match(/\/article\/(\d+)\.htm/)
  if (m) {
    return { yymm: parseInt(m[1], 10) * 100 + parseInt(m[2], 10), aid: m[3] ? parseInt(m[3], 10) : 0 }
  }
  if (m2) return { yymm: 0, aid: 0 } // 老文章(纯ID, 无年月信息): 一律排到末尾, 不与有年月的比 aid
  return { yymm: 0, aid: 0 }
}

function parseLabelList(html: string, label: string): Item[] {
  const out: Item[] = []
  const chunks = html.split(/class="labeltitle[^"]*"/)
  for (const c of chunks.slice(1)) {
    const seg = c.slice(0, 4000)
    const hm = seg.match(/<h2><a\s+href="(https:\/\/www\.eepw\.com\.cn\/article\/[^"]+)"[^>]*>([^<]+)<\/a><\/h2>/)
    if (!hm) continue
    const url = hm[1]
    const title = decodeEntities(hm[2]).replace(/\s+/g, ' ').trim()
    if (!title || EXCLUDE_URL.test(url)) continue
    // 摘要: h2 之后第一个 f12glist li, 直到 </li>
    const after = seg.slice(seg.indexOf('</h2>'))
    let summary = ''
    const li = after.match(/<li class="f12glist">([\s\S]*?)<\/li>/)
    if (li && !/^关键字/.test(li[1].trim())) {
      summary = decodeEntities(li[1]).replace(/<[^>]+>/g, ' ').replace(/&nbsp;?/g, ' ').replace(/\s+/g, ' ').trim()
    }
    const { yymm, aid } = urlSortKey(url)
    out.push({ title, url, summary: summary.slice(0, 300), label, yymm, aid })
  }
  return out
}

function isRelevant(item: Item): boolean {
  const text = `${item.title} ${item.summary ?? ''}`
  return RELEVANCE_KW.some((k) => text.includes(k))
}

function parseDetailDate(html: string): { date?: string; desc?: string } {
  // JSON-LD TechArticle
  const m = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)
  if (m) {
    try {
      const j = JSON.parse(m[1])
      if (j && (j.datePublished || j.description)) {
        return { date: j.datePublished, desc: j.description }
      }
    } catch {
      /* fallthrough */
    }
  }
  // 兜底正则
  const dp = html.match(/"datePublished"\s*:\s*"([^"]+)"/)
  const dc = html.match(/"description"\s*:\s*"([^"]*)"/)
  return { date: dp?.[1], desc: dc?.[1] }
}

function toPubDate(iso: string): string | undefined {
  // "2026-09-17T17:01:24+08:00" -> "2026/9/17 17:01:24" (按 +08:00 时区字面值)
  const m = iso.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?/)
  if (!m) return undefined
  const [, y, mo, d, h, mi, s = '00'] = m
  return `${y}/${+mo}/${+d} ${+h}:${mi}:${s}`
}

async function main() {
  // 1) 抓 3 个标签列表页
  const all: Item[] = []
  const seen = new Set<string>()
  for (const lb of LABELS) {
    try {
      const url = 'https://www.eepw.com.cn/news/listbylabel/label/' + encodeURIComponent(lb.name)
      const html = await get(url)
      const items = parseLabelList(html, lb.name)
      const kept = items.filter((it) => (!lb.needRelevance || isRelevant(it)))
      log(`标签 [${lb.name}]: 列表 ${items.length} 条, 相关保留 ${kept.length} 条`)
      for (const it of kept) {
        if (!seen.has(it.url)) {
          seen.add(it.url)
          all.push(it)
        }
      }
    } catch (e) {
      log(`标签 [${lb.name}] 抓取失败:`, e)
    }
    await new Promise((r) => setTimeout(r, 450))
  }

  // 2) 取最新 top N (URL 年月降序, 同月按 id 降序) —— 老文章(2016–2024)自然被排在末尾
  all.sort((a, b) => (b.yymm - a.yymm) || (b.aid - a.aid))
  const top = all.slice(0, TOP_N)
  log(`合并去重后 ${all.length} 条, 取最新 ${top.length} 条补详情日期/摘要`)

  // 3) 逐条抓详情页, 取 JSON-LD 的 datePublished 与 description
  const out = top.map((it) => ({
    title: it.title,
    url: it.url,
    pubDate: undefined as string | undefined,
    summary: it.summary || undefined,
    source: `EEPW · ${it.label}`,
  }))

  for (let i = 0; i < top.length; i++) {
    const it = top[i]
    try {
      const html = await get(it.url)
      const { date, desc } = parseDetailDate(html)
      const pd = date ? toPubDate(date) : undefined
      out[i].pubDate = pd ?? urlMonthPubDate(it.url)
      if (!out[i].summary && desc) out[i].summary = decodeEntities(desc).replace(/\s+/g, ' ').trim().slice(0, 300)
      log(`详情 ${i + 1}/${top.length} ok: ${out[i].pubDate ?? '(无日期)'} ${it.title.slice(0, 30)}`)
    } catch (e) {
      out[i].pubDate = urlMonthPubDate(it.url)
      log(`详情 ${i + 1}/${top.length} 失败, 用 URL 年月兜底:`, e)
    }
    await new Promise((r) => setTimeout(r, 450))
  }

  process.stdout.write(JSON.stringify(out, null, 2) + '\n')
}

// URL /article/YYYYMM/ -> "YYYY/M/1 0:00:00" (仅当月度信息可用时的兜底, 表示"该月内")
function urlMonthPubDate(url: string): string | undefined {
  const m = url.match(/\/article\/(20[0-9]{2})(0[1-9]|1[0-2])\//)
  if (!m) return undefined
  return `${m[1]}/${+m[2]}/1 0:00:00`
}

main().catch((e) => {
  console.error('[eepw] fatal', e)
  process.stderr.write(JSON.stringify([], null, 2) + '\n')
  process.exit(1)
})
