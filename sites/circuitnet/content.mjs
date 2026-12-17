/**
 * sites/circuitnet/content.mjs — 原文全文(content:encoded)提取辅助模块
 *
 * 运行期边界(2026-12-11 10-task 意见书第二节):scraper 由 refresh 以
 * `node --experimental-strip-types` 直接执行,运行期只允许 fetch http(s) 外部地址,
 * 不写文件、不起子进程。本模块因此:
 *   - 只用 node 内置模块(fetch / node:zlib),无 npm 依赖、无子进程、无文件 IO;
 *   - PDF 正文用纯 JS 解析(FlateDecode 流 + ToUnicode CMap),不调用 pdftotext 等外部命令。
 *
 * 三类原文分支:
 *   1. JSON API:站点无 JSON API(见 scraper.ts 头注),此分支保留为兜底——若响应
 *      content-type 为 JSON 且带明显 full-text 字段,直接取该字段纯文本。
 *   2. PDF(/press-files/*.pdf 新闻稿):解压内容流,按 ToUnicode CMap 把字体子集
 *      编码映射回 Unicode,Tj/TJ 算符拼文本,大 kerning 补空格/换行。
 *   3. HTML(厂商官网新闻稿 / 站内 papers 落地页):挑正文容器(article/main/
 *      content|article|post|text|detail|entry),去 nav/header/footer/aside/form/
 *      script/style,块级换行、行内拼接、合并空白,保留段落。
 *
 * 失败即返回 ''(由调用方视为该条无 content,绝不让整站失败)。
 */

import zlib from 'node:zlib'

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

/** 实体解码(与 scraper.ts 同集合,保持纯文本一致) */
function decodeEntities(s) {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#8217;/g, "'")
    .replace(/&#8216;/g, "'")
    .replace(/&#8220;/g, '"')
    .replace(/&#8221;/g, '"')
    .replace(/&#8211;/g, ' -')
    .replace(/&#8212;/g, ' —')
    .replace(/&#8230;/g, '...')
    .replace(/&#(\d+);/g, (_, d) => {
      const n = parseInt(d, 10)
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ' '
    })
}

function looksLikePdf(buf) {
  return buf.length >= 5 && buf.slice(0, 5).toString('latin1') === '%PDF-'
}

function inflate(b) {
  try { return zlib.inflateSync(b) } catch { /* not zlib */ }
  try { return zlib.inflateRawSync(b) } catch { /* not raw */ }
  return null
}

/* ------------------------------------------------------------------ *
 *  PDF → 纯文本(纯 JS:FlateDecode 流 + ToUnicode CMap + Tj/TJ 算符)
 * ------------------------------------------------------------------ */

function parseCMap(text) {
  const map = new Map()
  const hexToStr = (hex) => {
    let s = ''
    for (let i = 0; i + 4 <= hex.length; i += 4) s += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16))
    return s
  }
  for (const bm of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const pm of bm[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      map.set(parseInt(pm[1], 16), hexToStr(pm[2]))
    }
  }
  for (const bm of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const pm of bm[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(\[[^\]]*\]|<[0-9A-Fa-f]+>)/g)) {
      const lo = parseInt(pm[1], 16)
      const hi = parseInt(pm[2], 16)
      const rhs = pm[3]
      if (rhs.startsWith('[')) {
        const items = [...rhs.matchAll(/<([0-9A-Fa-f]+)>/g)].map((x) => x[1])
        for (let i = 0; i < items.length && lo + i <= hi; i++) map.set(lo + i, hexToStr(items[i]))
      } else {
        const base = parseInt(rhs.slice(1), 16)
        const cap = Math.min(hi, lo + 65535)
        for (let c = lo; c <= cap; c++) {
          const v = base + (c - lo)
          if (v >= 0 && v <= 0x10ffff) map.set(c, String.fromCharCode(v))
        }
      }
    }
  }
  return map
}

function decodeBytes(bytes, cmap) {
  if (!cmap) return bytes.toString('latin1').replace(/[^\x20-\x7e\n]/g, ' ')
  let twoByte = false
  for (const k of cmap.keys()) if (k > 255) { twoByte = true; break }
  let out = ''
  if (twoByte) {
    for (let i = 0; i + 1 < bytes.length; i += 2) out += cmap.get((bytes[i] << 8) | bytes[i + 1]) ?? ''
  } else {
    for (const b of bytes) out += cmap.get(b) ?? ''
  }
  return out
}

function decodePdfString(inner, cmap) {
  const bytes = []
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i]
    if (c === '\\') {
      const n = inner[++i]
      if (n === undefined) break
      if (n === 'n') bytes.push(10)
      else if (n === 'r') bytes.push(13)
      else if (n === 't') bytes.push(9)
      else if (n === 'b' || n === 'f') { /* ignore */ }
      else if (n >= '0' && n <= '7') {
        let oct = n
        if (inner[i + 1] >= '0' && inner[i + 1] <= '7' && oct.length < 3) { oct += inner[++i] }
        bytes.push(parseInt(oct, 8) & 0xff)
      } else bytes.push(n.charCodeAt(0) & 0xff)
    } else bytes.push(c.charCodeAt(0) & 0xff)
  }
  return decodeBytes(Buffer.from(bytes), cmap)
}

