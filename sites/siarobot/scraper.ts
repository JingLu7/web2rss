#!/usr/bin/env tsx
/**
 * web2rss scraper: siarobot (沈阳新松机器人)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - 配置的入口 https://www.sia.com.cn/ 已失效:443 端口拒绝连接,80 端口 301
 *   跳转到 https://yunfu.a3banks.com/...(该目标域名 DNS 无法解析,不可达)。
 *   判断该域名已停用/转让。
 * - 用户关注的「沈阳新松工业机器人」对应上市公司 沈阳新松机器人自动化股份
 *   有限公司,其现行官网为 https://www.siasun.com/(首页标题与正文均自述
 *   "沈阳新松机器人自动化股份有限公司成立于2000年,国家机器人产业化基地")。
 *   本脚本以 www.siasun.com 为实际抓取源(meta.json 的 url 已同步修正)。
 * - 官网为服务端渲染(静态 HTML 即含完整新闻列表,bsk VOM 与 curl 抓取
 *   内容一致),无列表/分页 JSON API(bsk network 仅见图片/视频/统计脚本)。
 * - 用户关注「工业机器人、视觉引导/具身智能产品发布、行业动态与案例」。
 *   最匹配栏目为 新闻与活动 > 公司新闻 https://www.siasun.com/news1.html
 *   (产品发布、项目交付案例、展会与行业活动动态)。同组另有 项目公告
 *   news2.html、媒体关注 news3.html,默认不抓(新闻页已足够覆盖焦点)。
 * - 列表结构(每页 12 条,分页 ?page=2..50):
 *     <a href="/news-detailNNNN.html" class="imgBox-hover item" ...>
 *       <div class="img">...<img alt="标题">...</div>
 *       <div class="text">
 *         <div class="time">2026-11-20</div>
 *         <div class="title clamp2">标题文字</div>
 *       </div>
 *     </a>
 *   日期只到天,时刻补 0:0:00;链接为站内相对路径,拼绝对地址。
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch + 正则解析(运行期不需要浏览器)。
 *   1) 依次 fetch news1.html?page=1、?page=2(各 12 条,24 条候选);
 *   2) 正则抽取 item 链接/日期/标题,实体反转义、压空白;
 *   3) 相关过滤:丢弃企业文化内部活动(风采大赛/家庭日等)、招聘类、
 *      商城类 —— 与「产品发布/行业动态/案例」无关(宁缺毋滥);
 *      展会前瞻/预告视为行业动态保留;
 *   4) 按 url 去重,输出 JSON 数组到 stdout(最多 20 条)。
 *
 * 产出: 10~20 条 pubDate 形如 "YYYY/M/D H:mm:ss"(时刻 0:0:00),
 *   url 均为 https://www.siasun.com/news-detailNNNN.html 绝对地址。
 * 请求预算: 正常 2 个(2 页),最坏 2 个(不重试轰炸,仅网络异常重试 1 次),
 *   串行,带普通 User-Agent,无并发。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const BASE = 'https://www.siasun.com'
// 公司新闻(主):产品发布/交付案例/行业动态
const LIST_URLS = [
  `${BASE}/news1.html?page=1`,
  `${BASE}/news1.html?page=2`,
]
const TIMEOUT_MS = 25_000
const SOURCE_NAME = '新松机器人 公司新闻 (siasun.com)'

interface Entry {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** 仅用内置 fetch 抓取文本,UTF-8 解码;4xx/5xx 不重试(克制) */
async function fetchText(url: string, attempts = 2): Promise<string | null> {
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'follow',
      })
      if (!res.ok) break
      const buf = Buffer.from(await res.arrayBuffer())
      return buf.toString('utf8')
    } catch {
      if (i + 1 < attempts) await sleep(1000) // 仅网络异常退避重试 1 次
    }
  }
  return null
}

