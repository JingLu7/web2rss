// web2rss leiphone 正文全文提取辅助模块(纯 Node 内置, 无第三方依赖)
//
// 站点观察(2026-12-17, curl 对照 3 篇文章页: ai/robot/academic 栏目):
// - 文章页为服务端渲染(UTF-8, 无 JSON 正文 API), 正文区结构:
//     <div class="article-left">            ← 正文容器起点
//       <div class="lph-article-comView">   (内含微信样式富文本 <section>/<span>)
//       … 正文段落 …
//       <!-- 相关文章 -->                    ← 正文结束标记(其后为推荐/评论区)
//       <div class="realted-article …">     (相关文章, 必须排除)
//     <div class="article-right">           (作者卡片/热门文章侧栏, 必须排除)
// - 正文为微信编辑器(yiban)生成的嵌套 <section>/<span> 富文本, 块级换行
//   主要靠 <section>/<p> 边界; <img> 无文本, 自然剥离。
// - 正文尾部常带「雷峰网(公众号：雷峰网)」与转载须知, 属原文一部分, 保留;
//   其后的「N人收藏 / 分享：」为页面控件文本, 按行剔除。
//
// 提取策略: 定位 <div class="article-left"> → 截到「相关文章」注释 /
// realted-article / article-right 任一先出现的结束标记 → 剔除
// script/style/nav/header/footer/aside 与 HTML 注释 → 块级标签转换行、
// 行内拼接 → 实体解码 → 合并空白。失败(空/过短)返回 null, 单条失败不影响整站。

const END_MARKERS = [
  '<!-- 相关文章 -->',
  'class="realted-article',
  '<div class="article-right"',
]

// 块级/换行标签 → 换行(微信富文本以 section/p 为段落边界)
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
 * 返回 null 表示提取失败(页面结构不符/正文过短 <200 字符)。
 */
export function extractArticleText(html) {
  if (!html || typeof html !== 'string') return null

  const start = html.search(/<div[^>]*class="[^"]*\barticle-left\b[^"]*"[^>]*>/i)
  if (start < 0) return null

  // 结束标记: 取最先出现的那个(相关文章注释 / 相关文章容器 / 右侧栏)
  let end = -1
  for (const m of END_MARKERS) {
    const i = html.indexOf(m, start)
    if (i >= 0 && (end < 0 || i < end)) end = i
  }
  if (end < 0) end = html.length
  let seg = html.slice(start, end)

  // 剔除脚本/样式/导航页脚等噪音块(含自身内容); HTML 注释一并去掉
  seg = seg.replace(/<(script|style|nav|header|footer|aside|noscript)\b[\s\S]*?<\/\1\s*>/gi, ' ')
  seg = seg.replace(/<!--[\s\S]*?-->/g, ' ')

  // 结束标记可能切在开标签中间, 剥离 seg 末尾未闭合的标签残片
  seg = seg.replace(/<[^>]*$/, ' ')

  // 块级/换行标签 → 换行, 行内拼接; 其余标签剥离
  seg = seg.replace(BLOCK_TAGS, '\n')
  seg = seg.replace(/<[^>]*>/g, '')

  let text = decodeEntities(seg)
  // 每行去首尾空白、去空行, 段落间保留单换行
  text = text
    .split('\n')
    .map((l) => l.replace(/[ \t\u3000]+/g, ' ').trim())
    .filter((l) => l.length > 0)
    // 剔除页面控件残行(收藏/分享/点赞按钮文本)
    .filter((l) => !/^(?:\d+\s*人?收藏|人收藏|分享[：:]?|点赞|收藏|举报)$/.test(l))
    .join('\n')
  // 行内残余多余空白合并
  text = text.replace(/ {2,}/g, ' ')

  if (text.replace(/\s/g, '').length < 200) return null // 过短视为提取失败
  return text.slice(0, 6000) // 截断 6000 字符
}