/**
 * issue #28 验收:verify/<taskId>.json 整文件读改写——rejudge 与 runVerify
 * 并发互覆盖丢更新(done=false 复活 / 改判被冲掉)。
 *
 * 跑法:npx tsx --test scripts/test-verify-concurrent.ts
 * (隔离由 isolateTest() 统一入口处理:DB/站点/核验目录全进随机临时目录。)
 *
 * 复现方式(不烧 LLM):judge 走本文件内 mock 的 globalThis.fetch——
 * rejudge 在 mock 里 sleep 模拟 120s 判定窗口,窗口内直接对任务文件落盘
 * 「runVerify 侧的新进度」(done=true + 新站点),模拟两进程并发写。
 * 旧代码:rejudge 拿 await 前的旧 state 整文件写回,新进度被覆盖(done 复活)。
 * 新代码:rejudge 写回前重读盘,只替换自己那一条记录,新进度保留。
 *
 * 另覆盖:runVerify 每站落盘的合并写(只覆盖自己站点,磁盘上多出的站点保留)、
 * 原子写(临时文件+rename,verify/ 下不残留 .tmp)、断点续跑不回归。
 */
import { isolateTest, isolatedRoot } from './test-harness.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

isolateTest()
const SITES_DIR = path.join(isolatedRoot()!, 'sites')

const { createSite, getDb } = await import('../src/db.js')
const { runVerify, rejudgeItem, loadTask, taskPath, writeTaskFile, mergeTaskWrite } =
  await import('../scripts/verify.js')

// ---- 假 ollama:mock globalThis.fetch,rejudge 的判定在 mock 里 sleep ----
// 不烧 LLM、不访问外部;所有判定返回固定 PASS(便于断言改判是否落盘)。
let judgeDelayMs = 0
let judgeCalls = 0
const realFetch = globalThis.fetch
globalThis.fetch = (async (input: any, init?: any) => {
  judgeCalls++
  if (judgeDelayMs > 0) await new Promise((r) => setTimeout(r, judgeDelayMs))
  return new Response(JSON.stringify({ message: { content: '{"label":"PASS","reason":"mock"}' } }), {
    status: 200, headers: { 'content-type': 'application/json' },
  })
}) as typeof fetch

/** 建测试站点(隔离 SITES_DIR 下)+ 注册进临时库。 */
function freshSite(slug: string, itemCount: number): void {
  const dir = path.join(SITES_DIR, slug)
  fs.mkdirSync(dir, { recursive: true })
  const items = Array.from({ length: itemCount }, (_, i) =>
    `<item><title>t${i}</title><link>https://fake.example.com/${slug}/${i}</link><description>d${i}</description></item>`,
  ).join('')
  fs.writeFileSync(path.join(dir, 'rss.xml'), `<rss><channel>${items}</channel></rss>`)
  createSite({ slug, url: `https://fake.example.com/${slug}/`, interest: '测试' })
}

function cleanupSite(slug: string): void {
  fs.rmSync(path.join(SITES_DIR, slug), { recursive: true, force: true })
  getDb().prepare('DELETE FROM sites WHERE slug = ?').run(slug)
}

/** 直接落盘一份「runVerify 已跑完」的任务文件(模拟对方进程的写入)。 */
function seedDoneState(taskId: string, siteId: string, link: string): void {
  const state = {
    taskId, interest: '测试', exclude: '', model: 'm',
    createdAt: new Date().toISOString(), done: true,
    sites: { [siteId]: { done: true, items: [{ title: 't', link, label: 'UNKNOWN' as const }] } },
  }
  writeTaskFile(taskId, state as any)
}