/** 反转义常见 HTML/XML 实体 */
function decodeEntities(s: string): string {
  return s
    .replace(/&ldquo;/g, '\u201c')
    .replace(/&rdquo;/g, '\u201d')
    .replace(/&lsquo;/g, '\u2018')
    .replace(/&rsquo;/g, '\u2019')
    .replace(/&mdash;/g, '\u2014')
    .replace(/&ndash;/g, '\u2013')
    .replace(/&hellip;/g, '\u2026')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      const cp = parseInt(h, 16)
      return Number.isFinite(cp) && cp > 0 ? String.fromCodePoint(cp) : ''
    })
    .replace(/&#(\d+);/g, (_, d) => {
      const cp = parseInt(d, 10)
      return Number.isFinite(cp) && cp > 0 ? String.fromCodePoint(cp) : ''
    })
}

/** 去标签 + 实体反转义 + 压空白 */
function cleanText(raw: string | undefined): string {
  if (!raw) return ''
  return decodeEntities(raw.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim()
}

/** "2026-11-20" → "2026/11/20 0:0:00"(列表日期只到天,时刻补零) */
function dateToCst(s: string | undefined): string | undefined {
  if (!s) return undefined
  const m = s.trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/)
  if (!m) return undefined
  return `${+m[1]}/${+m[2]}/${+m[3]} 0:0:00`
}

/**
 * 相关过滤:用户关注「机器人产业:沈阳新松工业机器人、视觉引导/具身智能
 * 机器人产品发布、行业动态与案例」;排除「广告软文、商城、招聘、灌水」。
 * 公司新闻栏目整体即新松机器人业务新闻(产品发布/交付案例/展会行业活动),
 * 仅对明确无关的内部活动/HR/营销类标题丢弃。
 */
function isRelevant(title: string): boolean {
  const t = title
  // 招聘类
  if (/招聘|诚聘|招贤纳士|校园招聘|社会招聘|加入新松|岗位|应聘/.test(t)) return false
  // 商城/购物类
  if (/商城|购物|电商|购物车/.test(t)) return false
  // 内部文化/团建类(非产品发布、行业动态或案例)
  if (/企业文化.*大赛|风采大赛|家庭日|员工.*活动|志愿者|运动会|年会|颁奖仪式/.test(t)) return false
  return true
}

/** 解析静态列表页:抽取 imgBox-hover item 卡片 */
function parseListPage(html: string): Entry[] {
  const out: Entry[] = []
  const itemRe = /<a href="(\/news-detail\d+\.html)"[^>]*class="[^"]*imgBox-hover[^"]*"[\s\S]*?<\/a>/g
  let m: RegExpExecArray | null
  while ((m = itemRe.exec(html)) !== null) {
    const block = m[0]
    const href = m[1]
    const time = /<div class="time">\s*(\d{4}-\d{2}-\d{2})\s*<\/div>/.exec(block)?.[1]
    // 标题优先取 title clamp2;兜底取 img alt
    let title = cleanText(/<div class="title clamp2">([\s\S]*?)<\/div>/.exec(block)?.[1])
    if (!title) title = cleanText(/<img[^>]+alt="([^"]+)"/.exec(block)?.[1])
    if (!title) continue
    const url = `${BASE}${href.split('?')[0]}`
    const entry: Entry = { title, url, source: SOURCE_NAME }
    const pub = dateToCst(time)
    if (pub) entry.pubDate = pub
    out.push(entry)
  }
  return out
}

async function main(): Promise<void> {
  const raw: Entry[] = []
  let okPages = 0
  for (const u of LIST_URLS) {
    const html = await fetchText(u)
    if (html) {
      okPages++
      raw.push(...parseListPage(html))
    }
    await sleep(600) // 克制:页间轻微停顿
  }

  // 过滤 + 去重
  const seen = new Set<string>()
  const final: Entry[] = []
  for (const e of raw) {
    if (!e.title || !e.url) continue
    if (seen.has(e.url)) continue
    if (!isRelevant(e.title)) continue
    if (!/^https:\/\/www\.siasun\.com\/news-detail\d+\.html$/.test(e.url)) continue
    seen.add(e.url)
    final.push(e)
  }

  process.stdout.write(JSON.stringify(final.slice(0, 20), null, 2) + '\n')
  if (okPages === 0) {
    console.error('scraper: 所有列表页抓取失败(网络不可达?)')
    process.exit(1)
  }
  if (final.length < 5) {
    console.error(`scraper: 过滤后条目不足(${final.length} < 5)`)
    process.exit(1)
  }
}

main().catch((err) => {
  console.error(`scraper error: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
})
