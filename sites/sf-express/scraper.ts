#!/usr/bin/env tsx
/**
 * web2rss scraper: sf-express (https://www.sf-express.com/)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - 网站为 Next.js App Router 应用(www.sf-express.com/chn/sc 中国内地中文站)。
 *   首页与新闻资讯列表均为服务端渲染(SSR 静态 HTML 含 10 条最新列表),
 *   但列表页的「更多」按钮会展开为完整年度列表,展开数据不走新的网络请求,
 *   而是由页面运行时直接调用一个 JSON 数据接口(在 bsk network 中观察到):
 *
 *     GET https://www-static.sf-express.com/cxcms/news
 *         ?filters[day][$lt]=<当年+1>-01-01
 *         &filters[day][$gte]=<当年>-01-01
 *         &pagination[start]=0
 *         &pagination[limit]=50
 *         &sort=day:DESC
 *         &locale=zh-CN&populate=deep
 *
 *   该接口为 Strapi 风格 CMS 接口,返回 {data:[{id,title,description,content,
 *   day,publishedAt,...}],meta.pagination}。curl 直连(带 UA)即可返回 200,
 *   无需 Referer/Cookie,也无需浏览器渲染。
 * - 新闻资讯列表页: https://www.sf-express.com/chn/sc/news
 *   (「关于我们 > 新闻资讯」,2018 年至今的集团新闻;每年约 20~40 条,
 *    2026 年 total=27)。文章详情: https://www.sf-express.com/chn/sc/news/<id>
 * - 用户关注「物流科技:顺丰智能仓储、机器视觉分拣、物流自动化行业动态与案例」,
 *   因此对每条新闻的 标题+描述+正文 做关键词相关性过滤(宁缺毋滥):
 *   仅保留命中≥2 个"强科技词"的条目(强词库见 RELEVANCE_PATTERNS),
 *   自然排除 军采暂停说明、员工表彰、赛事/展会公关、ESG 报告、招聘 等
 *   非物流科技内容;招聘/商城内容本就不在此新闻列表中(人才招聘指向
 *   hr.sf-express.com,商城/采购指向 sf-freight/dipp 等子站,一律不抓)。
 *
 * 抓取分支: A. 列表/分页有 JSON API → 直接 fetch 该 API(运行期不需要浏览器)。
 *   1) 计算当前年份(以本机日期为准),请求当年 [1-1, 12-31] 的新闻,
 *      limit=50(一年新闻量远小于 50,一次请求即全量,无分页压力);
 *      若当年 <5 条,自动追加上一年的请求(最多 2 次 API 请求);
 *   2) 合并、按 day/时间倒序、按 url 去重;
 *   3) 关键词过滤保留物流科技相关条目(要求≥5 条,不足则退出报错);
 *   4) 输出 JSON 数组到 stdout: {title, url(绝对), pubDate, summary, source}。
 *
 * 产出: 2026 年实测 7 条(411 New Balance 智慧交付中心、416 lululemon 武汉
 *   自动化物流中心、412 SRC/RFID 标准体系、417 与阿里 AI/智慧物流合作、
 *   421 数智供应链"家顺通"、407 超聚变数智供应链/智能仓储、409 跨境智慧物流),
 *   pubDate 来自 publishedAt(UTC ISO→北京时间,形如 "YYYY/M/D H:mm:ss"),
 *   summary 优先取 CMS description,缺省时取正文去标签前 200 字。
 * 请求预算: 1~2 个 API 请求,串行,带普通 User-Agent。
 * 仅使用 Node 内置模块(fetch),无第三方依赖。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

const API_BASE = 'https://www-static.sf-express.com/cxcms/news'
const SITE_BASE = 'https://www.sf-express.com'
const PAGE_LIMIT = 50 // 单年新闻量 < 50,一页取全量
const TIMEOUT_MS = 20_000
const MIN_ENTRIES = 5 // 产出下限(宁缺毋滥,但满足任务 ≥5)
const MIN_HITS = 2 // 命中强科技词次数下限;≥2 可稳定隔离"蹭词"的公关稿

// 物流科技强相关词库(与用户兴趣"智能仓储/机器视觉分拣/物流自动化行业动态与案例"对齐)
const RELEVANCE_PATTERNS: string[] = [
  '智能仓储|智慧仓储|智能仓库|立库', // 智能仓储
  '智慧交付', // 智慧(自动化)交付/履约中心
  '自动化', // 物流自动化/自动化设备/自动化分拣
  '机器视觉|自动分拣|分拣机器人|智能分拣', // 机器视觉分拣
  'RFID|射频识别', // 自动化感知/溯源
  '数智化供应链|数智供应链|智慧供应链|智慧物流', // 智慧物流/数智供应链动态
  '人工智能|大模型|机器学习', // 物流 AI
  '无人车|无人仓|无人枢纽|AGV', // 无人化自动化
]

interface CmsItem {
  id: number
  title: string
  description?: string
  content?: string
  day: string // "YYYY-MM-DD"(CMS 排期日,北京时间日历日)
  publishedAt?: string // ISO UTC,如 "2026-12-04T05:43:53.117Z"
  [k: string]: unknown
}

async function fetchJson(url: string, attempts = 2): Promise<unknown | null> {
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          Accept: 'application/json, text/plain;q=0.9, */*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9',
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'follow',
      })
      if (!res.ok) break // 4xx/5xx 不重试
      return (await res.json()) as unknown
    } catch {
      if (i + 1 < attempts) await new Promise((r) => setTimeout(r, 1500))
    }
  }
  return null
}

