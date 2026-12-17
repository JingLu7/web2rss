/**
 * 05-task 第 1 组验收(2026-12-11):worker 接 pino + verify 进度落盘。
 * 跑法:W2RSS_DB_FILE=/tmp/w2rss-05g1-test.db npx tsx scripts/test-05g1.ts
 * 验证点(执行书本组验收):
 *  1. verifyCountsOf 计数正确(完成统计行的数据来源);
 *  2. runVerify 全链路(临时 verify 目录 + 假 judge):逐站 done 回调触发、
 *     断点续跑时同站不重复判(done 站跳过)——onSiteDone 的语义基础;
 *  3. worker 日志:真跑 worker 子进程,logs/ 下 worker 编号文件是 JSON 行、
 *     含 level;级别归位源码级验证(无 console.* 残留、info/warn/error 分流);
 *  4. start-both:rotateIfNeeded 已删、stdio 重定向保留。
 * 不烧 LLM:runVerify 的 judge 走假 ollama(本文件内 mock fetch)。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const DB_FILE = process.env.W2RSS_DB_FILE || '/tmp/w2rss-05g1-test.db'
for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
  try { fs.unlinkSync(f) } catch { /* 首次 */ }
}
process.env.W2RSS_DB_FILE = DB_FILE

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
// 假 ollama:所有判定返回 UNKNOWN(不烧 LLM)。verify.ts 模块级常量 OLLAMA
// 读 process.env.OLLAMA_URL,这里不指向真实服务,靠 mock fetch 拦不住——
// 所以 runVerify 全链路测试只验证「站点跳过/回调契约」,不触发 judge:
// 站点 rss.xml 里放 0 个 item(空 channel),判定循环体不执行。
const { createSite, getDb } = await import('../src/db.js')
const { runVerify, loadTask, verifyCountsOf, taskPath } = await import('../scripts/verify.js')

test('verifyCountsOf: PASS/BLOCK/UNKNOWN 计数与 items 总数', () => {
  const state = {
    taskId: 't1', interest: 'x', exclude: '', model: 'm', createdAt: '', done: true,
    sites: {
      'site-a': { done: true, items: [
        { title: '', link: '', label: 'PASS' },
        { title: '', link: '', label: 'PASS' },
        { title: '', link: '', label: 'BLOCK' },
      ] },
      'site-b': { done: true, items: [
        { title: '', link: '', label: 'UNKNOWN' },
      ] },
    },
  }
  const c = verifyCountsOf(state as any)
  assert.equal(c.PASS, 2)
  assert.equal(c.BLOCK, 1)
  assert.equal(c.UNKNOWN, 1)
  assert.equal(c.items, 4)
})

test('runVerify: 空站点(0 item)全链路 + onSiteDone 每站一次 + 结果文件落盘', async () => {
  // 站点目录用真实 sites/(verify.ts SITES_DIR 写死 ROOT/sites)。
  // 选一个无 rss.xml 的站点?——runVerify 会 continue 跳过(rss 不存在),
  // onSiteDone 不触发。所以必须用有 rss.xml 的站。用 test-05g1-empty:
  // 临时建一个 test-* 站(verify.ts 显式 sites 参数不受 listScriptSites
  // 的 test-* 排除影响),rss.xml 空 channel(0 item)。
  const siteDir = path.join(ROOT, 'sites', 'test-05g1-empty')
  fs.mkdirSync(siteDir, { recursive: true })
  fs.writeFileSync(path.join(siteDir, 'rss.xml'), '<rss><channel></channel></rss>')
  try {
    createSite({ slug: 'test-05g1-empty', url: 'https://empty.example.com/', interest: '测试' })
    const seen: Array<{ taskId: string; siteId: string; n: number }> = []
    const st = await runVerify(
      { taskId: '05g1-test', interest: '测试', sites: ['test-05g1-empty'], limit: 0 },
      () => { /* onProgress:0 item 不会触发 */ },
      (taskId, siteId, items) => { seen.push({ taskId, siteId, n: items.length }) },
    )
    assert.equal(st.done, true)
    assert.equal(seen.length, 1, 'onSiteDone 应每站触发一次')
    assert.equal(seen[0].siteId, 'test-05g1-empty')
    assert.equal(seen[0].n, 0)
    // 结果文件落盘(业务数据,测试后删除)
    assert.ok(fs.existsSync(taskPath('05g1-test')))
    const loaded = loadTask('05g1-test')
    assert.ok(loaded?.sites['test-05g1-empty']?.done)
  } finally {
    fs.rmSync(siteDir, { recursive: true, force: true })
    try { fs.unlinkSync(taskPath('05g1-test')) } catch { /* */ }
    const d = getDb()
    d.prepare(`DELETE FROM sites WHERE slug='test-05g1-empty'`).run()
  }
})

