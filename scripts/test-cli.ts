/**
 * 只读诊断 CLI 测试(issue #22)。
 *
 * 口径(issue 验收要求):不能只断言 mock 客户端函数——本测试启动**隔离的真实
 * api 进程**(spawn tsx src/server.ts,隔离 env 指进临时目录)+ spawn **真实
 * CLI 进程**(npx tsx scripts/web2rss-cli.ts),stdout 解析 JSON 核对服务端
 * fixture。覆盖:
 *   - 无记录(空结果)/未知字段(null 保留)/404/401/403/500/连接拒绝/超时/格式错误
 *   - 分页上限、密钥/日志脱敏
 *   - worker 心跳过期 → status 标 worker 异常而非整体 healthy
 *   - ready 站 ≠ 健康 RSS(hasRss/rssItems 语义保留)
 *   - 默认 CLI 请求不触发 scraper/DSH/模型/核验/写库(只读断言:任务/运行/告警数不变)
 * 不访问外部站点、不碰真实 sites/ 与真实库(isolateTest 全隔离;服务进程
 * stdio 接管、日志走 W2RSS_TEST_NO_LOG 静默形态)。
 *
 * 跑法:npx tsx --test scripts/test-cli.ts(默认测试集成员,挂 check.yml)
 */
import { isolateTest, isolatedRoot } from './test-harness.js'
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

const DB_FILE = isolateTest()
const ROOT = isolatedRoot()!
const SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)))
const REPO = path.resolve(SCRIPTS, '..')
const CLI = path.join(REPO, 'scripts', 'web2rss-cli.ts')
// tsx 直接入口(node_modules/tsx/dist/cli.mjs):不用 npx 包装——npx 的进程链
// (npm exec → tsx → node)不转发 SIGTERM,after() 杀不掉子进程会让测试运行器
// 挂起(实测)。直接 spawn node + cli.mjs,SIGTERM 直达目标进程。
const TSX_BIN = path.join(REPO, 'node_modules', 'tsx', 'dist', 'cli.mjs')

// 隔离端口:避开生产 8188(测试绝不碰生产服务)。随机高位端口。
const PORT = 18222 + Math.floor(Math.random() * 2000)
const BASE = `http://127.0.0.1:${PORT}`

// ---- 服务进程管理 ----

let serverProc: ReturnType<typeof spawn> | null = null

function startServer(): Promise<void> {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      W2RSS_DB_FILE: DB_FILE,
      W2RSS_SITES_DIR: path.join(ROOT, 'sites'),
      W2RSS_LOGS_DIR: path.join(ROOT, 'logs'),
      W2RSS_VERIFY_DIR: path.join(ROOT, 'verify'),
      W2RSS_PORT: String(PORT),
      W2RSS_HOST: '127.0.0.1',
      // 测试静默形态:不启 pino-roll transport(见 server.ts 注释)。
      W2RSS_TEST_NO_LOG: '1',
      // SSRF 防护放行本地假服务(issue #29):测试建站点用 127.0.0.1,需显式放行。
      W2RSS_ALLOW_PRIVATE: '1',
    }
    const proc = spawn(process.execPath, [TSX_BIN, 'src/server.ts'], {
      cwd: REPO,
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    serverProc = proc
    let stderr = ''
    proc.stderr.on('data', (d) => { stderr += String(d).slice(0, 2000) })
    proc.on('exit', (code) => {
      if (code !== 0 && code !== null) reject(new Error(`server exited ${code}: ${stderr}`))
    })
    // 就绪探测:轮询 /api/health 直到通(最多 30s)。
    const t0 = Date.now()
    const probe = async () => {
      while (Date.now() - t0 < 30_000) {
        try {
          const r = await fetch(`${BASE}/api/health`)
          if (r.ok) return resolve()
        } catch { /* 未就绪 */ }
        await new Promise((r) => setTimeout(r, 250))
      }
      reject(new Error(`server not ready in 30s: ${stderr}`))
    }
    probe()
  })
}

function stopServer(): void {
  // 保留给异常路径(如 before 失败后 node:test 仍会跑 after;这里只兜底)。
  const proc = serverProc
  serverProc = null
  if (proc && proc.exitCode === null) proc.kill('SIGTERM')
}

// ---- CLI 子进程调用 ----

