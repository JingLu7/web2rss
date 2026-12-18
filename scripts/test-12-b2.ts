/**
 * 12-task B2 验收脚本(start-both 端口预检 + 来源标记):隔离环境跑。
 * 跑法:cd web2rss && npx tsx scripts/test-12-b2.ts
 * 隔离手段:把 scripts/start-both.ts + src/ + lib/ + public/ 复制到临时目录
 * (完整副本,ROOT 推导到临时根,node_modules symlink 供 tsx 解析),
 * W2RSS_DB_FILE 指临时库,端口用临时空闲端口(不碰生产 8188/生产日志/生产库)。
 *
 * 2026-12-18 issue #6 修订:探测端口不再独立读 W2RSS_START_PORT,改取 config.ts
 * 的 PORT/HOST(与 server.ts 的 app.listen 同一事实源);预检、日志与实际监听
 * 一致。用例随之调整:
 *  1. 占用 W2RSS_PORT 指定的端口(不再是 W2RSS_START_PORT)→ 立即退出码 2、
 *     不 spawn 子进程、无级联;日志显示实际目标 host:port
 *  2. W2RSS_PORT 空闲 → 正常 spawn 两进程(现有行为不回归)+ 来源标记两形态
 *     可见 + 健康接口核对(监听端口与预检一致)
 *  3. W2RSS_PORT 非法(not-a-port)→ 校验拒绝、退出码 2、不 spawn(不再 fail-open:
 *     配置非法 fail-open 只会换来 api 级联退出)
 *  4. W2RSS_PORT 与 W2RSS_START_PORT 同时设置且不一致 → 以 W2RSS_PORT 为准
 *     (START_PORT 已废弃,不应再影响探测);检查无残留进程
 *  5. 无关端口被占 + W2RSS_PORT 空闲 → 不误报,正常启动(issue #6 核心回归:
 *     旧实现探测 8188,无关服务占 8188 时即使 W2RSS_PORT 空闲也会被误拒)
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import net from 'node:net'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const W2RSS_ROOT = path.resolve(HERE, '..')
const START_BOTH_SRC = path.join(W2RSS_ROOT, 'scripts', 'start-both.ts')
const TSX = path.join(W2RSS_ROOT, 'node_modules', '.bin', 'tsx')

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo
      srv.close(() => resolve(port))
    })
  })
}

function copyDir(src: string, dest: string) {
  fs.mkdirSync(dest, { recursive: true })
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name)
    const d = path.join(dest, e.name)
    if (e.isDirectory()) copyDir(s, d)
    else fs.copyFileSync(s, d)
  }
}

/** 建隔离副本根:src/lib/public/scripts(只 start-both)真复制,node_modules symlink。 */
function makeIsoRoot(name: string): string {
  const root = path.join(os.tmpdir(), 'w2rss-12-b2-' + name + '-' + Date.now())
  fs.mkdirSync(path.join(root, 'logs'), { recursive: true })
  fs.mkdirSync(path.join(root, 'sites'), { recursive: true })
  copyDir(path.join(W2RSS_ROOT, 'src'), path.join(root, 'src'))
  copyDir(path.join(W2RSS_ROOT, 'lib'), path.join(root, 'lib'))
  copyDir(path.join(W2RSS_ROOT, 'public'), path.join(root, 'public'))
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true })
  fs.copyFileSync(START_BOTH_SRC, path.join(root, 'scripts', 'start-both.ts'))
  // src/server.ts 与 src/worker.ts 都 import ../scripts/verify.js(链上还有 db-read.ts),
  // 隔离根必须带上,否则 spawn 即 ERR_MODULE_NOT_FOUND。
  fs.copyFileSync(path.join(W2RSS_ROOT, 'scripts', 'verify.ts'), path.join(root, 'scripts', 'verify.ts'))
  fs.copyFileSync(path.join(W2RSS_ROOT, 'scripts', 'db-read.ts'), path.join(root, 'scripts', 'db-read.ts'))
  fs.symlinkSync(path.join(W2RSS_ROOT, 'node_modules'), path.join(root, 'node_modules'))
  // package.json("type":"module")与 tsconfig 必须跟着复制:tsx 按文件就近解析
  // 模块格式,缺了会把 src/server.ts 的 top-level await 当 cjs 编译报错。
  fs.copyFileSync(path.join(W2RSS_ROOT, 'package.json'), path.join(root, 'package.json'))
  fs.copyFileSync(path.join(W2RSS_ROOT, 'tsconfig.json'), path.join(root, 'tsconfig.json'))
  return root
}

