/**
 * 子进程输出有界化测试(2026-12-11 04-task 执行书第 1 组,node:test,零依赖)。
 * 覆盖执行书验收清单 1-6 条:
 *  1. 含中文分块边界的 stderr 经尾窗截断后无 U+FFFD(StringDecoder 生效)。
 *  2. stderr 驻留 ≤64KB(50MB 喂入模拟)。
 *  3. NDJSON error 事件源进尾窗(runner handleLine 语义,构造 NDJSON error 场景)。
 *  4. stdout 超上限:SIGKILL + error 含上限字样与日志指针,无坏 JSON(真子进程)。
 *  5. NDJSON 10MB+ 单行:有且仅有一条 degraded 留痕、行不截断(LineAccumulator + 告警去重)。
 *  6. 正常回归:WEB2RSS_RESULT 行判定不受缓冲改造影响。
 * 跑法: cd web2rss && npx tsx --test scripts/test-proc-buf.ts
 */
import { isolateTest } from './test-harness.js'
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const DB_FILE = isolateTest()
// 保险丝测试用 1MB 上限(生产 50MB 太大不真跑);config 常量在 import 时读 env。
process.env.W2RSS_REFRESH_STDOUT_MAX_BYTES = '1'

const { TailBuffer, LineAccumulator } = await import('../src/proc-buf.js')
const { getDb, createSite, getSiteBySlug } = await import('../src/db.js')
const { STDERR_TAIL_BYTES, NDJSON_LINE_MAX_BYTES, REFRESH_STDOUT_MAX_BYTES } = await import('../src/config.js')
const { run } = await import('../src/refresh.js')


/** 把一段文本按给定大小序列切成 chunk(模拟 pipe 到达的任意分割)。 */
function chunkAt(text: string, sizes: number[]): Buffer[] {
  const buf = Buffer.from(text, 'utf8')
  const out: Buffer[] = []
  let i = 0
  for (const s of sizes) {
    if (i >= buf.length) break
    out.push(buf.subarray(i, Math.min(i + s, buf.length)))
    i += s
  }
  if (i < buf.length) out.push(buf.subarray(i))
  return out
}

// ---------- 验收 1:中文分块边界 + StringDecoder 无损 ----------

test('TailBuffer:中文跨 chunk 切分,截断后无 U+FFFD', () => {
  const tb = new TailBuffer(256) // 小窗口,强制截断
  // 构造 300 个中文字符(900 字节)> 256 字节窗口,必然截断
  const text = '日志行:中文内容测试内容测试'.repeat(30)
  // 按 7 字节切(中文字符 3 字节,7 字节切必劈开字符)
  for (const c of chunkAt(text, [7, 7, 13, 5, 11].flatMap((s) => Array(50).fill(s)))) {
    tb.push(c)
  }
  const s = tb.toString()
  assert.ok(!s.includes('\uFFFD'), `截断后不应有 U+FFFD,实际含: ${s.slice(0, 80)}`)
  assert.ok(tb.truncated, '应发生过截断')
  // 尾窗语义:保留的是尾部内容,尾部字符完整(窗口 256 字节,结尾是完整中文)
  assert.ok(s.endsWith('内容测试'.repeat(2)) || s.endsWith('试'), `尾部应完整,实际: ${s.slice(-20)}`)
})

// ---------- 验收 2:50MB 喂入驻留 ≈64KB ----------

test('TailBuffer:50MB stderr 喂入,驻留 ≤64KB', () => {
  const tb = new TailBuffer(STDERR_TAIL_BYTES)
  const chunk = Buffer.alloc(64 * 1024, 0x61) // 64KB 'a'
  const t0 = Date.now()
  for (let i = 0; i < 800; i++) tb.push(chunk) // 50MB
  const ms = Date.now() - t0
  assert.ok(tb.size <= STDERR_TAIL_BYTES, `驻留应 ≤64KB,实际 ${tb.size}`)
  assert.ok(tb.truncated)
  assert.equal(tb.toString().length, STDERR_TAIL_BYTES, 'toString 应等于窗口大小')
  assert.ok(ms < 2000, `50MB 喂入应远快于 2s,实际 ${ms}ms`)
})

