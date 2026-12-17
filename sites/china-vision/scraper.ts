#!/usr/bin/env tsx
/**
 * web2rss scraper: china-vision (机器视觉网, https://www.china-vision.org/)
 *
 * 站点观察结论(2026-12-04, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - 站点为传统 CMS 静态 HTML(Tengine/CDN 前置),无 JSON API、无 XHR 列表
 *   (bsk network 只见图片/JS/统计请求,列表内容全部在服务端渲染的 HTML 中)。
 * - 首页 https://www.china-vision.org/ 导航栏含:新闻/案例/产品/供求/培训/招聘等。
 *   与用户关注"机器视觉、视觉检测、相机/镜头/光源、视觉大模型、视觉算法等
 *   行业资讯"最匹配的是「新闻」频道,其下三个栏目:
 *     - 企业动态 /news/14.html   (机器视觉厂商/产品/项目动态)
 *     - 行业热点 /news/2066.html (行业热点/联盟/标准/融资)
 *     - 宏观政策 /news/16.html   (与智能制造相关的产业政策)
 *   招聘/供求/产品商城/下载等栏目与关注点无关,一律不抓。
 * - 列表 URL(浏览器观察 + 验证):
 *     https://www.china-vision.org/news/index/cate_id/<CAT>/page/<N>.html
 *   每页 6 条,单条结构:
 *     <li class="scaleimg cf"> ... <h3><a href="/news-detail/<ID>.html" title="标题">…
 *     <div class="page-txt ...">摘要(约100字)</div>
 *     <div class="page-date ..."><span>栏目名</span>YYYY-MM-DD | 中国机器视觉网 |</div>
 *   列表页只有日期(无时分秒),pubDate 输出为 "YYYY/M/D 00:00:00"。
 * - 小坑:页脚含少量 GBK 片段字节("上一页"链接),整体仍按 utf-8 解码、
 *   坏字节替换,不影响新闻列表解析。CDN 偶发 502,需要带重试。
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch + 正则解析(运行期无需浏览器)。
 *   共取 企业动态×3页 + 行业热点×2页 + 宏观政策×1页 = 6 个请求(≤15 预算),
 *   顺序执行、正常 User-Agent、失败重试 1 次;单栏目彻底失败则跳过并继续。
 *   注: 企业动态多取 1 页是因为 2026-12 中旬新增稿件把 11 月中老稿
 *   (241139/241135 等)挤到第 3 页,需覆盖以保持条目集不回退(gen-rss
 *   另按 link 合并旧 rss.xml 全文)。
 * 全文字段: 列表前 8 条逐条抓原文页(15s 超时/串行/间隔≥500ms/≤10 请求),
 *   提取纯文本(≤6000 字,<200 字视为失败留空)写入条目的 content 字段
 *   (gen-rss.mjs 写入 <content:encoded>)。提取逻辑见同目录 content.mjs。
 *
 * 过滤: 仅保留标题+摘要命中"工业视觉"关键词的条目(视觉/相机/镜头/光源/
 *   光学/成像/检测/CMOS/图像/AI 等),明显无关(如黄金产业、纯招聘、
 *   论坛灌水类)丢弃;宁缺毋滥。过滤后 <5 条则 exit(1) 如实报 fail。
 * 只使用 node 内置模块(fetch/crypto/fs/child_process 等),无 npm 依赖。
 */

const BASE = 'https://www.china-vision.org'
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

/** 抓哪些栏目、各取几页(合计 6 个请求) */
const CATEGORIES: { id: string; name: string; pages: number }[] = [
  { id: '14', name: '企业动态', pages: 3 },
  { id: '2066', name: '行业热点', pages: 2 },
  { id: '16', name: '宏观政策', pages: 1 },
]

/** 工业视觉相关性关键词(标题+摘要命中任一即保留) */
const KW = [
  '机器视觉', '视觉检测', '视觉算法', '视觉大模型', '机器视觉大模型',
  '工业视觉', '视觉', '相机', '镜头', '光源', '工业相机', '面阵相机',
  '光学', '成像', '三维', '检测', 'CMVU', '机器视觉产业联盟',
  '图像', 'CMOS', '传感器', 'sensor', 'camera', 'vision',
  '人工智能', '工业AI', 'AI视觉', '算法',
]
const KW_RE = new RegExp(KW.join('|'), 'i')

type Entry = { title: string; url: string; pubDate?: string; summary?: string; source?: string; content?: string }

const { extractContent } = await import('./content.mjs')
const CONTENT_LIMIT = 8 // 只给列表前 8 条抓原文

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
}

