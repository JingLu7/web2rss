#!/usr/bin/env tsx
/**
 * web2rss scraper: jazzyear (甲子光年 / 中国科技产业智库, https://www.jazzyear.com/)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - 全站为服务端渲染(SSR):首页与各列表页的初始 HTML 即含完整文章卡片
 *   (<a href="./article_info.html?id=N"> + .title font-18 + <span class="time">YYYY-MM-DD</span>),
 *   bsk network 中没有任何 /api/、.json XHR 请求(仅静态资源与 cnzz/hm 统计脚本),
 *   不需要 JS 渲染(chromium --dump-dom 不可行也无必要)。
 * - 栏目:article_list.html?type=1..6 = 甲小姐对话/洞见/破局者/7x24h/甲子视频/不止IPO,
 *   支持 &page=N 分页(每页 9 条,服务端换页)。
 * - 站内搜索 search_article.html?keyword=<kw>&type=1|2&page=N 也是 SSR 静态 HTML:
 *   对文章正文做全文匹配(标题不含关键词也能命中);type=1 返回文章卡片,
 *   type=2 返回研究/报告卡片(study_info.html?id=N,type=2 的卡片无日期? —— 实测有
 *   <span class="time">),type=3 返回空。
 * - 「机器视觉与AI视觉」是本站的小众细分:首页/栏目列表页标题里几乎没有,
 *   但站内搜索能稳定召回,且召回集混入大量仅正文偶尔提及的泛 AI 文章
 *   (世界模型、具身智能、AI算力等),必须二次核对正文才能区分:
 *     article_info.html?id=N 正文在 <div class="article-message"> … <ul class="article-data-box">,
 *     自身日期为页面里第一个 <span class="time">YYYY-MM-DD</span>(相关栏是 div,不冲突);
 *     study_info.html?id=N 无正文、meta description 是报告摘要。
 *
 * 抓取分支: B. 列表为静态 HTML → fetch + 正则解析(运行期不需要浏览器)。
 *   两段式(为在 ~15 请求预算内既找全又过滤):
 *   1) 发现:4 个机器视觉主题关键词(机器视觉/工业视觉/缺陷检测/视觉检测)各取搜索
 *      type=1 第 1 页 + 工业视觉 type=2 第 1 页(共 5 个请求,命中 3 份工业视觉
 *      研究报告),收集候选 id/标题/日期,按「被多少个结果集命中 + 日期」排序;
 *   2) 核验:对候选取前 9 篇抓正文(9 个请求),统计正文「机器视觉强相关词」
 *      命中总数,≥4 保留(实测相关文 5~29 次,无关泛 AI 文 ≤3 次);
 *   报告(study)标题命中 视觉 词即保留(如《中国工业视觉技术实践系列报告》),
 *   日期用搜索卡片里的 .time;正文类条目摘要取正文前 ~160 字。
 *   正常路径共 14 个请求(≤15 预算);不足 5 条时兜底再翻搜索第 2 页补核验
 *   (最多多 2 个搜索页 + 4 个正文页)。
 *
 * 过滤(宁缺毋滥,剔除与关注点无关及禁用栏目):
 *   - 关注点:机器视觉与AI视觉产业、落地案例、观点趋势的深入分析
 *     → 正文强相关词表(机器视觉/工业视觉/AI视觉/3D视觉/视觉检测/缺陷检测/
 *     视觉识别/视觉测量/视觉定位/工业相机/CCD/CMOS/结构光/视觉系统/计算机视觉…)
 *     命中 ≥4 次才算深入分析;1~3 次的泛提及丢弃。
 *   - 黑名单(标题命中即丢):企业招聘(招聘/岗位/内推/简历/兼职)、
 *     广告软文(软文/广告/促销/折扣/抢购/招商)、产品商城(商城/购物车/采购/
 *     招投标/经销)、灌水水文(签到/灌水/公告/求大佬)。
 *   - 7x24h 快讯、榜单、活动、招聘(招贤纳士)等栏目不进入候选集,天然排除;
 *     「不止IPO」财务分析等与机器视觉无关的命中会被正文阈值过滤。
 *   - 按发布日期(YYYY-M-D)倒序输出;去重;不足 5 条 exit(1)。
 *
 * 仅用 node 内置模块(fetch)。请求间隔 300ms、带常规 User-Agent,不并发。
 * 输出:JSON 数组到 stdout,元素 {title, url, pubDate?, summary?, source?}。
 */

const BASE = 'https://www.jazzyear.com'
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

