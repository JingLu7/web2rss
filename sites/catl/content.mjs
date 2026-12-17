#!/usr/bin/env tsx
/**
 * catl 正文提取模块 (content.mjs)
 * 
 * 功能:
 * - 解析详情页 HTML,提取正文容器 (<article>, <main>, 或 class/id 含 content|article|post|text|detail|entry 的容器)
 * - 清理导航/头部/页脚/aside/script/style
 * - 合并空白，保留段落结构
 * - 截断 6000 字符，最少 200 字符否则视为失败
 */

/** 正常 User-Agent */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const TIMEOUT_MS = 15_000
const TRUNCATE_LIMIT = 6000
const MIN_LENGTH = 200

const BASE = 'https://www.catl.com'

/** 正文容器选择器 - 匹配常见正文容器 */
const MAIN_CONTAINERS = [
  'article',
  'main',
  '#article',
  '#main',
  '#content',
  '#post',
  '#text',
  '#detail',
  '#entry',
  '.article',
  '.main',
  '.content',
  '.post',
  '.text',
  '.detail',
  '.entry',
  '.article-content',
  '.article-body',
  '.post-content',
  '.post-body',
]

/** 需排除的元素 */
const EXCLUDE_TAGS = ['nav', 'header', 'footer', 'aside', 'script', 'style', 'iframe', 'noscript']

/** 正文内需剔除的类名模式 */
const EXCLUDE_CLASS_RE = /\b(advertisement|ad|advert|广告|sponsor|推广|招聘简历|加入我们|contact|联系方式|联系方式|map|地图)/i

/** 换行符 (保留段落结构但不留空行) */
const LRE = '\n'
const LRR = '\r'

/** HTML 实体解码 */
function decodeEntities(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .trim()
}

/** 从 HTML 中提取最可能的正文容器内容 */
function extractArticleContent(html) {
  // 使用 DOMParser 解析 HTML(DOM 方法比正则更可靠)
  const parser = new DOMParser()
  const doc = parser.parseFromString(html, 'text/html')
  
  // 方案 1: 直接查找 <article> 或 <main>
  const articleEl = doc.querySelector('article')
  if (articleEl) {
    return extractTextFromElement(articleEl)
  }
  
  const mainEl = doc.querySelector('main')
  if (mainEl) {
    return extractTextFromElement(mainEl)
  }
  
  // 方案 2: 遍历匹配 class/id 包含文章相关词的容器
  for (const selector of MAIN_CONTAINERS) {
    const el = doc.querySelector(selector)
    if (el) {
      const text = extractTextFromElement(el)
      // 检查是否有实际内容
      if (text && text.replace(/\s+/g, '').length > 50) {
        return text
      }
    }
  }
  
  // 方案 3: 尝试从 <p> 标签组合 (作为兜底)
  const paras = Array.from(doc.querySelectorAll('p'))
  let text = ''
  for (const p of paras) {
    // 排除明显不是正文的 p
    const className = p.className || ''
    if (EXCLUDE_CLASS_RE.test(className)) continue
    // 检查 p 的开头是否像正文内容
    const firstWord = p.textContent.trim().split(' ')[0]?.toLowerCase()
    if (['a','href','img','span','strong','em','b','i','br'].includes(firstWord || '')) continue
    text += p.textContent + ' '
  }
  if (text && text.length > 50) {
    return decodeEntities(text.slice(0, TRUNCATE_LIMIT))
  }
  
  return ''
}

/** 从元素递归提取纯文本 */
function extractTextFromElement(el) {
  // 排除特定标签
  if (EXCLUDE_TAGS.includes(el.tagName.toLowerCase())) {
    return ''
  }
  
  // 跳过空元素
  if (!el.childNodes || el.childNodes.length === 0) {
    return ''
  }
  
  let text = ''
  
  // 递归遍历子节点
  for (const child of el.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) {
      const t = child.textContent.trim()
      if (t) {
        text += t + ' '
      }
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      const childText = extractTextFromElement(child)
      if (childText) {
        text += childText + ' '
      }
    }
  }
  
  return text
}

/** fetch 文本内容 */
async function fetchText(url) {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: 'follow',
    })
    if (!res.ok) {
      console.error(`catl content: ${url} HTTP ${res.status}`)
      return null
    }
    return new TextDecoder('utf-8').decode(await res.arrayBuffer())
  } catch (e) {
    console.error(`catl content: ${url} 抓取失败: ${(e instanceof Error && e.message) || e}`)
    return null
  }
}

/** 获取正文内容 (返回字符串或 null) */
async function getArticleContent(id) {
  if (!id) {
    console.error(`catl content: 缺少 id`)
    return null
  }
  
  const url = `${BASE}/news/${id}.html`
  const html = await fetchText(url)
  
  if (!html) return null
  
  // 检查最小长度
  const fullText = extractArticleContent(html)
  const trimmed = fullText.trim()
  
  if (trimmed.length < MIN_LENGTH) {
    console.warn(`catl content: ${url} 正文过短 (${trimmed.length} 字),视为失败`)
    return null
  }
  
  const truncated = trimmed.slice(0, TRUNCATE_LIMIT)
  return truncated
}

export { getArticleContent }
