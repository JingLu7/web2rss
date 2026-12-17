/**
 * web2rss scraper: arduino (arduino.cc)
 *
 * 关注: 开源硬件:Arduino视觉/传感器入门教程与项目实践
 * 排除: 广告软文、商城、招聘、灌水
 *
 * 抓取分支: A. 列表/分页有 JSON API → 直接 fetch 该 API(运行期不需要浏览器)
 *
 * 观察结论(2026-12, bsk 真实浏览器 + 直接 fetch 验证):
 *   - www.arduino.cc 为 Next.js 服务端渲染,无独立列表 XHR;首页导航指向三个内容源:
 *       blog.arduino.cc          官方博客(裸 fetch 被 Cloudflare 403,不采用)
 *       projecthub.arduino.cc    项目库 SPA,无静态列表;其 HTML 内暴露官方 JSON API
 *       docs.arduino.cc/learn/   文档教程目录(静态页,可作补充,本期不采用)
 *   - 所用 API: https://projecthub-api.arduino.cc/api/v1/projects/
 *       ?name=<phrase>&ordering=trending&page=N&page_size=60
 *     坑:不带 page 参数的 name 搜索会返回截断的流式响应(JSON 解析失败),
 *     必须带 page=1 才能拿到完整 JSON(已实测)。多词短语用连字符,如 face-recognition。
 *   - 条目字段: name / one_liner / created_at / type(tutorial|project|showcase|protip) /
 *     difficulty / slug(详情页绝对地址 https://projecthub.arduino.cc/<slug>/,实测 200)。
 *   - 关注点映射:视觉/传感器 → vision & sensor 类关键词搜索;只保留
 *     type ∈ {tutorial, project}(showcase/protip 偏展示/经验帖,排除)。
 *     商城(store.arduino.cc)、招聘与广告类内容不在 Projects Hub 中,无需额外处理,
 *     另加噪声关键词兜底过滤。
 *
 * 请求预算(每次运行): 7 关键词 × 2 页,串行 + 1.2s 间隔,单请求 30s 超时,失败重试 1 次;
 *   全部成功时共 14 个 GET(≤ 15 预算)。
 *
 * 输出: JSON 数组到 stdout,{title, url, pubDate?, summary?, source?};
 *   pubDate 由 created_at(UTC)换算为 "YYYY/M/D H:mm:ss",url 为绝对地址。
 */

import crypto from 'node:crypto'

const API = 'https://projecthub-api.arduino.cc/api/v1/projects/'
const DETAIL_BASE = 'https://projecthub.arduino.cc/'
const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 web2rss/0.1'
const SOURCE = 'Arduino Project Hub'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// 「视觉/传感器入门教程与项目实践」相关关键词(视觉在前,传感器在后)
const KEYWORDS = [
  'camera',
  'object-detection',
  'face-recognition',
  'computer-vision',
  'temperature-sensor',
  'ultrasonic-sensor',
  'gas-sensor',
]

const MAX_RESULTS = 25

interface HubItem {
  id: string
  name: string
  one_liner?: string
  slug?: string
  created_at?: string
  type?: string
  posted_by?: { username?: string }
}

// 视觉/传感器相关性(标题+简介,宁缺毋滥)
const RELEVANT =
  /camera|vision|visual|image|photo|picture|object[- ]?detect|face|eye|opencv|ocr|recogni(s|z)|temperature|humid|pressure|gas|ultrasonic|lux|light|sound|motion|\bpir\b|rain|water[- ]level|dht|bmp|sensor/i
// 显式剔除:招聘/广告/商城/灌水信号
const NOISE =
  /\bjob\b|career|hiring|recruit|free\s+course|webinar|giveaway|sponsored|for\s+sale|discount/i

function isRelevant(it: HubItem): boolean {
  return RELEVANT.test(`${it.name} ${it.one_liner ?? ''}`)
}
function isNoise(it: HubItem): boolean {
  return NOISE.test(`${it.name} ${it.one_liner ?? ''}`)
}

async function fetchJson(url: string, attempts = 2): Promise<any> {
  let lastErr: unknown
  for (let i = 0; i < attempts; i++) {
    try {
      const ctrl = new AbortController()
      const t = setTimeout(() => ctrl.abort(), 30000)
      const res = await fetch(url, {
        headers: { 'user-agent': UA, accept: 'application/json' },
        signal: ctrl.signal,
      })
      clearTimeout(t)
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`)
      return await res.json()
    } catch (e) {
      lastErr = e
      if (i < attempts - 1) await sleep(4000)
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
}

function buildUrl(keyword: string, page: number): string {
  const q = new URLSearchParams({
    name: keyword,
    ordering: 'trending',
    page: String(page),
    page_size: '60',
  })
  return `${API}?${q.toString()}`
}

function parsePubDate(s?: string): string | undefined {
  const m = (s ?? '').match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/)
  if (!m) return undefined
  return `${+m[1]}/${+m[2]}/${+m[3]} ${+m[4]}:${+m[5]}:00`
}

const clean = (s?: string) =>
  String(s ?? '')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

const dedupeKey = (it: HubItem) =>
  it.slug
    ? `s:${it.slug}`
    : `i:${crypto.createHash('sha1').update(it.id ?? it.name).digest('hex')}`

async function main() {
  const pool = new Map<string, HubItem>()
  for (const kw of KEYWORDS) {
    for (const page of [1, 2]) {
      const data = await fetchJson(buildUrl(kw, page)).catch((e) => {
        process.stderr.write(`arduino: ${kw} p${page} failed: ${e?.message ?? e}\n`)
        return null
      })
      for (const it of data?.data?.results ?? []) {
        if (!it?.id || !it?.slug || !it?.name) continue
        if (it.type !== 'tutorial' && it.type !== 'project') continue
        if (!isRelevant(it) || isNoise(it)) continue
        if (!pool.has(dedupeKey(it))) pool.set(dedupeKey(it), it)
      }
      await sleep(1200)
    }
  }

  const entries = [...pool.values()]
    .sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')))
    .slice(0, MAX_RESULTS)
    .map((it) => ({
      title: clean(it.name),
      // 站点真实详情路由是 /<用户名>/<slug>;单段 /<slug> 会被 SPA 当成 [username] 页渲染"找不到"
      url: `${DETAIL_BASE}${it.posted_by?.username ?? ''}/${it.slug}/`,
      pubDate: parsePubDate(it.created_at),
      summary: clean(it.one_liner).slice(0, 800),
      source: SOURCE,
    }))

  if (entries.length < 5) {
    throw new Error(`only ${entries.length} relevant entries (need >=5)`)
  }
  process.stdout.write(JSON.stringify(entries, null, 2) + '\n')
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e)
  process.exit(1)
})
