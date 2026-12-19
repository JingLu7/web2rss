#!/usr/bin/env tsx
/**
 * 部署自检(issue #4,2026-12-18):`pnpm selfcheck` / `npx tsx scripts/selfcheck.ts`
 *
 * 目的:在新机器上克隆本仓库后,一条命令回答「这台机器能不能跑、能跑到哪一档、
 * 缺什么」。分五项检查,对应 issue 验收口径:
 *
 *   1. api        —— 临时库起 server.ts,真实 HTTP 打 /api/health(建库/迁移/监听全链)
 *   2. refresh    —— 临时库 + 隔离副本根跑 runRefresh(临时 scraper → gen-rss → rss.xml)
 *   3. browser    —— Chromium 与 xvfb 探测(哪些站能渲染,缺失即如实报降级)
 *   4. agent      —— dsh bin / DSH_HOME / 模型凭据源探测(agent 轨生成/维护/补全是否可用)
 *   5. sandbox    —— bwrap 探测 + node --permission 实跑(隔离能力是否生效)
 *
 * 外加两条环境行:Node/pnpm 版本对照 engines、shared-const.json 缺失时的降级状态。
 *
 * 安全边界(测试红线对齐):
 *  - 全部写操作落在用户缓存目录(~/.cache/w2rss-selfcheck,避开 /tmp)的隔离副本根
 *    (复制 src/lib/scripts/public + 符号链接 node_modules,与 scripts/test-12-b2.ts
 *    同款 recipe),临时库经 W2RSS_DB_FILE 指入;落点不能用 os.tmpdir()——bwrap
 *    沙箱内 --tmpfs /tmp 会盖掉 /tmp 下的隔离根(见 isoBase() 注释);
 *  - 不访问任何外部站点、不碰真实 sites/、不碰真实库、不起常驻进程;
 *  - 共享配置缺失(shared-const.json / dsh / chromium / bwrap)只报「缺失 + 降级行为」,
 *    不算失败——服务照常起,这正是独立部署的预期形态。
 *
 * 退出码:0 = 必选项(api/refresh)全过;1 = 有必选项失败。可选项(browser/agent/
 * sandbox)缺失只降级、不翻退出码——与「缺一个依赖只影响对应能力」的产品语义一致。
 *
 * 用法:
 *   pnpm selfcheck              # 全量五项
 *   npx tsx scripts/selfcheck.ts --only=api,refresh   # 只跑指定项(逗号分隔)
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import net from 'node:net'
import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { DSH_HOME, DSH_BIN } from '../src/config.js'
import { bwrapAvailable, sandboxEnabled } from '../src/scraper-sandbox.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REAL_ROOT = path.resolve(HERE, '..')
const TSX_BIN = path.join(REAL_ROOT, 'node_modules', '.bin', 'tsx')
/** 解析裸包名用(ESM 下没有 require;只用来探测包是否在 node_modules,不加载)。 */
const requireFromRoot = createRequire(path.join(REAL_ROOT, 'noop.cjs'))

// ---------- 输出小工具 ----------

type Status = 'ok' | 'warn' | 'fail'

interface Item {
  name: string
  status: Status
  detail: string
  /** true = 必选项(缺了服务跑不起来);false = 能力项(缺失只是降级,不翻退出码)。
   *  口径:node/deps/api/refresh 是「按 README 能跑起来」的底线;
   *  browser/agent/sandbox/shared-const/pnpm 缺失对应能力降级,服务本体照常起。 */
  required: boolean
}

const items: Item[] = []

function record(name: string, status: Status, detail: string, required = false): void {
  items.push({ name, status, detail, required })
}

const MARK: Record<Status, string> = { ok: '[ok]  ', warn: '[warn]', fail: '[FAIL]' }

