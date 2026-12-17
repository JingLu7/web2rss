#!/usr/bin/env tsx
/**
 * web2rss scraper: hikrobotics (海康机器人, https://www.hikrobotics.com/cn/)
 *
 * 站点观察结论(2026-12-05, browser-skill / bsk CLI 真实浏览器观察):
 * - 前端是 Vue SPA,但「新闻与活动」列表页 https://www.hikrobotics.com/cn/news/
 *   的数据由一个无鉴权、无 WAF 的公开 JSON API 供给(浏览器网络面板确认):
 *       GET https://www.hikrobotics.com/cn/Api/Foreground/System/News?page=<p>&size=<n>
 *     返回 {status:"success", data:{records:[{id,title,time,brief,content,isSuggest,status}],
 *            total, size, current, pages}};time 形如 "YYYY.M.D"(如 "2026.11.04")。
 *   直接 curl + 常规 UA 即可 200 拿到完整 JSON(无瑞数/headless 验证问题)。
 *   → 分支 A(直读 JSON API,运行期完全不需要浏览器/Nuxt 渲染)。
 * - 详情页 URL 模式(浏览器内点列表卡片实测确认):
 *       https://www.hikrobotics.com/cn/news/newsdetail/?id=<id>
 *   详情页是 JS 渲染(<title>固定为「新闻与活动详情页」,正文无 SSR),且 brief/content
 *   已由 API 直接给出 → 不必再请求详情页(节省请求,避免解析空壳页)。
 * - 栏目筛选:「新闻与活动」频道是机器视觉 + 移动机器人混排。用户关注工业视觉
 *   (机器人视觉引导 / 3D视觉 / 缺陷检测 / 读码OCR / 行业动态 / 落地案例 / 产品发布),
 *   不关注企业招聘、广告软文、产品商城、论坛灌水、视频花絮。本频道没有商城/论坛/视频
 *   入口,也没有独立招聘页(招聘内容以「招贤纳士」新闻形式偶现)。因此策略:
 *     1) 按强相关关键词(机器视觉/视觉/读码/3D/2.5D/2D/工业相机/智能相机/光源/镜头/
 *        VISION/VisionChina/VM算法/VSDC/视界/首台(套)视觉检测/设计智造·工业相机/...)
 *        对「标题+摘要」打分,命中 ≥1 视为保留;
 *     2) 命中企业招聘关键词(招聘/招贤纳士/诚聘英才/招募…岗位)的一律剔除;
 *     3) 纯移动机器人 / 仓配物流 / 纯商务签约(标题+摘要不含任何视觉关键词)的条目丢弃,
 *        做到「宁缺毋滥」。
 * - 分页:total=89、size 最大实测 100 即可一页取全部(首页也取,稳妥取前 2 页并去重,
 *   请求数远小于 15)。按日期倒序输出。
 *
 * 抓取分支: A. 列表/分页走公开 JSON API → 直接 fetch 该 API(运行期不需要浏览器)。
 *   只用 Node 内置模块:globalThis.fetch。总请求 ≤ 2 个。
 *
 * 全文(content 字段, gen-rss.mjs 写入 <content:encoded>):
 *   API 的 records 直接带 `content`(富文本 HTML 全文,实测全部视觉相关条目都有,
 *   纯文本长度多在 500~2600 字符)→ 属「JSON API 分支直接取 full text」情形:
 *   无需再逐条请求详情页(零额外请求,总请求数不变,远低于 ≤12 请求预算,
 *   不触发 WAF/渲染),因此全部条目都尽力补齐正文。
 *   提取:htmlToText() 去 script/style/nav/img 等,块级换行,实体解码,空白合并,
 *   截断 6000 字符;纯文本 <200 字符视为提取失败,该条留空 content 不报错;
 *   单条异常被捕获跳过,绝不让整站失败。
 *
 * 运行方式: npx tsx sites/hikrobotics/scraper.ts  (stdout = JSON 数组)
 *
 * 输出坑(2026-12-08 修复,这是本脚本此前「不可用」的真因):
 *   stdout 载荷约 160KB(36 条含 content 全文)。当 stdout 是**管道**时,
 *   process.stdout.write() 会把数据切片异步排空(管道缓冲 65536 字节);
 *   若写完立刻 process.exit(0),剩余分片被丢弃 → 下游只收到前 64KB,
 *   JSON 截断为 "Unterminated string in JSON at ..."。重定向到文件是同步写
 *   故不受影响 —— 典型症状:本地 `> file` 一切正常,而
 *   `scraper.ts | gen-rss.mjs` 与线上 healthcheck 全部失败。
 *   修复:成功/失败路径都改用 process.exitCode,并对 payload 等待 write 回调排空。
 */

