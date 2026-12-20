/**
 * issue #9 运行产物迁移工具测试(node:test + 临时 git 仓库 + 合成站点,零外部依赖)。
 *
 * 不触碰真实仓库与真实 sites/:所有操作都在 mkdtemp 出来的临时 git 仓库里进行。
 * 覆盖 issue「测试方式」第 1 条的可离线部分:
 *   - 对副本建清单:站点数、文件哈希、全文条数正确(rss.xml 的 <content:encoded>
 *     计数与 src/db.ts countFulltextItems 同口径,含 ]]> 边界样本)。
 *   - 备份可用:备份文件哈希与源一致,backup-index.json 完整。
 *   - dry-run 只列计划不落盘;apply 未授权时拒绝;apply 幂等(跑两次结果一致);
 *     apply 不移动/删除文件,只摘 git 追踪 + 补 .gitignore;--keep 豁免单文件。
 *   - verify:备份完整性、产物未丢失、追踪状态报告;丢失文件硬失败。
 *   - rollback:文件与 git 追踪精确还原(哈希一致、追踪集合复原);备份损坏时中止。
 *
 * 跑法:npx tsx --test scripts/test-artifact-migration.ts(无需临时库,不联网)。
 * 已挂入默认测试集(check.yml TESTS 与 scripts/run-tests.sh,issue #9 收尾轮)。
 * 隔离约定(issue #2):临时目录一律走 test-harness 的 isolateTest() 隔离根,
 * 外部显式传入的路径(W2RSS_TMP_KEEP=1 或隔离根之外)一律不碰;本测试自建
 * 的临时 git 仓库放隔离根之下,退出时随隔离目录整体删除。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isolateTest, isolatedRoot } from './test-harness.js'

isolateTest()
// 隔离约定(issue #2 统一入口):本测试不 import src/ 模块,但临时 git 仓库
// 一律建在 harness 隔离根之下(自建,退出随隔离目录整体删除);隔离根取不到
// 时退回系统 tmpdir。真实 sites/、真实库、真实仓库一律不碰。
const TMP = path.join(isolatedRoot() ?? os.tmpdir(), 'iss9-repos')
fs.mkdirSync(TMP, { recursive: true })

const { buildManifest } = await import('../scripts/artifact-migration.js')

/** 本测试文件所在目录(scripts/),用于定位被迁脚本与 tsx。 */
const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url))
const MIGRATION_SCRIPT = path.join(SCRIPTS_DIR, 'artifact-migration.ts')
const TSX_BIN = path.join(SCRIPTS_DIR, '..', 'node_modules', '.bin', 'tsx')

/** 以子进程跑 artifact-migration.ts CLI(经仓库本地 tsx)。返回 {status, stdout, stderr}。 */
function runMigration(args: string[]): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(TSX_BIN, [MIGRATION_SCRIPT, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    return { status: 0, stdout, stderr: '' }
  } catch (err: unknown) {
    const e = err as { status?: number; stdout?: string; stderr?: string; message?: string }
    return { status: e.status ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? e.message ?? '' }
  }
}

// ---------- 临时 git 仓库与合成站点 ----------

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' })
}

