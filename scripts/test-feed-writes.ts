/**
 * feed_writes 写追溯测试(2026-12-11 02-task 第 3 组,node:test + 临时库)。
 * 覆盖:迁移建表幂等、三写入方记录、latestFeedWrite、列表计数同源、
 * empty_feed 判据改读 feed_write(有记录走同源,无记录回退文件判据)。
 * 跑法: cd web2rss && npx tsx --test scripts/test-feed-writes.ts
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const DB_FILE = process.env.W2RSS_DB_FILE || '/tmp/w2rss-feedwrites-test.db' // 2026-12-11 06-task 问题五#4:统一 env 兜底风格
for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
  try { fs.unlinkSync(f) } catch { /* 首次 */ }
}
process.env.W2RSS_DB_FILE = DB_FILE

const { getDb, createSite, getSiteBySlug, recordFeedWrite, latestFeedWrite, listSitesEx } = await import('../src/db.js')
const { sweepAlerts, listOpenAlerts } = await import('../src/scheduler.js')

before(() => {
  createSite({ slug: 'fw-a', url: 'https://fw-a.example.com/', interest: 'x' })
})

after(() => {
  for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
    try { fs.unlinkSync(f) } catch { /* ignore */ }
  }
})

test('迁移:feed_writes 表与索引存在(幂等)', () => {
  const d = getDb()
  const tbl = d.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='feed_writes'`).get()
  assert.ok(tbl, 'feed_writes 表应存在')
  const idx = d.prepare(`SELECT name FROM sqlite_master WHERE type='index' AND name='idx_feed_writes_site'`).get()
  assert.ok(idx, 'idx_feed_writes_site 索引应存在')
  const cols = (d.prepare(`PRAGMA table_info(feed_writes)`).all() as any[]).map((c) => c.name)
  for (const c of ['id', 'site_uid', 'writer', 'at', 'items', 'content_encoded', 'note']) {
    assert.ok(cols.includes(c), `feed_writes 应有列 ${c}`)
  }
})

test('三写入方各记一条,latestFeedWrite 取最后一条', () => {
  const d = getDb()
  const site = getSiteBySlug('fw-a')!
  recordFeedWrite(site.uid, 'refresh', 21, null, 't1')
  recordFeedWrite(site.uid, 'agent', 8, 3, 't2')
  recordFeedWrite(site.uid, 'fulltext', 8, 5, 't3')
  const rows = d.prepare(`SELECT writer, items, content_encoded FROM feed_writes WHERE site_uid=? ORDER BY id`).all(site.uid) as any[]
  assert.equal(rows.length, 3)
  assert.deepEqual(rows.map((r) => r.writer), ['refresh', 'agent', 'fulltext'])
  const last = latestFeedWrite(site.uid)
  assert.equal(last?.writer, 'fulltext')
  assert.equal(last?.items, 8)
  assert.equal(last?.contentEncoded, 5)
})

test('列表计数读最后一次 feed_write(同源,不再逐站读文件)', () => {
  const r = listSitesEx({})
  const s = r.sites.find((x) => x.slug === 'fw-a')
  assert.ok(s, 'fw-a 应在列表')
  assert.equal(s.rssItems, 8, 'rssItems 应取最后一次 feed_write 的 items')
})

test('empty_feed 判据:有 feed_write 记录走同源(items>=1 不告)', () => {
  const d = getDb()
  const site = getSiteBySlug('fw-a')!
  // 构造候选条件:fail_count>=2 且 last_refresh_ok=0
  d.prepare(`UPDATE sites SET fail_count=2, last_refresh_ok=0, status='ready' WHERE uid=?`).run(site.uid)
  sweepAlerts()
  let open = listOpenAlerts().filter((a) => a.kind === 'empty_feed')
  assert.equal(open.length, 0, '最后一次 feed_write items=8(>=1)不应告 empty_feed')
  // 改成 items=0 的写入 → 应告
  recordFeedWrite(site.uid, 'refresh', 0, null, 't4-empty')
  sweepAlerts()
  open = listOpenAlerts().filter((a) => a.kind === 'empty_feed')
  assert.equal(open.length, 1, '最后一次 feed_write items=0 应告 empty_feed')
  // 清理告警,避免影响后续
  d.prepare(`UPDATE alerts SET resolved=1 WHERE site_uid=? AND kind='empty_feed'`).run(site.uid)
})

test('empty_feed 判据:无 feed_write 记录回退文件判据', () => {
  const d = getDb()
  createSite({ slug: 'fw-b', url: 'https://fw-b.example.com/', interest: 'x' })
  const site = getSiteBySlug('fw-b')!
  d.prepare(`UPDATE sites SET fail_count=2, last_refresh_ok=0, status='ready' WHERE uid=?`).run(site.uid)
  // fw-b 无 feed_write 记录、sites/ 下无目录 → countRssItems -1(无法确认)→ 应告
  sweepAlerts()
  const open = listOpenAlerts().filter((a) => a.kind === 'empty_feed' && a.detail?.includes('fw-b'))
  assert.equal(open.length, 1, '无记录且 rss.xml 缺失应按无法确认告 empty_feed')
  d.prepare(`UPDATE alerts SET resolved=1 WHERE site_uid=? AND kind='empty_feed'`).run(site.uid)
})
