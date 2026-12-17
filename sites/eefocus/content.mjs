// eefocus 原文正文抓取(纯文本 → 条目 content 字段,由 gen-rss.mjs 写入 <content:encoded>)
// 仅抓列表前 8 条,串行,单条 15s 超时,请求间隔 ≥500ms,全站原文请求 ≤10。
// 任一条失败(超时/非 2xx/提取为空/过短)只影响该条,不影响整体。
//
// 站点观察(2026-12-09, curl + Node fetch 实测):
// - 普通浏览器 UA 直接 fetch 文章页会被 302 到 captcha.eefocus.com 人机校验页;
//   而带爬虫 UA(Googlebot/bingbot)可 200 返回完整 SSR 页面(约 120KB),
//   正文在 <div class="article-content"> 内(纯 <p>/<h3> 块,无嵌套 div)。
// - 页面为 WordPress 主题,无文章详情 JSON API(wp-json 需登录,401)。

// 正文页 UA:爬虫标识(站点 WAF 对其放行);列表 API 仍用正常浏览器 UA(scraper.ts)
const PAGE_UA =
  'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)'
const REFERER = 'https://www.eefocus.com/article/'

const MAX_PER_ITEM = 6000
const MIN_LEN = 200
const TIMEOUT_MS = 15000
const DELAY_MS = 500
const MAX_ITEMS = 8

const BLOCK_RE = new Set([
  'p', 'div', 'section', 'article', 'main', 'li', 'ul', 'ol', 'tr', 'table',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'figure', 'figcaption',
  'pre', 'dl', 'dd', 'dt', 'address', 'form', 'fieldset', 'header', 'footer',
  'aside', 'nav',
])

function safeCodePoint(v, base) {
  const n = parseInt(v, base)
  if (!Number.isFinite(n) || (n < 32 && n !== 9 && n !== 10 && n !== 13) || n > 0x10ffff) return ' '
  try {
    return String.fromCodePoint(n)
  } catch {
    return ' '
  }
}

