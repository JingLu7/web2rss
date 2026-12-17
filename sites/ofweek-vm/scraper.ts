#!/usr/bin/env tsx
/**
 * web2rss scraper: ofweek-vm (OFweek工控网 - 机器视觉频道)
 * 入口: https://gongkong.ofweek.com/  →  机器视觉频道列表页
 *   https://gongkong.ofweek.com/CAT-310020-jiqishijue.html
 *
 * 站点观察结论(2026-12-05, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - 首页顶部导航「产品」分类下有「机器视觉」栏目,指向频道页
 *   //gongkong.ofweek.com/CAT-310020-jiqishijue.html,
 *   标题「机器视觉_机器视觉系统_计算机视觉应用 - OFweek工控网」。
 *   该频道与用户关注「机器视觉及相关自动化板块:视觉检测、3D视觉、边缘视觉、
 *   相机与成像的行业动态、产品发布与观点趋势」完全对口。
 *   频道子栏目: 资讯(CAT-310020-8100-News)/ 新品(8200-ProductsInfo)/
 *   技术(8300-TechnologyApplication)/ 市场(8400-MarketResearch)/ 应用(8900-Applisolutions)。
 *   明确不用: 产品试用(www.ofweek.com 商城类)、视频(video.ofweek.com)、
 *   直播(live.ofweek.com)、在线研讨会(webinar)、维科号(mp)、论坛、招聘(找工作)。
 *   频道首页本身已聚合全部子栏目文章(20 条/页),新品子页内容较旧(多为 2022 年),
 *   故只需抓频道列表页 P1/P2,不再加抓子栏目页。
 * - 列表为服务端渲染的静态 HTML: bsk get-html 与 curl 静态抓取内容一致,
 *   列表/分页不走 JSON API(network 面板仅见广告/统计/登录类异步请求);
 *   页面**非 JS 渲染**(静态 HTML 即含完整列表);
 *   编码为 **GBK**(meta charset=GBK,UTF-8 严格解码失败),须按 GBK 解码。
 * - 分页为普通 HTML 链接: /CAT-310020-jiqishijue-<n>.html(P1 含第 2~7 页链接),
 *   每页 20 条,按时间倒序。
 * - 列表条目结构(每个 <div class="list_model"> 块):
 *     <div class="model_right model_right2">
 *       <h3><a href="https://gongkong.ofweek.com/YYYY-MM/ART-310020-<cid>-<id>.html">标题</a></h3>
 *       <p><span>摘要正文(截断)...</span></p>
 *       <div class="tag"><span class="date">机器视觉 | YYYY-MM-DD HH:mm</span>...
 *   日期时间精确到分钟,可直接换算为 pubDate(秒补 00)。
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch + 正则解析(运行期不需要浏览器)。
 *   1) fetch 机器视觉频道列表 P1(20 条)+ P2(20 条),GBK 解码;
 *   2) 只保留正文文章链接 /YYYY-MM/ART-310020-*.html 且标题/摘要命中
 *      机器视觉相关关键词(视觉/3D/相机/成像/镜头/AOI/质检/VisionChina 等,
 *      及主要视觉厂商名)的条目;命中排除词(参评/荣获评选软文、招聘、
 *      商城、产品试用、论坛、视频花絮等)的丢弃 —— 宁缺毋滥;
 *   3) 按 url 去重(两页间有重复),输出 JSON 数组到 stdout。
 *
 * 产出: 约 20 条(满足 ≥5 条),url 均为 https 绝对地址,
 *   pubDate 形如 "YYYY/M/D H:mm:00",summary 取列表摘要。
 * 请求预算: 2 个列表页请求(失败最多各重试 1 次),串行 + 500ms 间隔,
 *   带普通 User-Agent。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const BASE = 'https://gongkong.ofweek.com'
const PAGES = [
  `${BASE}/CAT-310020-jiqishijue.html`, // 机器视觉频道 P1
  `${BASE}/CAT-310020-jiqishijue-2.html`, // P2
]
const TIMEOUT_MS = 15_000
const PAGE_DELAY_MS = 500

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * 抓取页面并按站点编码解码。站点声明 charset=GBK;
 * 先用 UTF-8 严格解码,失败再退回 GBK(对个别改编码的页面也更稳)。
 */
async function fetchHtml(url: string): Promise<string | null> {
  for (let i = 0; i < 2; i++) {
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
      if (!res.ok) break // 4xx/5xx 不重试
      const buf = Buffer.from(await res.arrayBuffer())
      try {
        return new TextDecoder('utf-8', { fatal: true }).decode(buf)
      } catch {
        return new TextDecoder('gbk').decode(buf)
      }
    } catch {
      if (i + 1 < 2) await sleep(1000)
    }
  }
  return null
}