const API_BASE = 'https://www.hikrobotics.com/cn/Api/Foreground/System/News'
const DETAIL_BASE = 'https://www.hikrobotics.com/cn/news/newsdetail/'
const SOURCE = '海康机器人·新闻与活动(机器视觉)'
const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const PAGES = 2 // 取前 1–2 页(size=100 时一页即全量,取 2 页保险)
const PAGE_SIZE = 100
const MIN_ENTRY = 5

type Entry = { title: string; url: string; pubDate?: string; summary?: string; source?: string; content?: string }
type RawRecord = {
  id: number | string
  title?: string
  time?: string
  brief?: string
  content?: string
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** 视觉强相关关键词:命中任意一个(title+brief)即保留 */
const KEEP_KW: string[] = [
  '机器视觉', '视觉', '读码', '缺陷',
  '3D', '2.5D', '2D', '视觉检测', '视觉引导', '视觉系统', '视觉创新',
  '工业相机', '智能相机', '线阵相机', '结构光', '激光轮廓', '相机',
  '光源', '镜头', '视觉方案', '视觉感知', '视觉感知能力',
  'VISION', 'Vision', 'VisionChina', 'VSDC', 'VM算法', 'VM 算法',
  '视界', '首台（套）', '首台(套)',
]
/** 企业招聘信号:命中任一即剔除 */
const DUMP_KW: string[] = [
  '招聘', '招贤纳士', '诚聘英才', '诚招', '招聘启事', '社招', '校招', '实习生招聘',
  '岗位', '简历', '加入我们', '等你来加入', '招募工程师',
]

/** "2026.11.04" / "2026/11/4" / "2026-11-4" → "2026/11/4";解析不出返回 undefined */
function parseDate(raw: string): string | undefined {
  const m = String(raw ?? '').match(/(\d{4})[.\-/](\d{1,2})[.\-/](\d{1,2})/)
  if (!m) return undefined
  const y = +m[1]
  if (!Number.isFinite(y) || y < 2000 || y > 2100) return undefined
  return `${y}/${+m[2]}/${+m[3]}`
}

function stripHtml(html: string): string {
  return String(html ?? '')
    .replace(/<\s*br\s*\/?>/gi, ' ')
    .replace(/<\/p>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim()
}

const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: ' ', apos: "'" }
const BLOCK_END_RE =
  /<\s*\/\s*(p|div|h[1-6]|li|tr|td|th|pre|blockquote|figcaption|section|article|ul|ol|table|dl|dt|dd|figure|video|iframe)(?:\s[^>]*)?\/?>|<\s*br\s*\/?>/gi

/** 富文本 HTML → 纯文本:块级标签换行、行内拼接、实体解码、连续空白合并、保留段落结构 */
function htmlToText(html: string): string {
  let s = String(html ?? '')
  s = s
    .replace(/<\s*(script|style|nav|header|footer|aside|noscript|template|form|button|select|option)\b[\s\S]*?<\s*\/\s*\1\s*>/gi, ' ')
    .replace(/<\s*img[\s\S]*?>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
  s = s.replace(BLOCK_END_RE, '\n') // 全局一次即可把块级收尾换成换行
  s = s
    .replace(/<[^>]+>/g, '')
    .replace(/&#(\d+);/g, (_, d) => {
      const n = Number(d)
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ' '
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      const n = Number.parseInt(h, 16)
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ' '
    })
    .replace(/&([a-z]+);/gi, (_, n: string) => NAMED_ENTITIES[n] ?? ' ')
  return s
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

const CONTENT_MAX = 6000 // 超长截断
const CONTENT_MIN = 200 // 过短视为提取失败 → content 留空

/**
 * 为条目补正文(content:encoded 纯文本)。
 * 本分支的 full text 直接来自列表 API 的 records[].content(JSON API 分支,
 * 无逐条详情页请求,总请求数不变且远小于 ≤12 的预算)→ 全部条目尽力补齐;
 * 逐条 try/catch:任何异常/空文本/过短(<200)都只跳过该条 content,不影响整站。
 */
function attachContent(items: Entry[], byId: Map<string, string | undefined>): void {
  for (const item of items) {
    try {
      const idMatch = item.url.match(/[?&]id=([^&#]+)/)
      const raw = idMatch ? (byId.get(idMatch[1]) ?? undefined) : undefined
      const text = htmlToText(raw ?? '')
      if (text.length >= CONTENT_MIN) item.content = text.slice(0, CONTENT_MAX)
      // < CONTENT_MIN:提取失败,留空 content,不报错
    } catch {
      /* 单条失败跳过,绝不让整站失败 */
    }
  }
}

function clean(s: string): string {
  return String(s ?? '').replace(/\s+/g, ' ').trim()
}

async function fetchJson(url: string): Promise<any> {
  const resp = await fetch(url, {
    signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
    headers: { 'User-Agent': UA, Accept: 'application/json,text/plain,*/*' },
  })
  if (!resp.ok) throw new Error(`fetch 失败 ${resp.status} ${url}`)
  return (await resp.json()) as any
}

async function main(): Promise<void> {
  const seen = new Set<string>()
  let records: RawRecord[] = []
  let total = 0

  for (let page = 1; page <= PAGES; page++) {
    const url = `${API_BASE}?page=${page}&size=${PAGE_SIZE}`
    const data = await fetchJson(url)
    if (data?.status !== 'success') {
      throw new Error(`API 返回非 success: page=${page} status=${data?.status}`)
    }
    const recs: RawRecord[] = data?.data?.records ?? []
    total = Number(data?.data?.total ?? 0) || total
    for (const r of recs) {
      if (records.find((x) => String(x.id) === String(r.id))) continue
      records.push(r)
    }
    if (recs.length < PAGE_SIZE) break // 已到末页
    await sleep(400)
  }

  const parsed: Entry[] = []
  for (const r of records) {
    const id = r.id
    if (id === undefined || id === null) continue
    const title = clean(r.title ?? '')
    const dateRaw = clean(r.time ?? '')
    const brief = stripHtml(r.brief ?? '')
    const contentText = stripHtml(r.content ?? '')

    if (!title) continue
    const pubDate = parseDate(dateRaw)

    // 相关性:先剔除招聘,再要求命中视觉关键词
    const haystack = `${title} ${brief}`
    if (DUMP_KW.some((k) => haystack.includes(k))) continue
    if (!KEEP_KW.some((k) => haystack.includes(k))) continue

    const url = `${DETAIL_BASE}?id=${id}`
    if (seen.has(url)) continue
    seen.add(url)

    const summary = (brief || contentText).slice(0, 800)
    parsed.push({ title, url, pubDate, summary: summary || undefined, source: SOURCE })
  }

  // 按日期倒序(无日期者排最后)
  const ts = (e: Entry) => {
    const m = (e.pubDate ?? '').match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/)
    return m ? new Date(+m[1], +m[2] - 1, +m[3]).getTime() : 0
  }
  parsed.sort((a, b) => ts(b) - ts(a))

  // 补正文(full text 直接来自列表 API 的 records[].content,零额外请求,全量尽力补齐)
  const contentById = new Map<string, string | undefined>()
  for (const r of records) {
    const key = String(r.id)
    if (!contentById.has(key)) contentById.set(key, r.content)
  }
  attachContent(parsed, contentById)

  if (parsed.length < MIN_ENTRY) {
    console.error(`fail: 有效(视觉相关)条目不足 ${MIN_ENTRY} 条(仅 ${parsed.length} 条,API total=${total})`)
    process.exitCode = 1
    return
  }

  // 关键:stdout 是 ~160KB 的大对象,当 stdout 是管道时 write 会分片异步排空。
  // 若紧接着 process.exit(),未写完的分片会被直接丢弃 → 下游(gen-rss / healthcheck)
  // 只收到前 65536 字节,JSON 被截断("Unterminated string")。重定向到文件是同步写,
  // 故只有管道场景暴露此 bug。这里改用 process.exitCode(不强制退出)+ 等待
  // write 回调真正排空,保证管道下游拿到完整数据。
  const payload = JSON.stringify(parsed, null, 2) + '\n'
  await new Promise<void>((resolve, reject) => {
    process.stdout.write(payload, (err?: Error | null) => (err ? reject(err) : resolve()))
  })
  console.error(`ok: ${parsed.length} entries (from ${records.length} raw, total=${total})`)
  process.exitCode = 0
}

main().catch((e: Error) => {
  console.error(`fatal: ${e.message}`)
  process.exitCode = 1 // 不用 process.exit():避免截断已排队的 stderr/stdout 分片
})
