#!/usr/bin/env tsx
/**
 * web2rss scraper: numethod (余姚利帅机器视觉科技有限公司, https://www.numethod.com.cn/)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器观察):
 * - jQuery 传统模板站(HWAQ 类 CMS),无前端框架、无 JS 渲染:列表页静态 HTML
 *   即完整内容(bsk snapshot 与 curl 静态返回一致),列表/分页不走 XHR/JSON API
 *   (bsk network 仅有图片/字体/matomo 统计等,无数据接口)。
 * - 栏目定位:「新闻中心」(/news/) 下三个子 tab —— 公司资讯(/news/company-news/)、
 *   行业资讯(/news/industry-news/)、常见问题(/news/chang-jian-wen-ti/)。
 *   主索引 /news/ 已聚合全部内容(84 条,2021-10-17 ~ 2022-04-29,共 14 页,
 *   每页 6 条;/news/page/15/ 返回 200 但列表为空,即末页为 /news/page/14/)。
 *   用户关注「机器视觉光源:利帅光源/视觉照明产品发布、行业动态(光源方向)」。
 *   本站全站内容即机器视觉光源(平面/条形/环形/同轴/全光谱等)行业动态与市场
 *   分析,与关注方向直接匹配;站面无商城/招聘/论坛板块,公司资讯仅 3 条
 *   (放假通知/搬迁通知/市场分析),按标题关键词做防御性过滤即可(宁缺毋滥)。
 * - 列表条目结构(静态 HTML):
 *     <div class="news-list"> <ul class="grid-box three">
 *       <li class="column"> <div class="box">
 *         <a href="/news/<slug>.html" class="img-box">...</a>
 *         <div class="content">
 *           <time>YYYY-MM-DD</time>
 *           <h3><a href="/news/<slug>.html">标题</a></h3>
 *           <p>摘要…</p>
 *   详情页确认 <h6>发布时间:<em>YYYY-MM-DD</em></h6>,仅有日期无时分,
 *   pubDate 补齐 00:00:00。
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch 列表页 + DOM/正则解析。
 *   取前 2 页(12 条)/news/ 索引(覆盖 2022-02-11 ~ 2022-04-29 最新内容),
 *   关键词保留 + 负面词丢弃,仅输出与机器视觉光源/视觉照明行业相关的内容。
 *   只用 node 内置模块(globalThis.fetch),总请求数 2。
 *
 * 运行方式: npx tsx sites/numethod/scraper.ts  (stdout = JSON 数组)
 */

const BASE = 'https://www.numethod.com.cn'
const SOURCE = '余姚利帅机器视觉 · 新闻中心(机器视觉光源)'
const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const LIST_URLS = [`${BASE}/news/`, `${BASE}/news/page/2/`] // 前 2 页,共 12 条
const MIN_ENTRY = 5

type Entry = { title: string; url: string; pubDate?: string; summary?: string; source?: string }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** 负面丢弃:标题命中任一则过滤(非光源/视觉行业动态:行政通知、招聘、商城、灌水等) */
const DROP = /招聘|诚聘|社招|校招|加入.*团队|商城|在线订购|购物车|放假|搬迁|通知函?$/

/** 相关保留:机器视觉光源/视觉照明行业强相关关键词(标题+摘要) */
const KEEP =
  /光源|照明|LED|视觉|成像|光学|照明设计|背光|同轴|高亮|色温|光谱|照明方案|机器视觉|machine ?vision/i

async function fetchList(url: string): Promise<string> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
    headers: { 'User-Agent': UA, Accept: 'text/html' },
  })
  if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`)
  return await res.text()
}

/** 从列表页 HTML 抽取条目(静态模板结构固定) */
function parseList(html: string): Entry[] {
  const out: Entry[] = []
  const re =
    /<time>(\d{4})-(\d{1,2})-(\d{1,2})<\/time>\s*<h3><a href="([^"]+)">([^<]+)<\/a><\/h3>\s*<p>([\s\S]*?)<\/p>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(html)) !== null) {
    const [, y, mo, d, href, title, summary] = m
    const url = href.startsWith('http') ? href : BASE + (href.startsWith('/') ? href : '/' + href)
    out.push({
      title: title.trim(),
      url,
      pubDate: `${+y}/${+mo}/${+d} 00:00:00`,
      summary: summary.replace(/\s+/g, ' ').trim(),
      source: SOURCE,
    })
  }
  return out
}

async function main() {
  const all: Entry[] = []
  for (const u of LIST_URLS) {
    const html = await fetchList(u)
    all.push(...parseList(html))
    await sleep(400)
  }

  // 去重(按 url)
  const seen = new Set<string>()
  const filtered: Entry[] = []
  for (const e of all) {
    if (seen.has(e.url)) continue
    seen.add(e.url)
    if (DROP.test(e.title)) continue
    if (KEEP.test(`${e.title} ${e.summary}`)) filtered.push(e)
  }

  // 防御:若严格过滤后不足下限,放宽负面词兜底(列表页本身即光源行业资讯频道)
  if (filtered.length < MIN_ENTRY) {
    for (const e of all) {
      if (filtered.some((f) => f.url === e.url)) continue
      if (!DROP.test(e.title)) filtered.push(e)
    }
  }

  if (filtered.length < MIN_ENTRY) {
    console.error(`numethod: 仅解析出 ${filtered.length} 条,不足 ${MIN_ENTRY} 条`)
    process.exit(1)
  }

  // 按日期倒序
  filtered.sort((a, b) => (b.pubDate || '').localeCompare(a.pubDate || ''))
  process.stdout.write(JSON.stringify(filtered, null, 2) + '\n')
}

main().catch((e) => {
  console.error(`numethod scraper failed: ${e?.message || e}`)
  process.exit(1)
})
