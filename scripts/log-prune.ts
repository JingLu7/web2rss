/**
 * 日志清理脚本(2026-12-14 05-task 执行书第 4 组,意见书六节已拍板):
 * 白名单式删除 -mtime +7 的过期日志文件,作为各写入方自理轮转/截断
 * (pino-roll 20MB / watchdog 5MB / agent.log 2MB / refresh.log 1MB)之外的
 * 第二道防线,防漏网文件无界增长。
 *
 * 用法:
 *   npx tsx scripts/log-prune.ts --dry-run   # 打印命中清单,不删(首次必跑)
 *   npx tsx scripts/log-prune.ts             # 正式删
 *
 * 拍板(2026-12-14 选项 0):保留 7 天、单文件 20MB、授权白名单 cron 每天自动删。
 *
 * 两条写死边界(执行书/深度研究书发现八):
 *  1. 只清日志,不清业务数据:verify/*.json(核验结论)、tasks/runs/alerts 表
 *     (DB 审计)不得进清理范围——白名单按路径+扩展名列出,天然满足;
 *  2. DB 表清理(tasks/runs)是另一件事、单独拍板,不并入本脚本。
 *
 * 「单文件 20MB」不进删除条件(深度研究书核实):20MB 是各写入方的轮转阈值
 * (pino-roll 写满即轮转),最大 api.5.log 恰 20.0MB 是活跃历史;cron/脚本只用
 * -mtime +7 一个条件,加 -size +20M 会误删活跃历史。
 *
 * pino-roll 跨重启孤儿(api.1.log 等旧进程遗留编号文件)被本脚本的
 * api 与 worker 编号文件白名单覆盖,-mtime +7 变旧后自然清掉;不启用
 * pino-roll 的 removeOtherLogFiles(配错会扩大删除面,执行书步骤 4.3 采定一次性清)。
 *
 * 安全设计:
 *  - 白名单逐条明确列出(不用宽泛通配),路径以项目根为锚;
 *  - --dry-run 先打印命中清单(大小+mtime),核对后再正式删;
 *  - 删除前逐文件复核扩展名在 .log/.log.N 模式内(双保险);
 *  - 只删文件不删目录;符号链接(symlink)不跟随不删。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

/**
 * 扫描根 = 项目仓库根(scrape/),不是 web2rss/:白名单含 pipeline/watchdog*.log
 * (在 scrape/pipeline/,与 web2rss/ 平级)。config.ROOT 是 web2rss/,取上一级。
 */
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..')

/** 保留天数(拍板:7 天;与 api.log pino-roll 对齐,个人自用够排障回溯)。 */
const KEEP_DAYS = 7

/**
 * 白名单路径(相对项目根 scrape/):逐条明确列出,防误删。
 * 每条 = [glob 相对路径, 说明]。glob 由 find 解释(-path 匹配)。
 */
const WHITELIST: Array<[string, string]> = [
  // pino-roll 编号文件(含跨重启孤儿)+ start-both/watchdog 重定向文件
  ['web2rss/logs/api.*.log', 'api pino-roll 编号文件(含孤儿)'],
  ['web2rss/logs/worker.*.log', 'worker pino-roll 编号文件(含孤儿)'],
  ['web2rss/logs/api.log', 'api 重定向文件(console 残留/崩溃栈)'],
  ['web2rss/logs/worker.log', 'worker 重定向文件(console 残留/崩溃栈)'],
  ['web2rss/logs/healthcheck.log', '健康检查日志'],
  ['web2rss/logs/start-all.log', 'start-both 拉起日志'],
  // pipeline 看门狗日志(rename 轮转的 .1 历史也在内)
  ['pipeline/watchdog*.log*', 'pipeline watchdog 日志(含 .1 历史)'],
  // 站点日志(agent.log 追加+2MB 截断、refresh.log 1MB 截断后的漏网兜底)
  ['web2rss/sites/*/agent.log', '站点 agent 日志'],
  ['web2rss/sites/*/refresh.log', '站点 refresh 日志'],
]

