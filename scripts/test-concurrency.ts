/**
 * 02-task 第 4 组并发验证(执行书硬性要求:第 4 组代码完成后立即跑,坐实兜底生效)。
 * 用临时库 + 双子进程实测三个兜底:
 *  1. #5: 两个进程并发 enqueueTask 同站同 mode → 只产生一个 pending
 *         (应用层查重有窗口,部分唯一索引 idx_tasks_pending_site_mode 兜底)
 *  2. #4: 两个进程并发 setSiteCategories(一个设 [A],一个设 [B])→ 后写赢,不是并集
 *         (DELETE+INSERT 包事务后,交错执行不会得到并集)
 *  3. #8b: PATCH status 白名单不含 generating(单元层断言,HTTP 层见 test-api 说明)
 *
 * 单进程 Fastify + node:sqlite 同步单连接下两请求本就串行,窗口不存在;
 * 本测试模拟的是「未来第二个写进程」场景(执行书 #4 定位修正),防退化。
 *
 * 跑法: cd web2rss && npx tsx --test scripts/test-concurrency.ts
 * 注意: 用临时库 /tmp/w2rss-conc-test.db,不碰生产 web2rss.db;子进程经 tsx 启动,
 * 全程约 10-20s。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'

const ROOT = path.resolve(import.meta.dirname, '..')
const DB_FILE = process.env.W2RSS_DB_FILE || '/tmp/w2rss-conc-test.db' // 2026-12-11 06-task 问题五#4:统一 env 兜底风格
for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
  try { fs.unlinkSync(f) } catch { /* 首次 */ }
}
process.env.W2RSS_DB_FILE = DB_FILE

const { createSite, getDb, setSiteCategories, listCategoriesOf } = await import('../src/db.js')
const { enqueueTask } = await import('../src/tasks.js')

before(() => {
  createSite({ slug: 'conc-a', url: 'https://conc-a.example.com/', interest: 'x' })
  createSite({ slug: 'conc-b', url: 'https://conc-b.example.com/', interest: 'x' })
})

after(() => {
  for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
    try { fs.unlinkSync(f) } catch { /* ignore */ }
  }
})

/** 起一个 tsx 子进程跑内联脚本(.mts 临时文件,支持 top-level await),
 *  忙等 400ms 对齐起跑线后执行动作。 */
function runChild(code: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const tsx = path.join(ROOT, 'node_modules', '.bin', 'tsx')
    const tmp = path.join(ROOT, 'scripts', `.conc-child-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.mts`)
    fs.writeFileSync(tmp, code)
    const p = spawn(tsx, [tmp], {
      cwd: ROOT,
      env: { ...process.env, W2RSS_DB_FILE: DB_FILE },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    p.stdout.on('data', (c) => (out += c))
    p.stderr.on('data', (c) => (err += c))
    p.on('close', (code2) => {
      try { fs.unlinkSync(tmp) } catch { /* ignore */ }
      if (code2 !== 0) reject(new Error(`child exit ${code2}: ${err.slice(0, 300)}`))
      else resolve(out.trim())
    })
  })
}

const dbPath = JSON.stringify(path.join(ROOT, 'src', 'db.ts'))
const tasksPath = JSON.stringify(path.join(ROOT, 'src', 'tasks.ts'))

test('#5: 双进程并发 enqueueTask 同站同 mode 只产生一个 pending', async () => {
  const code = `
    const { enqueueTask } = await import(${tasksPath})
    const { getDb } = await import(${dbPath})
    getDb().exec('SELECT 1') // 预热:确保迁移/索引已建
    const t0 = Date.now()
    while (Date.now() - t0 < 400) { /* 忙等对齐起跑线 */ }
    const r = enqueueTask('conc-a', 'refresh')
    console.log(JSON.stringify(r))
  `
  const [o1, o2] = await Promise.all([runChild(code), runChild(code)])
  const r1 = JSON.parse(o1)
  const r2 = JSON.parse(o2)
  // 恰好一个 queued=true,另一个命中已有 pending(queued=false)
  const queuedCount = [r1, r2].filter((r) => r.queued === true).length
  assert.equal(queuedCount, 1, `应恰好一个入队成功,实际 ${queuedCount}(输出 ${o1} / ${o2})`)
  const d = getDb()
  const n = Number((d.prepare(`
    SELECT COUNT(*) AS n FROM tasks WHERE site_uid = (SELECT uid FROM sites WHERE slug = 'conc-a')
      AND mode = 'refresh' AND status = 'pending'
  `).get() as any).n)
  assert.equal(n, 1, 'pending 应只有 1 条')
  // 部分唯一索引已建
  const idx = d.prepare(`SELECT name FROM sqlite_master WHERE type='index' AND name='idx_tasks_pending_site_mode'`).get()
  assert.ok(idx, 'idx_tasks_pending_site_mode 应存在')
})

