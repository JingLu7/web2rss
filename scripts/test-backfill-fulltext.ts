/**
 * 13-task 欠全文自动重排单测(node:test + 临时库,沿 test-feed-writes.ts/test-requeue-03.ts 骨架)。
 * 覆盖(13-task 执行书三节步骤 1/3 + 四节验收口径):
 *  - countFulltextItems:0/2/3/≥3 计数正确、缺失文件返 -1(demo 排除口径在 backfill SQL 侧测)
 *  - sites 迁移两列存在(fulltext_retry_count / fulltext_last_retry_at)
 *  - 守卫:最近 fulltext failed 且预算耗尽且无 pending → 跳过
 *  - 自愈复位:计数 ≥3 且 retry_count>0 → 复位 0 且跳过入队
 *  - 冷却:入队一次后 60min 内不再捞;改 fulltext_last_retry_at 到 61min 前可再捞;NULL 首捞可入队
 *  - 边界四场景:generating 跳过(SQL 排除)、已有 pending 不重复入队(singleton)、
 *    计数达 3 跳过(+记 degraded)、冷却窗内跳过
 *  - 封顶放弃:烧满 3 次仍欠全文 → 记 degraded(放弃信号点)
 *  - dry-run:对生产库只读扫描(backfillFulltextScan 形态)确认只命中 gasgoo 一个候选
 * 跑法:cd web2rss && npx tsx --test scripts/test-backfill-fulltext.ts
 * 注意:测试在 sites/ 下建真实临时站目录(判据读文件),after 里清理,不碰生产站。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const DB_FILE = process.env.W2RSS_DB_FILE || '/tmp/w2rss-backfill-test.db'
for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
  try { fs.unlinkSync(f) } catch { /* 首次 */ }
}
process.env.W2RSS_DB_FILE = DB_FILE
process.env.W2RSS_AUTO_RETRY_MAX = '2'
// config.ts 在模块加载期读 env,必须在 import 前设置

const { getDb, createSite, getSiteBySlug, countFulltextItems } = await import('../src/db.js')
const { enqueueTask } = await import('../src/tasks.js')
const { backfillFulltext } = await import('../src/scheduler.js')
const { SITES_DIR } = await import('../src/config.js')

/** 造一个带 rss.xml 的测试站(真实 sites/ 目录,判据读文件)。 */
function makeSiteDir(slug: string, contentCount: number, itemCount = 5): void {
  const dir = path.join(SITES_DIR, slug)
  fs.mkdirSync(dir, { recursive: true })
  const items = Array.from({ length: itemCount }, (_, i) => {
    const ce = i < contentCount
      ? `\n    <content:encoded><![CDATA[全文 ${i} 内容,足够长的一段正文。]]></content:encoded>`
      : ''
    return `  <item>\n    <title>item-${i}</title>\n    <link>https://${slug}.example.com/${i}</link>${ce}\n  </item>`
  }).join('\n')
  fs.writeFileSync(path.join(dir, 'rss.xml'), `<?xml version="1.0"?>\n<rss><channel>\n${items}\n</channel></rss>\n`)
}

function rmSiteDir(slug: string): void {
  try { fs.rmSync(path.join(SITES_DIR, slug), { recursive: true, force: true }) } catch { /* ignore */ }
}

function setSiteStatus(slug: string, status: string): void {
  getDb().prepare(`UPDATE sites SET status = ? WHERE slug = ?`).run(status, slug)
}

function siteCols(slug: string): { retry: number; last: string | null } {
  const row = getDb().prepare(`SELECT fulltext_retry_count AS retry, fulltext_last_retry_at AS last FROM sites WHERE slug = ?`).get(slug) as any
  return { retry: Number(row.retry), last: row.last }
}

function pendingFulltext(slug: string): number {
  const row = getDb().prepare(`
    SELECT COUNT(*) AS n FROM tasks t JOIN sites s ON s.uid = t.site_uid
    WHERE s.slug = ? AND t.mode = 'fulltext' AND t.status = 'pending'
  `).get(slug) as { n: number }
  return Number(row.n)
}

/** 清理测试产生的 pending/running 任务(不删历史,只取消未收尾的)。 */
function cancelOpenTasks(): void {
  getDb().exec(`UPDATE tasks SET status = 'cancelled' WHERE status IN ('pending','running')`)
}

const TEST_SLUGS = ['bf-a', 'bf-b', 'bf-c', 'bf-d', 'bf-e', 'bf-f', 'bf-g', 'bf-h', 'bf-i', 'bf-j', 'bf-k', 'demo-bf-x', 'bf-missing']