/** 从 PDF Buffer 提取纯文本;任何异常向上抛由调用方吞掉 */
export function pdfToText(buf) {
  const latin1 = buf.toString('latin1')
  // 1) 对象表:"N G obj ... endobj"
  const objs = []
  const objRe = /(\d+)\s+(\d+)\s+obj\b/g
  let m
  const heads = []
  while ((m = objRe.exec(latin1))) heads.push({ num: +m[1], bodyStart: objRe.lastIndex })
  for (const h of heads) {
    const e = latin1.indexOf('endobj', h.bodyStart)
    objs.push({ ...h, bodyEnd: e < 0 ? latin1.length : e })
  }
  const objText = (o) => latin1.slice(o.bodyStart, o.bodyEnd)

  // 2) 收集每个对象的 stream(原始字节 + dict)
  const streamOf = new Map() // objNum -> { dict, raw }
  for (const o of objs) {
    const t = objText(o)
    const si = t.indexOf('stream')
    if (si < 0) continue
    let ds = o.bodyStart + si + 6
    if (buf[ds] === 0x0d) ds++
    if (buf[ds] === 0x0a) ds++
    const ei = t.indexOf('endstream')
    if (ei < 0) continue
    let de = o.bodyStart + ei
    if (buf[de - 1] === 0x0a) de--
    if (buf[de - 1] === 0x0d) de--
    streamOf.set(o.num, { dict: t.slice(0, si), raw: buf.subarray(ds, de) })
  }

  // 3) 字体 → ToUnicode CMap(fontObjNum -> codeMap)
  const fontCmaps = new Map()
  for (const [num, { dict, raw }] of streamOf) {
    const tu = dict.match(/\/ToUnicode\s+(\d+)\s+\d+\s+R/)
    if (!tu) continue
    const cs = streamOf.get(+tu[1])
    if (!cs) continue
    const cm = inflate(cs.raw) ?? cs.raw
    const map = parseCMap(cm.toString('latin1'))
    if (map.size) fontCmaps.set(num, map)
  }

  // 4) 每页 /Font 资源名 → CMap
  const pageFontMaps = []
  for (const o of objs) {
    const t = objText(o)
    if (!/\/Type\s*\/Page\b/.test(t)) continue
    const fontDictM = t.match(/\/Font\s*<<([\s\S]*?)>>/)
    if (!fontDictM) continue
    const fmap = new Map()
    for (const fm of fontDictM[1].matchAll(/\/(\w+)\s+(\d+)\s+\d+\s+R/g)) {
      const cm = fontCmaps.get(+fm[2])
      if (cm) fmap.set(fm[1], cm)
    }
    if (fmap.size) pageFontMaps.push(fmap)
  }

  // 5) 遍历内容流,按 Tj/TJ/'/" 算符拼文本
  const lines = []
  const opRe =
    /\/(\w+)\s+[\d.]+\s+Tf|(\((?:\\.|[^\\()])*\))\s*'?"?\s*(?:Tj|TJ)|(\[(?:[^\[\]\\]|\\.)*)\]\s*TJ|(T\*|Td|TD|ET)|(\bBT\b)/g
  for (const o of objs) {
    const t = objText(o)
    const cm = t.match(/\/Contents\s+(\d+)\s+\d+\s+R/)
    if (!cm) continue
    const cs = streamOf.get(+cm[1])
    if (!cs) continue
    const data = inflate(cs.raw) ?? cs.raw
    const txt = data.toString('latin1')
    // 选字体映射:唯一页直接用;否则取名字命中最多的页映射
    let fmap = pageFontMaps.length === 1 ? pageFontMaps[0] : null
    if (!fmap && pageFontMaps.length > 1) {
      let best = null, bestHits = 0
      for (const fm of pageFontMaps) {
        let hits = 0
        for (const name of fm.keys()) if (txt.includes('/' + name + ' ')) hits++
        if (hits > bestHits) { bestHits = hits; best = fm }
      }
      fmap = best
    }
    fmap = fmap ?? new Map()

    let curFont = null
    let lineBuf = ''
    const flush = () => { const s = lineBuf.replace(/\s+/g, ' ').trim(); if (s) lines.push(s); lineBuf = '' }
    let om
    opRe.lastIndex = 0
    while ((om = opRe.exec(txt))) {
      if (om[1]) { curFont = fmap.get(om[1]) ?? null; continue }
      if (om[2]) { lineBuf += decodePdfString(om[2].slice(1, -1), curFont); continue }
      if (om[3]) {
        let arr = ''
        for (const am of om[3].matchAll(/(\((?:\\.|[^\\()])*\))|(-?[\d.]+)/g)) {
          if (am[1] !== undefined) arr += decodePdfString(am[1].slice(1, -1), curFont)
          else {
            const k = parseFloat(am[2])
            if (Number.isFinite(k)) {
              if (k <= -250) arr += '\n'
              else if (k <= -170) arr += ' '
            }
          }
        }
        lineBuf += arr
        continue
      }
      // T* / Td / TD / ET / BT → 断行
      flush()
    }
    flush()
  }
  return lines.join('\n')
}

