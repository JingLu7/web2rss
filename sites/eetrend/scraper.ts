#!/usr/bin/env tsx
/**
 * web2rss scraper: eetrend (电子创新网 / 电子创新网集团)
 *
 * 抓取分支: B —— 静态 HTML 含列表, fetch + 正则/DOM 解析(运行期无需浏览器)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - www.eetrend.com 为 Drupal(bootstrap_barrio 主题)构建,「面向电子工程师的
 *   产业与技术资讯平台」。顶部频道: 快讯(/news.html) / 博客(/blog.html) /
 *   技术(/technology.html) / 新品(/newproduct.html) / 方案(/solution.html) /
 *   活动(/activity.html) / 直播(v.eetrend.com) / 访谈(/interview.html)。
 *   站内无招聘、无商城(元件商城在独立站 component.eetrend.com, 不抓)、
 *   无论坛/灌水区 —— 「广告软文、商城、招聘、灌水」对应的栏目在本站不存在,
 *   故无专用黑名单, 只做视觉相关性白名单过滤。
 * - bsk network 面板确认: 列表页无 XHR/JSON 列表 API, 请求全部为 HTML +
 *   静态资源(cdn2.eetrend.com) + 广告(dcm/doubleclick)。列表页为服务端渲染,
 *   静态 HTML 即含完整 20 张卡片 + 分页(?page=N), 故走分支 B。
 * - 列表卡片结构(主内容区, 每卡片一个 div):
 *     <div class="eetrend-frontpage__card">
 *       <span class="views-field views-field-title"><span class="field-content">
 *         <a href="/content/2026-12/&lt;uuid&gt;-100606372.html" hreflang="zh-hans">标题</a>
 *       </span></span>
 *       <span class="views-field views-field-body"><span class="field-content">摘要</span></span>
 *       ...
 *     </div>
 *   侧栏「直播推荐」轮播使用 eetrend-related-articles__card(链接 v.eetrend.com),
 *   非本栏目内容 —— 本脚本只解析 eetrend-frontpage__card, 天然排除该轮播。
 * - 与用户关注「机器视觉、工业相机、视觉传感器、边缘视觉的行业动态、
 *   产品发布与教程」的匹配栏目(宁缺毋滥, 按标题+摘要关键词过滤):
 *   * www.eetrend.com/news.html       快讯 (行业动态)
 *   * www.eetrend.com/technology.html 技术 (教程/深度, 视觉类技术文章集中地, 取 1-2 页)
 *   * fpga.eetrend.com/news.html      FPGA 开发圈·快讯 (同集团站点, 机器视觉/
 *     工业相机方案与行业动态密集, 如「复旦微电亮相Vision China 2026深圳机器视觉展」
 *     「六台1.5亿像素相机同时工作…」, 取 1-2 页)
 *   只保留标题或摘要命中机器视觉/相机/成像等关键词的条目, 其余通用半导体新闻
 *   一律丢弃; 博客/活动/访谈/直播栏目不使用。
 * - pubDate: 列表页无日期字段(views 仅 title/body/image), 发布日期仅存于
 *   文章详情页 <time datetime="2026-11-05T15:20:16+08:00">, 故对候选条目
 *   逐篇 fetch 详情页解析 datetime(北京时间), 尽力解析, 失败则缺省。
 * - 原文全文(2026-12-17 补充): 详情页同为 Drupal 服务端渲染, 正文在
 *   <article> 内 node__content / field--name-body 容器(行内广告在
 *   eetrend-article-inline-ad div, 评论区/点赞表单在正文之后)。对列表
 *   **前 8 条**逐条 fetch 详情页(与 pubDate 共用同一次请求, 不重复抓),
 *   提取纯文本(≤6000 字, <200 字视为提取失败留空)写入条目 content 字段
 *   (gen-rss.ts 写入 <content:encoded>)。提取逻辑见同目录 content.mjs。
 *   单条失败(超时/非 2xx/提取过短)跳过该条 content, 绝不让整站失败。
 *
 * 请求预算(串行, 带常规 UA): 列表 5 页 + 详情页 ≤8(前 8 条, pubDate+全文
 * 共用) ≈ 13 请求, 低于 ~15 上限; 请求间 0.5-0.6s 间隔, 不并发;
 * 详情页阶段总耗时保护 90s, 超出即带已有结果收尾。
 */

