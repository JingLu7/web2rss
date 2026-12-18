#!/usr/bin/env node
// 把条目 JSON 数组(stdin)写成 RSS 2.0 到 sites/<id>/rss.xml
// 用法: npx tsx sites/<id>/scraper.ts | npx tsx scripts/gen-rss.ts <id>
//
// stdin 约定: 数组,每个元素 {title, url, pubDate?, summary?, source?, content?}
//   content: 原文全文(纯文本,建议 ≤6KB);存在时写入 <content:encoded>(CDATA)
//   pubDate: "YYYY/MM/D HH:mm:ss" 或 RFC822 均可;缺省用当前时间

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { siteMetaFromDb } from './db-read.js'
import { checkRssXml } from '../lib/feedcheck.ts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const id = process.argv[2]
if (!id) {
  console.error('usage: npx tsx scripts/gen-rss.ts <id>  (stdin: entries JSON array)')
  process.exit(2)
}

function esc(s: unknown): string {
  return String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function toRfc822(s: unknown): string {
  if (!s) return ''
  const m = String(s).match(/^(\d{4})[/\-](\d{1,2})[/\-](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/)
  if (!m) return ''
  const [, y, mo, d, h = '0', mi = '0', se = '0'] = m
  const wk = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(Date.UTC(+y, +mo - 1, +d)).getUTCDay()]
  const pad = (x: number) => String(x).padStart(2, '0')
  return `${wk}, ${pad(+d)} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][+mo - 1]} ${y} ${pad(+h)}:${pad(+mi)}:${pad(+se)} +0800`
}

/** 读旧 rss.xml,按 <link> 建立 url -> 旧 content:encoded 文本 的映射 */
function loadPrevContent(rssPath: string): Map<string, string> {
  const map = new Map<string, string>()
  let xml: string
  try {
    xml = fs.readFileSync(rssPath, 'utf8')
  } catch {
    return map
  }
  for (const m of xml.matchAll(/<item>[\s\S]*?<link>([\s\S]*?)<\/link>[\s\S]*?<\/item>/g)) {
    const url = m[1].trim()
    const c = m[0].match(/<content:encoded><!\[CDATA\[([\s\S]*?)\]\]><\/content:encoded>/)
    if (url && c) map.set(url, c[1])
  }
  return map
}

let buf = ''
process.stdin.on('data', (d) => (buf += d))
process.stdin.on('end', () => {
  let entries: any[]
  try {
    entries = JSON.parse(buf || '[]')
  } catch (e) {
    console.error(`gen-rss: stdin 不是合法 JSON: ${(e as Error).message}`)
    process.exit(1)
  }
  if (!Array.isArray(entries) || entries.length === 0) {
    console.error('gen-rss: 条目为空,拒绝生成空 feed')
    process.exit(1)
  }
  // 全文保留:重新生成(维持/重跑)时,把旧 rss.xml 里按 link 已存在的
  // content:encoded 合并回新条目,防止任何再生成抹掉已补的全文。
  let kept = 0
  const prev = loadPrevContent(path.join(ROOT, 'sites', id, 'rss.xml'))
  for (const e of entries) {
    if (!e?.url) continue
    if (!String(e.content ?? '').trim() && prev.get(String(e.url))) {
      e.content = prev.get(String(e.url))
      kept++
    }
  }
  if (kept) console.error(`gen-rss: 保留既有全文 ${kept} 条(按 link 合并)`)
  // 去重(按 url)
  const seen = new Set()
  const items = []
  for (const e of entries) {
    if (!e?.title || !e?.url) continue
    if (seen.has(e.url)) continue
    seen.add(e.url)
    const summary = String(e.summary ?? '').slice(0, 800)
    const pub = toRfc822(e.pubDate) || new Date().toUTCString()
    const source = e.source ? `<source>${esc(e.source)}</source>` : ''
    // 全文(RSS content:encoded)。scraper 侧已清洗为纯文本,这里只做 CDATA 包装;
    // 防御:CDATA 段内不允许出现 "]]>",截断到最后一个非法位置。
    let full = String(e.content ?? '')
    if (full) {
      const cut = full.lastIndexOf(']]>')
      if (cut >= 0) full = full.slice(0, cut)
      full = full.trim()
    }
    const encoded = full ? `\n      <content:encoded><![CDATA[${full}]]></content:encoded>\n` : ''
    items.push(
      `    <item>\n` +
        `      <title>${esc(e.title)}</title>\n` +
        `      <link>${esc(e.url)}</link>\n` +
        `      <guid isPermaLink="true">${esc(e.url)}</guid>\n` +
        `      <pubDate>${esc(pub)}</pubDate>\n` +
        `      ${summary ? `<description>${esc(summary)}</description>` : ''}${encoded}` +
        `      ${source}\n` +
        `    </item>`,
    )
  }
  if (items.length === 0) {
    console.error('gen-rss: 过滤后无有效条目(需 title+url)')
    process.exit(1)
  }

  // 站点元信息读 DB(2026-12-09 review#1:meta.json 镜像退役,事实源是 sites 表);
  // DB 不可用时降级为默认值,与旧版 meta.json 缺失同语义。
  let meta = { id, url: '', interest: '' }
  const dbMeta = siteMetaFromDb(id)
  if (dbMeta) meta = { ...meta, ...dbMeta }

  const xml =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:content="http://purl.org/rss/1.0/modules/content/">\n` +
    `  <channel>\n` +
    `    <title>${esc(meta.id)} - web2rss</title>\n` +
    `    <link>${esc(meta.url)}</link>\n` +
    `    <description>${esc(meta.interest || meta.id)}</description>\n` +
    `    <generator>web2rss</generator>\n` +
    `    <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>\n` +
    items.join('\n') +
    `\n  </channel>\n</rss>\n`

  // 发布前校验(2026-12-18 issue #8):严重格式错误拒绝发布——XML 良构 +
  // RSS 2.0 检查(lib/feedcheck,与 validate-feed 同一份实现)。不过校验就
  // 不落盘,旧 rss.xml 原样保留(坏内容不会顶掉好内容),exit 1 让刷新侧
  // 记失败并告警。esc() 已做 XML 转义,正常路径不会触发;这是防御层,
  // 防未来改动引入未转义字符或模板损坏。
  const xmlErr = checkRssXml(xml)
  if (xmlErr) {
    console.error(`gen-rss: 产出 XML 校验失败,拒绝发布(旧 rss.xml 未动): ${xmlErr}`)
    process.exit(1)
  }

  const dir = path.join(ROOT, 'sites', id)
  fs.mkdirSync(dir, { recursive: true })
  // 原子替换(审查要点 5):写同目录临时文件再 rename。读取接口(/rss/:id、
  // 静态托管)不会读到半份文件;rename 同目录内是原子操作。
  const tmp = path.join(dir, `.rss.xml.tmp-${process.pid}`)
  fs.writeFileSync(tmp, xml)
  fs.renameSync(tmp, path.join(dir, 'rss.xml'))
  console.error(`gen-rss: wrote ${dir}/rss.xml (${items.length} items)`)
})
