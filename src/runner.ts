import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import {
  ROOT, SITES_DIR, TEMPLATES_DIR, DSH_HOME, DSH_BIN,
  GENERATE_TIMEOUT_MIN, FULLTEXT_TIMEOUT_MIN,
  STDERR_TAIL_BYTES, NDJSON_LINE_MAX_BYTES, AGENT_LOG_MAX_BYTES,
} from './config.js'
import { TailBuffer, LineAccumulator } from './proc-buf.js'
import { recordDegraded } from './diag.js'
import { resolveModelConfig, writeModelPatch, describeModelConfig } from './model-config.js'
import { getMeta, writeMeta, type SiteMeta } from './store.js'
import { getSiteBySlug, startRun, finishRun, recordFeedWrite } from './db.js'
import { registerAgentProc, clearAgentProc } from './agent-proc.js'

export interface RunInput {
  mode: 'generate' | 'maintain' | 'fulltext'
  id: string
  url: string
  interest: string
  exclude: string
  /** 维护模式:续用的会话 id */
  sessionId?: string
  /** 任务开始时刻(ms epoch),用于 rss.xml 新鲜度判定(2026-12-09 01-task #5a)。
   *  缺省时用 runAgent 内部记的开始时刻兜底。 */
  startedAtMs?: number
  /** 触发该 run 的 task id(2026-12-11 02-task #6):落 runs.task_id,
   *  站点详情 runs 列表可追溯「哪次运行由哪个任务触发」。 */
  taskId?: number | null
}

interface RunHooks {
  onLogLine?: (line: string) => void
  onDone?: () => void
}

/**
 * runAgent 的判定结果(2026-12-14 11-task 执行书一节,主修)。
 * 此前 runAgent 返回 Promise<void>,内部算出的 ok 不落任何返回值,worker 只能
 * 事后 getMeta(slug) 重读 runs 表最近一条落 tasks——「判定者」与「落库者」之间
 * 隔了一次库读,latestRunOf 的三个洞(不过滤 mode/不认 task_id/事后读)全部因此
 * 打开,12-09 的 8 对记反(tasks=ok 而 runs=failed)即此类结构性错位。
 * 返回值化后 worker 用本对象落 tasks,两表同源,「重读错位」在类型上不可能再发生。
 * 判定中间量随返回值带出(讨论书「更好做法」/深度研究书发现四:零成本、排障
 * 价值高——对账巡检与前端可直接显示「为什么 failed」,不用从 error 文案反解)。
 */
export interface AgentRunResult {
  /** 本次运行的最终判定(与 finishRun 落库的 status 同源) */
  ok: boolean
  /** 同 finishRun 的 error 文案(!ok 时含 failReason + 日志指针;ok 时 null) */
  error: string | null
  /** 本次 finishRun 的那条 runs 行 id(站点无 DB 行时为 null) */
  runId: number | null
  /** agent 最终输出的 WEB2RSS_RESULT 行(若有) */
  agentResult: string | null
  /** 原始失败分支名(非 error 文案;ok 时为最后兜底分支) */
  failReason: string
  rssExists: boolean
  rssFresh: boolean
  hasResultLine: boolean
  rssMtimeMs: number | null
}

function renderTemplate(name: string, vars: Record<string, string>): string {
  const tpl = fs.readFileSync(path.join(TEMPLATES_DIR, name), 'utf8')
  return tpl.replace(/\{\{(\w+)\}\}/g, (m, k) => vars[k] ?? m)
}

/**
 * spawn 一次 dsh headless 运行:
 * - stdin 注入渲染后的任务模板
 * - NDJSON 事件流逐行落盘 sites/<id>/agent.log
 * - 退出码 0=成功;超时先 SIGTERM,10s 后 SIGKILL
 * - 结束后更新 meta.status/sessionId(lastRun 由 runs 表现拼,见 AgentRunResult)
 * - 返回判定结果 AgentRunResult(2026-12-14 11-task 主修):worker 用它落 tasks,
 *   不再事后读库,两表同源
 */