type Card = { kind: 'article' | 'study'; id: string; title: string; time: string }
type Entry = { title: string; url: string; pubDate?: string; summary?: string; source?: string }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
let requestCount = 0

async function getHtml(path: string): Promise<string> {
  requestCount++
  const res = await fetch(BASE + path, {
    signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9',
    },
    redirect: 'follow',
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${path}`)
  return res.text()
}

function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
}

function stripTags(s: string): string {
  return decodeEntities(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
}

/** 从一页搜索结果 HTML 解析卡片(文章/报告) */
function parseSearchCards(html: string): Card[] {
  const cards: Card[] = []
  const re = /<a [^>]*href="\.\/(article_info|study_info)\.html\?id=(\d+)"[^>]*>([\s\S]*?)<\/a>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(html))) {
    const body = m[3]
    const t = body.match(/class="title font-18">([\s\S]*?)<\/div>/)
    const d = body.match(/<span class="time">(\d{4}-\d{1,2}-\d{1,2})<\/span>/)
    const title = t ? stripTags(t[1]).replace(/[|｜]\s*甲子光年\s*$/, '') : ''
    if (!title) continue
    cards.push({ kind: m[1] === 'study_info' ? 'study' : 'article', id: m[2], title, time: d ? d[1] : '' })
  }
  return cards
}

/** 机器视觉强相关词(正文命中统计用;小写匹配) */
const STRONG = [
  '机器视觉', '工业视觉', 'ai视觉', 'ai 视觉', '视觉ai', '机器视觉系统', '机器视觉方案',
  '3d视觉', '三维视觉', '立体视觉', '机器之眼', '视觉检测', '视觉识别', '视觉测量', '视觉定位',
  '视觉大模型', '视觉算法', '视觉系统', '视觉传感器', '视觉传感', '视觉技术', '视觉方案',
  '视觉质检', '视觉芯片', '视觉模型', '智能视觉', '计算机视觉', 'machine vision',
  '光学相机', '工业相机', 'ccd', 'cmos', '结构光', '深度相机', '双目',
]

const bodyScore = (text: string): number => {
  const t = text.toLowerCase()
  let n = 0
  for (const k of STRONG) n += t.split(k).length - 1
  return n
}

/** 黑名单:企业招聘 / 广告软文 / 产品商城 / 灌水水文(标题命中即丢) */
const BLACK = [
  '招聘', '招贤纳士', '岗位', '内推', '简历', '求职', '兼职',
  '软文', '广告', '促销', '折扣', '抢购', '招商', '报名', '限时优惠',
  '商城', '购物车', '采购', '招投标', '经销商', '批发',
  '签到', '灌水', '公告', '求大佬', '求推荐', '小白',
]
const isBlacklisted = (title: string): boolean =>
  BLACK.some((k) => title.includes(k))

/** 报告标题命中视觉词(研究类,直接视为关注内容) */
const isVisionTitle = (title: string): boolean =>
  /机器视觉|工业视觉|ai视觉|ai 视觉|视觉检测|机器之眼|计算机视觉|machine vision/i.test(title)

const normDate = (d: string): string => {
  // "YYYY-MM-DD" -> "YYYY/M/D"
  const m = d.match(/^(\d{4})-?(\d{1,2})-?(\d{1,2})$/)
  return m ? `${+m[1]}/${+m[2]}/${+m[3]}` : ''
}

async function main(): Promise<void> {
  // ---------- 1) 发现:关键词 × 搜索类型,收集候选 ----------
  const discoveries: { keyword: string; type: number; page: number }[] = [
    { keyword: '机器视觉', type: 1, page: 1 },
    { keyword: '工业视觉', type: 1, page: 1 },
    { keyword: '缺陷检测', type: 1, page: 1 },
    { keyword: '视觉检测', type: 1, page: 1 },
    { keyword: '工业视觉', type: 2, page: 1 }, // 报告(reports)
  ]

  const cand = new Map<string, Card & { hits: number }>()
  const addCards = (cards: Card[]) => {
    for (const c of cards) {
      if (isBlacklisted(c.title)) continue
      const prev = cand.get(c.id)
      if (prev) {
        prev.hits++
        if (c.time && !prev.time) prev.time = c.time
      } else {
        cand.set(c.id, { ...c, hits: 1 })
      }
    }
  }

  for (const d of discoveries) {
    const url = `/search_article.html?keyword=${encodeURIComponent(d.keyword)}&type=${d.type}&page=${d.page}`
    try {
      const html = await getHtml(url)
      addCards(parseSearchCards(html))
    } catch (e) {
      console.error(`warn: 发现请求失败 ${url}: ${(e as Error).message}`)
    }
    await sleep(300)
  }

  /** 核验一篇候选文章正文;返回 entry 或 null */
  let verifyBudget = 9
  const verified = new Set<string>()
  const entries: Entry[] = []
  const addEntry = (e: Entry) => {
    if (entries.some((x) => x.url === e.url)) return
    entries.push(e)
  }

  const verifyArticle = async (c: Card, summarySource?: string): Promise<void> => {
    if (verified.has(c.id) || verifyBudget <= 0) return
    verified.add(c.id)
    verifyBudget--
    let url = `/article_info.html?id=${c.id}`
    let html: string
    try {
      html = await getHtml(url)
    } catch (e) {
      console.error(`warn: 正文请求失败 ${url}: ${(e as Error).message}`)
      return
    }
    await sleep(300)
    // 正文
    const bodyHtml = html.match(/<div class="article-message">([\s\S]*?)<\/ul>/)?.[1] ?? ''
    const score = bodyScore(stripTags(bodyHtml))
    if (score < 4) {
      console.error(`debug: id=${c.id} score=${score} 丢弃: ${c.title}`)
      return
    }
    const tm = html.match(/<span class="time">(\d{4}-\d{1,2}-\d{1,2})<\/span>/)
    const pub = normDate(tm ? tm[1] : c.time) || undefined
    const summary = stripTags(bodyHtml).slice(0, 160)
    addEntry({
      title: c.title,
      url: BASE + url,
      pubDate: pub,
      summary: summary || undefined,
      source: '甲子光年',
    })
    void summarySource
  }

  // 文章候选按 (命中集数 desc, 日期 desc) 排序,取前 9 篇核验
  const articles = [...cand.values()].filter((c) => c.kind === 'article').sort((a, b) =>
    b.hits - a.hits || (b.time || '').localeCompare(a.time || ''),
  )
  for (const c of articles.slice(0, 9)) {
    await verifyArticle(c)
  }

  // 报告候选:标题命中视觉词即保留(日期取搜索卡片)
  for (const c of cand.values()) {
    if (c.kind !== 'study') continue
    if (!isVisionTitle(c.title)) continue
    addEntry({
      title: c.title,
      url: `${BASE}/study_info.html?id=${c.id}`,
      pubDate: normDate(c.time) || undefined,
      source: '甲子光年·研究报告',
    })
  }

  // ---------- 兜底:不足 5 条时再翻搜索第 2 页补核 ----------
  if (entries.length < 5) {
    const extra: { keyword: string; type: number }[] = [
      { keyword: '机器视觉', type: 1 },
      { keyword: '缺陷检测', type: 1 },
    ]
    let extraCards: Card[] = []
    for (const d of extra) {
      const url = `/search_article.html?keyword=${encodeURIComponent(d.keyword)}&type=${d.type}&page=2`
      try {
        extraCards = extraCards.concat(parseSearchCards(await getHtml(url)))
      } catch (e) {
        console.error(`warn: 兜底搜索失败 ${url}: ${(e as Error).message}`)
      }
      await sleep(300)
    }
    // 新增候选按日期 desc,最多再核验 4 篇
    const fresh = extraCards
      .filter((c) => c.kind === 'article' && !verified.has(c.id) && !isBlacklisted(c.title))
      .sort((a, b) => (b.time || '').localeCompare(a.time || ''))
      for (const c of fresh.slice(0, 4)) {
        const card = { ...c, hits: 1 }
        await verifyArticle(card)
        if (entries.length >= 5 && verifyBudget <= 0) break
      }
  }

  // ---------- 输出 ----------
  const byDate = (e: Entry) => (e.pubDate || '').split('/').map(Number)
  entries.sort((a, b) => {
    const da = byDate(a), db = byDate(b)
    for (let i = 0; i < 3; i++) {
      if ((db[i] || 0) !== (da[i] || 0)) return (db[i] || 0) - (da[i] || 0)
    }
    return a.url.localeCompare(b.url)
  })

  if (entries.length < 5) {
    console.error(`jazzyear: 相关条目不足 5 条(仅 ${entries.length} 条),放弃生成`)
    process.exit(1)
  }
  console.log(JSON.stringify(entries, null, 2))
  console.error(`jazzyear: 完成,共 ${requestCount} 个请求,保留 ${entries.length} 条`)
}

main().catch((e) => {
  console.error(`jazzyear: 失败: ${(e as Error).message}`)
  process.exit(1)
})
