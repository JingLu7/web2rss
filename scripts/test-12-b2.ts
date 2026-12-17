/**
 * 12-task B2 验收脚本(start-both 探测 8188 + 来源标记):隔离环境跑。
 * 跑法:cd web2rss && npx tsx scripts/test-12-b2.ts
 * 隔离手段:把 scripts/start-both.ts + src/ + lib/ + public/ 复制到临时目录
 * (完整副本,ROOT 推导到临时根,node_modules symlink 供 tsx 解析),
 * W2RSS_DB_FILE 指临时库,端口用临时空闲端口(不碰生产 8188/生产日志/生产库)。
 * 用例(执行书四节):
 *  1. 探测端口被占 → start-both 立即退出(码 2)、不 spawn 子进程、无级联
 *  2. 探测端口空闲 → 正常 spawn 两进程(现有行为不回归)+ 来源标记两形态可见
 *  3. 探测失败(端口参数非法)→ fail-open 退回 spawn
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

function baseEnv(root: string, probePort: string, apiPort: string): Record<string, string> {
  return {
    ...process.env,
    W2RSS_DB_FILE: path.join(root, 'test.db'),
    W2RSS_START_PORT: probePort,
    W2RSS_PORT: apiPort,
    W2RSS_HOST: '127.0.0.1',
  }
}

function cleanup(root: string) {
  try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
}

test('用例1:探测端口被占 → 立即退出码 2,不 spawn,无级联', async () => {
  const root = makeIsoRoot('occupied')
  const port = await freePort()
  const holder = net.createServer().listen(port, '127.0.0.1')
  await new Promise((r) => holder.once('listening', r))
  try {
    const r = spawnSync(TSX, [path.join(root, 'scripts', 'start-both.ts')], {
      cwd: root, env: baseEnv(root, String(port), String(port)),
      timeout: 15_000, encoding: 'utf8',
    })
    assert.equal(r.status, 2, `应退出码 2,实际 ${r.status};stdout=${r.stdout};stderr=${r.stderr}`)
    assert.match(r.stdout, /已被占用/, 'stdout 应有「已被占用」报错行')
    assert.doesNotMatch(r.stdout, /started pid=/, '不应 spawn 任何子进程')
    assert.doesNotMatch(r.stdout, /stopping/, '不应出现级联 stopping')
  } finally {
    holder.close()
    cleanup(root)
  }
})

test('用例2:探测端口空闲 → 正常 spawn 两进程 + 来源标记两形态可见', async () => {
  const root = makeIsoRoot('free')
  const probePort = await freePort()
  const apiPort = await freePort()
  const child = spawn(TSX, [path.join(root, 'scripts', 'start-both.ts')], {
    cwd: root, env: baseEnv(root, String(probePort), String(apiPort)),
    stdio: ['ignore', 'pipe', 'pipe'], detached: true,
  })
  let out = ''
  child.stdout!.on('data', (d) => (out += d))
  child.stderr!.on('data', (d) => (out += d))
  try {
    // 等两个 started 行(tsx 冷启动 + fastify listen,数秒级)
    const t0 = Date.now()
    while (!/worker started pid=/.test(out) && Date.now() - t0 < 60_000) {
      await new Promise((r) => setTimeout(r, 500))
    }
    assert.match(out, /api started pid=\d+/, `应有 api started 行;out=${out}`)
    assert.match(out, /worker started pid=\d+/, `应有 worker started 行;out=${out}`)
    assert.doesNotMatch(out, /已被占用/, '空闲不应报占用')

    // 形态一:子进程 env 带 W2RSS_LAUNCHED_BY=start-both
    const apiPid = Number(out.match(/api started pid=(\d+)/)![1])
    const workerPid = Number(out.match(/worker started pid=(\d+)/)![1])
    for (const pid of [apiPid, workerPid]) {
      const env = fs.readFileSync(`/proc/${pid}/environ`, 'utf8')
      assert.ok(env.includes('W2RSS_LAUNCHED_BY=start-both'), `pid=${pid} env 应有 W2RSS_LAUNCHED_BY=start-both`)
    }

    // 形态二:启动日志行带 launchedBy(pino 落隔离根 logs/)
    const t1 = Date.now()
    let apiLog = ''
    while (Date.now() - t1 < 30_000) {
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
    const t2 = Date.now()
    let workerLog = ''
    while (Date.now() - t2 < 30_000) {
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
    try { process.kill(-child.pid!, 'SIGTERM') } catch { try { child.kill('SIGTERM') } catch { /* gone */ } }
    await new Promise((r) => setTimeout(r, 2000))
    cleanup(root)
  }
})

test('用例3:探测端口参数非法 → fail-open 退回 spawn', async () => {
  const root = makeIsoRoot('failopen')
  const apiPort = await freePort()
  const child = spawn(TSX, [path.join(root, 'scripts', 'start-both.ts')], {
    cwd: root, env: baseEnv(root, 'not-a-port', String(apiPort)),
    stdio: ['ignore', 'pipe', 'pipe'], detached: true,
  })
  let out = ''
  child.stdout!.on('data', (d) => (out += d))
  child.stderr!.on('data', (d) => (out += d))
  try {
    const t0 = Date.now()
    while (!/worker started pid=/.test(out) && Date.now() - t0 < 60_000) {
      await new Promise((r) => setTimeout(r, 500))
    }
    assert.match(out, /api started pid=\d+/, `fail-open 应退回 spawn(api started);out=${out}`)
    assert.match(out, /worker started pid=\d+/, `fail-open 应退回 spawn(worker started);out=${out}`)
  } finally {
    try { process.kill(-child.pid!, 'SIGTERM') } catch { try { child.kill('SIGTERM') } catch { /* gone */ } }
    await new Promise((r) => setTimeout(r, 2000))
    cleanup(root)
  }
})
