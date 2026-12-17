#!/usr/bin/env tsx
/**
 * web2rss scraper: miit (https://www.miit.gov.cn/)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - 首页与所有栏目列表页都是"薄壳":静态 HTML 只有 ~5KB 的 layui 框架模板,
 *   真正的内容列在 <script id="<unitId>" src=".../unitbuild.js" webId=...
 *   pageId=... queryData=...> 里声明,运行时由 unitbuild.js 经 AJAX 调
 *   /api-gateway/jpaas-publish-server/front/page/build/unit 注入 HTML。
 *   用 curl 直接 GET 列表页拿不到条目(bsk get-html 也只见框架),
 *   bsk network 里只有图片 + PV 统计,无独立 JSON 列表 API。
 * - 该 build/unit 端点即"JSON API":GET 传 queryData 参数(webId/tplSetId/
 *   pageId/pageType=column/tagId=右侧内容/parseType=buildstatic),返回
 *   {success, data:{html}};html 是该栏目一页的 <li> 列表,末尾带
 *   <div class="pagination" count=.. rows=24 pageNo=.. >。
 *   分页:page.js 把 paramJson={"pageNo":n,"pageSize":24} 追加进 queryData
 *   再 GET 同一 url 即得对应页(已验证 pageNo=2 返回不同条目、pageNo 回显 2)。
 *   故抓取分支 = A. 列表走 JSON API,直接 fetch(运行期不需要浏览器)。
 *
 * - 条目结构(每个 <li class="cf"> 内含):
 *     <a class="fl" href="<绝对或相对 .html>" target="_blank" title="标题"><i></i>标题</a>
 *     <span class="fr">YYYY-MM-DD</span>   (政策解读栏目该 span 内还带
 *      <font class="zc">政策</font> 与隐藏的相关政策 dl;本脚本只取主链接与首个日期)
 *   href 相对/绝对混用,统一规整为 https://www.miit.gov.cn 绝对地址。
 *
 * 用户关注「工信部:智能制造、机器视觉、工业传感器等产业政策、标准与行业动态」
 * 对应的 3 个栏目(pageId 均取自各列表页薄壳的 queryData):
 *     最新政策  /xwfb/zxzc/index.html   pageId 42cd38164cb6441a84bdfa441909e15e  (产业政策, count 548)
 *     政策解读  /zwgk/zcjd/index.html   pageId 1b56e5adc362428299dfc3eb444fe23a  (标准/政策解読, count 980)
 *     工信动态  /xwfb/gxdt/index.html   pageId ca517c97303b40cf80bd668b35f6148f  (行业动态, count 1420)
 *   明确不用:部领导活动/人事任免/部内学习·巡视·动员/政务服务(ythzxfw)/
 *   互动交流/广告商城招聘 —— 其中"工信动态"是被聚合的混合流,故额外套
 *   领域关键词正筛 + 人事广告负筛;两个政策/标准栏目本身即用户要的"产业政策/标准",
 *   只做负筛、不限领域(避免把"等"字涵盖的其它工业政策误删)。
 *
 * 抓取分支: A. 列表有 JSON API → 直接 fetch build/unit(运行期不需要浏览器)。
 *   1) 3 栏目 × 各 2 页(每页 24,共 144 条原始,= 各栏目前 2 页),串行、间隔 400ms;
 *   2) 解析每页 html 的 <li> 主链接 + 日期;
 *   3) 规整:剥标签/实体、href → https 绝对地址、"YYYY-MM-DD" → "YYYY/M/D 0:00:00";
 *   4) 过滤:标题命中 人事任免/广告/商城/招聘 → 丢;
 *      "工信动态"另需标题命中领域关键词(智能制造/机器视觉/传感器/工业/通信/汽车…)才留;
 *   5) 按 url 去重、按日期倒序、封顶 40 条,输出 JSON 数组到 stdout。
 *
 * 产出: 预计 30~40 条;pubDate 精确到日(官方列表只给日期,时分秒以 0 补);
 *        url 绝对地址。
 * 请求预算: 6 个 build/unit(3×2 页),串行,正常 UA + Referer,栏目间隔 400ms。
 */

type Entry = {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
}

interface Channel {
  name: string
  pageId: string
  pages: number
  /** true = 额外要求标题命中领域关键词(用于聚合的混合流) */
  domainGate: boolean
  referer: string
}

