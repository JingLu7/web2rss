/**
 * web2rss scraper: omron（欧姆龙中国官网 https://www.omron.com.cn/）
 *
 * 抓取分支: B —— 静态 HTML 含列表，fetch + 正则/DOM 解析（运行期不需要浏览器）。
 *   浏览器观察结论(bsk):
 *   - 站点为 ASP.NET WebForms 服务端渲染，无 JSON API（network 仅见 css/js/图片/统计脚本）。
 *   - 首页「欧姆龙新闻」与新闻中心 https://www.omron.com.cn/newscenter/index.aspx
 *     的静态 HTML 直接含新闻列表（class="newsCon"，每条含标题链接 + span.date + p.newsIntro）。
 *   - 分页不走 URL/JSON，而是 ASP.NET __doPostBack（dlPage$ctlNN$lbnPage）。
 *     已验证：POST 第 1 页返回的 __VIEWSTATE/__VIEWSTATEGENERATOR/__EVENTVALIDATION +
 *     对应 __EVENTTARGET，无需 cookie 即可取回第 N 页（第 2、3 页均验证成功）。
 *   - 工业自动化事业部子站 www.fa.omron.com.cn 有 JS WAF 挑战（EO_Bot_Ssid cookie），
 *     纯 fetch 不可用，弃用；www.omron.com.cn 新闻中心内容已覆盖 FA 相关新闻，故不采用 C 分支。
 *
 * 数据源（共 3 个请求，串行）:
 *   1. GET  https://www.omron.com.cn/newscenter/index.aspx          （第 1 页，11 条，含头条）
 *   2. POST 同 URL __EVENTTARGET=dlPage$ctl01$lbnPage               （第 2 页）
 *   3. POST 同 URL __EVENTTARGET=dlPage$ctl02$lbnPage               （第 3 页）
 *   三页合并后按 url 去重（头条会在每页重复出现）。
 *
 * 相关性过滤（宁缺毋滥）:
 *   用户关注「工业自动化:欧姆龙机器视觉/传感器/控制器产品发布、行业动态与案例」。
 *   - 排除（标题命中即丢弃）: 健康/医疗/血压/血糖/心电/雾化/制氧/公益/捐赠/乡村学子/
 *     可持续发展/ESG/SF2030/统合报告/CMEF —— 即健康医疗事业与集团 ESG/CSR 类，以及
 *     「工作在欧姆龙」招聘与商城入口（本列表页本就不含）。
 *   - 保留（标题或摘要命中任一关键词）: 工业自动化/自动化/机器视觉/视觉/传感器/控制器/
 *     读码/相机/工博/进博/智造/智能制造/制造业/制造现场/现场数字化/IT-OT/理创/
 *     新质生产力/CNAS/实验室/核心技术/新能源/电子展/慕尼黑 等工业自动化与行业动态词。
 *
 * 输出: JSON 数组到 stdout，元素 {title, url, pubDate?, summary?, source?}；
 *   url 为绝对地址 https://www.omron.com.cn/newscenter/newscenter-more.aspx?id=N；
 *   pubDate 取列表页 span.date（仅日期，补 0:0:00）；summary 为列表页新闻导语前 200 字。
 */

const BASE = 'https://www.omron.com.cn/newscenter/index.aspx'
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36'

const PAGES = 3 // 抓前 3 页

interface Entry {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
}

/** 常见 HTML 实体解码 */
function decode(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, '&')
}

/** 去除标签并压缩空白 */
function textOf(html: string): string {
  return decode(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim()
}

async function http(url: string, init?: RequestInit): Promise<string> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      ...(init?.headers as Record<string, string> | undefined),
    },
    redirect: 'follow',
    ...init,
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`)
  return res.text()
}

/** 从页面 HTML 提取 WebForms 隐藏字段 */
function hidden(html: string): { vs: string; gv: string; ev: string } {
  const pick = (name: string): string => {
    const m = html.match(new RegExp(`name="${name}"\\s+id="${name}"\\s+value="([^"]*)"`, 's'))
    if (!m) throw new Error(`缺少隐藏字段 ${name}`)
    return decode(m[1])
  }
  return { vs: pick('__VIEWSTATE'), gv: pick('__VIEWSTATEGENERATOR'), ev: pick('__EVENTVALIDATION') }
}

