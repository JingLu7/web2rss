/**
 * web2rss scraper: ijiwei (爱集微 - 专业 ICT 产业互联网平台)
 * 入口: https://www.ijiwei.com/ (资讯列表 /jwnews)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - 爱集微(ijiwei.com / laoyaoba.com)整体就是「半导体与ICT」行业媒体:
 *   导航为 推荐 / 最新 / 关注 / 直播 / 视听 / 会议 / 概念股 / 个股动态;
 *   栏目(经 /jwnews 左侧导航与 /map 站点地图确认):最新(全部)、IC、本土IC、
 *   科技、概念股、个股动态、公告、股价变动、问答、财报快解、资本动态、
 *   老杳吧(互动灌水)。无独立商城页;「集微职场」/workplace 为招聘,
 *   首页「广告」位为商业广告。
 * - 与用户关注「半导体与ICT:晶圆视觉检测、AOI、半导体制造行业的产品发布
 *   与行业动态」最匹配的是「最新」综合资讯流(IC/本土IC/科技/招中标/
 *   产业动态等栏目条目混排)。明确不用: 概念股/个股动态/公告/股价变动/
 *   财报快解(纯 A 股个股流水,非行业动态)、老杳吧(灌水互动)、集微职场
 *   (招聘)、首页广告位。
 * - 列表/分页: 首页初始 20 条静态 HTML 内含于 <ul class="list-body">
 *   (li.card data-id=... data-href="/n/<id>"),「加载更多」触发
 *   POST https://www.ijiwei.com/api/news/feedstream
 *   (form 表单: source=pc&is_vip=2&limit=20&category_show=1,
 *   翻页附加 after_id=<最后一条 news_id>)。返回 JSON 数组,字段丰富:
 *   news_id / news_title / intro / create_time "YYYYMMDDHHmmss"(精确到秒)
 *   / category_name / search_tags 等。浏览器 network 面板与 curl 对照一致,
 *   API 无需 Cookie/登录,静态 HTML 仅为首屏渲染。
 *
 * 抓取分支: A. 列表/分页有 JSON API → 直接 POST fetch 该 API(运行期不需要浏览器)。
 *   1) POST /api/news/feedstream(source=pc,is_vip=2,limit=20,category_show=1),
 *      after_id 游标翻页,最多 5 页(每页 20 条);
 *   2) 按标题关键词过滤(宁缺毋滥):仅保留标题命中「半导体/晶圆/芯片/
 *      存储/封装/光刻/刻蚀沉积量测类设备/先进制程/光模块/算力芯片/
 *      视觉检测/AOI」等半导体制造与 ICT 行业词的新闻;概念股个股流水、
 *      招聘、广告、灌水条目天然被丢弃;
 *   3) create_time(YYYYMMDDHHmmss)→ pubDate "YYYY/M/D H:mm:ss";
 *      url = https://www.ijiwei.com/n/<news_id>(绝对地址);
 *      summary = intro(列表简介),缺省用 subtitle;
 *   4) 按 url 去重、保持时间倒序,输出 JSON 数组到 stdout。
 *
 * 原文全文(content:encoded,2026-12-09 补充):
 *   - feedstream API 只有 intro(简介),无全文字段 → 走 HTML 分支:
 *     对**列表产出的前 8 条**逐条 fetch 详情页 /n/<id>(详情页静态直出,
 *     正文在 <div class="media-article-content">,见 content.mjs),
 *     提取纯文本写入条目 content 字段(截断 6000,<200 视为失败留空)。
 *   - 串行、请求间隔 ≥500ms、单条 15s 超时、原文请求共 8 个(≤10)。
 *     单条失败(超时/非 2xx/过短)跳过该条 content,绝不让整站失败。
 *
 * 产出: 过滤后 12~30 条(≥5 条有保证:连续 3 页约 60 条中通常 20+ 相关)。
 * 请求预算: 列表最多 5 个 POST + 原文最多 8 个 GET(均串行,普通 UA,无并发)。
 */

import { fetchArticleContent } from './content.mjs'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const API = 'https://www.ijiwei.com/api/news/feedstream'
const BASE = 'https://www.ijiwei.com'
const PAGES = 5 // 最多翻页数(1~5 页,每页 20 条)
const PAGE_LIMIT = 20
const MIN_ITEMS = 12 // 相关条目达到该数即停止翻页(≥5 的 2.4 倍安全余量)
const TIMEOUT_MS = 20_000
const CONTENT_LIMIT = 8 // 只为列表前 8 条抓原文全文(硬约束:绝不抓第 9 条及以后)
const CONTENT_DELAY_MS = 500 // 原文请求间隔(≥500ms)

