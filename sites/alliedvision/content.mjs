// alliedvision 原文正文抓取(纯文本 → 条目 content 字段)
// 仅抓列表前 8 条,串行,正常 UA,单条 15s 超时,请求间隔 ≥500ms,全站请求 ≤10。
// 任一条失败(超时/非 2xx/提取为空/过短)只影响该条,不影响整体。

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

const MAX_PER_ITEM = 6000
const MIN_LEN = 200
const TIMEOUT_MS = 15000
const DELAY_MS = 500
const MAX_ITEMS = 8

const decodeMap = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&ndash;': '–',
  '&mdash;': '—',
  '&hellip;': '…',
  '&trade;': '™',
  '&reg;': '®',
  '&micro;': 'µ',
  '&nbsp;': ' ',
  '&rsquo;': '’',
  '&lsquo;': '‘',
  '&rdquo;': '”',
  '&ldquo;': '“',
}

function decodeEntities(s) {
  return String(s)
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&[a-zA-Z]+;/g, (e) => decodeMap[e] ?? e)
}

function stripTags(html) {
  return decodeEntities(
    String(html)
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  )
}

function takeBlock(html, re) {
  const m = html.match(re)
  return m ? (m[1] ?? m[0]) : null
}

/**
 * 从详情页 HTML 提取正文为纯文本。
 * 站点是静态服务端渲染 HTML,正文容器:
 *   <div class="news_intro"><h1 class="news_title">…</h1><p class="news_meta">…</p></div>
 *   <div class="news_content"><div class="news_text"> <p>…</p><h4>…</h4>… </div>
 *     <div class="news_links">…</div><div class="news_downloads">…</div></div>
 * 取 title + 正文容器(块级换行、行内拼接、合并空白、保留段落)。
 * 兜底:无专属容器时退化到 <article>/<main>/常见正文类,并剔除 nav/header/footer/script/style。
 */
export function extractArticleText(html) {
  if (!html) return ''

  let text = ''

  const title = takeBlock(html, /<h1[^>]*class="[^"]*news_title[^"]*"[^>]*>([\s\S]*?)<\/h1>/) ||
    takeBlock(html, /<h1[^>]*>([\s\S]*?)<\/h1>/)
  if (title) text += stripTags(title)

  let body = takeBlock(html, /<div class="news_text[^"]*">([\s\S]*?)<\/div>\s*(?:<div class="news_(?:links|downloads))/)
  if (body === null) {
    body = takeBlock(html, /<div class="news_text[^"]*">([\s\S]*?)<\/div>/)
  }
  if (body === null) {
    // 兜底:article / main / 常见正文容器
    body =
      takeBlock(html, /<article[^>]*>([\s\S]*?)<\/article>/) ||
      takeBlock(html, /<main[^>]*>([\s\S]*?)<\/main>/) ||
      takeBlock(html, /<(?:div|section)[^>]*class="[^"]*(?:content|article|post|text|detail|entry)[^"]*"[^>]*>([\s\S]*?)<\/(?:div|section)>/i)
    if (body) {
      // 去除站点噪点容器与标签
      body = body
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<(nav|header|footer|aside|form|noscript)[\s\S]*?<\/\1>/gi, ' ')
    }
  }
  if (body) text += (text ? '\n' : '') + htmlToText(body)

  return clean(text)
}

/** HTML 片段 → 纯文本:块级标签换行,行内标签拼接,合并空白,保留段落 */
function htmlToText(html) {
  let h = String(html)
  h = h
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
  // 块级闭合标签 → 换行
  h = h.replace(/<\/(?:p|div|section|article|li|ul|ol|h[1-6]|tr|blockquote|table)>/gi, '\n')
  h = h.replace(/<(?:p|div|section|article|li|h[1-6]|tr|blockquote|table)(?:\s[^>]*)?>/gi, '\n')
  // 行内标签直接去掉
  h = h.replace(/<[^>]+>/g, ' ')
  h = decodeEntities(h)
  h = h
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
  return clean(h)
}

function clean(t) {
  return String(t)
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^[ \t]+/, '')
    .replace(/[ \t]+\n/g, '\n')
    .trim()
}

/** 抓前 8 条原文正文。items: [{url, ...}] (来自列表,顺序不变)
 *  返回 Map<url, content(纯文本,已截断 6000 字符)>;失败条目不写入。 */
export async function fetchContents(items, log = () => {}) {
  const urls = items.slice(0, MAX_ITEMS).map((it) => it.url).filter(Boolean)
  const out = new Map()
  let ok = 0
  for (let i = 0; i < urls.length; i++) {
    const url = urls[i]
    try {
      const ctrl = new AbortController()
      const tm = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
      const res = await fetch(url, {
        signal: ctrl.signal,
        headers: {
          'user-agent': UA,
          accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'accept-language': 'en-US,en;q=0.9',
        },
        redirect: 'follow',
      })
      clearTimeout(tm)
      if (!res.ok) {
        console.error(`alliedvision: 正文抓取失败 ${url} (HTTP ${res.status})`)
        continue
      }
      let html = await res.text()
      // JSON API 分支:若返回 JSON 且直接带全文字段则直接取
      if (/^\s*(\{|\[)/.test(html)) {
        try {
          const j = JSON.parse(html)
          const s =
            j?.fullText ?? j?.full_text ?? j?.content ?? j?.body ?? j?.text ??
            j?.article?.fullText ?? j?.article?.content ?? j?.data?.fullText ?? j?.data?.content
          if (typeof s === 'string' && s.length >= MIN_LEN) {
            const c = clean(s).slice(0, MAX_PER_ITEM)
            if (c.length >= MIN_LEN) {
              out.set(url, c)
              ok++
              log?.(`[content] ok(api-json) ${url}`)
              continue
            }
          }
        } catch {
          /* 非 JSON,继续按 HTML 处理 */
        }
      }
      const t = extractArticleText(html)
      if (t.length >= MIN_LEN) {
        out.set(url, t.slice(0, MAX_PER_ITEM))
        ok++
        log?.(`[content] ok(len=${t.length}) ${url}`)
      } else {
        console.error(`alliedvision: 正文过短/提取失败(len=${t.length}) ${url}`)
      }
    } catch (e) {
      console.error(`alliedvision: 正文抓取异常 ${url} (${e?.name || e?.message || e})`)
    }
    if (i < urls.length - 1) await sleep(DELAY_MS)
  }
  log?.(`[content] ${ok}/${urls.length} 条抓取到正文`)
  return out
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}
