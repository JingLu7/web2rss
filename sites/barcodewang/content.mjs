/**
 * barcodewang 正文提取辅助模块(纯文本,给 RSS content:encoded 用)
 *
 * 输入详情页 HTML,输出正文纯文本;提取失败返回 null。
 * 规则:
 *  - 容器优先级: <article> → <main> → class/id 含 content|article|post|text|detail|entry 的块
 *    → <body> 兜底;
 *  - 去除 script/style/nav/header/footer/aside 及 meta 日期块;
 *  - 块级标签转换行、行内拼接、合并空白、保留段落;
 *  - 截断 6000 字符;少于 200 字符视为提取失败(返回 null)。
 */

const MIN_LEN = 200
const MAX_LEN = 6000

/** 去除不需要的区块(先删 script/style 避免误伤,再删结构性容器) */
function stripNoise(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, '')
    // 详情页 meta 块(日期/栏目),非正文
    .replace(/<ul class="meta"[\s\S]*?<\/ul>/gi, '')
    .replace(/<(nav|header|footer|aside)[\s\S]*?<\/\1>/gi, '')
}

/** 按优先级挑选正文容器 HTML 片段 */
function pickContainer(html) {
  const art = html.match(/<article[^>]*>([\s\S]*?)<\/article>/i)
  if (art && art[1].trim()) return art[1]
  const main = html.match(/<main[^>]*>([\s\S]*?)<\/main>/i)
  if (main && main[1].trim()) return main[1]
  // class/id 常见正文容器
  const cont = html.match(
    /<(?:div|section|td)[^>]*(?:class|id)="[^"]*(?:content|article|post|text|detail|entry)[^"]*"[^>]*>([\s\S]*?)/i
  )
  if (cont) {
    // 贪婪到文末不可靠:粗略截取,后续清洗足以得到正文
    let frag = cont[1]
    const end = frag.search(/<(?:footer|nav)[\s>]/i)
    if (end > 0) frag = frag.slice(0, end)
    return frag
  }
  const body = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i)
  return body ? body[1] : html
}

/** HTML 片段 → 纯文本:块级换行、去标签、合并空白 */
function htmlToText(frag) {
  let s = frag
    // 块级结束/换行标签 → 换行符
    .replace(/<\s*(?:br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article|\/td|\/th)\b[^>]*>/gi, '\n')
    .replace(/<\s*(?:p|div|li|h[1-6]|tr|section|article|td|th)\b[^>]*>/gi, '\n')
    // 去掉其余标签
    .replace(/<[^>]+>/g, '')
  // 实体解码(常见即可)
  s = s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .replace(/&amp;/g, '&')
  // 行内空白合并;连续换行压成一个空行;去首尾空白
  s = s
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n')
  return s.trim()
}

/**
 * 从详情页 HTML 提取正文纯文本。
 * @param {string} html 详情页 HTML
 * @returns {string | null} 截断至 6000 字符的纯文本;过短/失败返回 null
 */
export function extractArticleText(html) {
  if (!html || typeof html !== 'string') return null
  try {
    const clean = stripNoise(html)
    const frag = pickContainer(clean)
    const text = htmlToText(frag)
    if (!text || text.length < MIN_LEN) return null
    return text.length > MAX_LEN ? text.slice(0, MAX_LEN) : text
  } catch {
    return null
  }
}