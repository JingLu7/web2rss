import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { getDb, getSiteBySlug, writeMetaMirror, resolveAlerts, recordFeedWrite } from './db.js'
import { ROOT, SITES_DIR, REFRESH_TIMEOUT_MS, STDERR_TAIL_BYTES, REFRESH_STDOUT_MAX_BYTES } from './config.js'
import { TailBuffer } from './proc-buf.js'
import { scraperSandboxCmd } from './scraper-sandbox.js'
import { checkRssXml } from '../lib/feedcheck.ts'

/**
 * refresh 执行器(v2):零 token 刷新。
 * 重跑 sites/<id>/scraper.ts -> 管道给 scripts/gen-rss.ts -> 验证 XML。
 * 不 spawn dsh,不碰 agent;成功/失败只写 sites 刷新列与 fail_count,
 * 不改 site.status(ready 站刷新失败仍是 ready,只加 fail_count)。
 *
 * 审计口径(2026-12-11 05-task 执行书第 3 组,意见书五-5.1 选项 B):
 * **refresh 审计只走 tasks 表 + 本文件的 refresh.log,不写 runs 表**
 * (startRun/finishRun 仍只有 runner.ts agent 轨调用)。理由:refresh ~200 条/天,
 * 写进"永不删除"的 runs 表是把无界增长引进审计表(深度研究书发现七);
 * tasks 表本就有每次任务的 status/error/时间戳,按 slug+mode 过滤即可回答
 * "这个站最近 10 次刷新失败在哪"。tasks 表清理与第六节(日志清理策略拍板)
 * 捆绑:不清理 tasks 只是把无界增长从 runs 挪到 tasks。
 */

// REFRESH_TIMEOUT_MS 已集中到 config.ts(2026-12-09 01-task #10)。

/**
 * tsx 路径缓存(2026-12-10 意见书#12.3):此前每次 refresh spawn `npx tsx`,
 * npx 每次都要重解析包路径(16 并发时累积可观)。优先本地
 * node_modules/.bin/tsx(watchdog/start-both 同款 recipe),不存在回退 npx。
 * 模块加载时解析一次,行为不变、只省解析开销。
 */
const TSX_BIN = fs.existsSync(path.join(ROOT, 'node_modules', '.bin', 'tsx'))
  ? path.join(ROOT, 'node_modules', '.bin', 'tsx')
  : null

/** 跑 scraper:返回 spawn 的 [cmd, args](TSX_BIN 可用时免 npx 解析)。 */
function scraperCmd(relScraper: string): [string, string[]] {
  return TSX_BIN ? [TSX_BIN, [relScraper]] : ['npx', ['tsx', relScraper]]
}

/**
 * refresh.log 落盘参数(2026-12-09 01-task 执行书补 D/#4b):
 * scraper 完整 stdout/stderr 追加写 sites/<slug>/refresh.log,按 taskId 分段,
 * 超 1MB 截掉最旧段。此前 scraper 失败的唯一完整证据从未落盘(只在内存切片),
 * 排障只能靠 error 字段里的 3 行切片;本文件是 #7/#9 留痕的载体。
 */
const REFRESH_LOG_MAX_BYTES = 1 * 1024 * 1024
const REFRESH_LOG_KEEP = 200 // 1MB 上限截断时至少保留的最近段数

/**
 * 把一次 refresh 的完整输出追加到 sites/<slug>/refresh.log。
 * 段头 `=== refresh <taskId> <enqueuedAt> ===` 与截断 error 里的日志指针衔接,
 * 排障时能按任务时间定位到对应段。写入失败只记日志,绝不影响刷新主流程。
 *
 * 02-task #10 约定(记录):1MB 截断按段头切分——段头格式是 scraper 输出
 * 不可控内容的唯一信任边界。若 scraper stdout/stderr 里恰好出现同格式行首
 * (`=== refresh `),会被误当段头切开(概率极低,接受);截断只保留最近
 * REFRESH_LOG_KEEP 段,误切只影响日志分段美观,不影响刷新结果。
 *
 * errTruncated(2026-12-11 04-task 步骤 1.2):stderr 经尾窗截断时,stderr 段
 * 开头加截断标记行,文案写明「保留最后 64KB」——否则排障的人以为 scraper
 * 只输出了这么多(讨论书第二项 + 深度研究书发现一限定 2)。
 */
