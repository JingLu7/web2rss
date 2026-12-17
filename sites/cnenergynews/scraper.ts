#!/usr/bin/env tsx
/**
 * web2rss scraper: cnenergynews (https://www.cnenergynews.cn/)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器 + curl 验证):
 * - 站点为中国能源网(人民日报主管《中国能源报》社)。首页与栏目列表页为
 *   服务端渲染的静态 HTML(初始 10 条直接写在 <ul id="listNews"> 里,
 *   结构: div.item_info > a > h4 标题 / p 摘要 / span "YYYY-MM-DD HH:mm")。
 * - 列表页"加载更多新闻"无限滚动按钮触发 XHR(lists/list.js 源码反推):
 *     GET /api/list?node="<catnode>"&offset=(page-1)*10&limit=10
 *   返回 {total, list:[{aid,title,summary,ctime(毫秒时间戳字符串,北京时区创建),
 *   ext_xtime, source:{name,url}, keywords:[...], addltype, cover, ...}]}。
 *   服务端每页最多返回 ~11 条(请求 limit=30/100 也只回 21 条以内),
 *   分页靠 offset 递增,相邻页可能有 1 条重叠,需按 aid 去重。
 * - 栏目树来自 /api/channel JSON(已在浏览器网络面板+curl 双重验证):
 *     新能源    /xny  node /fv2uq68no   ← 核心栏目(新能源/光伏/储能动态)
 *     能源要闻  /nyyw node /fv2uo2dkr   ← 行业政策与宏观动态
 *     产业聚焦  /cyjj node /fv2uq0cvr   ← 能源产业/装备制造动态
 *     电网电力  /dwdl node /fv2uq3s9e   ← 电网与电力行业趋势
 *   明确不用:人事动态(/rsdt)、能源党建、培训、消费者头条、口碑广场、
 *   新品动态、汽车、广告位(ad_txt 块)——属排除项或明显不相关。
 * - 文章详情 URL 固定为 https://www.cnenergynews.cn/article/<aid>。
 *
 * 抓取分支: A. 列表/分页有 JSON API → 直接 fetch /api/list,运行期无需浏览器。
 *   1) 取上述 4 个栏目,各取前 2 页(offset=0,10),共 8 个请求,
 *      串行执行、请求间隔 300ms、正常浏览器 User-Agent;
 *   2) 规范化:ctime 毫秒(北京时间)转 "YYYY/M/D H:mm:ss",
 *      url 拼绝对地址,source 取原发媒体名;
 *   3) 过滤:先命中排除词(人事任免类/招聘/广告/商城等)丢弃,
 *      再要求 title+summary+keywords 命中能源领域关键词(新能源、光伏、
 *      风电、储能、氢能、电池、电动化、电力/电网、绿电、碳、油气、核能、
 *      节能等)才保留(宁缺毋滥);按 aid 去重;
 *   4) 按时间倒序,封顶 30 条,输出 JSON 数组到 stdout。
 *
 * 产出: ~15-30 条,pubDate 精确到秒,url 绝对地址。
 * 请求预算: 8 个 JSON 请求,串行。
 */

// 原文正文提取辅助模块(同目录,纯文本、串行、前 8 条)
// @ts-ignore -- 无类型声明的 .mjs 辅助模块
import { fillTopContents } from './content.mjs'

type Entry = {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
  content?: string // 原文全文(纯文本,≤6000 字符,可能缺省)
}

const BASE = 'https://www.cnenergynews.cn'
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'

type ApiItem = {
  aid?: string
  title?: string
  summary?: string
  ctime?: string
  ext_xtime?: string
  source?: { name?: string | null; url?: string | null } | null
  keywords?: string[]
  addltype?: string
}

// 抓取栏目(node 来自 /api/channel 实测值)
const CHANNELS: Array<{ name: string; node: string }> = [
  { name: '新能源', node: '/fv2uq68no' }, // /xny
  { name: '能源要闻', node: '/fv2uo2dkr' }, // /nyyw
  { name: '产业聚焦', node: '/fv2uq0cvr' }, // /cyjj
  { name: '电网电力', node: '/fv2uq3s9e' }, // /dwdl
]
const PAGES = 2 // 每栏目页数(offset 0,10)

// 排除:明显不相关(与"广告软文、商城、招聘、灌水"及人事类内容对应)
const EXCLUDE =
  /人事|任免|任命|履新|上任|辞职|免职|被调查|接受.{0,6}审查|开除党籍|开除公职|纪委|纪检|招聘|求职网|岗位|商城|广告|软文|赞助|招商|报名信息|缴费|灌水/

