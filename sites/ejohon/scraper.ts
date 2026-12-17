#!/usr/bin/env tsx
/**
 * 站点: 英聚恒科技 https://www.ejohon.com/
 * 关注: 读码OCR:工业读码解决方案与机器视觉产品动态
 * 排除: 广告软文、商城、招聘、灌水
 *
 * 抓取分支: B —— 静态 HTML 含列表(服务端渲染, 非 JS 渲染, 无 XHR/JSON API)
 * 观察记录:
 *  - 站点为传统企业站(php 渲染), 浏览器中列表已在静态 HTML 内, fetch 直接可取。
 *  - 列表页: https://www.ejohon.com/news/class/122/ (新闻中心, 站点唯一新闻/动态栏目)
 *  - 列表项结构:
 *      <li>
 *      <a href="/news/html/?3454.html" target="_self">
 *      <p>2026广东大视野多码同读设备哪家靠谱？专业方案解析</p>
 *      <span>2026-12-04</span>
 *      </a>
 *      </li>
 *  - 分页: 同 URL 加 ?page=2&key= (每页 15 条, 约 6 页)
 *  - 新闻中心为扁平列表, 混有漏气检测/贴标机等非读码主题 → 按标题关键词过滤;
 *    站点无独立商城/招聘栏目, 仍保留排除词兜底。
 *  - 列表页提供 YYYY-MM-DD 日期(无时分), pubDate 输出 "YYYY/M/D 00:00:00"。
 *
 * 运行: 仅 Node 内置 fetch; 顺序抓取前 3 页(共 3 个请求), 带正常 UA, 页间小延时。
 * 输出: stdout JSON 数组 [{title,url,pubDate,summary?,source?}]
 */

const BASE = 'https://www.ejohon.com'
const LIST_URL = `${BASE}/news/class/122/`
const PAGES = 3 // 抓取前 3 页 (45 条候选)

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0 Safari/537.36'

// 关注: 读码/OCR/条码/工业读码方案/机器视觉产品动态
const RELEVANT = /(读码|读码器|扫码|打码|条码|多码|大视野|追溯|OCR|ocr|视觉检测|视觉设备|机器视觉)/

// 排除: 广告软文、商城、招聘、灌水 (兜底; 新闻中心中无这些栏目)
const EXCLUDED = /(商城|招聘|招贤纳士|灌水|广告|促销|折扣|优惠|活动报名|展会赞助)/

// 注: 列表混有非读码专题(食品漏气/气密检测、贴标机、套膜机、纯称重),
//     它们不含 RELEVANT 关键词, 会在下面自然被丢弃; 此处不另设规则, 避免误杀。

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function fetchPage(n: number): Promise<string> {
  const url = n <= 1 ? LIST_URL : `${LIST_URL}?page=${n}&key=`
  const res = await fetch(url, {
    signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
    headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' },
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`)
  return res.text()
}

// 日期 "2026-12-04" → "2026/12/4 00:00:00" (列表页无时分, 记 00:00:00)
function toPubDate(d: string): string | undefined {
  const m = d.trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/)
  if (!m) return undefined
  const [, y, mo, dd, h = '00', mi = '00', se = '00'] = m
  return `${+y}/${+mo}/${+dd} ${h.padStart(2, '0')}:${mi.padStart(2, '0')}:${se.padStart(2, '0')}`
}

interface Entry {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
}

async function main() {
  const entries: Entry[] = []
  const seen = new Set<string>()

  for (let page = 1; page <= PAGES; page++) {
    let html: string
    try {
      html = await fetchPage(page)
    } catch (e) {
      console.error(`[ejohon] 抓取第 ${page} 页失败: ${(e as Error).message}`)
      break // 首页失败则终止; 后续页失败保留已抓结果
    }

    const re = /<a\s+href="([^"]*?\/news\/html\/\?\d+\.html)"[^>]*>\s*<p>([\s\S]*?)<\/p>\s*<span>([\s\S]*?)<\/span>/g
    let m: RegExpExecArray | null
    while ((m = re.exec(html)) !== null) {
      const href = m[1]
      const title = m[2].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
      const rawDate = m[3].replace(/<[^>]+>/g, '').trim()
      if (!title) continue

      const url = href.startsWith('http') ? href : `${BASE}${href}`
      if (seen.has(url)) continue
      seen.add(url)

      // 相关性过滤: 宁缺毋滥
      if (EXCLUDED.test(title)) continue
      if (!RELEVANT.test(title)) continue

      entries.push({
        title,
        url,
        pubDate: toPubDate(rawDate),
        source: '英聚恒科技 - 新闻中心 (ejohon.com)',
      })
    }

    if (page < PAGES) await sleep(600) // 克制: 顺序+延时
  }

  // 去重后按发布日期倒序(新在前); 无日期者排最后
  const stamp = (e: Entry) => (e.pubDate ? Date.parse(e.pubDate.replace(/\//g, '-')) : 0)
  entries.sort((a, b) => stamp(b) - stamp(a))

  if (entries.length === 0) {
    console.error('[ejohon] 过滤后无相关条目, 退出')
    process.exit(1)
  }

  process.stdout.write(JSON.stringify(entries, null, 2) + '\n')
}

main()
