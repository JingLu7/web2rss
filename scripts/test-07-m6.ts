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
 * 2026-12-25 issue #26 追加:run() 的 stdinData 通道与 gen-rss 失败判定
 * (修前 run() 不写 stdin 也不 end → gen-rss 等 'end' 永不触发必挂 60s 超时;
 * 失败判定 includes('') 恒真使条件恒假,失败被静默吞掉,校验旧 rss.xml 报 ok
 * 是假阳性)。测试全部本地假子进程,零外部站点。
 *
 * 跑法: cd web2rss && npx tsx --test scripts/test-07-m6.ts
 * (测试内自设 W2RSS_HEALTHCHECK_OUT_MAX_BYTES=1MB,不碰生产 10MB 默认值)
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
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

// ---------- issue #26:gen-rss stdin 通道与失败判定 ----------

const HC26_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'w2rss-hc26-'))

test('issue #26:run() 的 stdinData 完整喂入等 stdin end 的子进程(修前必挂到超时)', async () => {
  // 假 gen-rss:与 scripts/gen-rss.ts 同款「等 stdin end 才开始干活」形态。
  // 旧版 run() 不写 stdin 也不 end → 子进程永不退出 → 必挂到超时被 SIGKILL。
  // 修后 stdinData 传入 → 子进程收到完整输入、正常退出。
  const fake = path.join(HC26_TMP, 'fake-gen-rss.mjs')
  fs.writeFileSync(fake, `
    let buf = ''
    process.stdin.on('data', (d) => (buf += d))
    process.stdin.on('end', () => {
      const entries = JSON.parse(buf)
      process.stdout.write(JSON.stringify({ count: entries.length }))
    })
  `)
  const entries = Array.from({ length: 6 }, (_, i) => ({ title: `t${i}`, url: `https://x.example.com/${i}` }))
  const t0 = Date.now()
  const r = await run('node', [fake], { timeoutMs: 15_000, stdinData: JSON.stringify(entries) })
  const elapsed = Date.now() - t0
  assert.equal(r.code, 0, '子进程应正常退出(修前这里必挂到 15s 超时)')
  assert.ok(elapsed < 10_000, `应立即完成而非挂到超时(实际 ${elapsed}ms)`)
  assert.equal(JSON.parse(r.out).count, 6, 'stdin 应被完整喂入(6 条)')
})

test('issue #26:不传 stdinData 时保持旧行为(不写 stdin、不 end,挂死子进程被超时收尾)', async () => {
  // 不传 stdinData → 子进程收不到 EOF。假 gen-rss 用与 scripts/gen-rss.ts
  // 同款形态(data+end 监听器,data 使 stdin 流动、保持事件循环活跃):
  // 旧版 run() 不写不 end → 子进程一直挂着 → 必挂到超时被 SIGKILL。
  // (注:若子进程不挂 data 监听器,stdin 保持暂停、事件循环空,Node 会
  // 立即退出码 0——那是假子进程写法问题,不是 run() 行为;真实 gen-rss
  // 有 data 监听器,故旧版必挂。)
  const hang = path.join(HC26_TMP, 'hang-stdin.mjs')
  fs.writeFileSync(hang, `
    let buf = ''
    process.stdin.on('data', (d) => (buf += d))
    process.stdin.on('end', () => { process.stdout.write('EOF:' + buf.length) })
  `)
  const t0 = Date.now()
  const r = await run('node', [hang], { timeoutMs: 1_000 })
  const elapsed = Date.now() - t0
  assert.notEqual(r.code, 0, '未喂 stdin 时挂死的子进程应被超时收尾(退出码非 0)')
  assert.ok(elapsed >= 900 && elapsed < 8_000, `应在超时附近收尾(实际 ${elapsed}ms)`)
  assert.equal(r.out, '', '子进程没收到 EOF,不应有输出')
})