function baseEnv(root: string, apiPort: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    ...process.env,
    W2RSS_DB_FILE: path.join(root, 'test.db'),
    W2RSS_PORT: apiPort,
    W2RSS_HOST: '127.0.0.1',
    ...extra,
  }
}

function cleanup(root: string) {
  try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
}

/** 起一个 detached 的 start-both 子进程,收集输出,返回句柄(含 kill)。 */
function spawnStartBoth(root: string, env: Record<string, string>) {
  const child = spawn(TSX, [path.join(root, 'scripts', 'start-both.ts')], {
    cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
  })
  let out = ''
  child.stdout!.on('data', (d) => (out += d))
  child.stderr!.on('data', (d) => (out += d))
  const stop = async () => {
    try { process.kill(-child.pid!, 'SIGTERM') } catch { try { child.kill('SIGTERM') } catch { /* gone */ } }
    await new Promise((r) => setTimeout(r, 2000))
  }
  return { child, getOut: () => out, stop }
}

/** 等 out 里出现 match(或超时)。 */
async function waitFor(getOut: () => string, re: RegExp, timeoutMs = 60_000): Promise<boolean> {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    if (re.test(getOut())) return true
    await new Promise((r) => setTimeout(r, 500))
  }
  return re.test(getOut())
}

test('用例1:W2RSS_PORT 端口被占 → 立即退出码 2,不 spawn,无级联', async () => {
  const root = makeIsoRoot('occupied')
  const port = await freePort()
  const holder = net.createServer().listen(port, '127.0.0.1')
  await new Promise((r) => holder.once('listening', r))
  try {
    const r = spawnSync(TSX, [path.join(root, 'scripts', 'start-both.ts')], {
      cwd: root, env: baseEnv(root, String(port)),
      timeout: 15_000, encoding: 'utf8',
    })
    assert.equal(r.status, 2, `应退出码 2,实际 ${r.status};stdout=${r.stdout};stderr=${r.stderr}`)
    assert.match(r.stdout, /已被占用/, 'stdout 应有「已被占用」报错行')
    // issue #6:日志须显示实际探测目标(host:port),与预检一致
    assert.match(r.stdout, new RegExp(`预检端口 127\\.0\\.0\\.1:${port}`), 'stdout 应显示预检实际目标')
    assert.match(r.stdout, new RegExp(`127\\.0\\.0\\.1:${port} 已被占用`), '占用报错行应带实际 host:port')
    assert.doesNotMatch(r.stdout, /started pid=/, '不应 spawn 任何子进程')
    assert.doesNotMatch(r.stdout, /stopping/, '不应出现级联 stopping')
  } finally {
    holder.close()
    cleanup(root)
  }
})

