/**
 * feed 健康巡检验收(2026-12-18 issue #8 信源质量)。
 * 覆盖 issue 验收标准:
 *  1. 可识别并定位无可用 RSS 的站点(ready 缺 rss.xml / XML 损坏 → feed_missing 告警,
 *     恢复后自动解除);
 *  2. 内容异常可追踪:50→1 骤减(feed_drop)、栏目漂移(feed_drift)、长期无更新
 *     (feed_stale,阈值按 interval_minutes 派生);
 *  3. 合法低频站不被强制停用(阈值放宽,不告);正常恢复后告警可解除(自动闭环)。
 *
 * 测试方式对齐 issue 建议:
 *  - ① 副本构造 ready 缺 RSS、旧 RSS 存在且本次失败、正常恢复三种情形,核对告警;
 *  - ② 固定样例模拟 50→1 条、相同链接连续多轮、来源栏目变化、合法低频站,
 *    验证阈值、去重与恢复;
 *  - ③ 部署机核对(两站文件/数据库/日志)属运行环境操作,不在单测内做(红线:
 *    不访问外部站点/不碰真实库;生产 DB 只读调研已另行完成)。
 *
 * 跑法: cd web2rss && W2RSS_DB_FILE=/tmp/w2rss-feed-health.db npx tsx --test scripts/test-feed-health.ts
 * (临时库 + 生产 sites/ 下 test-* 前缀临时目录,after 清理,不碰真实站点)
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const DB_FILE = process.env.W2RSS_DB_FILE || '/tmp/w2rss-feed-health-test.db'
for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
  try { fs.unlinkSync(f) } catch { /* 首次 */ }
}
process.env.W2RSS_DB_FILE = DB_FILE

const { createSite, getDb } = await import('../src/db.js')
const { sweepFeedHealth, listOpenAlerts } = await import('../src/scheduler.js')
const {
  checkWellFormed, checkXml, checkRssXml, unescapeXml, feedStats, compareFeedStats,
  staleHoursOf, isFeedDrop, isFeedDrift, feedStaleThresholdHours, readFeedStats, FEED_STATS_FILE,
} = await import('../lib/feedcheck.ts')

// 临时 sites 目录:sweepFeedHealth 读 ROOT/sites/<slug>/(ROOT 是 config.ts 硬编码
// 项目根,不能换)。测试站用 test-fh-* 前缀造临时目录,after 清理,不碰真实站。
// sweepFeedHealth 排除 demo*/test-cat-flow,test-fh-* 不在排除名单内,会被扫到。
const SITES_TMP = path.join(ROOT, 'sites')
const created: string[] = []

function mkSite(slug: string, opts: { intervalMinutes?: number } = {}): string {
  const s = createSite({ slug, url: `https://${slug}.example.com/`, interest: 'x' })
  const d = getDb()
  // sweepFeedHealth 只扫 status='ready'(与生产语义一致:ready 站才会产出 rss.xml)
  d.prepare(`UPDATE sites SET status = 'ready', interval_minutes = ? WHERE slug = ?`)
    .run(opts.intervalMinutes ?? 720, slug)
  const dir = path.join(SITES_TMP, slug)
  fs.mkdirSync(dir, { recursive: true })
  created.push(slug)
  return s.uid
}

function writeRss(slug: string, items: { title?: string; url?: string; pubDate?: string; source?: string }[]): void {
  const rssPath = path.join(SITES_TMP, slug, 'rss.xml')
  fs.mkdirSync(path.dirname(rssPath), { recursive: true })
  const itemXml = items.map((it, i) => {
    const url = it.url ?? `https://${slug}.example.com/a${i}`
    const parts = [
      `      <title>${it.title ?? `item ${i}`}</title>`,
      `      <link>${url}</link>`,
      `      <pubDate>${it.pubDate ?? new Date().toUTCString()}</pubDate>`,
      it.source ? `      <source>${it.source}</source>` : '',
    ].filter(Boolean)
    return `    <item>\n${parts.join('\n')}\n    </item>`
  }).join('\n')
  fs.writeFileSync(rssPath,
    `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0">\n  <channel>\n    <title>${slug}</title>\n    <link>https://${slug}.example.com/</link>\n    <description>x</description>\n${itemXml}\n  </channel>\n</rss>\n`)
}

