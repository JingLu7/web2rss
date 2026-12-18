/**
 * 欠全文生产库 dry-run 对照(13-task 执行书三节步骤 3 验收的遗留用例)。
 *
 * ⚠ 不属默认测试集(issue #2 测试隔离):本用例**只读**真实生产库
 * ROOT/web2rss.db 与真实 sites/ 目录,对生产数据形态做对照断言(gasgoo
 * 欠全文、arxivcv/d1ev/circuitnet/siemens 达标、mvision/semiinsights 缺失)。
 * 生产数据会随时间变化,断言可能过期;干净检出(无生产库)时本用例失败
 * 属预期。跑法(显式选择,不进 CI):
 *   npx tsx --test scripts/test-backfill-prod-dryrun.ts
 * 副作用:只读,无写路径;不访问外部站点。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')

test('dry-run:生产库只读扫描,欠全文候选只有 gasgoo(mvision/semiinsights 因 -1 跳过)', async () => {
  // 用独立只读连接扫生产库,不进任何写路径。
  const { DatabaseSync } = await import('node:sqlite')
  const prodDb = new DatabaseSync(path.join(ROOT, 'web2rss.db'), { readOnly: true })
  // countFulltextItems 读 SITES_DIR(生产默认 ROOT/sites):不 import src 模块,
  // 就地用同款判据(数 <content:encoded> 开标签),避免把测试进程 env 带偏。
  const countFulltext = (slug: string): number => {
    try {
      const xml = fs.readFileSync(path.join(ROOT, 'sites', slug, 'rss.xml'), 'utf8')
      return xml.split('<content:encoded>').length - 1
    } catch {
      return -1
    }
  }
  try {
    const rows = prodDb.prepare(`
      SELECT slug FROM sites
      WHERE status = 'ready' AND slug NOT LIKE 'demo%' AND slug != 'test-cat-flow'
    `).all() as { slug: string }[]
    const short: string[] = []
    const missing: string[] = []
    for (const { slug } of rows) {
      const n = countFulltext(slug)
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
