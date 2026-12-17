#!/usr/bin/env tsx
import { extractContent } from './content.mjs'
/**
 * web2rss scraper: zhidx (智东西)
 * 栏目: 「人工智能」频道 (cid=75)
 *   栏目页: https://www.zhidx.com/p/category/人工智能
 *   列表 JSON API: POST https://www.zhidx.com/wp-admin/admin-ajax.php
 *      body: action=category_list&cid=75&page=N (N 从 0 开始, 每页 15 条)
 *
 * 站点观察结论(2026-12-05, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - www.zhidx.com 是「智东西」官网(智能产业媒体), WordPress 架构。
 *   顶部频道导航: 快讯(/news) / 头条(topnews) / 人工智能(中文 slug) /
 *   芯东西(aichip001, 芯片) / AIoT(intelligent-home) / 云与智慧城市 /
 *   机器人(机器人无人机) / VR/AR / 手机通信。
 * - 与用户关注「智能产业媒体中机器视觉与AI方向内容: 视觉大模型、智能视觉
 *   落地案例的行业动态与观点趋势」最匹配的是「人工智能」频道(cid=75):
 *   覆盖视觉大模型/多模态(例: "8B模型,11项视觉能力超GPT-6 Astra")、
 *   具身/物理AI与智能视觉落地案例、模型发布与技术行业动态、观点趋势。
 *   明确不用: 芯东西(芯片专版)、AIoT/云与智慧城市/手机通信(垂直硬件)、
 *   机器人(纯机器人硬件, 命中少且偏硬件)、快讯(短讯流, 非文章);
 *   页脚「加入我们/线下大会/AI生产力创新奖/活动/智猩猩」等招聘活动推广页不抓。
 * - 列表页首屏为服务端渲染(15 条), 「加载更多」按钮通过 jQuery POST
 *   /wp-admin/admin-ajax.php (action=category_list, cid, page) 拉取 JSON
 *   (见站内 category.js)。已实测 page=0/1 各返回 15 条, 标题/链接/导语/
 *   时间齐备, 与首屏 HTML 一致 → 列表/分页走 JSON API。
 * - API 返回条目字段: {link(绝对URL), title, desp(导语),
 *   publish_time("MM-DD", 无年份), author_name(HTML), pic, isnews, ...}
 *
 * 抓取分支: A. 列表/分页有 JSON API → 直接 POST 该 API(运行期不需要浏览器)。
 *   1) 串行 POST 列表 JSON API 的 page=0..2(每页 15 条, 共 3 个请求,
 *      带常规 User-Agent / X-Requested-With, 15s 超时, 失败重试 1 次,
 *      页间间隔 500ms);
 *   2) 解析 result[]: title/link/desp/publish_time, link 校验必须为
 *      https://www.zhidx.com/p/<id>.html 形态绝对地址;
 *   3) 相关性过滤(排除词 + AI 白名单, 宁缺毋滥): 企业招聘、广告软文、
 *      产品商城、活动会展命中即丢; 白名单(视觉/多模态/3D/具身/世界模型/
 *      大模型/机器/AI/芯片/算力等)未命中也丢;
 *   4) publish_time "MM-DD" 推断年份(若月日晚于当前月日 3 天以上视为去年),
 *      拼成 "YYYY/M/D 00:00:00"(不伪造时刻);
 *   5) 按 url 去重, 至多取最新 20 条, 输出 JSON 数组到 stdout:
 *      {title, url, pubDate?, summary?, source?}。
 *
 * 产出: ≤20 条(≥5 条, 不足则 exit 1);对**前 8 条**追加原文全文 content。
 * 请求预算: 3 个(列表 API 3 页) + ≤8 个原文页(前 8 条, 串行, 间隔 ≥500ms),
 *   共 ≤11 个请求, 远小于 ~15 上限。
 *
 * 正文抓取(2026-12-09 新增):
 *   - 列表 JSON API 实测只带 desp 导语, 无全文字段 → 正文走 HTML 分支;
 *   - 对最终列表前 8 条逐条 fetch 原文页(正常 UA, 单条 15s 超时, 串行,
 *     间隔 500ms), 用 sites/zhidx/content.mjs 提取正文容器为纯文本
 *     (zhidx 正文在 #info-left .post-content, 服务端渲染);
 *   - 每条截断 6000 字符; <200 字符视为提取失败, 该条 content 留空不报错;
 *   - 单条失败(超时/非 2xx/为空)跳过该条 content, 绝不让整站失败;
 *   - 条目集合与其余字段不变, 仅新增可选 content 字段(gen-rss.mjs 写入
 *     RSS <content:encoded>)。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const API_URL = 'https://www.zhidx.com/wp-admin/admin-ajax.php'
const CID = 75 // 「人工智能」频道 (栏目页 ul.info-nav 的 data-cid)
const PAGES = [0, 1, 2] // 列表前 3 页, 每页 15 条
const MAX_ITEMS = 20
const TIMEOUT_MS = 15_000
const PAGE_DELAY_MS = 500
// 正文抓取(仅前 8 条): 单条 15s 超时, 串行, 间隔 ≥500ms, 全站原文请求 ≤10
const CONTENT_LIMIT = 8
const CONTENT_TIMEOUT_MS = 15_000
const CONTENT_DELAY_MS = 500
const CONTENT_MAX_FETCHES = 10

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** POST 调用分类列表 JSON API; 失败返回 null(克制: 最多重试 1 次) */
async function fetchPage(page: number): Promise<ApiItem[] | null> {
  const body = new URLSearchParams({ action: 'category_list', cid: String(CID), page: String(page) })
  for (let i = 0; i < 2; i++) {
    try {
      const res = await fetch(API_URL, {
        method: 'POST',
        headers: {
          'User-Agent': UA,
          Accept: 'application/json, text/javascript, */*; q=0.01',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
          // 中文 slug 需 percent-encode 才能通过 Node fetch 的 ByteString 头校验
          Referer: 'https://www.zhidx.com/p/category/' + encodeURIComponent('人工智能'),
        },
        body: body.toString(),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'follow',
      })
      if (!res.ok) break // 4xx/5xx 不重试
      const text = Buffer.from(await res.arrayBuffer()).toString('utf8')
      let json: { state?: number; result?: ApiItem[] }
      try {
        json = JSON.parse(text)
      } catch {
        break
      }
      if (json.state !== 0 || !Array.isArray(json.result)) break
      return json.result
    } catch {
      if (i === 0) await sleep(1000)
    }
  }
  return null
}

