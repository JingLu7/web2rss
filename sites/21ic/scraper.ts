#!/usr/bin/env tsx
/**
 * web2rss scraper: 21ic (21IC电子网 - 电子工程师门户, 半导体/IC 方向)
 * 入口: https://www.21ic.com/
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器):
 * - 站点为传统 SSR 门户, 首页/频道列表页静态 HTML 即含完整列表(实测
 *   get-html 直接拿到全量条目, 非 JS 渲染)。
 * - 列表/分页不走 JSON API: 浏览器 network 面板中仅有 GA/百度统计/广告
 *   埋点请求, 无任何列表类 XHR; 分页为纯 HTML 翻页
 *   (/changshang/N.html, /app/N.html, /inf/N.html)。
 * - 栏目结构(顶栏「阅读/新基建」频道下的文章库, 文章 URL 统一为 /a/<id>.html):
 *     /inf/          新基建-最新   (含 产业动态/技术新品/应用文章 等 tab)
 *     /inf/news/     产业动态      (近期更新稀疏: 头部 2 条 2026, 其余 2023)
 *     /changshang/   厂商动态      (每日更新, 半导体产业新闻/厂商发布为主)
 *     /app           应用          (IC设计与电子应用教程, 每日更新)
 *   每条条目结构固定:
 *     <li><h3><a href="/a/<id>.html" title="标题">…</a></h3>
 *     <p class="text-description">摘要…</p>
 *     <div class="release-time">YYYY-MM-DD</div>
 *   不使用(与用户「广告软文、商城、招聘、灌水」对应):
 *     bbs.21ic.com(论坛灌水/技术交流灌水)、dl.21ic.com(资源/下载/外包)、
 *     project.21ic.com(项目外包)、live.21ic.com(直播)、huodong(活动)、
 *     edu/open(课程)、pay.21ic.com(钱包/商城)、各厂商微站(ablic/toshiba/
 *     microchip/stm32 等, 多为厂商软文/广告位)。
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch + 正则解析(运行期不需要浏览器)。
 *   1) 串行抓取 5 个列表页(普通 UA, Referer 带首页, 间隔 600ms, 各重试 1 次):
 *        - /changshang/ + /changshang/2.html  产业动态(半导体行业新闻/厂商发布)
 *        - /app/ + /app/2.html                IC设计与应用教程实践
 *        - /inf/                              新基建最新(半导体产业新闻补充)
 *   2) 按 <li> 切块, 仅解析含 href="/a/<id>.html" 的块:
 *        标题=href+title, 摘要=text-description, 日期=release-time(YYYY-MM-DD);
 *      URL 补全为 https://www.21ic.com 绝对地址。
 *   3) 内容过滤(宁缺毋滥, 仅保留芯片/半导体相关):
 *      - 正向词: 芯片/半导体/晶圆/封测/封装/光刻/制程/代工/MCU/FPGA/ASIC/
 *        SoC/处理器/存储器/SiC/GaN/EDA/集邦TrendForce/台积电等及
 *        头部半导体厂商名(命中任一才保留);
 *      - 排除词: 招聘/求职/商城/外包/论坛灌水/抽奖/直播/资料下载类丢弃。
 *   4) 按 url 去重, 按日期倒序输出。
 *
 * 产出: ≥5 条(实测约 8~15 条), pubDate 解析为 "YYYY/M/D H:mm:ss"(列表仅
 *   有日期, 时间取 0:00:00; 解析不出则缺省), source 固定「21IC电子网」。
 * 请求预算: 5 页 × (最多 2 次) = 上限 10, 实际 ~5~7, 串行 + 600ms 间隔。
 */

// 原文正文提取辅助模块(同目录): 为列表前 8 条抓原文全文(纯文本),
// 串行、单条 15s 超时、间隔 ≥500ms、全站原文请求 ≤10;单条失败跳过,
// 绝不抛错影响整站。只改输出条目对象,新增可缺省字段 content。
// @ts-ignore -- 无类型声明的 .mjs 辅助模块
import { fillTopContents } from './content.mjs'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const BASE = 'https://www.21ic.com'
const REFERER = 'https://www.21ic.com/'
const TIMEOUT_MS = 20_000
const PAGE_DELAY_MS = 600