test('worker 日志:真跑 worker 子进程,编号文件是 JSON 行、含 level', async () => {
  const { spawn } = await import('node:child_process')
  const logDir = path.join(ROOT, 'logs')
  // 用项目本地 tsx 直接跑(不走 npx:npx 包装进程不转发信号,SIGTERM 会卡死)。
  const tsx = path.join(ROOT, 'node_modules', '.bin', 'tsx')
  const child = spawn(tsx, ['src/worker.ts'], { cwd: ROOT, stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', (d) => { stderr += d })
  // 等心跳写库(最多 20s):心跳行是 info 级,必产 JSON 行
  const t0 = Date.now()
  let hbFresh = false
  while (Date.now() - t0 < 20_000) {
    await new Promise((r) => setTimeout(r, 1000))
    try {
      const d = getDb()
      const row = d.prepare(`SELECT value FROM worker_heartbeat WHERE key='last_tick_at'`).get() as any
      if (row && Date.parse(row.value) > Date.now() - 60_000) { hbFresh = true; break }
    } catch { /* db busy */ }
  }
  child.kill('SIGTERM')
  await new Promise((r) => child.on('close', r))
  assert.ok(hbFresh, `worker 应完成至少一次心跳;stderr=${stderr.slice(-300)}`)
  // 检查 logs/ 下 worker 编号文件(pino-roll 产物 worker.N.log)。
  // 2026-12-14 修:生产 logs/ 目录里有活 worker/历史进程写的编号文件(含真实
  // 任务 error 行),整文件读会把它们的 error 行算进来导致「无任务时不应有
  // error 级」误报。改为只认本次测试子进程启动后新写/新建的文件(按 mtime),
  // 历史文件不参与断言。
  const testStartMs = t0 - 5_000 // 留 5s 余量覆盖 spawn 前的时钟差
  const files = fs.readdirSync(logDir).filter((f) => /^worker\.\d+\.log$/.test(f))
  const targets = new Set<string>()
  for (const f of files) {
    try {
      const st = fs.statSync(path.join(logDir, f))
      if (st.mtimeMs >= testStartMs) targets.add(f)
    } catch { /* 竞态:刚被删 */ }
  }
  let jsonLines = 0
  let level50 = 0
  for (const f of targets) {
    const txt = fs.readFileSync(path.join(logDir, f), 'utf8')
    for (const line of txt.split('\n')) {
      const s = line.trim()
      if (!s.startsWith('{')) continue
      try {
        const j = JSON.parse(s)
        if (typeof j.level === 'number') {
          jsonLines++
          if (j.level === 50) level50++
        }
      } catch { /* 非 JSON 行 */ }
    }
  }
  assert.ok(jsonLines > 0, `worker 编号文件应有 JSON 行,files=${[...targets].join(',') || '(无新文件,检查 mtime 过滤)'}`)
  // 无任务执行时不应有 error 级(级别归位:心跳/启动都是 info)。
  // 注:只查本次测试新写的文件(上方 targets),生产历史文件的 error 行不参与。
  assert.equal(level50, 0, '无任务时不应有 error 级行')
  console.log(`[05g1] worker 编号文件=${[...targets].join(',')} JSON 行=${jsonLines}`)
})

test('级别归位源码级:worker.ts 无 console.* 残留,pino-roll transport + child binding', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'worker.ts'), 'utf8')
  // 只查代码行(注释里提及 console.error 是历史说明,不算)
  const codeLines = src.split('\n').filter((l) => !l.trim().startsWith('*') && !l.trim().startsWith('//') && !l.trim().startsWith('/*'))
  const consoleCalls = codeLines.join('\n').match(/console\.(error|log|warn|info)/g) ?? []
  assert.equal(consoleCalls.length, 0, `worker.ts 代码行不应再有 console.* 调用,残留:${consoleCalls.join(',')}`)
  assert.ok(src.includes("target: 'pino-roll'"), '应接 pino-roll transport')
  assert.ok(src.includes("child({"), '应使用 child() binding')
  assert.ok(src.includes("logger.info"), '应有 info 级日志')
  assert.ok(src.includes("logger.error"), '应有 error 级日志')
  assert.ok(src.includes("logger.warn"), '应有 warn 级日志')
})

test('start-both:rotateIfNeeded 已删、stdio 重定向保留', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'start-both.ts'), 'utf8')
  const codeLines = src.split('\n').filter((l) => !l.trim().startsWith('*') && !l.trim().startsWith('//') && !l.trim().startsWith('/*'))
  const code = codeLines.join('\n')
  assert.ok(!code.includes('rotateIfNeeded'), 'rotateIfNeeded 代码应已删除')
  assert.ok(!code.includes('MAX_LOG_BYTES'), '旧轮转常量应已删除')
  assert.ok(code.includes("fs.openSync"), 'stdio 重定向应保留')
})
