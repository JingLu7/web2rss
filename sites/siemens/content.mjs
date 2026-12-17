// sites/siemens/content.mjs — 正文全文提取(press.siemens.com 原文页)
// 纯文本输出:段落保留、块级换行、行内拼接、合并空白、去模板噪音。
// 单条失败由调用方捕获跳过;本模块只处理一个 HTML 字符串。

const BLOCK = /^(p|div|section|article|li|ul|ol|h[1-6]|tr|blockquote|figcaption|address|table|dl|dd|dt|pre|figure|main|header|aside|footer|form|br|hr)$/i
const DROP_EL = /^(script|style|noscript|nav|header|footer|aside|form|button|svg|iframe|figcaption)$/i
// 模板噪音:浏览器提示 / 分享按钮 / 订阅等
const NOISE_CLASS = /(nts-notifications?|nts-navbar|navbar|overlay|sharing|social|socialmedia|share|newsletter|subscribe|breadcrumb|related|recommended|language|languageselector|cookie|consent|popup|modal|mobile-(intro|summary)|hidden-(sm|md|lg)|support(ed)?browser|browser|tracking|block-c2cms|search|footer|header|menu|sidebar|meta[-_]?data)/i

function decode(s) {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;|&rsquo;/g, "'")
    .replace(/&ldquo;|&rdquo;/g, '"')
    .replace(/&nbsp;|&ensp;|&emsp;|&thinsp;/g, ' ')
    .replace(/&[a-z]+;/gi, ' ')
}

/**
 * 从 <div ...> 或 <section ...> 起点做深度扫描,找到配对闭合标签的结束位置。
 * 返回结束下标(不含闭合标签之后),找不到返回 -1。
 */
function matchEnd(html, openIdx, tag) {
  const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi')
  re.lastIndex = openIdx
  let depth = 0
  let m
  while ((m = re.exec(html)) !== null) {
    if (m[1]) depth--
    else depth++
    if (depth === 0) return m.index + m[0].length
  }
  return -1
}

/** 提取候选正文区(HTML 片段),按优先级 */
function candidateRegions(html) {
  const regions = [] // { html, rank } — rank 0 = 最特异
  // 0) 站点专用:press.siemens.com 的 press release 正文块
  const bodyIdx = html.search(/data-fieldname="field_c2_ct_press_release_body"/)
  if (bodyIdx >= 0) {
    const start = html.lastIndexOf('<article', bodyIdx)
    if (start >= 0) {
      const end = matchEnd(html, start, 'article')
      if (end > start) regions.push({ html: html.slice(start, end), rank: 0 })
    }
  }
  // 1) 通用 <article>
  const re = /<article\b[^>]*>/gi
  let m
  while ((m = re.exec(html)) !== null) {
    const end = matchEnd(html, m.index, 'article')
    if (end > m.index) regions.push({ html: html.slice(m.index, end), rank: 1 })
    re.lastIndex = end > m.index ? end : m.index + m[0].length
  }
  // 2) <main>
  const mi = html.search(/<main\b[^>]*>/i)
  if (mi >= 0) {
    const end = matchEnd(html, mi, 'main')
    if (end > mi) regions.push({ html: html.slice(mi, end), rank: 2 })
  }
  // 3) 常见正文容器(id/class 含 content|article|post|text|detail|entry)
  const contRe = /<div\b[^>]*(?:id|class)="[^"]*(?:content|article|post|text|detail|entry)[^"]*"[^>]*>/gi
  while ((m = contRe.exec(html)) !== null) {
    const end = matchEnd(html, m.index, 'div')
    if (end > m.index) regions.push({ html: html.slice(m.index, end), rank: 3 })
    contRe.lastIndex = end > m.index ? end : m.index + m[0].length
  }
  // 4) 兜底:<body> 全量(仅当上面都没产出时才有意义)
  const b = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i)
  if (b) regions.push({ html: b[1], rank: 9 })
  return regions
}

const NOISE_ATTR = /(?:nts-notifications?|nts-navbar|navbar|overlay|sharing|social|socialmedia|share|newsletter|subscribe|breadcrumb|related|recommended|language|languageselector|cookie|consent|popup|modal|mobile-(?:intro|summary)|hidden-(?:sm|md|lg)|supportedbrowser|browser|tracking|block-c2cms|search-result|footer|header|menu|sidebar|meta[-_]?data|contact|boilerplate)/i
const SKIP_LINK = /skip-link|visually-hidden|element-invisible/i
const VOID_TAGS = /^(br|hr|img|input|wbr|source|area|base|col|embed|track|link|meta)$/i

/**
 * 单遍扫描:删除 script/style/noscript 及其内容、噪音 class/id 元素及其子树、
 * 注释、DOCTYPE;块级标签边界产生换行,行内文本拼接。
 */