interface ApiItem {
  link?: string
  title?: string
  desp?: string
  publish_time?: string
  author_name?: string
}

/** fetch 单篇原文页 HTML; 失败/非 2xx/超时返回 null(不重试, 克制请求) */
async function fetchArticleHtml(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        Referer: 'https://www.zhidx.com/',
      },
      signal: AbortSignal.timeout(CONTENT_TIMEOUT_MS),
      redirect: 'follow',
    })
    if (!res.ok) return null
    const html = Buffer.from(await res.arrayBuffer()).toString('utf8')
    return html || null
  } catch {
    return null
  }
}

/**
 * 对列表前 CONTENT_LIMIT 条逐条抓原文正文(串行, 间隔 ≥500ms)。
 * 单条失败跳过(该条无 content), 绝不让整站失败;
 * 全站原文请求 ≤ CONTENT_MAX_FETCHES。
 */
async function fetchContents(
  entries: { title: string; url: string; summary: string; timeRaw: string | null }[],
): Promise<Map<string, string>> {
  const contents = new Map<string, string>()
  const targets = entries.slice(0, CONTENT_LIMIT)
  let fetches = 0
  for (let i = 0; i < targets.length; i++) {
    if (i > 0) await sleep(CONTENT_DELAY_MS)
    if (fetches >= CONTENT_MAX_FETCHES) break
    const e = targets[i]
    fetches++
    const html = await fetchArticleHtml(e.url)
    if (!html) {
      console.error(`[zhidx] 原文页抓取失败(跳过 content): ${e.url}`)
      continue
    }
    const text = extractContent(html)
    if (!text) {
      console.error(`[zhidx] 正文提取失败或过短(跳过 content): ${e.url}`)
      continue
    }
    contents.set(e.url, text)
    console.error(`[zhidx] 正文 ${contents.size}/${targets.length}: ${text.length} 字 ${e.url}`)
  }
  return contents
}

/** 去除标签并压平空白 */
function clean(s: string): string {
  return s.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim()
}

interface Entry {
  title: string
  url: string
  summary: string
  timeRaw: string | null // "MM-DD"
}

function parseItems(items: ApiItem[]): Entry[] {
  const out: Entry[] = []
  for (const it of items) {
    const url = it.link ?? ''
    if (!/^https:\/\/www\.zhidx\.com\/p\/\d+\.html$/.test(url)) continue
    const title = clean(it.title ?? '')
    if (!title) continue
    out.push({
      title,
      url,
      summary: clean(it.desp ?? ''),
      timeRaw: (it.publish_time ?? '').trim() || null,
    })
  }
  return out
}

