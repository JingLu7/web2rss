#!/usr/bin/env tsx
/**
 * web2rss scraper: eefocus (与非网 - 电子半导体产业技术门户)
 * 入口: https://www.eefocus.com/  →  文章列表 https://www.eefocus.com/article/
 *
 * 站点观察结论(2026-12-05, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - 与非网为电子垂直门户,频道/栏目挂在 /article/<slug>/ 下(传感器/工业电子/
 *   光电显示/人工智能/汽车电子/嵌入式/测试测量/物联网等 26 个栏目),
 *   栏目列表在 /article/ 页 SSR 的 options-cate-list 中。
 *   站点没有独立的「机器视觉」栏目;与用户关注「相机与成像、机器视觉、
 *   边缘视觉、读码OCR 的产品发布、行业动态与教程」最接近的内容分散在
 *   物联网(读码/OCR 产品)、光电/显示(成像/光学)、工业电子(机器视觉)、
 *   人工智能、汽车电子(视觉/智驾)、嵌入式(视觉系统)、测试测量、传感器等
 *   多个栏目中,故采用「多栏目 + 关键词过滤」策略。
 *   明确不用: 论坛(/forum/,论坛灌水)、企业专区(/manufacturer/,供应商推广/
 *   招聘)、产品商城/板卡试用、直播(/live/)、视频、活动(/event/)。
 * - 列表/分页机制: 页面为「首屏 20 条 SSR + 滚动加载 XHR」。
 *   XHR 为 JSON API(浏览器 network 面板实测):
 *     GET https://www.eefocus.com/api/posts/next-posts?page=<n>&post_type=post&category=<slug>
 *   返回 {"data":{"total":N,"content":"<HTML 列表片段>"}};content 即与
 *   SSR 相同的 section-item 列表 HTML,无需浏览器解析。
 * - **JS 渲染说明**: 首页与列表页静态 HTML 含首屏 20 条列表(非空),但
 *   直接无 cookie fetch 列表页会 302 到「安全验证」人机校验页(实测
 *   curl 只得 4KB 验证页);而上述 JSON API 经 curl 实测定不需要登录态、
 *   x/y 签名参数或特殊 Cookie,普通 UA 即可 200。
 *
 * 抓取分支: A. 列表/分页有 JSON API → 直接 fetch 该 API(运行期不需要浏览器)。
 *   1) 串行抓取 8 个相关栏目页(各 P1,间隔 400ms,普通 UA,带 Referer);
 *   2) 解析 content 中每个 <li class="section-item"> 块:
 *        标题/链接取 <a class="item-title" href title>,摘要取 .item-intro,
 *        时间取 .update-time(相对「N小时前/N天前」或「MM/DD HH:mm」);
 *      仅保留 href 形如 https://www.eefocus.com/article/<id>.html 的条目;
 *   3) 内容过滤(宁缺毋滥):
 *      - 须命中视觉/读码正向词: 机器视觉|视觉检测|3D视觉|边缘视觉|视觉|
 *        工业相机|相机|成像|热像|读码|条码|扫码|OCR|机器眼|镜头;
 *      - 命中排除词(招聘/商城/论坛/灌水/视频花絮/直播/试用/抽奖,以及
 *        CPO/光模块/光通信/光计算/硅光/光耦/光继电器等光通信类噪声)丢弃;
 *   4) 按 url 去重(同一条目可能挂在多个栏目),标题按 URL 倒序输出。
 *
 * 产出: 约 10~20 条(≥5),url 均为 https 绝对地址,
 *   pubDate 尽力解析为 "YYYY/M/D H:mm:ss"(解析不出则缺省),
 *   summary 取列表摘要,source 固定「与非网eefocus」。
 * 请求预算: 8 个栏目 × 1 页(失败各重试 1 次 ⇒ 上限 16),串行 + 400ms 间隔。
 *
 * 全文补充(2026-12-09): 仅为列表产出前 8 条抓原文正文(硬约束:绝不碰第 9 条),
 *   串行、间隔 ≥500ms、单条 15s 超时、全站原文请求 ≤10、总耗时目标 ≤90s;
 *   正文提取见 ./content.mjs(文章页普通 UA 会被 302 到 captcha,爬虫 UA 放行;
 *   正文容器 <div class="article-content">),纯文本、每条截断 6000 字符、
 *   <200 字符视为失败留空;单条失败跳过不拖垮整站。
 *   content 写入条目对象,由 gen-rss.mjs 转 <content:encoded>。
 */