function htmlToText(html) {
  let s = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<!DOCTYPE[^>]*>/gi, ' ')
  // 成对删除脚本/样式/导航等(非贪婪,但标签名固定,不会跨类型误吞)
  for (const tag of ['script', 'style', 'noscript', 'svg', 'iframe', 'form', 'button']) {
    s = s.replace(new RegExp('<' + tag + '\\b[^>]*>[\\s\\S]*?</' + tag + '>', 'gi'), ' ')
    s = s.replace(new RegExp('<' + tag + '\\b[^>]*/?>', 'gi'), ' ')
  }
  // 删除噪音元素(含子树):用栈扫描,找到匹配 class/id 的开标签后跳到对应闭合
  s = stripNoiseSubtrees(s)

  // 逐标签扫描剩余内容
  const tokenRe = /<\/?([a-zA-Z][a-zA-Z0-9-]*)\b([^>]*)>|([^<]+)/g
  const parts = []
  let m
  let pendingBreak = false
  let skipDepth = 0 // >0 表示处于被跳过的噪音元素内
  let skipTag = ''
  while ((m = tokenRe.exec(s)) !== null) {
    if (m[3] !== undefined) {
      if (skipDepth === 0) {
        const t = decode(m[3]).replace(/\s+/g, ' ')
        if (t.trim()) parts.push({ kind: 'text', text: t, breakBefore: pendingBreak })
      }
      pendingBreak = false
      continue
    }
    const tag = m[1].toLowerCase()
    const attrs = m[2] || ''
    const closing = m[0][1] === '/'
    if (VOID_TAGS.test(tag)) {
      if (!closing && tag === 'br') pendingBreak = true
      continue
    }
    if (skipDepth > 0) {
      if (closing && tag === skipTag) skipDepth--
      continue
    }
    // 开标签:检查是否噪音
    if (!closing) {
      if (NOISE_ATTR.test(attrs) || SKIP_LINK.test(attrs)) {
        skipDepth = 1
        skipTag = tag
        pendingBreak = true
        continue
      }
      if (BLOCK.test(tag)) pendingBreak = true
      continue
    }
    // 闭标签
    if (BLOCK.test(tag)) pendingBreak = true
  }
  return parts
}

/** 栈式删除噪音元素子树(处理嵌套同类标签) */
function stripNoiseSubtrees(html) {
  const tagRe = /<\/?([a-zA-Z][a-zA-Z0-9-]*)\b([^>]*)>|<!--([\s\S]*?)-->/g
  let out = ''
  let last = 0
  let m
  const stack = [] // { tag, noisy, startIdx }
  const cuts = [] // [startIdx, endIdx] 要删除的区间
  while ((m = tagRe.exec(html)) !== null) {
    if (m[3] !== undefined) continue // 注释已删
    const tag = m[1].toLowerCase()
    const attrs = m[2] || ''
    const closing = m[0][1] === '/'
    if (VOID_TAGS.test(tag)) continue
    if (!closing) {
      const noisy = NOISE_ATTR.test(attrs) || SKIP_LINK.test(attrs)
      stack.push({ tag, noisy, startIdx: m.index })
    } else {
      // 找匹配的开标签(容忍未闭合)
      let idx = -1
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].tag === tag) { idx = i; break }
      }
      if (idx >= 0) {
        const open = stack[idx]
        if (open.noisy) {
          cuts.push([open.startIdx, m.index + m[0].length])
        }
        stack.splice(idx, 1)
      }
    }
  }
  if (!cuts.length) return html
  cuts.sort((a, b) => a[0] - b[0])
  let res = ''
  let pos = 0
  for (const [cs, ce] of cuts) {
    if (cs < pos) continue // 被外层切割覆盖
    res += html.slice(pos, cs)
    pos = ce
  }
  res += html.slice(pos)
  return res
}

/** 从块级片段拼装纯文本:行内拼接、块级空行、合并多余空白 */
function assemble(parts) {
  let out = ''
  for (const p of parts) {
    if (p.kind !== 'text') continue
    const t = p.text
    if (!out) {
      out = t.trim()
    } else if (/\s$/.test(out)) {
      out += t.trimStart()
    } else if (/^\s/.test(t)) {
      out += ' ' + t.trim()
    } else {
      out += ' ' + t
    }
    if (p.breakBefore) out += '\n\n'
  }
  return out
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** 按特异度优先:最特异的候选区只要 ≥200 字符就采用;否则逐级降级 */
function bestText(regions) {
  const sorted = [...regions].sort((a, b) => a.rank - b.rank)
  for (const r of sorted) {
    const text = assemble(htmlToText(r.html))
    if (text.length >= 200) return text
  }
  let best = ''
  for (const r of sorted) {
    const text = assemble(htmlToText(r.html))
    if (text.length > best.length) best = text
  }
  return best
}

/**
 * 入口:HTML → 纯文本(≤6000 字符)。空/过短返回 ''。
 */
export function extractContent(html) {
  if (!html || typeof html !== 'string') return ''
  const regions = candidateRegions(html)
  const text = bestText(regions)
  if (text.length < 200) return ''
  return text.slice(0, 6000)
}