/** 相关列表页: [URL, 来源标签] */
const PAGES: Array<[string, string]> = [
  [`${BASE}/changshang/`, '厂商动态'],
  [`${BASE}/changshang/2.html`, '厂商动态'],
  [`${BASE}/changshang/3.html`, '厂商动态'],
  [`${BASE}/app/`, '应用/IC设计'],
  [`${BASE}/app/2.html`, '应用/IC设计'],
  [`${BASE}/inf/`, '新基建'],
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

/** 正向: 芯片/半导体/IC 设计与封测制造 相关词(含头部半导体厂商名, 厂商发布即行业动态) */
const RE_POSITIVE =
  /(芯片|半导体|晶圆|封测|封装|光刻|制程|制造工艺|晶圆代工|存储器|存储芯片|(?<![A-Za-z])MCU(?![A-Za-z])|(?<![A-Za-z])FPGA(?![A-Za-z])|(?<![A-Za-z])ASIC(?![A-Za-z])|(?<![A-Za-z])SoC(?![A-Za-z])|IP ?核|数字电路|Verilog|VHDL|GPU|(?<![A-Za-z])CPU(?![A-Za-z])|(?<![A-Za-z])SiC(?![A-Za-z])|(?<![A-Za-z])GaN(?![A-Za-z])|IGBT|功率器件|模拟芯片|(?<![A-Za-z])EDA(?![A-Za-z])|集邦|TrendForce|台积电|TSMC|中芯|SMIC|华虹|长电|通富微电|长鑫|北方华创|海光|寒武纪|兆易|纳芯微|士兰|复旦微|威世|Vishay|迈来芯|Melexis|艾迈斯|司朗|安森美|应用材料|意法|(?<![A-Za-z])NXP(?![A-Za-z])|瑞萨|恩智浦|英飞凌|Infineon|德州仪器|(?<![A-Za-z])ADI(?![A-Za-z])|亚德诺|海力士|美光|(?<![A-Za-z])Arm(?![A-Za-z])|英特尔|(?<![A-Za-z])AMD(?![A-Za-z])|高通|联发科|地平线|东芝|闻泰|斯达半导体)/

/** 排除: 用户不关注的 招聘/商城/论坛灌水/外包/推销 类 */
const RE_NEGATIVE =
  /(招聘|招贤纳士|校招|社招|岗位|简历|诚聘|求职|商城|购物车|优惠券|抽奖|红包|直播|项目外包|外包预算|资料下载|资源下载|免费领|公开课|视频教程|现货供应)/

interface RawEntry {
  title: string
  url: string
  summary: string
  dateRaw?: string
  pubDate?: string
}

/** 列表日期 YYYY-MM-DD → "YYYY/M/D H:mm:ss"(时间未知取 00:00:00) */
function parseDate(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(raw.trim())
  if (!m) return undefined
  return `${+m[1]}/${+m[2]}/${+m[3]} 0:00:00`
}

/** 解析列表页 HTML 中 newitem 区块的 <li> 条目 */
function parseList(html: string): RawEntry[] {
  const out: RawEntry[] = []
  // 限定在主列表容器内, 避开侧栏
  const container = /<div class="newitem revision2020">([\s\S]*?)<div class="page"/.exec(html)
  const scope = container ? container[1] : html
  const chunks = scope.split(/<li>/).slice(1)
  for (const c of chunks) {
    const hrefRe = /\bhref="(\/a\/\d+\.html)"/.exec(c)
    if (!hrefRe) continue
    const rawHref = hrefRe[1]
    // 取标题链接上的 title 属性(该站内 title 属性不含裸双引号)
    const titleTag = /<a\b[^>]*?\bhref="\/a\/\d+\.html"[^>]*>/.exec(c)
    const titleAttr = titleTag ? /\btitle="([^"]*)"/.exec(titleTag[0]) : null
    const title = clean(titleAttr ? titleAttr[1] : '')
    if (!title || title.length < 4) continue
    const sm = /<p class="text-description">([\s\S]*?)<\/p>/.exec(c)
    const summary = sm ? clean(sm[1]).slice(0, 300) : ''
    const dm = /<div class="release-time">(\d{4}-\d{2}-\d{2})<\/div>/.exec(c)
    const dateRaw = dm ? dm[1] : undefined
    out.push({
      title,
      url: BASE + rawHref,
      summary,
      dateRaw,
      pubDate: parseDate(dateRaw),
    })
  }
  return out
}

