#!/usr/bin/env node
// 把条目 JSON 数组(stdin)写成 RSS 2.0 到 sites/<id>/rss.xml
// 用法: npx tsx sites/<id>/scraper.ts | npx tsx scripts/gen-rss.ts <id>
//
// stdin 约定: 数组,每个元素 {title, url, pubDate?, summary?, source?, content?}
//   content: 原文全文(纯文本,建议 ≤6KB);存在时写入 <content:encoded>(CDATA)
//   pubDate: "YYYY/M/D H:mm:ss"(北京时间)或 RFC822 均可(issue #30:两种都真解析,
//     数值合法性经 Date 往返校验);无效/缺省回落当前时间并 stderr 告警
//
// 发布语义(2026-12-18 issue #7):
//   1. 正文含 ]]> 不再截断——按无损分段写成多段 CDATA(lib/cdata.wrapCdata),
//      解析器拼接段文本即还原原文;
//   2. 旧全文合并按「完整节点文本」读(lib/cdata:单段/多段 CDATA 都拼接),
//      仍按 link 匹配;
//   3. 先写同目录唯一临时文件,XML 良构 + RSS 2.0 根 + 有效条目校验全过
//      才 rename 原子替换;任何失败清理临时文件、保留旧版、exit 1。

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { siteMetaFromDb } from './db-read.js'
import { wrapCdata, joinCdataSegments, checkRssXml } from '../lib/cdata.ts'