function printReport(): void {
  console.log('')
  console.log('web2rss 部署自检结果')
  console.log('='.repeat(60))
  for (const it of items) {
    console.log(`${MARK[it.status]} ${it.name.padEnd(12)} ${it.detail}`)
  }
  console.log('='.repeat(60))
  const failed = items.filter((i) => i.status === 'fail')
  const mustFail = failed.some((i) => i.required)
  if (mustFail) {
    console.log('结论:必选项有失败,本机还不能按 README 跑起来——先修上面的 [FAIL] 项。')
  } else if (failed.length) {
    console.log('结论:必选项全过,但能力项有失败,见上面 [FAIL]。')
  } else if (items.some((i) => i.status === 'warn')) {
    console.log('结论:必选项全过;有降级项(warn)——对应能力缺失,行为见各项说明与 docs/web2rss-ops.md「外部组件边界」。')
  } else {
    console.log('结论:全部通过,能力完整。')
  }
  process.exitCode = mustFail ? 1 : 0
}

// ---------- 隔离副本根(test-12-b2 同款 recipe) ----------

/**
 * 隔离根落点。不能用 os.tmpdir():scraper 经 bwrap 沙箱执行,沙箱内
 * `--tmpfs /tmp` 会把 /tmp 下的隔离根盖掉,沙箱内 cwd 失效、相对路径解析到
 * /,scraper MODULE_NOT_FOUND(生产 ROOT 不在 /tmp 所以无此问题,但自检必须
 * 在任何机器都能跑)。默认落用户缓存目录,避开 /tmp;W2RSS_SELFCHECK_TMP 可覆盖
 * (CI/磁盘受限时指到别处)。
 */
function isoBase(): string {
  const base = process.env.W2RSS_SELFCHECK_TMP
    ? path.resolve(process.env.W2RSS_SELFCHECK_TMP)
    : path.join(os.homedir(), '.cache', 'w2rss-selfcheck')
  fs.mkdirSync(base, { recursive: true })
  return base
}

/** 复制 src/lib/scripts/public + package.json/tsconfig + node_modules 符号链接。
 *  ROOT 推导到副本根,config.ts 的 SITES_DIR/LOGS_DIR 等全部落副本内。 */
function makeIsoRoot(tag: string): string {
  const root = path.join(isoBase(), `${tag}-${process.pid}-${Date.now()}`)
  fs.mkdirSync(path.join(root, 'logs'), { recursive: true })
  fs.mkdirSync(path.join(root, 'sites'), { recursive: true })
  for (const dir of ['src', 'lib', 'public']) {
    copyDir(path.join(REAL_ROOT, dir), path.join(root, dir))
  }
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true })
  // scripts 只复制运行链路要用的几个:selfcheck 自身 + gen-rss + db-read + verify + chromium-bin。
  // 不全量复制,避免 test-* / healthcheck 等旁支文件混进来。
  for (const f of ['selfcheck.ts', 'gen-rss.ts', 'db-read.ts', 'verify.ts', 'chromium-bin.ts']) {
    fs.copyFileSync(path.join(REAL_ROOT, 'scripts', f), path.join(root, 'scripts', f))
  }
  fs.symlinkSync(path.join(REAL_ROOT, 'node_modules'), path.join(root, 'node_modules'))
  fs.copyFileSync(path.join(REAL_ROOT, 'package.json'), path.join(root, 'package.json'))
  fs.copyFileSync(path.join(REAL_ROOT, 'tsconfig.json'), path.join(root, 'tsconfig.json'))
  return root
}

function copyDir(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true })
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name)
    const d = path.join(dest, e.name)
    if (e.isDirectory()) copyDir(s, d)
    else fs.copyFileSync(s, d)
  }
}

function rmrf(p: string): void {
  try { fs.rmSync(p, { recursive: true, force: true }) } catch { /* ignore */ }
}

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

/** 跑一个子进程并等结束(带超时)。返回 code/stdout/stderr。 */
function runProc(cmd: string, args: string[], opts: { cwd?: string; env?: Record<string, string>; timeoutMs?: number } = {}): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: opts.cwd ?? REAL_ROOT, env: { ...process.env, ...(opts.env ?? {}) } })
    let out = ''
    let err = ''
    const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* gone */ } }, opts.timeoutMs ?? 60_000)
    child.stdout.on('data', (d: Buffer) => { out += d.toString() })
    child.stderr.on('data', (d: Buffer) => { err += d.toString() })
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? -1, out, err }) })
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, out, err: 'spawn error: ' + e.message }) })
  })
}

// ---------- 检查 0:环境(Node/pnpm/运行时依赖/shared-const) ----------