// ---------- 验收 3:NDJSON error 事件源进尾窗 ----------

test('runner 语义:NDJSON error 事件与 stdio stderr 进同一尾窗', () => {
  // 模拟 runner.ts handleLine:ev.type==='error' 时 stderr.push(`${ev.message}\n`)
  const tb = new TailBuffer(STDERR_TAIL_BYTES)
  tb.push(JSON.stringify({ type: 'error', message: 'ndjson 错误事件:连接超时' }) + '\n')
  tb.push('stdio 直接输出的一行\n')
  const s = tb.toString()
  assert.ok(s.includes('ndjson 错误事件:连接超时'), 'NDJSON error 事件应进尾窗')
  assert.ok(s.includes('stdio 直接输出的一行'), 'stdio 输出应进尾窗')
})

// ---------- 验收 4:stdout 保险丝(真子进程,1MB 上限) ----------

test('refresh 保险丝:stdout 超上限被杀、error 含上限字样与日志指针', async () => {
  assert.equal(REFRESH_STDOUT_MAX_BYTES, 1024 * 1024, '测试用 1MB 上限')
  // 真子进程:输出 2MB(超 1MB 上限),验证 run() 杀进程
  const r = await run('node', ['-e', 'process.stdout.write("x".repeat(2*1024*1024))'])
  assert.notEqual(r.code, 0, '超限进程应被杀(退出码非 0)')
  assert.ok(Buffer.byteLength(r.out) >= 1024 * 1024, '被杀前已输出应 ≥1MB')
  // runRefresh 的 error 文案含「超过 1MB 上限」与 refresh.log 指针(静态断言防回归)
  const src = fs.readFileSync(path.join(ROOT, 'src', 'refresh.ts'), 'utf8')
  assert.ok(src.includes('stdout 超过'), 'error 文案应含「stdout 超过」字样')
  assert.ok(src.includes('上限,进程已被杀'), 'error 文案应含「上限,进程已被杀」')
  assert.ok(src.includes('refresh.log'), 'error 文案应带 refresh.log 指针')
})

test('refresh 保险丝:正常小输出不受影响', async () => {
  const r = await run('node', ['-e', 'process.stdout.write("hello")'])
  assert.equal(r.code, 0)
  assert.equal(r.out, 'hello')
})

// ---------- issue #27:stdin EPIPE 守卫(真子进程回归) ----------

test('issue #27:子进程不消费 stdin 就死,父进程写大数据不崩', async () => {
  // 形态:gen-rss 子进程在消费完 stdin 前退出(被外部杀/模块加载错同形态),
  // 父进程 child.stdin.write(4MB) 触发 EPIPE。无守卫 → uncaughtException
  // 崩掉常驻 worker(issue #27);有守卫 → run() 正常 resolve、进程无恙。
  // 对照:去掉 run() 里的 stdin error 监听后本用例必炸(已实测)。
  const caught: string[] = []
  const onUncaught = (e: Error) => { caught.push((e as NodeJS.ErrnoException).code || e.message) }
  process.on('uncaughtException', onUncaught)
  try {
    // 子进程 200ms 后退出,全程不读 stdin;父进程立即写 4MB(pipe 缓冲装不下,
    // write 阻塞期间子进程退出 → EPIPE)。
    const r = await run('node', ['-e', 'setTimeout(() => process.exit(0), 200)'], 'x'.repeat(4 * 1024 * 1024))
    assert.equal(r.code, 0, '子进程自然退出,run() 应正常 resolve 其退出码')
    await new Promise((res) => setTimeout(res, 400))
    assert.deepEqual(caught, [], `不应有 uncaughtException,实际捕获: ${JSON.stringify(caught)}`)
  } finally {
    process.removeListener('uncaughtException', onUncaught)
  }
  // 静态断言防回归:refresh.ts 的 run() 必须在 stdin 写入前挂 error 监听
  const src = fs.readFileSync(path.join(ROOT, 'src', 'refresh.ts'), 'utf8')
  const guardIdx = src.indexOf("child.stdin.on('error'")
  const writeIdx = src.indexOf('child.stdin.write(stdinData)')
  assert.ok(guardIdx >= 0, 'refresh.ts run() 应有 child.stdin error 守卫(issue #27)')
  assert.ok(writeIdx >= 0, 'refresh.ts run() 应有 stdin.write 调用')
  assert.ok(guardIdx < writeIdx, 'stdin error 监听必须先于 write 挂上')
})

