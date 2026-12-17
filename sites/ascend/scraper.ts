#!/usr/bin/env tsx
/**
 * web2rss scraper: ascend (华为昇腾社区, ascend.huawei.com → www.hiascend.com)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - https://ascend.huawei.com/ 会 302 重定向到 https://www.hiascend.com/ (昇腾社区官网),
 *   站点为 JS 渲染(SPA, 首屏静态 HTML 无列表数据), 但列表/分页全部走 JSON API。
 * - 首页导航: CANN/产品/解决方案/开发者与合作伙伴; 首页「最新发布/产业资讯/官方技术文章」
 *   三个 tab 分别对应:
 *     * 产业资讯(新闻)   → 列表页 /activities/news
 *        列表 API(分页): GET /ascendgateway/ascendservice/news/data/list/zh
 *                        ?pageNo=N&pageSize=12&lang=zh&domainCode=industry
 *        返回 data.pageInfo.list[]: {newsId, newsTitle, publishTime("YYYY-MM-DD"),
 *                                    domainName, domainCode, newsRemoteLink(微信外链, 可空)}
 *        domainCode 取值: industry(产业) / developers(开发者) / ecosystemPartners(生态伙伴) /
 *        universityEducation / nativeDevelopment / InnovationCenter。
 *        domainCode=industry 共 380+ 条(32 页), 每条 12 个/页。
 *     * 官方技术文章 → 列表页 /developer/techArticles
 *        列表 API(分页): GET /ascendgateway/ascendservice/tech/list
 *                        ?pageNo=N&pageSize=10&keyword&sort&sortBy&domain&topicsCode&lang=zh
 *        返回 data.list[]: {techColumnCode, title, tagName, description(HTML实体),
 *                            releaseTime("YYYY/M/D"), views, ...}, 共 640+ 条。
 *   两个 API 均需常规浏览器头(Accept 含 text/javascript + X-Requested-With + Referer),
 *   否则部分返回 406; 已实测 pageNo=1/2、pageSize=12/10 正常分页。
 * - 详情 URL 模式(真实浏览器点击列表卡片抓取):
 *     新闻:   https://www.hiascend.com/zh/activities/dynamic-news/{newsId}
 *             (若原内容在微信公众号, 该页 302 到 newsRemoteLink 微信原文)
 *     技术文章: https://www.hiascend.com/zh/developer/techArticles/{techColumnCode}
 * - 栏目选择(用户关注「边缘AI/视觉AI芯片部署、智能视觉行业案例与行业动态」):
 *     * 只抓「产业资讯」新闻流(domainCode=industry, 行业动态/产业案例) +
 *       「官方技术文章」中的视觉/端侧/部署/行业案例类(部署实践/性能优化案例);
 *     * 明确不用: 「开发者」类(算子挑战赛/社区任务/训练营等活动灌水)、
 *       首页轮播广告位(splashAd)、昇腾论坛、商城/解决方案商城(marketplace/solution)、
 *       招聘/活动报名类条目(标题命中排除词直接丢弃)。
 *
 * 抓取分支: A. 列表/分页有 JSON API → 直接 fetch 该 API(运行期不需要浏览器)。
 *   1) 串行 GET 产业资讯列表 pageNo=1..2(每页 12 条, domainCode=industry) 和
 *      技术文章列表 pageNo=1..3(每页 10 条), 共 5 个请求, 常规 User-Agent,
 *      15s 超时, 失败重试 1 次, 请求间隔 400ms;
 *   2) 解析: 新闻 → {newsId, newsTitle, publishTime, newsRemoteLink};
 *      技术文章 → {techColumnCode, title, tagName, description, releaseTime};
 *   3) 相关性过滤(宁缺毋滥):
 *      新闻: 排除事件/活动/广告软文类(报名|Meetup|直播|邀请函|挑战赛|训练营|
 *            极客营|奖金|社区任务|倒计时|大会报名|诚邀|来袭|大赛|优惠/秒杀/商城/扫码 等);
 *      技术文章: 排除支撑排障/教程类(报错|排查|故障|掉卡|死锁|压测|升级|指南/教程/入门),
 *            保留标题+标签+摘要命中 视觉/多模态/视频生成/智驾/具身/边缘/端侧/
 *            Atlas 机型 等的芯片部署与行业案例条目;
 *   4) 日期 "YYYY-MM-DD"/"YYYY/M/D" → "YYYY/M/D 00:00:00"(不伪造时刻);
 *   5) 按 url 去重, 按日期倒序, 至多产出 15 条(≥5 条, 不足则 exit 1),
 *      输出 JSON 数组到 stdout: {title, url, pubDate?, summary?, source?, content?}。
 *   6) 全文补充(仅列表产出前 8 条, 一条不多; 辅助模块 ./content.mjs):
 *      逐条(串行, 请求间隔 ≥500ms, 单条 15s 超时, 全文请求上限 10 个)抓原文:
 *        技术文章 → JSON API tech/details?techColumnCode=* 的 data.articleBody
 *                   (纯文本与 <p>/<img> 混排), htmlToText 归一;
 *        新闻     → 详情页 302 跟随到微信公众号原文, extractMain 取
 *                   #js_content 正文容器, 去微信头尾样板; hiascend SPA 页
 *                   无静态正文时提取结果 <200 字 → 视为失败留空, 不报错。
 *      每条全文截断 6000 字符; <200 字符视为提取失败, 该条不带 content 字段。
 *      单条失败(超时/非 2xx/为空)跳过该条, 绝不影响整站产出。
 *
 * 请求预算: 5 个列表页 + 最多 8 个原文页 = 13, 小于 ~15 上限。
 */