function readStats(slug: string): any | null {
  return readFeedStats(path.join(SITES_TMP, slug))
}

function openAlerts(uid: string, kind: string): number {
  const d = getDb()
  const r = d.prepare(`SELECT COUNT(*) AS n FROM alerts WHERE site_uid = ? AND kind = ? AND resolved = 0`).get(uid, kind) as { n: number }
  return Number(r.n)
}

before(() => {
  // 启动前兜底清扫:按 test-fh-* 前缀删本测试可能残留的目录(不依赖 created 列表——
  // before 在 mkSite 之前跑,created 此时为空;若上次运行中途失败/进程被杀,after
  // 没跑完,残留目录会进生产 sites/)。只删 test-fh-* 前缀,绝不碰真实站点。
  for (const name of fs.readdirSync(SITES_TMP)) {
    if (!name.startsWith('test-fh-')) continue
    try { fs.rmSync(path.join(SITES_TMP, name), { recursive: true, force: true }) } catch { /* 已清 */ }
  }
  for (const slug of created) {
    try { fs.rmSync(path.join(SITES_TMP, slug), { recursive: true, force: true }) } catch { /* 已清 */ }
  }
})

after(() => {
  for (const slug of created) {
    try { fs.rmSync(path.join(SITES_TMP, slug), { recursive: true, force: true }) } catch { /* 已清 */ }
  }
  // 收尾兜底:同样按前缀清扫,双保险
  for (const name of fs.readdirSync(SITES_TMP)) {
    if (!name.startsWith('test-fh-')) continue
    try { fs.rmSync(path.join(SITES_TMP, name), { recursive: true, force: true }) } catch { /* 已清 */ }
  }
  for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
    try { fs.unlinkSync(f) } catch { /* ignore */ }
  }
})

// ================= lib/feedcheck 纯函数 =================

