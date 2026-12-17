/**
 * refresh 执行器测试(node:test)。用 gongkong 真 scraper 跑一次全链路。
 * 跑法:cd web2rss && npx tsx --test scripts/test-refresh.ts
 * 注意:会真跑 scraper(约 60s)并写 sites/gongkong/rss.xml,属预期。
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
process.env.W2RSS_DB_FILE = process.env.W2RSS_DB_FILE || path.join(ROOT, 'web2rss.db')

const { getDb } = await import('../src/db.js')
const { runRefresh } = await import('../src/refresh.js')

after(() => { /* 不删数据:测试用真库真站 */ })

test('runRefresh: gongkong 全链路 ok', async () => {
  const rssPath = path.join(ROOT, 'sites', 'gongkong', 'rss.xml')
  const before = fs.statSync(rssPath).mtimeMs
  const r = await runRefresh('gongkong')
  assert.equal(r.ok, true, 'refresh 应成功: ' + (r.error ?? ''))
  assert.ok(r.items >= 5, `应产出 >=5 条,实际 ${r.items}`)
  const after = fs.statSync(rssPath).mtimeMs
  assert.ok(after > before, 'rss.xml 应被更新')
  // fail_count 应重置为 0
  const d = getDb()
  const s = d.prepare(`SELECT fail_count, last_refresh_ok, next_fetch_at FROM sites WHERE slug = ?`).get('gongkong') as any
  assert.equal(Number(s.fail_count), 0)
  assert.equal(Number(s.last_refresh_ok), 1)
  assert.ok(s.next_fetch_at, 'next_fetch_at 应被推后')
})

test('runRefresh: 不存在的站点报错且不建目录', async () => {
  // 2026-12-11 02-task #3a:DB 前置检查在一切 mkdir 之前,不存在的 slug
  // 直接拒绝,不新建 sites/<slug>/ 目录(no-such-site-xyz 教训)。
  // 用从未存在的 slug;no-such-site-xyz 是历史遗留孤儿目录,删它属删数据不在本轮。
  const ghost = 'ghost-site-02task'
  const ghostDir = path.join(ROOT, 'sites', ghost)
  assert.ok(!fs.existsSync(ghostDir), '前置:幽灵目录不应存在')
  const r = await runRefresh(ghost)
  assert.equal(r.ok, false)
  assert.ok(r.error)
  assert.match(r.error!, /站点不在 DB/)
  assert.ok(!fs.existsSync(ghostDir), 'refresh 失败不应新建目录')
})