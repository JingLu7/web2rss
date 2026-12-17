// sites/xamv/content.mjs
// xamv 原文全文(content:encoded)抓取辅助模块。
//
// 本站列表条目全部跳转 mp.weixin.qq.com 公众号文章(正文服务端直出在
// <div id="js_content"> 内,无 XHR)。策略:
//   1) 首选 fetch 纯 HTTP 抓取(正常浏览器 UA,15s 超时);
//   2) 仅当 fetch 分支首条即失败(疑似 WAF)时,由 scraper 切换
//      chromium --headless=new --dump-dom 渲染后再提取(见 renderHtml)。
//
// 提取:定位正文容器(微信 js_content / <article> / <main> /
// id|class 含 content|article|post|text|detail),剥离
// script/style/nav/header/footer/aside 等,块级标签转换行、行内标签
// 拼接、空白合并,得到纯文本;截断 6000 字符;<200 字符视为提取失败
// 返回 null(不抛错,调用方跳过该条 content)。
//
// 本模块所有导出函数均不抛出:网络/解析失败一律返回 null,由调用方决定跳过。

import { execFile } from 'node:child_process'
// 2026-12-11 10-task 批二 2.0:chromium 二进制收口到 scripts/chromium-bin.ts
// (原候选列表首位 /usr/bin/chromium 本机不存在、/snap/bin/chromium 已坏;
// 收口后优先 google-chrome 真实二进制,与 5 个 chromium 站同一事实源)。
import { resolveChromiumBin, chromiumProfileDir } from '../../scripts/chromium-bin.ts'

export const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'

export const MAX_CONTENT = 6000 // 正文上限(字符)
const MIN_CONTENT = 200 // 低于此长度视为提取失败
export const TIMEOUT_MS = 15_000 // 单条原文超时

const ENT = { quot: '"', amp: '&', lt: '<', gt: '>', apos: "'", nbsp: ' ' }
export function decodeEntities(s) {
  return String(s)
    .replace(/&#(\d+);/g, (_, n) => {
      const cp = Number(n)
      return Number.isFinite(cp) && cp > 0 && cp < 0x110000 ? String.fromCodePoint(cp) : ' '
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => {
      const cp = parseInt(h, 16)
      return Number.isFinite(cp) && cp > 0 && cp < 0x110000 ? String.fromCodePoint(cp) : ' '
    })
    .replace(/&([a-zA-Z]+);/g, (m, name) => ENT[name] ?? m)
}

// 块级标签(出现即贡献一个换行)
const BLOCK_RE =
  /<\/?(?:p|section|div|article|main|br|li|ul|ol|h1|h2|h3|h4|h5|h6|blockquote|table|thead|tbody|tfoot|tr|td|th|dl|dt|dd|figure|figcaption|pre|hr)\b[^>]*\/?\s*>/gi

// 与正文无关、需连内容整体丢弃的标签
const NOISE_RE =
  /<(?:script|style|noscript|nav|header|footer|aside|iframe|svg|canvas|form|input|button|select|video|audio|source)\b[^>]*>[\s\S]*?<\/(?:script|style|noscript|nav|header|footer|aside|iframe|svg|canvas|form|input|button|select|video|audio)\s*>/gi

// 从 start 位置(容器开标签之后)按标签深度找同名闭合标签,返回内部 HTML。
// 失衡(找不到闭合)返回 null。
function innerByDepth(src, start, tag) {
  let depth = 1
  const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi')
  re.lastIndex = start
  for (const m of src.matchAll(re)) {
    const selfClosing = m[0].endsWith('/>')
    if (m[1] === '/') {
      depth--
      if (depth === 0) return src.slice(start, m.index)
    } else if (!selfClosing) {
      depth++
    }
  }
  return null
}

// 按 (开标签正则, 标签名) 取出容器内部 HTML;匹配不到或失衡返回 null。
function takeContainer(src, openRe, tag) {
  openRe.lastIndex = 0
  const m = openRe.exec(src)
  if (!m) return null
  return innerByDepth(src, m.index + m[0].length, tag)
}

// 容器内部 HTML → 纯文本(保留段落换行结构)
function toPlainText(inner) {
  let s = String(inner ?? '')
  s = s.replace(NOISE_RE, ' ') // 去 script/style/nav/header/footer/aside 等
  s = s.replace(BLOCK_RE, '\n') // 块级 → 换行(br 一并处理)
  s = s.replace(/<[^>]+>/g, ' ') // 行内标签 → 直接拼接
  s = decodeEntities(s)
  const lines = s
    .split('\n')
    .map((l) => l.replace(/[\s\u00a0]+/g, ' ').trim())
    .filter(Boolean)
  // 合并连续完全相同的行(微信常见的 a11y 重复)
  const out = []
  for (const ln of lines) if (out[out.length - 1] !== ln) out.push(ln)
  return out.join('\n')
}

