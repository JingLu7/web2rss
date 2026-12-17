/**
 * teledynevision — 原文全文提取(content 字段用)
 *
 * 输入:文章页完整 HTML;输出:纯文本全文(块级换行、行内拼接、合并空白、保留段落)。
 *
 * 容器策略(按优先级,均做标签平衡匹配):
 *   1. <section class="... Article-main ...">  — Sitecore 文章正文容器
 *   2. <article> / <main>
 *   3. id/class 含 content|article|post|text|detail|entry 的 div/section
 *   4. 兜底:整个 <body>(去杂波后)
 * 提取前去除 script/style/svg/noscript/form 与 nav/header/footer/aside 块。
 * 文本 <200 字符视为提取失败(返回空串,由调用方留空 content);截断由调用方负责。
 *
 * 禁止把整页 HTML 塞进 content —— 本模块输出永远是清洗后的纯文本。
 */

const decodeMap = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&ndash;': '–',
  '&mdash;': '—',
  '&lsquo;': '‘',
  '&rsquo;': '’',
  '&ldquo;': '“',
  '&rdquo;': '”',
  '&hellip;': '…',
  '&trade;': '™',
  '&reg;': '®',
  '&micro;': 'µ',
  '&nbsp;': ' ',
  '&deg;': '°',
  '&plusmn;': '±',
  '&times;': '×',
  '&divide;': '÷',
  '&bull;': '•',
  '&middot;': '·',
  '&copy;': '©',
  '&sect;': '§',
  '&para;': '¶',
  '&dagger;': '†',
  '&permil;': '‰',
  '&prime;': '′',
  '&Prime;': '″',
  '&eacute;': 'é',
  '&egrave;': 'è',
  '&ecirc;': 'ê',
  '&euml;': 'ë',
  '&agrave;': 'à',
  '&acirc;': 'â',
  '&atilde;': 'ã',
  '&auml;': 'ä',
  '&ccedil;': 'ç',
  '&icirc;': 'î',
  '&iuml;': 'ï',
  '&ocirc;': 'ô',
  '&ouml;': 'ö',
  '&ucirc;': 'û',
  '&uuml;': 'ü',
  '&szlig;': 'ß',
  '&nbsp': ' ',
}

/** collapse=false 时保留换行(全文路径用);默认行为与 scraper.ts 的 stripTags 一致 */
function decodeEntities(s, collapse = true) {
  let r = s
    .replace(/&#(\d+);/g, (_, n) => {
      const c = +n
      return c > 0 && c <= 0x10ffff ? String.fromCodePoint(c) : ' '
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => {
      const c = parseInt(n, 16)
      return c > 0 && c <= 0x10ffff ? String.fromCodePoint(c) : ' '
    })
    .replace(/&[a-z]+;/gi, (e) => decodeMap[e] ?? e)
  return collapse ? r.replace(/\s+/g, ' ').trim() : r
}

/** 去除 script/style/svg/noscript/form 与 nav/header/footer/aside 块(含内容) */
function stripJunk(html) {
  return html
    .replace(/<(script|style|svg|noscript)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<(nav|header|footer|aside)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<form\b[\s\S]*?<\/form\s*>/gi, ' ')
}

/** 从 start(开标签位置)起做同名标签平衡匹配,返回容器结束位置;未闭合返回 -1 */
function findContainerEnd(html, tag, start) {
  const re = new RegExp(`<${tag}\\b[^>]*>|</${tag}\\s*>`, 'gi')
  re.lastIndex = start
  let depth = 0
  let m
  while ((m = re.exec(html)) !== null) {
    if (m[0][1] === '/') {
      depth -= 1
      if (depth === 0) return m.index + m[0].length
    } else if (!m[0].endsWith('/>')) {
      depth += 1
    }
  }
  return -1
}

/** HTML 片段 → 纯文本:<br> 与块级闭标签换行,其余标签转空格,合并空白、保留段落 */
function htmlToText(html) {
  const s = html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(
      /<\/(p|div|li|ul|ol|h[1-6]|section|article|header|footer|aside|main|nav|form|table|tr|td|th|figure|figcaption|blockquote|pre|dd|dt|address)\s*>/gi,
      '\n',
    )
    .replace(/<[^>]+>/g, ' ')
  return decodeEntities(s, false)
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length > 0)
    .join('\n')
}

/** 候选正文容器(按优先级);tag 从匹配中提取标签名 */
const CONTAINERS = [
  { re: /<section\b[^>]*class="[^"]*Article-main[^"]*"[^>]*>/i, tag: () => 'section' },
  { re: /<article\b[^>]*>/i, tag: () => 'article' },
  { re: /<main\b[^>]*>/i, tag: () => 'main' },
  {
    re: /<(div|section)\b[^>]*(?:id|class)="[^"]*(?:content|article|post|text|detail|entry)[^"]*"[^>]*>/i,
    tag: (m) => m[1],
  },
]

/**
 * 提取文章全文纯文本。失败(找不到容器/文本过短)返回空串,不抛异常。
 * @param {string} html 文章页完整 HTML
 * @returns {string}
 */
export function extractArticleText(html) {
  try {
    for (const c of CONTAINERS) {
      const m = c.re.exec(html)
      if (!m) continue
      const tag = c.tag(m)
      const end = findContainerEnd(html, tag, m.index)
      if (end < 0) continue
      const text = htmlToText(stripJunk(html.slice(m.index, end)))
      if (text.length >= 200) return text
    }
    // 兜底:整个 body(去杂波后)
    const bm = /<body\b[^>]*>([\s\S]*)/i.exec(html)
    const text = htmlToText(stripJunk(bm ? bm[1] : html))
    return text.length >= 200 ? text : ''
  } catch {
    return ''
  }
}

/**
 * 安全全文提取:异常或过短(<min)返回 undefined,调用方留空 content,绝不影响其它字段。
 * @param {string} articleHtml
 * @param {{min?: number, max?: number}} [opts]
 * @returns {string | undefined}
 */
export function safeFullText(articleHtml, opts = {}) {
  const { min = 200, max = 6000 } = opts
  try {
    const text = extractArticleText(articleHtml)
    if (!text || text.length < min) return undefined
    return text.slice(0, max)
  } catch {
    return undefined
  }
}