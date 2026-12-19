/**
 * issue #9 运行产物迁移工具:清单(manifest)/备份(backup)/预演(dry-run)/
 * 停止追踪(apply)/校验(verify)/回滚(rollback)。
 *
 * 定位(2026-12-19 issue-9 round 范围决定,详见 PR 与执行日志):
 * - 本工具是 issue #9 建议三「迁移预演、备份、校验和回滚」的安全网,
 *   全部操作对仓库内容无损:manifest/backup/dry-run/verify 只读或只写
 *   runtime/ 下的备份区;rollback 从备份恢复。
 * - `apply` 执行的是建议三的后半句「停止追踪运行产物并更新忽略规则」
 *   (git rm --cached + .gitignore),**不移动、不删除任何工作区文件**。
 *   它改变仓库追踪状态,属红线操作,必须显式 --i-understand-this-is-a-cutover,
 *   且须等仓库治理方向卡(卡片 431)人工答复后才允许对真实仓库执行。
 *   本轮交付只对其做隔离测试(临时 git 仓库),绝不对真实仓库跑。
 * - 物理搬迁(产物移入 runtime/ + 读取路径切换)是 apply 之后的后续步骤,
 *   涉及 server/gen-rss/verify 读取路径与目录配置,属卡片 431 决策范围,
 *   本工具不含该步骤;manifest/backup 的哈希与全文计数即为其前置依据。
 * - 停止追踪的代价(须知晓):新克隆将不再含 rss.xml,gen-rss 的旧全文合并
 *   (loadPrevContent)在纯新克隆上无输入;生产机上文件仍在磁盘,本地刷新不受影响。
 *   该取舍正是卡片 431 要人工拍板的内容之一。
 *
 * 子命令:
 *   manifest [--root <dir>] [--out <file>]              盘点运行产物(JSON;rss.xml 另计条目数/全文数)
 *   backup   [--root <dir>] [--out <dir>]               按清单备份文件到 runtime/artifact-backup/<ts>/(默认)
 *   dry-run  [--root <dir>] [--keep <rel>]...           预演 apply:列出将摘除的追踪与将补的忽略规则,不落盘
 *   apply    [--root <dir>] [--keep <rel>]... --i-understand-this-is-a-cutover
 *                                                        停止追踪( git rm --cached)+ 补 .gitignore;不移动文件
 *   verify   [--root <dir>] [--backup <dir>] [--manifest <file>]
 *                                                        校验备份完整性/产物未丢失/当前追踪状态
 *   rollback [--root <dir>] [--backup <dir>]            从备份恢复文件并还原 git 追踪
 *
 * 运行产物分类(与 .gitignore 现状对齐):
 *   sites/<id>/rss.xml|healthcheck.json|validate.json|feed-stats.json
 *   verify/**、reports/**、根目录 validation-report.txt
 * 源码类文件永不入清单、永不触碰:
 *   sites/<id>/scraper.ts|content.mjs|content.d.mts|meta.json|_selftest.ts|sites/.gitkeep
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT_DEFAULT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// ---------- 产物分类 ----------

const SITE_ARTIFACT_BASENAMES = ['rss.xml', 'healthcheck.json', 'validate.json', 'feed-stats.json'] as const

/** 源码类文件(迁移永不触碰;仅作文档锚点,清单按产物白名单收集,天然不含它们)。 */
export const SOURCE_BASENAMES = new Set(['scraper.ts', 'content.mjs', 'content.d.mts', 'meta.json', '_selftest.ts', '.gitkeep'])

export interface ArtifactEntry {
  /** 相对仓库根的路径(posix 分隔)。 */
  rel: string
  sha256: string
  bytes: number
  /** 备份/回滚时是否曾被 git 追踪(回滚只还原追踪过的)。 */
  tracked?: boolean
  /** 仅 rss.xml:条目数与全文条目数(<content:encoded> 开标签数,与 src/db.ts countFulltextItems 同口径)。 */
  items?: number
  fulltext?: number
}

export interface Manifest {
  createdAt: string
  root: string
  artifacts: ArtifactEntry[]
}

function sha256File(p: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')
}

function countItems(xml: string): number {
  return (xml.match(/<item>/g) || []).length
}

function countFulltext(xml: string): number {
  // 与 src/db.ts countFulltextItems 同口径:<content:encoded> 开标签计数。
  return xml.split('<content:encoded>').length - 1
}

