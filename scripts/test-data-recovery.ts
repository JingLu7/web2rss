/**
 * issue #1 数据恢复测试(node:test + 临时库 + 临时站点目录,零外部依赖)。
 * 覆盖 issue「测试方式」三条:
 *   1. 隔离副本(临时 sites 目录 + 临时库)跑 migrateFromMeta():
 *      orphanArtifacts 报告、title/tags/notes/多分类非空导入、幂等、保护已有。
 *   2. 配置快照往返一致(双分类/中文标题/标签/备注/刷新间隔),
 *      导入空库两次不新增重复关联,人工修改不被默认导入覆盖。
 *   3. 缺配置/损坏 JSON 的报告;补齐后 scheduleDueSites() 入队到期 refresh。
 *   4. issue #24 回归:DELETE 留痕目录(`<id>.deleted-<ts>`)迁移跳过不导入,
 *      已删站点不再被启动迁移复活成僵尸行。
 * 跑法:W2RSS_DB_FILE=/tmp/w2rss-iss1.db npx tsx --test scripts/test-data-recovery.ts
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const DB_FILE = process.env.W2RSS_DB_FILE || '/tmp/w2rss-data-recovery-test.db'
for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
  try { fs.unlinkSync(f) } catch { /* 首次 */ }
}
process.env.W2RSS_DB_FILE = DB_FILE

const TMP_SITES = fs.mkdtempSync(path.join(os.tmpdir(), 'w2r-iss1-sites-'))
const TMP_OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'w2r-iss1-out-'))

after(() => {
  for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
    try { fs.unlinkSync(f) } catch { /* ignore */ }
  }
  fs.rmSync(TMP_SITES, { recursive: true, force: true })
  fs.rmSync(TMP_OUT, { recursive: true, force: true })
})

const { getDb, migrateFromMeta, getSiteBySlug, getTagsOf, listCategoriesOf } = await import('../src/db.js')

/** node:sqlite 返回 null-prototype 对象,断言前归一成普通对象。 */
function plain<T>(v: T): T { return JSON.parse(JSON.stringify(v)) }
const { exportSiteConfig, importSiteConfig, validateSiteConfig, writeSiteConfigFile, readSiteConfigFile } = await import('../src/site-config.js')
const { scheduleDueSites } = await import('../src/scheduler.js')
const { listTasks } = await import('../src/tasks.js')

function mkSiteDir(slug: string, meta: unknown | 'corrupt' | 'noMeta'): void {
  const dir = path.join(TMP_SITES, slug)
  fs.mkdirSync(dir, { recursive: true })
  if (meta === 'noMeta') return
  if (meta === 'corrupt') { fs.writeFileSync(path.join(dir, 'meta.json'), '{broken json'); return }
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2))
}

// 测试数据:一个「全字段」旧格式站(98 份存量 meta.json 的形态:category 单对象),
// 一个「多分类 + 新格式 + 刷新间隔」站,一个孤儿目录(带 rss.xml),一个坏 JSON,一个缺 url。
const FULL_META = {
  id: 'full-site', url: 'https://full.example.com/',
  interest: '工业自动化资讯', exclude: '广告',
  status: 'ready', title: '工控网', notes: '首个真实站点',
  category: { l1: '工业自动化', l2: '业界动态' },
  tags: ['中文', '新闻站'],
  createdAt: '2026-12-04T08:26:22.648Z', updatedAt: '2026-12-16T21:25:11.770Z',
}
const MULTI_META = {
  id: 'multi-site', url: 'https://multi.example.com/',
  interest: '视觉检测', exclude: '招聘',
  status: 'ready', title: '视觉站', notes: '',
  categories: [{ l1: '工业视觉', l2: '缺陷检测' }, { l1: '工业视觉', l2: '相机与成像' }],
  tags: ['多分类', ' 带空格 ', ''],
  intervalMinutes: 360,
  createdAt: '2026-12-05T00:00:00.000Z', updatedAt: '2026-12-05T00:00:00.000Z',
}

