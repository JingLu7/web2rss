#!/usr/bin/env tsx
/**
 * web2rss scraper: v-club (V社区-机器智能技术交流, https://www.v-club.com/home)
 *
 * 站点观察结论(2026-12-04, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - V社区(海康机器人旗下)是 Nuxt 3 站。首页 /home 为 **SSR**:静态 HTML 内
 *   已渲染「机器视觉」域文章列表(默认 domainCode=MACHINE_VISION),共 17 条,
 *   单条结构:
 *     <div class="articleLitItem" ...>
 *       <a href="/home/article/<objId>">...
 *         <span class="item-title ...">标题</span>
 *         <div class="artileContent ...">摘要</div>
 *       ...
 *       页脚有 <span class="authorName">作者</span> 与日期(仅 YYYY-MM-DD,无时分)
 * - 客户端切换板块时走 JSON API `GET article-api/article`(需登录,匿名 7001),
 *   但有两个**匿名公开** JSON API 可用作补充:
 *     - article-api/article/permit/hot
 *         → [{id, title, brief, gmtCreate:"YYYY-MM-DD HH:mm:ss", ...}] 共5条
 *     - article-api/recommend_subject/permit/list?subjectType=0
 *         → 首页「文章专题」集合,含 releaseTime 与 objList:[{id,title}]
 *   文章详情 URL 规律(浏览器点击验证): https://www.v-club.com/home/article/<id>
 * - 与用户关注「机器视觉、视觉检测、相机/镜头/光源、机器视觉大模型、视觉算法
 *   等行业资讯」最匹配的就是首页默认的「机器视觉」板块文章流;「企业招聘、
 *   产品商城」在本站无独立列表入口(商城/认证类仅出现在侧栏推广位,不抓)。
 *   首页流中「启智杯大赛」的纯报名/赛事宣传/直播课程预告类属于活动软文,丢弃。
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch + 正则/字符串解析(运行期无需浏览器)。
 *   请求计划(顺序、正常 UA、带 1 次重试,共 ≤3 个请求):
 *     1) GET /home                            → SSR 机器视觉文章列表(主源)
 *     2) GET /article-api/article/permit/hot  → 热门文章(补充,带完整时间戳)
 *     3) GET /article-api/recommend_subject/permit/list?subjectType=0 → 专题内文章(补充)
 *
 * 过滤: 标题+摘要命中工业视觉关键词才保留(机器视觉/相机/镜头/光源/成像/检测/
 *   3D/图像/算法/VM/VisionMaster/标定…);命中排除词(招聘/报名/大赛宣传/
 *   直播预告/课程/商城/购物)的丢弃;宁缺毋滥。过滤后 <5 条则 exit(1)。
 * 只使用 node 内置模块(fetch 等),无 npm 依赖。
 */

const BASE = 'https://www.v-club.com'
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

type Entry = { title: string; url: string; pubDate?: string; summary?: string; source?: string }

/** 工业视觉相关性关键词(标题+摘要命中任一即候选) */
const KW_RE =
  /(机器视觉|视觉检测|视觉算法|视觉大模型|机器视觉大模型|工业视觉|三维视觉|3D视觉|相机|镜头|光源|成像|光学|标定|畸变|视觉|检测|图像|图片|点云|深度|轮廓仪|3D|sensor|cmos|ccd|visionmaster|\bVM\b|VMAI|halcon|算法|图像采集|读码|扫码|测温相机|canny|tiff|jpeg)/i

/** 排除:活动软文/赛事宣传/直播课程/招聘/商城等(用户不关注) */
const EXCL_RE =
  /(招聘|招人|社招|校招|求职|面试|薪资|报名|备赛|大赛|启智杯|参赛|选手|赛事|直播|开播|宣讲|课程|课时|训练营|学习营|手册|指南|Q&A|问答大全|日记|打卡|签到|积分|奖品|好礼|商城|购物车|优惠|特价|购买|促销|折扣|视频号推广)/i

function stripTags(s: string): string {
  return s
    .replace(/<[^>]*>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

async function fetchRaw(url: string): Promise<string> {
  let lastErr: unknown
  for (let i = 0; i < 2; i++) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
        headers: { 'User-Agent': UA, Accept: 'text/html,application/json;q=0.9,*/*;q=0.8' },
        redirect: 'follow',
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return await res.text()
    } catch (e) {
      lastErr = e
      await new Promise((r) => setTimeout(r, 800))
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
}

/** "2026-11-17 21:16:31" → "2026/11/17 21:16:31";仅日期则补 00:00:00 */
function toPubDate(s: string | undefined | null): string | undefined {
  if (!s) return undefined
  const m = s.trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{2}))?)?$/)
  if (!m) return undefined
  const [, y, mo, d, h = '0', mi = '0', se = '0'] = m
  return `${y}/${mo}/${d} ${h}:${mi}:${se}`
}