/** 建一个隔离的临时 git 仓库:合成站点(含 CDATA 边界、feed-stats)+ verify/reports/validation-report。 */
function mkRepo(name: string): string {
  const root = path.join(TMP, name)
  fs.mkdirSync(root, { recursive: true })
  git(root, 'init', '-q', '-b', 'main')
  git(root, 'config', 'user.email', 'test@example.com')
  git(root, 'config', 'user.name', 'test')

  // sites/alpha:正常站,含 CDATA 正文与 ]]> 边界样本
  const alphaDir = path.join(root, 'sites', 'alpha')
  fs.mkdirSync(alphaDir, { recursive: true })
  const rssAlpha = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0"><channel><title>alpha</title>',
    '  <item><title>a1</title><link>https://alpha.example/1</link>',
    '    <content:encoded><![CDATA[正文1 <b>加粗</b> & 转义]]></content:encoded></item>',
    '  <item><title>a2</title><link>https://alpha.example/2</link>',
    '    <content:encoded><![CDATA[含 CDATA 终止符边界 ]]]] > 样本]]></content:encoded></item>',
    '</channel></rss>',
    '',
  ].join('\n')
  fs.writeFileSync(path.join(alphaDir, 'rss.xml'), rssAlpha)
  fs.writeFileSync(path.join(alphaDir, 'scraper.ts'), '// alpha scraper\nexport default {}\n')
  fs.writeFileSync(path.join(alphaDir, 'meta.json'), JSON.stringify({ id: 'alpha', url: 'https://alpha.example/' }, null, 2))
  fs.writeFileSync(path.join(alphaDir, 'healthcheck.json'), JSON.stringify({ ok: true }, null, 2))
  fs.writeFileSync(path.join(alphaDir, 'validate.json'), JSON.stringify({ valid: true }, null, 2))
  fs.writeFileSync(path.join(alphaDir, 'feed-stats.json'), JSON.stringify({ items: 2 }, null, 2))

  // sites/beta:分类测试样例形态——只有 meta.json(无产物),不应进清单
  const betaDir = path.join(root, 'sites', 'beta')
  fs.mkdirSync(betaDir, { recursive: true })
  fs.writeFileSync(path.join(betaDir, 'meta.json'), JSON.stringify({ id: 'beta', url: 'https://beta.example/' }, null, 2))

  // sites/gamma:只有 rss.xml 无其他产物;全文 0 条(空 feed)
  const gammaDir = path.join(root, 'sites', 'gamma')
  fs.mkdirSync(gammaDir, { recursive: true })
  fs.writeFileSync(path.join(gammaDir, 'rss.xml'), '<?xml version="1.0"?><rss version="2.0"><channel><title>gamma</title></channel></rss>')

  // verify/、reports/、validation-report.txt
  fs.mkdirSync(path.join(root, 'verify'), { recursive: true })
  fs.writeFileSync(path.join(root, 'verify', '核验-alpha.json'), JSON.stringify({ site: 'alpha', pass: true }, null, 2))
  fs.mkdirSync(path.join(root, 'reports'), { recursive: true })
  fs.writeFileSync(path.join(root, 'reports', 'healthcheck-report.json'), JSON.stringify({ ok: 1 }, null, 2))
  fs.writeFileSync(path.join(root, 'validation-report.txt'), 'all good\n')

  // .gitignore:模拟真实仓库现状(已忽略 feed-stats,未忽略 rss.xml 等)
  fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules/\n*.log\nsites/*/feed-stats.json\n')

  // 首次提交:全部入库(feed-stats 被忽略)
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'init')
  return root
}

function sha256(p: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')
}

function trackedSet(root: string): Set<string> {
  // core.quotepath=false:中文文件名(verify/核验-*.json)不被转义,才能和清单 rel 对上。
  return new Set(git(root, '-c', 'core.quotepath=false', 'ls-files').split('\n').filter(Boolean))
}

/** 路径是否被 .gitignore 忽略(check-ignore 退出码 0=忽略;非 ASCII 路径不受 quotepath 影响)。 */
function isGitIgnored(root: string, rel: string): boolean {
  try { execFileSync('git', ['check-ignore', '-q', '--', rel], { cwd: root, stdio: 'ignore' }); return true }
  catch { return false }
}

// ---------- 测试 ----------

test('manifest:站点数、文件哈希、全文条数正确;源码类不入清单', () => {
  const root = mkRepo('repo-manifest')
  const m = buildManifest(root)
  const rels = m.artifacts.map(e => e.rel)

  // 产物集合:alpha 4 件 + gamma rss + verify 1 + reports 1 + validation-report 1 = 8
  assert.deepEqual(rels, [
    'reports/healthcheck-report.json',
    'sites/alpha/feed-stats.json',
    'sites/alpha/healthcheck.json',
    'sites/alpha/rss.xml',
    'sites/alpha/validate.json',
    'sites/gamma/rss.xml',
    'validation-report.txt',
    'verify/核验-alpha.json',
  ])

  // beta 只有 meta.json,不是产物;源码类文件一律不入清单
  for (const r of rels) {
    assert.ok(!r.includes('beta'), 'beta 只有 meta.json,不应进清单')
    assert.ok(!/scraper\.ts|content\.mjs|content\.d\.mts|meta\.json|_selftest\.ts|\.gitkeep$/.test(r), `源码类不应入清单: ${r}`)
  }

  // 哈希与字节数正确
  for (const e of m.artifacts) {
    const p = path.join(root, e.rel)
    assert.equal(e.sha256, sha256(p), `sha256 应一致: ${e.rel}`)
    assert.equal(e.bytes, fs.statSync(p).size, `bytes 应一致: ${e.rel}`)
  }

  // rss.xml 的条目数/全文数:<content:encoded> 开标签口径(与 countFulltextItems 同)
  const alphaRss = m.artifacts.find(e => e.rel === 'sites/alpha/rss.xml')!
  assert.equal(alphaRss.items, 2)
  assert.equal(alphaRss.fulltext, 2)
  const gammaRss = m.artifacts.find(e => e.rel === 'sites/gamma/rss.xml')!
  assert.equal(gammaRss.items, 0)
  assert.equal(gammaRss.fulltext, 0)

  // 非 rss 产物不带 items/fulltext
  const hc = m.artifacts.find(e => e.rel === 'sites/alpha/healthcheck.json')!
  assert.equal(hc.items, undefined)
  assert.equal(hc.fulltext, undefined)
})