before(() => {
  // 判据函数直接测(不依赖站状态)
  makeSiteDir('bf-a', 0)
  makeSiteDir('bf-b', 2)
  makeSiteDir('bf-c', 3)
  makeSiteDir('bf-d', 5)
  // bf-missing 不建目录 → -1
})

after(() => {
  for (const s of TEST_SLUGS) rmSiteDir(s)
  for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
    try { fs.unlinkSync(f) } catch { /* ignore */ }
  }
})

// ---------- 步骤 1:countFulltextItems 判据函数 ----------

test('步骤1:countFulltextItems 计数 0/2/3/≥3 正确', () => {
  assert.equal(countFulltextItems('bf-a'), 0, '0 条全文')
  assert.equal(countFulltextItems('bf-b'), 2, '2 条全文')
  assert.equal(countFulltextItems('bf-c'), 3, '3 条全文')
  assert.equal(countFulltextItems('bf-d'), 5, '5 条全文')
})

test('步骤1:rss.xml 缺失返 -1(与 countRssItems 同语义)', () => {
  assert.equal(countFulltextItems('bf-missing'), -1, '目录不存在应返 -1')
  assert.equal(countFulltextItems('bf-no-such-site-xyz'), -1, '不存在的站应返 -1')
})

// ---------- 步骤 2:sites 迁移两列 ----------

test('步骤2:sites 表迁移加 fulltext_retry_count / fulltext_last_retry_at 两列', () => {
  const cols = (getDb().prepare(`PRAGMA table_info(sites)`).all() as any[]).map((c) => c.name)
  assert.ok(cols.includes('fulltext_retry_count'), '应有 fulltext_retry_count 列')
  assert.ok(cols.includes('fulltext_last_retry_at'), '应有 fulltext_last_retry_at 列')
  // 默认值与可空性
  const info = getDb().prepare(`PRAGMA table_info(sites)`).all() as any[]
  const rc = info.find((c) => c.name === 'fulltext_retry_count')
  assert.equal(rc.dflt_value, '0', 'fulltext_retry_count 默认 0')
  const la = info.find((c) => c.name === 'fulltext_last_retry_at')
  assert.equal(la.notnull, 0, 'fulltext_last_retry_at 可空(NULL 首捞)')
})

// ---------- 主流程:欠全文站被捞起 ----------

test('主流程:欠全文 ready 站被入队 fulltext,计数与冷却时间戳更新', () => {
  cancelOpenTasks()
  createSite({ slug: 'bf-a', url: 'https://bf-a.example.com/', interest: 'x' })
  setSiteStatus('bf-a', 'ready')
  const r = backfillFulltext()
  assert.equal(r.enqueued, 1, 'bf-a 应被入队')
  assert.equal(pendingFulltext('bf-a'), 1, '应有 1 条 pending fulltext')
  const c = siteCols('bf-a')
  assert.equal(c.retry, 1, 'retry_count 应为 1')
  assert.ok(c.last, 'fulltext_last_retry_at 应非空')
})

// ---------- 冷却:NULL 首捞、60min 内不捞、61min 前可捞 ----------

test('冷却:60min 内不重复捞;改时间戳到 61min 前可再捞', () => {
  const d = getDb()
  // bf-a 刚入队过(上一测试),冷却窗内不应再捞
  const before = pendingFulltext('bf-a')
  const r1 = backfillFulltext()
  assert.equal(r1.enqueued, 0, '冷却窗内不应再入队')
  assert.equal(pendingFulltext('bf-a'), before, 'pending 数不变')
  // 改 fulltext_last_retry_at 到 61min 前 → 可再捞(singleton 挡重复 pending,
  // 先取消上一条 pending 模拟「任务已被消费」)
  d.exec(`UPDATE tasks SET status = 'cancelled' WHERE site_uid = (SELECT uid FROM sites WHERE slug = 'bf-a') AND mode = 'fulltext' AND status = 'pending'`)
  const old = new Date(Date.now() - 61 * 60_000).toISOString()
  d.prepare(`UPDATE sites SET fulltext_last_retry_at = ? WHERE slug = 'bf-a'`).run(old)
  const r2 = backfillFulltext()
  assert.equal(r2.enqueued, 1, '61min 前应能再捞')
  assert.equal(siteCols('bf-a').retry, 2, 'retry_count 应为 2')
})