/* ------------------------------------------------------------------ *
 *  HTML → 纯文本
 * ------------------------------------------------------------------ */

const BLOCK_CLOSE_RE = /<\/(?:p|div|li|ul|ol|h[1-6]|tr|td|th|section|article|header|footer|nav|aside|blockquote|pre|table|figure|figcaption|dt|dd|address|main|form|fieldset)\s*>/gi
const BREAK_RE = /<br\s*\/?\s*>/gi

function stripUnwanted(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<template[\s\S]*?<\/template>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
}

/** 挑正文容器:返回 { inner, score } 里 score 最高者;找不到返回 null */
function pickContainer(html) {
  const candidates = []
  // 1) 属性命中 content|article|entry|detail|post 的容器(强信号,优先于宽泛的 text/body/main)
  const strongRe = /<(div|section|td|table)\b[^>]*(?:id|class)="[^"]*(?:content|article|entry|detail|post)[^"]*"[^>]*>/gi
  // 2) 宽泛属性命中(text/body/main)单独一组
  const weakRe = /<(div|section|td|table)\b[^>]*(?:id|class)="[^"]*(?:text|body|main)[^"]*"[^>]*>/gi
  const collect = (re, tier) => {
    let am
    re.lastIndex = 0
    while ((am = re.exec(html))) {
      const inner = extractBalanced(html, am.index, am[1].toLowerCase())
      if (inner != null) candidates.push({ inner, tag: am[1].toLowerCase(), tier })
    }
  }
  collect(strongRe, 2)
  collect(weakRe, 1)
  // 3) 语义标签
  for (const tag of ['article', 'main']) {
    const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'i')
    const m = html.match(re)
    if (m) candidates.push({ inner: m[1], tag, tier: 2 })
  }
  if (!candidates.length) return null
  // 打分:tier 优先,再比去 chrome 后文本长度;语义标签微调
  let best = null, bestScore = -1
  for (const c of candidates) {
    const cleaned = stripUnwanted(c.inner)
      .replace(/<(nav|header|footer|aside|form)[\s\S]*?<\/\1>/gi, ' ')
    const text = htmlToRawText(cleaned)
    const score = c.tier * 100000 + text.length + (c.tag === 'article' || c.tag === 'main' ? 500 : 0)
    if (score > bestScore) { bestScore = score; best = c }
  }
  return best
}

