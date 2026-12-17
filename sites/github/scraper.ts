#!/usr/bin/env tsx
/**
 * web2rss scraper: github (https://github.com/)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - 首页 https://github.com/ 是营销落地页(Sign up 表单 + 产品区);与用户关注
 *   「机器视觉、CV算法、视觉检测开源项目动态与教程(trending)」最匹配的板块是
 *   **Trending repositories** 页 https://github.com/trending?since=daily|weekly|monthly。
 * - bsk network 面板确认: trending 列表全部**服务端渲染(SSR)**, 主文档即含
 *   完整列表(`<article class="Box-row">` ×13~17), 无 XHR/JSON 列表接口 → 排除分支 A;
 *   静态 HTML 含完整列表且普通 UA fetch/curl 可正常访问(无 gitee 式反爬墙)→ 可行分支 B。
 * - Trending 页每篇条目 DOM:
 *     <article class="Box-row">
 *       <h2 class="h3 lh-condensed"><a href="/owner/repo">Owner / repo</a></h2>
 *       <p class="col-9 color-fg-muted my-1 tmp-pr-4">描述</p>
 *       <span itemprop="programmingLanguage">Python</span>
 *       <a href="/owner/repo/stargazers">… 91,854</a>
 *       <span>…</span> 499 stars today / N stars this week / this month
 *     (trending 页不给出精确时间戳, 只有周期内 stars 数)
 * - 仅靠 trending 页, 某时段可能不足 5 条视觉相关仓库(当日榜以 agent/LLM 类为主)。
 *   补充数据源: GitHub **公开 search API**(无需 token, 普通 UA 直访 200):
 *     GET https://api.github.com/search/repositories?q=<topic>&sort=stars&order=desc
 *   用 5 个 CV 限定查询(近 30 天有代码活动 pushed:>窗口, 每查询取 star 前 20):
 *     topic:computer-vision / topic:object-detection / topic:segmentation /
 *     topic:face-recognition / "machine vision"
 *   返回 JSON 含 full_name / html_url / description / language / stargazers_count /
 *   pushed_at(精确 UTC 时间戳)——即「开源 CV 项目最近动态」, 与 trending 互为补充。
 *
 * 抓取分支: B. 静态 HTML + 公开 JSON API 直读 →
 *   fetch 拿 HTML/JSON, 正则解析, 运行期不需要浏览器。
 *   1) 串行抓取 3 个 trending 页(daily/weekly/monthly, 正常 UA), 正则解析每篇
 *      article.Box-row: 仓库路径/描述/语言/总 stars/周期 stars;
 *   2) 串行 5 个 search API 查询(间隔 1.1s, 防限流), 每查询 per_page=20;
 *   3) 合并去重(按 html_url): 同一仓库若 API 池里有(带精确 pushed_at), 优先 API 版;
 *      否则保留 trending 版(周期越近越优先 daily>weekly>monthly);
 *   4) 相关性过滤(宁缺毋滥, 命中任一即保留): CV 强关键词
 *      (computer/machine vision、opencv、yolo、object detection、segmentation、
 *      face/facial、ocr、camera、lidar、stereo、slam、depth、pose、keypoint、
 *      tracking、anomaly detection、industrial vision、image processing/classification/
 *      segmentation、medical imaging、satellite/remote sensing、nerf/gaussian splatting
 *      等); 排除词(jobs/hiring/advert/promo/store/shop/sale/coupon/hack/cheat/game mod 等
 *      → 广告软文、商城、招聘、灌水、非视觉热点)命中任一即丢弃;
 *   5) 按 pubDate 倒序, 输出前 30 条 JSON 数组到 stdout。
 *
 * 产出: ≤30 条机器视觉/CV 算法/视觉检测相关开源项目动态。
 *   条目 = 仓库(ful_name 作 title, html_url 绝对地址), summary 含描述+语言+stars+
 *   trending 标记; pubDate 形如 "YYYY/M/D H:mm:ss"(API 条目 = pushed_at 换算 +08 墙钟;
 *   纯 trending 条目 = 周期起始日 08:00 +08 的近似值); source = "GitHub Trending"/
 *   "GitHub"。
 * 请求预算: 3 个 trending 页 + 5 个 search API = 8 个请求, 串行, 正常 UA, 无并发。
 **/

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const API = 'https://api.github.com'
const TRENDING = [
  { url: 'https://github.com/trending?since=daily', period: 'daily', phrase: /(\d[\d,]*)\s+stars today/ },
  { url: 'https://github.com/trending?since=weekly', period: 'weekly', phrase: /(\d[\d,]*)\s+stars this week/ },
  { url: 'https://github.com/trending?since=monthly', period: 'monthly', phrase: /(\d[\d,]*)\s+stars this month/ },
] as const
// 近 30 天内有代码活动的 CV 相关查询, 各取 star 数前 20
const QUERIES = [
  'topic:computer-vision',
  'topic:object-detection',
  'topic:segmentation',
  'topic:face-recognition',
  '"machine vision"',
]
const PER_PAGE = 20
const MAX_KEEP = 30
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