const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

// 列表页(栏目, 取前 1-2 页)
const LIST_SOURCES: { source: string; urls: string[] }[] = [
  { source: '电子创新网·快讯', urls: ['https://www.eetrend.com/news.html'] },
  {
    source: '电子创新网·技术',
    urls: [
      'https://www.eetrend.com/technology.html',
      'https://www.eetrend.com/technology.html?page=2',
    ],
  },
  {
    source: 'FPGA开发圈·快讯',
    urls: [
      'https://fpga.eetrend.com/news.html',
      'https://fpga.eetrend.com/news.html?page=2',
    ],
  },
]

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function getHtml(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'text/html,*/*' },
      signal: AbortSignal.timeout(30000),
    })
    if (!res.ok) {
      console.error(`[eetrend] ${res.status} ${url}`)
      return null
    }
    return await res.text()
  } catch (e) {
    console.error(`[eetrend] fetch failed ${url}: ${(e as Error).message}`)
    return null
  }
}

function deent(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
}

function textize(s: string): string {
  return deent(s.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim()
}

/** 只取主内容区 eetrend-frontpage__card 卡片(排除侧栏直播轮播) */
function parseCards(html: string, base: string): { title: string; url: string; summary?: string }[] {
  const out: { title: string; url: string; summary?: string }[] = []
  // 部分频道卡片 class 带额外修饰(如 "eetrend-frontpage__card views-row"), 需容错
  const cards = html.match(
    /<div class="eetrend-frontpage__card[^"]*">[\s\S]*?(?=<div class="eetrend-frontpage__card[^"]*"|$)/g,
  )
  if (!cards) return out
  for (const c of cards) {
    const t = c.match(
      /views-field views-field-title"><span class="field-content"><a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/,
    )
    if (!t) continue
    let url: string
    try {
      url = new URL(t[1], base).href
    } catch {
      continue
    }
    const title = textize(t[2])
    if (!title) continue
    const s = c.match(/views-field views-field-body"><span class="field-content">([\s\S]*?)<\/span>/)
    const summary = s ? textize(s[1]) : ''
    out.push({ title, url, summary: summary || undefined })
  }
  return out
}

/** 视觉相关关键词(标题或摘要任一命中即保留, 宁缺毋滥) */
const KW_SET = new Set([
  '机器视觉',
  '视觉传感器',
  '工业视觉',
  '嵌入式视觉',
  '边缘视觉',
  '机器视觉',
  '智能视觉',
  '视觉系统',
  '工业相机',
  '相机',
  '摄像头',
  '摄像',
  '成像',
  '像素',
  '视觉',
  '影像',
  '图像采集',
  'GMSL',
  'HDR',
  'Vision',
])

// 明确不相关领域(用户排除项 + 非视觉域), 命中任一即丢弃
const NEG = ['招聘', '商城', '灌水', '简历', '面试', '卫星', '遥感', '星载']

function isVisionRelevant(title: string, summary: string): boolean {
  const blob = `${title} ${summary}`
  for (const n of NEG) if (blob.includes(n)) return false
  for (const k of KW_SET) if (blob.includes(k)) return true
  return false
}

interface Entry {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
  content?: string
}

// 原文正文提取(同目录 content.mjs; 动态 import 以便 tsx/node 双形态运行)
const { extractContent } = await import('./content.mjs')
const CONTENT_LIMIT = 8 // 只给列表前 8 条抓原文

/** 从详情页 HTML 解析 pubDate, 返回 "YYYY/M/D H:mm:ss"(北京时间), 解析不出返回 undefined */
function parsePubDate(html: string): string | undefined {
  const m = html.match(/<time[^>]+datetime="(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/i)
  if (m) {
    const [, Y, M, D, H, Mi, S] = m
    return `${+Y}/${+M}/${+D} ${+H}:${Mi}:${S ?? '00'}`
  }
  const d = html.match(/\b(\d{4})年(\d{1,2})月(\d{1,2})日\s*(\d{1,2}):(\d{1,2})/)
  if (d) {
    const [, Y, M, D, H, Mi] = d
    return `${+Y}/${+M}/${+D} ${+H}:${Mi}:00`
  }
  return undefined
}

async function main(): Promise<void> {
  const all = new Map<string, Entry>() // 按 url 去重, 列表顺序在前
  const seenTitles = new Set<string>() // 同题跨站重复(www 与 fpga 子站)按标题去重
  const normTitle = (s: string) => s.toLowerCase().replace(/\s+/g, '')

  for (const src of LIST_SOURCES) {
    for (const listUrl of src.urls) {
      const html = await getHtml(listUrl)
      if (html) {
        for (const c of parseCards(html, listUrl)) {
          const key = normTitle(c.title)
          if (!all.has(c.url) && !seenTitles.has(key) && isVisionRelevant(c.title, c.summary ?? '')) {
            seenTitles.add(key)
            all.set(c.url, {
              title: c.title,
              url: c.url,
              summary: c.summary,
              source: src.source,
            })
          }
        }
      }
      await sleep(500)
    }
  }

  const entries = [...all.values()]
  console.error(`[eetrend] 列表页命中视觉相关候选 ${entries.length} 条`)
  for (const e of entries) console.error(`[eetrend]   - ${e.title} (${e.url})`)

  // 详情页: 仅列表前 8 条, 串行 fetch(单条 15s 超时, 间隔 ≥500ms, ≤8 个请求);
  // 同一次请求同时解析 pubDate 与原文全文(纯文本, ≤6000 字; <200 字视为
  // 提取失败留空)。单条失败(超时/非 2xx/提取过短)跳过该条, 绝不让整站失败。
  const target = entries.slice(0, Math.min(CONTENT_LIMIT, entries.length))
  const detailStart = Date.now()
  for (let i = 0; i < target.length; i++) {
    if (Date.now() - detailStart > 90000) {
      console.error(`[detail] 总耗时保护, 停止抓第 ${i + 1} 条及以后`)
      break
    }
    const e = target[i]
    const t0 = Date.now()
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 15000)
    try {
      const res = await fetch(e.url, {
        headers: { 'User-Agent': UA, Accept: 'text/html,*/*' },
        signal: ctrl.signal,
      })
      const html = res.ok ? await res.text() : ''
      if (!html) {
        console.error(`[detail] ${i + 1}/${target.length} 非 2xx(${res.status}), 跳过 ${e.url}`)
      } else {
        const pub = parsePubDate(html)
        if (pub) e.pubDate = pub
        const content = extractContent(html)
        if (content.length >= 200) {
          e.content = content
          console.error(`[detail] ${i + 1}/${target.length} 全文 ok ${content.length}字 (${((Date.now() - t0) / 1000).toFixed(1)}s) ${e.url}`)
        } else {
          console.error(`[detail] ${i + 1}/${target.length} 全文提取失败(${content.length}字), 跳过 ${e.url}`)
        }
      }
    } catch (err) {
      console.error(`[detail] ${i + 1}/${target.length} 抓取失败跳过: ${(err as Error).message} ${e.url}`)
    } finally {
      clearTimeout(timer)
      if (i < target.length - 1) await sleep(600)
    }
  }

  if (entries.length < 5) {
    console.error(`[eetrend] 候选不足 5 条(${entries.length}), 判定失败`)
    process.exitCode = 1
  }

  process.stdout.write(JSON.stringify(entries, null, 2) + '\n')
}

main().catch((e) => {
  console.error(`[eetrend] fatal: ${e?.stack ?? e}`)
  process.exitCode = 1
})