function appendRefreshLog(slug: string, taskId: string, enqueuedAt: string, out: string, err: string, code: number, errTruncated = false): void {
  try {
    const dir = path.join(SITES_DIR, slug)
    // 目录可能不存在(scraper.ts 都不存在的站),先确保目录在再写日志
    fs.mkdirSync(dir, { recursive: true })
    const p = path.join(dir, 'refresh.log')
    const stderrHeader = errTruncated
      ? `--- stderr（已截断，保留最后 ${Math.round(STDERR_TAIL_BYTES / 1024)}KB）---`
      : '--- stderr ---'
    const seg = [
      `=== refresh ${taskId || 'manual'} ${enqueuedAt || new Date().toISOString()} (exit ${code}) ===`,
      err ? `${stderrHeader}\n${err}` : '',
      `--- stdout ---\n${out}`,
    ].filter(Boolean).join('\n') + '\n'
    fs.appendFileSync(p, seg)
    // 超上限:截掉最旧段,保留最近 REFRESH_LOG_KEEP 段
    const st = fs.statSync(p)
    if (st.size > REFRESH_LOG_MAX_BYTES) {
      const parts = fs.readFileSync(p, 'utf8').split(/(?==== refresh )/)
      const keep = parts.slice(Math.max(0, parts.length - REFRESH_LOG_KEEP))
      fs.writeFileSync(p, keep.join(''))
    }
  } catch (e) {
    console.error(`[refresh] refresh.log 落盘失败 ${slug}:`, e)
  }
}

export interface RefreshResult {
  ok: boolean
  items: number
  error?: string
}

/** run() 的返回:stdout/stderr 文本 + stderr 是否发生过尾窗截断(落盘标记用)。 */
interface RunOutput {
  code: number
  out: string
  err: string
  errTruncated: boolean
}

/**
 * 跑子进程(scraper / gen-rss)。
 * stdout:全量驻留(数据本体,要整体 JSON.parse;瞬时 2 倍内存是所需),
 * 但加保险丝:超 REFRESH_STDOUT_MAX_BYTES 即 SIGKILL + 明确 error
 * (2026-12-11 04-task 步骤 1.3,防异常 scraper 死循环输出,深度研究书发现三)。
 * stderr:尾窗只保留尾部 STDERR_TAIL_BYTES(04-task 步骤 1.2),过 StringDecoder
 * 无损;截断标记由调用方写进 refresh.log。
 * 导出供 scripts/test-proc-buf.ts 用真子进程验证保险丝(04-task 第 1 组验收 4)。
 */
export function run(cmd: string, args: string[], stdinData?: string): Promise<RunOutput> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: ROOT })
    const outBuf: Buffer[] = []
    let outBytes = 0
    let killed = false
    const errBuf = new TailBuffer(STDERR_TAIL_BYTES)
    const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* gone */ } }, REFRESH_TIMEOUT_MS)
    child.stdout.on('data', (d: Buffer) => {
      outBuf.push(d)
      outBytes += d.length
      if (outBytes > REFRESH_STDOUT_MAX_BYTES && !killed) {
        // 保险丝:不截断(截断产出坏 JSON、报错误导排障),杀进程是干净失败。
        // 文案带「超过 50MB 上限」字样;日志指针由调用方补(对齐项目惯例,01-task #4)。
        killed = true
        try { child.kill('SIGKILL') } catch { /* gone */ }
      }
    })
    child.stderr.on('data', (d: Buffer) => errBuf.push(d))
    // EPIPE 守卫(issue #27):gen-rss 子进程若在消费完 stdin 前死掉,父进程对
    // stdin.write(可达数 MB)触发 EPIPE;无监听器 → uncaughtException → 常驻
    // worker 崩溃、三队列全部停摆。与 runner.ts:239 同款守卫对齐。
    child.stdin.on('error', () => { /* EPIPE:进程提前退出 */ })
    if (stdinData !== undefined) {
      child.stdin.write(stdinData)
    }
    child.stdin.end()
    child.on('close', (code) => {
      clearTimeout(timer)
      const out = Buffer.concat(outBuf).toString('utf8')
      if (killed) {
        resolve({ code: -1, out, err: errBuf.toString().trim(), errTruncated: errBuf.truncated })
        return
      }
      resolve({ code: code ?? -1, out, err: errBuf.toString().trim(), errTruncated: errBuf.truncated })
    })
    child.on('error', (e) => {
      clearTimeout(timer)
      resolve({ code: -1, out: '', err: 'spawn error: ' + e.message, errTruncated: false })
    })
  })
}

