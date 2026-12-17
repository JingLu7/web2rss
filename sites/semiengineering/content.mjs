/**
 * semiengineering 原文正文提取(供 scraper.ts 调用)。
 *
 * 分支 A(JSON API,首选):WordPress REST API 列表请求带 _fields=…,content
 *   字段即可拿到全文 HTML(content.rendered)。scraper.ts 直接传入该 HTML,
 *   由本模块纯文本化(0 个额外请求)。
 * 分支 B(HTML 兜底):API 未带 content(被站点配置裁剪)时,按 url fetch
 *   原文页(普通 UA,单条 15s 超时),解析 <article>/main/常见正文容器
 *   (id/class 含 content|article|post|text|detail|entry),去
 *   nav/header/footer/aside/script/style,块级换行、行内拼接、合并空白。
 *
 * 通用约定:纯文本 ≤6000 字符;提取失败(网络错/非 2xx/正文 <200 字符)
 * 返回 null,调用方跳过该条 content,绝不让整站失败。
 * 本模块只 fetch 外部 http(s) 地址,不写文件、不起子进程。
 */

const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

const MIN_CHARS = 200
const MAX_CHARS = 6000

/** 块级标签:前后转换行 */
const BLOCK_TAGS = new Set([
  'p', 'div', 'br', 'li', 'ul', 'ol', 'dl', 'dt', 'dd',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'section', 'article', 'aside',
  'blockquote', 'pre', 'hr', 'table', 'tr', 'figure', 'figcaption',
])

/** 容器内需要剔除的非正文子树 */
const REMOVE_SELECTOR =
  'script,style,noscript,nav,header,footer,aside,iframe,form,button,[class*="advert"],[class*="recommend"],[class*="related"],[class*="copyright"],[class*="share"],[class*="newsletter"]'

/** 正文容器候选:article/main 优先,通用约定兜底;取文本最长者 */
const CONTAINER_SELECTORS = [
  'article', 'main',
  '[id*="content"]', '[class*="content"]',
  '[id*="article"]', '[class*="article"]',
  '[id*="post"]', '[class*="post"]',
  '[id*="detail"]', '[class*="detail"]',
  '[id*="entry"]', '[class*="entry"]',
  '[id*="text"]', '[class*="text"]',
]

let parseHtmlCached = null
/** 惰性加载 linkedom(仓库 devDependency);加载失败则走正则兜底 */
async function getParseHTML() {
  if (parseHtmlCached !== null) return parseHtmlCached
  try {
    const mod = await import('linkedom')
    parseHtmlCached = mod.parseHTML
  } catch {
    parseHtmlCached = false
  }
  return parseHtmlCached
}

/** DOM 节点 → 纯文本(块级换行、行内拼接) */
function nodeToText(node) {
  let out = ''
  const walk = (n) => {
    if (n.nodeType === 3) {
      out += decodeEntities(n.textContent)
      return
    }
    if (n.nodeType !== 1) return
    const tag = n.tagName ? n.tagName.toLowerCase() : ''
    if (BLOCK_TAGS.has(tag)) out += '\n'
    for (const c of n.childNodes) walk(c)
    if (BLOCK_TAGS.has(tag)) out += '\n'
  }
  walk(node)
  return out
}

/**
 * HTML 实体解码:先数字(十进制/十六进制),后常见命名实体;
 * 末尾的 &amp; 处理保证 "&amp;#8217;" 之类双重转义只解一层。
 */
function decodeEntities(s) {
  const NAMED = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    mdash: '\u2014', ndash: '\u2013', hellip: '\u2026',
    lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201c', rdquo: '\u201d',
    laquo: '\u00ab', raquo: '\u00bb', times: '\u00d7', divide: '\u00f7',
    deg: '\u00b0', plusmn: '\u00b1', middot: '\u00b7', bull: '\u2022',
    eacute: '\u00e9', egrave: '\u00e8', ecirc: '\u00ea', uuml: '\u00fc',
    ouml: '\u00f6', auml: '\u00e4', szlig: '\u00df', copy: '\u00a9',
    reg: '\u00ae', trade: '\u2122', rarr: '\u2192', larr: '\u2190',
  }
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => {
      try {
        return String.fromCodePoint(parseInt(h, 16))
      } catch {
        return _
      }
    })
    .replace(/&#(\d+);/g, (_, d) => {
      try {
        return String.fromCodePoint(+d)
      } catch {
        return _
      }
    })
    .replace(/&([a-zA-Z]+);/g, (m, name) => NAMED[name.toLowerCase()] ?? m)
    .replace(/&amp;/g, '&')
}

/** 行内合并空白、逐行 trim、去空行 */
function finalizeText(raw) {
  return raw
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .trim()
}

/** 正则兜底:抽 <p>…</p> 块去标签(linkedom 不可用或容器选择全部落空时) */
function regexFallbackText(html) {
  const body = html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
  const paras = [...body.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)].map((m) =>
    finalizeText(decodeEntities(m[1].replace(/<[^>]+>/g, ''))),
  )
  const joined = paras.filter(Boolean).join('\n')
  return joined.length >= MIN_CHARS ? joined : ''
}

/**
 * 从正文 HTML(API content.rendered 或整页 HTML)提取正文纯文本;失败返回 ''。
 * API 片段(多为 <p> 序列)无容器时直接全文档提取。
 */
export async function htmlToArticleText(html) {
  if (!html || typeof html !== 'string') return ''
  const parseHTML = await getParseHTML()
  if (parseHTML) {
    try {
      const { document } = parseHTML(html)
      const textOf = (el) => {
        const clone = el.cloneNode(true)
        for (const bad of clone.querySelectorAll(REMOVE_SELECTOR)) bad.remove()
        return finalizeText(nodeToText(clone))
      }
      let best = ''
      for (const sel of CONTAINER_SELECTORS) {
        let els
        try {
          els = document.querySelectorAll(sel)
        } catch {
          continue
        }
        for (const el of els) {
          const text = textOf(el)
          if (text.length > best.length) best = text
        }
      }
      if (best.length >= MIN_CHARS) return best
    } catch {
      // 解析异常 → 正则兜底
    }
  }
  return regexFallbackText(html)
}

/**
 * 抓单条原文页并提取纯文本(HTML 兜底分支);任何失败返回 null
 * (调用方跳过该条,不影响整站)。
 */
export async function fetchArticleContent(url, timeoutMs = 15_000) {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        Referer: 'https://semiengineering.com/',
      },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'follow',
    })
    if (!res.ok) return null
    const buf = Buffer.from(await res.arrayBuffer())
    const html = buf.toString('utf8')
    const text = await htmlToArticleText(html)
    if (!text || text.length < MIN_CHARS) return null
    return text.slice(0, MAX_CHARS)
  } catch {
    return null
  }
}