test('manifest 幂等:同一仓库连跑两次结果一致', () => {
  const root = mkRepo('repo-idempotent-manifest')
  const a = buildManifest(root)
  const b = buildManifest(root)
  assert.deepEqual(a.artifacts, b.artifacts)
})

test('backup:文件哈希与源一致,backup-index.json 完整且记录追踪状态', () => {
  const root = mkRepo('repo-backup')
  const backupDir = path.join(TMP, 'backup-manual')
  const r = runMigration(['backup', '--root', root, '--out', backupDir])
  assert.equal(r.status, 0, `backup 应成功: ${r.stderr}`)
  const idx = JSON.parse(fs.readFileSync(path.join(backupDir, 'backup-index.json'), 'utf8'))
  assert.equal(idx.entries.length, 8)
  for (const e of idx.entries) {
    const p = path.join(backupDir, e.rel)
    assert.ok(fs.existsSync(p), `备份文件应存在: ${e.rel}`)
    assert.equal(sha256(p), e.sha256, `备份哈希应一致: ${e.rel}`)
  }
  // 追踪状态:alpha rss/healthcheck/validate/verify/reports/validation-report 被追踪;
  // feed-stats 被 .gitignore 忽略,从未被追踪 → tracked=false
  const byRel = new Map(idx.entries.map((e: { rel: string; tracked?: boolean }) => [e.rel, e.tracked]))
  assert.equal(byRel.get('sites/alpha/rss.xml'), true)
  assert.equal(byRel.get('sites/alpha/feed-stats.json'), false)
  assert.equal(byRel.get('verify/核验-alpha.json'), true)
  assert.equal(byRel.get('validation-report.txt'), true)
})

