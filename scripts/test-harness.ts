/**
 * 测试隔离统一入口(issue #2)。
 *
 * 默认测试集的每个测试文件在 import 任何 src/ 模块之前调用 isolateTest(),
 * 它会:
 *   1. 建一个随机临时目录(os.tmpdir()/w2rss-test-*);
 *   2. 把 DB / 站点 / 日志 / 核验四类运行时目录全部指进该目录
 *      (W2RSS_DB_FILE / W2RSS_SITES_DIR / W2RSS_LOGS_DIR / W2RSS_VERIFY_DIR,
 *      生产进程不设这些变量,行为不变);
 *   3. 注册进程退出清理(只删本次 harness 自建的目录——W2RSS_TMP_KEEP=1
 *      或外部显式传入的路径一律不碰)。
 *
 * 为什么必须「import 前」:src/config.ts 与 src/db.ts 在模块加载期就把
 * SITES_DIR / DB_FILE 求值成常量,加载后再改 env 无效。
 *
 * 用法(测试文件头部,先于一切 src/ import):
 *   import { isolateTest } from './test-harness.js'
 *   const DB_FILE = isolateTest()
 *   ...
 *   const { getDb } = await import('../src/db.js')
 *
 * 约定(与 issue #2 验收对齐):
 *   - 默认测试集零外部依赖:不访问外部站点、不读写真实 sites/、真实 logs/、
 *     verify/、web2rss.db;
 *   - 测试自建的临时站点目录一律放 SITES_DIR 之下(经 config 的 SITES_DIR
 *     import 取路径,不要自己拼 ROOT/sites),退出时随临时目录整体删除;
 *   - 真实联网抓取只能进显式选择的集成测试(复制站点样本 + 预置测试库),
 *     不得进默认测试集,见 scripts/test-refresh.ts 与 README「测试」节。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

let isolatedDir: string | null = null

/**
 * 建隔离目录并设置全部运行时 env 覆盖,返回临时库路径。
 * 同一进程重复调用返回同一目录(node:test 单文件单进程,正常只调一次)。
 */
export function isolateTest(): string {
  if (isolatedDir) return path.join(isolatedDir, 'test.db')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w2rss-test-'))
  isolatedDir = dir
  for (const sub of ['sites', 'logs', 'verify']) {
    fs.mkdirSync(path.join(dir, sub), { recursive: true })
  }
  const dbFile = path.join(dir, 'test.db')
  process.env.W2RSS_DB_FILE = dbFile
  process.env.W2RSS_SITES_DIR = path.join(dir, 'sites')
  process.env.W2RSS_LOGS_DIR = path.join(dir, 'logs')
  process.env.W2RSS_VERIFY_DIR = path.join(dir, 'verify')
  process.on('exit', cleanupIsolated)
  return dbFile
}

/** 当前隔离目录(未隔离时为 null)。测试需要绝对路径时用它拼站点子目录。 */
export function isolatedRoot(): string | null {
  return isolatedDir
}

/** 删除本次 harness 自建的隔离目录。只删自建目录,外部路径不碰。 */
export function cleanupIsolated(): void {
  if (!isolatedDir) return
  const dir = isolatedDir
  isolatedDir = null
  if (process.env.W2RSS_TMP_KEEP === '1') return
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    /* 清理失败不阻塞退出 */
  }
}
