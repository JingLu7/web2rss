#!/usr/bin/env node
/**
 * 爬虫健康检验 runner(串行,一次一个站,防会话/进程互抢)。
 *
 * 对每个站点:
 *   1. npx tsx sites/<id>/scraper.ts          → stdout 条目 JSON(超时 5min)
 *   2. npx tsx scripts/gen-rss.ts <id>          → 条目 JSON 从 stdin 喂入,
 *      写 rss.xml(保留既有全文,按 link 合并;超时 60s)
 *   3. npx tsx scripts/validate-feed.ts <id>    → XML 良构检查(确定性)
 *
 * 判定:
 *   ok     退出 0 且条目 ≥5 且 XML 合法
 *   empty  退出 0 但条目 <5(可能是站点本身安静,记下来人工看)
 *   failed scraper/gen-rss/validate 任一非零退出,或超时
 *
 * 状态落盘: sites/<id>/healthcheck.json(逐站覆盖,可随时中断重跑,幂等)
 * 总报告:  reports/healthcheck-report.json(每站完成后重写;2026-12-11 08-task#4 起报告不再落 sites/)
 * 进度日志: 追加到站点目录外 logs/healthcheck.log(由调用方重定向)
 *
 * 用法: npx tsx scripts/healthcheck-all.ts [--only id1,id2] [--skip-done]
 *   --only      只跑指定站点(逗号分隔)
 *   --skip-done 跳过已有 healthcheck.json 且 status=ok 的站(重跑检验时用)
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { listScriptSites } from './db-read.js'
import { TailBuffer } from '../src/proc-buf.js'
import { STDERR_TAIL_BYTES } from '../src/config.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// 站点目录与 src/config.ts 同语义:env 可覆盖(issue #2 测试隔离)
const SITES_DIR = process.env.W2RSS_SITES_DIR || path.join(ROOT, 'sites')
const SCRAPER_TIMEOUT_MS = 5 * 60_000

/**
 * 子进程输出上限(2026-12-11 07-task M6,意见书 M6 唯一残留):
 * healthcheck-all 的 out += d / err += d 无上限累积,跑飞 scraper(死循环打印)
 * 可把人工诊断脚本的内存拖爆。与 refresh.ts 的 50MB 保险丝(SIGKILL)不同,
 * healthcheck 是串行人工诊断工具,执行书拍板「截断+上限」而非杀进程:
 * 超限丢弃后续输出并记一行截断标记,内存有界,进程照常被 5min 总闸收尾。
 * stdout 用 chunk 数组收集(整串一次 toString,多字节字符不被 chunk 边界劈坏,
 * 04-task 同款);stderr 用 TailBuffer 尾窗(错误信息在末尾,排障取最后几行)。
 * env 覆盖(测试用):W2RSS_HEALTHCHECK_OUT_MAX_BYTES。
 */
export const HEALTHCHECK_OUT_MAX_BYTES = Number(process.env.W2RSS_HEALTHCHECK_OUT_MAX_BYTES ?? 10 * 1024 * 1024)

const args = process.argv.slice(2)
const onlyArg = args.find((a) => a.startsWith('--only='))?.slice('--only='.length)
const skipDone = args.includes('--skip-done')
const ONLY = onlyArg ? onlyArg.split(',').map((s) => s.trim()).filter(Boolean) : null

interface RunResult { code: number; out: string; err: string; outTruncated?: boolean }

/**
 * 跑子进程,输出有界(2026-12-11 07-task M6)。
 * stdout:chunk 数组收集(整串一次 toString,多字节字符不被 chunk 边界劈坏,
 * 04-task 同款),超 HEALTHCHECK_OUT_MAX_BYTES 后丢弃后续输出并在末尾追加
 * 截断标记行;stderr:TailBuffer 尾窗(错误信息在末尾,排障取最后几行,
 * 与 refresh/runner 同口径)。导出供 scripts/test-07-m6.ts 验证截断语义。
 */