function stripTags(s: string): string {
  return decodeEntities(s.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim()
}

async function fetchHtml(url: string, timeoutMs = 20000): Promise<string> {
  let lastErr: unknown
  for (let attempt = 0; attempt < 2; attempt++) {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    try {
      const res = await fetch(url, {
        redirect: 'follow',
        signal: ctrl.signal,
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          Referer: BASE + '/',
        },
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const buf = await res.arrayBuffer()
      // 站点整体 utf-8,页脚偶有 GBK 碎片字节 → 替换解码,不抛错
      const html = Buffer.from(buf).toString('utf-8')
      if (html.length < 1000) throw new Error(`响应过短(${html.length}B),可能为 CDN 拒绝页`)
      return html
    } catch (e) {
      lastErr = e
      if (attempt === 0) await new Promise((r) => setTimeout(r, 2500))
    } finally {
      clearTimeout(timer)
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
}

/** 从列表页 HTML 解析出条目(栏目名由调用方注入,page-date 里的 <span> 也作交叉参考) */
function parseList(html: string, catName: string): Entry[] {
  const entries: Entry[] = []
  const itemRe = /<li class="scaleimg cf">[\s\S]*?<\/li>/g
  let m: RegExpExecArray | null
  while ((m = itemRe.exec(html))) {
    const block = m[0]
    const t = block.match(/<h3>\s*<a[^>]*href="([^"]+)"[^>]*title="([^"]+)"/)
    if (!t) continue
    const [ , href, rawTitle] = t
    const s = block.match(/<div class="page-txt[^"]*">([\s\S]*?)<\/div>/)
    const d = block.match(/<div class="page-date[^"]*">[\s\S]*?(\d{4})-(\d{1,2})-(\d{1,2})/)
    const abs = href.startsWith('http') ? href : BASE + (href.startsWith('/') ? '' : '/') + href
    entries.push({
      title: decodeEntities(rawTitle).trim(),
      url: abs,
      pubDate: d ? `${+d[1]}/${+d[2]}/${+d[3]} 00:00:00` : undefined,
      summary: s ? stripTags(s[1]) || undefined : undefined,
      source: `机器视觉网·${catName}`,
    })
  }
  return entries
}

async function main(): Promise<void> {
  const all: Entry[] = []
  const seen = new Set<string>()

  for (const cat of CATEGORIES) {
    for (let p = 1; p <= cat.pages; p++) {
      const url = `${BASE}/news/index/cate_id/${cat.id}/page/${p}.html`
      try {
        const html = await fetchHtml(url)
        for (const e of parseList(html, cat.name)) {
          if (seen.has(e.url)) continue
          seen.add(e.url)
          const text = `${e.title} ${e.summary ?? ''}`
          if (!KW_RE.test(text)) continue // 与工业视觉无关 → 丢弃(宁缺毋滥)
          all.push(e)
        }
      } catch (e) {
        console.error(`[skip] ${url}: ${(e as Error).message}`)
      }
    }
  }

  if (all.length < 5) {
    console.error(`fail: 与工业视觉相关的条目不足 5 条(仅 ${all.length} 条)`)
    process.exit(1)
  }

  // 原文全文: 仅取列表前 8 条,串行 fetch(15s 超时,间隔 ≥500ms,≤10 个请求);
  // 单条失败(超时/非 2xx/提取过短)跳过该条 content(<200 字视为提取失败),绝不让整站失败。
  const target = all.slice(0, Math.min(CONTENT_LIMIT, all.length))
  const hardStart = Date.now()
  for (let i = 0; i < target.length; i++) {
    const e = target[i]
    if (Date.now() - hardStart > 75000) {
      console.error(`[content] 总耗时保护,停止抓第 ${i + 1} 条及以后`)
      break
    }
    const t0 = Date.now()
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 15000)
    try {
      const res = await fetch(e.url, {
        redirect: 'follow',
        signal: ctrl.signal,
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          Referer: BASE + '/',
        },
      })
      const html = res.ok ? Buffer.from(await res.arrayBuffer()).toString('utf-8') : ''
      const content = extractContent(html)
      if (content.length >= 200) {
        e.content = content
        console.error(`[content] ${i + 1}/${target.length} ok ${content.length}字 (${((Date.now() - t0) / 1000).toFixed(1)}s) ${e.url}`)
      } else {
        console.error(`[content] ${i + 1}/${target.length} 提取失败(${content.length}字),跳过 ${e.url}`)
      }
    } catch (err) {
      console.error(`[content] ${i + 1}/${target.length} 抓取失败跳过: ${(err as Error).message} ${e.url}`)
    } finally {
      clearTimeout(timer)
      if (i < target.length - 1) await new Promise((r) => setTimeout(r, 700))
    }
  }

  process.stdout.write(JSON.stringify(all, null, 2) + '\n')
}

main().catch((e) => {
  console.error(`fatal: ${(e as Error).message}`)
  process.exit(1)
})