test('冷却:fulltext_last_retry_at 为 NULL 的存量站首捞可入队', () => {
  cancelOpenTasks()
  createSite({ slug: 'bf-b', url: 'https://bf-b.example.com/', interest: 'x' })
  setSiteStatus('bf-b', 'ready')
  // 存量站:新列默认 0/NULL(迁移 DEFAULT 0,TEXT 无默认即 NULL)
  const c0 = siteCols('bf-b')
  assert.equal(c0.retry, 0)
  assert.equal(c0.last, null, '新站 last_retry_at 应为 NULL')
  const r = backfillFulltext()
  assert.ok(r.enqueued >= 1, 'NULL 首捞应可入队')
  assert.equal(pendingFulltext('bf-b'), 1)
  assert.equal(siteCols('bf-b').retry, 1)
})

// ---------- 守卫:最近 fulltext failed 且预算耗尽 → 跳过 ----------

test('守卫:最近 fulltext failed 且预算耗尽且无 pending → backfill 跳过', () => {
  cancelOpenTasks()
  createSite({ slug: 'bf-c', url: 'https://bf-c.example.com/', interest: 'x' })
  setSiteStatus('bf-c', 'ready')
  makeSiteDir('bf-c', 1) // 欠全文
  const uid = getSiteBySlug('bf-c')!.uid
  const d = getDb()
  // 造一条 failed fulltext 任务行:attempts=2 >= AUTO_RETRY_MAX(2),retry 链耗尽
  d.prepare(`INSERT INTO tasks(site_uid, mode, queue, payload, status, attempts, enqueued_at, started_at, finished_at, error)
    VALUES (?, 'fulltext', 'agent', '{"retry":2}', 'failed', 2, ?, ?, ?, 'timeout')`).run(uid,
    new Date(Date.now() - 3 * 3600_000).toISOString(), new Date(Date.now() - 3 * 3600_000).toISOString(),
    new Date(Date.now() - 2.5 * 3600_000).toISOString())
  d.prepare(`UPDATE sites SET fulltext_retry_count = 1 WHERE uid = ?`).run(uid) // 已捞过一次
  const r = backfillFulltext()
  assert.equal(r.enqueued, 0, '预算耗尽应跳过(不重复兜)')
  assert.equal(pendingFulltext('bf-c'), 0, '不应产生新 pending')
})

// ---------- 自愈复位:计数 ≥3 且 retry_count>0 → 复位 ----------

test('自愈复位:全文已补齐(计数≥3)但 retry_count>0 → 复位 0 且跳过入队', () => {
  cancelOpenTasks()
  createSite({ slug: 'bf-d', url: 'https://bf-d.example.com/', interest: 'x' })
  setSiteStatus('bf-d', 'ready')
  makeSiteDir('bf-d', 4) // 已达标
  const uid = getSiteBySlug('bf-d')!.uid
  getDb().prepare(`UPDATE sites SET fulltext_retry_count = 2 WHERE uid = ?`).run(uid)
  const r = backfillFulltext()
  assert.equal(r.enqueued, 0, '达标站不应入队')
  assert.equal(siteCols('bf-d').retry, 0, 'retry_count 应自愈复位 0')
  assert.equal(pendingFulltext('bf-d'), 0)
})

// ---------- 边界:generating 跳过 / 已有 pending 不重复 / 计数封顶跳过+degraded ----------

test('边界:generating 站被 SQL 排除,不捞', () => {
  cancelOpenTasks()
  createSite({ slug: 'bf-e', url: 'https://bf-e.example.com/', interest: 'x' })
  setSiteStatus('bf-e', 'generating')
  makeSiteDir('bf-e', 0)
  const r = backfillFulltext()
  assert.equal(r.enqueued, 0, 'generating 站不应被捞')
  assert.equal(pendingFulltext('bf-e'), 0)
})

test('边界:已有 pending fulltext 时 singleton 挡掉,记 degraded', () => {
  cancelOpenTasks()
  createSite({ slug: 'bf-f', url: 'https://bf-f.example.com/', interest: 'x' })
  setSiteStatus('bf-f', 'ready')
  makeSiteDir('bf-f', 0)
  enqueueTask('bf-f', 'fulltext', { reason: 'manual' }) // 先有人工 pending
  const r = backfillFulltext()
  assert.equal(r.enqueued, 0, 'singleton 应挡掉')
  assert.equal(pendingFulltext('bf-f'), 1, '仍只有 1 条 pending')
  // degraded 留痕(alerts 表 kind='degraded')
  const dg = getDb().prepare(`
    SELECT COUNT(*) AS n FROM alerts a JOIN sites s ON s.uid = a.site_uid
    WHERE s.slug = 'bf-f' AND a.kind = 'degraded' AND a.detail LIKE '%backfill%'
  `).get() as any
  assert.ok(Number(dg.n) >= 1, 'singleton 挡掉应记 degraded')
})