/** 半导体与 ICT 行业(晶圆/芯片制造、设备、材料、算力、显示面板、视觉检测)标题关键词 */
const KW = [
  '半导体', '晶圆', '芯片', '集成电路', '微电子', '光电子', '光芯片',
  '存储', 'DRAM', 'NAND', 'HBM', '内存', '闪存',
  '光刻', '掩膜', '光刻胶', '刻蚀', '腐蚀', '沉积', '量测', '离子注入',
  'CMP', '电镀', '清洗设备', '湿法', '干法',
  '封测', '封装', 'Chiplet', 'chiplet', '先进封装', '晶圆级',
  '硅片', '硅基', '硅光', '外延',
  '光模块', '光通信', '光器件', 'CPO', '光电共封装',
  '碳化硅', '氮化镓', '宽禁带', '化合物半导体',
  '制程', '先进制程', '纳米工艺', '良率', '晶圆厂', '晶圆代工', '产线',
  'GPU', 'CPU', 'FPGA', 'ASIC', 'SoC', 'MCU', 'NPU', 'AI芯片', '算力',
  'EDA', 'IP授权', '芯片设计', 'IC设计',
  '视觉检测', 'AOI', '机器视觉', '工业相机', '光学检测',
]
const kwRe = new RegExp(KW.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'))

interface FeedItem {
  news_id: number
  news_title?: string
  subtitle?: string
  intro?: string
  create_time?: string
  published_time?: string
  category_name?: string
  search_tags?: string
}

/** POST 表单抓取 feedstream 一页;失败或空返回 null(不轰炸重试) */
async function feedPage(afterId: number | null): Promise<FeedItem[] | null> {
  const body = new URLSearchParams({ source: 'pc', is_vip: '2', limit: String(PAGE_LIMIT), category_show: '1' })
  if (afterId != null) body.set('after_id', String(afterId))
  try {
    const res = await fetch(API, {
      method: 'POST',
      headers: {
        'User-Agent': UA,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json, text/plain, */*',
        Referer: 'https://www.ijiwei.com/jwnews',
        Origin: 'https://www.ijiwei.com',
      },
      body: body.toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!res.ok) return null
    const d = (await res.json()) as { errno: number; data?: FeedItem[] }
    if (d.errno !== 0 || !Array.isArray(d.data)) return null
    return d.data
  } catch {
    return null
  }
}

/** "20261205223731" → "2026/12/5 22:37:31";解析失败返回 undefined */
function toPubDate(s?: string): string | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(s ?? '')
  if (!m) return undefined
  const [, y, mo, d, h, mi, se] = m
  return `${y}/${+mo}/${+d} ${h}:${mi}:${se}`
}

/** 输出条目对象(与 gen-rss.mjs stdin 约定一致;content 为原文纯文本,可缺省) */
interface OutItem {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source: string
  content?: string
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * 序列化为 JSON,并把所有非 ASCII 字符转义成 \uXXXX(输出纯 ASCII 字节流)。
 * 原因: 下游 gen-rss.mjs 以 `buf += d` 累积 stdin 分块,每块独立按 UTF-8
 * 解码;多字节字符(如汉字)恰跨块边界时会被解码成 U+FFFD 替换符,污染正文
 * (实测 /n/1153710 正文"电"字被 3 个 FFFD 替换)。纯 ASCII 字节流对任意
 * 分块免疫,JSON.parse 后语义与原 JSON 完全一致,对所有消费方透明。
 */
function toAsciiJson(data: unknown): string {
  return JSON.stringify(data, null, 2).replace(
    /[\u0080-\uffff]/g,
    (ch) => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'),
  )
}

async function main() {
  const byUrl = new Map<string, OutItem>()

  let afterId: number | null = null
  for (let page = 1; page <= PAGES; page++) {
    const items = await feedPage(afterId)
    if (!items || items.length === 0) break

    for (const it of items) {
      const title = (it.news_title ?? '').trim()
      const url = `${BASE}/n/${it.news_id}`
      if (!title || byUrl.has(url)) continue

      // 宁缺毋滥: 标题需命中半导体/ICT 行业关键词
      if (!kwRe.test(title)) continue

      // 栏目级排除(双保险: 老杳吧=互动灌水, 股价/行情类不视为行业动态)
      const cat = it.category_name ?? ''
      if (cat === '老杳吧' || cat === '股价变动') continue

      byUrl.set(url, {
        title,
        url,
        pubDate: toPubDate(it.create_time) ?? toPubDate(it.published_time),
        summary: (it.intro ?? it.subtitle ?? '').trim() || undefined,
        source: '爱集微',
      })
    }

    // 最新条目在前: 本页最后一条 news_id 最小,作为下一页游标
    const lastId = Math.min(...items.map((i) => i.news_id))
    if (afterId != null && lastId >= afterId) break // 游标不再前进 → 到底了
    afterId = lastId
    if (byUrl.size >= MIN_ITEMS) break
  }

  const out = Array.from(byUrl.values()) // Map 插入序 = 时间倒序

  // ---- 原文全文(content:encoded): 只对列表前 8 条抓,一条不多 ----
  // 串行 fetch 详情页,间隔 ≥500ms,单条 15s 超时(fetchArticleContent 内部);
  // 任一条失败/过短只影响该条 content,绝不让整站失败,也绝不触碰第 9 条及以后。
  const targets = out.slice(0, CONTENT_LIMIT)
  for (let i = 0; i < targets.length; i++) {
    if (i > 0) await sleep(CONTENT_DELAY_MS)
    const content = await fetchArticleContent(targets[i].url)
    if (content) {
      targets[i].content = content
    } else {
      console.error(`warn: content empty/failed for ${targets[i].url} (kept item without content)`)
    }
  }

  process.stdout.write(toAsciiJson(out) + '\n')
}

main().catch((e) => {
  console.error('scraper error:', e)
  process.exit(1)
})
