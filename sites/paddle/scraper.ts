#!/usr/bin/env tsx
/**
 * web2rss scraper: paddle (https://www.paddlepaddle.org.cn/ — 飞桨 PaddlePaddle 开源深度学习平台)
 *
 * 站点观察结论(2026-12-05 生成, 2026-12-08 维护复核, curl/bsk 真实浏览器对照):
 * - 官网为 React SPA,首页静态 HTML 仅 ~5.6KB 外壳(JS 渲染),新闻列表全部走 XHR。
 * - 两个可用 JSON API(均不支持分页参数,固定返回 curated 列表):
 *   1) GET https://www.paddlepaddle.org.cn/platform/page/data?requestUrl=%2FpaddleIndex
 *      (受 BAIDU_WAF/OpenRASP 防护,裸请求返回空体;必须带 UA + Referer)
 *      → result.pageData.news: { list:[{title, timeText:"YYYY.MM.DD", link}],
 *          carousel:[{title, timeText, link}] }
 *      即官网首页「资讯」栏目策展列表(含最新条目)。
 *   2) GET https://www.paddlepaddle.org.cn/platform/news/getNewsRecommend?module=PaddleOrg&category=24
 *      (仅 UA 即可)→ result:[{id,title,link,pubTime,catId,abs,...}]
 *      即「资讯-技术分享」(catId=24)推荐列表。
 * - 详情地址两类:
 *   a) 站内 /support/news?action=detail&id=<num>:静态 HTML 内嵌
 *      `var serverRenderData = {...}` JSON,result.content 为正文 HTML 片段
 *      (2026-12-08 复核:可直接 fetch 解析,无需浏览器)。
 *   b) 外链 mp.weixin.qq.com 公众号文章:静态 HTML 含 <div id="js_content">
 *      正文容器(2026-12-08 复核:可直接 fetch,无需浏览器)。
 * - 明确不用:「活动一览/其他」分类(活动报名/灌水倾向)、招聘、商城、广告软文
 *   (列表中混有百度系广告:营收工具、AI简历神器、AICA 架构师培训等,用负向词过滤)。
 *
 * 抓取分支:
 *   1) fetch paddleIndex(UA+Referer)→ pageData.news.list + carousel;
 *   2) fetch getNewsRecommend(UA)→ result[];
 *   3) 两路合并,按绝对 URL 去重;
 *   4) 过滤:先丢弃广告/商城/招聘/灌水条目(负向词),再仅保留与
 *      「开源AI平台:视觉大模型、目标检测/OCR/缺陷检测算法、机器视觉教程与开源动态」
 *      相关的条目(正向词),宁缺毋滥;
 *   5) 按发布时间倒序;
 *   6) 对前 8 条抓取原文正文(串行,单条 15s 超时,请求间隔 ≥500ms,
 *      正文请求 ≤8):站内详情页解析 serverRenderData.content,
 *      公众号解析 js_content,HTML→纯文本(块级换行、合并空白),
 *      截断 6000 字符,<200 字符视为提取失败(该条 content 缺省,不报错)。
 *
 * 产出: JSON 数组 {title,url,pubDate?,summary?,content?,source?} 到 stdout(仅 JSON,
 *        日志一律走 stderr)。条目 ≥5 才输出。
 * 请求预算: 2(列表接口)+ ≤8(详情正文)≤ 10,正常 User-Agent,串行不并发。
 * 仅使用 Node 内置模块(fetch/AbortSignal)与本地 content.mjs,无第三方依赖。
 */

import { extractBody, trimNoise } from './content.mjs'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const BASE = 'https://www.paddlepaddle.org.cn'
const SOURCE = '飞桨PaddlePaddle官网'
const TIMEOUT_MS = 20_000
const MIN_ITEMS = 5
const MAX_CONTENT_ENTRIES = 8
const CONTENT_TIMEOUT_MS = 15_000
const CONTENT_MAX_LEN = 6_000
const CONTENT_MIN_LEN = 200
const REQ_INTERVAL_MS = 600

type Entry = {
  title: string
  url: string
  pubDate?: string
  summary?: string
  content?: string
  source?: string
}

