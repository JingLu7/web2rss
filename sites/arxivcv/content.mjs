/**
 * arxiv.org 原文正文提取(无第三方依赖,纯正则)。
 *
 * 站点结构(2026-12 观察,真实页面):
 * - 全文 HTML 页 /html/<id>v<n>(LaTeXML 渲染):正文整体位于
 *   <article class="ltx_document …">…</article> 内;arXiv 顶部导航、
 *   report-issue <dialog>、页脚导航均在 article 容器之外。
 * - 数学为 MathML:<math … alttext="30\%" …>…<annotation
 *   encoding="application/x-tex">…</annotation></math>,转纯文本时直接取
 *   alttext 属性值(缺失时退 annotation 内 TeX,再缺失置空)。
 * - 无 HTML 版本的论文:/html/<id> 返回 404;此时 /abs/<id> 页的正文只有
 *   摘要(<blockquote class="abstract mathjax">…),由 extractAbstract()
 *   兜底提取(该论文在 arXiv 上可得的"原文"即摘要全文)。
 *
 * 提取优先级(extractBody):
 *   1) <article> 块(LaTeXML 全文页);
 *   2) <main> 块兜底;
 *   3) 通用正文容器启发式(class/id 含 content|article|post|text|detail|entry)。
 * 提取结果不足 200 字符返回 null,由调用方决定留空,不报错。
 */

const MIN_CHARS = 200

/** 解码常见 HTML 实体(含数字/十六进制码点) */
export function decodeEntities(s) {
  return String(s)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&hellip;/gi, '…')
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&lsquo;/gi, '\u2018')
    .replace(/&rsquo;/gi, '\u2019')
    .replace(/&ldquo;/gi, '\u201C')
    .replace(/&rdquo;/gi, '\u201D')
    .replace(/&times;/gi, '×')
    .replace(/&divide;/gi, '÷')
    .replace(/&deg;/gi, '°')
    .replace(/&reg;/gi, '®')
    .replace(/&copy;/gi, '©')
    .replace(/&trade;/gi, '™')
    .replace(/&#(\d+);/g, (_, d) => {
      try { return String.fromCodePoint(+d) } catch { return '' }
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      try { return String.fromCodePoint(parseInt(h, 16)) } catch { return '' }
    })
    .replace(/&amp;/gi, '&')
}

/** MathML <math> 元素 → 纯文本:优先 alttext 属性,退 annotation TeX,再退空 */
function mathToText(html) {
  return String(html).replace(/<math\b[\s\S]*?<\/math>/gi, (m) => {
    const alt = /\balttext="([^"]*)"/.exec(m)
    if (alt) return decodeEntities(alt[1])
    const ann = /<annotation[^>]*>([\s\S]*?)<\/annotation>/i.exec(m)
    if (ann) return decodeEntities(ann[1])
    return ''
  })
}

/** 把 HTML 片段转纯文本:块级断行、行内拼接、合并空白、保留段落 */
export function htmlToText(html) {
  let t = String(html)
  t = t.replace(/<!--[\s\S]*?-->/g, '')
  t = t.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
  t = t.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
  t = t.replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, '')
  t = t.replace(/<form\b[^>]*>[\s\S]*?<\/form>/gi, '')
  t = t.replace(/<dialog\b[^>]*>[\s\S]*?<\/dialog>/gi, '')
  t = t.replace(/<nav\b[^>]*>[\s\S]*?<\/nav>/gi, '')
  t = t.replace(/<header\b[^>]*>[\s\S]*?<\/header>/gi, '')
  t = t.replace(/<footer\b[^>]*>[\s\S]*?<\/footer>/gi, '')
  t = t.replace(/<aside\b[^>]*>[\s\S]*?<\/aside>/gi, '')
  t = mathToText(t)
  t = t.replace(/<br\s*\/?>/gi, '\n')
  // 块级元素 → 换行
  t = t.replace(
    /<\/?(p|div|section|article|h[1-6]|li|ul|ol|dl|dt|dd|tr|td|th|table|blockquote|pre|figure|figcaption|main|hr)\b[^>]*>/gi,
    '\n',
  )
  t = t.replace(/<[^>]+>/g, '')
  t = decodeEntities(t)
  // 行内空白合并,保留换行
  t = t.replace(/[ \t\r\f\v\u00a0\u200b]+/g, ' ')
  t = t.replace(/ ?\n ?/g, '\n')
  t = t.replace(/\n{2,}/g, '\n')
  return t.trim()
}

/** 取 HTML 中某标签对的块(非贪婪,取最长一块);无则返回空串 */
function largestBlock(html, tag) {
  const blocks = html.match(new RegExp(`<${tag}\\b[\\s\\S]*?</${tag}>`, 'gi')) ?? []
  let best = ''
  for (const b of blocks) {
    if (b.length > best.length) best = b
  }
  return best
}

/** 通用正文容器启发式:class/id 含 content|article|post|text|detail|entry 的块 */
function genericBlocks(html) {
  const re = /<(?:div|article|section|main)\b[^>]*(?:class|id)\s*=\s*["'][^"']*(?:content|article|post|text|detail|entry)[^"']*["'][^>]*>/gi
  let best = ''
  let m
  while ((m = re.exec(html)) !== null) {
    const start = m.index + m[0].length
    // 粗略窗口:截到下一个同类容器开始或 +300KB
    const win = html.slice(start, start + 300_000)
    const txt = htmlToText(win)
    if (txt.length > best.length) best = txt
    if (re.lastIndex - start > 400_000) break
  }
  return best
}

/**
 * 从原文页 HTML 提取正文纯文本(extractBody 三级优先)。
 * 失败(过短/无容器)返回 null,由调用方决定留空。
 */
export function extractBody(html) {
  if (!html || typeof html !== 'string') return null

  // 1) <article> 块(LaTeXML 全文页正文容器)
  {
    const txt = htmlToText(largestBlock(html, 'article'))
    if (txt.length >= MIN_CHARS) return txt
  }

  // 2) <main> 块兜底
  {
    const txt = htmlToText(largestBlock(html, 'main'))
    if (txt.length >= MIN_CHARS) return txt
  }

  // 3) 通用容器启发式
  {
    const txt = htmlToText(genericBlocks(html))
    if (txt.length >= MIN_CHARS) return txt
  }

  return null
}

/**
 * 兜底:从 /abs/<id> 页提取摘要纯文本(无全文 HTML 的论文在 arXiv 上
 * 可得的原文即摘要)。不足 200 字符返回 null。
 */
export function extractAbstract(html) {
  if (!html || typeof html !== 'string') return null
  let chunk = null
  const bm = /<blockquote[^>]*class="[^"]*\babstract\b[^"]*"[^>]*>([\s\S]*?)<\/blockquote>/i.exec(html)
  if (bm) chunk = bm[1]
  if (!chunk) {
    const am = /<meta\s+name="citation_abstract"\s+content="([\s\S]*?)"\s*\/?>/i.exec(html)
    if (am) chunk = am[1]
  }
  if (!chunk) return null
  let txt = htmlToText(chunk)
  txt = txt.replace(/^Abstract:\s*/i, '').trim()
  return txt.length >= MIN_CHARS ? txt : null
}