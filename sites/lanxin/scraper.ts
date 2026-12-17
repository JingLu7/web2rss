#!/usr/bin/env tsx
/**
 * web2rss scraper: lanxin (蓝芯机器人官网 - 物流仓储/机器人视觉方向)
 * 入口: https://www.lanxincn.com/
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器):
 * - 纯 PHP 静态站点, 非 JS 渲染: curl 直接 GET 即返回完整列表 HTML
 *   (bsk get-html 与 curl 结果一致), 列表不走 XHR/JSON API
 *   (network 面板仅有百度统计/客服/媒体请求)。
 * - 唯一新闻板块为「关于我们 → 公司新闻」(/news.html, 共 43 页, 每页 6 条):
 *   <ul class="ul news_ul" id="newsul"> 下每个
 *     <li><a href="news_cont_<id>.html" title="标题">
 *       <div class="time"><span>YYYY年MM月DD日</span>
 *       <div class="t1 ...">标题…</div>
 *       <div class="t2 f_16 t_line2">摘要…</div>
 *   分页为纯 HTML: news.html?page=2#d1 (另有 ?year=YYYY 年份筛选, 未用)。
 *   正文页 URL 形如 /news_cont_612.html, 均为站内文章。
 * - 该站无商城/论坛板块;「加入我们」指向外部招聘站 lanxincn.zhiye.com
 *   (不在本域内, 不抓); 售前咨询浮层 53kf/百度爱番番 忽略。
 *   公司新闻中偶有纯公司文化宣传稿, 用关键词过滤丢弃(宁缺毋滥)。
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch + 正则解析(运行期不需要浏览器)。
 *   1) 串行抓取 news.html 前 3 页(page=1,2,3), 普通 UA + 首页 Referer,
 *      页间 800ms 间隔, 每页失败重试 1 次。
 *   2) 按 href="news_cont_<id>.html" 锚点切块, 解析 标题(title 属性)/
 *      日期(YYYY年MM月DD日)/摘要(t2 文本), href 补全为绝对地址。
 *   3) 内容过滤(仅保留机器人视觉导航/物流AGV相关):
 *      - 正向词: 机器人/AGV/AMR/物流/仓储/导航/视觉/3D/dToF/传感器/搬运/
 *        叉取/无人/自动/智能/产业/展会/新品/供应链/人形/软件平台等, 命中任一保留;
 *      - 排除词: 招聘/应聘/校招/获奖/表彰/融资/股价/年会/团建/生日/节日
 *        等公司文化类丢弃(命中排除则直接丢弃)。
 *   4) 按 url 去重, 按日期倒序输出。
 *
 * 产出: ≥5 条(实测 3 页约 15~18 条, 过滤后 ≥5), pubDate 解析为
 *   "YYYY/M/D 0:00:00"(列表仅日期, 时间取 0; 解析不出则缺省),
 *   source 固定「蓝芯机器人官网」。
 * 请求预算: 3 页 × (最多 2 次) = 上限 6, 实际 ~3, 串行 + 800ms 间隔。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const BASE = 'https://www.lanxincn.com'
const REFERER = 'https://www.lanxincn.com/'
const TIMEOUT_MS = 20_000
const PAGE_DELAY_MS = 800
const SOURCE = '蓝芯机器人官网'

/** 正向相关词: 机器人视觉导航 / 物流AGV 行业信息 */
const POSITIVE =
  /机器人|AGV|AMR|物流|仓储|导航|视觉|dToF|3D|传感器|深度|搬运|叉取|无人|自动|智能|产业|展会|新品|供应链|人形|软件|调度|抓取|避障|对接|潜伏|移载|叉车|托盘|码垛|拣选/i
/** 排除词: 招聘/奖项/融资/纯公司文化类 */
const NEGATIVE =
  /招聘|应聘|校招|社招|求职|入职|薪酬|获奖|表彰|颁奖|融资|估值|股价|上市|年会|团建|生日|节日|祝福|捐赠|公益/i

interface Entry {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
}

/** 解码 HTML 实体(列表内容中无 &quot; 等复杂情况, 基础解码即可) */
function decode(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&amp;/g, '&')
}

/** 去标签 + 压缩空白 */
function text(s: string): string {
  return decode(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
}

async function fetchHtml(url: string): Promise<string> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, Referer: REFERER, Accept: 'text/html' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'follow',
      })
      if (res.ok) {
        const html = await res.text()
        if (html.length > 2000) return html
      }
    } catch {
      /* retry */
    }
    if (attempt === 0) await sleep(PAGE_DELAY_MS)
  }
  throw new Error(`fetch failed: ${url}`)
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function parseDate(raw: string): string | undefined {
  const m = String(raw).match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/)
  if (!m) return undefined
  return `${+m[1]}/${+m[2]}/${+m[3]} 0:00:00`
}

function parsePage(html: string): Entry[] {
  // 按列表项锚点切块: <a href="news_cont_<id>.html" ...>...</a>
  const re = /<a\s+href="(?:https?:\/\/www\.lanxincn\.com\/)?(news_cont_\d+\.html)"[^>]*\btitle="([^"]*)"[^>]*>([\s\S]*?)(?=^<a\s+href="(?:https?:\/\/www\.lanxincn\.com\/)?news_cont_\d+\.html"|<\/li>)/gm
  const out: Entry[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(html))) {
    const [, href, titleRaw, block] = m
    const title = text(titleRaw)
    if (!title) continue
    const dateM = block.match(/>(\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日)</)
    const t2 = block.match(/class="t2[^"]*">([\s\S]*?)<\/div>/)
    const summary = (t2 ? text(t2[1]) : '').slice(0, 300)
    out.push({
      title,
      url: `${BASE}/${href}`,
      pubDate: parseDate(dateM ? dateM[1] : ''),
      summary: summary || undefined,
      source: SOURCE,
    })
  }
  return out
}

function filter(entries: Entry[]): Entry[] {
  const seen = new Set<string>()
  const kept: Entry[] = []
  for (const e of entries) {
    if (seen.has(e.url)) continue
    seen.add(e.url)
    const hay = `${e.title} ${e.summary ?? ''}`
    if (NEGATIVE.test(hay)) continue
    if (!POSITIVE.test(hay)) continue
    kept.push(e)
  }
  return kept
}

async function main(): Promise<void> {
  const entries: Entry[] = []
  for (let page = 1; page <= 3; page++) {
    const url = page === 1 ? `${BASE}/news.html` : `${BASE}/news.html?page=${page}`
    try {
      const html = await fetchHtml(url)
      entries.push(...parsePage(html))
    } catch (e) {
      console.error(`[warn] page ${page}: ${(e as Error).message}`)
    }
    if (page < 3) await sleep(PAGE_DELAY_MS)
  }
  const toTs = (s?: string): number => {
    if (!s) return 0
    const m = s.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2}) (\d{1,2}):(\d{1,2}):(\d{1,2})$/)
    return m
      ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])
      : 0
  }
  const result = filter(entries).sort((a, b) => toTs(b.pubDate) - toTs(a.pubDate))
  console.log(JSON.stringify(result, null, 2))
}

main().catch((e) => {
  console.error('scraper error:', e)
  process.exit(1)
})