// 能源领域相关关键词(命中任一即保留)
const INCLUDE =
  /新能源|光伏|太阳能|风电|风力|储能|氢能|制氢|储氢|锂电池|动力电池|电池|固态电池|充电桩|充电|换电|电动车|新能源汽车|充电|燃料电池|可再生能源|绿电|绿氢|绿证|零碳|低碳|双碳|碳达峰|碳中和|减碳|节能|风电|电力|电网|变电|输变电|特高压|发电|核电|核能|核技术|油气|天然气|页岩气|煤炭|煤矿|煤电|煤层气|石油|原油|成品油|能源|能源安全|能源转型|电力|电源|风光|抽水蓄能|虚拟电厂|智能电网|算力网|算力/

// 站点 JSON 的 title/summary 里可能残留 HTML 实体(如 &#34;),先解码成纯文本
const ENT: Record<string, string> = {
  quot: '"',
  amp: '&',
  lt: '<',
  gt: '>',
  apos: "'",
  nbsp: ' ',
}
function decodeEntities(s: string): string {
  return String(s)
    .replace(/&#(\d+);/g, (_, n) => {
      const cp = Number(n)
      return Number.isFinite(cp) && cp > 0 && cp < 0x110000 ? String.fromCodePoint(cp) : ' '
    })
    .replace(/&([a-zA-Z]+);/g, (m, name) => ENT[name] ?? m)
}

// 毫秒时间戳 → "YYYY/M/D H:mm:ss"(北京时间,站点按 +08:00 发布)
function fmtDate(msStr: string): string | undefined {
  const ms = Number(msStr)
  if (!ms || Number.isNaN(ms) || ms < 1e12) return undefined
  // 整体 +8h 后按 UTC 读,避开时区依赖
  const t = new Date(ms + 8 * 3600 * 1000)
  const y = t.getUTCFullYear()
  const mo = t.getUTCMonth() + 1
  const d = t.getUTCDate()
  const h = String(t.getUTCHours()).padStart(2, '0')
  const mi = String(t.getUTCMinutes()).padStart(2, '0')
  const s = String(t.getUTCSeconds()).padStart(2, '0')
  return `${y}/${mo}/${d} ${h}:${mi}:${s}`
}

async function fetchJson(url: string): Promise<any> {
  const res = await fetch(url, {
  signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
  headers: { 'User-Agent': UA, Accept: 'application/json' } })
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`)
  return res.json()
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function fetchChannel(node: string): Promise<ApiItem[]> {
  const out: ApiItem[] = []
  for (let p = 0; p < PAGES; p++) {
    const url = `${BASE}/api/list?node=${encodeURIComponent(`"${node}"`)}&offset=${p * 10}&limit=10`
    const data = await fetchJson(url)
    if (Array.isArray(data?.list)) out.push(...(data.list as ApiItem[]))
    if (p < PAGES - 1) await sleep(300)
  }
  return out
}

function relevant(item: ApiItem): boolean {
  const text = `${item.title ?? ''} ${item.summary ?? ''} ${(item.keywords ?? []).join(' ')}`
  if (EXCLUDE.test(text)) return false
  return INCLUDE.test(text)
}

async function main() {
  const seen = new Map<string, Entry>()
  for (const ch of CHANNELS) {
    try {
      const items = await fetchChannel(ch.node)
      for (const it of items) {
        if (!it?.aid || !it?.title) continue
        if (!relevant(it)) continue
        const url = `${BASE}/article/${it.aid}`
        if (seen.has(it.aid)) continue
        const pub = fmtDate(it.ext_xtime ?? it.ctime ?? '')
        const source = it.source?.name && it.source.name !== '中国能源网' ? it.source.name : undefined
        const title = decodeEntities(String(it.title)).replace(/\s+/g, ' ').trim()
        const summary = decodeEntities(String(it.summary ?? '')).replace(/\s+/g, ' ').trim()
        seen.set(it.aid, {
          title,
          url,
          pubDate: pub,
          summary: summary || undefined,
          source,
        })
      }
    } catch (e) {
      console.error(`warn: channel ${ch.name} failed: ${(e as Error).message}`)
    }
    await sleep(300)
  }

  const entries = [...seen.values()]
  // 尽力按时间倒序:无法拿 ctime 的排最后
  entries.sort((a, b) => (b.pubDate ?? '').localeCompare(a.pubDate ?? ''))
  const top = entries.slice(0, 30)
  if (top.length < 5) {
    console.error(`fail: 仅 ${top.length} 条通过过滤,不足 5 条`)
    process.exit(1)
  }
  // 仅为前 8 条抓原文全文(串行、≤10 请求、单条失败跳过);绝不抛错
  try {
    await fillTopContents(top)
  } catch (e) {
    console.error(`warn: 正文抓取整体失败: ${(e as Error).message}`)
  }
  console.log(JSON.stringify(top, null, 2))
}

main().catch((e) => {
  console.error(`fail: ${(e as Error).stack ?? e}`)
  process.exit(1)
})