// content.mjs 为纯 JS 辅助模块(类型声明见 content.d.mts)
import { fetchContents } from './content.mjs'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const REFERER = 'https://www.eefocus.com/article/'
const API = 'https://www.eefocus.com/api/posts/next-posts'
const TIMEOUT_MS = 15_000
const PAGE_DELAY_MS = 400

/** 相关栏目(与机器视觉/相机成像/读码OCR 内容最对口;不含论坛/商城/直播/招聘栏目) */
const CATEGORIES = [
  'internet-of-things', // 读码/OCR/扫码工业产品
  'optoelectronics-display', // 光电/显示: 成像、镜头
  'industrial-electronics', // 工业电子: 机器视觉系统
  'ai', // 人工智能: 视觉算法/机器视觉
  'automobile-electronics', // 汽车电子: 视觉感知/智驾
  'embedded', // 嵌入式: 视觉系统设计
  'test-measurement', // 测试测量: 影像测量
  'sensor', // 传感器: 相机 sensor/CIS
]

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** 解码常见 HTML 实体并压平空白 */
function clean(s: string): string {
  const named: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    hellip: '…', middot: '·', mdash: '—', ndash: '–', copy: '©',
    laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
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
    .replace(/<[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 正向: 用户关注的相机与成像/机器视觉/边缘视觉/读码OCR 相关词 */
const POSITIVE_RE =
  /(机器视觉|视觉检测|视觉|3[dD]视觉|边缘视觉|工业相机|相机|成像|热像|读码|条码|扫码|机器眼|镜头|(?<![A-Za-z])OCR)/

/** 排除: 用户不关注的栏目/软文 + 光通信类误匹配噪声(CPO/光模块等不属于相机成像) */
const NEGATIVE_RE =
  /(招聘|校招|社招|求职|简历|岗位|诚聘|商城|购物车|论坛|灌水|花絮|视频|直播|试用申请|板卡试用|抽奖|优惠券|CPO|光模块|光通信|光计算|硅光|光互联|光耦|光继电器|磷光|OCS|光引擎)/

interface RawEntry {
  title: string
  url: string
  summary: string
  pubDate?: string
  timeRaw?: string
  content?: string
}

/** 把列表时间(相对「N小时前」或「MM/DD HH:mm」)解析为 "YYYY/M/D H:mm:ss" */
function parseTime(raw: string | undefined, now: Date): string | undefined {
  if (!raw) return undefined
  const t = raw.trim()
  let m: RegExpMatchArray | null
  if ((m = /^(\d+)\s*小时前$/.exec(t))) {
    const d = new Date(now.getTime() - (+m[1]) * 3_600_000)
    return fmt(d)
  }
  if ((m = /^(\d+)\s*分钟前$/.exec(t))) {
    const d = new Date(now.getTime() - (+m[1]) * 60_000)
    return fmt(d)
  }
  if ((m = /^刚刚$/.exec(t))) return fmt(now)
  if ((m = /^(\d+)\s*天前$/.exec(t))) {
    const d = new Date(now.getTime() - (+m[1]) * 86_400_000)
    return fmt(d)
  }
  if ((m = /^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2}))?$/.exec(t))) {
    return `${m[1]}/${+m[2]}/${+m[3]} ${m[4] ? +m[4] : 0}:${m[5] ?? '0'}:00`
  }
  if ((m = /^(\d{1,2})\/(\d{1,2})[ T](\d{1,2}):(\d{1,2})$/.exec(t))) {
    // MM/DD HH:mm → 当前年(跨年时站点会带年份,此处按当前年兜底)
    return `${now.getFullYear()}/${+m[1]}/${+m[2]} ${+m[3]}:${m[4]}:00`
  }
  return undefined
}

function fmt(d: Date): string {
  const p = (x: number) => String(x).padStart(2, '0')
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/** 解析 API content 中的 section-item 块 */
function parseItems(content: string, now: Date): RawEntry[] {
  const out: RawEntry[] = []
  const blocks = content.split('<li class="section-item"').slice(1)
  for (const b of blocks) {
    // 块内 <a ... class="item-title" ...> 标签(属性顺序: target/rel/href/class/title)
    const tag = /<a\b[^>]*class="item-title"[^>]*>/.exec(b)
    if (!tag) continue
    const href = /\bhref="([^"]+)"/.exec(tag[0])?.[1]
    const title = /\btitle="([^"]+)"/.exec(tag[0])?.[1]
    if (!href || !title) continue
    let url = clean(href)
    // 只收文章正文页
    if (!/^https:\/\/www\.eefocus\.com\/article\/\d+\.html$/.test(url)) continue
    const titleText = clean(title)
    if (!titleText) continue
    const sm = /<div class="item-intro">([\s\S]*?)<\/div>/.exec(b)
    const summary = sm ? clean(sm[1]).slice(0, 300) : ''
    const dm = /<div class="update-time">([^<]+)<\/div>/.exec(b)
    const timeRaw = dm ? clean(dm[1]) : undefined
    const pubDate = parseTime(timeRaw, now)
    out.push({ title: titleText, url, summary, pubDate, timeRaw })
  }
  return out
}

