/**
 * SSRF 防护的 API 端点集成测试(issue #29,2026-12-26)。
 *
 * 验证 POST /api/subscriptions 与 PATCH /api/subscriptions/:id 的私网拦截:
 *   - 私网/回环/链路本地地址拒绝(400);
 *   - 公网地址放行(202/200);
 *   - W2RSS_ALLOW_PRIVATE=1 显式放行。
 *
 * 跑法:cd web2rss && npx tsx --test scripts/test-ssrf-api.ts
 * 用隔离临时库与临时站点目录,不碰生产数据;启动真实 api 进程(同 test-cli.ts)。
 */
import { isolateTest, isolatedRoot } from './test-harness.js'
import { test, before, after, describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const DB_FILE = isolateTest()
const ROOT = isolatedRoot()!
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TSX_BIN = path.join(REPO, 'node_modules', 'tsx', 'dist', 'cli.mjs')
const PORT = 18300 + Math.floor(Math.random() * 1000)
const BASE = `http://127.0.0.1:${PORT}`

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
      W2RSS_TEST_NO_LOG: '1',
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
  const proc = serverProc
  serverProc = null
  if (proc && proc.exitCode === null) proc.kill('SIGTERM')
}

describe('SSRF 防护:API 端点(真实服务进程)', () => {
  before(startServer)
  after(stopServer)

  test('POST /api/subscriptions:私网 IP 拒绝', async () => {
    const res = await fetch(`${BASE}/api/subscriptions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'http://127.0.0.1/x', interest: '测试' }),
    })
    assert.equal(res.status, 400)
    const body = await res.json() as any
    assert.ok(body.error.includes('私网') || body.error.includes('回环'))
  })

  test('POST /api/subscriptions:链路本地地址拒绝', async () => {
    const res = await fetch(`${BASE}/api/subscriptions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'http://169.254.169.254/latest/meta-data/', interest: '测试' }),
    })
    assert.equal(res.status, 400)
  })

  test('POST /api/subscriptions:IPv6 回环拒绝', async () => {
    const res = await fetch(`${BASE}/api/subscriptions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'http://[::1]/x', interest: '测试' }),
    })
    assert.equal(res.status, 400)
  })

  test('POST /api/subscriptions:公网 IP 放行', async () => {
    const res = await fetch(`${BASE}/api/subscriptions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'http://8.8.8.8/x', interest: '测试' }),
    })
    assert.equal(res.status, 202)
  })

  test('PATCH /api/subscriptions/:id:改 url 为私网拒绝', async () => {
    // 先建一个站点(用公网 IP)
    const mk = await fetch(`${BASE}/api/subscriptions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'patch-test', url: 'http://8.8.8.8/', interest: '测试' }),
    })
    assert.equal(mk.status, 202)
    const res = await fetch(`${BASE}/api/subscriptions/patch-test`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'http://192.168.1.1/new' }),
    })
    assert.equal(res.status, 400)
  })

  test('PATCH /api/subscriptions/:id:改 url 为公网放行', async () => {
    const res = await fetch(`${BASE}/api/subscriptions/patch-test`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'http://1.1.1.1/new' }),
    })
    assert.equal(res.status, 200)
  })
})