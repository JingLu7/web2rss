/**
 * searchSites LIKE 转义回归测试(issue #31,node:test + 临时库)。
 * 覆盖:查询含 % / _ 时按字面量匹配(转义 + ESCAPE 子句生效)、
 * 转义符 \ 自身按字面量、含 %/_ 的标签也能搜到、通配符语义未被破坏
 * (不含通配符的字面查询不误中其它站)。
 * 跑法: npx tsx --test scripts/test-search-like.ts
 */
import { isolateTest } from './test-harness.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'

isolateTest()

const { createSite, searchSites, ensureTag, setSiteTags } = await import('../src/db.js')

const slugs = (q: string) => searchSites(q).map((s) => s.slug).sort()

test('查询含 %:按字面量匹配,不静默查空', () => {
  createSite({ slug: 'sale-site', url: 'https://a.example.com/deals', title: '50% off everything', interest: '折扣' })
  assert.deepEqual(slugs('50%'), ['sale-site'], '"50%" 应命中 "50% off"')
  assert.deepEqual(slugs('off everything'), ['sale-site'])
})

test('查询含 _:按字面量匹配,不静默查空', () => {
  createSite({ slug: 'news_x', url: 'https://b.example.com/', title: 'plain news', interest: 'y' })
  assert.deepEqual(slugs('news_x'), ['news_x'], 'slug 含下划线应按子串搜到')
})

test('转义符 \\ 自身按字面量(不吞掉后面的字符)', () => {
  createSite({ slug: 'back-site', url: 'https://c.example.com/', title: 'C:\\path', interest: 'z' })
  assert.deepEqual(slugs('C:\\path'), ['back-site'], '含反斜杠的查询应字面匹配')
})

test('标签含 %/_:也能通过标签命中', () => {
  ensureTag('50%_tag')
  setSiteTags('sale-site', ['50%_tag'])
  assert.deepEqual(slugs('50%_tag'), ['sale-site'], '标签名含通配符字符应可搜')
})

test('普通字面查询不受转义影响(不误中、不漏)', () => {
  createSite({ slug: 'normal-one', url: 'https://d.example.com/', title: 'hello world', interest: 'tech' })
  assert.deepEqual(slugs('hello'), ['normal-one'])
  assert.deepEqual(slugs('hello world'), ['normal-one'], '多词查询按 OR 语义命中')
  assert.deepEqual(slugs('xyz'), [], '无关查询返回空')
})