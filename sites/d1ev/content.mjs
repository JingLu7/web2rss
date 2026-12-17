/**
 * d1ev 原文正文提取辅助模块
 *
 * 来源: 快讯详情页 https://www.d1ev.com/newsflash/<id>(SSR HTML, 纯 fetch 可得, 无 WAF)。
 * 正文在 <div id="showall233"> 内(正文文字 + 行内 <a> 标签 + 图片 <p>),
 * 尾部带「来源 / 返回首页 / AI 创作声明」站点样板, 提取后按行剔除;
 * 页面存在畸形标签(如 <div class="source--wrapper""> 多一个引号),
 * htmlToText 的引号感知扫描仅在 '=' 后开引号, 容错多余引号。
 *
 * 原则: 块级标签 → 换行, 行内标签 → 丢弃, 实体解码, 合并空白, 保留段落;
 *       绝不让整页 HTML 混进结果。
 */

const BLOCK_RE = new Set([
  'p', 'div', 'section', 'article', 'main', 'li', 'ul', 'ol', 'tr', 'table',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'figure', 'figcaption',
  'pre', 'header', 'footer', 'aside', 'nav', 'dl', 'dd', 'dt', 'address',
  'form', 'fieldset',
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

/** 把(HTML 或 文本与 HTML 混排的)字符串归一为纯文本: 保留段落(\n) */
export function htmlToText(raw) {
  let s = String(raw ?? '')
  // 1) 注释 / script / style / svg / iframe 整段移除(含内容)
  s = s.replace(/<!--[\s\S]*?-->/g, ' ')
  s = s.replace(/<script\b[\s\S]*?<\/script\s*>/gi, ' ')
  s = s.replace(/<style\b[\s\S]*?<\/style\s*>/gi, ' ')
  s = s.replace(/<svg\b[\s\S]*?<\/svg\s*>/gi, ' ')
  s = s.replace(/<iframe\b[\s\S]*?<\/iframe\s*>/gi, ' ')
  // 2) 引号感知扫描删标签: 块级/br → 换行, 其余丢弃。
  //    仅当前一个非空白字符是 '=' 时引号才算属性值起始,
  //    以容错 <div class="x""> 这类多余引号的畸形标签(不会吞掉后续文本)。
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
    let prevEq = false
    while (j < s.length) {
      const c = s[j]
      if (quote) {
        if (c === quote) quote = null
      } else if (c === '"' || c === "'") {
        if (prevEq) quote = c
      } else if (c === '>') {
        break
      }
      if (!/\s/.test(c)) prevEq = c === '='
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
    if (name === 'br' || BLOCK_RE.has(name)) {
      out.push('\n')
    }
  }
  let text = out.join('')
  // 3) 实体解码(数字实体先, &amp; 最后; 防御解码后残留的实体字符)
  text = text
    .replace(/&#x([0-9a-fA-F]+);/gi, (_, h) => safeCodePoint(h, 16))
    .replace(/&#(\d+);/g, (_, d) => safeCodePoint(d, 10))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
  // 4) 逐行压空白(含 \u00A0), 去空行, 段落以 \n 连接
  const lines = text
    .split('\n')
    .map((l) => l.replace(/[\u00a0 \t\r\f\v]+/g, ' ').trim())
    .filter((l) => l !== '')
  return lines.join('\n')
}

/**
 * 从 pos 起, 找到与 tag 配对的闭合标签位置(引号感知深度扫描); 失败返回 -1。
 */
function matchClose(src, pos, tag) {
  const pat = new RegExp(`<(?:(/)\\s*)?(${tag})(?=\\s|/|>|$)`, 'gi')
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

/** 剔除快讯正文尾部的站点样板(来源行 / 返回首页链接 / AI 创作声明 / 图片出处声明) */
export function stripD1evChrome(text) {
  const CHROME = [
    /^来源[:：]/,
    /返回第一电动网/,
    /^以上内容由AI创作/,
    /AI创作内容并不代表/,
    /^文中图片源自互联网/,
    /admin#d1ev\.com/,
  ]
  const lines = String(text ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !CHROME.some((re) => re.test(l)))
  return lines.join('\n').trim()
}

/**
 * 从整页 HTML 中提取正文纯文本:
 * 1) d1ev 快讯正文容器 id="showall<数字>"(站内最可靠标记, 优先且直接返回);
 * 2) 通用候选: <article>/<main>, id/class 含 content|article|post|detail|entry|text
 *    的容器(取文本最长者; 注意站内 .main_content 大容器含侧栏/相关文章, 故仅作兜底);
 * 3) 兜底 body(去 nav/header/footer/aside)。
 * 返回纯文本(可能为空串, 由调用方按长度阈值判失败)。
 */
export function extractMain(html) {
  const src = String(html ?? '')
  if (!src.trim()) return ''

  // 1) d1ev 快讯正文容器(优先)
  const sa = src.match(/<(div|section|article)([^>]*\bid\s*=\s*["']?showall\d+["']?[^>]*)>/i)
  if (sa) {
    const end = matchClose(src, sa.index + sa[0].length, sa[1])
    if (end > 0) {
      const t = stripD1evChrome(htmlToText(src.slice(sa.index + sa[0].length, end)))
      if (t.length >= 200) return t
    }
  }

  // 2) 通用候选
  const texts = []
  for (const tag of ['article', 'main']) {
    const m = src.match(new RegExp(`<${tag}(?:\\s[^>]*)?>`, 'i'))
    if (m) {
      const end = matchClose(src, m.index + m[0].length, tag)
      if (end > 0) texts.push(htmlToText(src.slice(m.index + m[0].length, end)))
    }
  }
  const re =
    /<(div|section|article|main)([^>]*\b(?:id|class)\s*=\s*["'][^"']*(?:content|article|post|detail|entry|text)[^"']*["'][^>]*)>/gi
  let m
  let guard = 0
  while ((m = re.exec(src)) && guard < 60) {
    guard++
    if (m[2].length > 800) continue // 属性过长的标签不可能是正文容器
    const end = matchClose(src, m.index + m[0].length, m[1])
    if (end > 0) {
      const inner = src.slice(m.index + m[0].length, end)
      if (inner.length >= 300) texts.push(htmlToText(inner))
    }
  }

  // 3) 兜底 body
  if (texts.length === 0) {
    const b = src.match(/<body[^>]*>([\s\S]*)<\/body>/i)
    let inner = b ? b[1] : src
    inner = inner.replace(/<(nav|header|footer|aside)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    texts.push(htmlToText(inner))
  }

  let best = texts[0] ?? ''
  let bestLen = -1
  for (const t of texts) {
    if (t.length > bestLen) {
      bestLen = t.length
      best = t
    }
  }
  return best
}