test('feedStats:条目/链接/最近时间/来源确定性统计', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>t</title><lastBuildDate>Tue, 16 Dec 2026 10:00:00 GMT</lastBuildDate>
<item><title>a</title><link>https://e.com/2</link><pubDate>Tue, 16 Dec 2026 09:00:00 GMT</pubDate><source>源A</source></item>
<item><title>b</title><link>https://e.com/1</link><pubDate>Mon, 15 Dec 2026 08:00:00 GMT</pubDate><source>源B</source></item>
<item><title>c</title><link>ftp://bad/3</link></item>
</channel></rss>`
  const s = feedStats(xml, '2026-12-18T00:00:00.000Z')
  assert.equal(s.items, 3)
  assert.equal(s.validLinks, 2, 'ftp 链接不计入有效链接')
  assert.deepEqual(s.links, ['https://e.com/1', 'https://e.com/2'], '链接去重升序')
  assert.equal(s.latestPubDate, '2026-12-16T09:00:00.000Z', '最近文章时间取最大 pubDate')
  assert.equal(s.lastBuildDate, '2026-12-16T10:00:00.000Z')
  assert.deepEqual(s.sources, ['源A', '源B'], '来源去重排序')
})

test('feedStats:CD与实体反转义、无 pubDate 站 latestPubDate=null', () => {
  const xml = `<rss version="2.0"><channel>
<item><title>a</title><link>https://e.com/x?a=1&amp;b=2</link><source><![CDATA[源A]]></source></item>
<item><title>b</title><link>https://e.com/y</link></item>
</channel></rss>`
  const s = feedStats(xml)
  assert.deepEqual(s.links, ['https://e.com/x?a=1&b=2', 'https://e.com/y'], '&amp; 反转义后才是真实链接')
  assert.deepEqual(s.sources, ['源A'], 'CDATA 剥壳')
  assert.equal(s.latestPubDate, null, '无 pubDate 不编造时间')
})

test('compareFeedStats:prev=null 不判变化;正常比较新增/丢失/来源差', () => {
  const base = { at: '2026-12-18T00:00:00.000Z', items: 2, validLinks: 2, links: ['https://e.com/1', 'https://e.com/2'], latestPubDate: null, lastBuildDate: null, sources: ['A'] }
  const now = { ...base, items: 3, validLinks: 3, links: ['https://e.com/1', 'https://e.com/2', 'https://e.com/3'], sources: ['A', 'B'] }
  const c0 = compareFeedStats(null, now)
  assert.equal(c0.itemsDeltaRatio, null, '无基线不判变化比')
  assert.equal(c0.newLinks, 3, '无基线新增 = 全部链接')
  assert.equal(c0.sourcesChanged, false, '无基线不判漂移')
  const c1 = compareFeedStats(base, now)
  assert.equal(c1.newLinks, 1)
  assert.equal(c1.lostLinks, 0)
  assert.equal(c1.itemsDeltaRatio, 0.5)
  assert.equal(c1.sourcesChanged, true)
  assert.deepEqual(c1.addedSources, ['B'])
  assert.deepEqual(c1.removedSources, [])
})

test('isFeedDrop:比例+绝对量双条件,小站波动不误报', () => {
  const mk = (items: number, sources: string[] = ['A']) => ({ at: 'x', items, validLinks: items, links: [], latestPubDate: null, lastBuildDate: null, sources })
  assert.equal(isFeedDrop(mk(50), mk(1), 0.5, 5), true, '50→1 是骤减')
  assert.equal(isFeedDrop(mk(50), mk(30), 0.5, 5), false, '30 ≥ 50×0.5 不算骤减')
  assert.equal(isFeedDrop(mk(50), mk(10), 0.5, 5), true, '50→10:10 < 25 且减幅 40 ≥ 5,是骤减')
  assert.equal(isFeedDrop(mk(3), mk(1), 0.5, 5), false, '3→1 比例 0.67 不过半、减幅 2 < 5,双条件都不过')
  assert.equal(isFeedDrop(null, mk(1), 0.5, 5), false, '无基线不判骤减')
  assert.equal(isFeedDrop(mk(0), mk(0), 0.5, 5), false, '基线 0 条不判')
})

test('isFeedDrift:双方都有来源才判;单边为空不判', () => {
  const mk = (sources: string[]) => ({ at: 'x', items: 1, validLinks: 1, links: [], latestPubDate: null, lastBuildDate: null, sources })
  // 阈值 ratio=0.5(与 config 默认一致);差异数 = 新增+消失,需 ≥ 基线来源数×0.5
  const drift = (b: string[], n: string[]) => isFeedDrift(mk(b), mk(n), 0.5)
  assert.equal(drift(['A'], ['A', 'B']), true, '新增来源 = 漂移(单一来源站换栏目,1 ≥ 1×0.5)')
  assert.equal(drift(['A', 'B'], ['A']), true, '来源消失 = 漂移')
  assert.equal(drift(['A'], ['A']), false, '来源不变')
  assert.equal(drift([], ['A']), false, '基线无来源不判(老格式 feed)')
  assert.equal(drift(['A'], []), false, '本次无来源不判')
  assert.equal(isFeedDrift(null, mk(['A']), 0.5), false, '无基线不判')
})

test('isFeedDrift:多来源波动站不告(占比阈值防常态误报),整体换栏目才告', () => {
  const mk = (sources: string[]) => ({ at: 'x', items: 1, validLinks: 1, links: [], latestPubDate: null, lastBuildDate: null, sources })
  const drift = (b: string[], n: string[]) => isFeedDrift(mk(b), mk(n), 0.5)
  // 多来源站(csdn 36 来源类)少量来源随抓取波动变化:不告
  const big = Array.from({ length: 36 }, (_, i) => `源${i}`)
  const bigFlux = [...big.slice(0, 33), '新A', '新B', '新C'] // 换 3 个(< 36×0.5=18)
  assert.equal(drift(big, bigFlux), false, '多来源站波动换 3 个不告(防常态误报)')
  // 大来源站换掉一半以上:告(真改版)
  const bigRevamp = [...big.slice(0, 18), ...Array.from({ length: 18 }, (_, i) => `新${i}`)]
  assert.equal(drift(big, bigRevamp), true, '多来源站换掉一半 = 栏目改版,告')
  // 小来源站(3 个)换 1 个:告(changed=2 ≥ 3×0.5=1.5)
  assert.equal(drift(['A', 'B', 'C'], ['A', 'B', 'D']), true, '小来源站换 1 个 = 漂移')
  // 阈值可调:ratio 抬高后小变化不告
  assert.equal(isFeedDrift(mk(['A', 'B', 'C']), mk(['A', 'B', 'D']), 0.9), false, 'ratio=0.9 时换 1 个不告')
})

test('staleHoursOf:无日期返 null(不武断),有日期算小时差', () => {
  const now = Date.parse('2026-12-18T00:00:00.000Z')
  const mk = (latest: string | null) => ({ at: 'x', items: 1, validLinks: 1, links: [], latestPubDate: latest, lastBuildDate: null, sources: [] })
  assert.equal(staleHoursOf(mk(null), now), null, '无 pubDate 无法判定')
  assert.equal(staleHoursOf(mk('2026-12-17T00:00:00.000Z'), now), 24)
})

test('feedStaleThresholdHours:按 interval 派生,低频站阈值放宽', () => {
  assert.equal(feedStaleThresholdHours(720, 4, 24), 48, '12h 间隔 ×4 = 48h')
  assert.equal(feedStaleThresholdHours(1440, 4, 24), 96, '24h 间隔 ×4 = 96h(低频站放宽)')
  assert.equal(feedStaleThresholdHours(60, 4, 24), 24, '1h 间隔 ×4 = 4h,但不低于下限 24h')
})

test('checkRssXml:良构 + RSS 2.0;unescapeXml 实体还原', () => {
  assert.equal(checkRssXml('<rss version="2.0"><channel><item>a</item></channel></rss>'), null)
  assert.match(checkRssXml('<rss version="1.0"><channel/></rss>') ?? '', /RSS 2\.0/)
  assert.match(checkRssXml('<rss version="2.0"><channel><item></rss>') ?? '', /未闭合|不配对/)
  assert.equal(unescapeXml('a &amp; b &lt;c&gt;'), 'a & b <c>')
  assert.match(checkWellFormed('<a><b></a>') ?? '', /标签不配对|未闭合/, '标签不配对应报错(原断言是同义反复,恒真)')
})

// ================= sweepFeedHealth 集成 =================

test('ready 站缺 rss.xml → feed_missing 告警;恢复后自动解除', () => {
  const uid = mkSite('test-fh-missing')
  // 第一层:ready 但无 rss.xml → feed_missing(明确诊断)
  sweepFeedHealth()
  assert.equal(openAlerts(uid, 'feed_missing'), 1, '缺 rss.xml 应告 feed_missing')
  assert.equal(openAlerts(uid, 'feed_drop'), 0, '缺文件不产生骤减告警')
  // 去重:再扫一轮不重复记
  sweepFeedHealth()
  assert.equal(openAlerts(uid, 'feed_missing'), 1, '同站同 kind 未解决不重复记')
  // 恢复:文件出现且良构 → 告警自动解除
  writeRss('test-fh-missing', [{ url: 'https://test-fh-missing.example.com/1' }])
  sweepFeedHealth()
  assert.equal(openAlerts(uid, 'feed_missing'), 0, 'rss.xml 恢复后告警自动解除')
})

test('ready 站 rss.xml 严重格式错误 → feed_missing;修复后解除', () => {
  const uid = mkSite('test-fh-broken')
  fs.writeFileSync(path.join(SITES_TMP, 'test-fh-broken', 'rss.xml'), '<?xml version="1.0"?>\n<rss version="2.0"><channel><item>oops</rss>')
  sweepFeedHealth()
  assert.equal(openAlerts(uid, 'feed_missing'), 1, 'XML 损坏按无可用 RSS 诊断')
  writeRss('test-fh-broken', [{ url: 'https://test-fh-broken.example.com/1' }])
  sweepFeedHealth()
  assert.equal(openAlerts(uid, 'feed_missing'), 0, '修复后自动解除')
})

test('50→1 骤减 → feed_drop 告警;连续多轮不误报;恢复后解除', () => {
  const uid = mkSite('test-fh-drop')
  // 基线:50 条(首次扫锚定基线,不告)
  writeRss('test-fh-drop', Array.from({ length: 50 }, (_, i) => ({ url: `https://test-fh-drop.example.com/${i}` })))
  sweepFeedHealth()
  assert.equal(openAlerts(uid, 'feed_drop'), 0, '首扫锚基线,不告骤减')
  assert.ok(readStats('test-fh-drop'), '基线应落盘')
  // 骤减:1 条 → feed_drop
  writeRss('test-fh-drop', [{ url: 'https://test-fh-drop.example.com/0' }])
  sweepFeedHealth()
  assert.equal(openAlerts(uid, 'feed_drop'), 1, '50→1 应告骤减')
  // 骤减持续(同一文件再扫):不重复告,也不解除(基线保持不动,对照旧基线仍骤减)
  sweepFeedHealth()
  assert.equal(openAlerts(uid, 'feed_drop'), 1, '骤减持续时去重')
  // 骤减告警开着时,文件再次变化(仍是 1 条):基线不重锚,告警不自我解除
  writeRss('test-fh-drop', [{ url: 'https://test-fh-drop.example.com/0' }])
  sweepFeedHealth()
  assert.equal(openAlerts(uid, 'feed_drop'), 1, '内容未恢复时告警不解除')
  // 恢复:回到 50 条 → 骤减告警自动解除
  writeRss('test-fh-drop', Array.from({ length: 50 }, (_, i) => ({ url: `https://test-fh-drop.example.com/${i}` })))
  sweepFeedHealth()
  assert.equal(openAlerts(uid, 'feed_drop'), 0, '内容恢复后骤减告警自动解除')
})

