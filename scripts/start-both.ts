#!/usr/bin/env node
/**
 * 一条命令拉起 api + worker 双进程(v2)。
 * 用法:pnpm start:all
 * 日志分流:logs/api.log、logs/worker.log;任一进程退出则提示并退出。
 *
 * 日志轮转(2026-12-11 05-task 执行书第 1 组):api/worker 均已接 pino-roll
 * (transport 形态,单文件 20MB/天/保留 3 份,轮转在 transport worker 线程内
 * 原子换 fd),本文件原有的启动时 rotateIfNeeded 已无轮转对象,删除。
 * stdio 重定向保留:未走 pino 的输出(runner/refresh/diag 的 console 残留、
 * 崩溃栈)仍要落盘;api.log/worker.log 从此承载的是"双轨"里的非 pino 部分
 * (pino JSON 进 pino-roll 编号文件 worker.N.log/api.N.log)。
 * 注意:pino-roll 轮转 rename 后,本文件手里的重定向 fd 仍指向被 rename 的
 * 旧文件,此后 console 残留/崩溃栈会落进历史文件(server.ts 自 2026-12-09
 * 起就是这个形态,已实证)——排障时记得崩溃栈可能不在最新文件里。
 */
import { spawn } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import net from 'node:net'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// 日志目录与 src/config.ts 的 LOGS_DIR 同语义:env 可覆盖(issue #2 测试隔离)
const LOGS = process.env.W2RSS_LOGS_DIR || path.join(ROOT, 'logs')
fs.mkdirSync(LOGS, { recursive: true })

// tsx 路径缓存(2026-12-11 09-task 执行书批一 2.1,与 src/refresh.ts:31-33 同语义):
// npx 每次都要重解析包路径,优先本地 node_modules/.bin/tsx(模块加载时解析一次,
// 不存在回退 npx,行为不变、只省解析开销)。
const TSX_BIN = fs.existsSync(path.join(ROOT, 'node_modules', '.bin', 'tsx'))
  ? path.join(ROOT, 'node_modules', '.bin', 'tsx')
  : null

/**
 * 端口探测(2026-12-15 12-task B2):spawn api 前探测 8188 是否被占,被占即
 * 主动退出(退出码 2),不 spawn、不级联——消除「8188 被占 → api 启动失败 →
 * start-both 级联杀 worker → 整体退出」的级联形态(实录见 logs/start-all.log,
 * 09-task 讨论书第三节)。
 * 四点落地细节(讨论书三节,缺一不可):
 *  1. 探测放 spawn api 之前——探到的一定是「上一个进程留下的占用」,不会撞上
 *     api 自己还没绑定的窗口(tsx 冷启动 + Fastify listen 数秒级);
 *  2. fail-open:探测本身抛错/超时当 free 退回 spawn,不因探测故障引入新启动
 *     单点;
 *  3. 用 net.connect 不用 ss——避开 ops 手册第 6 节第 5 条已记的 ss `pid=`
 *     字段格式依赖;
 *  4. 主动退出码 2 与「子进程退出码透传」(1/137)区分,避免监控误读。
 * W2RSS_START_PORT 仅供测试改探测端口,生产默认 8188(与 src/config.ts PORT 同)。
 */
const PROBE_PORT = Number(process.env.W2RSS_START_PORT || 8188)
async function portInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    let sock: net.Socket
    try {
      sock = net.connect({ host: '127.0.0.1', port })
    } catch {
      resolve(false) // 端口参数非法等探测失败 → fail-open 当 free
      return
    }
    const done = (occupied: boolean) => { sock.destroy(); resolve(occupied) }
    sock.setTimeout(1500)
    sock.once('connect', () => done(true))
    sock.once('timeout', () => done(false)) // 超时当 free(fail-open)
    sock.once('error', () => done(false)) // ECONNREFUSED 等探测失败当 free(fail-open)
  })
}

// 进程表提到模块级:12-task B2 把启动挪进 main()(探测要在 spawn 前),
// start() 的 exit 回调仍要遍历它,留在 main 里会 ReferenceError。
const procs = new Map<string, ReturnType<typeof spawn>>()

function start(name: string, script: string) {
  const out = fs.openSync(path.join(LOGS, `${name}.log`), 'a')
  // 来源标记(2026-12-15 12-task B2):spawn env 带 W2RSS_LAUNCHED_BY=start-both,
  // 子进程启动日志行落 launchedBy(持久留痕,env 本身进程重启后丢失)。
  const env = { ...process.env, W2RSS_LAUNCHED_BY: 'start-both' }
  const child = TSX_BIN
    ? spawn(TSX_BIN, [script], { cwd: ROOT, stdio: ['ignore', out, out], env })
    : spawn('npx', ['tsx', script], { cwd: ROOT, stdio: ['ignore', out, out], env })
  console.log(`[start-all] ${name} started pid=${child.pid} (log: logs/${name}.log)`)
  child.on('exit', (code) => {
    console.log(`[start-all] ${name} exited code=${code}`)
    // 任一进程退出:提示并结束另一个(单命令语义:两个是一个整体)
    for (const [n, c] of procs) {
      if (c !== child && !c.killed) {
        console.log(`[start-all] stopping ${n}`)
        c.kill('SIGTERM')
      }
    }
    process.exit(code ?? 1)
  })
  return child
}

const main = async () => {
  // 探测 8188 占用(2026-12-15 12-task B2):被占即主动退出,不 spawn 任何子进程。
  if (await portInUse(PROBE_PORT)) {
    console.log(`[start-all] ${PROBE_PORT} 已被占用(可能是 watchdog 拉起的裸 api),未 spawn,先停掉再重跑`)
    process.exit(2)
  }
  procs.set('api', start('api', 'src/server.ts'))
  procs.set('worker', start('worker', 'src/worker.ts'))

  const shutdown = () => {
    for (const [n, c] of procs) {
      if (!c.killed) c.kill('SIGTERM')
    }
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

main()