test('测试方式1:migrateFromMeta 隔离副本——字段保真导入(title/tags/notes/多分类/间隔)', () => {
  mkSiteDir('full-site', FULL_META)
  mkSiteDir('multi-site', MULTI_META)
  mkSiteDir('orphan-real', 'noMeta')
  fs.writeFileSync(path.join(TMP_SITES, 'orphan-real', 'rss.xml'), '<rss/>')
  mkSiteDir('bad-json', 'corrupt')
  mkSiteDir('no-url', { id: 'no-url' })

  const report = migrateFromMeta(TMP_SITES)
  // 孤儿报告:含真实产物的目录进 orphanArtifacts
  assert.ok(report.orphanDirs.includes('orphan-real'), 'orphan-real 应进 orphanDirs')
  assert.ok(report.orphanArtifacts.includes('orphan-real'), '含 rss.xml 应进 orphanArtifacts')
  // 坏 JSON / 缺 url 进 invalid 清单(不再静默)
  assert.deepEqual(report.invalid.sort(), ['bad-json', 'no-url'], '损坏/缺字段应进 invalid')
  assert.equal(report.imported, 2)

  // ① title/notes 不再丢(原 bug:INSERT 写死空串)
  const full = getSiteBySlug('full-site')!
  assert.equal(full.title, '工控网', 'title 应导入')
  assert.equal(full.notes, '首个真实站点', 'notes 应导入')
  assert.equal(full.status, 'ready')
  // ② tags 不再丢(原 bug:完全没导)
  assert.deepEqual(getTagsOf(getDb(), full.uid), ['中文', '新闻站'], 'tags 应导入') // string[] 无原型问题
  // 旧 category 单对象 → site_categories
  assert.deepEqual(plain(listCategoriesOf('full-site')), [{ l1: '工业自动化', l2: '业界动态' }])
  // ③ 多分类 + 刷新间隔
  const multi = getSiteBySlug('multi-site')!
  assert.equal(multi.title, '视觉站')
  assert.deepEqual(plain(listCategoriesOf('multi-site')).sort((a, b) => a.l2.localeCompare(b.l2)),
    [{ l1: '工业视觉', l2: '缺陷检测' }, { l1: '工业视觉', l2: '相机与成像' }], '多分类应全导入')
  assert.deepEqual(getTagsOf(getDb(), multi.uid), ['多分类', '带空格'], 'tag trim 去空')
  const row = getDb().prepare('SELECT interval_minutes FROM sites WHERE uid=?').get(multi.uid) as any
  assert.equal(row.interval_minutes, 360, 'intervalMinutes 应导入')
})

test('测试方式1:b)迁移幂等——重跑不重复导入,已有站点 skip', () => {
  const before = getDb().prepare('SELECT COUNT(*) n FROM sites').get() as any
  const report2 = migrateFromMeta(TMP_SITES)
  const after = getDb().prepare('SELECT COUNT(*) n FROM sites').get() as any
  assert.equal(report2.imported, 0, '第二次应零导入')
  // skipped=4:full-site/multi-site 已存在 skip + bad-json/no-url 无效 skip
  // (orphan-real 此时仍无 meta,走 orphanDirs 不计 skipped——它的补齐在测试方式3)
  assert.equal(report2.skipped, 4, '已有 slug 与无效 meta 应 skip')
  assert.equal(before.n, after.n, '站点数不变')
  const full = getSiteBySlug('full-site')!
  assert.equal(getTagsOf(getDb(), full.uid).length, 2, '标签不重复')
  assert.equal(listCategoriesOf('full-site').length, 1)
})

test('测试方式1:c)默认保护——DB 已有站的人工修改不被 meta.json 覆盖', () => {
  // 模拟人工在 DB 改了标题(镜像退役后 DB 是唯一事实源)
  const d = getDb()
  d.prepare("UPDATE sites SET title='人工改过的标题' WHERE slug='full-site'").run()
  const report = migrateFromMeta(TMP_SITES)
  assert.equal(report.imported, 0)
  assert.equal(getSiteBySlug('full-site')!.title, '人工改过的标题', '已有记录不被覆盖')
})

test('测试方式2:配置导出往返一致(双分类/中文/标签/备注/间隔)', () => {
  // 先把 full-site 的 title 还原,保证断言基线稳定
  getDb().prepare("UPDATE sites SET title='工控网' WHERE slug='full-site'").run()
  const file = exportSiteConfig()
  assert.equal(file.version, 1)
  const slugs = file.sites.map((s) => s.slug)
  assert.ok(slugs.includes('full-site') && slugs.includes('multi-site'))
  const full = file.sites.find((s) => s.slug === 'full-site')!
  assert.equal(full.title, '工控网')
  assert.equal(full.notes, '首个真实站点')
  assert.deepEqual(full.tags, ['中文', '新闻站'])
  assert.deepEqual(plain(full.categories), [{ l1: '工业自动化', l2: '业界动态' }])
  const multi = file.sites.find((s) => s.slug === 'multi-site')!
  assert.equal(multi.categories.length, 2, '多分类进快照')
  assert.equal(multi.intervalMinutes, 360)
  // 校验通过
  assert.deepEqual(validateSiteConfig(file), [])
  // 写文件再读回,内容一致(去掉 generatedAt)
  const outFile = path.join(TMP_OUT, 'sites-config.json')
  writeSiteConfigFile(file, outFile)
  const back = readSiteConfigFile(outFile)
  assert.deepEqual(back.sites, file.sites)
})