function walkDir(dir: string, out: string[]): void {
  let entries: fs.Dirent[]
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const e of entries) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walkDir(p, out)
    else if (e.isFile()) out.push(p)
  }
}

/** 盘点 root 下所有运行产物(相对路径、sha256、字节数;rss.xml 另计条目/全文)。只读。 */
export function buildManifest(root: string): Manifest {
  const artifacts: ArtifactEntry[] = []
  const sitesDir = path.join(root, 'sites')

  // sites/<id>/{rss.xml,healthcheck.json,validate.json,feed-stats.json}
  let siteIds: string[] = []
  try { siteIds = fs.readdirSync(sitesDir) } catch { siteIds = [] }
  for (const id of siteIds.sort()) {
    const siteDir = path.join(sitesDir, id)
    let st: fs.Stats
    try { st = fs.statSync(siteDir) } catch { continue }
    if (!st.isDirectory()) continue
    for (const name of SITE_ARTIFACT_BASENAMES) {
      const p = path.join(siteDir, name)
      if (!fs.existsSync(p)) continue
      const entry: ArtifactEntry = {
        rel: path.posix.join('sites', id, name),
        sha256: sha256File(p),
        bytes: fs.statSync(p).size,
      }
      if (name === 'rss.xml') {
        const xml = fs.readFileSync(p, 'utf8')
        entry.items = countItems(xml)
        entry.fulltext = countFulltext(xml)
      }
      artifacts.push(entry)
    }
  }

  // verify/**、reports/**(递归)
  for (const top of ['reports', 'verify']) {
    const files: string[] = []
    walkDir(path.join(root, top), files)
    for (const p of files.sort()) {
      artifacts.push({ rel: path.posix.join(top, path.relative(path.join(root, top), p)), sha256: sha256File(p), bytes: fs.statSync(p).size })
    }
  }

  // 根目录 validation-report.txt
  const vrt = path.join(root, 'validation-report.txt')
  if (fs.existsSync(vrt)) {
    artifacts.push({ rel: 'validation-report.txt', sha256: sha256File(vrt), bytes: fs.statSync(vrt).size })
  }

  artifacts.sort((a, b) => (a.rel < b.rel ? -1 : 1))
  return { createdAt: new Date().toISOString(), root, artifacts }
}

// ---------- git 状态(只读查询) ----------

