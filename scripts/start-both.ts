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
// 探测目标与 API 监听同一事实源(2026-12-18 issue #6):config.ts 是双端常量的
// 单一事实源,server.ts 的 app.listen({ port: PORT, host: HOST }) 读的正是它;
// 本文件此前独立读 W2RSS_START_PORT,造成探测与监听两个事实源(issue #6)。
import { PORT, HOST } from '../src/config.js'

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
 * 端口探测(2026-12-15 12-task B2):spawn api 前探测 API 实际监听端口是否被占,
 * 被占即主动退出(退出码 2),不 spawn、不级联——消除「端口被占 → api 启动
 * 失败 → start-both 级联杀 worker → 整体退出」的级联形态(实录见
 * logs/start-all.log,09-task 讨论书第三节)。
 * 四点落地细节(讨论书三节,缺一不可):
 *  1. 探测放 spawn api 之前——探到的一定是「上一个进程留下的占用」,不会撞上
 *     api 自己还没绑定的窗口(tsx 冷启动 + Fastify listen 数秒级);
 *  2. fail-open:探测本身抛错/超时当 free 退回 spawn,不因探测故障引入新启动
 *     单点;
 *  3. 用 net.connect 不用 ss——避开 ops 手册第 6 节第 5 条已记的 ss `pid=`
 *     字段格式依赖;
 *  4. 主动退出码 2 与「子进程退出码透传」(1/137)区分,避免监控误读。
 *
 * 探测目标单一事实源(2026-12-18 issue #6):探测端口与探测主机都直接取
 * src/config.ts 的 PORT/HOST——server.ts 的 app.listen 读的就是这两个值,
 * 预检、日志与监听天然一致。此前本文件独立读 W2RSS_START_PORT(仅测试用),
 * 与 API 实际监听的 W2RSS_PORT/8188 是两个事实源:只改 W2RSS_PORT 时仍探测
 * 8188,会被无关服务占用 8188 误拒启动、或漏掉真正监听端口的冲突(issue #6)。
 * W2RSS_START_PORT 自此不再被读取(仅 test-12-b2 用例 4 仍设置它,用于验证
 * 它确实不影响探测);生产与其余脚本均无引用。
 */
async function portInUse(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    let sock: net.Socket
    try {
      sock = net.connect({ host, port })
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
  // 端口配置校验(2026-12-18 issue #6):W2RSS_PORT 非法(非 1-65535 整数,含
  // NaN/0/越界)时 API 必然 listen 失败,提前拒绝并打印实际解析值,不进
  // spawn 级联。fail-open 只适用于探测设施故障(超时/ECONNREFUSED),不适用
  // 于配置本身非法——后者 fail-open 只会换来 api 退出码 1 的级联失败。
  if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
    console.log(`[start-all] 端口配置非法: 实际解析为 ${PORT}(W2RSS_PORT=${JSON.stringify(process.env.W2RSS_PORT ?? null)}),应为 1-65535 的整数;未 spawn`)
    process.exit(2)
  }
  // 探测目标 = API 监听目标(2026-12-18 issue #6):PORT/HOST 取 config.ts,
  // 与 server.ts 的 app.listen 同一事实源。通配绑定(0.0.0.0/::)探回环——
  // 通配被占时回环连接同样能建立;指定地址直接探该地址,避免漏报冲突。
  const probeHost = HOST === '0.0.0.0' || HOST === '::' ? '127.0.0.1' : HOST
  console.log(`[start-all] 预检端口 ${HOST}:${PORT}`)
  // 探测占用(2026-12-15 12-task B2):被占即主动退出,不 spawn 任何子进程。
  if (await portInUse(PORT, probeHost)) {
    console.log(`[start-all] ${HOST}:${PORT} 已被占用(可能是 watchdog 拉起的裸 api),未 spawn,先停掉再重跑`)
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