test('issue #26:子进程提前死掉,stdin 大数据触发 EPIPE 不崩本进程(与 #27 同款守卫)', async () => {
  // 与 src/refresh.ts run() 的 EPIPE 守卫同款:子进程不消费 stdin 就退出,
  // 父进程 write 大数据触发 EPIPE;有守卫 → run() 正常 resolve。
  const r = await run('node', ['-e', 'setTimeout(() => process.exit(0), 200)'], {
    timeoutMs: 10_000,
    stdinData: 'x'.repeat(4 * 1024 * 1024),
  })
  assert.equal(r.code, 0, 'EPIPE 不应崩掉本进程,run() 应正常 resolve')
})

test('issue #26:gen-rss 退出码非 0 → 判定 failed(修前 includes(\'\') 恒假被静默吞掉)', async () => {
  // 假 gen-rss:读 stdin 后 exit 1(与真实 gen-rss 的「条目为空拒绝生成」同形态)
  const fake = path.join(HC26_TMP, 'fail-gen-rss.mjs')
  fs.writeFileSync(fake, `
    let buf = ''
    process.stdin.on('data', (d) => (buf += d))
    process.stdin.on('end', () => { console.error('gen-rss: 条目为空'); process.exit(1) })
  `)
  const entries = [{ title: 't', url: 'https://x.example.com/1' }]
  const s2 = await run('node', [fake], { timeoutMs: 15_000, stdinData: JSON.stringify(entries) })
  // 修后判定:只看 s2.code !== 0;退出码 1 即非零 → failed
  assert.equal(s2.code, 1, '假 gen-rss 应退出码 1(非零 → 判 failed;修前 includes(\'\') 恒真使条件恒假)')
  // 反证旧判定:includes('') 恒真 → !includes('') 恒假 → 整条件恒假(死代码)
  const outStr: string = s2.out
  assert.equal(!outStr.includes(''), false, "includes('') 恒真,旧版条件 !includes('') 恒假")
})

test('issue #26:gen-rss 超时(挂死被 SIGKILL)→ 判定 failed,不报 ok', async () => {
  // 假 gen-rss:收到 stdin 后干活但永不收尾(模拟挂死)。短超时收尾 → 退出码非 0。
  // checkOne 对 gen-rss 的非零退出(含超时被杀)一律判 failed——
  // 修前此路径因失败判定恒假而漏过,validate 旧 rss.xml 后报 ok(假阳性)。
  // data 监听器与真实 gen-rss 同款:stdin 流动、事件循环保持活跃,挂死才成立;
  // end 回调里保持事件循环(模拟 gen-rss 干活中),否则 Node 会立即退出码 0。
  const hang = path.join(HC26_TMP, 'hang-gen-rss.mjs')
  fs.writeFileSync(hang, `
    let buf = ''
    process.stdin.on('data', (d) => (buf += d))
    process.stdin.on('end', () => { /* 永不退出,模拟挂死 */ setInterval(() => {}, 1000) })
  `)
  const t0 = Date.now()
  const s2 = await run('node', [hang], { timeoutMs: 1_000, stdinData: '[{"title":"t","url":"https://x/1"}]' })
  const elapsed = Date.now() - t0
  assert.notEqual(s2.code, 0, '挂死的 gen-rss 应被超时 SIGKILL(退出码非 0)')
  assert.ok(elapsed >= 900 && elapsed < 8_000, `应在超时附近收尾(实际 ${elapsed}ms)`)
  assert.ok(s2.code !== 0, 'gen-rss 超时即 failed(不看输出内容,只看退出码)')
})

test('issue #26:判定语义静态核对——gen-rss 失败段不含 includes(\'\') 死代码', () => {
  // 防回归:失败判定必须是 `if (s2.code !== 0)`,不再出现 includes('') 形态。
  // 只核对可执行代码行(注释里的字面量不算),避免注释干扰。
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'healthcheck-all.ts'), 'utf8')
  const code = src.split('\n').filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*') && !l.trim().startsWith('/*')).join('\n')
  assert.ok(!code.includes("includes('')"), '失败判定不应再用 includes(\'\') 死代码(可执行代码)')
  assert.ok(src.includes('if (s2.code !== 0)'), '失败判定应只看退出码 s2.code !== 0')
  assert.ok(src.includes('stdinData: JSON.stringify(entries)'), 'gen-rss 调用应传入 stdinData')
})

test.after(() => {
  fs.rmSync(HC26_TMP, { recursive: true, force: true })
})
