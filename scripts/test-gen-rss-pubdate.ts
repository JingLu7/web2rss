/**
 * gen-rss pubDate 解析验收(2026-12-25 issue #30)。
 *
 * 覆盖 issue 的问题与修法:
 *  1. 无效日期(月 13/日 45、2 月 30、时刻越界)不再产出 "Sun, 45 undefined 2026"
 *     类坏串进 feed——回落当前时间且 stderr 告警;
 *  2. RFC822 输入(GMT/+0800/缺星期前缀)真解析,不再静默回落"现在"——
 *     阅读器排序与 feed_stale 巡检(靠 latestPubDate 判停更)不被破坏;
 *  3. 有效本地日期 "YYYY/M/D H:mm:ss"(北京时间)输出与历史行为一致;
 *  4. 产出串是合法 RFC822 且 Date.parse 可还原同一时刻(往返一致);
 *  5. 无效 pubDate 条目的 feed 仍正常发布(不因日期问题拒绝整站)。
 *
 * 跑法: cd web2rss && npx tsx --test scripts/test-gen-rss-pubdate.ts
 * (isolateTest 临时库 + 临时目录跑真实 gen-rss 子进程;不碰真实 sites/,
 *  不访问外部站点,零网络)
 */
import { isolateTest } from './test-harness.js'
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

isolateTest() // 建隔离目录并设全部运行时 env(库走 db.ts 自读 env,本文件不用返回值)

const ROOT = path.resolve(import.meta.dirname, '..')
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'w2rss-genpd-'))
const SITES = path.join(TMP_ROOT, 'sites')
const CHILD_ENV = { ...process.env, W2RSS_ROOT: TMP_ROOT, W2RSS_SITES_DIR: SITES }

const { createSite } = await import('../src/db.js')
const { feedStats } = await import('../lib/feedcheck.js')

const SLUG = 'pd30-testsite'
before(() => {
  createSite({ slug: SLUG, url: `https://${SLUG}.example.com/`, interest: '测试' })
})
after(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true })
})

function siteDir(): string {
  return path.join(SITES, SLUG)
}
function rssPath(): string {
  return path.join(siteDir(), 'rss.xml')
}

/** 跑真实 gen-rss 子进程(stdin = 条目 JSON),返回 {code, err} */
function runGenRss(entries: unknown[]): { code: number; err: string } {
  const r = spawnSync('npx', ['tsx', path.join(ROOT, 'scripts', 'gen-rss.ts'), SLUG], {
    input: JSON.stringify(entries),
    encoding: 'utf8',
    env: CHILD_ENV,
    timeout: 60_000,
  })
  if (r.error) throw r.error
  return { code: r.status ?? -1, err: String(r.stderr ?? '') }
}

function readRss(): string {
  return fs.readFileSync(rssPath(), 'utf8')
}

/** 从成品 XML 按 <link> 取 <pubDate> 原文 */
function pubDateOf(xml: string, link: string): string | null {
  const m = xml.match(new RegExp(`<item>[\\s\\S]*?<link>${link.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?<pubDate>([\\s\\S]*?)</pubDate>`))
  return m ? m[1] : null
}

const U = (n: number) => `https://${SLUG}.example.com/${n}`

// ---------- 1) 无效日期不再产出垃圾串(issue 问题 ②) ----------

test('月 13/日 45 等越界日期不进 feed:回落当前时间且告警,不再产出坏 pubDate', () => {
  const before = Date.now()
  const { code, err } = runGenRss([
    { title: 'm13', url: U(1), pubDate: '2026/13/45' },
    { title: 'badtime', url: U(2), pubDate: '2026/12/25 99:99:99' },
    { title: 'feb30', url: U(3), pubDate: '2026/02/30' },
  ])
  assert.equal(code, 0, 'gen-rss 应成功退出(不因日期问题拒绝发布)')
  const xml = readRss()
  // 坏串形态不再出现(issue 已复现的 "Sun, 45 undefined 2026...")
  assert.ok(!/undefined/.test(xml), '产出中不应出现 undefined 日期分量')
  assert.ok(!/45\s+/.test(xml), '不应出现日 45 这类越界数值')
  // 回落的是当前时间(可解析、且不是输入里的错位日期)
  for (const n of [1, 2, 3]) {
    const p = pubDateOf(xml, U(n))!
    const t = Date.parse(p)
    assert.ok(Number.isFinite(t), `回落串应可解析: ${p}`)
    assert.ok(t >= before - 60_000 && t <= Date.now() + 60_000, `回落串应是当前时间附近: ${p}`)
  }
  // 告警留痕(不静默回落)
  assert.match(err, /pubDate 无法解析或数值非法/, '无效日期应有 stderr 告警')
})

