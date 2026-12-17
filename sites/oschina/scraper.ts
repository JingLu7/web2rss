#!/usr/bin/env tsx
/**
 * web2rss scraper: oschina (https://www.oschina.net/)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - 首页与「资讯」列表页(https://www.oschina.net/news)均为服务端渲染,静态 HTML
 *   直接含最新 ~20 条(data-url + 标题 + 摘要 + 相对时间 "前天 19:38"),无 JSON API。
 *   但该列表是**全站综合科技流水**(KubeCon/Rust/数据库/大模型 API 杂烩),
 *   与用户关注的「机器视觉开源项目、视觉大模型、部署与工程」并不对口,且相对时间
 *   只能粗估 —— 不作为主数据源。
 * - 站内的搜索走 JSON API(在 bsk network 面板 + 页面 JS bundle 中确认):
 *     GET https://apiv1.oschina.net/MjAyMi8xLzE2/gtags/v1/action/search
 *         ?q=<关键词>&from=<偏移>&size=<条数>&query=<数字token>&scope=article
 *   - `query` 参数是必带的数字 token(站内固定用 1107;实测任意正整数均可,缺省则 0 命中);
 *     `scope=article` 返回博客/文章(含 my.oschina.net 博文),scope=project 等内容
 *     实测均返回同一批文章结果(scope 不改变内容,可固定为 article);
 *   - 结果按**相关性**排序(非时间),无可用排序参数;`from` 支持偏移翻页;
 *   - 每条 `_source` 含: title / url(绝对地址 my.oschina.net/.../blog/ID) /
 *     create_time("YYYY-MM-DD HH:MM:SS",可精确转 pubDate)/ abstracts(摘要)/
 *     tags / user_name(作者)/ obj_type / view_count 等。
 * - 与关注点最匹配的入口 = 以视觉关键词检索该搜索 API(覆盖:机器视觉/计算机视觉
 *   开源文章与项目实践、视觉大模型(VLM/多模态)、视觉模型部署与工程教程)。
 *   明确不用:动弹(灌水/广告刷屏为主、且为登录态 XHR)、商城/软件商店、招聘、
 *   资讯综合流水里与视觉无关的热点(大模型 API 比价/排行榜等) —— 全部不进数据源。
 *
 * 抓取分支: A. 列表/分页有 JSON API → 直接 fetch 该 API(运行期不需要浏览器)。
 *   1) 用 10 个视觉关键词各取 1 页(size=50),串行抓取、正常 UA、间隔 400ms;
 *   2) 按 url 合并去重;
 *   3) 相关性过滤(宁缺毋滥):
 *        - 保留: 标题或标签命中的强视觉词 ≥1(机器视觉/计算机视觉/目标检测/
 *          图像分割/YOLO/OpenCV/RKNN/视觉大模型 等);或标题出现弱词(多模态/
 *          VLM)且标题+标签含视觉载体词(视觉/图像/相机/截图/OCR/开源…);
 *        - 丢弃: 命中广告软文/招聘/商城特征(订购/电话/微信/报价/代理/促销等)、
 *          "选型+价格"厂商采购软文、蹭 YOLO 名的数据 BI Agent、纯 LLM 热点
 *          (弱词仅出现在标签的条目被弱词规则滤掉);
 *      另设降级档:若严格档不足 5 条,放宽为"摘要中命中强视觉词+视觉载体词"再补;
 *      同标题(去空白)只保留最新一条,防"拍照即笔记"类多账号重复投递。
 *   4) 按 create_time 倒序,取前 30 条输出 JSON 数组到 stdout。
 *
 * 产出: 15~30 条机器视觉/视觉大模型/部署工程相关博文(pubDate 形如
 *   "YYYY/M/D H:mm:ss",url 均为 https 绝对地址,source=作者名)。
 * 请求预算: 10(关键词搜索,各 1 页) + 失败重试最多 2 次 ≈ ≤12 个请求,串行。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const API = 'https://apiv1.oschina.net/MjAyMi8xLzE2/gtags/v1/action/search'
const QUERY_TOKEN = '1107' // 站内搜索固定携带的数字 token(缺省则 0 命中)
const PER_PAGE = 50
const TIMEOUT_MS = 20_000
const SLEEP_MS = 400
const MAX_ITEMS = 30
const MIN_ITEMS = 5

// 视觉关键词 → 搜索召回(覆盖:机器视觉开源项目、视觉大模型、部署与工程教程)
const KEYWORDS = [
  '机器视觉',
  '计算机视觉',
  '视觉大模型',
  '目标检测',
  '图像分割',
  '图像识别',
  'OpenCV',
  'YOLO',
  '视觉部署',
  '工业相机',
]

// 相关性判定 —— 分两档:
// 强视觉词:机器视觉/CV 任务与工具本身,命中 title 或 tags 即保留;
const VISION_STRONG = [
  '机器视觉', '计算机视觉', '视觉大模型', '视觉语言模型', '视觉模型', '视觉算法',
  '视觉检测', '视觉识别', '视觉任务', '视觉感知', '视觉定位', '视觉测量',
  '视觉系统', '视觉应用', '视觉平台', '视觉智能', '智能视觉', '视觉相机',
  '视觉光源', '视觉token',
  '目标检测', '目标识别', '目标跟踪', '目标分割',
  '图像分割', '图像识别', '图像分类', '图像检测', '图像配准', '图像复原',
  '图像增强', '图像采集', '图像理解', '缺陷检测', '表面检测',
  '三维视觉', '深度估计', '点云', '立体视觉',
  'yolo', 'opencv', 'rknn', 'tensorrt', 'industrial camera',
  '工业相机', '机器视觉相机', 'cvlite', 'halcon',
  'ocr', '人脸识别',
]
// 弱视觉词:多模态/VLM 泛称 —— 只能作"辅助证据":除弱词外,标题或标签还得出现
//   视觉载体词(视觉/图像/相机/截图/OCR/开源…)才保留(例:"原生多模态大模型的
//   开源里程碑"、"多模态与视觉大模型开发实战"),以滤掉纯 LLM 热点
//   (如 "Gemini 3 vs ChatGPT 对比" 仅标签带"多模态融合")。
const VISION_WEAK = ['多模态', 'vlm', '视觉大模型']
const VISION_CARRIER_RE = /(视觉|图像|相机|摄像头|截图|拍照|图纸|ocr|人脸|点云|开源)/i

// 广告软文/招聘/商城特征(命中 title+tags+abstracts 即丢弃)
const SPAM_RE =
  /(订购|电话[::]?\s*\d|微信[::]?\s*[\w-]+|报价|代理|经销|批发|促销|特价|优惠[会券]|下单|购买.{0,4}(联系|电话)|联系我们|商务合作|招聘|诚聘|急招|兼职|实习|薪资|月薪|高薪|岗位|简历|商城|选购|现货|出厂价|代理价|商品|电商|店铺|开店|热线[::]?\s*\d|1[3-9]\d{9})/
// 厂商"选型/采购"软文信号:选型/凭啥 类标题 + 价格话术;
// 或标题为"选型 + 一体机/工控机"的硬件厂商推销(教程不会这么起标题)
const SELL_RE = /(选型|凭啥)/
const PRICE_RE = /(几千|几万|十几万|性价比|价格|成本|预算)/
const HW_VEND_RE = /(一体机|工控机|工控电脑|工控一体机|工业电脑)/
// 蹭 YOLO 名的数据/BI 类 Agent(与机器视觉无关)
const DATA_AGENT_RE = /(问数|数据(分析|中台|管道)|sql|\bbi\b)/i

interface Src {
  title?: string
  url?: string
  create_time?: string
  update_time?: string
  abstracts?: string
  tags?: string
  user_name?: string
}

function normUrl(u: string) {
  let r = String(u || '').trim()
  if (!r) return ''
  if (r.startsWith('//')) r = 'https:' + r
  if (r.startsWith('http://')) r = 'https://' + r.slice(7)
  if (!/^https:\/\//.test(r)) return '' // 必须绝对 https 地址
  return r
}

/** "2026-03-30 15:40:21" → "2026/3/30 15:40:21";解析失败返回空串 */
function toPubDate(s?: string) {
  const m = String(s || '').trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?/)
  if (!m) return ''
  const [, y, mo, d, h, mi, se = '0'] = m
  if (+mo < 1 || +mo > 12 || +d < 1 || +d > 31) return ''
  return `${+y}/${+mo}/${+d} ${+h}:${mi.padStart(2, '0')}:${se.padStart(2, '0')}`
}