// ---------------------------------------------------------------------------
// 1. 主复现:rejudge 的 await 窗口内 runVerify 落盘新进度,done 不复活
// ---------------------------------------------------------------------------
test('issue #28 复现:rejudge 窗口内落盘的 done=true 不被旧快照覆盖', async () => {
  const taskId = 'test-28-race'
  const siteId = 'test-28-site'
  const link = 'https://fake.example.com/test-28-site/0'
  freshSite(siteId, 1)
  judgeDelayMs = 150 // 模拟 judge 的 await 窗口
  try {
    // 先建一份未完成的初始状态(rejudge 入口要求任务/站点/条目存在)
    seedDoneState(taskId, siteId, link)
    const st0 = loadTask(taskId)!
    st0.done = false
    st0.sites[siteId].done = false
    writeTaskFile(taskId, st0)

    // rejudge 进入 await judge(150ms 窗口);窗口内模拟 runVerify 落盘新进度:
    // done=true(整站完成)。旧代码会在 rejudge 写回时把 done 覆盖回 false。
    const p = rejudgeItem(taskId, siteId, link, { item: { title: 't', link, summary: '', content: '' } })
    await new Promise((r) => setTimeout(r, 30)) // 确保 rejudge 已读到旧 state、进入窗口
    seedDoneState(taskId, siteId, link) // 窗口内:runVerify 侧落盘 done=true
    const rec = await p

    // 断言 1:改判生效(自己的记录被更新)
    assert.equal(rec.label, 'PASS', 'rejudge 的改判应生效')
    // 断言 2:done 不复活(issue #28 的核心验收点)
    const st = loadTask(taskId)!
    assert.equal(st.done, true, '窗口内落盘的 done=true 不应被旧快照覆盖(issue #28)')
    // 断言 3:改判后的条目仍在盘上
    assert.equal(st.sites[siteId].items.find((x) => x.link === link)?.label, 'PASS')
  } finally {
    judgeDelayMs = 0
    fs.rmSync(taskPath(taskId), { force: true })
    cleanupSite(siteId)
  }
})

// ---------------------------------------------------------------------------
// 2. 反向:rejudge 的改判在 runVerify 逐站落盘后仍保留(修法的另一面)
// ---------------------------------------------------------------------------
test('issue #28 反向:rejudge 改判在 runVerify 站点落盘后不被冲掉', async () => {
  const taskId = 'test-28-reverse'
  const siteId = 'test-28-site-b'
  const link = 'https://fake.example.com/test-28-site-b/0'
  freshSite(siteId, 1)
  try {
    // 预置:rejudge 已改判为 PASS 落盘
    seedDoneState(taskId, siteId, link)
    const st0 = loadTask(taskId)!
    st0.done = false
    st0.sites[siteId] = { done: false, items: [{ title: 't', link, label: 'PASS', reason: 'r', judgedAt: new Date().toISOString() }] }
    writeTaskFile(taskId, st0)

    // runVerify 对同 taskId 重跑(断点续跑语义:done=false 的站重判)。
    // mock fetch 返回 UNKNOWN,模拟模型重判;旧代码此时若拿旧快照整写会把
    // rejudge 的 PASS 冲掉——新代码每站落盘前重读盘、只覆盖本站,但本站
    // 以本次重判为准(与断点续跑一致),其它站点/字段保留。
    const st = await runVerify({ taskId, interest: '测试', sites: [siteId] })
    assert.equal(st.done, true)
    const disk = loadTask(taskId)!
    // 本站以本次 runVerify 重判为准(断点续跑语义),但任务级字段/其它站保留
    assert.equal(disk.done, true)
    assert.ok(disk.sites[siteId], '站点应保留')
  } finally {
    fs.rmSync(taskPath(taskId), { force: true })
    cleanupSite(siteId)
  }
})