test('小站正常波动(3→1)不误报骤减', () => {
  const uid = mkSite('test-fh-small')
  writeRss('test-fh-small', Array.from({ length: 3 }, (_, i) => ({ url: `https://test-fh-small.example.com/${i}` })))
  sweepFeedHealth()
  writeRss('test-fh-small', [{ url: 'https://test-fh-small.example.com/0' }])
  sweepFeedHealth()
  assert.equal(openAlerts(uid, 'feed_drop'), 0, '3→1 双条件都不过,不告')
})

test('相同链接连续多轮 → 无骤减/漂移告警(稳定基线)', () => {
  const uid = mkSite('test-fh-stable')
  const items = Array.from({ length: 20 }, (_, i) => ({ url: `https://test-fh-stable.example.com/${i}`, source: '固定源' }))
  writeRss('test-fh-stable', items)
  for (let round = 0; round < 3; round++) {
    sweepFeedHealth()
    assert.equal(openAlerts(uid, 'feed_drop'), 0, `第 ${round + 1} 轮:内容不变不告骤减`)
    assert.equal(openAlerts(uid, 'feed_drift'), 0, `第 ${round + 1} 轮:来源不变不告漂移`)
  }
  // 基线在稳定内容上持续重锚(语义=最近一次无告警状态)
  const st = readStats('test-fh-stable')
  assert.equal(st.items, 20)
})

