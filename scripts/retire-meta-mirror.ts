#!/usr/bin/env node
/**
 * meta.json 镜像退役工具(2026-12-09 review#1)。
 *
 * 前置:外部消费方已全部改读 DB(scripts/db-read.ts 等),且已设
 * W2RSS_META_MIRROR=0 让服务停止刷出镜像(否则删了又会写回来)。
 *
 * 用法:
 *   npx tsx scripts/retire-meta-mirror.ts          # 只列出将删除的文件(dry-run)
 *   npx tsx scripts/retire-meta-mirror.ts --yes    # 真正删除 sites 下各站的 meta.json
 *
 * 只删 meta.json,不动 scraper.ts/rss.xml/agent.log 等产物。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SITES_DIR = path.join(ROOT, 'sites')
const apply = process.argv.includes('--yes')

if (!fs.existsSync(SITES_DIR)) {
  console.error('sites/ 目录不存在,无事可做')
  process.exit(0)
}

const files = fs.readdirSync(SITES_DIR, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => path.join(SITES_DIR, e.name, 'meta.json'))
  .filter((p) => fs.existsSync(p))

console.log(`${apply ? '删除' : '将删除'} ${files.length} 个 meta.json:`)
for (const p of files) console.log('  ' + path.relative(ROOT, p))

if (apply) {
  let n = 0
  for (const p of files) {
    try { fs.unlinkSync(p); n++ } catch (e) { console.error('  失败: ' + p + ' — ' + (e as Error).message) }
  }
  console.log(`已删除 ${n}/${files.length}`)
} else {
  console.log('\n(dry-run;加 --yes 执行删除。记得先设 W2RSS_META_MIRROR=0 并重启服务)')
}