/** 明确排除(不得进清理范围;白名单天然不含,这里双保险复核)。 */
const FORBIDDEN_PATTERNS = [
  /verify\/.*\.json$/,          // 核验结论(业务数据)
  /\.db(-wal|-shm)?$/,          // SQLite 库
  /rss\.xml$/,                  // feed 产物
  /healthcheck\.json$/,
  /validate\.json$/,
  /meta\.json$/,
]

function isForbidden(rel: string): boolean {
  return FORBIDDEN_PATTERNS.some((re) => re.test(rel))
}

/** 用 find 按白名单找 -mtime +KEEP_DAYS 的文件(不跟随 symlink)。 */
function findHits(): Array<{ rel: string; size: number; mtime: string }> {
  const hits: Array<{ rel: string; size: number; mtime: string }> = []
  for (const [glob] of WHITELIST) {
    // find <root> -path <root>/<glob>:glob 是相对仓库根的模式,-path 要拼成
    // 绝对路径才匹配(find 从 ROOT 输出绝对路径,模式也须绝对)。
    // -type f 不跟随 symlink(symlink 本身不是 f);-mtime +N 按文件 mtime。
    let out = ''
    {
      // -path 模式须是 find 输出路径的完整前缀匹配:用 ROOT + glob。
      // 用 spawnSync 而非 execFileSync:仓库内有无关目录(reader/postgres-data)
      // 权限报错会让 find 退出码非 0,execFileSync 会 throw 丢掉 stdout;
      // spawnSync 即使退出码非 0 也返回已收集到的 stdout,权限报错只影响
      // 那些无关目录(不在白名单内),白名单命中不受影响。
      const r = spawnSync('find', [ROOT, '-path', path.join(ROOT, glob), '-type', 'f', '-mtime', `+${KEEP_DAYS}`], {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      })
      out = String(r.stdout ?? '')
    }
    for (const line of out.split('\n')) {
      const abs = line.trim()
      if (!abs) continue
      const rel = path.relative(ROOT, abs)
      if (isForbidden(rel)) continue // 双保险:禁删模式直接跳过
      // 复核扩展名:.log 或 .log.N(pino-roll/watchdog 历史)
      if (!/\.(log|log\.\d+)$/.test(rel)) continue
      try {
        const st = fs.statSync(abs)
        hits.push({ rel, size: st.size, mtime: st.mtime.toISOString() })
      } catch { /* 竞态:文件刚被删,跳过 */ }
    }
  }
  // 去重(同一文件可能命中多条白名单)
  const seen = new Set<string>()
  return hits.filter((h) => (seen.has(h.rel) ? false : (seen.add(h.rel), true)))
}

function main(): void {
  const dryRun = process.argv.includes('--dry-run')
  const hits = findHits()
  console.log(`日志清理${dryRun ? '(干跑,不删)' : ''}:保留 ${KEEP_DAYS} 天,命中 ${hits.length} 个文件`)
  let total = 0
  for (const h of hits) {
    total += h.size
    console.log(`  ${dryRun ? '[would delete]' : '[deleted]'} ${h.rel}  ${(h.size / 1024).toFixed(1)}KB  mtime=${h.mtime}`)
  }
  console.log(`合计 ${(total / 1024 / 1024).toFixed(2)}MB`)
  if (dryRun) {
    console.log('干跑结束。核对命中范围无误后去掉 --dry-run 正式删。')
    return
  }
  // 正式删:逐文件 unlink(不删目录;find -type f 已保证只删文件)
  let deleted = 0
  for (const h of hits) {
    try {
      fs.unlinkSync(path.join(ROOT, h.rel))
      deleted++
    } catch (e) {
      console.error(`  删除失败 ${h.rel}: ${String(e)}`)
    }
  }
  console.log(`已删除 ${deleted}/${hits.length} 个文件,回收 ${(total / 1024 / 1024).toFixed(2)}MB`)
}

main()