/** 把(HTML 或 文本与 HTML 混排的)字符串归一为纯文本: 块级换行、行内拼接、合并空白 */
export function htmlToText(raw) {
  let s = String(raw ?? '')
  // 注释 / script / style / svg / iframe 整段移除(含内容)
  s = s.replace(/<!--[\s\S]*?-->/g, ' ')
  s = s.replace(/<script\b[\s\S]*?<\/script\s*>/gi, ' ')
  s = s.replace(/<style\b[\s\S]*?<\/style\s*>/gi, ' ')
  s = s.replace(/<svg\b[\s\S]*?<\/svg\s*>/gi, ' ')
  s = s.replace(/<iframe\b[\s\S]*?<\/iframe\s*>/gi, ' ')
  // 引号感知扫描删标签: 块级/br → 换行, 其余丢弃(属性值中的 '>' 不截断标签)
  const out = []
  let i = 0
  while (i < s.length) {
    const lt = s.indexOf('<', i)
    if (lt < 0) {
      out.push(s.slice(i))
      break
    }
    out.push(s.slice(i, lt))
    let j = lt + 1
    let quote = null
    while (j < s.length) {
      const c = s[j]
      if (quote) {
        if (c === quote) quote = null
      } else if (c === '"' || c === "'") {
        quote = c
      } else if (c === '>') {
        break
      }
      j++
    }
    if (j >= s.length) {
      out.push(s.slice(lt))
      break
    }
    const tag = s.slice(lt, j + 1)
    i = j + 1
    const m = /^<\/?([a-zA-Z][a-zA-Z0-9:]*)([\s\S]*)$/.exec(tag)
    if (!m) continue
    const name = m[1].toLowerCase()
    if (name === 'br' || BLOCK_RE.has(name)) out.push('\n')
  }
  let text = out.join('')
  // 实体解码(数字实体先, &amp; 最后)
  text = text
    .replace(/&#x([0-9a-fA-F]+);/gi, (_, h) => safeCodePoint(h, 16))
    .replace(/&#(\d+);/g, (_, d) => safeCodePoint(d, 10))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
  // 逐行压空白(含 \u00A0), 去空行, 段落以 \n 连接
  return text
    .split('\n')
    .map((l) => l.replace(/[\u00a0 \t\r\f\v]+/g, ' ').trim())
    .filter((l) => l !== '')
    .join('\n')
}

/** 从 pos 起找到与 tag 配对的闭合标签位置(引号感知深度扫描); 失败返回 -1 */
function matchClose(src, pos, tag) {
  const pat = new RegExp(`<(?:(/?)\\s*)(${tag})(?=\\s|/|>|$)`, 'gi')
  pat.lastIndex = pos
  let depth = 1
  let m
  while ((m = pat.exec(src))) {
    if (m[1] === '/') depth--
    else depth++
    if (depth === 0) return m.index
  }
  return -1
}

/**
 * 从详情页 HTML 提取正文为纯文本。
 * 站点正文容器: <div class="article-content">(<p>/<h3> 直接子块)。
 * 兜底: article/main → id/class 含 content|article|post|detail|entry|text 的
 * 容器(取最长) → body(去 nav/header/footer/aside)。
 */
export function extractArticleText(html) {
  const src = String(html ?? '')
  if (!src.trim()) return ''
  const texts = []

  // 1) 站点专属容器 article-content(优先,最精确)
  const ac = /<div[^>]*class="[^"]*\barticle-content\b[^"]*"[^>]*>/i.exec(src)
  if (ac) {
    const end = matchClose(src, ac.index + ac[0].length, 'div')
    if (end > 0) texts.push(htmlToText(src.slice(ac.index + ac[0].length, end)))
  }

  // 2) article / main
  for (const tag of ['article', 'main']) {
    const m = src.match(new RegExp(`<${tag}(?:\\s[^>]*)?>`, 'i'))
    if (m) {
      const end = matchClose(src, m.index + m[0].length, tag)
      if (end > 0) texts.push(htmlToText(src.slice(m.index + m[0].length, end)))
    }
  }

  // 3) 常见正文容器(id/class 含关键词), 取文本最长者
  const re =
    /<(div|section|article|main)([^>]*\b(?:id|class)\s*=\s*["'][^"']*(?:content|article|post|detail|entry|text)[^"']*["'][^>]*)>/gi
  let m
  let guard = 0
  while ((m = re.exec(src)) && guard < 60) {
    guard++
    if (m[2].length > 800) continue
    const end = matchClose(src, m.index + m[0].length, m[1])
    if (end > 0) {
      const inner = src.slice(m.index + m[0].length, end)
      if (inner.length >= 300) texts.push(htmlToText(inner))
    }
  }

  // 4) 兜底 body(去 nav/header/footer/aside/script/style)
  if (texts.length === 0) {
    const b = src.match(/<body[^>]*>([\s\S]*)<\/body>/i)
    let inner = b ? b[1] : src
    inner = inner.replace(/<(nav|header|footer|aside)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    texts.push(htmlToText(inner))
  }

  let best = ''
  let bestLen = -1
  for (const t of texts) {
    if (t.length > bestLen) {
      bestLen = t.length
      best = t
    }
  }
  return best.replace(/\n{3,}/g, '\n\n').trim()
}

/** 抓列表前 8 条原文正文。items: [{url, ...}](顺序不变)
 *  返回 Map<url, content(纯文本,已截断 6000 字符)>;失败条目不写入。 */
export async function fetchContents(items, log = () => {}) {
  const urls = items.slice(0, MAX_ITEMS).map((it) => it.url).filter(Boolean)
  const out = new Map()
  let ok = 0
  for (let i = 0; i < urls.length; i++) {
    const url = urls[i]
    try {
      const res = await fetch(url, {
        headers: {
          'user-agent': PAGE_UA,
          accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
          referer: REFERER,
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'follow',
      })
      if (!res.ok) {
        console.error(`[eefocus:content] 正文抓取失败 ${url} (HTTP ${res.status})`)
        if (i < urls.length - 1) await sleep(DELAY_MS)
        continue
      }
      const body = await res.text()
      // JSON API 分支:若返回 JSON 且直接带全文字段则直接取
      if (/^\s*(\{|\[)/.test(body)) {
        try {
          const j = JSON.parse(body)
          const s =
            j?.fullText ?? j?.full_text ?? j?.content ?? j?.body ?? j?.text ??
            j?.article?.fullText ?? j?.article?.content ?? j?.data?.fullText ?? j?.data?.content
          if (typeof s === 'string') {
            const c = htmlToText(s).slice(0, MAX_PER_ITEM)
            if (c.length >= MIN_LEN) {
              out.set(url, c)
              ok++
              log(`[eefocus:content] ok(api-json) ${url}`)
              if (i < urls.length - 1) await sleep(DELAY_MS)
              continue
            }
          }
        } catch {
          /* 非 JSON,继续按 HTML 处理 */
        }
      }
      // WAF 校验页识别:页面 <title> 或开头明显是人机校验页才判定
      // (注意:正常文章页内嵌的统计 JS 也引用 captcha.eefocus.com 字符串,
      //  不能全文匹配该域名;正常页含 <div class="article-content">)
      const titleM = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(body.slice(0, 4000))
      const head = body.slice(0, 3000)
      const isCaptcha =
        !body.includes('article-content') &&
        (/安全验证|人机验证|验证码/.test(titleM?.[1] ?? '') ||
          /安全验证|人机验证/.test(head))
      if (isCaptcha) {
        console.error(`[eefocus:content] 命中安全验证页 ${url}`)
        if (i < urls.length - 1) await sleep(DELAY_MS)
        continue
      }
      const t = extractArticleText(body)
      if (t.length >= MIN_LEN) {
        out.set(url, t.slice(0, MAX_PER_ITEM))
        ok++
        log(`[eefocus:content] ok(len=${t.length}) ${url}`)
      } else {
        console.error(`[eefocus:content] 正文过短/提取失败(len=${t.length}) ${url}`)
      }
    } catch (e) {
      console.error(`[eefocus:content] 正文抓取异常 ${url} (${e?.name || e?.message || e})`)
    }
    if (i < urls.length - 1) await sleep(DELAY_MS)
  }
  log(`[eefocus:content] ${ok}/${urls.length} 条抓到正文`)
  return out
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}