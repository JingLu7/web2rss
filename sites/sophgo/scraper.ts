#!/usr/bin/env tsx
/**
 * web2rss scraper: sophgo (算能官网)
 * 入口/列表页: https://www.sophgo.com/post/index.html (新闻与活动 → 全部, 分页)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - www.sophgo.com 为算能(SOPHGO)官网, 服务端渲染(Yii + jQuery), 列表内容直接
 *   写在静态 HTML 中; 分页为普通 GET: /post/index.html?page=N&per-page=5,
 *   列表 tab 为 /post/news.html(新闻) 等。
 * - network 面板中列表页无任何 JSON 列表 API(仅 GA/百度统计/客户支持计数等无关
 *   XHR), curl 直接可拿到与浏览器渲染一致的列表 HTML → 无需无头浏览器。
 * - 「新闻与活动」(/post/index.html) 是站内唯一资讯流栏目, 覆盖:
 *   边缘AI视觉产品发布与亮相(WAIC/RISC-V 峰会、融合服务器、AI 超节点)、
 *   边缘部署适配(边缘硬件适配 MoltBot、大模型推理生态)、行业合作与案例,
 *   最匹配用户关注「边缘AI芯片: 算能边缘视觉部署、边缘AI视觉应用产品发布与案例」。
 *   明确不用: SOPHON商城(购买/商城)、招贤纳士(jobs.sophgo.com,招聘)、
 *   开发者社区论坛(developer.sophgo.com/forum,灌水)、算力体验/产品参数页
 *   (非资讯流); 列表中的节日祝福与校招、纯活动邀请函等条目按「广告软文/招聘/
 *   灌水」类丢弃。
 * - 列表条目结构(每个条目一个 <li class="post-list-item row">):
 *     <a href="/post/513.html">
 *       <div class="post-list-thumbnail"><img ...></div>
 *       <h3 class="post-list-title">标题</h3>
 *       <div class="post-list-summary"><p>摘要…</p></div>
 *       <time class="post-list-time">
 *         <span class="post-category">新闻</span> 2026年10月21日
 *       </time>
 *     </a>
 *   日期只到「YYYY年M月D日」(无时刻); 详情页亦无精确时刻 meta, 不伪造时间。
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch + 正则解析(运行期不需要浏览器)。
 *   1) 顺序 fetch 列表前 3 页(每页 5 条, 共 3 个请求, 页间间隔 1s,
 *      常规 User-Agent, 15s 超时, 4xx/5xx 不重试、网络错误重试 1 次);
 *   2) 正则抽取条目(href/title/summary/category/date), 只收录 /post/<数字>.html;
 *   3) 双层相关性过滤: 排除词(节日祝福/招聘/纯邀请函/走进高校等)命中即丢;
 *      排除未命中时标题+摘要须命中芯片/边缘AI/视觉/产品发布白名单才保留
 *      (宁缺毋滥);
 *   4) 按 url 去重, 输出 JSON 数组到 stdout:
 *      {title, url, pubDate?, summary?, source?}, url 为
 *      https://www.sophgo.com 绝对地址, pubDate 形如 "YYYY/M/D"
 *      (站点不提供时刻, 不伪造)。
 *
 * 产出: ≥5 条(前 3 页 15 条中实测保留约 7 条, 上限 15 条)。
 * 请求预算: 3 个(分页 1–3), 克制抓取。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const ORIGIN = 'https://www.sophgo.com'
const LIST_PAGES = [
  `${ORIGIN}/post/index.html`,
  `${ORIGIN}/post/index.html?page=2&per-page=5`,
  `${ORIGIN}/post/index.html?page=3&per-page=5`,
]
const MAX_ITEMS = 15 // 至多保留 15 条, 保持 feed 克制
const TIMEOUT_MS = 15_000

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** 仅用内置 fetch 抓取页面, 返回 UTF-8 文本; 失败返回 null(克制: 最多重试 1 次) */
async function fetchText(url: string): Promise<string | null> {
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
      return Buffer.from(await res.arrayBuffer()).toString('utf8')
    } catch {
      if (i === 0) await sleep(1000)
    }
  }
  return null
}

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

interface ListEntry {
  title: string
  url: string
  cat: string
  date: string | null // "YYYY/M/D"
  summary: string
}