test('无法识别的日期串(非日期文本)同样回落并告警', () => {
  const { code, err } = runGenRss([{ title: 'txt', url: U(4), pubDate: 'not a date' }])
  assert.equal(code, 0)
  const p = pubDateOf(readRss(), U(4))!
  assert.ok(Number.isFinite(Date.parse(p)), `回落串应可解析: ${p}`)
  assert.match(err, /pubDate 无法解析或数值非法/)
})

// ---------- 2) RFC822 真解析,不再静默回落"现在"(issue 问题 ①) ----------

test('RFC822 输入真解析:GMT/+0800/-0500/缺星期前缀都还原同一时刻,不回落当前时间', () => {
  // 四个输入都是同一时刻 2025-12-25T12:00:00Z 的不同时区写法。
  const { code, err } = runGenRss([
    { title: 'rfc-gmt', url: U(5), pubDate: 'Thu, 25 Dec 2025 12:00:00 GMT' },
    { title: 'rfc-8', url: U(6), pubDate: 'Thu, 25 Dec 2025 20:00:00 +0800' },
    { title: 'rfc-neg', url: U(7), pubDate: 'Thu, 25 Dec 2025 07:00:00 -0500' },
    { title: 'rfc-nowk', url: U(8), pubDate: '25 Dec 2025 12:00:00 UTC' },
  ])
  assert.equal(code, 0)
  assert.ok(!/无法解析/.test(err), '合法 RFC822 不应触发回落告警')
  const xml = readRss()
  // 同一时刻的不同时区写法 → 产出同一时刻(统一北京时间 +0800 墙钟)。
  const instants = [U(5), U(6), U(7), U(8)].map((u) => {
    const p = pubDateOf(xml, u)!
    const t = Date.parse(p)
    assert.ok(Number.isFinite(t), `应可解析: ${p}`)
    return t
  })
  for (const t of instants) {
    assert.equal(t, instants[0], '同一时刻的 RFC822 输入应产出同一时刻')
  }
  assert.equal(instants[0], Date.parse('2025-12-25T12:00:00Z'), '时刻应等于 2025-12-25T12:00:00Z')
  // 输出形态:北京时间墙钟 +0800(12:00Z → 20:00+0800)
  assert.equal(pubDateOf(xml, U(5)), 'Thu, 25 Dec 2025 20:00:00 +0800')
  assert.equal(pubDateOf(xml, U(6)), 'Thu, 25 Dec 2025 20:00:00 +0800')
  assert.equal(pubDateOf(xml, U(7)), 'Thu, 25 Dec 2025 20:00:00 +0800')
  assert.equal(pubDateOf(xml, U(8)), 'Thu, 25 Dec 2025 20:00:00 +0800')
  // 不再是"现在"(issue 的静默回落会把它刷成当前时间)
  for (const t of instants) {
    assert.ok(t < Date.now() - 3600_000, '解析出的时刻不应是"现在"')
  }
})