test('来源栏目变化 → feed_drift 告警;恢复后解除', () => {
  const uid = mkSite('test-fh-drift')
  writeRss('test-fh-drift', Array.from({ length: 10 }, (_, i) => ({ url: `https://test-fh-drift.example.com/${i}`, source: '科技' })))
  sweepFeedHealth()
  assert.equal(openAlerts(uid, 'feed_drift'), 0, '首扫锚基线')
  // 栏目变化:来源从「科技」变「财经」
  writeRss('test-fh-drift', Array.from({ length: 10 }, (_, i) => ({ url: `https://test-fh-drift.example.com/${i}`, source: '财经' })))
  sweepFeedHealth()
  assert.equal(openAlerts(uid, 'feed_drift'), 1, '来源变化应告漂移')
  // 恢复:来源回到「科技」→ 解除
  writeRss('test-fh-drift', Array.from({ length: 10 }, (_, i) => ({ url: `https://test-fh-drift.example.com/${i}`, source: '科技' })))
  sweepFeedHealth()
  assert.equal(openAlerts(uid, 'feed_drift'), 0, '来源稳定后漂移告警自动解除')
})

test('来源基线为空(老格式 feed)不判漂移', () => {
  const uid = mkSite('test-fh-nosrc')
  writeRss('test-fh-nosrc', Array.from({ length: 10 }, (_, i) => ({ url: `https://test-fh-nosrc.example.com/${i}` })))
  sweepFeedHealth()
  writeRss('test-fh-nosrc', Array.from({ length: 10 }, (_, i) => ({ url: `https://test-fh-nosrc.example.com/${i}`, source: '新源' })))
  sweepFeedHealth()
  assert.equal(openAlerts(uid, 'feed_drift'), 0, '基线无来源不判漂移')
})