function checkEnv(): void {
  // Node 版本对照 engines(>=22.5.0, node:sqlite 自该版本引入)
  const [maj, min] = process.versions.node.split('.').map(Number)
  const nodeOk = maj > 22 || (maj === 22 && min >= 5)
  record('node', nodeOk ? 'ok' : 'fail',
    `v${process.versions.node}(engines 要求 >=22.5.0, node:sqlite 依赖)${nodeOk ? '' : ' —— 版本过低,先升级 Node'}`, true)

  // 运行时依赖在位(issue #4 验收点:生产启动无需临时下载)。
  // 这些包此前在 devDependencies,--prod 安装会缺;现全部移入 dependencies,
  // 逐一确认可解析,缺任何一个都说明安装不完整(启动/刷新/日志会挂)。
  const runtimePkgs = [
    ['fastify', 'api 进程框架'],
    ['@fastify/static', 'api 静态托管'],
    ['tsx', '全部启动脚本与 refresh 的 TS 执行器'],
    ['pino', 'worker 日志'],
    ['pino-roll', 'api/worker 日志轮转 transport'],
    ['linkedom', 'catl/zhidx/gasgoo 站 scraper 的 HTML 解析'],
  ] as const
  const missing: string[] = []
  for (const [pkg, why] of runtimePkgs) {
    try {
      requireFromRoot.resolve(pkg)
    } catch {
      missing.push(`${pkg}(${why})`)
    }
  }
  record('deps', missing.length === 0 ? 'ok' : 'fail',
    missing.length === 0
      ? `运行时依赖全部在位(${runtimePkgs.map(([p]) => p).join(', ')})`
      : `缺运行时依赖:${missing.join('、')} —— 重新 pnpm install(不要只装生产依赖的旧形态)`, true)

  // pnpm 版本(仅报告,不设硬性门槛;CI 用 pnpm 10)
  const pn = spawnSync('pnpm', ['--version'], { encoding: 'utf8', timeout: 10_000 })
  record('pnpm', pn.status === 0 ? 'ok' : 'warn',
    pn.status === 0 ? `v${(pn.stdout || '').trim()}` : 'pnpm 不在 PATH(可用 npm 代替,但 lockfile 是 pnpm 的)')

  // shared-const.json(仓库外 ../pipeline/):缺失 = 退回 config.ts 内置默认,服务照常起
  const sharedPath = path.join(REAL_ROOT, '..', 'pipeline', 'shared-const.json')
  if (fs.existsSync(sharedPath)) {
    record('shared-const', 'ok', `读到 ${sharedPath}(与外部 watchdog 同源)`)
  } else {
    record('shared-const', 'warn',
      `未找到 ${sharedPath} —— 独立部署预期形态:心跳/日志上限等退回 src/config.ts 内置默认,服务照常起,只是与外部 watchdog 失去同源`)
  }
}

// ---------- 检查 1:api(临时库起 server.ts,真实 HTTP 打 /api/health) ----------

async function checkApi(): Promise<void> {
  const root = makeIsoRoot('api')
  const dbFile = path.join(root, 'selfcheck.db')
  let port = 0
  let child: ReturnType<typeof spawn> | null = null
  try {
    port = await freePort()
    // 起 server.ts(隔离根、临时库、127.0.0.1、临时端口)。日志经 pino-roll 落副本 logs/。
    child = spawn(TSX_BIN, [path.join(root, 'src', 'server.ts')], {
      cwd: root,
      env: {
        ...process.env,
        W2RSS_DB_FILE: dbFile,
        W2RSS_PORT: String(port),
        W2RSS_HOST: '127.0.0.1',
        W2RSS_META_MIRROR: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let bootErr = ''
    child.stderr?.on('data', (d: Buffer) => { bootErr += d.toString() })

    // 轮询 /api/health 直到 200(冷启动 tsx + Fastify listen 数秒级)
    const deadline = Date.now() + 30_000
    let lastErr = ''
    let healthy = false
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2000) })
        if (res.ok) {
          const body = await res.json() as { api?: string }
          if (body.api === 'up') { healthy = true; break }
        }
      } catch (e) { lastErr = (e as Error).message }
      await new Promise((r) => setTimeout(r, 500))
    }
    if (healthy) {
      record('api', 'ok', `临时库起 server.ts,${port} 端口 /api/health 返回 up(建库/迁移/监听全链通)`, true)
    } else {
      record('api', 'fail', `30s 内 /api/health 未就绪:${lastErr || bootErr.slice(-300) || '无响应'}`, true)
    }
  } catch (e) {
    record('api', 'fail', `自检异常:${(e as Error).message}`, true)
  } finally {
    if (child && child.exitCode === null) { try { child.kill('SIGTERM') } catch { /* gone */ } }
    rmrf(root)
  }
}