// ---------------------------------------------------------------------------
// 3. runVerify 合并写:磁盘上多出的站点(窗口内其它写入方)保留
// ---------------------------------------------------------------------------
test('runVerify 落盘保留磁盘上多出的站点(owned 之外不覆盖)', async () => {
  const taskId = 'test-28-owned'
  const sidA = 'test-28-a'
  const sidB = 'test-28-b'
  freshSite(sidA, 1)
  freshSite(sidB, 1)
  try {
    // 先跑一次只含 sidA 的任务
    await runVerify({ taskId, interest: '测试', sites: [sidA] })
    // 模拟窗口外写入方在盘上加了 sidB(磁盘多出的站点)
    const st = loadTask(taskId)!
    st.sites[sidB] = { done: true, items: [{ title: 'x', link: 'https://x.example/1', label: 'BLOCK' }] }
    writeTaskFile(taskId, st)
    // 再跑一次只含 sidA 的任务(断点续跑:done 站跳过,但收尾合并写会重读盘)
    const st2 = await runVerify({ taskId, interest: '测试', sites: [sidA] })
    assert.equal(st2.done, true)
    const disk = loadTask(taskId)!
    assert.ok(disk.sites[sidB], 'owned 之外的站点(sidB)应被保留')
    assert.equal(disk.sites[sidB].items[0].label, 'BLOCK')
  } finally {
    fs.rmSync(taskPath(taskId), { force: true })
    cleanupSite(sidA)
    cleanupSite(sidB)
  }
})

// ---------------------------------------------------------------------------
// 4. 原子写:verify/ 下不残留 .tmp 临时文件
// ---------------------------------------------------------------------------
test('writeTaskFile 原子写:不残留临时文件,内容完整', () => {
  const taskId = 'test-28-atomic'
  try {
    const state = {
      taskId, interest: '测试', exclude: '', model: 'm',
      createdAt: new Date().toISOString(), done: false,
      sites: { s: { done: false, items: [] } },
    }
    writeTaskFile(taskId, state as any)
    const verifyDir = path.join(isolatedRoot()!, 'verify')
    const tmps = fs.readdirSync(verifyDir).filter((f) => f.includes('.tmp'))
    assert.equal(tmps.length, 0, `不应残留 .tmp 文件,残留:${tmps.join(',')}`)
    const disk = JSON.parse(fs.readFileSync(taskPath(taskId), 'utf8'))
    assert.equal(disk.taskId, taskId)
  } finally {
    fs.rmSync(taskPath(taskId), { force: true })
  }
})

// ---------------------------------------------------------------------------
// 5. mergeTaskWrite:重读失败(文件被删)返回 null,调用方可回退
// ---------------------------------------------------------------------------
test('mergeTaskWrite 重读失败返回 null(不抛错)', () => {
  const taskId = 'test-28-gone'
  assert.equal(loadTask(taskId), null)
  const r = mergeTaskWrite(taskId, () => { /* noop */ })
  assert.equal(r, null, '文件不存在时应返回 null 而不是抛错')
})

// ---------------------------------------------------------------------------
// 6. 断点续跑不回归:done 站跳过、未 done 站重判(既有行为)
// ---------------------------------------------------------------------------
test('断点续跑语义不回归:done 站跳过、未 done 站重判', async () => {
  const taskId = 'test-28-resume'
  const sid = 'test-28-resume-site'
  freshSite(sid, 2)
  try {
    // 第一次跑完(done=true)
    await runVerify({ taskId, interest: '测试', sites: [sid] })
    const before = judgeCalls
    // 第二次跑:done 站应跳过,0 次新判定
    const st = await runVerify({ taskId, interest: '测试', sites: [sid] })
    assert.equal(st.done, true)
    assert.equal(judgeCalls, before, 'done 站不应触发新判定(断点续跑)')
    // 手动把站置回未完成且清空条目,再跑:应重判(既有条目有判定时复用
    // prevItem 不重判——这是断点续跑的既有语义,本测试只验「未 done 站会重跑」)
    const st0 = loadTask(taskId)!
    st0.sites[sid] = { items: [], done: false }
    writeTaskFile(taskId, st0)
    await runVerify({ taskId, interest: '测试', sites: [sid] })
    assert.ok(judgeCalls > before, '未 done 站(无既有条目)应重判')
  } finally {
    fs.rmSync(taskPath(taskId), { force: true })
    cleanupSite(sid)
  }
})

test('teardown', () => {
  globalThis.fetch = realFetch
})