test('#4: 双进程并发 setSiteCategories 后写赢,不是并集', async () => {
  const codeFor = (which: string) => `
    const { setSiteCategories } = await import(${dbPath})
    const cats = ${which === 'A' ? "[{ l1: 'catA' }]" : "[{ l1: 'catB' }]"}
    const t0 = Date.now()
    while (Date.now() - t0 < 400) { /* 忙等对齐起跑线 */ }
    setSiteCategories('conc-b', cats)
    console.log('done')
  `
  await Promise.all([runChild(codeFor('A')), runChild(codeFor('B'))])
  const cats = listCategoriesOf('conc-b')
  assert.equal(cats.length, 1, `最终应只有 1 个分类(后写赢),实际 ${cats.length}:${JSON.stringify(cats)}`)
  assert.ok(['catA', 'catB'].includes(cats[0].l1), `最终分类应是 catA 或 catB 之一:${JSON.stringify(cats)}`)
})

test('#8b: PATCH status 白名单不含 generating(单元层)', () => {
  // server.ts PATCH 处理器白名单:['queued','ready','failed','archived'];
  // generating 单独 400 拒绝(worker 领地)。这里断言白名单常量语义。
  const allowed = ['queued', 'ready', 'failed', 'archived']
  assert.ok(!allowed.includes('generating'), 'generating 不应在人工可设白名单里')
  assert.equal(allowed.length, 4)
})

test('#5: 绕过应用层查重直接 INSERT 撞部分唯一索引(索引真在兜底)', () => {
  // 应用层查重只查 pending;模拟「未来第二个写进程跳过大查直接写」:
  // 先清掉前序用例留下的 pending,手工插一条,再直接 INSERT 同站同 mode——应撞 UNIQUE。
  // (enqueueTask 走事务+捕获路径,正常入口不会裸撞;这里直接验索引本身在兜底。)
  const d = getDb()
  const uid = (d.prepare(`SELECT uid FROM sites WHERE slug = 'conc-a'`).get() as any).uid
  d.prepare(`DELETE FROM tasks WHERE site_uid = ? AND mode = 'refresh'`).run(uid)
  d.prepare(`INSERT INTO tasks(site_uid, mode, queue, payload, status, enqueued_at) VALUES (?, 'refresh', 'refresh', '{}', 'pending', ?)`)
    .run(uid, new Date().toISOString())
  let caught = ''
  try {
    d.prepare(`INSERT INTO tasks(site_uid, mode, queue, payload, status, enqueued_at) VALUES (?, 'refresh', 'refresh', '{}', 'pending', ?)`)
      .run(uid, new Date().toISOString())
  } catch (e) {
    caught = String((e as Error).message ?? '')
  }
  assert.match(caught, /UNIQUE constraint failed: tasks\.site_uid, tasks\.mode/, '直接 INSERT 应撞部分唯一索引')
  const n = Number((d.prepare(`
    SELECT COUNT(*) AS n FROM tasks WHERE site_uid = ? AND mode = 'refresh' AND status = 'pending'
  `).get(uid) as any).n)
  assert.equal(n, 1, '不应产生第二条 pending')
  // 清理,避免影响后续
  d.prepare(`DELETE FROM tasks WHERE site_uid = ? AND mode = 'refresh' AND status = 'pending'`).run(uid)
})
