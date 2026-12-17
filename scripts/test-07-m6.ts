/**
 * M6 验收:healthcheck-all.ts 子进程输出有界化(2026-12-11 07-task 执行书第六节)。
 * 覆盖执行书验收:「造一个死循环打印的假 scraper,跑 healthcheck-all 确认输出被
 * 截断、有截断标记行、进程正常结束」。
 *
 * 假 scraper 不真死循环(测试要能结束):用 node -e 一次性输出超上限的字节,
 * 等价模拟跑飞 scraper 的无界 stdout;进程正常退出(非被杀),验证「截断+上限」
 * 而非「SIGKILL」语义(执行书拍板:healthcheck 是人工诊断工具,stdout 不是必须
 * 全量驻留的 JSON 本体,可直接截断)。
 *
 * 跑法: cd web2rss && npx tsx --test scripts/test-07-m6.ts
 * (测试内自设 W2RSS_HEALTHCHECK_OUT_MAX_BYTES=1MB,不碰生产 10MB 默认值)
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(import.meta.dirname, '..')
// 1MB 上限(生产 10MB,测试不真跑 10MB);config 常量在 import 时读 env。
process.env.W2RSS_HEALTHCHECK_OUT_MAX_BYTES = String(1024 * 1024)

const { run, HEALTHCHECK_OUT_MAX_BYTES } = await import('./healthcheck-all.js')

test('healthcheck run():stdout 超上限被截断、有截断标记、进程正常结束', async () => {
  assert.equal(HEALTHCHECK_OUT_MAX_BYTES, 1024 * 1024, '测试用 1MB 上限')
  // 真子进程:输出 2MB(超 1MB 上限)后正常退出
  const r = await run('node', ['-e', 'process.stdout.write("x".repeat(2*1024*1024))'], { timeoutMs: 30_000 })
  assert.equal(r.code, 0, '进程应正常结束(截断+上限语义,不杀进程)')
  assert.ok(r.outTruncated, '应发生过截断')
  // 截断后驻留 ≈1MB + 标记行,远小于 2MB 全量
  assert.ok(Buffer.byteLength(r.out) < 1.2 * 1024 * 1024, `驻留应 ≈1MB+标记,实际 ${Buffer.byteLength(r.out)}`)
  assert.ok(r.out.includes('stdout 超限截断'), '输出末尾应有截断标记行')
  assert.ok(r.out.includes('1MB'), '截断标记应写明上限')
})

test('healthcheck run():正常小输出不受影响', async () => {
  const r = await run('node', ['-e', 'process.stdout.write("hello")'], { timeoutMs: 30_000 })
  assert.equal(r.code, 0)
  assert.equal(r.out, 'hello')
  assert.equal(r.outTruncated, false, '未超限不应标记截断')
})

test('healthcheck run():stderr 走尾窗,排障取最后几行', async () => {
  // 输出超尾窗的 stderr(128KB > 64KB 尾窗),验证尾窗语义:尾部保留、驻留有界
  const r = await run('node', ['-e', `process.stderr.write("E".repeat(128*1024));process.stderr.write("TAIL_MARKER")`], { timeoutMs: 30_000 })
  assert.ok(r.err.includes('TAIL_MARKER'), 'stderr 尾部应保留(尾窗语义)')
  assert.ok(Buffer.byteLength(r.err) <= 64 * 1024 + 16, `stderr 驻留应 ≤64KB+少量,实际 ${Buffer.byteLength(r.err)}`)
})

test('healthcheck run():超时仍被 SIGKILL 收尾(原有总闸语义不回归)', async () => {
  // 5s 不退出的进程 + 1s 超时:验证 timeoutMs 的 SIGKILL 路径未被截断改造破坏
  const t0 = Date.now()
  const r = await run('node', ['-e', 'setTimeout(()=>{},60_000)'], { timeoutMs: 1_000 })
  assert.notEqual(r.code, 0, '超时进程应被杀(退出码非 0)')
  assert.ok(Date.now() - t0 < 10_000, '应在超时附近结束,不空等')
})