test('用例2:W2RSS_PORT 端口空闲 → 正常 spawn 两进程 + 健康接口 + 来源标记', async () => {
  const root = makeIsoRoot('free')
  const apiPort = await freePort()
  const h = spawnStartBoth(root, baseEnv(root, String(apiPort)))
  try {
    // 等两个 started 行(tsx 冷启动 + fastify listen,数秒级)
    assert.ok(await waitFor(h.getOut, /api started pid=\d+/), `应有 api started 行;out=${h.getOut()}`)
    assert.ok(await waitFor(h.getOut, /worker started pid=/), `应有 worker started 行;out=${h.getOut()}`)
    assert.doesNotMatch(h.getOut(), /已被占用/, '空闲不应报占用')
    // issue #6:预检显示的目标 = W2RSS_PORT 实际值
    assert.match(h.getOut(), new RegExp(`预检端口 127\\.0\\.0\\.1:${apiPort}`), '预检应显示实际端口')

    // 健康接口:核对监听端口与预检目标一致(issue #6 测试方式 1)
    let health: any = null
    const t1 = Date.now()
    while (Date.now() - t1 < 30_000) {
      try {
        const res = await fetch(`http://127.0.0.1:${apiPort}/api/health`)
        if (res.ok) { health = await res.json(); break }
      } catch { /* 还没 listen 上 */ }
      await new Promise((r) => setTimeout(r, 500))
    }
    assert.ok(health, `健康接口应可访问(端口 ${apiPort});out=${h.getOut()}`)
    assert.equal(health.api, 'up', 'api 应为 up')
    // worker 心跳:lastTickAt 非空即 worker 已起心跳(issue #6 测试方式 1)
    assert.ok(health.worker && typeof health.worker.lastTickAt === 'string' && health.worker.lastTickAt,
      `worker 心跳 lastTickAt 应有值;health=${JSON.stringify(health)}`)

    // 形态一:子进程 env 带 W2RSS_LAUNCHED_BY=start-both
    const apiPid = Number(h.getOut().match(/api started pid=(\d+)/)![1])
    const workerPid = Number(h.getOut().match(/worker started pid=(\d+)/)![1])
    for (const pid of [apiPid, workerPid]) {
      const env = fs.readFileSync(`/proc/${pid}/environ`, 'utf8')
      assert.ok(env.includes('W2RSS_LAUNCHED_BY=start-both'), `pid=${pid} env 应有 W2RSS_LAUNCHED_BY=start-both`)
    }

    // 形态二:启动日志行带 launchedBy(pino 落隔离根 logs/)
    const t2 = Date.now()
    let apiLog = ''
    while (Date.now() - t2 < 30_000) {
      for (const f of fs.readdirSync(path.join(root, 'logs'))) {
        if (!/^api\.\d+\.log$/.test(f)) continue
        const c = fs.readFileSync(path.join(root, 'logs', f), 'utf8')
        if (c.includes('listening')) { apiLog = c; break }
      }
      if (apiLog) break
      await new Promise((r) => setTimeout(r, 500))
    }
    assert.ok(apiLog.includes('launchedBy'), 'api 启动日志行应带 launchedBy')
    assert.ok(apiLog.includes('"start-both"'), 'launchedBy 值应为 start-both')

    // worker 启动日志行(隔离根 logs/worker.N.log)
    const t3 = Date.now()
    let workerLog = ''
    while (Date.now() - t3 < 30_000) {
      for (const f of fs.readdirSync(path.join(root, 'logs'))) {
        if (!/^worker\.\d+\.log$/.test(f)) continue
        const c = fs.readFileSync(path.join(root, 'logs', f), 'utf8')
        if (c.includes('"started"')) { workerLog = c; break }
      }
      if (workerLog) break
      await new Promise((r) => setTimeout(r, 500))
    }
    assert.ok(workerLog.includes('launchedBy'), 'worker 启动日志行应带 launchedBy')
    assert.ok(workerLog.includes('"start-both"'), 'worker launchedBy 值应为 start-both')
  } finally {
    await h.stop()
    cleanup(root)
  }
})

test('用例3:W2RSS_PORT 非法(not-a-port)→ 校验拒绝,退出码 2,不 spawn', async () => {
  const root = makeIsoRoot('invalid')
  const child = spawnSync(TSX, [path.join(root, 'scripts', 'start-both.ts')], {
    cwd: root, env: baseEnv(root, 'not-a-port'),
    timeout: 15_000, encoding: 'utf8',
  })
  try {
    // issue #6:非法端口不再 fail-open(那只会换来 api 级联退出),校验拒绝
    assert.equal(child.status, 2, `应退出码 2,实际 ${child.status};stdout=${child.stdout};stderr=${child.stderr}`)
    assert.match(child.stdout, /端口配置非法/, 'stdout 应报端口配置非法')
    // 日志显示实际解析值(校验拒绝也要能看出目标是什么)
    assert.match(child.stdout, /not-a-port/, '日志应显示 W2RSS_PORT 实际值(not-a-port)')
    assert.doesNotMatch(child.stdout, /started pid=/, '不应 spawn 任何子进程')
    assert.doesNotMatch(child.stdout, /stopping/, '不应出现级联 stopping')
  } finally {
    cleanup(root)
  }
})