test('dry-run:只列计划不落盘;apply 未授权时拒绝执行', () => {
  const root = mkRepo('repo-dryrun')
  const before = fs.readFileSync(path.join(root, '.gitignore'), 'utf8')
  const r = runMigration(['dry-run', '--root', root])
  assert.equal(r.status, 0, `dry-run 应成功: ${r.stderr}`)
  assert.ok(r.stdout.includes('dry-run: 8 artifacts'), '应报告 8 个产物')
  assert.ok(r.stdout.includes('git rm --cached'), '应列出 git rm 计划')
  assert.ok(r.stdout.includes('gitignore-add'), '应列出补 .gitignore 计划')

  // 未授权 apply 必须拒绝(退出码 2),且仓库分毫未动
  const denied = runMigration(['apply', '--root', root])
  assert.equal(denied.status, 2, 'apply 无 --i-understand-this-is-a-cutover 应退出码 2')
  assert.equal(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'), before, '拒绝路径不得改 .gitignore')
  assert.ok(trackedSet(root).has('sites/alpha/rss.xml'), '拒绝路径后 rss.xml 仍被追踪')
})

test('apply:摘除追踪+补忽略规则,不移动不删除文件;幂等(跑两次一致)', () => {
  const root = mkRepo('repo-apply')
  const rssBefore = fs.readFileSync(path.join(root, 'sites/alpha/rss.xml'), 'utf8')
  const rssHashBefore = sha256(path.join(root, 'sites/alpha/rss.xml'))

  const r = runMigration(['apply', '--root', root, '--i-understand-this-is-a-cutover'])
  assert.equal(r.status, 0, `apply 应成功: ${r.stderr}`)

  // 1. 文件未被移动/删除/改写
  assert.equal(fs.readFileSync(path.join(root, 'sites/alpha/rss.xml'), 'utf8'), rssBefore, 'rss.xml 内容不应变')
  assert.equal(sha256(path.join(root, 'sites/alpha/rss.xml')), rssHashBefore, 'rss.xml 哈希不应变')
  assert.ok(fs.existsSync(path.join(root, 'verify/核验-alpha.json')), 'verify 文件应仍在原位')
  assert.ok(fs.existsSync(path.join(root, 'validation-report.txt')), 'validation-report 应仍在原位')

  // 2. git 追踪已摘除(工作区文件变未追踪)
  const tracked = trackedSet(root)
  assert.ok(!tracked.has('sites/alpha/rss.xml'), 'rss.xml 应不再被追踪')
  assert.ok(!tracked.has('sites/alpha/healthcheck.json'), 'healthcheck.json 应不再被追踪')
  assert.ok(!tracked.has('verify/核验-alpha.json'), 'verify 应不再被追踪')
  assert.ok(!tracked.has('validation-report.txt'), 'validation-report 应不再被追踪')
  // 源码类与 meta 仍被追踪
  assert.ok(tracked.has('sites/alpha/scraper.ts'), 'scraper.ts 应仍被追踪')
  assert.ok(tracked.has('sites/alpha/meta.json'), 'meta.json 应仍被追踪')
  assert.ok(tracked.has('sites/beta/meta.json'), 'beta meta.json 应仍被追踪')

  // 3. .gitignore 已补规则,且产物文件现在被忽略
  const gi = fs.readFileSync(path.join(root, '.gitignore'), 'utf8')
  assert.ok(gi.includes('runtime/'), '.gitignore 应含 runtime/')
  assert.ok(gi.includes('sites/*/rss.xml'), '.gitignore 应含 sites/*/rss.xml')
  assert.ok(gi.includes('verify/'), '.gitignore 应含 verify/')
  assert.ok(gi.includes('validation-report.txt'), '.gitignore 应含 validation-report.txt')
  assert.ok(isGitIgnored(root, 'sites/alpha/rss.xml'), 'rss.xml 应被忽略')
  assert.ok(isGitIgnored(root, 'verify/核验-alpha.json'), '中文核验文件应被忽略(quotepath 不影响 check-ignore)')

  // 4. git status 精确符合预期:
  //    - 暂存区:被摘除追踪的产物显示为 D(git rm --cached 的正常结果,提交后才消失)+ .gitignore 的 M
  //    - 工作区:无任何未暂存改动(证明 apply 没移动/删除/改写任何文件)
  const status = git(root, '-c', 'core.quotepath=false', 'status', '--porcelain')
  const entries = status.split('\n').map(l => l.trim()).filter(Boolean)
  const unstaged = entries.filter(l => l[1] !== ' ' && l[1] !== '')
  assert.deepEqual(unstaged, [], `apply 不得产生未暂存的工作区改动(即没动文件),实际:\n${status}`)
  const stagedD = entries.filter(l => l.startsWith('D ')).map(l => l.slice(3)).sort()
  const expectedUntracked = [
    'reports/healthcheck-report.json',
    'sites/alpha/healthcheck.json',
    'sites/alpha/rss.xml',
    'sites/alpha/validate.json',
    'sites/gamma/rss.xml',
    'validation-report.txt',
    'verify/核验-alpha.json',
  ].sort()
  assert.deepEqual(stagedD, expectedUntracked, '暂存删除集合应恰为被摘除追踪的产物(feed-stats 本就被忽略不在内)')
  assert.ok(entries.some(l => l.endsWith('.gitignore')), '.gitignore 改动应出现在 status')

  // 5. 幂等:再跑一次 apply,追踪集合与 .gitignore 不变
  const trackedAfter1 = trackedSet(root)
  const giAfter1 = fs.readFileSync(path.join(root, '.gitignore'), 'utf8')
  const r2 = runMigration(['apply', '--root', root, '--i-understand-this-is-a-cutover'])
  assert.equal(r2.status, 0, `二次 apply 应成功: ${r2.stderr}`)
  assert.deepEqual(trackedSet(root), trackedAfter1, 'apply 幂等:追踪集合不变')
  assert.equal(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'), giAfter1, 'apply 幂等:.gitignore 不重复追加')
})

test('apply --keep:豁免单文件保留追踪,其余照常摘除', () => {
  const root = mkRepo('repo-apply-keep')
  const r = runMigration(['apply', '--root', root, '--keep', 'sites/alpha/rss.xml', '--i-understand-this-is-a-cutover'])
  assert.equal(r.status, 0, `apply --keep 应成功: ${r.stderr}`)
  const tracked = trackedSet(root)
  assert.ok(tracked.has('sites/alpha/rss.xml'), '--keep 的 rss.xml 应保留追踪')
  assert.ok(!tracked.has('sites/alpha/healthcheck.json'), '未 keep 的应摘除')
  assert.ok(!tracked.has('validation-report.txt'), '未 keep 的应摘除')
})

test('verify:备份完整、产物未丢失;产物被删则硬失败;追踪状态报告', () => {
  const root = mkRepo('repo-verify')
  const backupDir = path.join(TMP, 'backup-verify')
  assert.equal(runMigration(['backup', '--root', root, '--out', backupDir]).status, 0)
  const manifestFile = path.join(TMP, 'manifest-verify.json')
  assert.equal(runMigration(['manifest', '--root', root, '--out', manifestFile]).status, 0)

  // 1. 正常路径:备份完整 + 产物都在 → 退出码 0
  const ok = runMigration(['verify', '--root', root, '--backup', backupDir, '--manifest', manifestFile])
  assert.equal(ok.status, 0, `verify 应通过: ${ok.stderr}`)
  assert.ok(ok.stdout.includes('异常 0'), '备份应无异常')
  assert.ok(ok.stdout.includes('丢失 0'), '产物不应丢失')

  // 2. 产物被删 → 硬失败(退出码 1)
  fs.unlinkSync(path.join(root, 'sites/alpha/rss.xml'))
  const missing = runMigration(['verify', '--root', root, '--manifest', manifestFile])
  assert.equal(missing.status, 1, '产物丢失时 verify 应退出码 1')

  // 3. 备份被破坏 → 硬失败
  fs.writeFileSync(path.join(backupDir, 'sites/alpha/rss.xml'), 'corrupted')
  const badBackup = runMigration(['verify', '--root', root, '--backup', backupDir])
  assert.equal(badBackup.status, 1, '备份损坏时 verify 应退出码 1')
})

test('rollback:文件与 git 追踪精确还原,且幂等', () => {
  const root = mkRepo('repo-rollback')
  const backupDir = path.join(TMP, 'backup-rollback')
  assert.equal(runMigration(['backup', '--root', root, '--out', backupDir]).status, 0)

  const rssHashBefore = sha256(path.join(root, 'sites/alpha/rss.xml'))
  const trackedBefore = trackedSet(root)

  // apply 摘除追踪,再删掉一个产物文件模拟丢失
  assert.equal(runMigration(['apply', '--root', root, '--i-understand-this-is-a-cutover']).status, 0)
  fs.unlinkSync(path.join(root, 'sites/alpha/rss.xml'))
  assert.ok(!trackedSet(root).has('sites/alpha/rss.xml'))

  // rollback 恢复
  const r = runMigration(['rollback', '--root', root, '--backup', backupDir])
  assert.equal(r.status, 0, `rollback 应成功: ${r.stderr}`)

  // 1. 文件精确还原
  assert.equal(sha256(path.join(root, 'sites/alpha/rss.xml')), rssHashBefore, 'rss.xml 应哈希级还原')
  assert.ok(fs.existsSync(path.join(root, 'verify/核验-alpha.json')), 'verify 文件应还原')

  // 2. git 追踪还原:备份时追踪过的都回到 index
  const trackedAfter = trackedSet(root)
  for (const rel of trackedBefore) {
    assert.ok(trackedAfter.has(rel), `git 追踪应还原: ${rel}`)
  }

  // 3. rollback 幂等:再跑一次,追踪集合不变
  assert.equal(runMigration(['rollback', '--root', root, '--backup', backupDir]).status, 0)
  assert.deepEqual(trackedSet(root), trackedAfter, 'rollback 幂等')
})

test('rollback:备份损坏时中止,不写入半份文件', () => {
  const root = mkRepo('repo-rollback-bad')
  const backupDir = path.join(TMP, 'backup-rollback-bad')
  assert.equal(runMigration(['backup', '--root', root, '--out', backupDir]).status, 0)
  // 破坏备份里的一个文件
  fs.writeFileSync(path.join(backupDir, 'sites/alpha/rss.xml'), 'corrupted')
  const rssHashBefore = sha256(path.join(root, 'sites/alpha/rss.xml'))
  const r = runMigration(['rollback', '--root', root, '--backup', backupDir])
  assert.equal(r.status, 1, '备份损坏时 rollback 应退出码 1')
  assert.equal(sha256(path.join(root, 'sites/alpha/rss.xml')), rssHashBefore, '中止后原文件不应被改写')
})