export async function runAgent(input: RunInput, hooks: RunHooks = {}): Promise<AgentRunResult> {
  const siteDir = path.join(SITES_DIR, input.id)
  fs.mkdirSync(siteDir, { recursive: true })
  const logPath = path.join(siteDir, 'agent.log')
  // 模型配置集中解析(2026-12-18 issue #5 收口):env(OLLAMA_URL/W2RSS_MODEL)
  // → 解析 → 模板渲染成 runtime/model-patches/ 隔离补丁(内容哈希命名、原子写)。
  // 放在 startRun/日志段头之前:非法 OLLAMA_URL 在这里抛错——DB 与 agent.log
  // 都未动,worker catch 落 failed,不留半截审计记录。
  const modelCfg = resolveModelConfig()
  const modelPatch = writeModelPatch({ cfg: modelCfg })
  // 任务开始时刻(2026-12-09 01-task #5a):rss.xml 新鲜度判定的基准。
  // 优先用调用方传入的任务 started_at(claimTask 时刻),缺省用此刻兜底。
  const taskStartMs = input.startedAtMs ?? Date.now()

  // 运行审计:DB runs 表开一条记录(失败也留痕,供排障/统计)
  const siteRow = getSiteBySlug(input.id)
  const runId = siteRow ? startRun(siteRow.uid, input.mode, input.taskId ?? null) : null

  // agent.log 追加+段头分段(2026-12-11 05-task 执行书第 3 组,意见书四节):
  // 此前每次运行前 writeFileSync('') 整文件清空,runs 表有 100 次记录而磁盘只有
  // 最后一轮的输出——第 99 次失败的原因永远查不到。改为追加 + 段头分段,复用
  // refresh.ts 的分段+截断语义(段头、上限、按段保留)。
  // 段头是 WEB2RSS_RESULT 结果行扫描的「本段」分隔符(下方红线):追加后上一轮
  // 的结果行还在文件里,扫描必须从最后一个段头截取,否则会命中上一轮结果行、
  // 把失败判成成功(意见书四节红线,深度研究书发现五)。
  // 段头格式与 refresh.ts 的 `=== refresh ...` 同构;信任边界同 refresh.ts
  // 02-task #10 约定:scraper/agent 输出不可控内容里恰好出现 `=== run ` 行首
  // 会被误当段头(概率极低,接受),误切只影响分段美观,不影响判定正确性
  // (判定只扫「最后一个段头之后」,段头误切最多让本段更短)。
  const segHeader = `=== run ${runId ?? 'manual'} ${input.mode} ${new Date(taskStartMs).toISOString()} ===`
  // 段头第二行带脱敏后的模型配置(2026-12-18 issue #5 收口):排障时不用翻 env
  // 就知道这轮用的哪个端点/模型;describeModelConfig 对 URL userinfo 打码,
  // 不落凭据。另起一行,保持「=== run」段头格式不变(分段/结果行扫描/测试断言
  // 都依赖它)。
  fs.appendFileSync(logPath, segHeader + '\n')
  fs.appendFileSync(logPath, 'model ' + describeModelConfig(modelCfg) + '\n')
  // 超上限:截掉最旧段(AGENT_LOG_MAX_BYTES=2MB,依据实测最大单段 423KB,
  // 约容 4-5 段;截断只保留最近段,与 refresh.log 同语义)。
  try {
    const st = fs.statSync(logPath)
    if (st.size > AGENT_LOG_MAX_BYTES) {
      const parts = fs.readFileSync(logPath, 'utf8').split(/(?==== run )/)
      const keep = parts.slice(Math.max(0, parts.length - 1))
      fs.writeFileSync(logPath, keep.join(''))
    }
  } catch { /* 截断失败不影响本轮:日志多留一段而已 */ }

  const vars = {
    id: input.id,
    url: input.url,
    interest: input.interest,
    exclude: input.exclude,
  }
  const TEMPLATE_BY_MODE: Record<RunInput['mode'], string> = {
    generate: 'generate-task.md',
    maintain: 'maintain-task.md',
    fulltext: 'fulltext-task.md',
  }
  const task = renderTemplate(TEMPLATE_BY_MODE[input.mode], vars)

  // 顺序有讲究:launcher 的 flag(--profile/--patch)必须在首个 app 参数之前,
  // 之后的 token 被原样转给 headless app,它只认 --json/--session-id。
  const args: string[] = ['--profile', 'headless']
  // 模型补丁恒传(2026-12-18 issue #5):补丁由 writeModelPatch 按实际配置运行时
  // 生成,写盘失败已抛错,不会走到这里;此前"补丁文件不存在就不传"的兜底随
  // 收口移除——宁可任务失败,也不让 agent 用错模型/错端点跑。
  args.push('--patch', modelPatch.path)
  // 仅 maintain 续用旧会话;generate/fulltext 都是自包含新任务,不带 session-id
  // (避免把上一轮的整段上下文带进来膨胀 prompt)。
  if (input.mode === 'maintain' && input.sessionId) args.push('--session-id', input.sessionId)
  args.push('--json')

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DSH_HOME,
    DSH_PROFILE: 'headless',
    // web2rss 服务进程没有审批人,headless agent 需要直接执行 bash/文件操作
    DSH_PERMISSION_MODE: 'danger-full-access',
  }

  const child = spawn('node', [DSH_BIN, ...args], {
    cwd: ROOT,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  // 登记子进程 pid(issue #25):sweepStaleTasks 清扫半截任务前用它确认存活,
  // 不再只看 agent.log 静默。spawn 失败时 pid 为 undefined,不登记。
  if (child.pid) registerAgentProc(SITES_DIR, input.id, child.pid, input.mode)

  // spawn 失败等异常路径也要关审计记录(2026-12-14 11-task 二节:finishRun 加
  // AND status='running' 状态保护后真幂等,closeRun 与正常路径的双写中第二次
  // 变 no-op,第一次写入的终态不被静默覆盖)。
  // 返回值化(一节):spawn error 路径也经返回值把 ok=false 带给 worker,
  // error 文案与 runs 表一致(spawn error;完整日志见…)。
  const errorPtr = `完整日志见 sites/${input.id}/agent.log`
  let spawnErrorMessage: string | null = null
  const closeRun = (patch: { status: 'ok' | 'failed'; error?: string | null }) => {
    if (runId != null) finishRun(runId, { exitCode: null, ...patch })
  }
  child.on('error', () => {
    spawnErrorMessage = 'spawn error'
    // spawn error 路径:子进程不存在,pid 未登记过(见上方 if (child.pid)),
    // 无需清理;若极端时序下已登记(理论上不会),清掉防残留。
    clearAgentProc(SITES_DIR, input.id)
    closeRun({ status: 'failed', error: `spawn error;${errorPtr}` })
  })

  const TIMEOUT_MIN =
    input.mode === 'fulltext' ? FULLTEXT_TIMEOUT_MIN : GENERATE_TIMEOUT_MIN
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    child.kill('SIGTERM')
    setTimeout(() => child.kill('SIGKILL'), 10_000).unref()
  }, TIMEOUT_MIN * 60_000)

  let session: string | undefined
  let finalText = ''
  // stderr 尾窗(2026-12-11 04-task 步骤 1.1):只保留尾部 64KB(STDERR_TAIL_BYTES),
  // 转字符串过 StringDecoder 无损;NDJSON error 事件(第二累积源,讨论书补的漏:
  // 只截 stdio 一路会漏)也写入同一尾窗。消费处取末尾字符串切片。
  const stderr = new TailBuffer(STDERR_TAIL_BYTES)
  const out = fs.createWriteStream(logPath, { flags: 'a' })
  // NDJSON 超限告警去重:同一任务只记一次(防异常子进程每 chunk 刷爆 alerts 表)。
  let ndjsonLineWarned = false

  function handleLine(line: string): void {
    const trimmed = line.trim()
    if (!trimmed) return
    out.write(trimmed + '\n')
    hooks.onLogLine?.(trimmed)
    try {
      const ev = JSON.parse(trimmed) as {
        type?: string
        sessionId?: string
        text?: unknown
        message?: unknown
      }
      if (ev.type === 'session' && ev.sessionId) session = ev.sessionId
      if (ev.type === 'final' && typeof ev.text === 'string') finalText = ev.text
      if (ev.type === 'error') stderr.push(`${ev.message}\n`)
    } catch {
      /* 非 NDJSON 行(启动噪声等)同样留档 */
    }
  }

  // stdout NDJSON(2026-12-11 04-task 步骤 1.4):chunk 数组收集、遇换行一次
  // concat 出整行交 handleLine。旧写法逐次 Buffer.concat([buf, chunk]) 是 O(n²)
  // (20MB 单行实测 2001ms vs 数组方案 8.4ms,238 倍,深度研究书发现二)。
  // 未换行部分超 NDJSON_LINE_MAX_BYTES 记 degraded 留痕,不截断不杀任务——
  // 10MB 单行本身就是要人看的异常信号(全部 104 站点实测最长行 9.7KB,余量约
  // 1000 倍);未换行部分无第二道闸:任务超时 120min 封顶天然有界。
  const lines = new LineAccumulator(handleLine)
  child.stdout.on('data', (chunk: Buffer) => {
    lines.push(chunk)
    if (lines.pending > NDJSON_LINE_MAX_BYTES && !ndjsonLineWarned) {
      ndjsonLineWarned = true
      recordDegraded(
        'ndjson-line-too-long',
        `NDJSON 单行超 ${NDJSON_LINE_MAX_BYTES / 1024 / 1024}MB(当前未换行部分已 ${Math.round(lines.pending / 1024 / 1024)}MB),不截断不杀任务,任务结束后按结果判定`,
        siteRow?.uid,
      )
    }
  })
  child.stderr.on('data', (d: Buffer) => {
    stderr.push(d)
  })

  child.stdin.on('error', () => { /* EPIPE:进程提前退出 */ })
  child.stdin.write(task)
  child.stdin.end()

  const code = await new Promise<number | null>((resolve) => {
    let settled = false
    const done = (c: number | null) => {
      if (settled) return
      settled = true
      clearInterval(aliveProbe)
      resolve(c)
    }
    child.on('error', (e) => {
      done(1)
      process.stderr.write(`[runner] spawn error: ${e.message}\n`)
    })
    child.on('close', (c) => done(c))
    // 存活探测:子进程被外部杀死(OOM/误杀)时 close 事件可能不触发,
    // promise 永挂会堵死整条 agent 轨(并发 1)。每 60s 探测一次进程是否还在。
    const aliveProbe = setInterval(() => {
      try {
        process.kill(child.pid!, 0) // 信号 0:只探测不杀
      } catch {
        done(null) // 进程已不存在
      }
    }, 60_000)
    aliveProbe.unref()
  })

  clearTimeout(timer)
  out.end()
  // 清掉子进程登记(issue #25):子进程已退出,清扫器不必再探活。
  clearAgentProc(SITES_DIR, input.id)

  // 找 WEB2RSS_RESULT 行(在 final 文本或日志全文里兜底)
  let agentResult: string | undefined
  const candidates: string[] = []
  if (finalText) candidates.push(...finalText.split('\n'))
  // 红线(2026-12-11 05-task 执行书第 3 组,意见书四节):agent.log 改追加后,
  // 兜底扫描必须限定本段——从最后一个段头 `=== run ` 开始截取,只在本段找
  // WEB2RSS_RESULT:。否则本轮失败时会命中上一轮成功运行留下的结果行,
  // hasResultLine=true、honestFail=false,配合新 rss + code 0 可能把失败判成
  // 成功(全部发现里唯一会主动产出错误结论的坑,深度研究书发现五)。
  // finalText 路天然安全(本轮输出),不做限定。
  // 信任边界:段头是 agent 输出不可控内容的唯一信任边界(同 refresh.ts
  // 02-task #10 约定);截不到段头(理论上不可能,段头先于一切输出写入)时
  // 退化为全量扫,行为等同改追加前。
  const fullLog = fs.readFileSync(logPath, 'utf8')
  const lastSeg = fullLog.lastIndexOf('\n=== run ')
  const segStart = lastSeg >= 0 ? lastSeg + 1 : 0
  candidates.push(...fullLog.slice(segStart).split('\n'))
  for (const l of candidates) {
    const t = l.trim()
    if (t.startsWith('WEB2RSS_RESULT:')) {
      agentResult = t.slice('WEB2RSS_RESULT:'.length).trim()
      break
    }
  }

  // 成功判定(2026-12-09 01-task 执行书 #5a+#5b):
  //  旧:ok = code===0 && !timedOut && !honestFail && rssExists
  //     ——rssExists 只查存在不查新鲜度,旧 rss.xml 让失败判成功;agent 中途崩
  //     没输出 WEB2RSS_RESULT 行时 honestFail=false,code===0 也判成功。
  //  新:(a) rss.xml mtime 与任务 started_at 比较,mtime 早于 started_at 1 秒以上
  //      (容差,避免同秒误判,研究书深挖发现 4)才算旧文件;
  //     (b) code===0 但日志找不到 WEB2RSS_RESULT 行 → failed,error 记"agent 未输出结果行"。
  //  四种组合(研究书第四节的表):
  //   新 rss + 有结果行 = ok
  //   新 rss + 无结果行 = failed「agent 未输出结果行,但 rss 已更新(mtime=…),可能部分成功」
  //   旧 rss + 有结果行 = failed「rss 是旧文件(mtime=…早于任务开始),agent 未产出新 rss」
  //   旧 rss + 无结果行 = failed「rss 是旧文件且 agent 未输出结果行」
  const honestFail = !!agentResult && agentResult.startsWith('fail')
  const rssPath = path.join(siteDir, 'rss.xml')
  const rssExists = fs.existsSync(rssPath)
  // (a) mtime 新鲜度:1 秒容差
  let rssFresh = false
  let rssMtimeMs = 0
  if (rssExists) {
    try {
      rssMtimeMs = fs.statSync(rssPath).mtimeMs
      rssFresh = rssMtimeMs >= taskStartMs - 1000
    } catch { /* stat 失败按旧文件处理 */ }
  }
  // (b) 缺结果行:code===0 但没找到 WEB2RSS_RESULT 行
  const hasResultLine = !!agentResult
  const ok = code === 0 && !timedOut && !honestFail && rssExists && rssFresh && hasResultLine
  // 四种组合的 error 文案(仅 !ok 时用;ok 时 error=null)。
  // stderr 取尾窗末尾字符串(04-task 步骤 1.1:TailBuffer 尾窗 64KB,切片语义与
  // 旧的 stderr.slice(-800) 一致)。
  const errTail = stderr.toString().trim().slice(-800)
  let failReason: string
  if (timedOut) {
    failReason = `timeout after ${TIMEOUT_MIN}min`
  } else if (code !== 0) {
    failReason = agentResult || errTail || `dsh headless exited ${code}`
  } else if (honestFail) {
    failReason = agentResult || 'agent 自报 fail'
  } else if (!rssExists) {
    failReason = 'rss.xml 不存在'
  } else if (!rssFresh) {
    failReason = hasResultLine
      ? `rss 是旧文件(mtime=${new Date(rssMtimeMs).toISOString()} 早于任务开始 ${new Date(taskStartMs).toISOString()}),agent 未产出新 rss`
      : 'rss 是旧文件且 agent 未输出结果行'
  } else if (!hasResultLine) {
    failReason = `agent 未输出结果行,但 rss 已更新(mtime=${new Date(rssMtimeMs).toISOString()}),可能部分成功`
  } else {
    failReason = errTail || `dsh headless exited ${code}`
  }
  // 运行审计落库(runs 表)
  // 截断点带日志指针(2026-12-09 01-task 执行书 #4a):超时/失败 error 均附
  // 「完整日志见 sites/<id>/agent.log」,防止截断文案成为唯一线索。
  // (errorPtr 已在 spawn 前定义,见上)
  const finishErr = !ok ? `${failReason};${errorPtr}` : null
  if (runId != null) {
    finishRun(runId, {
      status: ok ? 'ok' : 'failed',
      exitCode: code,
      error: finishErr,
      agentResult: ok ? agentResult ?? null : null,
      sessionId: session ?? null,
    })
  }
  // 02-task 第 3 组:agent 写入方落一条 feed_write(仅成功时——失败没写 rss.xml,
  // 没有「写入」可追溯;items/content_encoded 取落盘后的 rss.xml 实际计数)。
  if (ok && siteRow) {
    let fItems: number | null = null
    let fContent: number | null = null
    try {
      const xml = fs.readFileSync(rssPath, 'utf8')
      fItems = (xml.match(/<item>/g) ?? []).length
      fContent = (xml.match(/<content:encoded>/g) ?? []).length
    } catch { /* rss 读失败按 null,记录本身仍有价值 */ }
    recordFeedWrite(siteRow.uid, 'agent', fItems, fContent, `runAgent ${input.mode} ok`)
  }
  const meta = getMeta(input.id)
  if (meta) {
    // 2026-12-14 11-task 五节第 4 条:删 lastRun patch 构造(死字段)。
    // writeMeta(store.ts)只摊平 url/interest/exclude/status/sessionId,lastRun
    // 从不落库——meta.json 镜像的 lastRun 由 writeMetaMirror 从 runs 表现拼,
    // 不依赖此 patch。构造代码留着就是隐患(未来有人误以为改它能改 lastRun),
    // 删后 patch 只含 status(+可选 sessionId),行为不变。
    const patch: Partial<SiteMeta> = {
      status: ok ? 'ready' : 'failed',
    }
    if (session) patch.sessionId = session
    // 维护/全文优化失败:原 rss.xml 仍可用,状态回退 ready,避免停在 failed
    // 被旧 pipeline watchdog 反复按 maintain/regenerate 重排(会冲掉全文/消耗 LLM)。
    // 注意:pump 在运行前已把 status 置为 generating,所以这里不能只判 'ready'。
    if ((input.mode === 'maintain' || input.mode === 'fulltext') && !ok && meta.status !== 'failed')
      patch.status = 'ready'
    writeMeta({ ...meta, ...patch })
  }
  hooks.onDone?.()
  // 判定结果随返回值带出(2026-12-14 11-task 主修):worker 用它落 tasks,
  // 两表同源。error 文案与 finishRun 落库的完全一致(同一变量 finishErr),
  // 排障不用从 error 文案反解——中间量 rssExists/rssFresh/hasResultLine/
  // rssMtimeMs/failReason 一并带出。spawn error 路径(closeRun 已落 failed)
  // 也带 ok=false 返回,worker 不必再读库判断。
  if (spawnErrorMessage) {
    return {
      ok: false,
      error: `${spawnErrorMessage};${errorPtr}`,
      runId,
      agentResult: null,
      failReason: spawnErrorMessage,
      rssExists: false,
      rssFresh: false,
      hasResultLine: false,
      rssMtimeMs: null,
    }
  }
  return {
    ok,
    error: finishErr,
    runId,
    agentResult: agentResult ?? null,
    failReason,
    rssExists,
    rssFresh,
    hasResultLine,
    rssMtimeMs: rssExists ? rssMtimeMs : null,
  }
}
