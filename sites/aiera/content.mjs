// sites/aiera/content.mjs — aiera(新智元)原文正文提取辅助模块
// 纯 Node 内置能力, 无第三方依赖; 供 scraper.ts 调用。
//
// 站点正文机制(2026-12-09 实测):
//   文章页 https://aiera.com.cn/asi-post.html?id=<id> 是 JS 渲染壳,
//   页面脚本 fetch("/wp-json/wp/v2/posts/<id>") 后把 content.rendered
//   注入 #postBody。因此正文首选走该 JSON API(API 直接带全文 HTML 字段);
//   HTML 兜底分支按 <main>/<article>/常见正文容器解析(应对页面改为
//   服务端渲染或 API 失效的情形)。两条分支最终都经 htmlToPlainText
//   清洗为纯文本。

/** 命名实体表(与 scraper.ts clean() 保持一致) */
const NAMED = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  hellip: '…', middot: '·', mdash: '—', ndash: '–', copy: '©',
  laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
}

/** 解码 HTML 命名/数字实体(不解码标签) */
export function decodeEntities(s) {
  return String(s)
    .replace(/&#(\d+);/g, (_, d) => {
      const c = Number(d)
      return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ''
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => {
      const c = parseInt(h, 16)
      return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ''
    })
    .replace(/&([a-zA-Z]+);/g, (m, name) => NAMED[name.toLowerCase()] ?? m)
}

/** 需要整块剔除的元素(含内容) */
const DROP_RE = /<(script|style|noscript|nav|header|footer|aside|form|button|select|svg|iframe)\b[\s\S]*?<\/\1\s*>/gi
/** 视为块级、前后产生换行的标签 */
const BLOCK_RE = /<\/?(?:p|div|section|article|main|li|ul|ol|tr|td|th|table|tbody|thead|h[1-6]|blockquote|figcaption|figure|pre|address|hr)\b[^>]*>/gi

/**
 * HTML → 纯文本:
 * 剔除 script/style/nav/header/footer/aside 等; 块级标签转换行、
 * 行内标签拼接; 解码实体; 行内合并空白、行间保留段落; 截断到 maxChars。
 */
export function htmlToPlainText(html, maxChars = 6000) {
  let s = String(html ?? '')
  s = s.replace(DROP_RE, '\n')
  s = s.replace(/<(script|style|noscript|nav|header|footer|aside)\b[^>]*>/gi, '\n') // 未闭合防御
  s = s.replace(/<br\s*\/?>/gi, '\n')
  s = s.replace(BLOCK_RE, '\n')
  s = s.replace(/<[^>]*>/g, '') // 其余标签一律剥离(行内拼接)
  s = decodeEntities(s)
  s = s.replace(/\r\n?/g, '\n')
  s = s
    .split('\n')
    .map((l) => l.replace(/[ \t\u00a0\u3000]+/g, ' ').trim())
    .filter((l) => l.length > 0)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (s.length > maxChars) s = s.slice(0, maxChars)
  return s
}

/**
 * 从文章详情页 HTML 中挑选正文容器并提取纯文本。
 * 优先级: <article> → <main> → id/class 含 content|article|post|text|detail|entry
 * 的容器; 找不到则整页去掉噪声元素后兜底。
 */
export function extractFromHtmlPage(html, maxChars = 6000) {
  const full = String(html ?? '')
  const candidates = []

  // <article> / <main> 整体
  const art = /<article\b[^>]*>([\s\S]*?)<\/article\s*>/i.exec(full)
  if (art) candidates.push(art[1])
  const main = /<main\b[^>]*>([\s\S]*?)<\/main\s*>/i.exec(full)
  if (main) candidates.push(main[1])

  // id/class 命中正文关键词的容器(简单配对: 从开标签到同名闭合, 允许嵌套)
  const contRe = /<(div|section|article)\b[^>]*(?:id|class)="[^"]*(?:content|article|post|text|detail|entry)[^"]*"[^>]*>/gi
  let m
  while ((m = contRe.exec(full)) && candidates.length < 6) {
    const tag = m[1].toLowerCase()
    const start = m.index + m[0].length
    // 粗略配对同名标签计数(嵌套场景)
    let depth = 1
    const re = new RegExp(`<${tag}\\b[^>]*>|</${tag}\\s*>`, 'gi')
    re.lastIndex = start
    let t
    let end = full.length
    while ((t = re.exec(full))) {
      depth += t[0][1] === '/' ? -1 : 1
      if (depth === 0) {
        end = t.index
        break
      }
    }
    candidates.push(full.slice(start, end))
  }

  let best = ''
  for (const c of candidates) {
    const t = htmlToPlainText(c, maxChars)
    if (t.length > best.length) best = t
    if (best.length >= maxChars) break
  }
  if (best.length >= 200) return best

  // 兜底: 整页(已去噪)提取, 仍太短则视为失败
  const whole = htmlToPlainText(full, maxChars)
  return whole.length > best.length ? whole : best
}

/** 从文章 URL 提取 WordPress 文章 id(asi-post.html?id=127300) */
export function postIdFromUrl(url) {
  const m = /[?&](?:id|p)=(\d+)/.exec(String(url ?? ''))
  return m ? m[1] : null
}