function cleanText(s: unknown) {
  return String(s ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

async function fetchHits(keyword: string): Promise<Src[]> {
  const url = `${API}?q=${encodeURIComponent(keyword)}&from=0&size=${PER_PAGE}&query=${QUERY_TOKEN}&scope=article`
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          'Accept': 'application/json, text/plain, */*',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'Referer': 'https://www.oschina.net/',
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      if (!res.ok) return []
      const body = (await res.json()) as { hits?: { hits?: { _source?: Src }[] } }
      const list = body?.hits?.hits ?? []
      return list.map((h) => h._source ?? {})
    } catch {
      if (attempt === 0) await sleep(1500)
    }
  }
  return []
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms))
}

function hitsAny(text: string, terms: string[]): number {
  const t = text.toLowerCase()
  let n = 0
  for (const term of terms) {
    if (t.includes(term.toLowerCase())) n++
  }
  return n
}

/**
 * 视觉相关性判定:
 *  - 标题/标签命中强视觉词 ≥1 → 相关;
 *  - 否则 标题命中弱词(多模态/VLM) 且 标题+标签含视觉载体词 → 相关;
 *  - 弱词仅在标签出现 → 不相关(纯 LLM 热点常见这种)。
 */
function isVision(title: string, tags: string): boolean {
  if (hitsAny(title, VISION_STRONG) >= 1) return true
  if (hitsAny(tags, VISION_STRONG) >= 1) return true
  if (hitsAny(title, VISION_WEAK) >= 1 && VISION_CARRIER_RE.test(`${title} ${tags}`)) return true
  return false
}

