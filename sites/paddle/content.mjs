/**
 * 从 HTML 文本中提取正文纯文本(无 DOM 依赖)。
 * 支持:微信公众号 js_content、paddle serverRenderData.content、通用正文容器启发式。
 */

/** 解码常见 HTML 实体 */
export function decodeEntities(s) {
  return String(s)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/gi, '&')
}

/** 把块级/段落 HTML 转纯文本:块级断行、行内拼接、合并空白 */
export function htmlToText(html) {
  let t = String(html)
  // 去掉脚本/样式(其内容不属于正文文本)
  t = t.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
  t = t.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
  // 注释去掉
  t = t.replace(/<!--[\s\S]*?-->/g, '')
  // <br> → 换行
  t = t.replace(/<br\s*\/?>/gi, '\n')
  // 块级元素标签 → 换行
  t = t.replace(
    /<\/?(p|div|section|article|h[1-6]|li|ul|ol|tr|table|blockquote|pre|figure|figcaption|header|footer|aside|nav)\b[^>]*>/gi,
    '\n',
  )
  // 其余标签去掉
  t = t.replace(/<[^>]+>/g, '')
  t = decodeEntities(t)
  // 行内空白合并,但保留换行
  t = t.replace(/[ \t\r\f\v\u00a0\u200b]+/g, ' ')
  t = t.replace(/ ?\n ?/g, '\n')
  t = t.replace(/\n{2,}/g, '\n')
  return t.trim()
}

/** 在 HTML 中定位 serverRenderData JSON(花括号配对),解析失败返回 null */
export function parseServerRenderData(html) {
  const marker = 'var serverRenderData = '
  const start = html.indexOf(marker)
  if (start < 0) return null
  const from = start + marker.length
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = from; i < html.length; i++) {
    const c = html[i]
    if (inStr) {
      if (esc) esc = false
      else if (c === '\\') esc = true
      else if (c === '"') inStr = false
      continue
    }
    if (c === '"') inStr = true
    else if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(from, i + 1))
        } catch {
          return null
        }
      }
    }
  }
  return null
}

/** 通用正文容器启发式:找 class/id 含 content|article|post|text|detail|entry 的块 */
export function findContentBlock(html) {
  const re =
    /<(?:div|article|section|main)[^>]*(?:class|id)\s*=\s*["'][^"']*(?:content|article|post|text|detail|entry|rich_media)[^"']*["'][^>]*>([\s\S]*?)(?=<\/(?:div|article|section|main)>\s*(?:<[^>]+>\s*)*<(?:footer|nav|aside|script)\b)/gi
  let best = ''
  let m
  while ((m = re.exec(html)) !== null) {
    const win = m[1].slice(0, 500_000)
    const txt = htmlToText(win)
    if (txt.length > best.length) best = txt
    if (best.length > 30_000) break
  }
  return best
}

/**
 * 从详情页 HTML 提取正文纯文本。
 * 优先级: 微信 js_content > paddle serverRenderData.content > 通用容器启发式
 * 返回 null 表示提取失败。
 */
export function extractBody(html) {
  if (!html || typeof html !== 'string') return null

  // 1) 微信公众号文章
  {
    const m = html.match(/<div[^>]*id="js_content"[^>]*>([\s\S]*?)<\/div>\s*<script/i)
    if (m) {
      const txt = htmlToText(m[1])
      if (txt.length >= 200) return txt
    }
  }

  // 2) paddle 官网 serverRenderData(内嵌 JSON, content 为 HTML 片段)
  {
    const j = parseServerRenderData(html)
    const c = j?.result?.content
    if (typeof c === 'string' && c.length > 50) {
      const txt = htmlToText(c)
      if (txt.length >= 200) return txt
    }
  }

  // 3) 通用容器启发式
  {
    const txt = findContentBlock(html)
    if (txt.length >= 200) return txt
  }

  return null
}

/** 去除尾部常见噪声行(扫码/公众号引导等),仅当位于末尾时 */
export function trimNoise(text) {
  const noiseRe =
    /(预览时标签不可点|喜欢作者|轻点两下取消赞|轻点两下取消推荐|分享收藏|在看|已无更多数据|人还在看|上一页|下一页|推荐阅读|热点推荐|相关文章|扫码关注|扫一扫|微信号|公众号|长按.*识别|识别二维码|点击.*关注|原文阅读|阅读原文|微信扫一扫|使用小程序|取消\s*允许|允许\s*取消)/
  const lines = String(text).split('\n')
  let end = lines.length
  for (let i = lines.length - 1; i >= 0; i--) {
    const L = lines[i].trim()
    if (L === '' || noiseRe.test(L)) end = i
    else break
  }
  return lines.slice(0, end).join('\n').trim()
}
