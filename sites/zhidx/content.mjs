// zhidx 正文提取(纯文本):供 sites/zhidx/scraper.ts 对列表前 8 条抓原文页用。
//
// 站点结构(2026-12-09 实测 /p/618855.html):
//   - WordPress 服务端渲染,无 <article>/<main> 标签;正文容器为
//     #info-left .post-content(其兄弟节点是 post-title/post-share/post-tag/comments)。
//   - 列表 JSON API(admin-ajax)只带 desp 导语,无全文字段 → 正文必须走 HTML 分支。
//   - 正文内含 <p>/<blockquote>/<h2>/<ul>/<img>,尾部参考文献也是正文的一部分,直接保留。
//
// 提取规则(按任务约束):
//   - 解析容器优先级: #info-left .post-content → .post-content → #info-left →
//     article/main → id/class 含 content|article|post|text|detail|entry 的常见容器;
//   - 递归遍历: nav/header/footer/aside/script/style/noscript/iframe 一律跳过;
//     块级标签(P/DIV/BR/H1-6/LI/BLOCKQUOTE/SECTION/ARTICLE 等)输出换行,
//     行内标签(SPAN/A/STRONG/EM/IMG 等)直接拼接文本;
//   - 合并空白、去空行、掐头去尾空行;
//   - 截断 6000 字符;不足 200 字符返回 ''(视为提取失败,调用方留空,不报错)。
//
// 依赖: linkedom(仓库 devDependencies, sites/catl/scraper.ts 同款用法),
//       解析失败时返回 ''(由调用方跳过该条,绝不让整站失败)。
import { parseHTML } from 'linkedom'

export const CONTENT_TRUNCATE_LIMIT = 6000
export const CONTENT_MIN_LENGTH = 200

const SKIP_TAGS = new Set([
  'nav', 'header', 'footer', 'aside', 'script', 'style', 'noscript', 'iframe',
  'template', 'svg', 'form', 'button',
])
const BLOCK_TAGS = new Set([
  'p', 'div', 'section', 'article', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'ul', 'ol', 'li', 'blockquote', 'pre', 'table', 'tr', 'br', 'hr', 'figure',
  'figcaption', 'main', 'header', 'footer', 'aside', 'nav', 'dl', 'dt', 'dd',
])

/** 候选正文容器选择器(按优先级;id/class 含 content|article|post|text|detail|entry) */
const CONTAINER_SELECTORS = [
  '#info-left .post-content',
  '.post-content',
  '.entry-content',
  '.article-content',
  '.article-body',
  '.post-body',
  '#info-left',
  'article',
  'main',
  '#content',
  '.content',
  '.article',
  '.post',
  '.text',
  '.detail',
  '.entry',
]

/**
 * 递归提取元素内的纯文本。
 * 块级标签输出换行;行内标签直接拼文本;SKIP_TAGS 子树整体跳过。
 * 返回的文本中,元素之间的换行由块级标签产生。
 */
function extractText(el, out) {
  const tag = (el.tagName || '').toLowerCase()
  if (SKIP_TAGS.has(tag)) return
  for (const child of el.childNodes) {
    if (child.nodeType === 3) {
      // TEXT_NODE
      const t = child.textContent
      if (t && t.trim()) out.push(t)
    } else if (child.nodeType === 1) {
      // ELEMENT_NODE
      const ctag = (child.tagName || '').toLowerCase()
      if (BLOCK_TAGS.has(ctag)) out.push('\n')
      extractText(child, out)
      if (BLOCK_TAGS.has(ctag)) out.push('\n')
    }
  }
}

/** 合并空白: 行内空白压成单空格,块级换行保留,去多余空行,掐头去尾 */
function normalize(raw) {
  return raw
    .replace(/[ \t\u00a0]+/g, ' ') // 行内空白 → 单空格
    .replace(/ ?\n ?/g, '\n') // 换行两侧空格去掉
    .replace(/\n{2,}/g, '\n') // 连续空行合并
    .replace(/\s*\n\s*/g, '\n') // 换行前后杂散空白
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join('\n')
    .trim()
}

/**
 * 从文章页 HTML 提取正文纯文本。
 * @param {string} html 原文页 HTML
 * @returns {string} 纯文本(≤6000 字符);提取失败/过短返回 ''
 */
export function extractContent(html) {
  if (!html || typeof html !== 'string') return ''
  let doc
  try {
    doc = parseHTML(html).document
  } catch {
    return ''
  }
  if (!doc || typeof doc.querySelector !== 'function') return ''

  let text = ''
  for (const sel of CONTAINER_SELECTORS) {
    let el
    try {
      el = doc.querySelector(sel)
    } catch {
      continue
    }
    if (!el) continue
    const out = []
    extractText(el, out)
    text = normalize(out.join(''))
    if (text.length >= CONTENT_MIN_LENGTH) break
  }
  if (text.length < CONTENT_MIN_LENGTH) return ''
  return text.slice(0, CONTENT_TRUNCATE_LIMIT)
}