#!/usr/bin/env node
/**
 * 站点配置导出/校验/导入 CLI(issue #1)。
 *
 * 数据库被 Git 忽略,退役镜像后全新部署需要可靠的配置来源。本工具把 DB 里的
 * 站点配置(slug/url/关注与排除条件/标题/标签/备注/多分类/刷新间隔)导出为
 * 带版本号的快照文件(sites-config.json),可入库、可校验、可导入。
 * 运行历史(runs)与会话(session)另做数据库备份,不在本快照范围。
 *
 * 用法:
 *   npx tsx scripts/site-config.ts export  [--out sites-config.json]
 *       从 DB 导出全部站点配置快照(默认写 sites-config.json)。
 *   npx tsx scripts/site-config.ts validate [文件]
 *       校验快照(默认 sites-config.json),输出问题清单;有问题退 1。
 *   npx tsx scripts/site-config.ts import [文件] [--dry-run] [--force]
 *       导入快照到 DB。默认保护已有记录(不覆盖),--force 才覆盖;
 *       --dry-run 只算报告不写库。输出冲突/无效清单。
 *
 * 旧 meta.json 兼容:import 接受旧 category 单对象,也接受新 categories 数组;
 * 导出统一写新格式。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  exportSiteConfig, importSiteConfig, readSiteConfigFile,
  validateSiteConfig, writeSiteConfigFile,
} from '../src/site-config.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_OUT = path.join(ROOT, 'sites-config.json')

function usage(): never {
  console.error('用法: site-config.ts <export|validate|import> [文件] [--out 路径] [--dry-run] [--force]')
  process.exit(2)
}

const [cmd, ...rest] = process.argv.slice(2)
if (!cmd || cmd.startsWith('-')) usage()
const dryRun = rest.includes('--dry-run')
const force = rest.includes('--force')
// --out 的值是「--out 后面那个实参」,不在 flags(不以 -- 开头)里,
// 所以从完整 argv 定位:支持 `--out 路径` 与 `--out=路径` 两种写法。
let outPath = DEFAULT_OUT
const outEq = rest.find((a) => a.startsWith('--out='))
if (outEq) {
  outPath = outEq.slice('--out='.length)
} else {
  const outIdx = rest.indexOf('--out')
  const val = outIdx >= 0 ? rest[outIdx + 1] : undefined
  if (outIdx >= 0 && (!val || val.startsWith('--'))) usage()
  if (val) outPath = val
}
// 位置参数:剥掉 flags(--x/--x=y),再按消费顺序剥掉已识别的 --out 与其值。
// 用「消费顺序」而不是「值相等」,避免 import x --out x 时把文件名误剥掉。
const positional = (() => {
  const out: string[] = []
  let i = 0
  while (i < rest.length) {
    const a = rest[i]
    if (a === '--out') { i += 2; continue }
    if (a.startsWith('--out=')) { i += 1; continue }
    if (a.startsWith('--')) { i += 1; continue }
    out.push(a)
    i += 1
  }
  return out
})()

if (cmd === 'export') {
  const file = exportSiteConfig()
  writeSiteConfigFile(file, outPath)
  console.log(`已导出 ${file.sites.length} 个站点配置 → ${path.relative(ROOT, outPath)}(version ${file.version})`)
  process.exit(0)
}

if (cmd === 'validate') {
  const inPath = positional[0] ?? DEFAULT_OUT
  if (!fs.existsSync(inPath)) { console.error(`文件不存在: ${inPath}`); process.exit(1) }
  let file: unknown
  try { file = readSiteConfigFile(inPath) } catch (e) { console.error(`读取/解析失败: ${(e as Error).message}`); process.exit(1) }
  const problems = validateSiteConfig(file)
  if (problems.length) {
    console.error(`校验未过,${problems.length} 个问题:`)
    for (const p of problems) console.error('  - ' + p)
    process.exit(1)
  }
  console.log(`校验通过:${(file as any).sites.length} 个站点配置(version ${(file as any).version})`)
  process.exit(0)
}

if (cmd === 'import') {
  const inPath = positional[0] ?? DEFAULT_OUT
  if (!fs.existsSync(inPath)) { console.error(`文件不存在: ${inPath}`); process.exit(1) }
  let file: unknown
  try { file = readSiteConfigFile(inPath) } catch (e) { console.error(`读取/解析失败: ${(e as Error).message}`); process.exit(1) }
  const problems = validateSiteConfig(file)
  if (problems.length) {
    console.error(`校验未过,先修再导(${problems.length} 个问题):`)
    for (const p of problems) console.error('  - ' + p)
    process.exit(1)
  }
  const report = importSiteConfig(file, { dryRun, force })
  const tag = dryRun ? '[dry-run 预演,未写库] ' : ''
  console.log(`${tag}导入完成:新增/覆盖 ${report.imported},冲突 ${report.conflicts},无效 ${report.invalid}`)
  const notable = report.items.filter((i) => i.action !== 'imported' || dryRun)
  if (notable.length) {
    console.log('明细:')
    for (const i of notable) console.log(`  [${i.action}] ${i.slug || '(无slug)'}${i.reason ? ' — ' + i.reason : ''}`)
  }
  // 有冲突或无效时退 1,便于流水线/脚本感知「不是全干净导入」。
  process.exit(report.conflicts || report.invalid ? 1 : 0)
}

usage()