function isSpam(text: string): boolean {
  return SPAM_RE.test(text)
}

/** 相关性综合门槛(含软文/蹭名过滤) */
function keep(it: { title: string; tags: string; abstracts: string }): boolean {
  if (isSpam(`${it.title} ${it.tags} ${it.abstracts}`)) return false
  if (!isVision(it.title, it.tags)) return false
  // "选型/凭啥" 标题 + 价格话术 = 厂商采购软文
  if (SELL_RE.test(it.title) && PRICE_RE.test(`${it.title} ${it.abstracts}`)) return false
  // "选型 + 一体机/工控机" 硬件厂商推销
  if (SELL_RE.test(it.title) && HW_VEND_RE.test(it.title)) return false
  // 蹭 YOLO/视觉名的数据 BI Agent
  if (DATA_AGENT_RE.test(`${it.title} ${it.abstracts}`) && hitsAny(`${it.title} ${it.tags}`, VISION_STRONG) <= 1) return false
  return true
}

function main(): void {
  void (async () => {
    // 1) 关键词串行搜索合并(按 url 去重)
    const byUrl = new Map<string, Src & { title: string; tags: string }>()
    for (const kw of KEYWORDS) {
      const srcs = await fetchHits(kw)
      for (const s of srcs) {
        const url = normUrl(s.url)
        if (!url || !s.title) continue
        const title = cleanText(s.title)
        const tags = cleanText(s.tags)
        byUrl.set(url, { ...s, title, tags })
      }
      await sleep(SLEEP_MS)
    }

    if (byUrl.size === 0) {
      console.error('oschina scraper: 搜索 API 全部失败或无结果')
      process.exit(1)
    }

    // 2) 严格档:视觉相关性 + 非软文
    const items = [...byUrl.values()].map((it) => ({
      ...it,
      abstracts: cleanText(it.abstracts),
    }))
    let good = items.filter((it) => keep({ title: it.title, tags: it.tags, abstracts: it.abstracts }))

    // 3) 降级档(宁缺毋滥的兜底):严格档不足时,放宽为"摘要命中强视觉词"
    if (good.length < MIN_ITEMS) {
      const inGood = new Set(good.map((it) => it.url))
      const loose = items.filter((it) => {
        if (inGood.has(it.url)) return false
        if (isSpam(`${it.title} ${it.tags} ${it.abstracts}`)) return false
        return hitsAny(it.abstracts, VISION_STRONG) >= 1 && VISION_CARRIER_RE.test(it.abstracts)
      })
      good = good.concat(loose)
    }

    // 4) 同一标题(去空白比较)只保留发布时间最新的一条
    {
      const byTitle = new Map<string, (typeof good)[number]>()
      for (const it of good) {
        const k = it.title.replace(/\s+/g, '')
        const prev = byTitle.get(k)
        if (!prev || String(it.create_time || '') >= String(prev.create_time || '')) byTitle.set(k, it)
      }
      good = [...byTitle.values()]
    }

    // 5) 按发布时间倒序,取前 MAX_ITEMS
    good.sort((a, b) => String(b.create_time || '').localeCompare(String(a.create_time || '')))
    const out = good.slice(0, MAX_ITEMS).map((it) => ({
      title: it.title!,
      url: normUrl(it.url!),
      pubDate: toPubDate(it.create_time) || toPubDate(it.update_time) || undefined,
      summary: cleanText(it.abstracts) || undefined,
      source: cleanText(it.user_name) || 'OSCHINA',
    }))

    if (out.length < MIN_ITEMS) {
      console.error(`oschina scraper: 过滤后仅 ${out.length} 条,不足 ${MIN_ITEMS} 条(候选 ${byUrl.size})`)
      process.exit(1)
    }
    process.stdout.write(JSON.stringify(out, null, 2) + '\n')
  })()
}

main()
