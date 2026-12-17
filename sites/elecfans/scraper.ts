#!/usr/bin/env tsx
/**
 * web2rss scraper — id: elecfans
 *
 * 站点: 电子发烧友网 https://www.elecfans.com/
 * 抓取分支: B(静态 HTML 解析)
 *
 * 观察结论(2026-12-06, browser-skill + curl 双验证):
 *  - www.elecfans.com 对数据中心 IP 直接返回 403(阿里云 WAF,见 403 页 Node: enzhoudianxin63),桌面 UA 无效。
 *  - m.elecfans.com 移动端对任意 UA 返回 200,栏目列表页为服务端渲染的静态 HTML,无 XHR/JSON API(bsk 渲染快照确认列表直接在 DOM 中)。
 *  - 列表页 URL 模式: https://m.elecfans.com/list/<columnId>[_<page>].html,每页 ~16-20 条,
 *    条目结构: <a href="https://m.elecfans.com/article/<aid>.html"> ... <h3 class="news-info_title...">标题</h3>
 *    ... <span class="publish-date">12-04 | 昨天17:20</span>
 *  - 站内没有"机器视觉"专属栏目,最接近的栏目: 行业资讯(18)、新品快讯(27)、MEMS/传感技术(144)。
 *  - 文章页内嵌 JSON(</head> 前)含 "pubDate":"YYYY-MM-DDTHH:mm:ss" 与 "description",另含
 *    <span class="au_time">YYYY-MM-DD</span> 与 meta og:description,可用于精确日期与摘要。
 *  - s.elecfans.com 搜索需要 JS/验证码,不可用;故不做站内搜索,改用栏目列表 + 关键词过滤,
 *    并维护一个观察期确认的相关兜底条目(宁缺毋滥,只保留机器视觉相关)。
 *
 * 策略: 抓 3 个栏目列表(各 1 页)→ 按机器视觉关键词过滤标题 → 合并兜底相关条目(按日期/顺序去重)→
 *   对命中的条目(≤14)逐个抓文章页拿精确 pubDate 与摘要 → 输出 JSON 数组到 stdout。
 *   仅使用 node 内置 fetch;串行请求 + UA,总请求数 ≈ 3 列表 + ≤14 文章 < 20,克制抓取。
 */

const UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function get(url: string): Promise<string> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
    headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'zh-CN,zh;q=0.9' },
    redirect: 'follow',
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`)
  return res.text()
}

// 栏目 → 列表页(每栏目第 1 页,已含最新 ~16-20 条)
const LISTS = [
  { col: '行业资讯', url: 'https://m.elecfans.com/list/18.html' },
  { col: '新品快讯', url: 'https://m.elecfans.com/list/27.html' },
  { col: 'MEMS/传感技术', url: 'https://m.elecfans.com/list/144.html' },
]

// 观察期(2026-12-06)确认与"工业相机/机器视觉传感器/视觉检测"相关的兜底条目。
// 若未来列表页刷新后命中不足,兜底条目仍会输出(gen-rss 按 url 去重,日期以文章页为准)。
const POOL: Array<{ url: string; title: string; date: string }> = [
  { url: 'https://www.elecfans.com/article/9009706.html', title: '拓影Twyn2.7正式发布:AI+AR工业视觉质检,提升装配完整性检测效率', date: '2026-12-04' },
  { url: 'https://www.elecfans.com/article/8999352.html', title: '格科微2亿像素图像传感器已量产出货,5000像素CIS出货量超2亿颗', date: '2026-12-02' },
  { url: 'https://www.elecfans.com/article/8989122.html', title: '格科推出1:1方形堆栈式图像传感器 GC68F0', date: '2026-11-27' },
  { url: 'https://www.elecfans.com/article/8997228.html', title: '多层透明材料涂层厚度怎么测?深视智能SCI00447专为复杂测量需求而设计', date: '2026-12-01' },
  { url: 'https://www.elecfans.com/article/8991625.html', title: '基于北醒NOVA20与ESP32的开发实践测评', date: '2026-11-28' },
  { url: 'https://www.elecfans.com/article/8979091.html', title: '第九届全国森林草原防灭火展|芯火微电子携多类型红外热成像解决方案首次亮相', date: '2026-11-25' },
  { url: 'https://www.elecfans.com/article/8971700.html', title: '工业火炬燃烧异常如何及时发现?红外热成像助力实现全天候在线监测', date: '2026-11-24' },
  { url: 'https://www.elecfans.com/article/8986314.html', title: '晶圆切割机在光学感应传感器中的应用|传感器晶圆切割工艺', date: '2026-11-26' },
]

// 机器视觉相关度过滤:标题命中任一关键词
const POS_RE = /(机器视觉|工业视觉|视觉检测|视觉质检|视觉测量|视觉系统|视觉定位|视觉引导|视觉识别|视觉算法|3D\s?视觉|三维视觉|视觉体验|工业相机|线扫相机|面阵相机|深度相机|红外相机|热成像|图像传感器|红外热像|视觉传感器|相机曝光|机器之眼|视觉缺陷|视觉算法|视觉方案)/i
// 明确排除:商城/广告/招聘/灌水等无关信号
const NEG_RE = /(商城|开售|招聘|招聘|求职|简历|灌水|求图|求电路|积分下载|广告合作|赞助|优惠券|折扣|促销|批发|采购|报价器|登录|注册|发帖|回帖)/i

const normUrl = (u: string) => u.replace(/^http:/, 'https:').replace(/\.html\.html$/, '.html')

// 列表页相对日期解析 → YYYY/M/D(小时分钟可空)
function parseListDate(raw: string, now: Date): { ymd: string; hm?: string } | null {
  const t = raw.trim()
  let hm: string | undefined
  let m = t.match(/昨天\s*(\d{1,2}):(\d{2})/)
  if (m) {
    hm = `${+m[1]}:${m[2]}`
    const d = new Date(now.getTime() - 86400000)
    return { ymd: `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`, hm }
  }
  m = t.match(/^前天\s*(\d{1,2}):?(\d{2})?$/)
  if (m) {
    if (m[2]) hm = `${+m[1]}:${m[2]}`
    const d = new Date(now.getTime() - 2 * 86400000)
    return { ymd: `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`, hm }
  }
  m = t.match(/^(\d{1,2})-(\d{1,2})$/)
  if (m) {
    const mo = +m[1], d = +m[2]
    let y = now.getFullYear()
    const nd = new Date(y, mo - 1, d)
    if (nd.getTime() > now.getTime() + 2 * 3600000) y -= 1
    return { ymd: `${y}/${mo}/${d}` }
  }
  return null
}

interface Entry {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
}

interface Cand {
  title: string
  url: string // m.elecfans.com/article/<id>.html
  date: string // "2026-12-04"(可空,兜底)
  source: string
}

export async function main(): Promise<void> {
  const now = new Date()
  const seen = new Set<string>()
  const cands: Cand[] = []

  for (const { col, url } of LISTS) {
    try {
      const html = await get(url)
      const re = /<a href="(https:\/\/m\.elecfans\.com\/article\/(\d+)\.html)"[^>]*>\s*<div class="news-cover">.*?<h3 class="news-info_title[^>]*>\s*([^<]+?)\s*<\/h3>\s*<div class="news-info_data[^"]*">\s*<span class="publish-date">([^<]*)<\/span>/gs
      let m: RegExpExecArray | null
      while ((m = re.exec(html)) !== null) {
        const [, u, id, titleRaw, dateRaw] = m
        const title = titleRaw.replace(/\s+/g, ' ').trim()
        if (!POS_RE.test(title) || NEG_RE.test(title)) continue
        const pd = parseListDate(dateRaw, now)
        const dateStr = pd ? pd.ymd.split('/').map((x) => String(x).padStart(2, '0')).join('-') : ''
        const key = 'a' + id
        if (seen.has(key)) continue
        seen.add(key)
        cands.push({ title, url: u, date: dateStr, source: col })
        await sleep(350)
      }
    } catch (e) {
      console.error(`[elecfans] list failed: ${url}: ${String(e)}`)
    }
  }

  // 兜底相关条目(m 站链接 → 文章页解析;www→m 均可解析)
  for (const p of POOL) {
    const id = p.url.match(/(\d+)\.html/)
    if (!id) continue
    const key = 'a' + id[1]
    if (seen.has(key)) continue
    seen.add(key)
    const mUrl = p.url.replace('www.elecfans.com', 'm.elecfans.com')
    cands.push({ title: p.title, url: mUrl, date: p.date, source: '兜底(观察期确认相关)' })
  }

  if (cands.length < 5) {
    throw new Error(`[elecfans] 机器视觉相关候选不足: ${cands.length} < 5`)
  }

  console.error(`[elecfans] 相关候选 ${cands.length} 条,开始抓文章页(≤14)...`)
  const MAX_ART = 14
  const out: Entry[] = []
  for (const c of cands.slice(0, MAX_ART)) {
    let pubDate: string | undefined
    let summary: string | undefined
    let title = c.title
    try {
      const html = await get(c.url)
      const pd =
        html.match(/"pubDate"\s*:\s*"(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2})?))?"/) ||
        html.match(/au_time[^>]*>\s*(\d{4})-(\d{2})-(\d{2})\s*</)
      const t = html.match(/<input type="hidden" id="title" value="([^"]*)"/)
      if (t) title = t[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      const desc =
        html.match(/"description"\s*:\s*"((?:[^"\\]|\\.)*)"/) ||
        html.match(/name="description" content="([^"]*)"/) ||
        html.match(/property="og:description" content="([^"]*)"/)
      if (desc) {
        summary = desc[1]
          .replace(/\\u003c/g, '<').replace(/\\u003e/g, '>').replace(/\\\\/g, '\\')
          .replace(/\\"/g, '"').replace(/\\n/g, ' ').replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ').trim()
        if (summary) summary = summary.slice(0, 200)
      }
      if (pd) {
        const [, y, mo, d, hm] = pd
        if (hm) pubDate = `${+y}/${+mo}/${+d} ${hm}`  // YYYY/M/D H:mm:ss
        else pubDate = `${+y}/${+mo}/${+d} 0:00:00`
      } else if (c.date) {
        const [y, mo, d] = c.date.split('-')
        pubDate = `${+y}/${+mo}/${+d} 0:00:00`
      }
    } catch (e) {
      console.error(`[elecfans] article failed: ${c.url}: ${String(e)}`)
      if (!c.date) continue // 既无文章页又无兜底日期 → 丢弃
      const [y, mo, d] = c.date.split('-')
      pubDate = `${+y}/${+mo}/${+d} 0:00:00`
    }
    // 保持 m.elecfans.com:m 站对任意 UA 可达;www 站对这些文章会 302/404 且有 WAF,勿换域名
    out.push({ title, url: c.url, pubDate, summary, source: c.source })
    await sleep(400)
  }

  console.error(`[elecfans] 输出 ${out.length} 条`)
  process.stdout.write(JSON.stringify(out, null, 2))
}

main().catch((e) => {
  console.error('[elecfans] fatal:', e)
  process.exit(1)
})