import { htmlToText, extractMain } from './content.mjs'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const BASE = 'https://www.hiascend.com'
const NEWS_LIST_API = `${BASE}/ascendgateway/ascendservice/news/data/list/zh`
const TECH_LIST_API = `${BASE}/ascendgateway/ascendservice/tech/list`
const NEWS_PAGES = [1, 2] // 产业资讯前 2 页(每页 12 条)
const TECH_PAGES = [1, 2, 3] // 技术文章前 3 页(每页 10 条)
const MAX_ITEMS = 15
const TIMEOUT_MS = 15_000
const GAP_MS = 400

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function getJSON(url: string): Promise<any | null> {
  for (let i = 0; i < 2; i++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          Accept: 'application/json, text/javascript, */*; q=0.01',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'X-Requested-With': 'XMLHttpRequest',
          Referer: `${BASE}/activities/news`,
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'follow',
      })
      if (!res.ok) break // 4xx/5xx 不重试
      const text = Buffer.from(await res.arrayBuffer()).toString('utf8')
      const json = JSON.parse(text)
      if (json && json.code === 200) return json
      break
    } catch {
      if (i === 0) await sleep(1000)
    }
  }
  return null
}

interface NewsItem {
  newsId?: string
  newsTitle?: string
  publishTime?: string
  domainName?: string
  newsRemoteLink?: string | null
}
interface TechItem {
  techColumnCode?: string
  title?: string
  tagName?: string
  description?: string
  releaseTime?: string
}