/** 记录一次刷新结果到 sites 表。成功重置 fail_count,失败累加。 */
function recordRefresh(slug: string, ok: boolean, items: number, error?: string): void {
  const d = getDb()
  const site = getSiteBySlug(slug)
  if (!site) return
  const now = new Date().toISOString()
  const intervalMin = intervalOf(site)
  if (ok) {
    d.prepare(`
      UPDATE sites SET fail_count = 0, last_refresh_at = ?, last_refresh_ok = 1,
        next_fetch_at = ?, updated_at = ?
      WHERE uid = ?
    `).run(now, new Date(Date.now() + intervalMin * 60_000).toISOString(), now, site.uid)
    // 告警闭环(2026-12-09 意见书#11):刷新成功熄同站 refresh_fail/empty_feed
    // 告警。按类对齐,不跨类误熄(stale_task 由 worker 重排路径熄,见 worker.ts)。
    resolveAlerts(site.uid, 'refresh_fail')
    resolveAlerts(site.uid, 'empty_feed')
  } else {
    d.prepare(`
      UPDATE sites SET fail_count = fail_count + 1, last_refresh_at = ?, last_refresh_ok = 0, updated_at = ?
      WHERE uid = ?
    `).run(now, now, site.uid)
  }
  writeMetaMirror(slug)
}

/** interval_minutes 从 DB 读(SiteRow 没带这列,单独取)。 */
function intervalOf(site: { uid: string }): number {
  const d = getDb()
  const r = d.prepare(`SELECT interval_minutes FROM sites WHERE uid = ?`).get(site.uid) as { interval_minutes: number } | undefined
  return Number(r?.interval_minutes ?? 720)
}

/**
 * 刷新一个站:重跑 scraper + gen-rss。
 * 前置:scraper.ts 必须存在;rss.xml 由 gen-rss.ts 写(保留既有全文按 link 合并)。
 * taskId/enqueuedAt 可选传入:用于 refresh.log 分段(自动重排任务带),
 * 手动触发(scheduler 周期入队不带)按入队时刻记段。
 */
