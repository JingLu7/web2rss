/**
 * gasgoo 原文正文提取(供 scraper.ts 调用)。
 *
 * - fetchArticleContent(url): 单条抓原文页(15s 超时、普通 UA),解析正文容器,
 *   返回纯文本(≤6000 字符);提取失败(网络错/非 2xx/正文 <200 字符)返回 null。
 * - 本模块只 fetch 外部 http(s) 地址,不写文件、不起子进程。
 * - 正文容器:实测 auto.gasgoo.com 文章页正文在 <div id="ArticleContent"
 *   class="contentDetailed ..."> 内;兜底依次尝试 article/main/常见正文容器
 *   (id/class 含 content|article|post|text|detail|entry),取文本最长者。
 * - 纯文本化:去 nav/header/footer/aside/script/style,块级元素转换行,
 *   行内拼接,合并空白,保留段落;禁止整页 HTML 混入。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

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
  'script,style,noscript,nav,header,footer,aside,iframe,form,button,[class*="advert"],[class*="recommend"],[class*="related"],[class*="copyright"],[class*="share"]'

/** 强容器:gasgoo 实测正文位置,命中 ≥MIN_CHARS 即采用 */
const STRONG_SELECTORS = ['#ArticleContent', '[class*="contentDetailed"]', 'article', 'main']

/** 弱容器兜底:通用正文容器约定,取文本最长者 */
const WEAK_SELECTORS = [
  '[class*="article-detail"]',
  '[class*="articleDetail"]',
  '[id*="article"]',
  '[class*="detail"]',
  '[class*="content"]',
  '[class*="entry"]',
  '[class*="postText"]',
  '[class*="post-body"]',
  '[class*="text"]',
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

/** DOM 节点 → 纯文本(块级换行、行内拼接、合并空白) */
function nodeToText(node) {
  let out = ''
  const walk = (n) => {
    if (n.nodeType === 3) {
      out += n.textContent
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
    finalizeText(m[1].replace(/<[^>]+>/g, '')),
  )
  const joined = paras.filter(Boolean).join('\n')
  return joined.length >= MIN_CHARS ? joined : ''
}

/** 从整页 HTML 提取正文纯文本;失败返回 '' */
export async function extractArticleText(html) {
  if (!html || typeof html !== 'string') return ''
  const parseHTML = await getParseHTML()
  if (parseHTML) {
    try {
      const { document } = parseHTML(html)
      const textOf = (el) => {
        const clone = el.cloneNode(true)
        // 剔除混入容器内的非正文子树
        for (const bad of clone.querySelectorAll(REMOVE_SELECTOR)) bad.remove()
        return finalizeText(nodeToText(clone))
      }
      const pickLongest = (selectors) => {
        let best = ''
        for (const sel of selectors) {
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
        return best
      }
      // 强容器优先:命中即返回;否则取弱容器最长者
      const strong = pickLongest(STRONG_SELECTORS)
      if (strong.length >= MIN_CHARS) return strong
      const weak = pickLongest(WEAK_SELECTORS)
      if (weak.length >= MIN_CHARS) return weak
    } catch {
      // 解析异常 → 正则兜底
    }
  }
  return regexFallbackText(html)
}

/** 抓单条原文页并提取纯文本;任何失败返回 null(调用方跳过该条,不影响整站) */
export async function fetchArticleContent(url, timeoutMs = 15_000) {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        Referer: 'https://auto.gasgoo.com/',
      },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'follow',
    })
    if (!res.ok) return null
    const buf = Buffer.from(await res.arrayBuffer())
    const html = buf.toString('utf8')
    const text = await extractArticleText(html)
    if (!text || text.length < MIN_CHARS) return null
    return text.slice(0, MAX_CHARS)
  } catch {
    return null
  }
}