function listTracked(root: string): Set<string> {
  try {
    // core.quotepath=false:默认 git 会把非 ASCII 路径转义成八进制(\346...),
    // 中文文件名(verify/核验-*.json 等 106 个)就对不上清单里的原始 rel 了。
    const out = execFileSync('git', ['-c', 'core.quotepath=false', 'ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    return new Set(out.split('\0').filter(Boolean))
  } catch {
    return new Set() // 非 git 仓库:视为全未追踪
  }
}

function isIgnored(root: string, rel: string): boolean {
  try {
    execFileSync('git', ['check-ignore', '-q', '--', rel], { cwd: root, stdio: 'ignore' })
    return true
  } catch {
    return false // check-ignore 退出码 1 = 未忽略
  }
}

function readGitignore(root: string): Set<string> {
  const p = path.join(root, '.gitignore')
  if (!fs.existsSync(p)) return new Set()
  return new Set(fs.readFileSync(p, 'utf8').split('\n').map(l => l.trim()).filter(Boolean))
}

// ---------- manifest ----------

function manifestCli(root: string, outFile: string | undefined): void {
  const m = buildManifest(root)
  const json = JSON.stringify(m, null, 2)
  if (outFile) {
    const out = path.resolve(outFile)
    fs.mkdirSync(path.dirname(out), { recursive: true })
    const tmp = out + '.tmp-' + process.pid
    fs.writeFileSync(tmp, json)
    fs.renameSync(tmp, out)
    console.log(`manifest -> ${out} (${m.artifacts.length} artifacts)`)
  } else {
    console.log(json)
  }
}

// ---------- backup ----------

interface BackupIndex {
  createdAt: string
  root: string
  entries: ArtifactEntry[]
}

function backupCli(root: string, outDir: string | undefined): void {
  const m = buildManifest(root)
  const tracked = listTracked(root)
  const ts = new Date().toISOString().replace(/[:.]/g, '-')
  const dest = outDir ? path.resolve(outDir) : path.join(root, 'runtime', 'artifact-backup', ts)
  fs.mkdirSync(dest, { recursive: true })

  const index: BackupIndex = { createdAt: new Date().toISOString(), root, entries: [] }
  for (const e of m.artifacts) {
    const src = path.join(root, e.rel)
    const dst = path.join(dest, e.rel)
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    const tmp = dst + '.tmp-' + process.pid
    fs.copyFileSync(src, tmp)
    const h = sha256File(tmp)
    if (h !== e.sha256) {
      fs.unlinkSync(tmp)
      throw new Error(`backup hash mismatch: ${e.rel} expected ${e.sha256} got ${h}(盘点后文件被改动?)`)
    }
    fs.renameSync(tmp, dst)
    index.entries.push({ ...e, tracked: tracked.has(e.rel) })
  }

  const idxFile = path.join(dest, 'backup-index.json')
  const tmp = idxFile + '.tmp-' + process.pid
  fs.writeFileSync(tmp, JSON.stringify(index, null, 2))
  fs.renameSync(tmp, idxFile)
  console.log(`backup -> ${dest} (${index.entries.length} files, index: ${path.relative(root, idxFile)})`)
}

function readBackupIndex(backupDir: string): BackupIndex {
  const p = path.join(backupDir, 'backup-index.json')
  if (!fs.existsSync(p)) throw new Error(`no backup-index.json in ${backupDir}`)
  return JSON.parse(fs.readFileSync(p, 'utf8')) as BackupIndex
}

// ---------- 迁移计划(apply 的预演) ----------

/** apply 需要补进 .gitignore 的模式(运行产物落点 + 未来 runtime 落点)。 */
const MIGRATION_IGNORE_PATTERNS = [
  'runtime/',
  'sites/*/rss.xml',
  'sites/*/healthcheck.json',
  'sites/*/validate.json',
  'sites/*/feed-stats.json',
  'verify/',
  'reports/',
  'validation-report.txt',
]

interface PlanAction {
  kind: 'git-rm' | 'gitignore-add' | 'kept'
  rel: string
  note?: string
}

function planMigration(root: string, manifest: Manifest, keep: Set<string>): PlanAction[] {
  const actions: PlanAction[] = []
  const tracked = listTracked(root)
  for (const e of manifest.artifacts) {
    if (keep.has(e.rel)) { actions.push({ kind: 'kept', rel: e.rel, note: '--keep:保留追踪' }); continue }
    if (tracked.has(e.rel)) actions.push({ kind: 'git-rm', rel: e.rel, note: 'git rm --cached(工作区文件不动)' })
  }
  const gi = readGitignore(root)
  for (const pat of MIGRATION_IGNORE_PATTERNS) {
    if (!gi.has(pat)) actions.push({ kind: 'gitignore-add', rel: '.gitignore', note: `append "${pat}"` })
  }
  return actions
}

function dryRunCli(root: string, keep: Set<string>): void {
  const m = buildManifest(root)
  const actions = planMigration(root, m, keep)
  const summary: Record<string, number> = {}
  for (const a of actions) summary[a.kind] = (summary[a.kind] || 0) + 1
  console.log(`dry-run: ${m.artifacts.length} artifacts; actions=${JSON.stringify(summary)}`)
  for (const a of actions) {
    if (a.kind === 'kept') console.log(`  keep  ${a.rel}  (${a.note})`)
    else if (a.kind === 'git-rm') console.log(`  rm    ${a.rel}  (${a.note})`)
    else console.log(`  ignore ${a.rel}  (${a.note})`)
  }
  const totalBytes = m.artifacts.reduce((s, e) => s + e.bytes, 0)
  const fulltext = m.artifacts.reduce((s, e) => s + (e.fulltext || 0), 0)
  console.log(`dry-run: 产物合计 ${(totalBytes / 1024 / 1024).toFixed(2)} MiB,全文条目合计 ${fulltext}`)
}

// ---------- apply(停止追踪;红线操作,门控) ----------

function atomicWrite(p: string, content: string): void {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  const tmp = p + '.tmp-' + process.pid
  fs.writeFileSync(tmp, content)
  fs.renameSync(tmp, p)
}

function ensureGitignore(root: string, patterns: string[]): void {
  const p = path.join(root, '.gitignore')
  const existing = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : ''
  const have = readGitignore(root)
  const add = patterns.filter(x => !have.has(x))
  if (add.length === 0) return
  const block = (existing.endsWith('\n') || existing === '' ? '' : '\n')
    + '# ---- 运行产物停止追踪(issue #9):产物不再入库,见 scripts/artifact-migration.ts ----\n'
    + add.join('\n') + '\n'
  atomicWrite(p, existing + block)
  console.log(`.gitignore += ${add.join(', ')}`)
}

function applyCli(root: string, opts: { cutover: boolean; keep: Set<string> }): void {
  if (!opts.cutover) {
    console.error('apply = 停止追踪运行产物 + 更新 .gitignore(不移动、不删除文件)。')
    console.error('该操作改变仓库追踪状态,属红线:须仓库治理方向卡(431)人工答复后执行,')
    console.error('并显式加 --i-understand-this-is-a-cutover。只预演请跑 dry-run。')
    process.exit(2)
  }
  const m = buildManifest(root)
  const tracked = listTracked(root)
  if (m.artifacts.length === 0) {
    console.log('apply: 没有发现运行产物,无需操作。')
    return
  }

  // 1. git rm --cached 摘除追踪(工作区文件原样保留;--keep 的不动)。幂等:已摘除的跳过。
  let removed = 0
  let kept = 0
  for (const e of m.artifacts) {
    if (opts.keep.has(e.rel)) { kept++; continue }
    if (!tracked.has(e.rel)) continue
    try {
      execFileSync('git', ['rm', '--cached', '-q', '--', e.rel], { cwd: root, stdio: 'inherit' })
      removed++
    } catch (err) {
      console.error(`  git rm --cached 失败 ${e.rel}: ${String((err as Error).message).split('\n')[0]}`)
      process.exit(1)
    }
  }

  // 2. 补 .gitignore:产物落点 + runtime/。
  //    注:--keep 只豁免「单文件的 git 追踪」,不豁免忽略规则——被 keep 的文件
  //    若命中目录级忽略(如 verify/)仍会被忽略,这是有意为之:keep 是「保留追踪」
  //    而非「永久入库」,后续真要长期保留某产物应改用别的机制(属卡片 431 范畴)。
  ensureGitignore(root, MIGRATION_IGNORE_PATTERNS)

  console.log(`apply: 摘除 ${removed} 个产物的 git 追踪(保留 --keep ${kept} 个),工作区文件未动。`)
  console.log('下一步(须卡片 431 答复后):物理搬迁 + 读取路径切换 → verify → 提交本变更。')
}

// ---------- verify ----------

function verifyCli(root: string, opts: { backup?: string; manifest?: string }): void {
  let failures = 0

  // A. 备份完整性:每个备份文件存在且哈希与索引一致。
  if (opts.backup) {
    const dest = path.resolve(opts.backup)
    const idx = readBackupIndex(dest)
    let bad = 0
    for (const e of idx.entries) {
      const p = path.join(dest, e.rel)
      if (!fs.existsSync(p)) { console.error(`verify: 备份缺文件 ${e.rel}`); bad++; continue }
      if (sha256File(p) !== e.sha256) { console.error(`verify: 备份哈希不符 ${e.rel}`); bad++ }
    }
    console.log(`verify: 备份 ${dest} — ${idx.entries.length} 个文件,异常 ${bad}`)
    failures += bad
  }

  // B. 产物未丢失:manifest 快照里每个产物,要么仍在原位(哈希可不同——日常刷新会重写),
  //    要么整份消失(= 丢失,硬失败)。哈希漂移只报告,不失败。
  if (opts.manifest) {
    const snap = JSON.parse(fs.readFileSync(path.resolve(opts.manifest), 'utf8')) as Manifest
    let missing = 0
    let drift = 0
    for (const e of snap.artifacts) {
      const p = path.join(root, e.rel)
      if (!fs.existsSync(p)) { console.error(`verify: 产物丢失 ${e.rel}(快照后有文件被删除)`); missing++; continue }
      if (sha256File(p) !== e.sha256) drift++
    }
    console.log(`verify: 对照快照 ${opts.manifest} — 丢失 ${missing},哈希漂移(刷新重写,正常) ${drift}`)
    failures += missing
  }

  // C. 当前追踪状态报告:产物中仍被追踪 / 已摘除 / 已忽略 的数目。
  const m = buildManifest(root)
  const tracked = listTracked(root)
  let t = 0
  for (const e of m.artifacts) if (tracked.has(e.rel)) t++
  const ignored = m.artifacts.filter(e => isIgnored(root, e.rel)).length
  console.log(`verify: 当前产物 ${m.artifacts.length} 个 — 仍被 git 追踪 ${t},已被 .gitignore 覆盖 ${ignored}。`)
  if (t > 0 && ignored === 0) console.log('verify: 尚未停止追踪。预演:dry-run;执行:apply --i-understand-this-is-a-cutover(须卡片 431 答复)。')

  if (failures > 0) process.exit(1)
}

// ---------- rollback ----------

function findLatestBackup(root: string): string | undefined {
  const dir = path.join(root, 'runtime', 'artifact-backup')
  if (!fs.existsSync(dir)) return undefined
  const subs = fs.readdirSync(dir).filter(n => {
    try { return fs.statSync(path.join(dir, n)).isDirectory() } catch { return false }
  })
  if (subs.length === 0) return undefined
  subs.sort() // ISO 时间戳目录名,字典序 = 时间序
  return path.join(dir, subs[subs.length - 1])
}

function rollbackCli(root: string, backupDir: string | undefined): void {
  const dest = backupDir ? path.resolve(backupDir) : findLatestBackup(root)
  if (!dest) {
    console.error('rollback: 找不到备份目录。请先跑 backup,或用 --backup 指定。')
    process.exit(2)
  }
  const idx = readBackupIndex(dest)

  // 1. 文件级恢复:备份哈希校验通过才写回;写回后再校验。
  let restored = 0
  for (const e of idx.entries) {
    const src = path.join(dest, e.rel)
    const dst = path.join(root, e.rel)
    if (!fs.existsSync(src)) { console.error(`rollback: 备份缺文件 ${e.rel},中止`); process.exit(1) }
    if (sha256File(src) !== e.sha256) { console.error(`rollback: 备份哈希不符 ${e.rel},中止`); process.exit(1) }
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    const tmp = dst + '.tmp-' + process.pid
    fs.copyFileSync(src, tmp)
    if (sha256File(tmp) !== e.sha256) { fs.unlinkSync(tmp); console.error(`rollback: 恢复校验失败 ${e.rel},中止`); process.exit(1) }
    fs.renameSync(tmp, dst)
    restored++
  }

  // 2. git 追踪还原:只把「备份时曾被追踪」的文件加回 index(幂等:已追踪的跳过)。
  const tracked = listTracked(root)
  let readded = 0
  for (const e of idx.entries) {
    if (!e.tracked || tracked.has(e.rel)) continue
    try {
      execFileSync('git', ['add', '-f', '--', e.rel], { cwd: root, stdio: 'inherit' })
      readded++
    } catch (err) {
      console.error(`  git add 失败 ${e.rel}: ${String((err as Error).message).split('\n')[0]}`)
    }
  }
  console.log(`rollback: 从 ${dest} 恢复 ${restored} 个文件,还原 ${readded} 个 git 追踪。`)
}

// ---------- CLI ----------

function parseArgs(argv: string[]): { cmd: string; root: string; out?: string; backup?: string; manifest?: string; keep: Set<string>; cutover: boolean } {
  const [cmd, ...rest] = argv
  const flags = { root: ROOT_DEFAULT, out: undefined as string | undefined, backup: undefined as string | undefined, manifest: undefined as string | undefined, keep: new Set<string>(), cutover: false }
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (a === '--root') { flags.root = path.resolve(rest[++i]); continue }
    if (a === '--out') { flags.out = rest[++i]; continue }
    if (a === '--backup') { flags.backup = rest[++i]; continue }
    if (a === '--manifest') { flags.manifest = rest[++i]; continue }
    if (a === '--keep') { flags.keep.add(rest[++i]); continue }
    if (a === '--i-understand-this-is-a-cutover') { flags.cutover = true; continue }
  }
  return { cmd: cmd || 'help', ...flags }
}

function main(): void {
  const { cmd, ...opts } = parseArgs(process.argv.slice(2))
  switch (cmd) {
    case 'manifest': manifestCli(opts.root, opts.out); break
    case 'backup': backupCli(opts.root, opts.out); break
    case 'dry-run': dryRunCli(opts.root, opts.keep); break
    case 'apply': applyCli(opts.root, { cutover: opts.cutover, keep: opts.keep }); break
    case 'verify': verifyCli(opts.root, { backup: opts.backup, manifest: opts.manifest }); break
    case 'rollback': rollbackCli(opts.root, opts.backup); break
    default:
      console.log('用法: tsx scripts/artifact-migration.ts <manifest|backup|dry-run|apply|verify|rollback> [--root <dir>] [--out <file|dir>] [--backup <dir>] [--manifest <file>] [--keep <rel>]... [--i-understand-this-is-a-cutover]')
      process.exit(cmd === 'help' ? 0 : 2)
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
if (isMain) main()