test('用例4:W2RSS_PORT 与 W2RSS_START_PORT 同时设置且不一致 → 以 W2RSS_PORT 为准,无残留', async () => {
  const root = makeIsoRoot('both')
  const apiPort = await freePort()
  const stalePort = await freePort() // 模拟旧变量指向的另一个(空闲)端口
  const h = spawnStartBoth(root, baseEnv(root, String(apiPort), { W2RSS_START_PORT: String(stalePort) }))
  try {
    assert.ok(await waitFor(h.getOut, /worker started pid=/), `应正常 spawn;out=${h.getOut()}`)
    // START_PORT 已废弃:探测目标应取 W2RSS_PORT,不是 stalePort
    assert.match(h.getOut(), new RegExp(`预检端口 127\\.0\\.0\\.1:${apiPort}`), `预检应取 W2RSS_PORT(${apiPort})而非 W2RSS_START_PORT(${stalePort})`)
    assert.doesNotMatch(h.getOut(), new RegExp(`预检端口 127\\.0\\.0\\.1:${stalePort}`), '不应探测 W2RSS_START_PORT')

    // 监听核对:api 实际 listen 在 apiPort(issue #6 测试方式 3)
    let health: any = null
    const t1 = Date.now()
    while (Date.now() - t1 < 30_000) {
      try {
        const res = await fetch(`http://127.0.0.1:${apiPort}/api/health`)
        if (res.ok) { health = await res.json(); break }
      } catch { /* 还没 listen */ }
      await new Promise((r) => setTimeout(r, 500))
    }
    assert.ok(health && health.api === 'up', `api 应监听 W2RSS_PORT(${apiPort});out=${h.getOut()}`)

    // 无残留进程:停掉 start-both 后,api/worker pid 均不存在(issue #6 测试方式 3)
    const apiPid = Number(h.getOut().match(/api started pid=(\d+)/)![1])
    const workerPid = Number(h.getOut().match(/worker started pid=(\d+)/)![1])
    await h.stop()
    const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
    assert.ok(!alive(apiPid), `api(pid=${apiPid})停止后应不存在`)
    assert.ok(!alive(workerPid), `worker(pid=${workerPid})停止后应不存在`)
  } finally {
    await h.stop() // 幂等:用例内已停过则此处无操作
    cleanup(root)
  }
})

test('用例5:无关端口被占 + W2RSS_PORT 空闲 → 不误报,正常启动(issue #6 核心场景)', async () => {
  // issue #6 核心回归:旧实现探测 8188(W2RSS_START_PORT),无关服务占 8188 时
  // 即使 W2RSS_PORT 空闲也会被误拒。新实现探测 W2RSS_PORT,无关端口被占不应影响。
  const root = makeIsoRoot('unrelated')
  const apiPort = await freePort()
  const unrelatedPort = await freePort() // 模拟「无关服务占用 8188」的场景
  const holder = net.createServer().listen(unrelatedPort, '127.0.0.1')
  await new Promise((r) => holder.once('listening', r))
  const h = spawnStartBoth(root, baseEnv(root, String(apiPort)))
  try {
    assert.ok(await waitFor(h.getOut, /worker started pid=/), `无关端口被占不应误拒,应正常 spawn;out=${h.getOut()}`)
    assert.doesNotMatch(h.getOut(), /已被占用/, '无关端口被占不应报占用')
    assert.match(h.getOut(), new RegExp(`预检端口 127\\.0\\.0\\.1:${apiPort}`), '预检应只关心 W2RSS_PORT')
  } finally {
    await h.stop()
    holder.close()
    cleanup(root)
  }
})