function articleUrl(id: number | string): string {
  return `${BASE}/home/article/${id}`
}

/** 源1: SSR 首页的机器视觉文章列表(仅日期) */
function parseHomeHtml(html: string): Entry[] {
  const out: Entry[] = []
  const blocks = html.split('<div class="articleLitItem"').slice(1)
  for (const b of blocks) {
    const href = b.match(/href="(\/home\/article\/(\d+))"/)
    const titleM = b.match(/item-title[^>]*>([^<]*)</)
    const sumM = b.match(/artileContent[^>]*>([\s\S]*?)<\/div>/)
    const authorM = b.match(/authorName[^>]*>([^<]*)</)
    const dateM = b.match(/date_time[^>]*>\s*([\d\-]{8,10})\s*</)
    if (!href || !titleM) continue
    const title = stripTags(titleM[1])
    if (!title) continue
    const summary = stripTags(sumM ? sumM[1] : '')
    const author = stripTags(authorM ? authorM[1] : '')
    out.push({
      title,
      url: `${BASE}${href[1]}`,
      pubDate: toPubDate(dateM ? dateM[1] : undefined),
      summary: summary || undefined,
      source: author ? `V社区·${author}` : 'V社区',
    })
  }
  return out
}

/** 源2: 热门公开 API(完整时间戳) */
async function fetchHot(): Promise<Entry[]> {
  const text = await fetchRaw(`${BASE}/article-api/article/permit/hot`)
  const j = JSON.parse(text)
  const data = Array.isArray(j?.data) ? j.data : []
  return data
    .filter((x) => x && x.id && x.title)
    .map((x) => ({
      title: String(x.title).trim(),
      url: articleUrl(x.id),
      pubDate: toPubDate(x.gmtCreate),
      summary: x.brief ? String(x.brief).trim() : undefined,
      source: 'V社区',
    }))
}

/** 源3: 文章专题集合(取专题内文章,标题+id,无单独日期) */
async function fetchSubjects(): Promise<Entry[]> {
  const text = await fetchRaw(`${BASE}/article-api/recommend_subject/permit/list?subjectType=0`)
  const j = JSON.parse(text)
  const data = Array.isArray(j?.data) ? j.data : []
  const out: Entry[] = []
  for (const sub of data) {
    if (!sub || !Array.isArray(sub.objList)) continue
    for (const obj of sub.objList) {
      if (!obj || !obj.id || !obj.title) continue
      out.push({
        title: String(obj.title).trim(),
        url: articleUrl(obj.id),
        summary: sub.subjectTitle ? `专题: ${sub.subjectTitle}` : undefined,
        source: 'V社区',
      })
    }
  }
  return out
}

function relevant(title: string, summary: string | undefined): boolean {
  const text = `${title} ${summary ?? ''}`
  if (EXCL_RE.test(title)) return false
  return KW_RE.test(text)
}

async function main(): Promise<void> {
  const all: Entry[] = []
  const seen = new Set<string>()
  const push = (e: Entry) => {
    if (!e.title || !e.url || seen.has(e.url)) return
    if (!relevant(e.title, e.summary)) return
    seen.add(e.url)
    all.push(e)
  }

  // 主源: SSR 首页(机器视觉默认板块,17 条,含日期)
  try {
    const html = await fetchRaw(`${BASE}/home`)
    for (const e of parseHomeHtml(html)) push(e)
  } catch (e) {
    console.error(`[skip] /home: ${(e as Error).message}`)
  }

  // 补充源(任一失败不影响整体)
  try {
    for (const e of await fetchHot()) push(e)
  } catch (e) {
    console.error(`[skip] hot API: ${(e as Error).message}`)
  }
  try {
    for (const e of await fetchSubjects()) push(e)
  } catch (e) {
    console.error(`[skip] recommend_subject API: ${(e as Error).message}`)
  }

  if (all.length < 5) {
    console.error(`fail: 与工业视觉相关的条目不足 5 条(仅 ${all.length} 条)`)
    process.exit(1)
  }
  process.stdout.write(JSON.stringify(all, null, 2) + '\n')
}

main().catch((e) => {
  console.error(`fatal: ${(e as Error).message}`)
  process.exit(1)
})
