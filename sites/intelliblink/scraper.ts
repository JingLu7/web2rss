#!/usr/bin/env tsx
/**
 * web2rss scraper: intelliblink (灵闪 IntelliBlink, https://intelliblink.com/website/pages/home.html)
 *
 * 站点观察结论(2026-12-04, browser-skill / bsk CLI 真实浏览器):
 * - 官网是利珀科技(hzleaper.com)的零代码工业机器视觉平台「灵闪 IntelliBlink」
 *   产品站: 首页为静态营销页(bsk network: 无任何 XHR/JSON 列表 API, 仅图片/CSS/
 *   百度统计与 Matomo 第三方打点); 导航 = 首页 / 案例库 / 文档中心(用户手册+案例库
 *   使用指南) / 社区(q.intelliblink.com 外部论坛) / AI(MCP/全链路平台/智能助手/
 *   VSCode插件) / 关于我们 / 算法DEMO / 免费试用。
 * - 站内没有独立的"行业新闻"栏目; 唯一的内容列表是「案例库」(/website/pages/index.html,
 *   120 个实战案例)。案例库列表并非 XHR, 而是由静态 JS 文件提供:
 *     https://intelliblink.com/website/assets/js/cases-data.js
 *   `const casesData = [ {title, category, description, path, thumbnail}, ... ]`
 *   共 120 条, 数组为合法 JSON。path 相对 /website/pages/, 形如
 *   "../../docs/缺陷检测/…/index.html"。
 *   注意: 个别条目的 description 是论坛帖链接(如 forum.php?mod=viewthread),
 *   属灌水数据, 需丢弃。
 * - 案例详情页为静态 HTML(VitePress 风格), 无任何日期字段, 故 pubDate 缺省。
 * - 分类统计: 图像处理 28 / 定位和测量 34 / 缺陷检测 18 / 软件功能 14 /
 *   字符识别 9 / 3d 5 / 数量识别 4 / 标定 3 / 纹理增强 1 / 深度学习 2 /
 *   分类 1 / 目标检测 1。「软件功能」全部是软件自身操作教程(脚本工具/棋盘格标定
 *   提示/界面显示等), 偏产品文档/宣传性质, 按「广告软文/产品」排除项丢弃;
 *   其余分类均为机器视觉算法实战案例(视觉检测/图像处理/视觉算法), 与用户关注
 *   「工业视觉: 机器视觉、视觉检测、视觉算法等行业资讯」直接相关, 全部保留。
 * - 社区论坛(q.intelliblink.com)属排除项「论坛灌水」, 不抓。
 *
 * 抓取分支: A. 列表数据由静态 JS 文件(cases-data.js)提供 → 直接 fetch 该文件
 *   解析(运行期完全不需要浏览器, 无分页)。总请求数: 1(失败重试 1 次);
 *   正常 User-Agent、Accept-Language: zh, 不并发。
 *
 * 过滤: 弃 「软件功能」类(产品文档/软文); 弃 description 为外链(灌水)或过短
 *   (<10 字符)的条目; 余下均保留(整站即机器视觉站)。过滤后 <5 条则 exit(1) 报 fail。
 * 只使用 node 内置模块(fetch), 无 npm 依赖。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const SOURCE = '灵闪 IntelliBlink 案例库'
const DATA_URL = 'https://intelliblink.com/website/assets/js/cases-data.js'

/** 排除的分类(产品自身文档/操作教程, 偏广告软文/产品性质) */
const EXCLUDE_CATS = new Set(['软件功能'])

type RawCase = { title?: unknown; category?: unknown; description?: unknown; path?: unknown; thumbnail?: unknown }
type Entry = { title: string; url: string; pubDate?: string; summary?: string; source?: string }

async function fetchText(url: string): Promise<string> {
  let lastErr: unknown
  for (let i = 0; i < 2; i++) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
        headers: { 'User-Agent': UA, Accept: '*/*', 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' },
        redirect: 'follow',
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return await res.text()
    } catch (e) {
      lastErr = e
      if (i === 0) await new Promise((r) => setTimeout(r, 1500))
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
}

/** 从 `const casesData = [...]` 中提取 JSON 数组 */
function parseCases(src: string): RawCase[] {
  // 锚定声明本身: 描述里含有 "extra=page" 之类的 URL, 不能用 lastIndexOf('=')
  const m = src.match(/\bconst\s+casesData\s*=\s*/)
  if (!m || m.index === undefined) throw new Error('cases-data.js: 未找到 casesData 声明')
  const s = src.indexOf('[', m.index + m[0].length)
  const e = src.lastIndexOf(']')
  if (s === -1 || e === -1 || e <= s) throw new Error('cases-data.js: 未找到数组')
  let body = src.slice(s, e + 1).replace(/,\s*([}\]])/g, '$1') // 防御性: 去尾逗号
  const arr = JSON.parse(body)
  if (!Array.isArray(arr)) throw new Error('cases-data.js: 顶层不是数组')
  return arr
}

/** 相对 /website/pages/ 的路径 → 绝对 URL(逐段编码) */
function toAbsUrl(rel: string): string {
  const base: string[] = ['website', 'pages']
  for (const seg of rel.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') base.pop()
    else base.push(seg)
  }
  return 'https://intelliblink.com/' + base.map((s) => {
    try { return encodeURIComponent(decodeURIComponent(s)) } catch { return encodeURIComponent(s) }
  }).join('/')
}

function cleanSummary(d: string): string {
  return d.replace(/\s+/g, ' ').trim()
}

async function main(): Promise<void> {
  const src = await fetchText(DATA_URL)
  const raw = parseCases(src)
  const entries: Entry[] = []
  const seen = new Set<string>()
  for (const c of raw) {
    const title = typeof c.title === 'string' ? c.title.trim() : ''
    const cat = typeof c.category === 'string' ? c.category.trim() : ''
    const p = typeof c.path === 'string' ? c.path.trim() : ''
    if (!title || !p) continue
    if (EXCLUDE_CATS.has(cat)) continue // 软件产品教程, 排除
    const summary = cleanSummary(typeof c.description === 'string' ? c.description : '')
    // 灌水: description 是论坛帖链接或过短
    if (/^https?:\/\//i.test(summary) || summary.length < 10) continue
    const url = toAbsUrl(p)
    if (seen.has(url)) continue
    seen.add(url)
    entries.push({ title, url, summary, source: SOURCE }) // 站点无日期, pubDate 缺省
  }
  if (entries.length < 5) {
    console.error(`intelliblink: 过滤后仅 ${entries.length} 条(<5), 放弃输出`)
    process.exit(1)
  }
  process.stdout.write(JSON.stringify(entries))
}

main().catch((e) => {
  console.error(`intelliblink: 抓取失败: ${e instanceof Error ? e.message : String(e)}`)
  process.exit(1)
})