export async function runRefresh(slug: string, taskId?: string, enqueuedAt?: string): Promise<RefreshResult> {
  // 2026-12-11 02-task #3a:站点必须在 DB,否则拒绝刷新。堵两个入口:
  // 「删站后残留触发」与「手动误操作/测试脚本凭空建目录」(no-such-site-xyz 教训:
  // appendRefreshLog 先 mkdir 再写日志,刷新一个已删站会新建只有 refresh.log 的
  // 空目录 → 下次启动被当孤儿目录,POST 同名建站还会撞 409)。
  // 检查必须在一切 mkdir/写日志之前(02-task 意见书新发现 B)。
  if (!getSiteBySlug(slug)) {
    return { ok: false, items: 0, error: '站点不在 DB,拒绝刷新' }
  }
  const siteDir = path.join(SITES_DIR, slug)
  const scraper = path.join(siteDir, 'scraper.ts')
  const logTime = enqueuedAt ?? new Date().toISOString()
  if (!fs.existsSync(scraper)) {
    const result = { ok: false, items: 0, error: 'scraper.ts 不存在' }
    appendRefreshLog(slug, taskId ?? '', logTime, '', 'scraper.ts 不存在', -1)
    recordRefresh(slug, false, 0, result.error)
    return result
  }

  // 1) 跑 scraper(stdout = 条目 JSON 数组)
  // 2026-12-11 10-task 执行书批二 2.1+2.2:scraper 降权执行——bwrap 挂载隔离
  // (主方案)+ node --permission(第二道),内层执行器从 tsx 换 node
  // --experimental-strip-types。bwrap 不可用 / W2RSS_SCRAPER_SANDBOX=0 时
  // scraperSandboxCmd 返回 null,回退原 tsx 形态(安全开关,排障用)。
  // SITES_DIR 可被重定向(issue #2 测试隔离):scraper 路径随 SITES_DIR 拼绝对路径;
  // 默认 SITES_DIR=ROOT/sites 时与旧版相对路径等价(cwd=ROOT,解析结果相同)。
  const relScraper = path.join(SITES_DIR, slug, 'scraper.ts')
  const sandboxed = scraperSandboxCmd(slug, relScraper)
  const [scraperCmd_, scraperArgs] = sandboxed ?? scraperCmd(relScraper)
  const s1 = await run(scraperCmd_, scraperArgs)
  appendRefreshLog(slug, taskId ?? '', logTime, s1.out, s1.err, s1.code, s1.errTruncated)
  if (s1.code !== 0) {
    // 保险丝路径(04-task 步骤 1.3):stdout 超限被杀。文案带上限字样与
    // refresh.log 指针(对齐项目 error 带日志指针的惯例,01-task #4)。
    const stdoutLimitHit = s1.out && Buffer.byteLength(s1.out) > REFRESH_STDOUT_MAX_BYTES
    const result = { ok: false, items: 0, error: stdoutLimitHit
      ? `scraper stdout 超过 ${Math.round(REFRESH_STDOUT_MAX_BYTES / 1024 / 1024)}MB 上限,进程已被杀;完整输出见 sites/${slug}/refresh.log(${logTime.slice(0, 19).replace('T', ' ')} 段)`
      : `scraper exit ${s1.code}: ${(s1.err || s1.out).split('\n').slice(-3).join(' | ').slice(0, 300)};完整输出见 sites/${slug}/refresh.log(${logTime.slice(0, 19).replace('T', ' ')} 段)` }
    recordRefresh(slug, false, 0, result.error)
    return result
  }
  let entries: any[]
  try {
    entries = JSON.parse(s1.out)
    if (!Array.isArray(entries)) throw new Error('not an array')
  } catch (e) {
    const result = { ok: false, items: 0, error: `scraper stdout 非 JSON 数组: ${(e as Error).message};完整输出见 sites/${slug}/refresh.log(${logTime.slice(0, 19).replace('T', ' ')} 段)` }
    recordRefresh(slug, false, 0, result.error)
    return result
  }
  if (entries.length === 0) {
    const result = { ok: false, items: 0, error: 'scraper 产出 0 条;完整输出见 sites/' + slug + '/refresh.log(' + logTime.slice(0, 19).replace('T', ' ') + ' 段)' }
    recordRefresh(slug, false, 0, result.error)
    return result
  }

  // 2) gen-rss(stdin = 条目 JSON;保留既有全文)
  // 2026-12-18 issue #4:gen-rss 也走 TSX_BIN 缓存(复用 scraperCmd 同款 recipe)。
  // 此前这里硬编码 `npx tsx`,是刷新链路里最后一个 npx 调用——npx 每次都要
  // 重解析包路径,且 node_modules 缺失时会临时下载(issue #4「避免启动时依赖
  // npx 临时下载」)。tsx 已移入 dependencies,本地 .bin/tsx 必在;回退 npx
  // 仅作兜底,行为与旧版一致。
  const [genCmd, genCmdArgs] = scraperCmd('scripts/gen-rss.ts')
  const s2 = await run(genCmd, [...genCmdArgs, slug], JSON.stringify(entries))
  appendRefreshLog(slug, taskId ?? '', logTime + ' [gen-rss]', s2.out, s2.err, s2.code, s2.errTruncated)
  if (s2.code !== 0) {
    const result = { ok: false, items: entries.length, error: `gen-rss exit ${s2.code}: ${s2.err.slice(0, 200)};完整输出见 sites/${slug}/refresh.log(${logTime.slice(0, 19).replace('T', ' ')} 段)` }
    recordRefresh(slug, false, entries.length, result.error)
    return result
  }

  // 3) 验证 XML(确定性检查:良构 + RSS 2.0 + item 数,lib/feedcheck 共用实现)
  const rssPath = path.join(siteDir, 'rss.xml')
  let items = 0
  let xml: string
  try {
    xml = fs.readFileSync(rssPath, 'utf8')
  } catch (e) {
    // gen-rss 成功但 rss.xml 读不到:发布链路异常(磁盘/权限),按验证失败处理
    const result = { ok: false, items: entries.length, error: `rss.xml 读取失败: ${(e as Error).message};完整输出见 sites/${slug}/refresh.log(${logTime.slice(0, 19).replace('T', ' ')} 段)` }
    recordRefresh(slug, false, entries.length, result.error)
    return result
  }
  const xmlErr = checkRssXml(xml)
  if (xmlErr) {
    const result = { ok: false, items: entries.length, error: `rss.xml 验证失败: ${xmlErr};完整输出见 sites/${slug}/refresh.log(${logTime.slice(0, 19).replace('T', ' ')} 段)` }
    recordRefresh(slug, false, entries.length, result.error)
    return result
  }
  items = (xml.match(/<item>/g) ?? []).length
  if (items === 0) {
    const result = { ok: false, items: entries.length, error: `rss.xml 无 item;完整输出见 sites/${slug}/refresh.log(${logTime.slice(0, 19).replace('T', ' ')} 段)` }
    recordRefresh(slug, false, entries.length, result.error)
    return result
  }

  const result = { ok: true, items }
  recordRefresh(slug, true, items)
  // 02-task 第 3 组:refresh 写入方落一条 feed_write(rss.xml 已由 gen-rss 写盘,
  // items 取验证时的 <item> 计数;content_encoded 不在此写入方关心范围,留空)。
  {
    const site = getSiteBySlug(slug)
    if (site) recordFeedWrite(site.uid, 'refresh', items, null, `runRefresh ok`)
  }
  // feed 统计基线(2026-12-18 issue #8):sites/<id>/feed-stats.json 由
  // scheduler.sweepFeedHealth 独占写入(基线=最近一次无告警状态;刷新成功即
  // 重锚会让骤减/漂移永远检测不到——每轮成功都把基线刷成当前)。刷新侧只负责
  // 产出 rss.xml 与 feed_write 记录,不碰基线文件。
  return result
}