type Entry = {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
}
type Cand = Entry & { ts: number; exact: boolean }

// ---------- 日期换算 ----------
// gen-rss.mjs 的 toRfc822 把输入按 UTC 解释后标注 +0800, 所以这里输出 +08 墙钟
function toWallStr(ms: number): string {
  const d = new Date(ms + 8 * 3600_000)
  return `${d.getUTCFullYear()}/${d.getUTCMonth() + 1}/${d.getUTCDate()} ${d.getUTCHours()}:${String(
    d.getUTCMinutes(),
  ).padStart(2, '0')}:${String(d.getUTCSeconds()).padStart(2, '0')}`
}

// ---------- 抓取 ----------
async function fetchText(url: string, accept?: string): Promise<string> {
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), 45_000)
  try {
    const res = await fetch(url, {
      headers: {
        'user-agent': UA,
        accept: accept ?? 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
        'accept-language': 'en-US,en;q=0.9,zh-CN;q=0.8',
        ...(accept ? {} : { referer: 'https://github.com/' }),
      },
      redirect: 'follow',
      signal: ctrl.signal,
    })
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`)
    return await res.text()
  } finally {
    clearTimeout(t)
  }
}

// ---------- 解析 trending HTML ----------
function parseTrending(html: string, period: string, phrase: RegExp): Cand[] {
  const out: Cand[] = []
  const ts = periodTs(period, Date.now()) // 近似 pubDate: 周期起点(+08 的 08:00 墙钟)
  for (const m of html.matchAll(/<article class="Box-row">[\s\S]*?<\/article>/g)) {
    const a = m[0]
    const link = a.match(/<h2[^>]*>[\s\S]*?href="\/([^"\/]+\/[^"\/]+?)"/)
    if (!link) continue
    const full = link[1]
    const descM = a.match(/<p class="col-9[^"]*">([\s\S]*?)<\/p>/)
    const langM = a.match(/itemprop="programmingLanguage">([^<]+)</)
    const starsM = a.match(/href="\/[^"]*\/stargazers[\s\S]*?<\/svg>\s*([\d,]+)</)
    const periodM = a.match(phrase)
    const desc = descM ? descM[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim() : ''
    const parts = [desc || '(无描述)']
    if (langM) parts.push(langM[1].trim())
    if (starsM) parts.push(`★ ${starsM[1].replace(/,/g, '')}`)
    if (periodM) parts.push(`trending ${period}, +${periodM[1].replace(/,/g, '')} stars ${period === 'daily' ? 'today' : `this ${period === 'weekly' ? 'week' : 'month'}`}`)
    out.push({
      title: full,
      url: `https://github.com/${full}`,
      pubDate: toWallStr(ts),
      summary: parts.join(' | '),
      source: 'GitHub Trending',
      ts,
      exact: false,
    })
  }
  return out
}
function periodTs(period: string, approxTs: number): number {
  // 近似为周期起始点(对齐 +08 的 08:00, 即 UTC 00:00)
  const dayMs = 86_400_000
  const base = period === 'daily' ? approxTs : period === 'weekly' ? approxTs - 7 * dayMs : approxTs - 30 * dayMs
  return new Date(Math.floor(base / dayMs) * dayMs).getTime()
}

