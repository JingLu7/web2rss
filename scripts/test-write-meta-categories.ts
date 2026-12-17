/**
 * 预防性测试(2026-12-09 意见书#1/执行书第1条):writeMeta/patchMeta 不再触碰分类。
 *
 * bug 机制:SiteMeta.category 只是 categories 表第一条的镜像;runner 每次任务结束
 * writeMeta({...meta, ...patch}) 会把镜像(≤1 条)写回多对多表,静默清空站点的其它分类。
 * 当前 104 站全部单分类(bug 尚未兑现),单分类回归发现不了镜像写回问题,必须多分类用例。
 *
 * 跑法:W2RSS_DB_FILE=/tmp/w2rss-cat-test.db npx tsx --test scripts/test-write-meta-categories.ts
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const DB_FILE = process.env.W2RSS_DB_FILE || '/tmp/w2rss-cat-test.db'
for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
  try { fs.unlinkSync(f) } catch { /* 首次 */ }
}
process.env.W2RSS_DB_FILE = DB_FILE

const { createSite, setSiteCategories, listCategoriesOf, patchSite } = await import('../src/db.js')
const { writeMeta, patchMeta, getMeta, getSiteFull, listSites } = await import('../src/store.js')

before(() => {
  createSite({ slug: 'multi-cat', url: 'https://example.com/', interest: '测试' })
  // 归 2 个分类:bug 触发的前提条件
  setSiteCategories('multi-cat', [{ l1: '人工智能', l2: '大模型' }, { l1: '工业', l2: '机器视觉' }])
})

after(() => {
  for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
    try { fs.unlinkSync(f) } catch { /* ignore */ }
  }
})

test('基线:站点确实有 2 个分类', () => {
  const cats = listCategoriesOf('multi-cat')
  assert.equal(cats.length, 2)
})

test('writeMeta(带单分类镜像)不清空多分类 —— 意见书#1 主修复点', () => {
  // 模拟 runner.ts 任务结束的行为:getMeta 读出的 meta.category 只是第一条镜像,
  // writeMeta({...meta, ...patch}) 若碰分类表就会把 2 条写回成 1 条。
  const meta = getMeta('multi-cat')!
  assert.equal(meta.category?.l1, '人工智能') // 镜像只有第一条
  writeMeta({ ...meta, status: 'ready' })
  const cats = listCategoriesOf('multi-cat')
  assert.equal(cats.length, 2, 'writeMeta 后分类应仍为 2 条')
})

test('patchMeta(带 category 字段)被忽略,不产生第二条分类写路径', () => {
  patchMeta('multi-cat', { status: 'failed', category: { l1: '别的', l2: '' } })
  const cats = listCategoriesOf('multi-cat')
  assert.equal(cats.length, 2, 'patchMeta 传 category 应被忽略')
  assert.ok(!cats.some((c) => c.l1 === '别的'))
})

test('分类唯一写入口 /api/.../category(setSiteCategories)仍正常', () => {
  setSiteCategories('multi-cat', [{ l1: '人工智能', l2: '大模型' }])
  assert.equal(listCategoriesOf('multi-cat').length, 1)
  // 恢复 2 条,供后续用例
  setSiteCategories('multi-cat', [{ l1: '人工智能', l2: '大模型' }, { l1: '工业', l2: '机器视觉' }])
})

test('lastRun 读自 runs 表(意见书#2):接口与列表的 lastRun 与 runs 一致', async () => {
  const { startRun, finishRun, getSiteBySlug } = await import('../src/db.js')
  const site = getSiteBySlug('multi-cat')!
  const runId = startRun(site.uid, 'generate')
  finishRun(runId, { status: 'ok', exitCode: 0 })
  const full = getSiteFull('multi-cat')!
  assert.equal(full.lastRun?.ok, true)
  assert.equal(full.lastRun?.exitCode, 0)
  assert.ok(full.lastRun?.finishedAt, 'lastRun.finishedAt 应来自 runs 表')
  const listed = listSites().find((s) => s.id === 'multi-cat')!
  assert.equal(listed.lastRun?.ok, true)
})

test('迁移化石列 last_run_at/last_run_ok 不再外发(store 视图无此字段)', () => {
  const full = getSiteFull('multi-cat')! as unknown as Record<string, unknown>
  assert.ok(!('lastRunAt' in full) || full.lastRunAt === undefined)
})
