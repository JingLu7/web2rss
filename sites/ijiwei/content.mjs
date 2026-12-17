// sites/ijiwei/content.mjs
// ijiwei (爱集微) 原文全文(content:encoded)抓取辅助模块。
//
// 站点结构(2026-12-09 curl 实测):
//   - 列表 API /api/news/feedstream 只带 intro(简介),无全文字段 → 走 HTML 分支;
//   - 详情页 https://www.ijiwei.com/n/<news_id> 为服务端静态直出,
//     正文在 <div class="media-article-content"> 内(纯 <p>/<span> 结构),
//     外层 <article class="media-article"> / <main class="main">;
//     同页还有 list-right 热文榜/广告/分享条等噪音,不在正文容器内。
//   - 纯 fetch(正常 UA)即可 200,无 WAF,无需浏览器渲染。
//
// 策略:
//   1) fetch 详情页(正常 UA,15s 超时,Referer 带上列表页);
//   2) 容器优先级: div.media-article-content → <article class="media-article">
//      → 任意 <article> → <main> → id/class 含 content|article|post|text|
//      detail|entry 的 div/section;
//   3) 剥离 script/style/noscript/nav/header/footer/aside 与注释,
//      块级标签转换行、行内拼接、实体解码、合并空白、保留段落;
//   4) 截断 6000 字符;<200 字符视为提取失败返回 null(不抛错)。
//
// 本模块所有导出函数均不抛出:网络/解析失败一律返回 null,由调用方跳过该条。

export const MAX_CONTENT = 6000 // 正文上限(字符)
export const TIMEOUT_MS = 15_000 // 单条原文请求超时
const MIN_CONTENT = 200 // 低于此长度视为提取失败

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

const ENT = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
  nbsp: ' ', ndash: '–', mdash: '—', hellip: '…',
  reg: '®', trade: '™', middot: '·', bull: '•',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
}

function decodeEntities(s) {
  return String(s)
    .replace(/&#(\d+);/g, (_, n) => {
      const cp = Number(n)
      return Number.isFinite(cp) && cp > 0 && cp < 0x110000 ? String.fromCodePoint(cp) : ' '
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => {
      const cp = parseInt(n, 16)
      return Number.isFinite(cp) && cp > 0 && cp < 0x110000 ? String.fromCodePoint(cp) : ' '
    })
    .replace(/&([a-zA-Z]+);/g, (e, name) => ENT[name.toLowerCase()] ?? e)
}

/** 删除注释与 script/style/noscript(先删避免标签内容误伤) */
function stripNoise(html) {
  return String(html)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
}

/** 结构性噪音容器(导航/页眉/页脚/侧栏),整块删除 */
function stripBoilerplate(html) {
  return stripNoise(html).replace(
    /<(nav|header|footer|aside)(?=[\s>])[^>]*>[\s\S]*?<\/\1\s*>/gi,
    ' ',
  )
}

const BLOCK_TAGS = [
  'p', 'div', 'section', 'article', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'li', 'tr', 'blockquote', 'figcaption', 'pre', 'ul', 'ol', 'table',
  'figure', 'dl', 'dt', 'dd',
]

/** 片段 HTML → 纯文本:块级转换行、行内拼接、实体解码、合并空白、保留段落 */
function htmlToText(frag) {
  let s = stripBoilerplate(frag)
  s = s.replace(/<(br|hr)\s*\/?\s*>/gi, '\n')
  for (const tag of BLOCK_TAGS) {
    s = s.replace(new RegExp(`</?${tag}(?=[\\s>/])[^>]*>`, 'gi'), '\n')
  }
  s = s.replace(/<[^>]+>/g, '') // 其余未识别标签去壳保文本
  s = decodeEntities(s)
  // 去零宽字符,合并空白,空行丢弃 → 段落以单换行分隔
  s = s
    .replace(/[\u200b-\u200f\u2028\u2029\ufeff]/g, '')
    .replace(/[ \t\u00A0\u3000]+/g, ' ')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .join('\n')
  return s.trim()
}

/**
 * 从 openIdx 处的 <tag ...> 开始,按同名标签配对计数截取完整元素片段。
 * 未配对(结构异常)时截到文末,由后续清洗兜底。
 */
function sliceBalanced(html, openIdx, tag) {
  const re = new RegExp(`<${tag}(?=[\\s>/])[^>]*>|</${tag}\\s*>`, 'gi')
  re.lastIndex = openIdx
  let depth = 0
  let m
  while ((m = re.exec(html))) {
    const tok = m[0]
    if (tok.startsWith('</')) {
      depth--
      if (depth === 0) return html.slice(openIdx, re.lastIndex)
    } else if (!tok.endsWith('/>')) {
      depth++
    }
  }
  return html.slice(openIdx)
}

/** 按优先级在单个 HTML 中挑正文容器并转纯文本;均不合格返回 null */
function pickFragment(html) {
  const candidates = [
    // 1) 本站精确容器(实测最稳)
    { tag: 'div', re: /<div[^>]*class="[^"]*media-article-content[^"]*"[^>]*>/i },
    // 2) 本站外层文章容器
    { tag: 'article', re: /<article[^>]*class="[^"]*media-article[^"]*"[^>]*>/i },
    // 3) 通用 <article>
    { tag: 'article', re: /<article(?=[\s>])/i },
    // 4) 通用 <main>
    { tag: 'main', re: /<main(?=[\s>])/i },
    // 5) id/class 含常见正文容器关键词的块
    {
      tag: null,
      re: /<(div|section)(?=[\s>])[^>]*(?:id|class)="[^"]*(?:content|article|post|text|detail|entry)[^"]*"[^>]*>/i,
    },
  ]
  for (const { tag, re } of candidates) {
    const m = re.exec(html)
    if (!m) continue
    const elTag = tag ?? m[1]
    const text = htmlToText(sliceBalanced(html, m.index, elTag))
    if (text.length >= MIN_CONTENT) return text
  }
  return null
}

/** 详情页 HTML → 正文纯文本(截断 6000);失败返回 null。不抛出。 */
export function extractContent(html) {
  try {
    const text = pickFragment(String(html ?? ''))
    if (!text || text.length < MIN_CONTENT) return null
    // 截断后清理:若截断点落在代理对(如 emoji)中间会留下孤立代理项,
    // 写入 XML/JSON 时会产生非法替换符,故剔除孤立代理项再截。
    const clean = text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
    return clean.slice(0, MAX_CONTENT)
  } catch {
    return null
  }
}

/**
 * 抓取单条原文页并提取正文纯文本。
 * 任何失败(超时/非 2xx/解析为空/过短)返回 null,不抛出。
 */
export async function fetchArticleContent(url, { timeoutMs = TIMEOUT_MS } = {}) {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        Referer: 'https://www.ijiwei.com/jwnews',
      },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'follow',
    })
    if (!res.ok) return null
    return extractContent(await res.text())
  } catch {
    return null
  }
}