/** 内容过滤: 命中排除词丢弃; 未命中芯片/半导体正向词也丢弃(宁缺毋滥) */
function isRelevant(e: RawEntry): boolean {
  const text = `${e.title} ${e.summary}`
  if (RE_NEGATIVE.test(text)) return false
  return RE_POSITIVE.test(text)
}

async function fetchPage(url: string): Promise<string | null> {
  for (let i = 0; i < 2; i++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          Referer: REFERER,
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'follow',
      })
      if (!res.ok) {
        if (i + 1 < 2) {
          await sleep(2000)
          continue
        }
        console.error(`[21ic] HTTP ${res.status}: ${url}`)
        return null
      }
      return await res.text()
    } catch (e) {
      console.error(`[21ic] fetch 异常 (${i + 1}/2): ${url}: ${e instanceof Error ? e.message : String(e)}`)
      if (i + 1 < 2) await sleep(2000)
    }
  }
  return null
}

async function main(): Promise<void> {
  const raw: RawEntry[] = []
  for (let i = 0; i < PAGES.length; i++) {
    const [url, label] = PAGES[i]
    const html = await fetchPage(url)
    if (html) {
      const es = parseList(html)
      raw.push(...es)
      console.error(`[21ic] [${label}] ${url} → ${es.length} 条`)
    } else {
      console.error(`[21ic] [${label}] 抓取失败: ${url}`)
    }
    if (i + 1 < PAGES.length) await sleep(PAGE_DELAY_MS)
  }

  const seen = new Set<string>()
  const entries: RawEntry[] = []
  let dropped = 0
  for (const e of raw) {
    if (seen.has(e.url)) continue
    seen.add(e.url)
    if (!isRelevant(e)) {
      dropped++
      continue
    }
    entries.push(e)
  }

  if (entries.length < 5) {
    console.error(`[21ic] 有效条目不足 (${entries.length} < 5, 共抓 ${raw.length} 条, 过滤丢弃 ${dropped})`)
    for (const e of raw.slice(0, 10)) console.error(`  丢弃样例: ${e.title}`)
    process.exit(1)
  }

  // 按日期倒序(缺日期的排最后)
  const tval = (s?: string) => {
    const m = /^(\d{4})\/(\d{1,2})\/(\d{1,2})/.exec(s ?? '')
    return m ? new Date(+m[1], +m[2] - 1, +m[3]).getTime() : 0
  }
  entries.sort((a, b) => tval(b.pubDate) - tval(a.pubDate))

  const result = entries.map((e) => ({
    title: e.title,
    url: e.url,
    ...(e.pubDate ? { pubDate: e.pubDate } : {}),
    ...(e.summary ? { summary: e.summary } : {}),
    source: '21IC电子网',
  }))

  console.error(`[21ic] 过滤后保留 ${result.length} 条 (抓取 ${raw.length}, 去重后过滤丢弃 ${dropped})`)

  // 仅为列表前 8 条抓原文全文(content 字段);串行、间隔 ≥500ms、单条失败跳过,
  // 整体包在 try/catch 中,绝不让正文抓取失败拖垮整站。绝不抓第 9 条及以后。
  try {
    await fillTopContents(result)
  } catch (e) {
    console.error(`[21ic] 正文抓取整体失败(忽略, 继续输出条目): ${e instanceof Error ? e.message : String(e)}`)
  }

  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
}

// 仅使用 Node 内置 fetch, 无第三方依赖
main().catch((e: unknown) => {
  console.error('[21ic] 抓取异常:', e instanceof Error ? e.message : String(e))
  process.exit(1)
})