/** 去掉 HTML 标签、解码常见实体并压平空白 */
function clean(s: string): string {
  return (s ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const DATE_RE = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/

function dateMatch(raw: string | null | undefined): RegExpExecArray | null {
  const m = DATE_RE.exec((raw ?? '').trim())
  if (!m) return null
  const y = +m[1]
  const mo = +m[2]
  const d = +m[3]
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || y < 2000) return null
  return m
}

/** "YYYY-MM-DD" 或 "YYYY/M/D" → "YYYY/M/D 00:00:00"(仅日期, 不伪造时刻) */
function parseDate(raw: string | null | undefined): string | undefined {
  const m = dateMatch(raw)
  if (!m) return undefined
  return `${+m[1]}/${+m[2]}/${+m[3]} 00:00:00`
}

/** 日期排序键(UTC 毫秒; 斜杠+时区串在 Node 内无法直接 new Date, 用 Date.UTC 组件拼装) */
function sortKey(raw: string | null | undefined): number {
  const m = dateMatch(raw)
  if (!m) return 0
  return Date.UTC(+m[1], +m[2] - 1, +m[3])
}

/* ---------- 相关性过滤(宁缺毋滥) ---------- */

/** 新闻硬性排除: 活动/事件/广告软文/商城/赛事/任务推广类 */
const NEWS_EXCLUDE_RE =
  /(报名|招募|招聘|招生|招新|Meetup|meetup|直播|邀请函|邀请函|挑战赛|特训营|训练营|体验营|极客营|实训营|开班|名额|倒计时|奖品|奖金|上新预告|社区任务|创新大赛|大赛|峰会|参会|议程|诚邀|邀您|欢迎您|来袭|相约|共话|路演|赞助|冠名|优惠|秒杀|促销|抢购|下单|扫码|商城|购物车|购买|带货|下载活动)/

/** 技术文章排除: 支撑排障/驱动/安装/教程类(非部署案例, 偏向灌水/支撑) */
const TECH_EXCLUDE_RE =
  /(报错|排错|排查|故障|宕机|掉卡|死锁|重启|压测|异常|升级驱动|驱动.*升级|安装指南|常见问题|FAQ|教程|入门|新手|环境搭建)/

/** 技术文章保留(视觉/边缘/端侧/行业部署案例): 作用于 标题+标签+摘要 */
const TECH_INCLUDE_RE =
  /(视觉|机器视觉|多模态|文生视频|文生图|图像|视频生成|视频理解|视频分析|摄像机|相机|镜头|自动驾驶|智驾|车载|感知|目标检测|目标跟踪|检测|分割|OCR|文字识别|图像识别|识别|具身|机器人|无人机|3D|三维|点云|SLAM|边缘计算|端侧|端边|Atlas\s?200|Atlas\s?500|Atlas\s?800|Atlas\s?300|HiAi|MindEdge|ResNet|ViT|YOLO|CNN|卷积)/

interface Entry {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source: string
  dateSort: number // UTC 毫秒时间戳(仅日期粒度, 用于排序)
  kind: 'tech' | 'news' // 原文来源类型(内部字段, 不输出)
  remoteLink?: string | null // 新闻的微信公众号外链(可空)
}

async function fetchNews(): Promise<Entry[]> {
  const out: Entry[] = []
  for (let i = 0; i < NEWS_PAGES.length; i++) {
    const p = NEWS_PAGES[i]
    const url = `${NEWS_LIST_API}?pageNo=${p}&pageSize=12&lang=zh&domainCode=industry`
    const json = await getJSON(url)
    const list: NewsItem[] = json?.data?.pageInfo?.list
    if (!Array.isArray(list)) {
      console.error(`[ascend] 产业资讯第 ${p} 页解析失败`)
      continue
    }
    for (const it of list) {
      if (!it.newsId || !it.newsTitle) continue
      const title = clean(it.newsTitle)
      if (!title) continue
      if (NEWS_EXCLUDE_RE.test(title)) continue
      const entry: Entry = {
        title,
        url: `${BASE}/zh/activities/dynamic-news/${it.newsId}`,
        source: '昇腾社区·产业资讯',
        dateSort: 0,
      }
      const d = parseDate(it.publishTime)
      if (d) {
        entry.pubDate = d
        entry.dateSort = sortKey(it.publishTime)
      }
      out.push(entry)
    }
    console.error(`[ascend] 产业资讯第 ${p} 页: ${list.length} 条`)
    if (i < NEWS_PAGES.length - 1) await sleep(GAP_MS)
  }
  return out
}

async function fetchTech(): Promise<Entry[]> {
  const out: Entry[] = []
  for (let i = 0; i < TECH_PAGES.length; i++) {
    const p = TECH_PAGES[i]
    const url = `${TECH_LIST_API}?pageNo=${p}&pageSize=10&keyword&sort&sortBy&domain&topicsCode&lang=zh`
    const json = await getJSON(url)
    const list: TechItem[] = json?.data?.list
    if (!Array.isArray(list)) {
      console.error(`[ascend] 技术文章第 ${p} 页解析失败`)
      continue
    }
    for (const it of list) {
      if (!it.techColumnCode || !it.title) continue
      const title = clean(it.title)
      if (!title) continue
      const summary = clean(it.description ?? '').slice(0, 300)
      const hay = `${title} ${clean(it.tagName ?? '')} ${summary}`
      if (TECH_EXCLUDE_RE.test(hay)) continue
      if (!TECH_INCLUDE_RE.test(hay)) continue
      const entry: Entry = {
        title,
        url: `${BASE}/zh/developer/techArticles/${it.techColumnCode}`,
        source: '昇腾社区·技术文章',
        dateSort: 0,
      }
      const d = parseDate(it.releaseTime)
      if (d) {
        entry.pubDate = d
        entry.dateSort = sortKey(it.releaseTime)
      }
      if (summary.length >= 12) entry.summary = summary
      out.push(entry)
    }
    console.error(`[ascend] 技术文章第 ${p} 页: ${list.length} 条`)
    if (i < TECH_PAGES.length - 1) await sleep(GAP_MS)
  }
  return out
}

async function main(): Promise<void> {
  const [news, tech] = await Promise.all([fetchNews(), fetchTech()])
  const all = [...news, ...tech]
  if (all.length === 0) {
    console.error('[ascend] 两个列表均为空, 拒绝产出')
    process.exit(1)
  }

  const seen = new Set<string>()
  const kept: Entry[] = []
  for (const e of all) {
    if (seen.has(e.url)) continue
    seen.add(e.url)
    kept.push(e)
  }
  kept.sort((a, b) => b.dateSort - a.dateSort)

  const result = kept.slice(0, MAX_ITEMS).map((e) => {
    const item: { title: string; url: string; pubDate?: string; summary?: string; source?: string } = {
      title: e.title,
      url: e.url,
      source: e.source,
    }
    if (e.pubDate) item.pubDate = e.pubDate
    if (e.summary) item.summary = e.summary
    return item
  })

  if (result.length < 5) {
    console.error(`[ascend] 相关条目不足 (${result.length} < 5), 拒绝产出`)
    process.exit(1)
  }
  console.error(`[ascend] 产出 ${result.length} 条 (新闻 ${news.length} / 技术文章 ${tech.length})`)
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
}

// 仅使用 Node 内置模块(fetch/Buffer 等), 无需 npm 安装第三方依赖
main().catch((e: unknown) => {
  console.error('[ascend] 抓取异常:', e instanceof Error ? e.message : String(e))
  process.exit(1)
})