/** 拉取某年新闻(整年,倒序);失败返回 null */
async function fetchYear(year: number): Promise<CmsItem[] | null> {
  const params = new URLSearchParams({
    'sort': 'day:DESC',
    'locale': 'zh-CN',
    'populate': 'deep',
    'pagination[start]': '0',
    'pagination[limit]': String(PAGE_LIMIT),
  })
  // 中括号/$ 需保持字面量:URLSearchParams 会正确编码,服务端按 Strapi 语法解析
  params.set('filters[day][$gte]', `${year}-01-01`)
  params.set('filters[day][$lt]', `${year + 1}-01-01`)
  const data = await fetchJson(`${API_BASE}?${params.toString()}`)
  const arr = (data as { data?: CmsItem[] })?.data
  return Array.isArray(arr) ? arr : null
}

/** publishedAt(UTC ISO)→ "YYYY/M/D H:mm:ss"(按北京时间展示);失败用 day 补 12:00 */
function toPubDate(it: CmsItem): string {
  const iso = it.publishedAt
  if (iso) {
    const t = Date.parse(iso)
    if (Number.isFinite(t)) {
      const d = new Date(t + 8 * 3_600_000) // UTC+8
      const p = (x: number) => String(x).padStart(2, '0')
      return `${d.getUTCFullYear()}/${d.getUTCMonth() + 1}/${d.getUTCDate()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`
    }
  }
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(it.day ?? '')
  if (dm) return `${dm[1]}/${Number(dm[2])}/${Number(dm[3])} 12:00:00`
  return ''
}

/** 去除 HTML 标签与常见实体,压缩空白 */
function stripHtml(s: string): string {
  return s
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

/** 相关性判定:标题+描述+正文命中强科技词次数 ≥ MIN_HITS */
function isRelevant(it: CmsItem): boolean {
  const text = `${it.title ?? ''} ${it.description ?? ''} ${stripHtml(it.content ?? '')}`
  let hits = 0
  for (const re of RELEVANCE_PATTERNS) {
    const m = text.match(new RegExp(re, 'g'))
    if (m) hits += m.length
  }
  return hits >= MIN_HITS
}

async function main(): Promise<void> {
  // 按本机日历年(浏览器/接口同为北京口径,直接取本地年份);
  // 先抓当年;不足 MIN_ENTRIES 时再补上一年
  const localYear = new Date().getFullYear()
  let items = await fetchYear(localYear)
  if (items === null) {
    console.error(`[sf-express] 新闻 API 抓取失败: ${API_BASE}`)
    process.exit(1)
  }
  if (items.length < MIN_ENTRIES) {
    const prev = await fetchYear(localYear - 1)
    if (prev) items = [...prev, ...items]
  }

  // 按发布日/时间倒序
  items.sort((a, b) => (b.day < a.day ? -1 : b.day > a.day ? 1 : (b.publishedAt ?? '').localeCompare(a.publishedAt ?? '')))

  const seen = new Set<string>()
  const out: { title: string; url: string; pubDate?: string; summary?: string; source?: string }[] = []
  for (const it of items) {
    if (!it?.id || !it.title?.trim() || !it.day) continue
    if (!isRelevant(it)) continue // 与物流科技无关/软文性质,丢弃(宁缺毋滥)
    const url = `${SITE_BASE}/chn/sc/news/${it.id}`
    if (seen.has(url)) continue
    seen.add(url)
    const entry: { title: string; url: string; pubDate?: string; summary?: string; source?: string } = {
      title: it.title.trim(),
      url,
      source: '顺丰官网-新闻资讯',
    }
    const pd = toPubDate(it)
    if (pd) entry.pubDate = pd
    const summary = stripHtml(it.description ?? '') || stripHtml(it.content ?? '').slice(0, 200)
    if (summary) entry.summary = summary
    out.push(entry)
  }

  if (out.length < MIN_ENTRIES) {
    console.error(`[sf-express] 物流科技相关条目不足: ${out.length} < ${MIN_ENTRIES},当年过滤过严或站点结构已变化`)
    process.exit(1)
  }
  process.stdout.write(JSON.stringify(out, null, 2) + '\n')
}

main().catch((e: unknown) => {
  console.error('[sf-express] 抓取异常:', e instanceof Error ? e.message : String(e))
  process.exit(1)
})