/** 解码常见 HTML 实体并压平空白,供标题/摘要解析用 */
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

/** 机器视觉相关关键词(用户关注: 视觉检测、3D视觉、相机与成像、行业动态/产品发布/观点趋势) */
const POSITIVE_RE =
  /(机器视觉|视觉检测|三维视觉|3[dD]视觉|视觉|工业相机|相机|成像|热像|镜头|光源|AOI|质检|视觉算法|VisionChina|VisionPro|视觉大模型|边缘计算|康耐视|凌云光|华睿|艾睿光电|天准|先临|的卢深视|维视|奥普特|海康机器人|基恩士|梅卡曼德|MechMind)/i

/** 排除词: 评选/参评软文、招聘、商城/试用、论坛、视频花絮(与用户「不关注」一致) */
const NEGATIVE_RE = /(参评|荣获|维科杯|招募|招聘|求职|简历|岗位|商城|产品试用|论坛|灌水|花絮|直播回放)/

interface RawEntry {
  title: string
  url: string
  summary: string
  pubDate?: string
}

/** 解析单个列表页: 提取 list_model 块里的 {title,url,summary,pubDate} */
function parseListPage(html: string): RawEntry[] {
  const out: RawEntry[] = []
  const blocks = html.split('<div class="list_model">').slice(1)
  for (const b of blocks) {
    const am = /<h3>\s*<a[^>]*\bhref="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(b)
    if (!am) continue
    let url = clean(am[1])
    // 只收录机器视觉频道正文文章(ART-310020-*.html),天然排除其他栏目外链
    if (!/\/\d{4}-\d{2}\/ART-310020-\d+-\d+\.html$/.test(url)) continue
    if (url.startsWith('//')) url = 'https:' + url
    else if (!url.startsWith('https://')) url = 'https://' + url.replace(/^http:\/\//, '')
    const title = clean(am[2])
    if (!title) continue
    const sm = /<p>\s*<span>([\s\S]*?)<\/span>/.exec(b)
    const summary = sm ? clean(sm[1]).slice(0, 300) : ''
    const dm = /<span class="date">[\s\S]*?(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})/.exec(b)
    const pubDate = dm
      ? `${dm[1]}/${Number(dm[2])}/${Number(dm[3])} ${Number(dm[4])}:${dm[5]}:00`
      : undefined
    out.push({ title, url, summary, pubDate })
  }
  return out
}

/** 内容过滤: 命中排除词丢弃; 标题或摘要未命中视觉关键词也丢弃(宁缺毋滥) */
function isRelevant(e: RawEntry): boolean {
  const text = `${e.title} ${e.summary}`
  if (NEGATIVE_RE.test(text)) return false
  return POSITIVE_RE.test(text)
}

async function main(): Promise<void> {
  const raw: RawEntry[] = []
  for (let i = 0; i < PAGES.length; i++) {
    const html = await fetchHtml(PAGES[i])
    if (html) {
      const es = parseListPage(html)
      raw.push(...es)
      console.error(`[ofweek-vm] ${PAGES[i]} 解析到 ${es.length} 条`)
    } else {
      console.error(`[ofweek-vm] 抓取失败: ${PAGES[i]}`)
    }
    if (i + 1 < PAGES.length) await sleep(PAGE_DELAY_MS)
  }

  // 按 url 去重(保持时间倒序);先过滤再数,确保两页合并后充足
  const seen = new Set<string>()
  const entries: RawEntry[] = []
  for (const e of raw) {
    if (seen.has(e.url)) continue
    seen.add(e.url)
    if (!isRelevant(e)) continue
    entries.push(e)
  }

  if (entries.length < 5) {
    console.error(`[ofweek-vm] 有效条目不足 (${entries.length} < 5),拒绝产出`)
    process.exit(1)
  }

  const result = entries.map((e) => ({
    title: e.title,
    url: e.url,
    ...(e.pubDate ? { pubDate: e.pubDate } : {}),
    ...(e.summary ? { summary: e.summary } : {}),
    source: 'OFweek工控网·机器视觉',
  }))

  console.error(`[ofweek-vm] 过滤后保留 ${result.length} 条`)
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
}

// 仅使用 Node 内置模块(fetch/Buffer/TextDecoder 等),无需 npm 安装第三方依赖
main().catch((e: unknown) => {
  console.error('[ofweek-vm] 抓取异常:', e instanceof Error ? e.message : String(e))
  process.exit(1)
})
