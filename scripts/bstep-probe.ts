// H2 体检 B 步诊断工具(2026-12-14,本人拍板放行真实网络请求;07-task 执行书 H2)。
// 15 盲解站各 fetch 首页 1 次,读声明 charset(响应头 Content-Type + HTML <meta>),
// 与 scraper 实际解码方式比对。串行、间隔 800ms、每站 1 请求、15s 超时、桌面 UA。
// 结果已录入 suggestions/07-task/编码体检报告.md 的 B 步表格;本脚本留作复现工具。
// 跑法: cd web2rss && npx tsx scripts/bstep-probe.ts
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const ROOT = path.resolve(import.meta.dirname, '..')
const SITES = ['gongkong','gongkong-vision','aiera','qbitai','zhidx','geekplus','sophgo','siarobot','quicktron','arxivcv','aq','datatang','ascend','gasgoo','kunlunxin']
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const db = new DatabaseSync(path.join(ROOT, 'web2rss.db'), { readOnly: true })
function dbUrl(slug: string): string {
  const r = db.prepare('SELECT url FROM sites WHERE slug=?').get(slug) as { url?: string } | undefined
  return r?.url ?? ''
}
// scraper 实际解码方式(逐行判,跳过注释行)
function scraperDecode(slug: string): string {
  const lines = fs.readFileSync(path.join(ROOT, 'sites', slug, 'scraper.ts'), 'utf8').split('\n')
  const code = lines.filter((l) => { const s = l.trim(); return !s.startsWith('*') && !s.startsWith('//') && !s.startsWith('/*') && !s.startsWith(' */') }).join('\n')
  if (/TextDecoder\(\s*['"]gbk|TextDecoder\(\s*['"]gb18030|TextDecoder\(\s*['"]gb2312/i.test(code)) return 'GBK/GB18030 显式'
  if (/fatal:\s*true/.test(code)) return 'UTF-8 fatal'
  if (/toString\(\s*['"]utf-?8['"]\s*\)/.test(code)) return "盲 toString('utf8')"
  if (/TextDecoder\(\s*['"]utf-8['"]\s*\)/.test(code)) return "盲 TextDecoder('utf-8')"
  if (/\.text\(\)/.test(code)) return 'res.text()(按响应头)'
  return '未识别'
}

async function probe(slug: string) {
  const url = dbUrl(slug)
  const out: Record<string, unknown> = { slug, url, decode: scraperDecode(slug) }
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml,*/*;q=0.8' },
      signal: AbortSignal.timeout(15_000),
      redirect: 'follow',
    })
    out.status = res.status
    const ct = res.headers.get('content-type') || ''
    out.headerCharset = (ct.match(/charset=([\w-]+)/i) || [])[1] || null
    const buf = Buffer.from(await res.arrayBuffer())
    const head = buf.subarray(0, 4096).toString('latin1')
    out.metaCharset = (head.match(/<meta[^>]+charset=["']?([\w-]+)/i) || [])[1]
      || (head.match(/charset=["']?([\w-]+)/i) || [])[1] || null
    out.bytes = buf.length
    try { new TextDecoder('utf-8', { fatal: true }).decode(buf); out.utf8FatalOk = true } catch { out.utf8FatalOk = false }
  } catch (e) { out.error = (e as Error).message }
  return out
}

const results: Record<string, unknown>[] = []
for (const s of SITES) {
  const r = await probe(s)
  results.push(r)
  console.log(JSON.stringify(r))
  await sleep(800)
}
console.log('DONE', results.length)
