#!/usr/bin/env tsx
/**
 * web2rss scraper: xamv (https://www.xamv.com/)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器 + curl 双重验证):
 * - 维视智造(XamV)官网,企业站(产品中心/解决方案/教育/服务/关于我们)。
 *   首页为服务端渲染;网络层除加载器/图片外无任何 XHR JSON API → 无接口可直连。
 * - 与"视觉大模型/缺陷检测:维视智造AI工业视觉产品发布与行业动态"最匹配的栏目
 *   是「关于我们 → 公司动态」:
 *       列表页 https://www.xamv.com/index.php/gsdt.html
 *       分页   https://www.xamv.com/index.php/gsdt.html?page=N (共 19 页,
 *              第 1 页"«"也指向 page=1)
 *   列表在服务端直出的 HTML 中(静态,无 JS 渲染依赖):
 *       <ul class="m-list10">  前 2 条(大图样式)
 *       <ul class="m-list11">  后 9 条
 *   每条结构:
 *       <a href="<mp.weixin.qq.com/s/xxx 绝对地址>" class="con">
 *         <div class="txt">
 *           <div class="top">
 *             <span class="lab">#公司动态</span>
 *             <span class="date">2026年12月04日</span>
 *           </div>
 *           <h3 class="t1">标题(可能含 &quot; 等 HTML 实体)</h3>
 *   条目正文跳转微信公众号(mp.weixin.qq.com)文章,详情在微信侧加载,
 *   列表页本身无摘要 → summary 缺省。
 *   列表只有日期无时间 → pubDate 补 00:00:00(北京时区,站点在西安)。
 * - 明确不用的栏目:产品中心(cpbk/cpzx,产品手册目录,非动态)、维视教育
 *   课程页、服务支持(客服/售后/下载中心)、关于我们-走进维视(公司介绍)
 *   ——均无新闻列表;站内无商城/招聘板块。
 *
 * 抓取分支: B. 静态 HTML 含列表 → 直接 fetch 列表页(1-3 页)正则解析,
 *   运行期无需浏览器。共 3 个请求,串行,正常浏览器 User-Agent。
 *
 * 过滤: 排除词(招聘/广告/商城/灌水/人事/缴费等)命中即丢弃;
 *   其余要求标题命中工业视觉相关关键词(视觉/检测/缺陷/机器视觉/AI/工业等),
 *   宁缺毋滥;按 url 去重,时间倒序,封顶 20 条,输出 JSON 数组到 stdout。
 * 产出: pubDate 精确到"YYYY/M/D 00:00:00"(无时分秒),url 绝对地址。
 * 请求预算: 3 个列表页 + 前 8 条原文(串行,间隔 ≥500ms,单条 15s 超时)= 11 个请求;
 *   仅当 fetch 分支整体失败(WAF 类)才启用 chromium --headless=new --dump-dom
 *   渲染兜底,原文请求仍 ≤10,总请求 ≤13。整站总耗时控制在 ~90s 内。
 *
 * 正文(content 字段): 条目 url 均为 mp.weixin.qq.com 公众号文章(服务端直出,
 *   正文在 <div id="js_content">),对前 8 条逐条 fetch → 提取正文容器 →
 *   纯文本化(块级换行/行内拼接/空白合并,去 script/style/nav 等噪声),
 *   截断 6000 字符;<200 字符或抓取失败则该条不写 content,绝不拖垮整站。
 */

import {
  fetchArticleContent,
  renderHtml,
  extractContent,
  TIMEOUT_MS as CONTENT_TIMEOUT_MS,
} from './content.mjs'

type Entry = {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
  content?: string // 原文全文(纯文本,≤6000 字符),可缺省
}

const BASE = 'https://www.xamv.com'
const LIST_PAGE = `${BASE}/index.php/gsdt.html`
const PAGES = 3
const MAX_ITEMS = 20
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// 列表页标题/摘要里可能残留 HTML 实体,解码成纯文本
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

// "2026年12月04日" → "2026/12/04 00:00:00"(月/日补零,保证字符串排序正确)
function fmtDate(cn: string): string | undefined {
  const m = cn.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/)
  if (!m) return undefined
  const pad = (x: string) => String(+x).padStart(2, '0')
  return `${+m[1]}/${pad(m[2])}/${pad(m[3])} 00:00:00`
}

// 匹配 m-list10 / m-list11 里的条目(整条即 <a class="con"> ... </a>)。
// 注意:导航菜单也用 class="con"(内部无 date/t1,但会跨吞到第一个新闻项),
// 所以 href 只认微信公众号文章 URL(新闻条目固定指向 mp.weixin)。
const ITEM_RE =
  /<a\s+href="(https:\/\/mp\.weixin\.qq\.com\/s\/[^"]+)"\s+class="con"[\s\S]*?<span\s+class="date">([^<]*)<\/span>[\s\S]*?<h3\s+class="t1">([\s\S]*?)<\/h3>[\s\S]*?<\/a>/g

function parseList(html: string): Entry[] {
  const out: Entry[] = []
  for (const m of html.matchAll(ITEM_RE)) {
    const url = decodeEntities(m[1]).trim()
    const rawTitle = m[3]
    const title = decodeEntities(rawTitle).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
    if (!url || !title) continue
    out.push({ title, url, pubDate: fmtDate(decodeEntities(m[2])) })
  }
  return out
}

// 排除:明显不相关(与"广告软文、商城、招聘、灌水"及人事类内容对应)
const EXCLUDE =
  /招聘|诚聘|岗位|简历|广告|软文|招代理|招商|商城|购物车|促销|打折|报价单|缴费|报名入口|报名.{0,4}通知|人事|任免|任命|入职|离职|开票|发票|投诉|灌水/

