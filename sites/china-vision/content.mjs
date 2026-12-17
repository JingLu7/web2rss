// china-vision 原文正文提取(→ RSS <content:encoded> 纯文本)
// 只使用 node 内置能力,无 npm 依赖。
//
// 站点结构(2026-12-08 实访 /news-detail/*.html 确认):
//   <div class="page-content"> <p>…</p>… </div>
//   其后紧跟 <div class="page-ft"> 上一条/下一条 导航 —— 正文在 page-ft 之前截断。
//   页面为纯静态 HTML,无 JSON API,正文服务端渲染,直接提取。

export const MAX_CONTENT = 6000
export const MIN_CONTENT = 200

/** HTML 片段 → 纯文本(去 script/style,块级换行、行内拼接、合并空白、保留段落) */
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
  h = h.replace(/<(?:p|div|br|li|tr|td|h[1-6]|blockquote|pre|section|article)\b[^>]*\/?>/gi, '\n')
  // 其余标签剥除
  h = h.replace(/<[^>]+>/g, ' ')
  // 实体解码
  h = h
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/g, '&')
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
  // 每行合并空白,空行过滤,行间以 \n 分段
  const lines = h
    .split(/\r?\n/)
    .map((l) => l.replace(/[\u00a0\u200b\u2002\u2003\u2009]+/g, ' ').replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
  return lines.join('\n').trim()
}

/** 在 HTML 中定位正文容器,返回其内部 HTML;失败返回 '' */
function pickBody(html) {
  const divRe = /<div[^>]*class="([^"]*)"[^>]*>/gi
  const skipTokens = new Set(['aside', 'sidebar', 'share', 'time', 'nav', 'menu', 'ft', 'wrap', 'head', 'top', 'footer', 'foot'])
  for (let m; (m = divRe.exec(html)); ) {
    const tokens = m[1].split(/\s+/).flatMap((c) => c.split('-'))
    // 主路径: class 含独立 token "page-content"
    const cls = m[1].split(/\s+/)
    if (cls.includes('page-content')) {
      let body = html.slice(m.index + m[0].length)
      const cut = body.search(/<div[^>]*class="[^"]*\bpage-ft[^"]*"/i)
      if (cut >= 0) body = body.slice(0, cut)
      return body
    }
    // 兜底: 独立 token 命中 content|article|post|text|detail|entry 且不含噪音 token
    if (
      tokens.some((t) => /^(content|article|post|text|detail|entry)$/.test(t)) &&
      !tokens.some((t) => skipTokens.has(t))
    ) {
      return html.slice(m.index + m[0].length)
    }
  }
  // 最后兜底: <article> / <main>
  const a = html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)
  if (a) return a[1]
  const mn = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)
  if (mn) return mn[1]
  return ''
}

/** 原文页 HTML → 纯文本正文;提取不出时返回 '' */
export function extractContent(html) {
  if (!html) return ''
  const t = htmlToText(pickBody(html))
  return t.length > MAX_CONTENT ? t.slice(0, MAX_CONTENT) : t
}
