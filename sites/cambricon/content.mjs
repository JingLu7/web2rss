// cambricon 原文正文提取(→ RSS <content:encoded> 纯文本)
// 只使用 node 内置能力,无 npm 依赖。
//
// 站点结构(2026-12-09 实访 /index.php?m=content&c=index&a=show&catid=127&id=N 确认):
//   纯静态 SSR HTML,无 JSON API(浏览器网络面板亦无 XHR)→ 只有 HTML 分支。
//   正文在 <div class="body">…</div>,其后紧跟 <div class="right">「更多新闻」侧栏
//   —— 正文应在 right 之前截断。正文内含 <br /> 分段、<img> 配图、
//   <div style="text-align:center"> 图注、&ldquo; 等 HTML 实体与 span 样式嵌套。
//
// 提取策略: 定位正文容器(本站 div.body 优先;兜底 <article>/<main> 与
//   id/class 含 content|article|post|text|detail|entry 的常见容器),
//   去 script/style 与 nav/header/footer/aside 等结构噪音,
//   块级标签 → 换行、行内拼接、合并空白、保留段落。

export const MAX_CONTENT = 6000
export const MIN_CONTENT = 200

/** HTML 片段 → 纯文本(去 script/style 与结构噪音,块级换行、行内拼接、合并空白、保留段落) */
export function htmlToText(html) {
  let h = html
  h = h.replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
  h = h.replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
  h = h.replace(/<noscript\b[\s\S]*?<\/noscript>/gi, ' ')
  // 结构噪音块(各标签独立一遍,应对简单嵌套)
  for (const tag of ['aside', 'footer', 'header', 'nav', 'form', 'button']) {
    h = h.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?</${tag}>`, 'gi'), ' ')
  }
  // 块级 → 换行
  h = h.replace(/<(?:p|div|br|li|ul|ol|tr|td|th|h[1-6]|blockquote|pre|section|article|figcaption)\b[^>]*\/?>/gi, '\n')
  // 其余标签剥除(行内拼接为空格)
  h = h.replace(/<[^>]+>/g, ' ')
  // 实体解码(命名实体在前,&amp; 最后,避免二次解码)
  h = h
    .replace(/&nbsp;/gi, ' ')
    .replace(/&ldquo;/gi, '“')
    .replace(/&rdquo;/gi, '”')
    .replace(/&lsquo;/gi, '‘')
    .replace(/&rsquo;/gi, '’')
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&hellip;/gi, '…')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      try { return String.fromCodePoint(+n) } catch { return '' }
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => {
      try { return String.fromCodePoint(parseInt(n, 16)) } catch { return '' }
    })
    .replace(/&amp;/g, '&')
  // 每行合并空白,空行过滤,行间以 \n 分段
  const lines = h
    .split(/\r?\n/)
    .map((l) => l.replace(/[\u00a0\u200b\u2002\u2003\u2009]+/g, ' ').replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
  return lines.join('\n').trim()
}

/** 在 HTML 中定位正文容器,返回其内部 HTML;失败返回 '' */
function pickBody(html) {
  // 1) 本站 CMS(ThinkCMF 风格): <div class="body"> … 到 <div class="right"> 侧栏前
  const b = html.match(
    /<div[^>]*class="[^"]*\bbody\b[^"]*"[^>]*>([\s\S]*?)(?=<div[^>]*class="[^"]*\bright\b[^"]*"|<footer\b|$)/i,
  )
  if (b && b[1].trim()) return b[1]
  // 2) 通用语义容器
  const a = html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)
  if (a) return a[1]
  const mn = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)
  if (mn) return mn[1]
  // 3) 常见正文容器: id/class 含 content|article|post|text|detail|entry(取到页尾,
  //    由 htmlToText 剥噪音;仅作兜底,本站不会走到)
  const tokens = ['content', 'article', 'post', 'text', 'detail', 'entry']
  const divRe = /<div[^>]*\b(?:id|class)="([^"]*)"[^>]*>/gi
  let m
  while ((m = divRe.exec(html)) !== null) {
    const cls = m[1].toLowerCase().split(/\s+/)
    if (cls.some((c) => tokens.some((t) => c.includes(t)))) {
      const rest = html.slice(m.index + m[0].length)
      const cut = rest.search(/<footer\b|<div[^>]*class="[^"]*\b(foot|right|sidebar|nav)\b/i)
      return cut >= 0 ? rest.slice(0, cut) : rest
    }
  }
  return ''
}

/** 原文页 HTML → 纯文本正文;提取不出时返回 ''。调用方以 <MIN_CONTENT 判提取失败。 */
export function extractContent(html) {
  if (!html) return ''
  let t = htmlToText(pickBody(html))
  // 兜底去尾部版权/备案噪音(仅当出现在末尾行时)
  const lines = t.split('\n')
  while (lines.length && /版权所有|备案|All Rights Reserved|Copyright/i.test(lines[lines.length - 1])) {
    lines.pop()
  }
  t = lines.join('\n').trim()
  return t.length > MAX_CONTENT ? t.slice(0, MAX_CONTENT) : t
}