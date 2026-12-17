// eetrend 原文正文提取(→ RSS <content:encoded> 纯文本)
// 只使用 node 内置能力,无 npm 依赖。
//
// 站点结构(2026-12-17 实访 www.eetrend.com 与 fpga.eetrend.com 文章页确认):
//   Drupal(bootstrap_barrio 主题),正文服务端渲染,无 JSON API。
//   <article class="node …"> 内:
//     <div class="node__content clearfix">
//       <div class="… field--name-body … field__item">…正文(多段)…
//         <div class="eetrend-article-inline-ad" …>…行内广告…</div>
//         …更多 field--name-body 段…
//       </div>
//     </div>
//     <section class="field field--name-comment …">…</section>  ← 评论区,截断
//     <form class="eetrend-article-like-form …">…</form>          ← 点赞表单,截断
//   </article> 之后是 e络盟/相关文章轮播等噪音区块。
//   正文容器判定:优先 node__content / field--name-body,其次 <article>,
//   再 <main>,最后 class 含 content|article|post|text|detail|entry 的 div。

export const MAX_CONTENT = 6000
export const MIN_CONTENT = 200

/**
 * 平衡移除:从首个「开始标签 class 命中 classRe」的 <tag> 起,按同名标签
 * 开/闭计数找到配对闭合,整块删除(可重复,直到无匹配)。
 * 简单非贪婪正则在嵌套同名标签(行内广告内含子 div)时会提前截断破坏后续正文
 * —— 2026-12-17 实踩,故用计数配对。
 */
function removeBalanced(html, tag, classRe) {
  let out = html
  let guard = 0
  for (;;) {
    if (guard++ > 30) break
    const openRe = new RegExp(`<${tag}\\b[^>]*>`, 'gi')
    let m
    let found = false
    while ((m = openRe.exec(out))) {
      const attrStr = (m[0].match(/class="([^"]*)"/) ?? [])[1] ?? ''
      if (!classRe.test(attrStr)) continue
      const start = m.index
      // 从 start 起扫描同名标签配对
      const pairRe = new RegExp(`<${tag}\\b[^>]*>|</${tag}>`, 'gi')
      pairRe.lastIndex = start
      let depth = 0
      let end = -1
      let t
      while ((t = pairRe.exec(out))) {
        if (t[0][1] === '/') {
          depth--
          if (depth === 0) {
            end = t.index + t[0].length
            break
          }
        } else {
          depth++
        }
      }
      if (end > 0) {
        out = out.slice(0, start) + ' ' + out.slice(end)
        found = true
        break
      }
    }
    if (!found) break
  }
  return out
}

/** HTML 片段 → 纯文本(去 script/style/nav 等,块级换行、行内拼接、合并空白、保留段落) */
export function htmlToText(html) {
  let h = html
  h = h.replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
  h = h.replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
  h = h.replace(/<noscript\b[\s\S]*?<\/noscript>/gi, ' ')
  h = h.replace(/<!--[\s\S]*?-->/g, ' ')
  // Drupal 行内广告块(平衡剔除,内含嵌套 div)
  h = removeBalanced(h, 'div', /eetrend-article-inline-ad/)
  // 点赞/评论/相关文章容器(平衡剔除)
  h = removeBalanced(h, 'section', /field--name-comment|comment-wrapper/)
  h = removeBalanced(h, 'form', /eetrend-article-like/)
  h = removeBalanced(h, 'div', /eetrend-related-articles/)
  // 结构噪音块(各标签独立一遍,应对简单嵌套)
  for (const tag of ['aside', 'footer', 'header', 'nav', 'button', 'iframe', 'ins']) {
    h = h.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?</${tag}>`, 'gi'), ' ')
  }
  // 块级 → 换行
  h = h.replace(/<(?:p|div|br|li|tr|td|h[1-6]|blockquote|pre|section|article|figcaption|caption)\b[^>]*\/?>/gi, '\n')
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

/** 在 HTML 中定位正文容器起点(返回内部 HTML 起点;找不到返回 -1) */
function findBodyStart(html) {
  // 1) 最强信号: Drupal 正文字段 field--name-body(主内容 body 一定在 article 内)
  const body = html.match(/<div\b[^>]*class="[^"]*field--name-body[^"]*"[^>]*>/i)
  if (body && body.index >= 0) return body.index + body[0].length
  // 2) node__content
  const nc = html.match(/<div\b[^>]*class="[^"]*node__content[^"]*"[^>]*>/i)
  if (nc && nc.index >= 0) return nc.index + nc[0].length
  // 3) <article>
  const a = html.match(/<article\b[^>]*>/i)
  if (a && a.index >= 0) return a.index + a[0].length
  // 4) <main>
  const mn = html.match(/<main\b[^>]*>/i)
  if (mn && mn.index >= 0) return mn.index + mn[0].length
  // 5) 兜底: id/class 含 content|article|post|text|detail|entry 的 div
  const divRe = /<div[^>]*class="([^"]*)"[^>]*>/gi
  const skipTokens = new Set(['aside', 'sidebar', 'share', 'nav', 'menu', 'ft', 'wrap', 'head', 'top', 'footer', 'foot', 'related'])
  for (let m; (m = divRe.exec(html)); ) {
    const cls = m[1].split(/\s+/)
    const tokens = cls.flatMap((c) => c.split('-'))
    if (
      tokens.some((t) => /^(content|article|post|text|detail|entry)$/.test(t)) &&
      !tokens.some((t) => skipTokens.has(t))
    ) {
      return m.index + m[0].length
    }
  }
  return -1
}

/** 在正文 HTML 中找噪音区块起点(评论区/点赞表单/相关文章),返回最小起点;找不到返回 -1 */
function findNoiseCut(html) {
  let cut = -1
  const pats = [
    /<(?:section|form|div)[^>]*(?:eetrend-article-like|field--name-comment|eetrend-related-articles)[^>]*>/i,
    /<(?:section|form)[^>]*class="[^"]*(?:comment-wrapper|like-form)[^"]*"/i,
  ]
  for (const re of pats) {
    const m = html.match(re)
    if (m && m.index >= 0 && (cut < 0 || m.index < cut)) cut = m.index
  }
  return cut
}

/** 原文页 HTML → 纯文本正文;提取不出时返回 '' */
export function extractContent(html) {
  if (!html) return ''
  const start = findBodyStart(html)
  if (start < 0) return ''
  let body = html.slice(start)
  // 截断噪音区: 点赞表单/评论/相关文章轮播(行内广告在 htmlToText 里平衡剔除)
  const cut = findNoiseCut(body)
  if (cut >= 0) body = body.slice(0, cut)
  // 截断 </article>(正文一定在 article 内,文章结束即正文结束)
  const artEnd = body.search(/<\/article>/i)
  if (artEnd >= 0) body = body.slice(0, artEnd)
  const t = htmlToText(body)
  return t.length > MAX_CONTENT ? t.slice(0, MAX_CONTENT) : t
}