// 项目根。默认 = 本脚本上级目录;W2RSS_ROOT 可覆盖(仅供测试把发布路径指到
// 临时目录,真实运行不设此 env,行为与旧版完全一致)。
const ROOT = process.env.W2RSS_ROOT
  ? path.resolve(process.env.W2RSS_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// 站点目录与 src/config.ts 的 SITES_DIR 同语义:W2RSS_SITES_DIR 可覆盖
// (issue #2 测试隔离,refresh spawn 的子进程继承该 env,rss.xml 落隔离目录)。
// 生产不设该变量,行为与旧版一致。两个覆盖互不冲突:W2RSS_SITES_DIR 更精确,
// 设了它就直接定站点目录;W2RSS_ROOT 只挪项目根(站点目录随之 = ROOT/sites)。
const SITES_ROOT = process.env.W2RSS_SITES_DIR || path.join(ROOT, 'sites')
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

const RFC822_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const RFC822_WK = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

/** 严格解析 "YYYY/M/D[ H:mm[:ss]]" 并转 RFC822 串(北京时间 +0800,与历史行为一致)。
 *  2026-12-25 issue #30:解析后做 Date 往返校验——用 Date.UTC 构造后回读分量,
 *  与输入一致才采用(2 月 30 日被 Date 滚动进位/回绕 → 分量不一致 → 判无效;
 *  月 13/日 45 等越界数值同样被拒)。无效返回 ''。 */
function toRfc822Local(s: unknown): string {
  const m = String(s ?? '').trim().match(
    /^(\d{4})[/\-](\d{1,2})[/\-](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/,
  )
  if (!m) return ''
  const [, y, mo, d, h = '0', mi = '0', se = '0'] = m
  const Y = +y, M = +mo, D = +d, H = +h, MI = +mi, S = +se
  if (H > 23 || MI > 59 || S > 59) return ''
  const t = new Date(Date.UTC(Y, M - 1, D, H, MI, S))
  if (!Number.isFinite(t.getTime())) return ''
  // Date 往返校验:构造出的日期分量必须与输入逐位一致
  if (
    t.getUTCFullYear() !== Y || t.getUTCMonth() + 1 !== M || t.getUTCDate() !== D ||
    t.getUTCHours() !== H || t.getUTCMinutes() !== MI || t.getUTCSeconds() !== S
  ) return ''
  const pad = (x: number) => String(x).padStart(2, '0')
  return `${RFC822_WK[t.getUTCDay()]}, ${pad(D)} ${RFC822_MONTHS[M - 1]} ${y} ${pad(H)}:${pad(MI)}:${pad(S)} +0800`
}

/** RFC822 严格解析:接受 "Thu, 25 Dec 2025 12:00:00 +0800"(星期前缀可缺省)、
 *  GMT/UTC/Z 时区,转成北京时间(+0800)墙钟串,与本地分支同一输出形态。
 *  数值合法性经 Date 往返校验(同 toRfc822Local);时区偏移按字面值换算。
 *  解析失败返回 ''。 */
function toRfc822Any(s: unknown): string {
  const m = String(s ?? '').trim().match(
    /^(?:[A-Za-z]{3,9},\s*)?(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(GMT|UTC|Z|[+-]\d{4})\s*$/,
  )
  if (!m) return ''
  const [, d, mon, y, h, mi, se = '0', zone] = m
  const moIdx = RFC822_MONTHS.indexOf(mon.slice(0, 3)[0].toUpperCase() + mon.slice(0, 3).slice(1).toLowerCase())
  if (moIdx < 0) return ''
  const D = +d, Y = +y, H = +h, MI = +mi, S = +se
  if (H > 23 || MI > 59 || S > 59) return ''
  // 日历日期往返校验:Date.UTC 构造的分量必须与输入一致(2026-02-30 进位 → 拒绝)
  const day = new Date(Date.UTC(Y, moIdx, D))
  if (
    day.getUTCFullYear() !== Y || day.getUTCMonth() !== moIdx || day.getUTCDate() !== D
  ) return ''
  // 时区偏移:GMT/UTC/Z = 0;+0800/-0500 = 字面数值。UTC 时刻 = 输入墙钟 - 偏移。
  let offMin = 0
  if (/^[+-]\d{4}$/.test(zone)) {
    offMin = (zone[0] === '-' ? -1 : 1) * (+zone.slice(1, 3) * 60 + +zone.slice(3, 5))
  }
  // 北京墙钟 = UTC 时刻 + 8h
  const wall = new Date(Date.UTC(Y, moIdx, D, H, MI, S) - offMin * 60_000 + 8 * 3600_000)
  if (!Number.isFinite(wall.getTime())) return ''
  const pad = (x: number) => String(x).padStart(2, '0')
  return `${RFC822_WK[wall.getUTCDay()]}, ${pad(wall.getUTCDate())} ${RFC822_MONTHS[wall.getUTCMonth()]} ${wall.getUTCFullYear()} ${pad(wall.getUTCHours())}:${pad(wall.getUTCMinutes())}:${pad(wall.getUTCSeconds())} +0800`
}

/** pubDate 统一入口:本地 "YYYY/M/D H:mm:ss"(北京时间)或 RFC822 均可(issue #30)。
 *  返回 RFC822 串;无法识别/数值非法返回 ''(调用方回落当前时间并告警)。 */
function toRfc822(s: unknown): string {
  const str = String(s ?? '').trim()
  if (!str) return ''
  return toRfc822Local(str) || toRfc822Any(str)
}

/** 读旧 rss.xml,按 <link> 建立 url -> 旧 content:encoded 完整文本 的映射。
 *  (2026-12-18 issue #7:节点文本用 joinCdataSegments 拼接全部 CDATA 段——
 *  旧版单段与新拆的多段都按完整文本读出,link 匹配规则不变。) */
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
    const c = m[0].match(/<content:encoded>([\s\S]*?)<\/content:encoded>/)
    if (url && c) {
      const text = joinCdataSegments(c[1])
      if (text.trim()) map.set(url, text)
    }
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
  const prev = loadPrevContent(path.join(SITES_ROOT, id, 'rss.xml'))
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
  let badPub = 0
  for (const e of entries) {
    if (!e?.title || !e?.url) continue
    if (seen.has(e.url)) continue
    seen.add(e.url)
    const summary = String(e.summary ?? '').slice(0, 800)
    // issue #30:无效/无法识别的 pubDate 回落当前时间,并在 stderr 告警——
    // 不再静默刷成"现在"(feed_stale 巡检靠 latestPubDate 判停更,静默回落会
    // 让它永远测不出);告警让上游 scraper 能发现自己产出坏日期。
    const parsed = toRfc822(e.pubDate)
    const pub = parsed || new Date().toUTCString()
    if (!parsed && String(e.pubDate ?? '').trim()) badPub++
    const source = e.source ? `<source>${esc(e.source)}</source>` : ''
    // 全文(RSS content:encoded)。scraper 侧已清洗为纯文本,这里只做 CDATA 包装;
    // 正文里的 ]]> 由 wrapCdata 无损分段(旧版截断丢内容的 bug 2026-12-18 修复),
    // 不再做 lastIndexOf 截断。
    const full = String(e.content ?? '').trim()
    const encoded = full ? `\n      <content:encoded>${wrapCdata(full)}</content:encoded>\n` : ''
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
  if (badPub) console.error(`gen-rss: ${badPub} 条条目的 pubDate 无法解析或数值非法,已回落当前时间(检查上游 scraper 日期格式)`)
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

  // ---- 发布(2026-12-18 issue #7):校验通过后原子替换 ----
  // 校验先行:XML 良构 + RSS 2.0 根 + 有效条目,任一不过就拒绝发布——
  // 不落盘、旧 rss.xml 原样保留、exit 1 让刷新侧如实记失败(写入方只在
  // 发布成功后登记,refresh/runner 两侧本就以 exit code / mtime 判定)。
  const xmlErr = checkRssXml(xml)
  if (xmlErr) {
    console.error(`gen-rss: 产出 XML 校验失败,拒绝发布(旧 rss.xml 未动): ${xmlErr}`)
    process.exit(1)
  }

  const dir = path.join(SITES_ROOT, id)
  let tmp = ''
  try {
    fs.mkdirSync(dir, { recursive: true })
    // 同目录唯一临时文件(同目录 rename 才是原子操作;pid+随机后缀防撞,
    // 并发/残留互不覆盖)。
    tmp = path.join(dir, `.rss.xml.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`)
    fs.writeFileSync(tmp, xml)
    fs.renameSync(tmp, path.join(dir, 'rss.xml'))
    tmp = '' // rename 已成功,临时文件不复存在
  } catch (e) {
    // 写/替换失败:清理残留临时文件,旧版 rss.xml 未动,如实报错退出。
    if (tmp) {
      try { fs.unlinkSync(tmp) } catch { /* 残留清理失败不掩盖主错误 */ }
    }
    console.error(`gen-rss: 发布失败(旧 rss.xml 保留): ${(e as Error).message}`)
    process.exit(1)
  }
  console.error(`gen-rss: wrote ${dir}/rss.xml (${items.length} items)`)
})
