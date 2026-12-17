#!/usr/bin/env tsx
/**
 * d1ev 第一电动网抓取脚本
 *
 * 抓取分支: A —— 列表有 JSON API,直接 fetch,运行期不需要浏览器。
 *
 * 观察结论(bsk 浏览器实测):
 *  - 首页 https://www.d1ev.com/ 为 JS 渲染,静态 HTML 无列表。
 *  - 「快讯」频道 https://www.d1ev.com/newsflash 是站内的综合快讯列表(含智驾/新技术动态),
 *    首屏为 SSR,其"加载更多"实际调用 JSON API:
 *      GET https://www.d1ev.com/contents/news/newsflash3?top=0&idx=<上页最后一条的 id>
 *    返回 {code, message, data: [{groupDate: "2026年12月06日·星期日",
 *             list: [{id, title, pcUrl, summary, publishDate:"YYYY-MM-DD HH:mm:ss", source, ...}]}]}
 *  - 与兴趣点最匹配的栏目: 快讯流中「智能驾驶/辅助驾驶 + 感知/相机/视觉/落地」类条目
 *    (站内另有 新车/评测/试驾 等车评栏目及 商城/招聘/活动 板块,均不抓取)。
 *
 * 策略:
 *  1. 顺序请求 API 前 3 页(每页约 50 条,用上一页最后一条 id 翻页),带常规 UA,不并发。
 *  2. 相关性过滤: 标题需命中智驾语境,且(标题或摘要命中感知/视觉/相机/模型等技术词,
 *     或标题+摘要命中 量产/落地/实测/榜单/推送/OTA 等动态词);
 *     广告/商城/招聘/灌水等直接丢弃。宁缺毋滥。
 *  3. 输出 JSON 数组到 stdout: {title, url, pubDate?, summary?, source?, content?}
 *     pubDate 形如 "YYYY/M/D H:mm:ss"(由 publishDate 解析,解析不出则缺省)。
 *  4. 全文补充(仅列表产出前 8 条, 一条不多; 辅助模块 ./content.mjs):
 *     逐条(串行, 请求间隔 ≥500ms, 单条 15s 超时, 全文请求上限 8 个)fetch 原文页
 *     (纯 HTML, 无 WAF, 不需要浏览器): extractMain 取 <div id="showall<数字>">
 *     正文容器并剔除「来源/返回首页/AI 创作声明」尾部样板; 提取结果 <200 字符
 *     视为失败, 该条不带 content 字段, 不报错。每条截断 6000 字符;
 *     单条失败(超时/非 2xx/为空)跳过, 绝不影响整站产出。
 *     运行期只 fetch 外部地址, 不写文件、不起子进程(条目走 stdout)。
 */

import { extractMain } from './content.mjs'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'
const API = 'https://www.d1ev.com/contents/news/newsflash3'
const BASE = 'https://www.d1ev.com'
const PAGES = 3
const MAX_ITEMS = 20
const FULL_LIMIT = 8 // 仅前 8 条抓全文, 一条不多
const CONTENT_MAX = 6000 // 单条全文截断
const CONTENT_MIN = 200 // 低于此长度视为提取失败

// 智驾语境(命中任一)
const CTX = /智驾|辅助驾驶|自动驾驶|无人驾驶|无人车|NOA|FSD|泊车|领航|ADS|Robotaxi|端到端/i
// 感知/视觉/相机/模型等技术词
const TECH =
  /视觉|相机|摄像头|感知|激光雷达|毫米波|雷达|BEV|端到端|世界模型|大模型|多模态|仿真|影子|数据闭环|占用网络|VLA|纯视觉|HW\d/i
// 行业动态/落地动作词
const ACTION =
  /量产|落地|装机|搭载|推送|OTA|榜单|天梯|大赛|公开赛|实测|体验|上市|开通|开售|牌照|测试|进展|装车|首测|首搭/i
// 排除: 广告软文/商城/招聘/灌水
const EXCLUDE = /招聘|诚聘|加盟|招商|优惠折扣活动|扫码购买|广告|促销|秒杀|商城/i

interface FlashItem {
  id: string
  title: string
  pcUrl?: string
  redirectUrl?: string
  summary?: string
  publishDate?: string
  source?: string
}

interface FlashGroup {
  groupDate: string
  list: FlashItem[]
}