const GENERIC_SKIP = new Set(['html', 'body', 'head', 'a', 'i', 'b', 'span', 'strong', 'em'])

/**
 * HTML 全文 → 正文纯文本。识别不到正文容器时返回 ''。
 * 优先级:微信 js_content → <article> → <main> → 通用正文容器(取文本最长者)。
 */
export function htmlToText(html) {
  const src = String(html ?? '').replace(/<!--[\s\S]*?-->/g, ' ')
  if (!src) return ''

  const primary = [
    { re: /<div\b[^>]*\bid=["']js_content["'][^>]*>/i, tag: 'div' }, // 微信公众号
    { re: /<article\b[^>]*>/i, tag: 'article' },
    { re: /<main\b[^>]*>/i, tag: 'main' },
  ]
  for (const c of primary) {
    const inner = takeContainer(src, c.re, c.tag)
    if (inner == null) continue
    const t = toPlainText(inner)
    if (t.length > 0) return t
  }

  // 通用:id/class 含 content|article|post|text|detail 的容器,候选取文本最长
  const re = /<(?!html\b|body\b|head\b)([a-z][a-z0-9]*)\b[^>]*\b(?:id|class)\s*=\s*["'][^"']*\b(?:content|article|post|text|detail)\b[^"']*["'][^>]*>/gi
  let best = ''
  let n = 0
  for (const m of src.matchAll(re)) {
    if (n++ >= 8) break
    if (GENERIC_SKIP.has(m[1])) continue
    const inner = innerByDepth(src, m.index + m[0].length, m[1])
    if (inner == null) continue
    const t = toPlainText(inner)
    if (t.length > best.length) best = t
  }
  return best
}

/**
 * 从已抓取的 HTML 提取合规正文:纯文本、≥MIN_CONTENT、截断到 MAX_CONTENT。
 * 提取失败(容器缺失/文本过短)返回 null,不抛错。
 */
export function extractContent(html) {
  const text = htmlToText(html).trim()
  if (text.length < MIN_CONTENT) return null
  return text.length > MAX_CONTENT ? text.slice(0, MAX_CONTENT) : text
}

/**
 * fetch 抓取单篇原文页并提取正文。任何失败(超时/非 2xx/提取为空)都返回 null。
 */
export async function fetchArticleContent(url, { timeoutMs = TIMEOUT_MS } = {}) {
  let res
  try {
    res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9',
      },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'follow',
    })
    if (!res.ok) return null
    const html = await res.text()
    return extractContent(html)
  } catch {
    return null
  }
}

// ---- chromium headless 兜底(仅当 fetch 分支整体失败时启用) ----

// 2026-12-11 10-task 批二 2.0:候选解析收口到 scripts/chromium-bin.ts
// (env CHROMIUM_BIN → google-chrome 真实二进制 → wrapper → snap 回退)。
// 本函数保留为兼容出口(scraper.ts 经动态 import 调它),语义不变。
let _chromium = null
export function resolveChromium() {
  if (_chromium === null && _chromium !== false) {
    _chromium = resolveChromiumBin() ?? false
  }
  return _chromium || null
}

/**
 * chromium --headless=new --dump-dom 渲染整页,返回 DOM 字符串;失败返回 null。
 * 单条 20s 进程超时(页面自身 15s),不抛错。
 */
export function renderHtml(url, { timeoutMs = 20_000 } = {}) {
  const bin = resolveChromium()
  if (!bin) return Promise.resolve(null)
  return new Promise((resolve) => {
    execFile(
      bin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        // 2026-12-12 10-task 批二降权配套:chrome headless 在 bwrap 沙箱内必须显式
        // --user-data-dir(沙箱里 HOME 指站点可写区时 chrome 拒绝起,报「Failed to
        // create a unique user data directory」)。profile 固定到站内 .chrome-profile。
        `--user-data-dir=${chromiumProfileDir('xamv')}`,
        `--user-agent=${UA}`,
        '--virtual-time-budget=8000',
        '--timeout=15000',
        '--dump-dom',
        url,
      ],
      { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout) => {
        const out = stdout ? String(stdout) : ''
        resolve(err || !out.length ? null : out)
      },
    )
  })
}