const CHANNELS: Channel[] = [
  {
    name: '最新政策',
    pageId: '42cd38164cb6441a84bdfa441909e15e',
    pages: 2,
    domainGate: false,
    referer: 'https://www.miit.gov.cn/xwfb/zxzc/index.html',
  },
  {
    name: '政策解读',
    pageId: '1b56e5adc362428299dfc3eb444fe23a',
    pages: 2,
    domainGate: false,
    referer: 'https://www.miit.gov.cn/zwgk/zcjd/index.html',
  },
  {
    name: '工信动态',
    pageId: 'ca517c97303b40cf80bd668b35f6148f',
    pages: 2,
    domainGate: true,
    referer: 'https://www.miit.gov.cn/xwfb/gxdt/index.html',
  },
]

const BASE = 'https://www.miit.gov.cn'
const API = `${BASE}/api-gateway/jpaas-publish-server/front/page/build/unit`
const WEB_ID = '8d828e408d90447786ddbe128d495e9e'
const TPL_SET_ID = '209741b2109044b5b7695700b2bec37e'
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const TIMEOUT_MS = 20_000
const PAGE_SIZE = 24
const FINAL_LIMIT = 40

/** 剥离部委名,避免"工业和信息化部"里的"工业"被当作领域信号(否则内部学习/政治类也会被混入) */
const ORGNAME_RE = /工业和信息化部|工信部|部党组|部属|党组理论学习/g

/** 领域关键词(工信核心:智能制造/机器视觉/传感器/工业/通信/汽车/半导体/软件/标准…) */
const DOMAIN_RE =
  /智能|制造|工业|产业|机器人|人工智能|传感|机器视觉|视觉|信息通信|通信|电信|互联网|物联网|5G|6G|算力|数据中心|芯片|集成电路|半导体|电子|软件|汽车|新能源|卫星|无线电|计量|标准|规范|新质生产力|中小企业|网联|数字|准入|目录|中试/

/** 负筛:人事任免/广告软文/商城/招聘(标题命中即丢) */
const EXCLUDE_RE =
  /任免|任命|免职|任职|人事|干部|招聘|招考|招录|广告|软文|商城|招租|促销|征订|订阅/

/** 内部党建/机关事务类(巡视/警示/理论学习/中心组等,近似"人事任免"类,各栏目通用负筛) */
const INTERNAL_RE =
  /巡视|警示教育|理论学习|中心组|部党组|党组学习|高校热议|传达学习|动员部署|专题党课|民主生活会/

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const decodeEntities = (s: string): string =>
  s
    .replace(/&#(\d+);/g, (_, d) => {
      const c = Number(d)
      return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ''
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => {
      const c = parseInt(h, 16)
      return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ''
    })
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')

const stripTags = (s: string): string => decodeEntities(s).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim()

/** 相对/绝对 href → https 绝对地址;解析失败返回空串 */
function toAbs(u: string | undefined): string {
  if (!u) return ''
  let t = u.trim()
  if (!t) return ''
  if (t.startsWith('//')) t = 'https:' + t
  if (t.startsWith('http:')) t = t.replace(/^http:\/\//, 'https://')
  if (t.startsWith('https://')) {
    const host = t.replace(/^https:\/\//, '').split('/')[0]
    if (!host.includes('miit.gov.cn')) return '' // 只留本站
    return t
  }
  if (t.startsWith('/')) return BASE + t
  return ''
}

/** "YYYY-MM-DD"(北京时间,列表只给日期)→ "YYYY/M/D 0:00:00";解析不出返回 undefined */
function normalizeDate(s: string | undefined): string | undefined {
  if (!s) return undefined
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s.trim())
  if (!m) return undefined
  const [, y, mo, d] = m
  const Y = Number(y), M = Number(mo), D = Number(d)
  if (Y < 2000 || Y > 2100 || M < 1 || M > 12 || D < 1 || D > 31) return undefined
  return `${Y}/${M}/${D} 0:00:00`
}

/** 取排序用的原始日期(YYYY-MM-DD,字典序即时间序);解析不出返回 '' */
function sortKey(s: string | undefined): string {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec((s ?? '').trim())
  if (!m) return ''
  const [, y, mo, d] = m
  const pad = (x: string) => x.padStart(2, '0')
  return `${m[1]}-${pad(m[2])}-${pad(m[3])}`
}

/** GET build/unit 一页,返回 html(失败/非成功返回 null) */
async function fetchUnitHtml(ch: Channel, pageNo: number): Promise<string | null> {
  const params: Record<string, string> = {
    parseType: 'buildstatic',
    webId: WEB_ID,
    tplSetId: TPL_SET_ID,
    pageType: 'column',
    tagId: '右侧内容',
    pageId: ch.pageId,
    paramJson: JSON.stringify({ pageNo, pageSize: PAGE_SIZE }),
  }
  const qs = new URLSearchParams(params).toString()
  const url = `${API}?${qs}`
  for (let i = 0; i < 2; i++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          'Accept': 'application/json, text/plain;q=0.9, */*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          Referer: ch.referer,
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'follow',
      })
      if (!res.ok) break
      const body = (await res.json()) as { success?: boolean; data?: { html?: string } }
      if (body.success && typeof body.data?.html === 'string') return body.data.html
      break
    } catch {
      if (i + 1 < 2) await sleep(1000)
    }
  }
  return null
}

