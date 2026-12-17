// sites/vatoptec/content.mjs
// 原文正文提取辅助模块(纯 node 内置,无第三方依赖)。
// 方快网(fkw)新闻详情页结构:
//   <div class='newsDetail ...'> 内嵌 <div class='richContent richContent0'>...</div>
//   richContent 之后依次为 <div class='line2'>、middlePanel(分享/翻页)。
// 正文为微信编辑器粘贴内容,块级元素是大量带内联 style 的 <section>/<p>。
//
// 约束:输出纯文本;过短(<200 字符)或解析失败返回 ''。

const MIN_LEN = 200
const MAX_LEN = 6000

const NAMED_ENTITIES = {
  nbsp: ' ', lt: '<', gt: '>', quot: '"', amp: '&', apos: "'",
  ldquo: '\u201c', rdquo: '\u201d', lsquo: '\u2018', rsquo: '\u2019',
  hellip: '\u2026', mdash: '\u2014', ndash: '\u2013', middot: '\u00b7',
  times: '\u00d7', copy: '\u00a9', reg: '\u00ae', euro: '\u20ac',
  lsqb: '[' , rsqb: ']',
}

export function decodeEntities(s) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      const c = parseInt(h, 16)
      return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ''
    })
    .replace(/&#(\d+);/g, (_, d) => {
      const c = parseInt(d, 10)
      return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ''
    })
    .replace(/&([a-zA-Z]+);/g, (m, name) => NAMED_ENTITIES[name.toLowerCase()] ?? m)
    .replace(/\u00a0/g, ' ')
}

/** 从 HTML 段里生成纯文本:块级换行、行内拼接、合并空白、保留段落 */
export function htmlToText(html) {
  let t = html
  t = t.replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, ' ')
  t = t.replace(/<(img|video|audio|canvas|iframe)\b[^>]*>/gi, ' ')
  t = t.replace(/<br\s*\/?>/gi, '\n')
  t = t.replace(/<\/(p|div|section|h1|h2|h3|h4|h5|h6|li|ul|ol|table|tr|blockquote|pre)\s*>/gi, '\n')
  t = t.replace(/<[^>]+>/g, ' ')
  t = decodeEntities(t)
  t = t.replace(/[ \t　]+/g, ' ')      // 行内空白合并(全角空格一并合)
  t = t.replace(/ ?\n ?/g, '\n')      // 行尾/行首空格去
  t = t.replace(/\n{3,}/g, '\n\n')    // 最多保留一个空行
  return t.trim()
}

/* ---------- 正文容器定位 ---------- */

// 1) 方快网详情页:newsDetail 内的 richContent 块,到 line2/middlePanel 之前
function pickRichContent(html) {
  const m = html.match(/<div[^>]*class='richContent[^']*'[\s\S]*?>([\s\S]*?)(?=<div class='line2'>|<div class='middlePanel'>)/i)
  if (m) return m[1]
  // 退化:richContent 存在但没有 line2 标记,取 richContent 起一大段后截断于 newsDetail 收尾特征
  const m2 = html.match(/<div[^>]*class='richContent[^']*'[\s\S]{0,300000}?>([\s\S]{0,200000}?)/i)
  return m2 ? m2[1] : null
}

const GENERIC_CONTAINER_RE = new RegExp(
  /<(article|main|section|div)\b[^>]*(?:id|class)='[^']*(?:content|article|post|text|detail|entry)[^']*'[^>]*>/gi,
)
GENERIC_CONTAINER_RE2 = new RegExp(
  /<(article|main|section|div)\b[^>]*(?:id|class)='[^']*(?:content|article|post|text|detail|entry)[^']*'[^>]*>/gi,
)

// 2) 通用回退:扫 id/class 含 content|article|post|text|detail|entry 的容器,取正文最长的
function pickGenericContainer(html) {
  // 先删掉明显不属于正文的区域
  const stripped = html
    .replace(/<(nav|header|footer|aside)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<(script|style|noscript)\b[\s\S]*?<\/\1\s*>/gi, ' ')

  let best = ''
  let m
  const re = new RegExp(GENERIC_CONTAINER_RE.source, 'g')
  while ((m = re.exec(stripped)) !== null) {
    const openTag = m[0]
    const tag = m[1].toLowerCase()
    // 粗略取该开标签到同名闭标签(遇到嵌套同名闭标签时,取第一个文本量足够即可)
    const closeRe = new RegExp(`</${tag}\\s*>`, 'gi')
    closeRe.lastIndex = m.index + openTag.length
    let depth = 1
    let end = null
    const openRe = new RegExp(`<${tag}\\b`, 'gi')
    openRe.lastIndex = m.index + openTag.length
    let next
    while (depth > 0 && (next = closeRe.exec(stripped)) !== null) {
      // 在 openRe 下一个开标签与 next 闭标签之间,看是否有开标签
      const inBetween = stripped.slice(m.index + openTag.length, next.index)
      depth += (inBetween.match(new RegExp(`<${tag}\\b`, 'gi')) || []).length
      depth -= 1
      if (depth === 0) { end = next.index + next[0].length; break }
    }
    const seg = stripped.slice(m.index + openTag.length, end ?? Math.min(stripped.length, m.index + 60000))
    const text = htmlToText(seg)
    if (text.length > best.length) best = text
    m.index = Math.max(m.index, (end ?? m.index) + 1)
  }
  return best
}

/**
 * 提取原文正文纯文本。
 * @returns {string} 成功返回 ≥200 字符纯文本(截断至 ≤6000);失败/过短返回 ''
 */
export function extractContent(html) {
  if (!html || typeof html !== 'string') return ''
  let text = ''
  const rc = pickRichContent(html)
  if (rc) text = htmlToText(rc)
  if (text.length < MIN_LEN) {
    const gen = pickGenericContainer(html)
    if (gen.length > text.length) text = gen
  }
  text = text.replace(/\s{2,}/g, (s) => (s.includes('\n') ? s.replace(/[^\n]/g, ' ').replace(/^ +| +$/g, '') : ' ')).trim()
  text = text.replace(/\n[ \t]+/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  if (text.length < MIN_LEN) return ''
  return text.slice(0, MAX_LEN)
}

/**
 * 抓取详情页 HTML(普通 UA,15s 超时)。非 2xx / 超时抛错,由调用方处理。
 * node 内置 fetch(undici)会按 content-encoding 自动解压 gzip/br。
 */
export async function fetchHtml(url, { timeoutMs = 15000, referer } = {}) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        ...(referer ? { Referer: referer } : {}),
      },
      redirect: 'follow',
      signal: ctrl.signal,
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.text()
  } finally {
    clearTimeout(timer)
  }
}