// ---------- 检查 2:refresh(临时库 + 隔离副本根跑 runRefresh) ----------

async function checkRefresh(): Promise<void> {
  const root = makeIsoRoot('refresh')
  const dbFile = path.join(root, 'selfcheck.db')
  try {
    // 造一个临时站:DB 建行 + 副本 sites/ 下放一个零网络、确定产出的 scraper.ts。
    // runRefresh 链路 = scraper(stdout 条目 JSON)→ gen-rss(写 rss.xml)→ 校验 item 数。
    const slug = 'selfcheck-demo'
    const siteDir = path.join(root, 'sites', slug)
    fs.mkdirSync(siteDir, { recursive: true })
    fs.writeFileSync(path.join(siteDir, 'scraper.ts'), [
      '#!/usr/bin/env tsx',
      '// selfcheck 临时 scraper:不访问网络,产出 2 条固定条目。',
      'const items = [',
      '  { title: "自检条目一", url: "https://example.invalid/selfcheck-1", summary: "部署自检" },',
      '  { title: "自检条目二", url: "https://example.invalid/selfcheck-2", summary: "部署自检" },',
      ']',
      'process.stdout.write(JSON.stringify(items))',
      '',
    ].join('\n'))

    // 在隔离子进程里:建库 → 建 site 行 → runRefresh → 断言 rss.xml。
    // 用 --import tsx 让子进程能直接 import .ts;W2RSS_DB_FILE 指临时库。
    const probe = path.join(root, 'scripts', 'selfcheck-refresh-probe.ts')
    fs.writeFileSync(probe, [
      `import { createSite, getSiteBySlug } from '../src/db.js'`,
      `import { runRefresh } from '../src/refresh.js'`,
      `import fs from 'node:fs'`,
      `import path from 'node:path'`,
      // fileURLToPath 而非 new URL().pathname:后者在含空格/特殊字符的路径下
      // %20 不还原(config.ts 顶部已拍板弃用该写法,这里保持一致)。
      `import { fileURLToPath } from 'node:url'`,
      `const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')`,
      `const slug = 'selfcheck-demo'`,
      `createSite({ slug, url: 'https://example.invalid/', interest: '部署自检' })`,
      `const r = await runRefresh(slug, 'selfcheck', new Date().toISOString())`,
      `const rssPath = path.join(ROOT, 'sites', slug, 'rss.xml')`,
      `const items = fs.existsSync(rssPath) ? (fs.readFileSync(rssPath, 'utf8').match(/<item>/g) ?? []).length : 0`,
      `console.log(JSON.stringify({ ok: r.ok, items, error: r.error ?? null, rssExists: fs.existsSync(rssPath) }))`,
      `process.exit(r.ok && items === 2 ? 0 : 1)`,
      '',
    ].join('\n'))

    const r = await runProc(TSX_BIN, [probe], {
      cwd: root,
      env: { W2RSS_DB_FILE: dbFile, W2RSS_META_MIRROR: '0' },
      timeoutMs: 60_000,
    })
    let detail = ''
    try {
      const parsed = JSON.parse(r.out.trim().split('\n').pop() || '{}') as { ok: boolean; items: number; error: string | null; rssExists: boolean }
      if (r.code === 0 && parsed.ok && parsed.items === 2 && parsed.rssExists) {
        detail = `临时库 + 隔离根跑 runRefresh:scraper→gen-rss→rss.xml 全链通,产出 ${parsed.items} 条`
      } else {
        detail = `runRefresh 未产出预期 rss.xml:${JSON.stringify(parsed)}${r.err ? ' stderr:' + r.err.slice(-200) : ''}`
      }
      record('refresh', r.code === 0 && parsed.ok && parsed.items === 2 && parsed.rssExists ? 'ok' : 'fail', detail, true)
    } catch {
      record('refresh', 'fail', `runRefresh 探测无输出:${(r.err || r.out).slice(-300)}`, true)
    }
  } catch (e) {
    record('refresh', 'fail', `自检异常:${(e as Error).message}`, true)
  } finally {
    rmrf(root)
  }
}