// ---------- 相关性过滤(宁缺毋滥) ----------
// search API 候选: 查询本身已用 CV topic 限定(computer-vision / object-detection /
// segmentation / face-recognition / "machine vision"), 视为相关, 仅做排除词检查;
// trending 候选: 无 topic 限定, 必须命中下列 CV 强关键词之一。
const CORE = [
  'computer vision', 'machine vision', 'visual inspection', 'visual detection', 'visual tracking',
  'visual ai', 'visual perception', 'scene understanding', 'visual', 'vision', 'opencv', 'yolo',
  'object detection', 'target detection', 'target tracking', 'object counting',
  'instance segmentation', 'image segmentation', 'semantic segmentation', 'segmentation', 'segment',
  'face recognition', 'face detection', 'facial recognition', 'facial', 'face',
  'ocr', 'optical character', 'optical', 'camera', 'cameras', 'lidar', 'point cloud', 'stereo',
  'slam', 'photogrammetry', 'volumetric', 'depth estimation', 'depth', 'pose estimation', 'human pose',
  'pose', 'keypoint', 'skeleton', 'gesture', 'gaze', 'object tracking', 'multi-object',
  'anomaly detection', 'industrial vision', 'defect detection', 'quality inspection',
  'image processing', 'image classification', 'image recognition', 'image generation', 'text-to-image',
  'image captioning', 'super resolution', 'super-resolution', 'video understanding', 'video analysis',
  'video generation', 'video processing', 'video detection', 'aerial imagery', 'remote sensing',
  'satellite', 'hyperspectral', 'multispectral', 'thermal imaging', 'infrared', 'medical imaging',
  'medical image', 'endoscop', 'microscop', 'ultrasound', 'x-ray', 'xray', 'pathology', 'histopath',
  'mri', 'ct scan', '3d reconstruction', '3d vision', '3d object', 'gaussian splatting',
  'neural radiance', 'radiance field', 'nerf', 'text detection', 're-identification', 'license plate',
]
const CORE_RE = new RegExp(`\\b(?:${CORE.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`, 'i')
const EXCLUDE_RE =
  /\b(jobs?|hiring|recruiting|careers?|advert(?:is(?:ing|ement)?)|prom(?:o|otion)s?|shop(?:ping)?|e-?commerce|sale|coupon|discount|vpn|hack(?:er|ing)?|crack(?:ed)?|cheat(?:s|ing)?|minecraft|roblox|game mod|clickstream|crm|market(?:ing|place))\b|招聘|广告|商城/i
/** trending 条目须命中 CORE; api 条目仅排除检查 */
function keepCore(t: string): boolean {
  return !!CORE_RE.test(t) && !EXCLUDE_RE.test(t)
}
function keepApi(t: string): boolean {
  return !EXCLUDE_RE.test(t)
}

