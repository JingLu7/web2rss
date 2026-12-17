// daheng-imaging 原文全文提取(纯文本)
//
// 站点实测(2026-12-10):
// - 阿里云 WAF 仅按 UA 特征拦截:带 "Chrome/131..." 完整 UA 的请求返回 ~23KB
//   acw_sc__v2 挑战页;简短 UA(如 "Mozilla/5.0")或无 UA 直出真实页面(文章页 ~140KB)。
// - 文章正文容器:div.wrap.nxq_02(nxq_01 为标题区,nxq_04 为"相关推荐",均须排除)。
// - 正文为服务端直出 HTML,无需 JS 渲染;单页 fetch ~0.4s。
//
// 提取规则:取 nxq_02 容器 → 去 script/style → 块级标签转换行 → 去标签 →
// 实体解码 → 空白合并/去空行/相邻重复行合并。结果截断 6000 字符;
// <200 字符视为提取失败返回 null(调用方留空 content,不报错)。

const MAX_LEN = 6000
const MIN_LEN = 200

/** HTML 实体解码(数值实体 + 常见命名实体;未知实体留原样防御性处理) */
function decodeEntities(s) {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => {
      try {
        return String.fromCodePoint(parseInt(h, 16))
      } catch {
        return ''
      }
    })
    .replace(/&#(\d+);/g, (_, d) => {
      try {
        return String.fromCodePoint(parseInt(d, 10))
      } catch {
        return ''
      }
    })
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
}

/** 用 div 深度扫描截取 class 含 nxq_02 的容器 HTML;找不到返回 -1 语义(null) */
function sliceContainer(html, classKey) {
  const i = html.indexOf(classKey)
  if (i < 0) return null
  const open = html.lastIndexOf('<div', i)
  if (open < 0) return null
  const tagRe = /<\/?div\b[^>]*>/gi
  tagRe.lastIndex = open
  let depth = 0
  let m
  while ((m = tagRe.exec(html)) !== null) {
    if (m[0][1] === '/') {
      depth--
      if (depth === 0) return html.slice(open, m.index + m[0].length)
    } else {
      depth++
    }
  }
  return html.slice(open) // 未闭合(异常页)时取剩余部分,交给长度校验兜底
}

/** 容器 HTML → 纯文本(块级换行、行内拼接、合并空白、保留段落) */
function htmlToText(seg) {
  let s = seg.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
  s = s.replace(/<br\s*\/?>/gi, '\n')
  s = s.replace(/<\/(p|div|h[1-6]|li|tr|section|article|blockquote|ul|ol|table)>/gi, '\n')
  s = s.replace(/<[^>]+>/g, '')
  s = decodeEntities(s)
  const lines = s
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
  const out = []
  for (const l of lines) {
    if (out.length === 0 || out[out.length - 1] !== l) out.push(l)
  }
  return out.join('\n')
}

/**
 * 从文章页 HTML 提取正文纯文本。
 * 优先站点专属容器 nxq_02;失败时回退到通用正文容器(id/class 含
 * content|article|post|text|detail|entry)或 article/main 标签。
 * 结果截断 6000 字符;<200 字符返回 null(视为提取失败)。
 */
export function extractArticleText(html) {
  if (!html || typeof html !== 'string') return null
  let text = ''
  const nxq = sliceContainer(html, 'nxq_02')
  if (nxq) text = htmlToText(nxq)
  if (!text || text.length < MIN_LEN) {
    // 通用回退:常见正文容器
    const cands = [
      ...html.matchAll(/<(article|main)\b[^>]*>([\s\S]*?)<\/\1>/gi),
      ...html.matchAll(/<div\b[^>]*(?:id|class)="[^"]*(?:content|article|post|text|detail|entry)[^"]*"[^>]*>([\s\S]*?)<\/div>/gi),
    ]
    for (const m of cands) {
      const t = htmlToText(m[2] ?? m[1] ?? '')
      if (t.length > text.length) text = t
    }
  }
  if (!text || text.length < MIN_LEN) return null
  return text.length > MAX_LEN ? text.slice(0, MAX_LEN) : text
}

/** WAF 挑战页/空页检测(短响应、acw_sc 标记、无正文容器) */
export function looksLikeWaf(html) {
  if (!html) return true
  return /acw_sc__v|aliyun_waf|aliyunwaf/i.test(html) || html.length < 30000
}