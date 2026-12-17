/**
 * pytorch.org 博客文章正文提取(无第三方依赖,纯正则)。
 *
 * 站点结构(2026-12 观察):WordPress + Salient 主题,文章页正文位于
 *   <div class="post-content"> → <div class="content-inner"> … </div><!--/post-content-->
 * 正文以 <!--/post-content--> 注释收尾;其后是评论/页脚推广区,不在容器内。
 * content-inner 开头常带一段 <section class="pt-post-projects"> "Featured projects"
 * 推广块,需要剔除。
 *
 * 提取优先级:
 *   1) post-content / content-inner 容器(Salient 主题专用);
 *   2) <article> 块兜底;
 *   3) 通用正文容器启发式(class/id 含 content|article|post|text|detail|entry)。
 */

/** 解码常见 HTML 实体(含数字/十六进制码点) */
export function decodeEntities(s) {
  return String(s)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&hellip;/gi, '…')
    .replace(/&mdash;/gi, '—')
    .replace(/&ndash;/gi, '–')
    .replace(/&lsquo;/gi, '\u2018')
    .replace(/&rsquo;/gi, '\u2019')
    .replace(/&ldquo;/gi, '\u201C')
    .replace(/&rdquo;/gi, '\u201D')
    .replace(/&times;/gi, '×')
    .replace(/&divide;/gi, '÷')
    .replace(/&deg;/gi, '°')
    .replace(/&reg;/gi, '®')
    .replace(/&copy;/gi, '©')
    .replace(/&trade;/gi, '™')
    .replace(/&#(\d+);/g, (_, d) => {
      try { return String.fromCodePoint(+d) } catch { return '' }
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      try { return String.fromCodePoint(parseInt(h, 16)) } catch { return '' }
    })
    .replace(/&amp;/gi, '&')
}

/** 把 HTML 片段转纯文本:块级断行、行内拼接、合并空白、保留段落 */
export function htmlToText(html) {
  let t = String(html)
  t = t.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
  t = t.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
  t = t.replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, '')
  t = t.replace(/<form\b[^>]*>[\s\S]*?<\/form>/gi, '')
  t = t.replace(/<nav\b[^>]*>[\s\S]*?<\/nav>/gi, '')
  t = t.replace(/<!--[\s\S]*?-->/g, '')
  t = t.replace(/<br\s*\/?>/gi, '\n')
  // 块级元素 → 换行
  t = t.replace(
    /<\/?(p|div|section|article|h[1-6]|li|ul|ol|dl|dt|dd|tr|table|blockquote|pre|figure|figcaption|header|footer|aside|main|hr)\b[^>]*>/gi,
    '\n',
  )
  t = t.replace(/<[^>]+>/g, '')
  t = decodeEntities(t)
  // 行内空白合并,保留换行
  t = t.replace(/[ \t\r\f\v\u00a0\u200b]+/g, ' ')
  t = t.replace(/ ?\n ?/g, '\n')
  t = t.replace(/\n{2,}/g, '\n')
  return t.trim()
}

/** 剔除正文容器内的推广样板(Featured projects 区块等) */
function stripBoilerplate(chunk) {
  let c = chunk
  c = c.replace(/<section\b[^>]*pt-post-projects[^>]*>[\s\S]*?<\/section>/gi, '')
  c = c.replace(/<section\b[^>]*aria-label="Featured projects"[^>]*>[\s\S]*?<\/section>/gi, '')
  return c
}

/** 通用正文容器启发式:找 class/id 含 content|article|post|text|detail|entry 的块 */
function genericBlocks(html) {
  const re = /<(?:div|article|section|main)\b[^>]*(?:class|id)\s*=\s*["'][^"']*(?:content|article|post|text|detail|entry)[^"']*["'][^>]*>/gi
  const out = []
  let m
  while ((m = re.exec(html)) !== null) {
    const start = m.index + m[0].length
    // 粗略窗口:截到下一个同类容器开始或 +200KB
    const next = html.slice(start, start + 200_000)
    const win = next.slice(0, 200_000)
    const txt = htmlToText(stripBoilerplate(win))
    if (txt.length > 0) out.push({ start, text: txt })
    if (out.length > 30) break
  }
  // 取最长且不互为前缀包含的几段中最长者即可
  out.sort((a, b) => b.text.length - a.text.length)
  return out[0]?.text ?? ''
}

/**
 * 从文章页 HTML 提取正文纯文本。
 * 失败(过短/无容器)返回 null,由调用方决定留空。
 */
export function extractBody(html) {
  if (!html || typeof html !== 'string') return null

  // 1) Salient 主题:post-content / content-inner,以 <!--/post-content--> 收尾
  let anchor = html.indexOf('class="content-inner"')
  if (anchor < 0) anchor = html.indexOf('class="post-content"')
  if (anchor >= 0) {
    const gt = html.indexOf('>', anchor)
    if (gt > 0) {
      let end = html.indexOf('<!--/post-content-->', gt)
      if (end < 0) end = html.indexOf('</article>', gt)
      if (end > gt) {
        const chunk = stripBoilerplate(html.slice(gt + 1, end))
        const txt = htmlToText(chunk)
        if (txt.length >= 200) return txt
      }
    }
  }

  // 2) <article> 块兜底(去掉嵌套标签影响,直接整体转文本)
  {
    const blocks = html.match(/<article\b[\s\S]*?<\/article>/gi) ?? []
    let best = ''
    for (const b of blocks) {
      const txt = htmlToText(stripBoilerplate(b))
      if (txt.length > best.length) best = txt
    }
    if (best.length >= 200) return best
  }

  // 3) 通用容器启发式
  {
    const txt = genericBlocks(html)
    if (txt.length >= 200) return txt
  }

  return null
}