/** 从开标签处截取到对应闭标签(处理同层嵌套),返回内部 HTML;失败返回 null */
function extractBalanced(html, openStart, tag) {
  const openRe = new RegExp(`<${tag}\\b`, 'gi')
  const closeRe = new RegExp(`</${tag}\\s*>`, 'gi')
  // 找开标签的 '>' 结束
  const gt = html.indexOf('>', openStart)
  if (gt < 0) return null
  let depth = 1
  let i = gt + 1
  openRe.lastIndex = gt + 1
  closeRe.lastIndex = gt + 1
  while (depth > 0 && i < html.length) {
    const nextOpen = html.slice(i).search(openRe)
    const nextClose = html.slice(i).search(closeRe)
    if (nextClose < 0) return null
    if (nextOpen >= 0 && nextOpen < nextClose) {
      depth++
      i += nextOpen + 1
      openRe.lastIndex = i
    } else {
      depth--
      if (depth === 0) return html.slice(gt + 1, i + nextClose)
      i += nextClose + 1
      closeRe.lastIndex = i
    }
  }
  return null
}

/** 把(已去 script/style 的)HTML 片段转纯文本:块级换行、行内拼接、合并空白 */
function htmlToRawText(fragment) {
  let s = fragment
    .replace(BREAK_RE, '\n')
    .replace(BLOCK_CLOSE_RE, '\n')
    .replace(/<[^>]+>/g, ' ')
  s = decodeEntities(s)
  return s
}

function normalizeText(s) {
  return s
    .split('\n')
    .map((l) => l.replace(/[ \t\u00a0]+/g, ' ').trim())
    .filter((l) => l.length > 0)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function htmlToText(html) {
  const cleaned = stripUnwanted(html)
  const container = pickContainer(cleaned)
  const source = container ? container.inner : cleaned
  const text = normalizeText(htmlToRawText(source))
  return text
}

/* ------------------------------------------------------------------ *
 *  JSON API 兜底分支(本站当前无,保留以防结构变化)
 * ------------------------------------------------------------------ */
const FULLTEXT_KEYS = ['content', 'content_html', 'fulltext', 'full_text', 'body', 'articleBody', 'text']
function tryJsonFullText(text) {
  let j
  try { j = JSON.parse(text) } catch { return null }
  const visit = (o, depth) => {
    if (!o || depth > 4 || typeof o !== 'object') return null
    if (Array.isArray(o)) { for (const it of o) { const r = visit(it, depth + 1); if (r) return r } return null }
    for (const k of FULLTEXT_KEYS) {
      const v = o[k]
      if (typeof v === 'string' && v.trim().length >= 200) return v
    }
    for (const v of Object.values(o)) { const r = visit(v, depth + 1); if (r) return r }
    return null
  }
  return visit(j, 0)
}

/* ------------------------------------------------------------------ *
 *  对外:抓一条原文 → 纯文本(失败/过短返回 '')
 * ------------------------------------------------------------------ */

/**
 * @param {string} url 原文 URL
 * @param {{ua?:string, timeoutMs?:number, maxChars?:number, minChars?:number}} opts
 * @returns {Promise<string>} 纯文本(可能为 '')
 */
async function fetchBuf(url, ua, timeoutMs, range) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': ua,
      Accept: 'text/html,application/xhtml+xml,application/pdf,application/json;q=0.9,*/*;q=0.8',
      ...(range ? { Range: `bytes=0-${range}` } : {}),
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) return null
  const buf = Buffer.from(await res.arrayBuffer())
  return { res, buf }
}