async function fetchPage(idx: string): Promise<FlashGroup[]> {
  const url = `${API}?top=0&idx=${encodeURIComponent(idx)}`
  const res = await fetch(url, {
    signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
    headers: { 'User-Agent': UA, Accept: 'application/json' },
  })
  if (!res.ok) throw new Error(`API HTTP ${res.status} @ ${url}`)
  const text = await res.text()
  const json = JSON.parse(text.replace(/^\uFEFF/, '')) // 接口带 UTF-8 BOM
  if (!Array.isArray(json?.data)) throw new Error('API 返回格式异常,缺少 data 数组')
  return json.data as FlashGroup[]
}

function absoluteUrl(item: FlashItem): string {
  const p = item.pcUrl || item.redirectUrl
  if (!p) return ''
  if (/^https?:\/\//i.test(p)) return p
  return BASE + (p.startsWith('/') ? p : '/' + p)
}

// "2026-12-06 00:07:46" -> "2026/12/6 0:7:46";解析不出返回 undefined
function parsePubDate(s?: string): string | undefined {
  if (!s) return undefined
  const m = s.trim().match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/)
  if (!m) return undefined
  const [, y, mo, d, h, mi, se = '0'] = m
  return `${+y}/${+mo}/${+d} ${+h}:${+mi}:${+se}`
}

function relevant(item: FlashItem): boolean {
  const title = item.title || ''
  const full = title + ' ' + (item.summary || '')
  if (EXCLUDE.test(full)) return false
  if (!CTX.test(title)) return false // 标题需落在智驾语境
  return TECH.test(full) || ACTION.test(full)
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** 抓单条原文页并提取正文纯文本; 任何失败返回 null(不抛出) */
async function fetchContent(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(15_000),
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        Referer: BASE + '/',
      },
    })
    if (!res.ok) {
      console.error(`d1ev: 原文 HTTP ${res.status} @ ${url}`)
      return null
    }
    const html = await res.text()
    const text = extractMain(html).trim()
    if (text.length < CONTENT_MIN) {
      console.error(`d1ev: 正文过短 (${text.length} 字) @ ${url}`)
      return null
    }
    return text.slice(0, CONTENT_MAX)
  } catch (e: unknown) {
    console.error(`d1ev: 原文抓取失败 @ ${url}: ${(e instanceof Error && e.message) || e}`)
    return null
  }
}

async function main() {
  const items: FlashItem[] = []
  let idx = ''
  for (let p = 0; p < PAGES; p++) {
    const groups = await fetchPage(idx)
    const flat = groups.flatMap((g) => g.list)
    if (flat.length === 0) break
    items.push(...flat)
    idx = flat[flat.length - 1].id
    if (p < PAGES - 1) await sleep(500)
  }

  const seen = new Set<string>()
  const out: Array<{ title: string; url: string; pubDate?: string; summary?: string; source?: string; content?: string }> = []
  for (const it of items) {
    if (!it.title || seen.has(it.id)) continue
    if (!relevant(it)) continue
    const url = absoluteUrl(it)
    if (!url) continue
    seen.add(it.id)
    out.push({
      title: it.title.trim(),
      url,
      pubDate: parsePubDate(it.publishDate),
      summary: (it.summary || '').replace(/\s+/g, ' ').trim().slice(0, 500),
      source: it.source || '第一电动网',
    })
    if (out.length >= MAX_ITEMS) break
  }

  // 全文补充: 仅列表前 FULL_LIMIT 条, 串行, 间隔 ≥500ms, 失败跳过不影响产出
  const fullLimit = Math.min(FULL_LIMIT, out.length)
  console.error(`d1ev: 产出 ${out.length} 条, 对前 ${fullLimit} 条抓原文全文`)
  for (let i = 0; i < fullLimit; i++) {
    if (i > 0) await sleep(500)
    const content = await fetchContent(out[i].url)
    if (content) {
      out[i].content = content
      console.error(`d1ev: [${i}] 全文成功 ${content.length} 字`)
    } else {
      console.error(`d1ev: [${i}] 全文失败, 留空`)
    }
  }

  console.log(JSON.stringify(out, null, 2))
}

main().catch((e) => {
  console.error(`d1ev scraper failed: ${e?.message || e}`)
  process.exit(1)
})