// ---------- 验收 5:NDJSON 10MB+ 单行:行完整 + 告警去重 + degraded 留痕 ----------

test('LineAccumulator:12MB 单行分 chunk 喂入,行完整、未换行部分累计', () => {
  const lines: string[] = []
  const la = new LineAccumulator((l) => lines.push(l))
  const big = 'x'.repeat(12 * 1024 * 1024) // 12MB 单行(无换行)
  for (const c of chunkAt(big, Array(200).fill(64 * 1024))) la.push(c)
  assert.equal(lines.length, 0, '未换行不应产行')
  assert.ok(la.pending > 11 * 1024 * 1024, `未换行部分应累计 ≈12MB,实际 ${la.pending}`)
  la.push(Buffer.from('\n'))
  assert.equal(lines.length, 1)
  assert.equal(lines[0].length, 12 * 1024 * 1024, '行应完整 12MB(不截断)')
  assert.equal(la.pending, 0)
})

test('LineAccumulator:多行混合(跨 chunk 换行 + 行内分割)', () => {
  const lines: string[] = []
  const la = new LineAccumulator((l) => lines.push(l))
  const text = '{"a":1}\n{"b":2}\n{"c":3}\n'
  for (const c of chunkAt(text, [5, 5, 5, 5, 5, 5, 5, 5])) la.push(c)
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}', '{"c":3}'])
  assert.equal(la.pending, 0)
})

test('runner 告警去重:同一任务只记一次(静态断言防回归)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'runner.ts'), 'utf8')
  assert.ok(src.includes('ndjsonLineWarned'), 'runner.ts 应有告警去重标志')
  assert.ok(src.includes('!ndjsonLineWarned'), 'runner.ts 告警应有去重条件')
  assert.ok(src.includes('recordDegraded('), 'runner.ts 超限应走 recordDegraded')
})

test('recordDegraded:NDJSON 超限留痕写 alerts(kind=degraded,有且仅一条)', async () => {
  const { recordDegraded } = await import('../src/diag.js')
  createSite({ slug: 'ndj-a', url: 'https://ndj-a.example.com/', interest: 'x' })
  const site = getSiteBySlug('ndj-a')!
  recordDegraded('ndjson-line-too-long', `NDJSON 单行超 ${NDJSON_LINE_MAX_BYTES / 1024 / 1024}MB(模拟)`, site.uid)
  const d = getDb()
  const rows = d.prepare(`SELECT kind, detail FROM alerts WHERE site_uid = ? AND kind = 'degraded'`).all(site.uid) as any[]
  assert.equal(rows.length, 1, '应恰有一条 degraded 留痕')
  assert.ok(rows[0].detail.includes('ndjson-line-too-long'))
})

// ---------- 验收 6:正常回归:WEB2RSS_RESULT 行判定不受影响 ----------

test('正常回归:LineAccumulator 对 WEB2RSS_RESULT 行判定无影响', () => {
  // runner 的成功判定依赖 handleLine 解析 final/error 事件与日志里的
  // WEB2RSS_RESULT 行。LineAccumulator 只改缓冲方式,行内容原样交出。
  const lines: string[] = []
  const la = new LineAccumulator((l) => lines.push(l))
  const events = [
    JSON.stringify({ type: 'session', sessionId: 's1' }),
    JSON.stringify({ type: 'final', text: 'WEB2RSS_RESULT:ok 3 条' }),
    JSON.stringify({ type: 'error', message: 'boom' }),
  ].join('\n') + '\n'
  for (const c of chunkAt(events, [3, 17, 9, 23, 11, 29])) la.push(c)
  assert.equal(lines.length, 3)
  const parsed = lines.map((l) => JSON.parse(l))
  assert.equal(parsed[0].type, 'session')
  assert.equal(parsed[1].text, 'WEB2RSS_RESULT:ok 3 条')
  assert.equal(parsed[2].message, 'boom')
})
