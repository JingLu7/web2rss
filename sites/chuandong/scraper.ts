#!/usr/bin/env tsx
/**
 * web2rss scraper: chuandong (中国传动网, https://www.chuandong.com/)
 *
 * 站点观察结论(2026-12-05, browser-skill / bsk CLI 真实浏览器 + curl 复核):
 * - 首页与频道页均为服务端渲染,静态 HTML 即含完整列表;bsk network 只看到
 *   图片/样式等静态资源,列表与分页均无 XHR/JSON API → 分支 A 不成立。
 * - 无 JS 渲染问题(静态 HTML 非空)→ 不需要 headless chromium,分支 B。
 * - 用户关注「工业自动化与机器视觉行业资讯:机器视觉、视觉检测、机器人视觉
 *   引导的产品发布、行业动态与观点趋势」。全站最匹配的板块是机器视觉频道
 *   https://www.chuandong.com/p/vison/(工控产品导航「机器视觉」指向处),
 *   其中两个列表页承载全部带日期的正文条目:
 *     https://www.chuandong.com/p/vison/news.html  机器视觉新闻
 *       5 个标签页(行业资讯/产品新闻/人物专访/企业动态/政策法规)以
 *       data-index 0..4 的 <div class="news-items-ul"> 面板静态平铺,共 50 条
 *       带日期条目,无分页。
 *     https://www.chuandong.com/p/vison/tech.html  机器视觉技术
 *       4 个标签页(技术百科/解决方案/故障维修/采购指南)同样静态平铺 30 条。
 *   另有 <div class="newest-news">「最新新闻」块(1 条带头图带日期 + 1 条
 *   纯链接列表,无日期),只收其中带日期的 con-item。
 *   厂商页/产品页/供求页/资料页属产品商城与供求信息(用户明确不关注),
 *   论坛 bbs.、工业视频、招聘等均不抓取。
 * - 列表条目结构(两页一致):
 *     <li class="news-list clearfix">
 *       <div class="fl img special"><a href="<绝对URL>">…</a></div>
 *       <p class="title"><a href="URL" target="_blank" title="<标题>">…</a></p>
 *       <p class="intro …">摘要…</p>
 *       <div class="news-explain …"><p class="fr mr15 time">…<span>YYYY-MM-DD</span></p></div>
 * - 频道内容混杂泛 AI/消费类(智能眼镜、无人机、自动驾驶、新能源车、固态
 *   电池、储能、扫地机器人等)与企业软文(如厂商冠名女篮)→ 输出前做
 *   相关性过滤:标题/摘要需命中机器视觉相关词(机器视觉|视觉检测|工业相机|
 *   智能相机|读码|3D相机|视觉系统|视觉引导|打光|光源选型|光学器件等)
 *   或「相机/视觉」语境且排除关键词黑名单(眼镜、自动驾驶、激光雷达、
 *   无人机、脑机接口、电动车、动力电池、储能、光伏、扫地机、女篮/冠名软文)。
 *
 * 抓取分支: B. 静态 HTML 含列表 → Node 内置 fetch 抓取 2 个列表页 + 正则
 *   解析,运行期无浏览器、无 npm 依赖。总请求 2 个,带常规 User-Agent,串行。
 *
 * 运行方式: npx tsx sites/chuandong/scraper.ts  (stdout = JSON 数组,
 *   元素 {title,url,pubDate?,summary?,source?},pubDate 形如 "YYYY/M/D H:mm:ss")
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

const LIST_PAGES = [
  { label: '机器视觉新闻', url: 'https://www.chuandong.com/p/vison/news.html' },
  { label: '机器视觉技术', url: 'https://www.chuandong.com/p/vison/tech.html' },
]

type Entry = { title: string; url: string; pubDate?: string; summary?: string; source?: string }

/** "YYYY-MM-DD" / "YYYY/M/D" → "YYYY/M/D 0:00:00";解析不出返回空串 */
function normDate(raw: string): string {
  const m = raw.match(/(\d{4})[/\-.](\d{1,2})[/\-.](\d{1,2})/)
  if (!m) return ''
  return `${+m[1]}/${+m[2]}/${+m[3]} 0:00:00`
}