/** 从 ASP.NET 分页 HTML 提取新闻条目 */
function parseNews(html: string): { id: string; title: string; date: string; intro: string }[] {
  const chunks = html.split(/class="newsCon"/).slice(1)
  const out: { id: string; title: string; date: string; intro: string }[] = []
  for (const chunk of chunks) {
    const idm = chunk.match(/href="newscenter-more\.aspx\?id=(\d+)"/)
    if (!idm) continue
    const seg = chunk.slice(0, chunk.indexOf('<p class="newsIntro"') !== -1 ? chunk.indexOf('<p class="newsIntro"') : Math.min(chunk.length, 2000))
    const tm = seg.match(/href="newscenter-more\.aspx\?id=\d+"\s*>([\s\S]*?)<\/a>/)
    if (!tm) continue
    const dm = chunk.match(/<span class="date">([\d-]+)<\/span>/)
    const im = chunk.match(/<p class="newsIntro">([\s\S]*?)<\/p>/)
    out.push({ id: idm[1], title: textOf(tm[1]), date: dm?.[1] ?? '', intro: textOf(im?.[1] ?? '') })
  }
  return out
}

/** 健康医疗/公益/ESG 类关键词：标题命中即排除 */
const EXCLUDE = /健康|医疗|血压|血糖|心电|雾化|制氧|公益|捐赠|乡村|学子|可持续发展|ESG|SF2030|统合报告|CMEF/

/** 工业自动化与行业动态关键词：标题+摘要命中任一即保留 */
const INCLUDE =
  /工业自动化|自动化|机器视觉|视觉|传感器|控制器|读码|相机|飞拍|工博|进博|智造|智能制造|制造业|制造现场|现场数字化|IT-OT|理创|新质生产力|CNAS|实验室|核心技术|新能源|电子展|慕尼黑|机械|机器人|产线|工厂/

function relevant(title: string, intro: string): boolean {
  if (EXCLUDE.test(title)) return false
  return INCLUDE.test(title) || INCLUDE.test(intro.slice(0, 600))
}

/** "2026-11-10" → "2026/11/10 0:0:00" */
function toPubDate(d: string): string | undefined {
  const m = d.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/)
  return m ? `${m[1]}/${Number(m[2])}/${Number(m[3])} 0:0:00` : undefined
}

async function main(): Promise<void> {
  // 1) 第 1 页（GET，静态渲染）
  const page1 = await http(BASE)
  const fields = hidden(page1)

  const pagesHtml: string[] = [page1]

  // 2) 第 2..N 页（WebForms postback，无需 cookie；复用第 1 页隐藏字段）
  for (let p = 2; p <= PAGES; p++) {
    try {
      const body = new URLSearchParams({
        __EVENTTARGET: `dlPage$ctl0${p - 1}$lbnPage`,
        __EVENTARGUMENT: '',
        __VIEWSTATE: fields.vs,
        __VIEWSTATEGENERATOR: fields.gv,
        __EVENTVALIDATION: fields.ev,
      })
      const html = await http(BASE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Referer: BASE },
        body: body.toString(),
      })
      if (html.includes('class="newsCon"')) pagesHtml.push(html)
      else console.error(`[omron] 第 ${p} 页 postback 无新闻列表，跳过`)
      await new Promise((r) => setTimeout(r, 500)) // 克制请求
    } catch (e) {
      console.error(`[omron] 第 ${p} 页抓取失败，仅用已取到的页: ${e instanceof Error ? e.message : e}`)
    }
  }

  // 合并 → 按 id 去重 → 相关性过滤
  const seen = new Set<string>()
  const entries: Entry[] = []
  for (const html of pagesHtml) {
    for (const it of parseNews(html)) {
      if (seen.has(it.id)) continue
      seen.add(it.id)
      if (!relevant(it.title, it.intro)) continue
      entries.push({
        title: it.title,
        url: `https://www.omron.com.cn/newscenter/newscenter-more.aspx?id=${it.id}`,
        pubDate: toPubDate(it.date),
        summary: it.intro ? `${it.intro}.`.slice(0, 200) : undefined,
        source: '欧姆龙中国 新闻中心',
      })
    }
  }

  process.stdout.write(JSON.stringify(entries, null, 2) + '\n')
}

main().catch((e) => {
  console.error(`[omron] 抓取失败: ${e instanceof Error ? e.stack ?? e.message : e}`)
  process.exit(1)
})