// ---------- 检查 3:browser(Chromium / xvfb 探测) ----------

function checkBrowser(): void {
  // 与 scripts/chromium-bin.ts 同一套候选(不在子进程跑 resolver,直接探测,
  // 避免把 permission model 的噪音带进来)。
  const candidates = [
    process.env.CHROMIUM_BIN,
    '/opt/google/chrome/chrome',
    '/usr/bin/google-chrome',
    '/snap/bin/chromium',
  ].filter((p): p is string => Boolean(p && p.trim()))
  const found = candidates.find((p) => { try { return fs.existsSync(p) } catch { return false } })
  const bare = 'chromium'
  const bareOnPath = (() => {
    try { return spawnSync('sh', ['-c', `command -v ${bare}`], { encoding: 'utf8', timeout: 5000 }).status === 0 } catch { return false }
  })()

  const hasChrome = Boolean(found) || bareOnPath
  const where = found ?? (bareOnPath ? 'PATH 上的 chromium' : null)
  // basler-vision 需要 xvfb-run(非 headless chrome 兜底分支)
  let xvfb = false
  try { xvfb = spawnSync('sh', ['-c', 'command -v xvfb-run'], { encoding: 'utf8', timeout: 5000 }).status === 0 } catch { xvfb = false }

  if (hasChrome) {
    record('browser', xvfb ? 'ok' : 'warn',
      `Chromium 可用(${where})${xvfb ? ',xvfb-run 在' : ',但 xvfb-run 缺失——basler-vision 的非 headless 兜底分支不可用,headless 站不受影响'}`)
  } else {
    record('browser', 'warn',
      'Chromium 未找到(CHROMIUM_BIN 与 /opt/google/chrome/chrome、/usr/bin/google-chrome、/snap/bin/chromium、PATH 均落空)——需要渲染的站点(basler-vision/daheng-imaging/gitee/demo-fake/semiinsights/xamv 等)刷新会失败;纯 fetch 站不受影响')
  }
}

// ---------- 检查 4:agent(dsh bin / DSH_HOME / 凭据源探测) ----------

function checkAgent(): void {
  const srcHome = process.env.W2RSS_DSH_SRC_HOME || '/data/taoming/.dsh'

  const binOk = fs.existsSync(DSH_BIN)
  const homeOk = fs.existsSync(DSH_HOME)
  const credOk = fs.existsSync(path.join(srcHome, '.credentials.yaml'))

  const problems: string[] = []
  if (!binOk) problems.push(`dsh bin 不存在(${DSH_BIN},用 W2RSS_DSH_BIN 指向本机 dsh checkout)`)
  if (!credOk) problems.push(`模型凭据源不存在(${path.join(srcHome, '.credentials.yaml')},用 W2RSS_DSH_SRC_HOME 指向含 .credentials.yaml 的目录)`)

  if (binOk && homeOk && credOk) {
    record('agent', 'ok', `dsh bin / DSH_HOME / 凭据源都在,agent 轨(生成/维护/全文补全)可跑(首次需 pnpm bootstrap)`)
  } else if (problems.length) {
    record('agent', 'warn',
      `agent 轨不可用:${problems.join(';')}。刷新轨(refresh)不受影响;生成/维护/欠全文补全需要 dsh + 模型凭据,见 README「前置依赖」`)
  } else {
    // binOk && credOk 但 DSH_HOME 目录还没建
    record('agent', 'warn', `dsh bin 与凭据源在,但 DSH_HOME 目录还不存在(${DSH_HOME})——跑 pnpm bootstrap 布置(幂等)`)
  }
}

// ---------- 检查 5:sandbox(bwrap 探测 + node --permission 实跑) ----------