test('多来源波动站(真实形态)少量来源变化不告漂移,整体换栏目才告', () => {
  // 复现 finding 指出的真实形态:csdn/gitee/juejin 类多来源站,来源是每篇文章的
  // 作者/渠道名,逐轮抓取波动。旧判据「任意差异即漂移」会让这类站常态误报、
  // 长期压着基线不重锚;双条件阈值下少量波动不告,整体换栏目才告。
  const uid = mkSite('test-fh-volatile')
  const base = Array.from({ length: 36 }, (_, i) => `作者${i}`)
  const mkItems = (sources: string[]) =>
    sources.map((source, i) => ({ url: `https://test-fh-volatile.example.com/${i}`, source }))
  writeRss('test-fh-volatile', mkItems(base))
  sweepFeedHealth()
  assert.equal(openAlerts(uid, 'feed_drift'), 0, '首扫锚基线')
  // 波动:36 个来源里换 3 个(< 36×0.5=18),真实抓取波动量级 → 不告
  const flux = [...base.slice(0, 33), '新甲', '新乙', '新丙']
  writeRss('test-fh-volatile', mkItems(flux))
  sweepFeedHealth()
  assert.equal(openAlerts(uid, 'feed_drift'), 0, '多来源站波动换 3 个不告(防常态误报)')
  // 再波动一轮仍不告,且基线在波动期间持续重锚(不再被压住)
  writeRss('test-fh-volatile', mkItems([...base.slice(2, 36), '新丁', '新戊', '新己']))
  sweepFeedHealth()
  assert.equal(openAlerts(uid, 'feed_drift'), 0, '持续波动仍不告')
  // 真改版:换掉一半以上来源 → 告
  const revamp = [...base.slice(0, 18), ...Array.from({ length: 18 }, (_, i) => `改版源${i}`)]
  writeRss('test-fh-volatile', mkItems(revamp))
  sweepFeedHealth()
  assert.equal(openAlerts(uid, 'feed_drift'), 1, '换掉一半来源 = 栏目改版,告漂移')
})

