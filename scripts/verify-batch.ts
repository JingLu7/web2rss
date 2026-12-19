#!/usr/bin/env node
// 网站核验全量测试辅助:
//   extract: npx tsx scripts/verify-batch.ts extract <siteA,siteB,...> [limit]
//     -> stdout: { siteId: { interest, exclude, items: [{title,link,summary}] } }
//   save:    echo '<json>' | npx tsx scripts/verify-batch.ts save
//     stdin:  { judgments: [{site, label, reason, title, link}], model }
//     -> 每个站点写 verify/核验-<siteId>.json(合并同 link 已有判定),interest/exclude 取自 DB(sites 表)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { siteMetaFromDb } from './db-read.js'
import { joinCdataSegments } from '../lib/cdata.ts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// 站点/核验目录与 src/config.ts 同语义:env 可覆盖(issue #2 测试隔离)
const SITES_DIR = process.env.W2RSS_SITES_DIR || path.join(ROOT, 'sites')
const VERIFY_DIR = process.env.W2RSS_VERIFY_DIR || path.join(ROOT, 'verify')
const unesc = (s: unknown) => String(s ?? '')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
  .replace(/&amp;/g, '&')

// 2026-12-09 review#1:interest/exclude 改读 DB(sites 表),不再读 meta.json 镜像
function metaOf(id: string): Record<string, unknown> {
  return (siteMetaFromDb(id) ?? {}) as Record<string, unknown>
}

function extract(sitesCsv: string, limit: number) {
  const sites = sitesCsv.split(',').map((s) => s.trim()).filter(Boolean)
  const out: Record<string, unknown> = {}
  for (const id of sites) {
    const p = path.join(SITES_DIR, id, 'rss.xml')
    if (!fs.existsSync(p)) continue
    const xml = fs.readFileSync(p, 'utf8')
    const meta = metaOf(id)
    let items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => {
      const b = m[1]
      const pick = (t: string) => {
        const mm = b.match(new RegExp(`<${t}>([\\s\\S]*?)</${t}>`))
        return mm ? unesc(mm[1].trim()) : ''
      }
      // content:encoded 多段 CDATA 拼接(2026-12-18 issue #7:正文含 ]]> 会分段)
      const cm = b.match(/<content:encoded>([\s\S]*?)<\/content:encoded>/)
      return { title: pick('title'), link: pick('link'), summary: (pick('description') || (cm ? joinCdataSegments(cm[1]) : '')).slice(0, 160) }
    }).filter((it) => it.title && it.link)
    if (limit > 0) items = items.slice(0, limit)
    out[id] = {
      interest: meta.interest ?? '',
      exclude: meta.exclude ?? '',
      items,
    }
  }
  console.log(JSON.stringify(out, null, 1))
}

interface Judgment { site: string; label: string; reason?: string; title?: string; link?: string }
interface VerifyStateFile { taskId: string; interest: string; exclude: string; model: string; createdAt: string; done: boolean; sites: Record<string, { done: boolean; items: Array<{ title: string; link: string; label: string; reason: string }> }> }

function save() {
  let buf = ''
  process.stdin.on('data', (d) => (buf += d))
  process.stdin.on('end', () => {
    const parsed = JSON.parse(buf) as Judgment[] | { judgments?: Judgment[]; model?: string }
    // 兼容两种输入:裸判定数组,或 {judgments:[...]}
    const judgments: Judgment[] = Array.isArray(parsed) ? parsed : (parsed.judgments ?? [])
    const model = (parsed as { model?: string }).model ?? 'subagent'
    const bySite = new Map<string, Judgment[]>()
    for (const j of judgments) {
      if (!bySite.has(j.site)) bySite.set(j.site, [])
      bySite.get(j.site)!.push(j)
    }
    fs.mkdirSync(VERIFY_DIR, { recursive: true })
    let written = 0
    for (const [site, judged] of bySite) {
      const meta = metaOf(site)
      const p = path.join(VERIFY_DIR, `核验-${site}.json`)
      let state: VerifyStateFile = { taskId: `核验-${site}`, interest: String(meta.interest ?? ''), exclude: String(meta.exclude ?? ''), model, createdAt: new Date().toISOString(), done: false, sites: {} }
      try {
        const prev = JSON.parse(fs.readFileSync(p, 'utf8')) as VerifyStateFile
        if (prev.taskId === state.taskId) state = prev
      } catch {}
      state.sites[site] = { done: true, items: judged.map((j) => ({ title: j.title ?? '', link: j.link ?? '', label: j.label, reason: j.reason ?? '' })) }
      state.done = true
      fs.writeFileSync(p, JSON.stringify(state, null, 2) + '\n')
      written++
    }
    console.error(`saved ${written} site task file(s)`)
  })
}

const [, , cmd, a1, a2] = process.argv
if (cmd === 'extract') extract(a1, Number(a2) || 0)
else if (cmd === 'save') save()
else console.error('usage: verify-batch.ts extract <sites> [limit] | save (stdin judgments)')