/** 日志一律走 stderr,保持 stdout 纯 JSON */
const log = (...args: unknown[]): void => console.error(...args)

/** 内置 fetch 抓取 JSON;网络错误退避重试 1 次,4xx/5xx 不重试,失败返回 null */
async function fetchJson(
  url: string,
  extraHeaders: Record<string, string> = {},
): Promise<any | null> {
  for (let i = 0; i < 2; i++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          Accept: 'application/json, text/plain, */*',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'Sec-Fetch-Dest': 'empty',
          'Sec-Fetch-Mode': 'cors',
          'Sec-Fetch-Site': 'same-origin',
          ...extraHeaders,
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'follow',
      })
      if (!res.ok) break
      const text = await res.text()
      if (!text) break
      return JSON.parse(text)
    } catch {
      if (i === 0) await new Promise((r) => setTimeout(r, 1500))
    }
  }
  return null
}

/** 站内相对地址补全为绝对地址;外部 URL 原样返回 */
function absUrl(link: string): string {
  const s = String(link ?? '').trim()
  if (!s) return ''
  if (/^https?:\/\//i.test(s)) return s
  if (s.startsWith('//')) return `https:${s}`
  if (s.startsWith('/')) return `${BASE}${s}`
  return `${BASE}/${s}`
}

/** "2025.05.09" / "2025-05-09" → "2025/5/9 0:00:00";解析失败返回 undefined */
function dayToDate(s: string): string | undefined {
  const m = String(s ?? '').match(/^(\d{4})[.\-/](\d{1,2})[.\-/](\d{1,2})/)
  if (!m) return undefined
  const [, y, mo, d] = m
  return `${y}/${+mo}/${+d} 0:00:00`
}

/** "2024-09-06 03:18" / "2024-09-06 03:18:00" → "2024/9/6 3:18:00";失败时降级到天 */
function fullToDate(s: string): string | undefined {
  const m = String(s ?? '').match(
    /^(\d{4})-?(\d{1,2})-?(\d{1,2})(?:\s+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/,
  )
  if (!m) return undefined
  const [, y, mo, d, h = '0', mi = '0', se = '0'] = m
  return `${y}/${+mo}/${+d} ${+h}:${+mi}:${+se}`
}

/** 负向词:广告软文、商城、招聘、公关/活动灌水 —— 命中即丢弃 */
const EXCLUDE_RE =
  /单店|酒店|营收|收益精灵|简历|求职|应聘|招聘|实习|校招|AICA|首席AI架构师|强化营|落地营|开班|招生|获奖|正式揭晓|世界互联网大会|数字人|商城|购物|优惠/i

/** 正向词:与「开源AI平台:视觉大模型、目标检测/OCR/缺陷检测算法、机器视觉教程与开源动态」相关 */
const KEEP_RE =
  /飞桨|PaddlePaddle|PaddleOCR|ChatOCR|PaddleX|PaddleDetection|PaddleSeg|PaddleMIX|PaddleClas|PaddleFormers|OCR|目标检测|缺陷检测|机器视觉|视觉|分割|图像|多模态|开源/i

/**
 * 抓取单条原文正文(串行调用;失败/超时/过短返回 null,绝不抛出)。
 */
async function fetchEntryContent(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        Referer: `${BASE}/`,
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'cross-site',
        'Upgrade-Insecure-Requests': '1',
      },
      signal: AbortSignal.timeout(CONTENT_TIMEOUT_MS),
      redirect: 'follow',
    })
    if (!res.ok) {
      log(`content: ${url} → HTTP ${res.status},跳过`)
      return null
    }
    const html = await res.text()
    const body = extractBody(html)
    if (!body) {
      log(`content: ${url} → 未提取到正文容器,跳过`)
      return null
    }
    const cleaned = trimNoise(body)
    if (cleaned.length < CONTENT_MIN_LEN) {
      log(`content: ${url} → 正文过短(${cleaned.length} 字符),跳过`)
      return null
    }
    // 截断到 6000 字符,尽量在句子边界收尾
    let out = cleaned.slice(0, CONTENT_MAX_LEN)
    const cut = Math.max(
      out.lastIndexOf('。'),
      out.lastIndexOf('！'),
      out.lastIndexOf('？'),
      out.lastIndexOf('.'),
      out.lastIndexOf('\n'),
    )
    if (cut > CONTENT_MAX_LEN * 0.6) out = out.slice(0, cut)
    return out
  } catch (err: any) {
    log(`content: ${url} → 抓取失败(${err?.message ?? err}),跳过`)
    return null
  }
}