test('测试方式2:b)导入空库两次——幂等,不新增重复关联', () => {
  const file = exportSiteConfig()
  // 空库:换新库文件重导(同进程换库需重开连接——db.ts 单例,改为清表模拟空库)
  const d = getDb()
  d.exec('DELETE FROM site_tags'); d.exec('DELETE FROM site_categories')
  d.exec('DELETE FROM tags'); d.exec('DELETE FROM categories'); d.exec('DELETE FROM sites')
  const r1 = importSiteConfig(file)
  assert.equal(r1.imported, file.sites.length)
  assert.equal(r1.conflicts, 0)
  const n1 = {
    sites: (d.prepare('SELECT COUNT(*) n FROM sites').get() as any).n,
    st: (d.prepare('SELECT COUNT(*) n FROM site_tags').get() as any).n,
    sc: (d.prepare('SELECT COUNT(*) n FROM site_categories').get() as any).n,
    tags: (d.prepare('SELECT COUNT(*) n FROM tags').get() as any).n,
    cats: (d.prepare('SELECT COUNT(*) n FROM categories').get() as any).n,
  }
  const r2 = importSiteConfig(file)
  // 第二次:全部已是已有记录 → conflict(默认保护),零新增
  assert.equal(r2.imported, 0)
  assert.equal(r2.conflicts, file.sites.length)
  const n2 = {
    sites: (d.prepare('SELECT COUNT(*) n FROM sites').get() as any).n,
    st: (d.prepare('SELECT COUNT(*) n FROM site_tags').get() as any).n,
    sc: (d.prepare('SELECT COUNT(*) n FROM site_categories').get() as any).n,
    tags: (d.prepare('SELECT COUNT(*) n FROM tags').get() as any).n,
    cats: (d.prepare('SELECT COUNT(*) n FROM categories').get() as any).n,
  }
  assert.deepEqual(n2, n1, '重复导入不新增任何行/关联')
  // 字段保真:再查一遍 multi-site 的多分类与间隔
  assert.equal(listCategoriesOf('multi-site').length, 2)
  const row = d.prepare('SELECT interval_minutes FROM sites WHERE slug=?').get('multi-site') as any
  assert.equal(row.interval_minutes, 360)
})

test('测试方式2:c)force 覆盖语义 + dry-run 不写库', () => {
  const file = exportSiteConfig()
  const mod = file.sites.find((s) => s.slug === 'multi-site')!
  mod.title = '快照改的标题'
  // dry-run:报告 force 导入但不写
  const dry = importSiteConfig(file, { dryRun: true, force: true })
  assert.equal(dry.imported, file.sites.length)
  assert.equal(getSiteBySlug('multi-site')!.title, '视觉站', 'dry-run 不写库')
  // force:真覆盖
  const forced = importSiteConfig(file, { force: true })
  assert.equal(forced.imported, file.sites.length)
  assert.equal(getSiteBySlug('multi-site')!.title, '快照改的标题')
  // 覆盖不产生重复关联
  assert.equal(listCategoriesOf('multi-site').length, 2)
  assert.equal(getTagsOf(getDb(), getSiteBySlug('multi-site')!.uid).length, 2)
})

test('测试方式3:缺配置与损坏 JSON 的报告;补齐后 scheduleDueSites 入队到期 refresh', () => {
  // 前两个测试已把库清空重导(测试方式2:b),此时库里是快照导入的站点。
  // 造一个「有目录无 meta」+「meta 损坏」的报告场景:临时目录里独立跑
  const rep = migrateFromMeta(TMP_SITES)
  // TMP_SITES 里 orphan-real(带 rss.xml)/bad-json/no-url 仍在
  assert.ok(rep.orphanArtifacts.includes('orphan-real'))
  assert.ok(rep.invalid.includes('bad-json'))
  // 补齐:给 orphan-real 写 meta 后重跑,孤儿消失、站点入库
  const dir = path.join(TMP_SITES, 'orphan-real')
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
    id: 'orphan-real', url: 'https://orphan.example.com/', interest: 'x', status: 'ready',
    title: '补回的站',
  }))
  const rep2 = migrateFromMeta(TMP_SITES)
  assert.ok(rep2.imported >= 1)
  assert.ok(getSiteBySlug('orphan-real'), '补齐后应入库')
  // scheduleDueSites:ready 且到期(next_fetch_at 空 = 到期)→ 入队 refresh。
  // 注意:要先真调一次调度(上一版漏调,查的是空队列)。
  const sched = scheduleDueSites()
  assert.ok(sched.enqueued >= 1, '应有到期站入队(实际:' + sched.enqueued + ')')
  const due = listTasks({ status: 'pending' }).filter((t) => t.mode === 'refresh')
  const recovered = due.filter((t) => t.slug === 'orphan-real' || t.slug === 'full-site' || t.slug === 'multi-site')
  assert.ok(recovered.length >= 2, '恢复的正式站应入队 refresh(实际:' + JSON.stringify(due.map((t) => t.slug)) + ')')
  // singleton:再调一次,同站不重复入队
  const n1 = listTasks({ status: 'pending' }).filter((t) => t.mode === 'refresh').length
  scheduleDueSites()
  const n2 = listTasks({ status: 'pending' }).filter((t) => t.mode === 'refresh').length
  assert.equal(n2, n1, '同站不重复入队(singleton)')
})