export function run(cmd: string, cmdArgs: string[], opts: { timeoutMs?: number; stdinData?: string } = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, { cwd: ROOT, ...opts })
    const outChunks: Buffer[] = []
    let outBytes = 0
    let outTruncated = false
    const errBuf = new TailBuffer(STDERR_TAIL_BYTES)
    const timer = opts.timeoutMs
      ? setTimeout(() => { try { child.kill('SIGKILL') } catch { /* gone */ } }, opts.timeoutMs)
      : null
    // stdin 通道(issue #26):gen-rss.ts 等 stdin 'end' 才开始干活,旧版 run()
    // 既不写 stdin 也不 end,子进程必挂到超时被 SIGKILL。传入 stdinData 时
    // 先挂 error 监听(EPIPE 守卫,与 runner.ts:239 / refresh.ts 同款:子进程
    // 提前死掉时 write 触发的 EPIPE 不再以 uncaughtException 崩掉本进程),
    // 再写入并 end;未传时保持旧行为——不碰 stdin,子进程自行管理。
    child.stdin.on('error', () => { /* EPIPE:子进程提前退出 */ })
    if (opts.stdinData !== undefined) {
      child.stdin.write(opts.stdinData)
      child.stdin.end()
    }
    child.stdout.on('data', (d: Buffer) => {
      if (outTruncated) return // 超限:丢弃后续输出(执行书:截断+上限,不杀进程)
      outChunks.push(d)
      outBytes += d.length
      if (outBytes > HEALTHCHECK_OUT_MAX_BYTES) {
        outTruncated = true
        console.error(`[healthcheck] stdout 超限截断(超过 ${Math.round(HEALTHCHECK_OUT_MAX_BYTES / 1024 / 1024)}MB,后续输出已丢弃)`)
      }
    })
    child.stderr.on('data', (d: Buffer) => errBuf.push(d))
    child.on('close', (code) => {
      if (timer) clearTimeout(timer)
      const out = Buffer.concat(outChunks).toString('utf8')
        + (outTruncated ? `\n[healthcheck] stdout 超限截断(超过 ${Math.round(HEALTHCHECK_OUT_MAX_BYTES / 1024 / 1024)}MB,后续输出已丢弃)\n` : '')
      resolve({ code: code ?? -1, out, err: errBuf.toString().trim(), outTruncated })
    })
    child.on('error', (e) => {
      if (timer) clearTimeout(timer)
      resolve({ code: -1, out: '', err: 'spawn error: ' + e.message })
    })
  })
}

function listSites(): string[] {
  // 2026-12-11 02-task #9:判据收敛到 DB(scripts/db-read.ts),不再按目录扫——
  // 排除 archived 与 test-* 测试站;scraper.ts 存在性仍要查(产物文件不在 DB)。
  return listScriptSites(['scraper.ts'])
}

interface CheckResult {
  id: string
  at: string
  status: 'ok' | 'empty' | 'failed'
  items: number
  error: string | null
  durationMs: number
  xmlOk?: boolean
}

async function checkOne(id: string): Promise<CheckResult> {
  const dir = path.join(SITES_DIR, id)
  const result: CheckResult = { id, at: new Date().toISOString(), status: 'failed', items: 0, error: null, durationMs: 0 }
  const t0 = Date.now()

  // 1) 跑 scraper(SITES_DIR 可重定向,issue #2:用绝对路径)
  const s1 = await run('npx', ['tsx', path.join(SITES_DIR, id, 'scraper.ts')], { timeoutMs: SCRAPER_TIMEOUT_MS })
  if (s1.code !== 0) {
    result.error = `scraper exit ${s1.code}: ${(s1.err || s1.out).split('\n').slice(-3).join(' | ').slice(0, 300)}`
    result.durationMs = Date.now() - t0
    return result
  }
  let entries: any[]
  try {
    entries = JSON.parse(s1.out)
    if (!Array.isArray(entries)) throw new Error('not an array')
  } catch (e) {
    result.error = `scraper stdout 不是合法 JSON 数组: ${(e as Error).message}`
    result.durationMs = Date.now() - t0
    return result
  }
  result.items = entries.length
  if (entries.length < 5) {
    result.status = 'empty'
    result.error = `仅 ${entries.length} 条(<5)`
    result.durationMs = Date.now() - t0
    // 仍然写 rss,便于人工检查(≥1 条才写)
    if (entries.length === 0) return result
  }

  // 2) gen-rss(stdin = 条目 JSON;issue #26 修复:旧版不写 stdin,gen-rss 等
  //    'end' 永不触发 → 每站必挂 60s 超时。失败判定旧版是
  //    `!s2.out.includes('') && s2.code !== 0`,includes('') 恒真 → 条件恒假,
  //    gen-rss 失败被静默吞掉,随后校验的是未重新生成的旧 rss.xml(假阳性)。
  //    现 stdinData 传入条目、失败判定只看退出码。
  const s2 = await run('npx', ['tsx', 'scripts/gen-rss.ts', id], { timeoutMs: 60_000, stdinData: JSON.stringify(entries) })
  if (s2.code !== 0) {
    result.status = 'failed'
    result.error = `gen-rss exit ${s2.code}: ${(s2.err || s2.out).split('\n').slice(-3).join(' | ').slice(0, 300)}`
    result.durationMs = Date.now() - t0
    return result
  }

  // 3) validate XML
  await run('npx', ['tsx', 'scripts/validate-feed.ts', id], { timeoutMs: 60_000 })
  let xmlOk = false
  try {
    const v = JSON.parse(fs.readFileSync(path.join(dir, 'validate.json'), 'utf8'))
    xmlOk = !!v.xmlOk
    if (!xmlOk) result.error = `XML 不合法: ${(v.errors || []).join('; ').slice(0, 200)}`
  } catch {
    result.error = 'validate.json 缺失或不可解析'
  }
  result.xmlOk = xmlOk
  if (!xmlOk) {
    result.status = 'failed'
  } else if (result.status === 'empty') {
    // 条目 <5 但 XML 合法:保留 empty(站点可能本身安静)
  } else {
    result.status = 'ok'
  }
  result.durationMs = Date.now() - t0
  return result
}