test('带数值时区的输入按字面偏移换算(12:00+0800 = 04:00Z,不被当成 UTC)', () => {
  const { code } = runGenRss([
    { title: 'tz8', url: U(9), pubDate: 'Thu, 25 Dec 2025 12:00:00 +0800' },
    { title: 'tzgmt', url: U(10), pubDate: 'Thu, 25 Dec 2025 12:00:00 GMT' },
  ])
  assert.equal(code, 0)
  const xml = readRss()
  // +0800 的 12:00 = UTC 04:00;GMT 的 12:00 = UTC 12:00,两者差 8 小时,不能混同
  assert.equal(Date.parse(pubDateOf(xml, U(9))!), Date.parse('2025-12-25T04:00:00Z'))
  assert.equal(Date.parse(pubDateOf(xml, U(10))!), Date.parse('2025-12-25T12:00:00Z'))
  assert.equal(pubDateOf(xml, U(9)), 'Thu, 25 Dec 2025 12:00:00 +0800')
  assert.equal(pubDateOf(xml, U(10)), 'Thu, 25 Dec 2025 20:00:00 +0800')
})

// ---------- 3) 有效本地日期输出与历史一致 ----------

test('本地 "YYYY/M/D H:mm:ss" 输出与历史行为一致(北京时间 +0800)', () => {
  const { code } = runGenRss([
    { title: 'local', url: U(9), pubDate: '2026/12/25 12:30:45' },
    { title: 'local-nosec', url: U(10), pubDate: '2026/12/25 12:30' },
    { title: 'local-dash', url: U(11), pubDate: '2026-12-25 12:30:45' },
  ])
  assert.equal(code, 0)
  const xml = readRss()
  assert.equal(pubDateOf(xml, U(9)), 'Fri, 25 Dec 2026 12:30:45 +0800')
  assert.equal(pubDateOf(xml, U(10)), 'Fri, 25 Dec 2026 12:30:00 +0800')
  assert.equal(pubDateOf(xml, U(11)), 'Fri, 25 Dec 2026 12:30:45 +0800')
  // 时刻可还原:北京时间 12:30:45 = UTC 04:30:45
  assert.equal(Date.parse(pubDateOf(xml, U(9))!), Date.parse('2026-12-25T04:30:45Z'))
})

// ---------- 4) 产出串是合法 RFC822,往返一致 ----------

test('产出 pubDate 全部是合法 RFC822 且 Date.parse 还原一致(含 feedcheck 消费)', () => {
  const { code } = runGenRss([
    { title: 'a', url: U(12), pubDate: '2026/12/25 12:30:45' },
    { title: 'b', url: U(13), pubDate: 'Thu, 25 Dec 2025 12:00:00 GMT' },
    { title: 'c', url: U(14), pubDate: 'Thu, 25 Dec 2025 12:00:00 +0800' },
    { title: 'd', url: U(15) }, // 缺省:当前时间
  ])
  assert.equal(code, 0)
  const xml = readRss()
  const rfc = /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} [+-]\d{4}$|^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/
  for (const n of [12, 13, 14, 15]) {
    const p = pubDateOf(xml, U(n))!
    assert.match(p, rfc, `应是合法 RFC822 串: ${p}`)
    assert.ok(Number.isFinite(Date.parse(p)), `应可被 Date.parse 还原: ${p}`)
  }
  // feedcheck(刷新链路消费方)应能从产出算出 latestPubDate
  const st = feedStats(xml)
  assert.ok(st.latestPubDate, 'feedcheck 应能解析出 latestPubDate')
  assert.equal(st.items, 4)
})

// ---------- 5) 混入无效日期不影响整站发布 ----------

test('无效 pubDate 条目混入时整站仍正常发布(条目数完整)', () => {
  const { code } = runGenRss([
    { title: 'ok1', url: U(16), pubDate: '2026/12/25 12:30:45' },
    { title: 'bad', url: U(17), pubDate: '2026/13/45' },
    { title: 'ok2', url: U(18), pubDate: 'Thu, 25 Dec 2025 12:00:00 GMT' },
    { title: 'bad2', url: U(19), pubDate: 'not a date' },
  ])
  assert.equal(code, 0)
  const xml = readRss()
  const items = [...xml.matchAll(/<item>/g)].length
  assert.equal(items, 4, '4 条都应发布(无效的回落,不丢弃)')
  for (const n of [16, 17, 18, 19]) {
    assert.ok(pubDateOf(xml, U(n)), `条目 ${n} 应有 pubDate`)
  }
})