test('无效配置拒收:非法 slug/url/未来版本', () => {
  const problems = validateSiteConfig({
    version: 99,
    sites: [{ slug: 'BAD SLUG', url: 'ftp://x', status: 'weird', intervalMinutes: -1 }, { slug: 'ok-one', url: 'https://ok.example.com/' }],
  })
  assert.ok(problems.some((p) => p.includes('version')), '未来版本应报')
  assert.ok(problems.some((p) => p.includes('slug')), '非法 slug 应报')
  assert.ok(problems.some((p) => p.includes('url')), '非 http url 应报')
  assert.ok(problems.some((p) => p.includes('status')), '非法 status 应报')
  assert.ok(problems.some((p) => p.includes('intervalMinutes')), '负间隔应报')
  // 导入侧:非法条目进 invalid 不入库
  const r = importSiteConfig({ version: 1, sites: [{ slug: 'BAD SLUG', url: 'ftp://x' }] })
  assert.equal(r.invalid, 1)
  assert.equal(r.imported, 0)
})

// ---------- issue #24 回归:DELETE 留痕目录不被启动迁移复活 ----------

test('issue #24:含 .deleted- 的留痕目录迁移时跳过不导入,不建僵尸行', () => {
  // 复现路径:DELETE 接口把目录 rename 成 `<id>.deleted-<ts>`(meta.json 随目录走)
  // 再删 DB 行;修复前下次启动 migrateFromMeta 把这类目录当孤儿导入,以目录名为
  // slug 建回僵尸行(status=ready、next_fetch_at 空,scheduler 立即入队白跑抓取;
  // slug 含 '.' 过不了 validateId,API 全 400)。修复后:跳过导入,单列 deletedDirs。
  const delDir = path.join(TMP_SITES, 'gone-site.deleted-2026-12-25T12-00-00-000Z')
  fs.mkdirSync(delDir, { recursive: true })
  fs.writeFileSync(path.join(delDir, 'meta.json'), JSON.stringify({
    id: 'gone-site', url: 'https://gone.example.com/', status: 'ready',
  }))
  const report = migrateFromMeta(TMP_SITES)
  // 留痕目录进 deletedDirs 报告,不进 orphanDirs(不是待认领孤儿),不计 skipped
  assert.ok(report.deletedDirs.includes('gone-site.deleted-2026-12-25T12-00-00-000Z'), '留痕目录应进 deletedDirs')
  assert.ok(!report.orphanDirs.includes('gone-site.deleted-2026-12-25T12-00-00-000Z'), '留痕目录不应进 orphanDirs')
  assert.ok(!report.invalid.includes('gone-site.deleted-2026-12-25T12-00-00-000Z'), '留痕目录不应进 invalid')
  // 核心断言:DB 无僵尸行——既没有以目录名为 slug 的行,也没有导入原 id
  assert.equal(getSiteBySlug('gone-site.deleted-2026-12-25T12-00-00-000Z'), undefined, '不应以目录名建僵尸行')
  assert.equal(getSiteBySlug('gone-site'), undefined, '不应复活原 id')
  // 幂等:再跑一次仍跳过,deletedDirs 稳定报告
  const report2 = migrateFromMeta(TMP_SITES)
  assert.ok(report2.deletedDirs.includes('gone-site.deleted-2026-12-25T12-00-00-000Z'), '重跑仍报告留痕目录')
  assert.equal(getSiteBySlug('gone-site'), undefined, '重跑也不复活')
  // 反向对照:正常目录(名字不含 .deleted-)不受影响——bad-json 的 meta.json
  // 虽损坏仍进 invalid(留痕目录即使 meta.json 完好也不导入,两者口径不同)
  assert.ok(report.invalid.includes('bad-json'), '正常目录的坏 meta.json 仍进 invalid')
})