/** PDF 字节 → 纯文本。传入的 buf 必须已是完整 PDF(无 Range 的 200,或补全后的字节)。 */
function parseCompletePdf(buf) {
  return pdfToText(buf)
}

/** 取 PDF 完整字节:主动用 Range 请求(206 分片可完整收齐;该站对无 Range 的
 *  完整下载会在 body 收完后挂起 keep-alive 连接,Node fetch 读不满会超时)。
 *  按 Content-Range 总长补抓剩余分片;补不全返回 null(绝不解析截断 PDF)。 */
async function fetchCompletePdf(url, ua, timeoutMs, maxBytes = 2_500_000) {
  let buf = null
  let done = 0
  let total = 0
  while (true) {
    let r
    try { r = await fetchBuf(url, ua, timeoutMs, total ? total - 1 - done : maxBytes) } catch { return buf && total && done >= total ? buf : null }
    if (!r) return buf && total && done >= total ? buf : null
    const cr = r.res.headers.get('content-range')
    const chunk = r.buf
    if (!chunk.length) return buf && total && done >= total ? buf : null
    if (!cr) {
      // 服务器忽略 Range 返回 200 完整响应:body 即全文
      return chunk
    }
    const totalM = cr.match(/\/(\d+)\s*$/)
    total = totalM ? +totalM[1] : 0
    buf = buf ? Buffer.concat([buf, chunk]) : chunk
    done = buf.length
    if (!total || done >= total) return buf
    if (done >= maxBytes) return null // 超大 PDF:超出上限,放弃
  }
}

export async function fetchEntryContent(url, opts = {}) {
  const ua = opts.ua ?? DEFAULT_UA
  const timeoutMs = opts.timeoutMs ?? 25000
  const maxChars = opts.maxChars ?? 6000
  const minChars = opts.minChars ?? 200
  let text = ''
  try {
    // PDF URL 先行探测(HEAD/GET 均可被拒时退化为普通 GET):press-files 大 PDF
    // 用 Range 分片收(见 fetchCompletePdf),避免慢站挂起连接导致超时。
    if (/\.pdf($|[?#])/i.test(url)) {
      const full = await fetchCompletePdf(url, ua, timeoutMs)
      if (full && full.length) text = parseCompletePdf(full)
    }
    if (!text) {
      const r = await fetchBuf(url, ua, timeoutMs)
      if (!r) return text ? finish(text) : ''
      const { res, buf } = r
      if (!buf.length) return text ? finish(text) : ''
      const ct = (res.headers.get('content-type') || '').toLowerCase()

      if (ct.includes('json') || (!ct.includes('html') && !ct.includes('pdf') && !looksLikePdf(buf) && ct.startsWith('application/'))) {
        const jt = tryJsonFullText(buf.toString('utf8'))
        if (jt) text = jt
      }
      if (!text && (ct.includes('pdf') || looksLikePdf(buf))) {
        text = parseCompletePdf(buf)
        if (!text) {
          // 首查拿到的 PDF 不完整(慢站 206 截断/解析失败)→ Range 补抓完整字节再试一次
          const full = await fetchCompletePdf(url, ua, timeoutMs)
          if (full && full.length) text = parseCompletePdf(full)
        }
      }
      if (!text) {
        text = htmlToText(buf.toString('utf8'))
      }
    }
  } catch {
    /* fallthrough */
  }
  function finish(t) {
    t = normalizeText(t)
    if (t.length < minChars) return ''
    if (t.length > maxChars) t = t.slice(0, maxChars)
    return t
  }
  return finish(text)
}