const LI_RE = /<li\b[^>]*>[\s\S]*?<\/li>/g

/** 解析一页 html → 候选条目(未过滤);每条含 {href,title,date,block} */
function parseItems(html: string): Array<{ href: string; title: string; date: string }> {
  const out: Array<{ href: string; title: string; date: string }> = []
  for (const m of html.matchAll(LI_RE)) {
    const block = m[0]
    const tagM = /<a\b[^>]*class="fl"[^>]*>/.exec(block)
    if (!tagM) continue
    const tag = tagM[0]
    const href = /href="([^"]*)"/.exec(tag)?.[1] ?? ''
    if (!/\.(html|htm)$/i.test(href)) continue
    let title = /title="([^"]*)"/.exec(tag)?.[1] ?? ''
    if (!title) {
      const after = tagM.index + tag.length
      const close = block.indexOf('</a>', after)
      title = stripTags(block.slice(after, close))
    }
    const dateM = /(\d{4}-\d{2}-\d{2})/.exec(block)
    out.push({ href, title: stripTags(title), date: dateM?.[1] ?? '' })
  }
  return out
}

async function main(): Promise<void> {
  const candidates: Array<{ e: Entry; sortDate: string }> = []

  for (const ch of CHANNELS) {
    let keptInCh = 0
    let totalInCh = 0
    for (let pageNo = 1; pageNo <= ch.pages; pageNo++) {
      const html = await fetchUnitHtml(ch, pageNo)
      if (!html) {
        console.error(`[miit] ${ch.name} 第${pageNo}页 拉取失败`)
        break
      }
      for (const it of parseItems(html)) {
        totalInCh++
        const url = toAbs(it.href)
        if (!url) continue
        if (!it.title) continue
        // 负筛:人事任免/广告/商城/招聘
        if (EXCLUDE_RE.test(it.title)) continue
        // 负筛:内部党建/机关事务类(各栏目通用)
        if (INTERNAL_RE.test(it.title)) continue
        // 混合流(工信动态)需领域关键词正筛(先剥离部委名,避免"工业"误判)
        if (ch.domainGate && !DOMAIN_RE.test(it.title.replace(ORGNAME_RE, ''))) continue
        const e: Entry = { title: it.title, url }
        const pub = normalizeDate(it.date)
        if (pub) e.pubDate = pub
        e.source = `工信部-${ch.name}`
        candidates.push({ e, sortDate: sortKey(it.date) })
        keptInCh++
      }
      await sleep(400) // 轻量限速,克制请求
    }
    console.error(`[miit] ${ch.name}: 原始 ${totalInCh} 条,保留 ${keptInCh} 条(前 ${ch.pages} 页)`)
  }

  // 按日期倒序(无日期的沉底),url 去重
  candidates.sort((a, b) => (a.sortDate < b.sortDate ? 1 : a.sortDate > b.sortDate ? -1 : 0))
  const seen = new Set<string>()
  const result: Entry[] = []
  for (const c of candidates) {
    if (seen.has(c.e.url)) continue
    seen.add(c.e.url)
    result.push(c.e)
    if (result.length >= FINAL_LIMIT) break
  }

  if (result.length < 5) {
    console.error(`[miit] 有效条目不足(${result.length} < 5),拒绝产出`)
    process.exit(1)
  }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
}

// 仅使用 Node 内置 fetch,无第三方依赖
main().catch((e: unknown) => {
  console.error('[miit] 抓取异常:', e instanceof Error ? e.message : String(e))
  process.exit(1)
})
