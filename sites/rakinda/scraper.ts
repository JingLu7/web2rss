#!/usr/bin/env tsx
/**
 * web2rss scraper: rakinda (苏州远景达 rakindaaidc.cn)
 * 入口: https://www.rakindaaidc.cn/
 * 列表页: https://www.rakindaaidc.cn/xingy/ (新闻动态 > 行业资讯, 共 901 条 / 91 页)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器):
 * - rakindaaidc.cn 为苏州远景达(条码扫描枪/手持终端PDA/扫码模块/工业读码器
 *   经销商)的 CI 框架企业站,服务端渲染;主导航(条码扫描器/手持终端/扫描
 *   模块/条码打印机/读码方案/标签耗材/RFID设备)均为产品「商城」栏目,
 *   一律不用;站内无招聘/论坛/灌水板块。
 * - 与关注「读码OCR:条码扫描/二维码识别设备与仓储物流应用」最匹配的栏目
 *   是「新闻动态 > 行业资讯」(/xingy/):读码/扫码设备在制造、仓储、物流、
 *   医药、零售等场景的行业应用文章,每页 10 条,分页为静态链接
 *   /xingy/list_167_N.html(共 91 页)。
 * - bsk network 面板仅静态资源与百度统计/客服跟踪请求,列表与分页均不
 *   走 XHR/JSON API;get-html 与 node fetch 返回一致(静态 HTML 即含完整
 *   列表),无需浏览器渲染。
 * - 列表结构: 每条为 <li>,含
 *     <h4><a target="_blank" title="<标题>" href="<绝对URL>" >标题</a></h4>
 *     <p class="spc">摘要…</p>
 *     <p class="info"> <span>YYYY-MM-DD</span> …(访问量的 ajax 计数,不用)
 *   注意: 部分页的 <a> 关闭前有空白(如 `href="..." >`),正则必须容忍。
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch + 正则解析(运行期不需要浏览器)。
 *   1) 串行 fetch 行业资讯 P1–P3(每页 10 条,共 30 条候选,按 url 去重);
 *   2) 黑名单丢弃明显不相关/广告软文类标题(产品推销"利器"、采购/价格/
 *      促销、招聘等)——「宁缺毋滥」;
 *   3) pubDate 取列表内 YYYY-MM-DD(站点无时刻,输出为 YYYY/M/D);
 *   4) 输出 JSON 数组到 stdout。
 *
 * 产出: 约 27–30 条(满足 ≥5 条),url 均为 https 绝对地址。
 * 请求预算: 3 个列表页,串行,间隔 400ms,带普通 User-Agent。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

const BASE = 'https://www.rakindaaidc.cn'
const LIST_PAGES = [
  `${BASE}/xingy/`,
  `${BASE}/xingy/list_167_2.html`,
  `${BASE}/xingy/list_167_3.html`,
]
const TIMEOUT_MS = 15_000
const SLEEP_MS = 400 // 串行请求间的克制间隔
const SOURCE = '苏州远景达 rakindaaidc.cn'

// 广告软文/推销/招聘/不相关 标题黑名单(宁缺毋滥)
const BLACKLIST_RE =
  /采购|进货|价格|多少钱|报价|优惠|促销|折扣|秒杀|现货|发货|代理|经销商|招商|诚聘|招聘|广告|软文|利器|热销|爆款|推荐(?!码)|选型|对比|测评|采购/

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** 仅用内置 fetch 抓取页面,返回文本;失败返回 null(克制:最多重试 1 次) */
async function fetchText(url: string, attempts = 2): Promise<string | null> {
  for (let i = 0; i < attempts; i++) {
    try {
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, Accept: 'text/html,*/*' },
        signal: ctrl.signal,
      })
      clearTimeout(timer)
      if (!res.ok) return null
      return await res.text()
    } catch {
      if (i < attempts - 1) await sleep(SLEEP_MS)
    }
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

const TAG_RE = /<[^>]+>/g
const WHITESPACE_RE = /\s+/g
const clean = (s: string) => s.replace(TAG_RE, '').replace(WHITESPACE_RE, ' ').trim()

/** 解析列表页: 每条 <li> 内的 <h4><a> + p.spc 摘要 + p.info 日期 */
function parseListPage(html: string): Entry[] {
  const re =
    /<h4><a\s+target="_blank"\s+title="([^"]+)"\s+href="([^"]+)"\s*>([^<]*)<\/a><\/h4>\s*<p class="spc">([\s\S]*?)<\/p>\s*<p class="info">\s*<span>(\d{4}-\d{2}-\d{2})<\/span>/g
  const out: Entry[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(html))) {
    const titleRaw = m[1]
    const urlRaw = m[2]
    const summaryRaw = m[4]
    const dateRaw = m[5]
    const title = clean(titleRaw) || clean(m[3])
    if (!title) continue
    const url = new URL(urlRaw, BASE).href
    const [y, mo, d] = dateRaw.split('-')
    out.push({
      title,
      url,
      pubDate: `${+y}/${+mo}/${+d}`,
      summary: clean(summaryRaw).slice(0, 400),
      source: SOURCE,
    })
  }
  return out
}

async function main(): Promise<void> {
  const all: Entry[] = []
  const seen = new Set<string>()
  for (const pageUrl of LIST_PAGES) {
    const html = await fetchText(pageUrl)
    if (!html) {
      console.error(`rakinda: 列表页抓取失败: ${pageUrl}`)
      continue
    }
    for (const e of parseListPage(html)) {
      if (seen.has(e.url)) continue
      if (BLACKLIST_RE.test(e.title)) continue
      seen.add(e.url)
      all.push(e)
    }
    await sleep(SLEEP_MS)
  }
  if (all.length < 5) {
    console.error(`rakinda: 有效条目不足 5 条(仅 ${all.length}),退出`)
    process.exit(1)
  }
  process.stdout.write(JSON.stringify(all, null, 2))
}

main().catch((e) => {
  console.error('rakinda: 抓取异常', e)
  process.exit(1)
})