/** 解析列表页: 只取 .post-list 内的条目 */
function parseListPage(html: string): ListEntry[] {
  const out: ListEntry[] = []
  const blocks = html.split('<li class="post-list-item row">').slice(1)
  for (const b of blocks) {
    const um = /<a href="(\/post\/\d+\.html)"/.exec(b)
    if (!um) continue
    const tm = /<h3 class="post-list-title">([\s\S]*?)<\/h3>/.exec(b)
    if (!tm) continue
    const title = clean(tm[1])
    if (!title) continue
    const sm = /<div class="post-list-summary">[\s\S]*?<p>([\s\S]*?)<\/p>/.exec(b)
    const summary = sm ? clean(sm[1]) : ''
    const dm = /<span class="post-category">([^<]*)<\/span>\s*(\d{4})\u5e74(\d{1,2})\u6708(\d{1,2})\u65e5/.exec(b)
    const cat = dm ? clean(dm[1]) : ''
    const date = dm ? `${dm[2]}/${Number(dm[3])}/${Number(dm[4])}` : null
    out.push({ title, url: ORIGIN + um[1], cat, date, summary })
  }
  return out
}

/** 硬性排除: 招聘、节日祝福/灌水、纯活动邀请函、走进高校宣传 */
const EXCLUDE_RE =
  /(校招|社招|招聘|招贤纳士|招收|实习|岗位|诚聘|急聘|内推|国庆|中秋|端午|元宵|元旦|春节|儿童节|清明|中秋快乐|生日快乐|快乐|安康|团圆|开年大吉|祝您|邀您共赴|共襄盛会|邀请函|走进)/

/** 白名单: 边缘AI/芯片/视觉/产品发布/部署落地/行业案例(标题+摘要联合判定) */
const INCLUDE_RE =
  /(边缘|视觉|智能视觉|AI|人工智能|大模型|算力|智算|芯片|处理器|服务器|一体机|超节点|RISC-V|量产|适配|部署|落地|发布|亮相|首发|峰会|大会|WAIC|战略合作|合作|生态|推理|智能体|应用|案例|新基座|技术实践|驱动)/i

/** 双层过滤: 排除词命中即丢; 排除未命中时, 命中白名单才保留(宁缺毋滥) */
function isRelevant(e: ListEntry): boolean {
  const text = `${e.title} ${e.summary}`
  if (EXCLUDE_RE.test(text)) return false
  return INCLUDE_RE.test(text)
}

async function main(): Promise<void> {
  const all: ListEntry[] = []
  for (let i = 0; i < LIST_PAGES.length; i++) {
    const html = await fetchText(LIST_PAGES[i])
    if (html) all.push(...parseListPage(html))
    else console.error(`[sophgo] 第 ${i + 1} 页抓取失败: ${LIST_PAGES[i]}`)
    if (i < LIST_PAGES.length - 1) await sleep(1000) // 页间克制间隔
  }

  if (all.length === 0) {
    console.error('[sophgo] 列表页无有效条目, 页面结构可能已变化')
    process.exit(1)
  }

  // 按 url 去重(保持列表新→旧顺序) + 相关性过滤
  const seen = new Set<string>()
  const kept: ListEntry[] = []
  for (const e of all) {
    if (seen.has(e.url)) continue
    if (!isRelevant(e)) continue
    seen.add(e.url)
    kept.push(e)
  }

  const result: { title: string; url: string; pubDate?: string; summary?: string; source?: string }[] = []
  for (const e of kept.slice(0, MAX_ITEMS)) {
    const item: { title: string; url: string; pubDate?: string; summary?: string; source?: string } = {
      title: e.title,
      url: e.url,
    }
    if (e.date) item.pubDate = e.date
    if (e.summary.length >= 10) item.summary = e.summary
    item.source = `SOPHGO算能${e.cat ? ' · ' + e.cat : ''}`
    result.push(item)
  }

  if (result.length < 5) {
    console.error(`[sophgo] 相关条目不足 (${result.length} < 5), 拒绝产出`)
    process.exit(1)
  }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
}

// 仅使用 Node 内置模块(fetch/Buffer 等), 无需 npm 安装第三方依赖
main().catch((e: unknown) => {
  console.error('[sophgo] 抓取异常:', e instanceof Error ? e.message : String(e))
  process.exit(1)
})
