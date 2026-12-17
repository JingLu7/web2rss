// 迁移自检(手动跑,2026-12-11 08-task#7 修订,非一次性):
//   npx tsx scripts/migrate-check.ts
// 输出 migrateFromMeta 迁移报告与搜索样例,人工核对迁移幂等;server 启动也会
// 自动跑迁移,本脚本用于人工核对报告。
import { migrateFromMeta, getDb, listSites, categoryTree, listTags, searchSites } from '../src/db.js'

const report = migrateFromMeta()
console.log('migration:', JSON.stringify(report))
const sites = listSites()
console.log('sites in db:', sites.length)
console.log('sample:', JSON.stringify(sites[0], null, 1).slice(0, 500))
console.log('categories:', JSON.stringify(categoryTree()))
console.log('tags:', JSON.stringify(listTags()))
console.log('search "视觉":', searchSites('视觉').map((s) => s.slug).join(', ') || '(none)')
console.log('search "gongkong":', searchSites('gongkong').map((s) => s.slug).join(', ') || '(none)')
const db = getDb()
const runs = db.prepare('SELECT COUNT(*) AS n FROM runs').get()
console.log('runs rows:', JSON.stringify(runs))