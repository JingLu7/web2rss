// sites/21ic/content.mjs
// 原文正文提取:对列表前 8 条,逐条 fetch 原文页(HTML 分支),解析出纯文本正文。
// 站点 21ic: 文章正文固定在 <div class="newstext simditor" id="ff"> 内(实测)。
// 约束:串行、单条 15s 超时、请求间隔 ≥500ms、全站原文请求 ≤10;
//       每条截断 6000 字符;<200 字符视为失败(返回空串),单条失败不报错、绝不让整站失败。

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const REFERER = 'https://www.21ic.com/'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const ENT = {
  quot: '"', amp: '&', lt: '<', gt: '>', apos: "'", nbsp: ' ',
  mdash: '—', ndash: '–', hellip: '…', middot: '·', copy: '©',
  laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
}
export function decodeEntities(s) {
  return String(s)
    .replace(/&#(\d+);/g, (_, n) => {
      const cp = Number(n)
      return Number.isFinite(cp) && cp > 0 && cp < 0x110000 ? String.fromCodePoint(cp) : ' '
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => {
      const cp = parseInt(n, 16)
      return Number.isFinite(cp) && cp > 0 && cp < 0x110000 ? String.fromCodePoint(cp) : ' '
    })
    .replace(/&([a-zA-Z]+);/g, (m, name) => ENT[name] ?? m)
}

// ---------- 轻量 HTML 解析(不依赖第三方库) ----------

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'])

// 常见正文容器(id/class 含 content|article|post|text|detail|entry)
const CONTAINER_RE = /(^|[\s_-])(content|article|post|text|detail|entry)([\s_-]|$)/i
// 块级标签:文本前后换行
const BLOCK_TAGS = new Set([
  'p', 'div', 'section', 'article', 'main', 'aside', 'header', 'footer', 'nav',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'table', 'tr', 'td', 'th',
  'figure', 'figcaption', 'blockquote', 'pre', 'br', 'hr',
])

function attrOf(chunk, name) {
  const m = chunk.match(new RegExp(name + '\\s*=\\s*"([^"]*)"', 'i'))
  return m ? m[1] : ''
}

/** 从 startIdx 处的开标签开始,截取到同名闭标签的平衡片段(含首尾标签) */
function sliceBalanced(html, startIdx, openTag) {
  const tagName = (openTag.match(/^<([a-zA-Z][a-zA-Z0-9-]*)/) || [])[1]
  if (!tagName || VOID_TAGS.has(tagName.toLowerCase())) {
    return html.slice(startIdx, startIdx + 20000)
  }
  const combined = /<[/]?([a-zA-Z][a-zA-Z0-9-]*)[^>]*>/g
  combined.lastIndex = startIdx
  let depth = 0
  let t
  while ((t = combined.exec(html)) !== null) {
    const name = t[1].toLowerCase()
    if (name !== tagName.toLowerCase()) continue
    const isClose = t[0].startsWith('</')
    const selfClose = /\/\s*>$/.test(t[0])
    if (isClose) {
      depth--
      if (depth === 0) return html.slice(startIdx, t.index + t[0].length)
    } else if (!selfClose) {
      depth++
    }
  }
  // 未闭合:截到文末(限长)
  return html.slice(startIdx, startIdx + 60000)
}

/** 去掉脚本/样式/导航等噪声标签块,并剥离注释 */
function stripNoise(frag) {
  return frag
    .replace(/<(script|style|noscript|iframe|form|button|select|nav|header|footer|aside)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
}

/** 从 html 中取出候选正文容器(按优先级)的 HTML 片段;找不到返回 null */
function extractCandidateHtml(html) {
  // 1) 站点实测容器:文章正文固定为 <div class="newstext simditor" id="ff">
  const nt = html.match(/<div\b[^>]*\bclass\s*=\s*["'][^"']*\bnewstext\b[^"']*["'][^>]*>/i)
  if (nt) {
    const frag = sliceBalanced(html, nt.index, nt[0])
    if (frag) return frag
  }
  // 2) 语义容器
  for (const probe of [/<article\b[^>]*>/i, /<main\b[^>]*>/i]) {
    const m = html.match(probe)
    if (!m) continue
    const frag = sliceBalanced(html, m.index, m[0])
    if (frag && stripNoise(frag).replace(/\s+/g, '').length >= 200) return frag
  }
  // 3) 通用:找 id/class 命中关键词的容器
  const tagRe = /<(div|section|article|main)\b[^>]*>/gi
  let m
  while ((m = tagRe.exec(html)) !== null) {
    const tag = m[0]
    const idAttr = attrOf(tag, 'id')
    const cls = attrOf(tag, 'class')
    if (CONTAINER_RE.test(idAttr) || CONTAINER_RE.test(cls)) {
      const frag = sliceBalanced(html, m.index, tag)
      if (frag && stripNoise(frag).replace(/\s+/g, '').length >= 200) return frag
    }
  }
  return null
}

/** 将容器 HTML 解析为纯文本:块级换行、行内拼接、合并空白、保留段落 */
function htmlToText(html) {
  const s = stripNoise(html)
  let out = ''
  let i = 0
  while (i < s.length) {
    if (s[i] === '<') {
      const m = s.slice(i).match(/^<[^>]*>/)
      if (m) {
        const tag = m[0]
        const nameM = tag.match(/^<\s*\/?\s*([a-zA-Z][a-zA-Z0-9-]*)?/)
        const name = (nameM?.[1] || '').toLowerCase()
        if (BLOCK_TAGS.has(name)) out += '\n'
        i += tag.length
        continue
      }
    }
    out += s[i]
    i++
  }
  out = decodeEntities(out)
  out = out
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .join('\n')
  return out.trim()
}

// ---------- fetch ----------

async function fetchText(url) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 15000)
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        Referer: REFERER,
      },
      signal: ctrl.signal,
      redirect: 'follow',
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.text()
  } finally {
    clearTimeout(timer)
  }
}

/** 从文章页 HTML 提取正文纯文本;失败/过短返回 '' */
export function extractContent(html) {
  if (!html) return ''
  try {
    const frag = extractCandidateHtml(html)
    const text = frag ? htmlToText(frag) : ''
    if (text.replace(/\s+/g, '').length < 200) return ''
    return text.slice(0, 6000)
  } catch {
    return ''
  }
}

/**
 * 为 entries 的前 8 条补 content 字段。
 * 串行、间隔 ≥500ms、单条失败跳过;绝不抛错影响整站。
 * 只对前 8 条抓原文,一条不多(即使总数更少也只抓实际条数)。
 */
export async function fillTopContents(entries) {
  const top = entries.slice(0, 8)
  let fetched = 0
  for (const e of top) {
    if (fetched >= 10) break // 全站原文请求 ≤10
    try {
      const html = await fetchText(e.url)
      fetched++
      const text = extractContent(html)
      if (text) e.content = text
      console.error(`[21ic] content ${e.url} → ${text ? text.length + ' 字' : '未提取到'}`)
    } catch {
      // 单条失败:跳过该条 content
      console.error(`[21ic] content 抓取失败: ${e.url}`)
    }
    await sleep(500)
  }
  return entries
}