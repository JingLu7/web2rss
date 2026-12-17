// web2rss qbitai 正文全文提取辅助模块(纯 Node 内置, 无第三方依赖)
//
// 站点观察(2026-12, curl 对照):
// - qbitai 文章页为服务端渲染 WordPress(主题 liangziwei), 正文在
//   <div class="article"> 内: <h1>标题 + <div class="article_info">作者/时间
//   + 若干 <p data-track="N"> 段落 + <h1 class="pgc-h-forward-slash"> 小节标题
//   + <div class="pgc-img"> 配图; 正文以 <div class="line_font"> 版权声明行
//   收尾, 之后是 <div class="tags"> 标签栏与「相关阅读」推荐区(picture_text,
//   与列表页同款结构, 必须排除)。页面 <header>/<nav> 均在正文 div 之前。
// - 无 JSON 列表 API; 正文抓取走 HTML 分支。
//
// 提取策略: 定位 <div class="article"> → 截到「相关阅读」/「line_font 版权
// 行」/「class="tags"」任一先出现的结束标记 → 剔除 script/style/nav/header/
// footer/aside 与 article_info(标题作者区)→ 块级标签转换行、行内拼接 →
// 实体解码 → 合并空白。失败(空/过短)返回 null, 单条失败不影响整站。

const END_MARKERS = [
  '<!--相关阅读',
  'class="xiangguan"',
  'class="tags"',
  'class="person_box"',
  'class="line_font"',
]

const BLOCK_TAGS = /<(?:\/)?(?:p|div|h[1-6]|li|ul|ol|blockquote|tr|table|section|article|br)\b[^>]*>/i

/** 解码常见 HTML 实体 */
function decodeEntities(s) {
  const named = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    hellip: '…', middot: '·', mdash: '—', ndash: '–', copy: '©',
    laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  }
  return s
    .replace(/&#(\d+);/g, (_, d) => {
      const c = Number(d)
      return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ''
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => {
      const c = parseInt(h, 16)
      return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ''
    })
    .replace(/&([a-zA-Z]+);/g, (m, name) => named[name.toLowerCase()] ?? m)
}

/**
 * 从文章页 HTML 提取正文纯文本。
 * 返回 null 表示提取失败(页面结构不符/正文过短)。
 */
export function extractArticleText(html) {
  if (!html || typeof html !== 'string') return null

  const start = html.search(/<div[^>]*class="[^"]*\barticle\b[^"]*"[^>]*>/i)
  if (start < 0) return null

  // 结束标记: 取最先出现的那个
  let end = -1
  for (const m of END_MARKERS) {
    const i = html.indexOf(m, start)
    if (i >= 0 && (end < 0 || i < end)) end = i
  }
  if (end < 0) end = html.length
  let seg = html.slice(start, end)

  // 剔除脚本/样式/导航页脚等噪音块(含自身内容)
  seg = seg.replace(/<(script|style|nav|header|footer|aside|noscript)\b[\s\S]*?<\/\1\s*>/gi, ' ')
  // 剔除作者信息区(article_info 内为 author/date/time/from 等 span)与摘要块
  // (zhaiyao 与产出 summary 字段重复);图注 pgc-img-caption 属正文补充, 保留。
  seg = seg.replace(/<span[^>]*class="[^"]*\b(?:author|date|time|from)\b[^"]*"[^>]*>[\s\S]*?<\/span>/gi, ' ')
  seg = seg.replace(/<div[^>]*class="[^"]*\bzhaiyao\b[^"]*"[^>]*>[\s\S]*?<\/div>/i, ' ')

  // HTML 注释一并去掉
  seg = seg.replace(/<!--[\s\S]*?-->/g, ' ')

  // 结束标记可能切在开标签中间(如 "<div class=\"line_font\"" 前的 "<div "),
  // 剥离 seg 末尾未闭合的标签残片
  seg = seg.replace(/<[^>]*$/, ' ')

  // 块级/换行标签 → 换行, 行内拼接
  seg = seg.replace(BLOCK_TAGS, '\n')
  // 其余标签剥离
  seg = seg.replace(/<[^>]*>/g, '')

  let text = decodeEntities(seg)
  // 每行去首尾空白、去空行, 段落间保留单换行
  text = text
    .split('\n')
    .map((l) => l.replace(/[ \t\u3000]+/g, ' ').trim())
    .filter((l) => l.length > 0)
    .join('\n')
  // 行内残余多余空白合并
  text = text.replace(/ {2,}/g, ' ')

  if (text.replace(/\s/g, '').length < 200) return null // 过短视为提取失败
  return text.slice(0, 6000) // 截断 6000 字符
}