test('边界+封顶:计数达 3 仍欠全文 → 跳过并入队记录 degraded(放弃信号点)', () => {
  cancelOpenTasks()
  createSite({ slug: 'bf-g', url: 'https://bf-g.example.com/', interest: 'x' })
  setSiteStatus('bf-g', 'ready')
  makeSiteDir('bf-g', 1) // 欠全文
  const uid = getSiteBySlug('bf-g')!.uid
  getDb().prepare(`UPDATE sites SET fulltext_retry_count = 3 WHERE uid = ?`).run(uid)
  const r = backfillFulltext()
  assert.ok(!r.enqueuedSlugs.includes('bf-g'), `bf-g 不应被入队,实际入队:${r.enqueuedSlugs.join(',')}`)
  assert.equal(pendingFulltext('bf-g'), 0, 'bf-g 不应有 pending')
  const dg = getDb().prepare(`
    SELECT COUNT(*) AS n FROM alerts a JOIN sites s ON s.uid = a.site_uid
    WHERE s.slug = 'bf-g' AND a.kind = 'degraded' AND a.detail LIKE '%backfill%'
  `).get() as any
  assert.ok(Number(dg.n) >= 1, '封顶放弃应记 degraded(自动机制放弃信号点)')
})

test('边界:demo 前缀测试站被排除口径覆盖', () => {
  cancelOpenTasks()
  createSite({ slug: 'demo-bf-x', url: 'https://demo-bf-x.example.com/', interest: 'x' })
  setSiteStatus('demo-bf-x', 'ready')
  makeSiteDir('demo-bf-x', 0)
  const r = backfillFulltext()
  assert.ok(!r.enqueuedSlugs.includes('demo-bf-x'), `demo 前缀站不应被捞,实际入队:${r.enqueuedSlugs.join(',')}`)
  assert.equal(pendingFulltext('demo-bf-x'), 0, 'demo-bf-x 不应有 pending')
})

test('边界:rss.xml 缺失站(-1)不被捞', () => {
  cancelOpenTasks()
  createSite({ slug: 'bf-missing', url: 'https://bf-missing.example.com/', interest: 'x' })
  setSiteStatus('bf-missing', 'ready')
  // 不建目录 → countFulltextItems=-1
  const r = backfillFulltext()
  assert.ok(!r.enqueuedSlugs.includes('bf-missing'), `缺失站不应被捞,实际入队:${r.enqueuedSlugs.join(',')}`)
  assert.equal(pendingFulltext('bf-missing'), 0, 'bf-missing 不应有 pending')
  const c = siteCols('bf-missing')
  assert.equal(c.retry, 0, '缺失站不应有计数变化')
})

// ---------- 生产库 dry-run(只读,不写库;执行书三节步骤 3 验收) ----------

test('dry-run:生产库只读扫描,欠全文候选只有 gasgoo(mvision/semiinsights 因 -1 跳过)', async () => {
  // 用独立只读连接扫生产库,不进任何写路径。
  const { DatabaseSync } = await import('node:sqlite')
  const prodDb = new DatabaseSync(path.join(ROOT, 'web2rss.db'), { readOnly: true })
  try {
    const rows = prodDb.prepare(`
      SELECT slug FROM sites
      WHERE status = 'ready' AND slug NOT LIKE 'demo%' AND slug != 'test-cat-flow'
    `).all() as { slug: string }[]
    const short: string[] = []
    const missing: string[] = []
    for (const { slug } of rows) {
      const n = countFulltextItems(slug)
      if (n === -1) { missing.push(slug); continue }
      if (n < 3) short.push(slug)
    }
    console.log(`[dry-run] 生产库扫描:${rows.length} 站;欠全文(<3):${short.join(',') || '无'};rss.xml 缺失(-1):${missing.join(',') || '无'}`)
    // 验收:gasgoo 欠全文;补数三站与 siemens 达标;缺失站是 mvision/semiinsights
    assert.ok(short.includes('gasgoo'), 'gasgoo 应是欠全文候选')
    for (const s of ['arxivcv', 'd1ev', 'circuitnet', 'siemens']) {
      assert.ok(!short.includes(s), `${s} 应达标(≥3)`)
    }
    assert.ok(missing.includes('mvision') && missing.includes('semiinsights'), 'mvision/semiinsights 应因缺失被识别')
    // 欠全文候选(排除 demo/test)应只有 gasgoo 一个(或加上后续新出现的站,记录即可)
    assert.equal(short.length, 1, `当前应只有 gasgoo 一个欠全文候选,实际:${short.join(',')}`)
  } finally {
    prodDb.close()
  }
})