function buildReport(sitesMap: Record<string, CheckResult>) {
  const counts = { ok: 0, empty: 0, failed: 0 }
  for (const r of Object.values(sitesMap)) counts[r.status] = (counts[r.status] ?? 0) + 1
  return {
    at: new Date().toISOString(),
    total: Object.keys(sitesMap).length,
    counts,
    failed: Object.values(sitesMap).filter((r) => r.status === 'failed').map((r) => ({ id: r.id, error: r.error })),
    empty: Object.values(sitesMap).filter((r) => r.status === 'empty').map((r) => ({ id: r.id, error: r.error })),
    sites: sitesMap,
  }
}

// ---- main ----
// isMain 守卫(2026-12-11 07-task M6):run()/截断语义被 scripts/test-07-m6.ts
// 导入测试,导入时不能把整轮检验跑起来(worker.ts 同款守卫)。
const isMain = process.argv[1] && import.meta.url === `file://${path.resolve(process.argv[1])}`
if (isMain) {
  const sites = ONLY ? listSites().filter((id) => ONLY.includes(id)) : listSites()
  console.error(`[healthcheck] ${sites.length} 个站点待检验${ONLY ? ' (only: ' + ONLY.join(',') + ')' : ''}`)

  const REPORT_DIR = path.join(ROOT, 'reports')
  fs.mkdirSync(REPORT_DIR, { recursive: true })
  const REPORT_FILE = path.join(REPORT_DIR, 'healthcheck-report.json')
  let all: Record<string, CheckResult> = {}
  try { all = JSON.parse(fs.readFileSync(REPORT_FILE, 'utf8')).sites ?? {} } catch { /* 首次 */ }

  let done = 0
  for (const id of sites) {
    if (skipDone && all[id]?.status === 'ok') {
      console.error(`[healthcheck] ${id}: 跳过(上次 ok)`)
      done++
      continue
    }
    const r = await checkOne(id)
    all[id] = r
    fs.writeFileSync(path.join(SITES_DIR, id, 'healthcheck.json'), JSON.stringify(r, null, 2) + '\n')
    fs.writeFileSync(REPORT_FILE, JSON.stringify(buildReport(all), null, 2) + '\n')
    done++
    console.error(`[healthcheck] ${done}/${sites.length} ${id}: ${r.status}${r.error ? ' — ' + r.error.slice(0, 120) : ''} (${(r.durationMs / 1000).toFixed(0)}s)`)
  }

  const final = buildReport(all)
  fs.writeFileSync(REPORT_FILE, JSON.stringify(final, null, 2) + '\n')
  console.error(`[healthcheck] 完成: ok=${final.counts.ok} empty=${final.counts.empty} failed=${final.counts.failed}`)
  process.exit(final.counts.failed > 0 ? 1 : 0)
}