// ---------- issue #1 审查修复回归(finding 1/2,2026-12-19) ----------

test('审查修复1:CLI --out 参数解析——空格/等号/缺值/默认四种形态', () => {
  // finding 1 原 bug:rest 按 startsWith('--') 拆 flags,--out 的值不以 -- 开头,
  // 落进 positional 而非 flags,flags[outIdx+1] 恒 undefined → path.dirname 抛 TypeError。
  // 回归:spawn CLI 子进程(独立临时库,由子进程自己的 env 生效),验证四种形态。
  const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'site-config.ts')
  const dbFile = '/tmp/w2rss-iss1-cli-out.db'
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'w2r-iss1-cliout-'))
  try {
    for (const f of [dbFile, dbFile + '-wal', dbFile + '-shm']) { try { fs.unlinkSync(f) } catch { /* 首次 */ } }
    const env = { ...process.env, W2RSS_DB_FILE: dbFile }
    const run = (args: string[]) => execFileSync('npx', ['tsx', cli, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    // a) 默认路径(仓库根 sites-config.json):验证导出成功且文件存在,跑完删除。
    const rootOut = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'sites-config.json')
    try {
      const o = run(['export'])
      assert.match(o, /已导出/, '默认路径导出应成功')
      assert.ok(fs.existsSync(rootOut), '默认应写仓库根 sites-config.json')
    } finally {
      try { fs.unlinkSync(rootOut) } catch { /* ignore */ }
    }
    // b) `--out 路径`(空格形式,原 bug 场景):必须真写到指定路径。
    const p2 = path.join(tmp, 'custom-out.json')
    const o2 = run(['export', '--out', p2])
    assert.match(o2, /已导出/, '--out 空格形式应成功')
    assert.ok(fs.existsSync(p2), '--out 空格形式应写文件(原 bug 在此崩溃)')
    // c) `--out=路径`(等号形式)
    const p3 = path.join(tmp, 'eq-out.json')
    const o3 = run(['export', '--out=' + p3])
    assert.match(o3, /已导出/, '--out= 形式应成功')
    assert.ok(fs.existsSync(p3), '--out= 形式应写文件')
    // d) `--out` 缺值:应报 usage 退 2,而不是 TypeError 崩溃
    let exit = 0
    try { run(['export', '--out']) } catch (e: any) { exit = e.status ?? 1 }
    assert.equal(exit, 2, '--out 缺值应退 2(usage)')
    // e) validate 的位置参数解析不被破坏
    const v = run(['validate', p2])
    assert.match(v, /校验通过/, 'validate 位置参数应正常')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
    for (const f of [dbFile, dbFile + '-wal', dbFile + '-shm']) { try { fs.unlinkSync(f) } catch { /* ignore */ } }
  }
})

test('审查修复2:migrateFromMeta 坏 meta.json 留痕口径与事务失败分支一致(源码核对)', () => {
  // finding 2 原 bug:mig.invalid 只进报告,server.ts 不消费,坏 JSON/缺 id/url
  // 在启动路径上依旧静默。修复:db.ts 内两个产生点(坏 JSON、缺 id/url)都
  // recordDegraded 留痕,与事务失败分支(db.ts 原 1033 行)口径一致;
  // server.ts 启动处另加汇总 warn。运行时行为已由测试方式1/3 的 report.invalid
  // 断言覆盖;本条核对留痕调用真实存在(源码级,不依赖 console 捕获)。
  const src = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src/db.ts'), 'utf8')
  const migFn = src.slice(src.indexOf('export function migrateFromMeta'))
  // 两个产生点各有一条 recordDegraded
  const corruptBranch = migFn.slice(migFn.indexOf('JSON.parse'), migFn.indexOf('if (!m?.id'))
  assert.match(corruptBranch, /recordDegraded\('migrate'/, '坏 JSON 分支应 recordDegraded 留痕')
  const noIdBranch = migFn.slice(migFn.indexOf('if (!m?.id'), migFn.indexOf('const existing = getSiteBySlug'))
  assert.match(noIdBranch, /recordDegraded\('migrate'/, '缺 id/url 分支应 recordDegraded 留痕')
  // server.ts 启动处消费 invalid
  const serverSrc = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src/server.ts'), 'utf8')
  assert.match(serverSrc, /mig\.invalid/, 'server.ts 应消费 mig.invalid(启动不再静默)')
})