function stripTags(s: string): string {
  return s
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 相关性过滤:用户关注机器视觉/视觉检测/机器人视觉引导的
 * 产品发布、行业动态与观点趋势;丢弃消费类(眼镜/无人机/自动驾驶/
 * 新能源车/储能等)与软文灌水。
 */
function isRelevant(title: string, intro: string): boolean {
  const text = `${title} ${intro}`

  // 软文/消费类/明显不相关黑名单
  const blacklist = [
    '眼镜', '自动驾驶', '智能驾驶', '辅助驾驶', '泊车', '激光雷达', '行车',
    '驾乘', 'ADAS', '无人机', '扫地机', '扫地机器人', '脑机接口',
    '电动车', '新能源汽车', '动力电池', '固态电池', '电池安全', '储能', '光伏',
    '女篮', '冠名', '篮球', '纺机', '纺织',
  ]
  if (blacklist.some((k) => text.includes(k))) return false

  // 机器视觉相关:须命中以下任一
  const keywords = [
    '机器视觉', '视觉检测', '视觉系统', '视觉引导', '视觉技术', '视觉软件',
    '视觉相机', '工业相机', '智能相机', 'AI相机', '3D相机', '3D传感',
    '读码', '视觉打光', '打光方案', '光源', '镜头', 'CCD', 'CMOS',
    '机器人工厂', '机器人视觉', '具身智能', '深度视觉', '立体视觉',
    '缺陷检测', '视觉筛选', '视觉测量', '视觉刀具', '视觉中台',
    '三维视觉', '视觉智能', '视觉应用', '视觉方案',
    '相机', '传感',
  ]
  return keywords.some((k) => text.includes(k))
}

/** 从「最新新闻」块抓取带日期的 con-item(标题/URL/日期) */
function parseNewestNews(html: string): Entry[] {
  const out: Entry[] = []
  const m = html.match(/<div class="newest-news">([\s\S]*?)<\/div>\s*<\/div>/)
  if (!m) return out
  const block = m[1] + m[0]
  const item = block.match(
    /<div class="con-item clearfix"><a[^>]*href="([^"]+)"[^>]*>[\s\S]*?<div class="info-con[^"]*"><p><a[^>]*title="([^"]+)"[\s\S]*?<p>(\d{4}-\d{2}-\d{2})<\/p>/,
  )
  if (item) {
    const [, url, title, date] = item
    out.push({ title: stripTags(title), url, pubDate: normDate(date), summary: '' })
  }
  return out
}

function parseListPage(html: string): Entry[] {
  const out: Entry[] = []
  // 逐面板切片:按 news-items-ul 面板切段,避免跨面板误配
  const panels = html.split(/<div class="news-items-ul[^"]*"/).slice(1)
  for (const panel of panels) {
    const seg = panel.split(/<div class="newest-news">|<div class="report"/)[0]
    const itemRe =
      /<p class="title"><a href="([^"]+)"[^>]*title="([^"]+)"[^>]*>([\s\S]*?)<\/a><\/p>(?:<p class="intro[^>]*>([\s\S]*?)<\/p>)?(?:[\s\S]*?<p class="fr mr15 time"><img[^>]*><span>(\d{4}-\d{2}-\d{2})<\/span>)?/g
    let m: RegExpExecArray | null
    while ((m = itemRe.exec(seg)) !== null) {
      const [, url, titleRaw, , introRaw, dateRaw] = m
      if (!url || !titleRaw) continue
      const title = stripTags(titleRaw)
      const summary = introRaw ? stripTags(introRaw).slice(0, 200) : ''
      const pubDate = dateRaw ? normDate(dateRaw) : ''
      if (!pubDate) continue // 无日期条目(旧 aspx 链接等)跳过
      if (!isRelevant(title, summary)) continue
      out.push({ title, url, pubDate, summary: summary || undefined })
    }
  }
  return out
}

async function fetchPage(url: string): Promise<string> {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9' },
    signal: AbortSignal.timeout(30_000),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`)
  return res.text()
}

async function main(): Promise<Entry[]> {
  const seen = new Set<string>()
  const all: Entry[] = []
  for (const page of LIST_PAGES) {
    let html: string
    try {
      html = await fetchPage(page.url)
    } catch (e) {
      process.stderr.write(`chuandong: 抓取失败 ${page.url}: ${(e as Error).message}\n`)
      continue
    }
    process.stderr.write(`chuandong: ${page.label} ${page.url} 解析中…\n`)
    const fromList = parseListPage(html)
    const fromNewest = parseNewestNews(html)
    for (const e of [...fromList, ...fromNewest]) {
      e.source = `中国传动网·${page.label}`
      if (seen.has(e.url)) continue
      seen.add(e.url)
      all.push(e)
    }
  }
  // 按日期倒序(数值比较,避免 "2025/3" < "2025/11" 的字典序错误)
  const ts = (s: string) => {
    const m = s.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2}) (\d{1,2}):(\d{1,2}):(\d{1,2})/)
    return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : 0
  }
  all.sort((a, b) => ts(b.pubDate ?? '') - ts(a.pubDate ?? ''))
  process.stderr.write(`chuandong: 过滤后共 ${all.length} 条\n`)
  return all
}

main()
  .then((entries) => {
    if (entries.length === 0) throw new Error('未解析到任何相关条目')
    process.stdout.write(JSON.stringify(entries) + '\n')
  })
  .catch((e) => {
    process.stderr.write(`chuandong: fatal ${(e as Error).message}\n`)
    process.exit(1)
  })