function checkSandbox(): void {
  if (!sandboxEnabled()) {
    record('sandbox', 'warn', 'W2RSS_SCRAPER_SANDBOX=0:沙箱被显式关闭,scraper 无降权直跑(排障形态,生产不建议)')
    return
  }
  if (!bwrapAvailable()) {
    record('sandbox', 'warn',
      'bwrap 不可用(/usr/bin/bwrap 缺失或不可执行)——scraper 回退为无沙箱直跑(隔离降级),功能不受影响但失去挂载隔离;需要隔离就装 bwrap(util-linux)')
    return
  }

  // bwrap 在:实跑一次 node --permission,确认 permission model 真的拦得住越权写。
  // 在临时目录里写一个文件:--allow-fs-write 只授权该目录,写别处应被拒。
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'w2rss-perm-'))
  try {
    const probeScript = path.join(tmp, 'perm-probe.cjs')
    fs.writeFileSync(probeScript, [
      `const fs = require('fs')`,
      `const dir = process.argv[2]`,
      `const outside = process.argv[3]`,
      `try { fs.writeFileSync(dir + '/allowed.txt', 'x'); } catch (e) { console.log('ALLOW_WRITE_FAIL:' + e.code); process.exit(2) }`,
      `try { fs.writeFileSync(outside + '/blocked.txt', 'x'); console.log('OUTSIDE_WRITE_OK'); process.exit(3) }`,
      `catch (e) { console.log('OUTSIDE_WRITE_BLOCKED:' + (e.code || e.message)); process.exit(0) }`,
      '',
    ].join('\n'))
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'w2rss-outside-'))
    const r = spawnSync(process.execPath, [
      '--permission',
      `--allow-fs-read=${tmp}`,
      `--allow-fs-write=${tmp}`,
      probeScript, tmp, outside,
    ], { encoding: 'utf8', timeout: 20_000 })
    const out = (r.stdout || '') + (r.stderr || '')
    if (r.status === 0 && out.includes('OUTSIDE_WRITE_BLOCKED')) {
      record('sandbox', 'ok', `bwrap 在,node --permission 实跑确认越权写被拒(隔离能力生效)`)
    } else if (r.status === 3 || out.includes('OUTSIDE_WRITE_OK')) {
      record('sandbox', 'fail', `node --permission 没有拦住越权写(OUTSIDE_WRITE_OK)——permission model 行为异常,需排查`)
    } else {
      record('sandbox', 'warn', `node --permission 探测未达预期(exit ${r.status}):${out.slice(-200)}`)
    }
    rmrf(outside)
  } finally {
    rmrf(tmp)
  }
}

// ---------- 入口 ----------

const ALL = ['env', 'api', 'refresh', 'browser', 'agent', 'sandbox'] as const
type CheckName = typeof ALL[number]

const onlyArg = process.argv.slice(2).find((a) => a.startsWith('--only='))
const ONLY: CheckName[] | null = onlyArg
  ? (() => {
      // 校验检查名白名单:拼错/不存在的名字直接报错退出,不静默全过(防假绿灯)。
      const names = onlyArg.slice('--only='.length).split(',').map((s) => s.trim()).filter(Boolean)
      if (!names.length) {
        console.error(`[selfcheck] --only= 为空,没有可跑的检查项。可用:${ALL.join(', ')}`)
        process.exit(2)
      }
      const bad = names.filter((n) => !(ALL as readonly string[]).includes(n))
      if (bad.length) {
        console.error(`[selfcheck] --only= 含未知检查名:${bad.join(',')}。可用:${ALL.join(', ')}`)
        process.exit(2)
      }
      return names as CheckName[]
    })()
  : null

function selected(name: CheckName): boolean {
  return !ONLY || ONLY.includes(name)
}

async function main(): Promise<void> {
  if (selected('env')) checkEnv()
  if (selected('api')) await checkApi()
  if (selected('refresh')) await checkRefresh()
  if (selected('browser')) checkBrowser()
  if (selected('agent')) checkAgent()
  if (selected('sandbox')) checkSandbox()
  printReport()
}

main().catch((e) => {
  console.error('[selfcheck] 未捕获异常:', e)
  process.exit(1)
})