const main = async (): Promise<void> => {
  // 1) 首页「最新资讯」策展列表(WAF 需 Referer)
  const indexData = await fetchJson(
    `${BASE}/platform/page/data?requestUrl=%2FpaddleIndex`,
    { Referer: `${BASE}/` },
  )
  // 2) 资讯-技术分享(catId=24)推荐列表
  const recommendData = await fetchJson(
    `${BASE}/platform/news/getNewsRecommend?module=PaddleOrg&category=24`,
  )

  if (!indexData && !recommendData) {
    console.error('paddle: 两个资讯接口均抓取失败')
    process.exit(1)
  }

  const raw: { title: string; url: string; pubDate?: string; summary?: string }[] = []
  const seenUrl = new Set<string>()
  const push = (title: string, link: string, pubDate?: string, summary?: string) => {
    const t = String(title ?? '').trim()
    const u = absUrl(link)
    if (!t || !u) return
    if (seenUrl.has(u)) return
    seenUrl.add(u)
    raw.push({ title: t, url: u, pubDate, summary: summary?.trim() || undefined })
  }

  // —— 来源 1: paddleIndex → pageData.news ——
  const news = indexData?.result?.pageData?.news
  if (news) {
    for (const it of news.list ?? []) {
      push(it.title, it.link, dayToDate(it.timeText))
    }
    for (const it of news.carousel ?? []) {
      push(it.title, it.link, dayToDate(it.timeText))
    }
  }

  // —— 来源 2: getNewsRecommend ——
  for (const it of recommendData?.result ?? []) {
    push(it.title, it.link, fullToDate(it.pubTime) ?? dayToDate(it.pubTime), it.abs)
  }

  // —— 过滤:先排除广告/招聘/公关,再保留兴趣相关 ——
  const kept = raw.filter(
    (e) => !EXCLUDE_RE.test(e.title) && KEEP_RE.test(e.title),
  )

  // —— 按发布时间倒序(有日期的在前,缺日期的按原顺序排最后)——
  const ts = (e: Entry): number => {
    const m = /^(\d{4})\/(\d{1,2})\/(\d{1,2})[ ](\d{1,2}):(\d{1,2}):(\d{1,2})/.exec(
      e.pubDate ?? '',
    )
    if (!m) return 0
    return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])
  }
  const dated = kept.filter((e) => ts(e) !== 0).sort((a, b) => ts(b) - ts(a))
  const dateless = kept.filter((e) => ts(e) === 0)
  const entries: Entry[] = [...dated, ...dateless].map((e) => ({ ...e, source: SOURCE }))

  if (entries.length < MIN_ITEMS) {
    console.error(`paddle: 过滤后仅 ${entries.length} 条(<${MIN_ITEMS}),放弃输出`)
    process.exit(1)
  }

  // —— 正文抓取:仅前 8 条,串行,单条失败不影响整体 ——
  const targets = entries.slice(0, MAX_CONTENT_ENTRIES)
  log(`content: 开始为前 ${targets.length} 条抓取正文(串行,间隔 ≥${REQ_INTERVAL_MS}ms)`)
  for (let i = 0; i < targets.length; i++) {
    const e = targets[i]
    if (i > 0) await new Promise((r) => setTimeout(r, REQ_INTERVAL_MS))
    log(`content: [${i + 1}/${targets.length}] ${e.url}`)
    const body = await fetchEntryContent(e.url)
    if (body) e.content = body
  }
  const withContent = entries.filter((e) => e.content).length
  log(`content: 完成,${withContent}/${targets.length} 条抓到全文`)

  console.log(JSON.stringify(entries, null, 2))
}

main().catch((err) => {
  console.error(`paddle: 运行异常: ${err?.message ?? err}`)
  process.exit(1)
})
