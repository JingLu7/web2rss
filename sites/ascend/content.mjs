/**
 * ascend 原文正文提取辅助模块
 *
 * 两类来源:
 * - 技术文章: JSON API(tech/details?techColumnCode=*) 的 data.articleBody
 *   ——正文为纯文本(\n 分段)与少量 <p>/<img> HTML 混排, 统一走 htmlToText 归一。
 * - 新闻: 详情页 302 → 微信公众号原文(mp.weixin.qq.com), 正文在
 *   <div id="js_content"> 内(HTML), 走 extractMain + htmlToText。
 *
 * 原则: 块级标签 → 换行, 行内标签 → 丢弃, 引号感知扫描(属性值可含 '>'),
 *       合并空白, 保留段落; 绝不让整页 HTML 混进结果。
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
  // 2) 引号感知扫描删标签: 块级/br → 换行, 其余丢弃(属性值中的 '>' 不再截断标签)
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

/** 去掉微信公众号页面的头部(标题/作者/导读)与尾部(往期推荐/点赞栏)样板文字 */
export function stripWeChatChrome(text) {
  let t = String(text ?? '')
  // 正文通常由空行或长段引入; 头部样板(标题/作者/在小说阅读器读本章…)截到首处 ≥80 字行的前一段为止
  const lines = t.split('\n')
  let cut = 0
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].length >= 80) {
      cut = i
      break
    }
  }
  if (cut > 0) t = lines.slice(cut).join('\n')
  // 尾部样板: 往期推荐 / 点赞 / 在看 / 二维码提示
  const cutters = ['往期推荐', '预览时标签不可点', '微信扫一扫', '关注该公众号', '赞在看', '读本章']
  for (const c of cutters) {
    const i = t.lastIndexOf(c)
    if (i > 200) t = t.slice(0, i)
  }
  return t.replace(/\n{3,}/g, '\n\n').trim()
}

/**
 * 从整页 HTML 中提取正文容器:
 * 1) <article>/<main>; 2) 微信公众号 #js_content(去头尾样板); 3) id/class 含
 *    content|article|post|detail|entry|text 的 div/section/article/main(取文本最长者);
 * 4) 兜底 body(去 nav/header/footer/aside/script/style)。
 * 返回纯文本。
 */
export function extractMain(html) {
  const src = String(html ?? '')
  if (!src.trim()) return ''
  // 候选文本(全部预先转纯文本, 取最长者)
  const texts = []
  let wechat = false

  for (const tag of ['article', 'main']) {
    const m = src.match(new RegExp(`<${tag}(?:\\s[^>]*)?>`, 'i'))
    if (m) {
      const end = matchClose(src, m.index + m[0].length, tag)
      if (end > 0) texts.push(htmlToText(src.slice(m.index + m[0].length, end)))
    }
  }

  const wc = src.match(/<(div|section|td)([^>]*\bid=["']?js_content["']?[^>]*)>/i)
  if (wc) {
    const end = matchClose(src, wc.index + wc[0].length, wc[1])
    if (end > 0) {
      const t = htmlToText(src.slice(wc.index + wc[0].length, end))
      texts.push(stripWeChatChrome(t))
      wechat = true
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
  return wechat ? stripWeChatChrome(best) : best
}
