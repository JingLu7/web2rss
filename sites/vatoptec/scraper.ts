/**
 * sites/vatoptec/scraper.ts
 *
 * 站点: 华拓半导体 (VATOP) — 半导体中道/后道自动化光学检测(AOI)设备商
 * 入口: https://www.vatoptec.com/
 * 关注: 半导体AOI:晶圆/中后道光学检测(AOI)设备与行业信息
 * 排除: 广告软文、商城、招聘、灌水
 *
 * 抓取分支: B —— 静态 HTML 含列表,fetch + 正则解析
 * 观察结论(2026-12 browser-skill 实测):
 *   - 站点为方快网(fkw)模板,新闻列表页 https://www.vatoptec.com/h-col-104.html
 *     由服务端直接渲染,静态 HTML 即含全部条目(约 40 条),无需浏览器。
 *   - 分页 URL(h-col-104.html?_reqArgs={args:{m2677pageno:2,id:"104"}})
 *     服务端返回与第 1 页相同的完整条目集;为稳健起见抓取第 2 页并去重。
 *   - 条目结构(每个 div id="m_news_content<id>" 块):
 *       <a href="https://www.vatoptec.com/sys-nd/<id>.html" target="_blank" title="标题" class="article_title">
 *       <span class="normal_time">YYYY-MM-DD</span>
 *       <div class="news_summary" style="display:none;">摘要</div>
 *   - 列表页混排多个 sub-column(行业新闻/公司获奖/节日活动/产品答疑),
 *     需按关键词过滤,只保留 AOI 设备与半导体行业相关信息,丢弃软文/节日活动/招聘等。
 *
 * 运行: npx tsx sites/vatoptec/scraper.ts  → stdout 输出 JSON 数组
 *   元素: {title, url, pubDate?("YYYY/M/D H:mm:ss"), summary?, source?}
 * 依赖: 仅 node 内置模块(node:fs 等)+ 全局 fetch。
 */

const BASE = 'https://www.vatoptec.com'
// 方快网新闻列表 col 104;第 2 页用 _reqArgs 分页参数(服务端实际返回同一全集,去重后无副作用)
const LIST_URLS = [
  `${BASE}/h-col-104.html`,
  `${BASE}/h-col-104.html?_reqArgs=%7B%22args%22%3A%7B%22m2677pageno%22%3A2%2C%22id%22%3A%22104%22%7D%2C%22type%22%3A20%7D`,
]

const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

// 关键词过滤:宁缺毋滥,只保留与「半导体AOI:晶圆/中后道光学检测(AOI)设备与行业信息」相关的条目
const EXCLUDE_RE =
  /(招聘|诚聘|求贤|商城|采购|选购|报价|询价|购买|优势|下午茶|团建|徒步|年会|开工|除夕|元旦|新春|新年|元宵|端午|中秋|国庆|双节|节日|汤圆|月饼|暖心|她力量|妇女节|祝大家|团圆|团聚|送暖|万象更新|共攀高峰|礼赞锦绣|员工风采|贺新春|贺岁)/
const KEEP_RE =
  /(AOI|光学检测|视觉检测|光学模组|精密视觉|晶圆|半导体|芯片|封装|固晶|焊线|分选机|检测|SEMICON|CIOE|SEMI|湾芯|CIAS|展会|展览|光学|光电|订单|融资|协会|大赛|创新|产业|制造|测试|材料|行业)/

function unescapeHtml(s: string): string {
  return s
    .replace(/&nbsp;/g, ' ')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim()
}

/** "2026-10-16" → "2026-10-16 0:00:00" (列表页只给到天,时分缺省 00) */
function toPubDate(d: string): string | undefined {
  const m = d.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/)
  if (!m) return undefined
  return `${m[1]}/${m[2]}/${m[3]} 0:00:00`
}

async function fetchHtml(url: string): Promise<string> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      Referer: BASE + '/',
    },
    redirect: 'follow',
  })
  if (!res.ok) throw new Error(`fetch ${url} → HTTP ${res.status}`)
  return res.text()
}

interface RawItem {
  id: string
  url: string
  title: string
  date: string // "YYYY-MM-DD" 或 ''
  summary: string
}

/** 从方快网列表页 HTML 提取所有 m_news_content 块 */
function parseBlocks(html: string): RawItem[] {
  const out: RawItem[] = []
  const blockRe = /<div id="m_news_content(\d+)"[\s\S]*?(?=<div id="m_news_content\d+"|$)/g
  let m: RegExpExecArray | null
  while ((m = blockRe.exec(html)) !== null) {
    const block = m[0]
    const a = block.match(
      /<a href="(https:\/\/www\.vatoptec\.com\/sys-nd\/\d+\.html)" target="_blank" title="([^"]*)"/,
    )
    if (!a) continue
    const dm = block.match(/<span class="normal_time">\s*(\d{4}-\d{2}-\d{2})\s*<\/span>/)
    const sm = block.match(/<div[^>]*class="news_summary"[^>]*>([\s\S]*?)<\/div>/)
    out.push({
      id: m[1],
      url: a[1],
      title: unescapeHtml(a[2]),
      date: dm ? dm[1] : '',
      summary: sm ? unescapeHtml(sm[1]).slice(0, 300) : '',
    })
  }
  return out
}

async function main(): Promise<void> {
  let raw: RawItem[] = []
  for (let i = 0; i < LIST_URLS.length; i++) {
    try {
      const html = await fetchHtml(LIST_URLS[i])
      raw.push(...parseBlocks(html))
    } catch (e) {
      process.stderr.write(`vatoptec: 抓取第 ${i + 1} 页失败: ${(e as Error).message}\n`)
    }
    if (i < LIST_URLS.length - 1) await new Promise((r) => setTimeout(r, 1000)) // 克制:串行带间隔
  }

  // 按 url 去重
  const seen = new Set<string>()
  const items = raw.filter((it) => {
    if (!it.url || seen.has(it.url)) return false
    seen.add(it.url)
    return true
  })

  // 相关性过滤:命中排除词(节日活动/招聘/软文等)丢弃;仅保留命中关注词的 AOI/半导体行业条目
  const related = items.filter((it) => {
    const text = `${it.title} ${it.summary}`
    return !EXCLUDE_RE.test(text) && KEEP_RE.test(text)
  })

  // 按日期倒序(无日期的排最后)
  related.sort((a, b) => (a.date === b.date ? 0 : a.date < b.date ? 1 : -1))

  const entries = related.map((it) => ({
    title: it.title,
    url: it.url,
    pubDate: toPubDate(it.date),
    summary: it.summary || undefined,
    source: '华拓半导体 (VATOP)',
  }))

  if (entries.length < 5) {
    process.stderr.write(`vatoptec: 相关条目不足 5 条 (仅 ${entries.length}),放弃输出\n`)
    process.exitCode = 1
    return
  }

  process.stdout.write(JSON.stringify(entries, null, 2) + '\n')
}

main().catch((e) => {
  process.stderr.write(`vatoptec scraper failed: ${(e as Error).message}\n`)
  process.exit(1)
})
