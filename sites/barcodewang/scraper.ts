#!/usr/bin/env tsx
/**
 * web2rss scraper: barcodewang (兴通物联 - 行业应用)
 * 入口: https://barcodewang.com/
 * 列表页: https://barcodewang.com/index.php?c=category&id=19 (关于我们 > 行业应用)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器):
 * - barcodewang.com 为深圳市兴通物联科技有限公司(扫码模块/扫码枪/二维码
 *   读取设备厂家)的 PHP 企业站(CMS 为 index.php?c=... 结构),服务端渲染。
 * - 站点导航为产品栏目(医用扫码器/扫码枪/扫码平台/扫描模块/扫码引擎/
 *   工业读码器/查价机及工控机/解决方案/手持终端PDA/收银机套件/关于我们),
 *   产品栏目即「商城」,一律不用;站内无招聘/论坛板块。
 * - 与关注「读码OCR:扫码模块/二维码读取设备与行业应用教程」最匹配的是
 *   首页「最新资讯」入口(查看更多>> → index.php?c=category&id=19),
 *   该栏目页标题为「行业应用」,内容为读码设备在各行业的实际应用教程/
 *   方案(产线防错、医药追溯、物流分拣等),即目标内容。
 * - bsk network 面板仅有静态资源(js/css/img/统计)请求,列表与分页均不
 *   走 XHR/JSON API;get-html 与 node fetch 返回一致,静态 HTML 即含
 *   完整列表。
 * - 列表结构: 每页 6 条,共 104 页,分页为普通 HTML 链接
 *   index.php?c=category&id=19&page=N;每条:
 *     <div class="single-store">
 *       <h3>标题</h3>
 *       <p>摘要...</p>
 *       <p><a href="/index.php?c=show&id=N"> >> 查看详情</a></p>
 * - 文章详情页含发布日期(仅日期):
 *     <article><h3>标题</h3><ul class="meta"><li><a href="#">YYYY-MM-DD</a></li>
 *     <li><a href="...id=19">行业应用</a></li></ul><p>正文…</p>...
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch + 正则解析(运行期不需要浏览器)。
 *   1) fetch 行业应用 P1、P2(共 12 条候选,按 url 去重);
 *   2) 只保留 /index.php?c=show&id=N 形态的行业应用文章(天然排除产品
 *      商城/关于我们/招聘信息等),并按黑名单丢弃明显不相关标题;
 *   3) 对前 10 条 fetch 详情页,取 meta 块中的 YYYY-MM-DD 发布日期与正文
 *      首段摘要(失败则退回列表摘要,日期缺省);
 *   4) 原文全文(content:encoded):对列表**前 8 条**(CONTENT_LIMIT=8,
 *      绝不碰第 9 条及以后)复用同一次详情页 fetch 的 HTML,经
 *      ./content.mjs extractArticleText 提取为纯文本写入 content 字段;
 *      站点为纯静态 HTML 分支(无 JSON API),故直接走 HTML 提取;
 *      单条失败/过短(<200 字)则该条 content 缺省,不影响整站;
 *   5) 输出 JSON 数组到 stdout。
 *
 * 产出: 12 条(满足 ≥5 条),url 均为 https 绝对地址,
 *   pubDate 形如 "YYYY/M/D"(站点仅提供日期,无时刻)。
 * 请求预算: 2(列表页) + 10(详情页) = 12 个请求(原文请求 10 ≤ 10),
 *   串行,间隔 500ms,单条 15s 超时,带普通 User-Agent。
 */

import { extractArticleText } from './content.mjs'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const LIST_PAGES = [1, 2] // 抓取前 1–2 页(每页 6 条)
const DETAIL_FETCH_LIMIT = 10 // 对最新 N 条补 pubDate/摘要
const CONTENT_LIMIT = 8 // 只对列表前 8 条抓原文全文(硬约束:绝不抓第 9 条及以后)
const TIMEOUT_MS = 15_000
const SLEEP_MS = 500 // 串行请求间的克制间隔(≥500ms)

// 明确排除的栏目/主题(广告软文、商城、招聘、灌水 等)
const BLACKLIST_RE =
  /招聘|诚聘|商城|购物车|加入购物车|论坛灌水|灌水|招标|经销商|促销|优惠|折扣|秒杀|广告|软文|展会报道|展会新闻/
const isBlacklisted = (title: string) => BLACKLIST_RE.test(title)

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** 仅用内置 fetch 抓取页面,返回 UTF-8 文本;失败返回 null(克制:不重试轰炸) */
async function fetchText(url: string, attempts = 2): Promise<string | null> {
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      if (!res.ok) return null
      const buf = Buffer.from(await res.arrayBuffer())
      return new TextDecoder('utf-8').decode(buf)
    } catch {
      if (i < attempts - 1) await sleep(800)
    }
  }
  return null
}

function decodeEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .replace(/&amp;/g, '&')
}

function stripTags(s: string): string {
  return decodeEntities(s.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim()
}

/** 从列表页提取「行业应用」条目: {title, url, summary} */
function parseListPage(html: string): { title: string; url: string; summary: string }[] {
  const items: { title: string; url: string; summary: string }[] = []
  const re =
    /<div class="single-store">\s*<h3>([\s\S]*?)<\/h3>\s*<p>([\s\S]*?)<\/p>\s*<p><a href="([^"]+)"/g
  let m: RegExpExecArray | null
  while ((m = re.exec(html))) {
    const title = stripTags(m[1])
    const summary = stripTags(m[2])
    const href = decodeEntities(m[3])
    // 仅保留站内文章详情链接(index.php?c=show&id=N),排除其他栏目外链
    const mm = href.match(/^\/index\.php\?c=show&id=(\d+)$/)
    if (!mm || !title) continue
    const url = 'https://barcodewang.com/index.php?c=show&id=' + mm[1]
    items.push({ title, url, summary })
  }
  return items
}

/** 从详情页提取 发布日期(YYYY-M-D) 与 正文首段摘要;失败返回 null */
function parseDetailPage(html: string): { pubDate?: string; summary?: string } | null {
  const art = html.match(/<article>([\s\S]*?)<\/article>/)
  if (!art) return null
  const body = art[1]
  const dateM = body.match(/<ul class="meta"[\s\S]*?<li><a href="#">(\d{4}-\d{1,2}-\d{1,2})<\/a>/)
  // 正文首段(跳过 <br>/空段),作为摘要
  let text = ''
  for (const p of body.matchAll(/<p>([\s\S]*?)<\/p>/g)) {
    const t = stripTags(p[1])
    if (t.length >= 20) {
      text = t
      break
    }
  }
  const pubDate = dateM ? dateM[1].replace(/^(\d{4})-(\d{1,2})-(\d{1,2})$/, (_, y, mo, d) => `${y}/${+mo}/${+d}`) : undefined
  const summary = text ? (text.length > 200 ? text.slice(0, 200) : text) : undefined
  return { pubDate, summary }
}

/** 相关性过滤: 行业应用栏目为白名单来源;再按标题黑名单兜底 */
function relevant(title: string): boolean {
  if (isBlacklisted(title)) return false
  return /扫码|条码|二维码|读码|扫码模块|扫描|追溯|OCR|防伪|闸机|自助|分拣|仓储|产线|工厂|物流|医药|药|零售|盘点|集成|模组|设备|平台|应用|选型|方案/.test(title)
}

async function main(): Promise<void> {
  // 1) 列表页(前 2 页)
  const seen = new Set<string>()
  const candidates: { title: string; url: string; summary: string }[] = []
  for (const page of LIST_PAGES) {
    const listUrl = `https://barcodewang.com/index.php?c=category&id=19` + (page > 1 ? `&page=${page}` : '')
    const html = await fetchText(listUrl)
    if (!html) continue
    for (const it of parseListPage(html)) {
      if (seen.has(it.url)) continue
      seen.add(it.url)
      if (!relevant(it.title)) continue
      candidates.push(it)
    }
    await sleep(SLEEP_MS)
  }

  // 2) 对前 N 条补 pubDate/摘要(详情页);其中列表前 8 条同时抓原文全文 content
  const out: { title: string; url: string; pubDate?: string; summary?: string; source?: string; content?: string }[] = []
  for (let i = 0; i < Math.min(candidates.length, DETAIL_FETCH_LIMIT); i++) {
    const it = candidates[i]
    let summary = it.summary || undefined
    let pubDate: string | undefined
    let content: string | undefined
    // 硬约束:仅对列表前 8 条抓原文全文,绝不碰第 9 条及以后
    const wantContent = i < CONTENT_LIMIT
    const detail = await fetchText(it.url)
    if (detail) {
      const d = parseDetailPage(detail)
      if (d) {
        pubDate = d.pubDate
        if (d.summary) summary = d.summary
      }
      if (wantContent) {
        // HTML 分支正文提取(失败/过短返回 null → content 缺省,不报错)
        const text = extractArticleText(detail)
        if (text) content = text
      }
    }
    const entry: { title: string; url: string; pubDate?: string; summary?: string; source?: string; content?: string } = {
      title: it.title,
      url: it.url,
      pubDate,
      summary,
      source: 'barcodewang.com 行业应用',
    }
    if (content) entry.content = content
    out.push(entry)
    await sleep(SLEEP_MS)
  }

  if (out.length === 0) {
    console.error('barcodewang: 未抓取到条目')
    process.exit(1)
  }
  process.stdout.write(JSON.stringify(out, null, 2) + '\n')
}

main().catch((e) => {
  console.error('barcodewang scraper failed:', e)
  process.exit(1)
})