/** "MM-DD" → "YYYY/M/D 00:00:00"(年份按当前年推断; 仅日期, 不伪造时刻) */
function parseTime(raw: string | null, now: Date): string | undefined {
  if (!raw) return undefined
  const m = /^(\d{1,2})-(\d{1,2})$/.exec(raw.trim())
  if (!m) return undefined
  const mo = Number(m[1])
  const d = Number(m[2])
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return undefined
  // 若该月日晚于今天 3 天以上(如 12 月看到 01 月的条目), 视为去年
  const thisYear = new Date(now.getFullYear(), mo - 1, d)
  const year = thisYear.getTime() - now.getTime() > 3 * 86_400_000 ? now.getFullYear() - 1 : now.getFullYear()
  return `${year}/${mo}/${d} 00:00:00`
}

/** 硬性排除: 企业招聘、广告软文、产品商城、活动会展 */
const EXCLUDE_RE =
  /(招聘|招人|招全奖|博士招生|校招|社招|内推|实习|岗位|急聘|诚聘|加入我们|简历|薪资|猎头|商城|购物车|促销|优惠|秒杀|抢购|下单|扫码|购买|带货|直播预告|广告位|赞助|冠名|发布会报名|参会|报名|议程|大会|年会|峰会|论坛|展会|展览|闭幕|开幕|倒计时|报名)/

/** AI/机器视觉/模型/研究/落地/观点 白名单(标题判定, 宁缺毋滥) */
const INCLUDE_RE =
  /(视觉大模型|视觉模型|视觉|机器视觉|多模态|视频生成|文生视频|文生图|图像|拍照|相机|镜头|3D|三维|点云|SLAM|空间智能|具身|物理AI|机器人|世界模型|自动驾驶|智驾|无人机|大模型|基模|基座模型|端侧|LLM|Agent|智能体|算法|训练|推理|开源|算力|芯片|GPU|CUDA|发布|首发|上线|落地|融资|实测|评测|榜单|登顶|GPT|Claude|Gemini|DeepSeek|OpenAI|Anthropic|智谱|Kimi|MiniMax|Qwen|豆包|混元|文心|通义|即梦|可灵|Sora|Veo|NVIDIA|英伟达|黄仁勋|百度|阿里|腾讯|字节|华为|小米|京东|快手|蚂蚁|商汤|科大|讯飞)/

function isRelevant(e: Entry): boolean {
  if (EXCLUDE_RE.test(e.title)) return false
  return INCLUDE_RE.test(e.title)
}

async function main(): Promise<void> {
  const now = new Date()
  const all: Entry[] = []

  for (let i = 0; i < PAGES.length; i++) {
    const p = PAGES[i]
    const items = await fetchPage(p)
    if (!items) {
      console.error(`[zhidx] 列表 API 第 ${p + 1} 页抓取失败`)
      if (all.length === 0) process.exit(1)
      continue
    }
    const entries = parseItems(items)
    if (entries.length === 0) {
      console.error(`[zhidx] 列表 API 第 ${p + 1} 页解析出 0 条, 结构可能已变化`)
      continue
    }
    console.error(`[zhidx] 第 ${p + 1} 页: ${entries.length} 条`)
    all.push(...entries)
    if (i < PAGES.length - 1) await sleep(PAGE_DELAY_MS)
  }

  if (all.length === 0) {
    console.error('[zhidx] 列表 API 均无有效条目')
    process.exit(1)
  }

  const seen = new Set<string>()
  const kept: Entry[] = []
  for (const e of all) {
    if (seen.has(e.url)) continue
    if (!isRelevant(e)) continue
    seen.add(e.url)
    kept.push(e)
  }

  const final = kept.slice(0, MAX_ITEMS)
  if (final.length < 5) {
    console.error(`[zhidx] 相关条目不足 (${final.length} < 5), 拒绝产出`)
    process.exit(1)
  }

  // 仅对最终列表前 8 条抓原文正文(串行, 单条失败跳过, 不影响条目集合)
  const contents = await fetchContents(final)

  const result: { title: string; url: string; pubDate?: string; summary?: string; source?: string; content?: string }[] = []
  for (const e of final) {
    const item: { title: string; url: string; pubDate?: string; summary?: string; source?: string; content?: string } = {
      title: e.title,
      url: e.url,
    }
    const pub = parseTime(e.timeRaw, now)
    if (pub) item.pubDate = pub
    if (e.summary.length >= 8) item.summary = e.summary
    item.source = '智东西'
    const content = contents.get(e.url)
    if (content) item.content = content
    result.push(item)
  }

  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
}

// 仅使用 Node 内置模块(fetch/Buffer 等)+ linkedom(解析), 串行克制请求
main().catch((e: unknown) => {
  console.error('[zhidx] 抓取异常:', e instanceof Error ? e.message : String(e))
  process.exit(1)
})