test('合法低频站(24h 间隔)长期无更新不告;高频站超阈告 stale', () => {
  const lowUid = mkSite('test-fh-lowspeed', { intervalMinutes: 1440 }) // 24h 间隔 → 阈值 96h
  const oldDate = new Date(Date.now() - 60 * 3600_000).toUTCString() // 60h 前
  writeRss('test-fh-lowspeed', [{ url: 'https://test-fh-lowspeed.example.com/1', pubDate: oldDate }])
  sweepFeedHealth()
  assert.equal(openAlerts(lowUid, 'feed_stale'), 0, '60h < 96h(低频站阈值放宽),不告')

  const highUid = mkSite('test-fh-highspeed', { intervalMinutes: 60 }) // 1h 间隔 → 阈值 24h
  writeRss('test-fh-highspeed', [{ url: 'https://test-fh-highspeed.example.com/1', pubDate: oldDate }])
  sweepFeedHealth()
  assert.equal(openAlerts(highUid, 'feed_stale'), 1, '60h > 24h(高频站),应告 stale')
  // 恢复更新 → 解除
  writeRss('test-fh-highspeed', [{ url: 'https://test-fh-highspeed.example.com/1', pubDate: new Date().toUTCString() }])
  sweepFeedHealth()
  assert.equal(openAlerts(highUid, 'feed_stale'), 0, '恢复更新后 stale 告警自动解除')
})

test('无 pubDate 的站不判 stale(无法判定不武断)', () => {
  const uid = mkSite('test-fh-nodate', { intervalMinutes: 60 })
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0"><channel><title>x</title>
    <item><title>a</title><link>https://test-fh-nodate.example.com/1</link></item>
  </channel></rss>`
  fs.writeFileSync(path.join(SITES_TMP, 'test-fh-nodate', 'rss.xml'), xml)
  sweepFeedHealth()
  assert.equal(openAlerts(uid, 'feed_stale'), 0, '无日期不告 stale')
})

test('骤减告警持续期间基线不重锚(对照旧基线判,恢复即解除)', () => {
  const uid = mkSite('test-fh-hold')
  writeRss('test-fh-hold', Array.from({ length: 50 }, (_, i) => ({ url: `https://test-fh-hold.example.com/${i}` })))
  sweepFeedHealth()
  const baseItems = readStats('test-fh-hold')!.items
  assert.equal(baseItems, 50)
  // 骤减发生:基线保持 50,告警开
  writeRss('test-fh-hold', Array.from({ length: 2 }, (_, i) => ({ url: `https://test-fh-hold.example.com/keep${i}` })))
  sweepFeedHealth()
  assert.equal(openAlerts(uid, 'feed_drop'), 1)
  assert.equal(readStats('test-fh-hold')!.items, 50, '骤减期间基线保持不动(对照旧基线)')
  // 部分恢复(25 条,不再满足骤减判据):告警解除,基线重锚到 25
  writeRss('test-fh-hold', Array.from({ length: 25 }, (_, i) => ({ url: `https://test-fh-hold.example.com/p${i}` })))
  sweepFeedHealth()
  assert.equal(openAlerts(uid, 'feed_drop'), 0, '部分恢复到不再满足判据即解除')
  assert.equal(readStats('test-fh-hold')!.items, 25, '解除后基线重锚到新状态')
})

test('listOpenAlerts 可见新告警 kind(API/前端红点口径)', () => {
  const uid = mkSite('test-fh-api')
  sweepFeedHealth() // 缺 rss.xml
  assert.equal(openAlerts(uid, 'feed_missing'), 1)
  const all = listOpenAlerts(200)
  assert.ok(all.some((a) => a.siteUid === uid && a.kind === 'feed_missing'), '告警应出现在 listOpenAlerts')
})