// ---------- 主流程 ----------
async function main() {
  const cands = new Map<string, Cand>() // url -> 最佳候选
  const put = (c: Cand) => {
    const cur = cands.get(c.url)
    if (!cur) return cands.set(c.url, c)
    // 有精确时间的优先; 同源下周期更近的优先(trending)
    if ((c.exact && !cur.exact) || (cur.exact === c.exact && c.ts >= cur.ts)) cands.set(c.url, c)
  }

  // 1) trending 页 (daily → weekly → monthly, 串行)
  let trendCount = 0
  for (const t of TRENDING) {
    try {
      const html = await fetchText(t.url)
      const found = parseTrending(html, t.period, t.phrase)
      for (const c of found) {
        // trending 无 topic 限定: 标题+描述须命中 CV 强关键词且无排除词
        const ok = keepCore(c.summary)
        if (ok) put(c)
      }
      trendCount += found.length
      console.error(`[github] trending ${t.period}: ${found.length} 条解析`)
    } catch (e) {
      console.error(`[github] trending ${t.period} 抓取失败: ${(e as Error).message}`)
    }
    await sleep(1100)
  }

  // 2) search API (5 查询, 串行, 403 限流退避重试)
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10)
  let apiCount = 0
  for (const q of QUERIES) {
    try {
      const url = `${API}/search/repositories?q=${encodeURIComponent(`${q} pushed:>${since}`)}&sort=stars&order=desc&per_page=${PER_PAGE}`
      // search API 未认证限流约 10 次/分钟; 403/429 时读 Retry-After 退避, 最多重试 3 次
      let res = ''
      let status = 0
      let ok = false
      for (let attempt = 1; attempt <= 4 && !ok; attempt++) {
        let retryAfter: string | null = null
        try {
          const ctrl = new AbortController()
          const t2 = setTimeout(() => ctrl.abort(), 45_000)
          const r = await fetch(url, {
            headers: { 'user-agent': UA, accept: 'application/vnd.github+json,application/json' },
            redirect: 'follow',
            signal: ctrl.signal,
          })
          clearTimeout(t2)
          status = r.status
          retryAfter = r.headers.get('retry-after')
          res = await r.text()
          if (r.ok) ok = true
          else console.error(`[github] api "${q}" HTTP ${status}${retryAfter ? ` Retry-After=${retryAfter}s` : ''}`)
        } catch (e) {
          if (attempt < 4) console.error(`[github] api "${q}" 请求异常: ${(e as Error).message}`)
          else throw e
        }
        if (!ok && attempt < 4) await sleep(Math.min(((retryAfter && +retryAfter > 0 ? +retryAfter : attempt * 15)) * 1000, 120_000))
      }
      if (!ok) throw new Error(`HTTP ${status} after retries`)
      const data = JSON.parse(res) as { items?: Array<Record<string, any>> }
      const items = Array.isArray(data.items) ? data.items : []
      for (const r of items) {
        const full = r.full_name as string
        const htmlUrl = (r.html_url as string || `https://github.com/${full}`).replace(/\/+$/, '')
        const desc = typeof r.description === 'string' ? r.description : ''
        const text = `${full} ${desc}`
        // 无描述的仓库(如 MIC-DKFZ/nnUNet)靠 topic 查询背书, 保留; 有描述的须命中 CV 强关键词
        if (desc && !keepCore(text)) continue
        if (!keepApi(text)) continue
        const stars = r.stargazers_count ?? 0
        const lang = r.language ? String(r.language) : 'N/A'
        let ts = Date.now()
        if (typeof r.pushed_at === 'string' && !Number.isNaN(Date.parse(r.pushed_at))) ts = Date.parse(r.pushed_at)
        put({
          title: full,
          url: htmlUrl,
          pubDate: toWallStr(ts),
          summary: `${desc || '(无描述)'} | 语言: ${lang} | ★ ${Number(stars).toLocaleString('en-US')}`,
          source: 'GitHub',
          ts,
          exact: true,
        })
      }
      apiCount += items.length
      console.error(`[github] api "${q}": ${items.length} 条候选`)
    } catch (e) {
      console.error(`[github] api "${q}" 查询失败: ${(e as Error).message}`)
    }
    await sleep(1100)
  }

  if (trendCount === 0 && apiCount === 0) {
    console.error('[github] trending 与 search API 全部失败, 无法产出条目')
    process.exit(1)
  }

  const list = [...cands.values()]
    .sort((a, b) => b.ts - a.ts)
    .slice(0, MAX_KEEP)
    .map(({ ts, exact, ...e }) => e)

  if (list.length < 5) {
    console.error(`[github] 过滤后仅 ${list.length} 条(<5), 判定不合格`)
    process.exit(1)
  }
  console.log(JSON.stringify(list, null, 2))
  console.error(`[github] 输出 ${list.length} 条 (trending 解析 ${trendCount}, api 候选 ${apiCount}, 去重后 ${cands.size})`)
}

main().catch((e) => {
  console.error(`[github] 致命错误: ${e?.stack ?? e}`)
  process.exit(1)
})