// 工业视觉相关:标题需命中其一(该频道整体围绕维视AI工业视觉,此为兜底过滤)
const INCLUDE =
  /视觉|检测|缺陷|机器|工业|AI|大模型|算法|相机|镜头|光源|产线|智造|智能制造|VisionBank|焊接|测量|识别|定位|光电/

function relevant(e: Entry): boolean {
  if (EXCLUDE.test(e.title)) return false
  return INCLUDE.test(e.title)
}

async function fetchPage(page: number): Promise<Entry[]> {
  const url = page <= 1 ? LIST_PAGE : `${LIST_PAGE}?page=${page}`
  const res = await fetch(url, {
  signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
  headers: { 'User-Agent': UA, Accept: 'text/html' } })
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`)
  const html = await res.text()
  const items = parseList(html)
  if (!items.length) throw new Error(`no items parsed in ${url}`)
  return items
}

async function main() {
  const seen = new Map<string, Entry>()
  for (let p = 1; p <= PAGES; p++) {
    try {
      const items = await fetchPage(p)
      for (const it of items) {
        if (!it.url.startsWith('http')) {
          it.url = new URL(it.url, BASE).toString()
        }
        if (seen.has(it.url) || !relevant(it)) continue
        seen.set(it.url, { ...it, source: '维视智造' })
      }
    } catch (e) {
      console.error(`warn: page ${p} failed: ${(e as Error).message}`)
    }
    if (p < PAGES) await sleep(400)
  }

  const entries = [...seen.values()]
  entries.sort((a, b) => (b.pubDate ?? '').localeCompare(a.pubDate ?? ''))
  const top = entries.slice(0, MAX_ITEMS)
  if (top.length < 5) {
    console.error(`fail: 仅 ${top.length} 条通过过滤,不足 5 条`)
    process.exit(1)
  }

  // --- 补原文全文:前 8 条逐条串行抓 mp.weixin 原文(请求间隔 ≥500ms),提取正文纯文本 ---
  // 单条 15s 超时;单条失败(超时/非 2xx/提取为空)只跳过该条的 content,绝不让整站失败。
  // 请求克制:最多 8 条原文页 + 至多 2 条 chromium 渲染 = 原文请求 ≤10(+3 列表页共 13)。
  // 总耗时软上限:从本阶段起 ~90s(超时最坏 8×15s>90s 时,剩余条目直接跳过)。
  const MAX_CONTENT_ITEMS = 8
  const deadline = Date.now() + 90_000

  async function oneContent(url: string): Promise<string | null> {
    const c = await fetchArticleContent(url, { timeoutMs: CONTENT_TIMEOUT_MS })
    await sleep(500) // 请求间隔 ≥500ms,克制目标站点
    return c
  }

  // fetch 分支探测:先串行抓前 2 条。两条都失败(疑似 WAF)→ 视为 fetch 分支整体
  // 失败,切换 chromium --headless=new --dump-dom 渲染兜底(剩余条目至多再渲染 8 条,
  // 原文请求最多 2+8=10,仍在预算内);否则继续 fetch 分支串行抓剩余 6 条。
  const probe = top.slice(0, 2)
  let fetchWorks = false
  const probeFailed = new Array(probe.length).fill(false)
  for (let k = 0; k < probe.length; k++) {
    const c = await oneContent(probe[k].url)
    if (c) {
      probe[k].content = c
      fetchWorks = true
    } else {
      probeFailed[k] = true
    }
  }

  if (fetchWorks !== probeFailed.every(Boolean)) {
    // fetch 分支可用:串行抓尚未有 content 的前 8 条(跳过已成功的探针)
    const targets = top.slice(0, MAX_CONTENT_ITEMS).filter((it) => !it.content)
    let ok = 0
    for (const it of targets) {
      if (Date.now() > deadline) break // 总时间软上限,剩余条目直接跳过
      const c = await oneContent(it.url)
      if (c) {
        it.content = c
        ok++
      } else {
        console.error(`warn: content 提取失败(跳过 content): ${it.url}`)
      }
    }
    console.error(`info: content 补全 ok=${probe.filter((p) => p.content).length + ok}/${MAX_CONTENT_ITEMS}`)
  } else if (probeFailed.length > 0) {
    // fetch 分支整体失败(WAF 类)→ chromium --headless=new --dump-dom 渲染兜底。
    // 串行、前 8 条(兜底请求预算:2 失败探针 + 8 渲染 ≤ 10 原文请求,总 ≤13 含列表)。
    console.error('warn: fetch 分支整体失败,启用 chromium --headless=new --dump-dom 兜底')
    const { resolveChromium } = await import('./content.mjs').catch(() => ({ resolveChromium: () => null }))
    const bin = (() => {
      try {
        return resolveChromium()
      } catch {
        return null
      }
    })()
    if (!bin) {
      console.error('warn: 未找到 chromium 二进制,跳过 content 补全')
    } else {
      let n = 0
      for (const it of top.slice(0, MAX_CONTENT_ITEMS)) {
        if (Date.now() > deadline) break
        if (it.content) continue
        n++
        console.error(`info: rendering via chromium ${n}/${MAX_CONTENT_ITEMS}: ${it.url}`)
        const dom = await renderHtml(it.url)
        if (dom) {
          const c = extractContent(dom)
          if (c) {
            it.content = c
          } else {
            console.error(`warn: chromium 渲染成功但提取失败(跳过 content): ${it.url}`)
          }
        } else {
          console.error(`warn: chromium 渲染失败(跳过 content): ${it.url}`)
        }
      }
    }
  }

  console.log(JSON.stringify(top, null, 2))
}

main().catch((e) => {
  console.error(`fail: ${(e as Error).stack ?? e}`)
  process.exit(1)
})