interface CliResult {
  code: number
  stdout: string
  stderr: string
  json: any | null
}

function runCli(args: string[], env: Record<string, string> = {}): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [TSX_BIN, CLI, ...args], {
      cwd: REPO,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    proc.stdout.on('data', (d) => { stdout += String(d) })
    proc.stderr.on('data', (d) => { stderr += String(d) })
    proc.on('error', reject)
    proc.on('exit', (code) => {
      let json: any = null
      try { json = JSON.parse(stdout) } catch { /* 非 JSON 输出(如 --help) */ }
      resolve({ code: code ?? -1, stdout, stderr, json })
    })
  })
}

/** 起一个按路径返回状态码的 mini server(模拟 401/403/500/非 JSON)。 */
async function withMiniServer(handler: (req: any, res: any) => void, fn: (base: string) => Promise<void>): Promise<void> {
  const mini = createServer(handler)
  await new Promise<void>((res) => mini.listen(0, '127.0.0.1', res))
  const addr = mini.address() as AddressInfo
  try {
    await fn(`http://127.0.0.1:${addr.port}`)
  } finally {
    mini.close()
  }
}

// ---- fixture:建站点/任务/告警/核验 ----

async function seedFixture(): Promise<void> {
  // 通过真实 api 进程建站点(POST /api/subscriptions)——同时验证写路径与
  // CLI 读路径对同一事实源一致。任务/告警/核验直接写隔离库(模拟历史状态)。
  const mk = async (slug: string, url: string, interest: string) => {
    const r = await fetch(`${BASE}/api/subscriptions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: slug, url, interest }),
    })
    assert.equal(r.status, 202, `create ${slug} failed`)
  }
  await mk('alpha', 'https://alpha.example.com/', '测试站点 alpha')
  await mk('beta', 'https://beta.example.com/', '测试站点 beta')
  // 直接改库:alpha → ready + rss 存在;beta → failed。
  const { getDb } = await import('../src/db.js')
  const d = getDb()
  const now = new Date().toISOString()
  d.prepare(`UPDATE sites SET status='ready', next_fetch_at=?, interval_minutes=720, fail_count=0, last_refresh_at=?, last_refresh_ok=1 WHERE slug='alpha'`).run(now, now)
  d.prepare(`UPDATE sites SET status='failed', fail_count=3, last_refresh_at=?, last_refresh_ok=0 WHERE slug='beta'`).run(now)
  // rss.xml:alpha 有(2 条目),beta 无(RSS 缺失语义)。
  fs.mkdirSync(path.join(ROOT, 'sites', 'alpha'), { recursive: true })
  fs.writeFileSync(path.join(ROOT, 'sites', 'alpha', 'rss.xml'),
    `<?xml version="1.0"?><rss><channel><title>alpha</title><item><title>t1</title></item><item><title>t2</title></item></channel></rss>`)
  // 任务:两个站点创建时 API 已各自动入队一条 pending generate(singleton);
  // 这里只补一条 alpha 的 failed refresh(带凭据形态 error,验证脱敏)。
  const insTask = d.prepare(`INSERT INTO tasks(site_uid, mode, queue, payload, status, attempts, enqueued_at, started_at, finished_at, error)
    VALUES ((SELECT uid FROM sites WHERE slug=?), ?, ?, '{}', ?, 0, ?, ?, ?, ?)`)
  insTask.run('alpha', 'refresh', 'refresh', 'failed', now, now, now, 'scraper 退出码 1: token=sk-*** 泄漏在错误里')
  // 告警:beta 一条 refresh_fail(带凭据形态 detail,验证脱敏)。
  d.prepare(`INSERT INTO alerts(site_uid, kind, detail, created_at, resolved)
    VALUES ((SELECT uid FROM sites WHERE slug='beta'), 'refresh_fail', '刷新失败 https://user:secret@beta.example.com/feed token=abc123456789', ?, 0)`).run(now)
  // 核验任务文件(verify list 读 VERIFY_DIR)。
  fs.writeFileSync(path.join(ROOT, 'verify', 'verify-demo.json'), JSON.stringify({
    taskId: 'verify-demo', interest: '测试', exclude: '', model: 'm', createdAt: now, done: false,
    sites: { alpha: { items: [{ title: 't', link: 'l', label: 'PASS' }], done: true } },
  }))
}

// ---- 测试 ----

before(async () => {
  await startServer()
  await seedFixture()
})

after(async () => {
  // 杀服务进程并等它真正退出(npx 包装会吞 SIGTERM 的坑已在 spawn 处绕开;
  // 这里再等 exit 事件,确保测试运行器退出时没有残留子进程占着事件循环)。
  const proc = serverProc
  serverProc = null
  if (proc && proc.exitCode === null) {
    proc.kill('SIGTERM')
    await new Promise((r) => {
      const t = setTimeout(r, 5000)
      proc.once('exit', () => { clearTimeout(t); r(undefined) })
    })
  }
})

test('status: API 在线 + worker 心跳', async () => {
  const r = await runCli(['status', '--json', '--base-url', BASE])
  assert.equal(r.code, 0, `stderr: ${r.stderr}`)
  assert.equal(r.json.ok, true)
  assert.equal(r.json.status.api, 'up')
  // worker 从未心跳(测试没起 worker)→ 必须标异常,不能整体 healthy。
  assert.equal(r.json.status.worker.alive, false)
  assert.notEqual(r.json.status.overall, 'healthy')
  assert.equal(typeof r.json.observedAt, 'string')
  assert.ok(Date.parse(r.json.observedAt) > 0)
  // 版本信息:目标实例 API 版本 + 部署 commit(未注入 = null,不冒充)。
  assert.equal(r.json.server.deployCommit, null)
  assert.ok(r.json.server.apiVersion)
})

test('status: 区分 worker 失联与 API 在线(心跳过期)', async () => {
  // 直接写一条过期心跳(200s 前),再查 status:API up 但 worker 异常。
  const { getDb } = await import('../src/db.js')
  const d = getDb()
  const old = new Date(Date.now() - 200_000).toISOString()
  d.prepare(`INSERT INTO worker_heartbeat(key, value, updated_at) VALUES ('last_tick_at', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`).run(old, old)
  const r = await runCli(['status', '--json', '--base-url', BASE])
  assert.equal(r.code, 0)
  assert.equal(r.json.status.api, 'up')
  assert.equal(r.json.status.worker.alive, false)
  assert.ok(r.json.status.worker.heartbeatAgeSec >= 190, `ageSec=${r.json.status.worker.heartbeatAgeSec}`)
  // 刷新心跳 → alive。
  const now = new Date().toISOString()
  d.prepare(`UPDATE worker_heartbeat SET value=?, updated_at=? WHERE key='last_tick_at'`).run(now, now)
  const r2 = await runCli(['status', '--json', '--base-url', BASE])
  assert.equal(r2.json.status.worker.alive, true)
  assert.equal(r2.json.status.overall, 'healthy')
})

test('sites list: 状态/RSS/刷新字段与 API 一致', async () => {
  const r = await runCli(['sites', 'list', '--json', '--base-url', BASE])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(r.json.ok, true)
  const byId = Object.fromEntries(r.json.sites.map((s: any) => [s.id, s]))
  assert.equal(byId.alpha.status, 'ready')
  assert.equal(byId.alpha.hasRss, true)
  assert.equal(byId.alpha.rssItems, 2)
  assert.equal(byId.beta.status, 'failed')
  assert.equal(byId.beta.hasRss, false)
  assert.equal(byId.beta.failCount, 3)
  // ready ≠ 健康 RSS:beta failed 且无 rss,字段如实(不伪装健康)。
  assert.equal(byId.beta.rssItems, 0)
})

test('sites list: --status 过滤 + --limit 有界', async () => {
  const r = await runCli(['sites', 'list', '--status', 'ready', '--json', '--base-url', BASE])
  assert.equal(r.code, 0)
  assert.ok(r.json.sites.every((s: any) => s.status === 'ready'))
  const r2 = await runCli(['sites', 'list', '--limit', '1', '--json', '--base-url', BASE])
  assert.equal(r2.code, 0)
  assert.equal(r2.json.sites.length, 1)
  assert.equal(r2.json.limit, 1)
  // 超上限 → 参数错误(退出码 2)。
  const r3 = await runCli(['sites', 'list', '--limit', '9999', '--json', '--base-url', BASE])
  assert.equal(r3.code, 2)
  assert.equal(r3.json.ok, false)
})

test('sites get: 详情含最近任务/feed 写入;404 退出码 4', async () => {
  const r = await runCli(['sites', 'get', 'alpha', '--json', '--base-url', BASE])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(r.json.ok, true)
  assert.equal(r.json.site.id, 'alpha')
  assert.ok(Array.isArray(r.json.site.runs))
  // 404:不存在的站点。
  const r404 = await runCli(['sites', 'get', 'nope', '--json', '--base-url', BASE])
  assert.equal(r404.code, 4)
  assert.equal(r404.json.error.httpStatus, 404)
})

test('tasks list: 过滤与失败分类(脱敏)', async () => {
  const r = await runCli(['tasks', 'list', '--status', 'failed', '--site', 'alpha', '--json', '--base-url', BASE])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(r.json.count, 1)
  const t = r.json.tasks[0]
  assert.equal(t.status, 'failed')
  assert.equal(t.slug, 'alpha')
  // 失败分类:error 摘要在,但凭据已打码。
  assert.ok(t.error.includes('scraper'))
  assert.ok(!t.error.includes('sk-***'), `error 泄漏凭据: ${t.error}`)
  assert.ok(t.error.includes('***'))
  // 全部任务:两个站点各一条 pending generate(API 自动入队)+ alpha failed refresh。
  const rAll = await runCli(['tasks', 'list', '--json', '--base-url', BASE])
  assert.equal(rAll.json.count, 3)
})

test('queue: busy 与 pending 列表', async () => {
  const r = await runCli(['queue', '--json', '--base-url', BASE])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(r.json.ok, true)
  assert.equal(typeof r.json.busy, 'boolean')
  assert.ok(Array.isArray(r.json.queue))
  assert.ok(r.json.queue.some((p: any) => p.id === 'alpha'))
})

test('alerts list: 分类与脱敏', async () => {
  const r = await runCli(['alerts', 'list', '--json', '--base-url', BASE])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(r.json.count, 1)
  const a = r.json.alerts[0]
  assert.equal(a.kind, 'refresh_fail')
  assert.ok(!a.detail.includes('user:secret'), `detail 泄漏凭据: ${a.detail}`)
  assert.ok(!a.detail.includes('abc123456789'), `detail 泄漏 token: ${a.detail}`)
  assert.ok(a.detail.includes('***'))
})

test('verify list: 核验任务状态(不发起核验)', async () => {
  const r = await runCli(['verify', 'list', '--json', '--base-url', BASE])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(r.json.count, 1)
  assert.equal(r.json.tasks[0].taskId, 'verify-demo')
  assert.equal(r.json.tasks[0].done, false)
})

test('capabilities: 本地可答,含命令/只读属性/版本/限制', async () => {
  const r = await runCli(['capabilities', '--json'])
  assert.equal(r.code, 0, r.stderr)
  assert.equal(r.json.ok, true)
  assert.ok(Array.isArray(r.json.commands))
  assert.ok(r.json.commands.every((c: any) => c.readOnly === true))
  assert.ok(r.json.supportedApiVersions.includes('1'))
  assert.ok(r.json.knownLimitations.length > 0)
  // 带连接选项时附目标实例信息。
  const r2 = await runCli(['capabilities', '--json', '--base-url', BASE])
  assert.equal(r2.code, 0)
  assert.equal(r2.json.target.target, BASE)
})

test('连接拒绝: 退出码 3,不报告为健康', async () => {
  // 未监听端口。
  const r = await runCli(['status', '--json', '--base-url', 'http://127.0.0.1:1'])
  assert.equal(r.code, 3)
  assert.equal(r.json.ok, false)
  assert.equal(r.json.error.code, 3)
})

test('超时: 退出码 3', async () => {
  // 指向不可路由 IP 触发连接超时;timeout 设下限 1000ms 控制时长。
  const r = await runCli(['status', '--json', '--base-url', 'http://10.255.255.1:9999', '--timeout-ms', '1000'])
  assert.equal(r.code, 3)
  assert.equal(r.json.ok, false)
})

test('HTTP 401/403/500: 错误体透传,退出码 4', async () => {
  // mini server 按路径首段(/401、/403、/500)返回对应状态码;CLI 请求的是
  // baseUrl + /api/health,即 <base>/401/api/health,首段就是状态码。
  await withMiniServer((req, res) => {
    const code = Number((req.url ?? '').match(/^\/(\d{3})/)?.[1] ?? 500)
    res.writeHead(code, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: `simulated ${code}` }))
  }, async (base) => {
    for (const code of [401, 403, 500]) {
      const r = await runCli(['status', '--json', '--base-url', `${base}/${code}`])
      assert.equal(r.code, 4, `code ${code} 应退出 4,实际 ${r.code}`)
      assert.equal(r.json.error.httpStatus, code)
    }
  })
})

test('格式错误响应: non-json 不崩溃、不假成功', async () => {
  await withMiniServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<html>not json</html>')
  }, async (base) => {
    const r = await runCli(['status', '--json', '--base-url', base])
    // 200 但非 JSON:status 命令必须报错,不能输出假 JSON 成功。
    assert.notEqual(r.code, 0)
    assert.ok(r.json === null || r.json.ok === false || r.json.status === undefined)
  })
})

test('空结果不等于失败: 无任务时退出码 0', async () => {
  const r = await runCli(['tasks', 'list', '--status', 'cancelled', '--json', '--base-url', BASE])
  assert.equal(r.code, 0)
  assert.equal(r.json.count, 0)
  assert.equal(r.json.ok, true)
})

test('只读保证: CLI 查询不触发任务/写库', async () => {
  const { getDb } = await import('../src/db.js')
  const d = getDb()
  const snap = () => ({
    tasks: Number((d.prepare('SELECT COUNT(*) n FROM tasks').get() as any).n),
    runs: Number((d.prepare('SELECT COUNT(*) n FROM runs').get() as any).n),
    alerts: Number((d.prepare('SELECT COUNT(*) n FROM alerts').get() as any).n),
  })
  const before = snap()
  // 跑一遍全部只读命令。
  for (const args of [
    ['status', '--json'], ['sites', 'list', '--json'], ['sites', 'get', 'alpha', '--json'],
    ['tasks', 'list', '--json'], ['queue', '--json'], ['alerts', 'list', '--json'], ['verify', 'list', '--json'],
  ]) {
    const r = await runCli([...args, '--base-url', BASE])
    assert.equal(r.code, 0, `${args.join(' ')}: ${r.stderr}`)
  }
  assert.deepEqual(snap(), before, 'CLI 查询改变了 DB 状态(违反只读)')
})

test('--help 与 --version', async () => {
  const h = await runCli(['--help'])
  assert.equal(h.code, 0)
  assert.ok(h.stdout.includes('status'))
  assert.ok(h.stdout.includes('capabilities'))
  const v = await runCli(['--version'])
  assert.equal(v.code, 0)
  assert.ok(v.stdout.trim().length > 0)
  const vj = await runCli(['--version', '--json'])
  assert.equal(vj.code, 0)
  assert.equal(vj.json.client.version, '0.1.0')
})

test('profile 凭据只走环境变量;profile 缺失/变量未设都明确报错', async () => {
  // profile 目录约定 ~/.web2rss/profiles/<name>.json;HOME 指隔离目录验证。
  const home = path.join(ROOT, 'home')
  const profileDir = path.join(home, '.web2rss', 'profiles')
  fs.mkdirSync(profileDir, { recursive: true })
  fs.writeFileSync(path.join(profileDir, 't.json'), JSON.stringify({ baseUrl: BASE, tokenEnv: 'W2RSS_TEST_TOKEN_MISSING' }))
  // ① profile 引用未设置的环境变量 → 退出码 2,明确报错。
  const r1 = await runCli(['status', '--json', '--profile', 't'], { HOME: home })
  assert.equal(r1.code, 2)
  assert.ok((r1.stderr + (r1.json?.error?.message ?? '')).includes('W2RSS_TEST_TOKEN_MISSING'))
  // ② profile 文件不存在 → 退出码 2。
  const r2 = await runCli(['status', '--json', '--profile', 'nope'], { HOME: home })
  assert.equal(r2.code, 2)
  // ③ 设置变量后带凭据请求正常(服务无鉴权,头被忽略;验证链路不炸)。
  const r3 = await runCli(['status', '--json', '--profile', 't'], { HOME: home, W2RSS_TEST_TOKEN_MISSING: 'x' })
  assert.equal(r3.code, 0, r3.stderr)
  assert.equal(r3.json.ok, true)
})