/** 内容过滤: 命中排除词丢弃; 未命中视觉/读码正向词也丢弃(宁缺毋滥) */
function isRelevant(e: RawEntry): boolean {
  const text = `${e.title} ${e.summary}`
  if (NEGATIVE_RE.test(text)) return false
  return POSITIVE_RE.test(text)
}

async function fetchApiPage(category: string, page: number): Promise<string | null> {
  const url = `${API}?page=${page}&post_type=post&category=${encodeURIComponent(category)}`
  for (let i = 0; i < 2; i++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          Accept: 'application/json, text/plain, */*',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          Referer: REFERER,
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'follow',
      })
      if (!res.ok) break
      const body = await res.json()
      return typeof body?.data?.content === 'string' ? body.data.content : null
    } catch {
      if (i + 1 < 2) await sleep(1000)
    }
  }
  return null
}

async function main(): Promise<void> {
  const now = new Date()
  const raw: RawEntry[] = []
  for (let i = 0; i < CATEGORIES.length; i++) {
    const cat = CATEGORIES[i]
    const content = await fetchApiPage(cat, 1)
    if (content) {
      const es = parseItems(content, now)
      raw.push(...es)
      console.error(`[eefocus] /article/${cat}/ 解析到 ${es.length} 条`)
    } else {
      console.error(`[eefocus] 抓取失败: ${cat}`)
    }
    if (i + 1 < CATEGORIES.length) await sleep(PAGE_DELAY_MS)
  }

  const seen = new Set<string>()
  const entries: RawEntry[] = []
  for (const e of raw) {
    if (seen.has(e.url)) continue
    seen.add(e.url)
    if (!isRelevant(e)) continue
    entries.push(e)
  }

  if (entries.length < 5) {
    console.error(`[eefocus] 有效条目不足 (${entries.length} < 5),拒绝产出`)
    for (const e of raw.slice(0, 8)) console.error(`  丢弃样例: ${e.title}`)
    process.exit(1)
  }

  // 按发布时间倒序(缺日期的排最后),保证输出顺序稳定
  const tval = (s?: string) => {
    const m = /^(\d{4})\/(\d{1,2})\/(\d{1,2})\s(\d{1,2}):(\d{1,2}):(\d{1,2})$/.exec(s ?? '')
    return m
      ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime()
      : 0
  }
  entries.sort((a, b) => tval(b.pubDate) - tval(a.pubDate))

  // 全文补充: 只为前 8 条抓原文(硬约束:一条不多,绝不抓第 9 条及以后)。
  // 串行 + 间隔,单条失败/过短只留空该条 content,不影响其它条目与整体产出。
  const FULLTEXT_COUNT = 8
  const fullTargets = entries.slice(0, FULLTEXT_COUNT)
  let contents = new Map<string, string>()
  try {
    contents = await fetchContents(fullTargets, (m) => console.error(`[eefocus] ${m}`))
  } catch (e) {
    console.error(
      `[eefocus] 全文抓取异常(不影响列表产出): ${e instanceof Error ? e.message : String(e)}`,
    )
  }
  for (const e of entries) {
    const c = contents.get(e.url)
    if (c) e.content = c
  }

  const result = entries.map((e) => ({
    title: e.title,
    url: e.url,
    ...(e.pubDate ? { pubDate: e.pubDate } : {}),
    ...(e.summary ? { summary: e.summary } : {}),
    source: '与非网eefocus',
    ...(e.content ? { content: e.content } : {}),
  }))

  console.error(`[eefocus] 过滤后保留 ${result.length} 条`)
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
}

// 仅使用 Node 内置 fetch,无第三方依赖
main().catch((e: unknown) => {
  console.error('[eefocus] 抓取异常:', e instanceof Error ? e.message : String(e))
  process.exit(1)
})
