/**
 * issue #5 验收:模型/端点配置统一收口(src/model-config.ts)。
 * 跑法:W2RSS_DB_FILE=/tmp/w2rss-model-config-test.db npx tsx --test scripts/test-model-config.ts
 * 验证点(issue #5 测试方式):
 *  1. 默认配置:无 env 时端点=127.0.0.1:11434、模型=qwen4-35b-a3b:latest;
 *     生成补丁渲染出该端点(/v1)与模型。
 *  2. 仅 W2RSS_MODEL:生成模型被覆盖,核验模型回落跟随。
 *  3. W2RSS_MODEL + W2RSS_VERIFY_MODEL:核验模型独立于生成模型。
 *  4. 端点切换同时影响生成(补丁 baseURL)与核验(judge 请求 URL 带 mock 服务
 *     收到的路径)——两条链路同源。
 *  5. 非法 OLLAMA_URL:在发出任何请求/spawn 之前抛错(runAgent 抛错且 DB 无
 *     记录、agent.log 未写;judge 抛错且 mock 服务 0 请求)。
 *  6. 并发不同配置:两个配置各生成一个隔离补丁文件,内容互不覆盖;同配置
 *     重复生成落同一文件(内容哈希命名幂等)。
 *  7. 诊断隐藏凭据:URL userinfo 打码,诊断串不含凭据。
 *  8. runAgent 实际传的 --patch 是运行时生成的隔离补丁(假 dsh 捕获 argv),
 *     且 agent.log 段头第二行带脱敏后的模型配置。
 * 不烧 LLM:DSH_BIN 指向假脚本(把 argv+stdin 落盘后退出);核验用本地假
 * ollama(127.0.0.1 随机端口,返回 UNKNOWN)。零外部站点访问。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// 临时库(与其它测试同模式:import 前设好 W2RSS_DB_FILE)
const DB_FILE = process.env.W2RSS_DB_FILE || '/tmp/w2rss-model-config-test.db'
for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
  try { fs.unlinkSync(f) } catch { /* 首次 */ }
}
process.env.W2RSS_DB_FILE = DB_FILE

// 隔离补丁目录:runAgent/writeModelPatch 默认写 runtime/model-patches/(gitignore),
// 测试改指临时目录,不碰仓库内运行时产物。
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'w2rss-model-cfg-'))
process.env.W2RSS_MODEL_PATCH_DIR = path.join(TMP, 'patches')

// 假 dsh:捕获 argv + stdin 落盘,输出成功结果行 exit 0。
const FAKE_DIR = path.join(TMP, 'fake')
fs.mkdirSync(FAKE_DIR, { recursive: true })
const CAPTURE_FILE = path.join(FAKE_DIR, 'capture.json')
const fakeBin = path.join(FAKE_DIR, 'fake-dsh.js')
fs.writeFileSync(fakeBin, `
const fs = require('fs')
let data = ''
process.stdin.on('data', (c) => (data += c))
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(CAPTURE_FILE)}, JSON.stringify({ argv: process.argv.slice(2), stdin: data }))
  process.stdout.write(JSON.stringify({ type: 'final', text: 'WEB2RSS_RESULT:ok 完成' }) + '\\n')
  process.exit(0)
})
`)
process.env.W2RSS_DSH_BIN = fakeBin

// 本地假 ollama:记录收到的请求路径与 model,判定一律返回 UNKNOWN(不烧 LLM)。
const fakeHits: Array<{ url: string; model: string }> = []
const ollamaSrv = http.createServer((req, res) => {
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => {
    let model = ''
    try { model = String((JSON.parse(body) as { model?: unknown }).model ?? '') } catch { /* ignore */ }
    fakeHits.push({ url: req.url ?? '', model })
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ message: { content: '{"label":"UNKNOWN","reason":"test"}' } }))
  })
})
await new Promise<void>((r) => ollamaSrv.listen(0, '127.0.0.1', r))
const FAKE_OLLAMA = `http://127.0.0.1:${(ollamaSrv.address() as any).port}`

// 模块导入(import 前 env 已设好;model-config 顶层的 pipeline/.env 加载不覆盖
// 这里显式传入的 env)。
const {
  resolveModelConfig, renderModelPatch, writeModelPatch, normalizeOllamaUrl,
  maskCredentials, describeModelConfig, DEFAULT_MODEL, DEFAULT_OLLAMA_URL,
} = await import('../src/model-config.js')
const { createSite, getDb, getSiteBySlug } = await import('../src/db.js')
const { runAgent } = await import('../src/runner.js')
const { runVerify, verifyModel } = await import('../scripts/verify.js')

/** 清掉本测试的 env 痕迹,回到干净基线(每个用例自己设)。 */
function cleanEnv() {
  delete process.env.OLLAMA_URL
  delete process.env.W2RSS_MODEL
  delete process.env.W2RSS_VERIFY_MODEL
}

/** 造一个测试站点目录(带新鲜 rss.xml,让 runAgent 成功判定走通)。 */
const RSS = '<?xml version="1.0"?><rss><channel><item><title>t</title></item></channel></rss>'
function freshSite(slug: string): string {
  const dir = path.join(ROOT, 'sites', slug)
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'rss.xml'), RSS)
  createSite({ slug, url: 'https://fake.example.com/', interest: '测试' })
  return dir
}

// ---------------------------------------------------------------------------
// 1-3. 解析与渲染:默认 / 仅 W2RSS_MODEL / W2RSS_MODEL+W2RSS_VERIFY_MODEL
// ---------------------------------------------------------------------------

test('默认配置:端点 127.0.0.1:11434、模型 qwen4-35b-a3b:latest、核验回落跟随', () => {
  cleanEnv()
  const cfg = resolveModelConfig()
  assert.equal(cfg.ollamaUrl, 'http://127.0.0.1:11434')
  assert.equal(cfg.model, 'qwen4-35b-a3b:latest')
  assert.equal(cfg.verifyModel, 'qwen4-35b-a3b:latest')
  assert.equal(DEFAULT_MODEL, 'qwen4-35b-a3b:latest')
  assert.equal(DEFAULT_OLLAMA_URL, 'http://127.0.0.1:11434')
  assert.equal(verifyModel(), 'qwen4-35b-a3b:latest')
})

test('仅 W2RSS_MODEL:生成模型被覆盖,核验模型回落跟随', () => {
  cleanEnv()
  process.env.W2RSS_MODEL = 'qwen3.8-27b:latest'
  const cfg = resolveModelConfig()
  assert.equal(cfg.model, 'qwen3.8-27b:latest')
  assert.equal(cfg.verifyModel, 'qwen3.8-27b:latest')
  assert.equal(verifyModel(), 'qwen3.8-27b:latest')
  // 渲染进补丁的模型是 W2RSS_MODEL
  const patch = renderModelPatch(cfg)
  assert.match(patch, /model: qwen3\.8-27b:latest/)
})

test('W2RSS_MODEL + W2RSS_VERIFY_MODEL:核验模型独立于生成模型', () => {
  cleanEnv()
  process.env.W2RSS_MODEL = 'qwen3.8-27b:latest'
  process.env.W2RSS_VERIFY_MODEL = 'qwen3.5-9b:latest'
  const cfg = resolveModelConfig()
  assert.equal(cfg.model, 'qwen3.8-27b:latest')
  assert.equal(cfg.verifyModel, 'qwen3.5-9b:latest')
  assert.equal(verifyModel(), 'qwen3.5-9b:latest')
  const patch = renderModelPatch(cfg)
  assert.match(patch, /model: qwen3\.8-27b:latest/)
  // 核验专用模型只影响 verifyModel(),不改变生成补丁的模型(补丁候选列表里
  // 本来就有 qwen3.5-9b,故不断言"不含",只断言 agent-default 模型行)
  assert.ok(!/model: qwen3\.5-9b:latest/.test(patch), '生成补丁的默认模型行不应是核验专用模型')
})

test('端点归一化:末尾斜杠与 /v1 后缀等价;http/https 均可', () => {
  assert.equal(normalizeOllamaUrl('http://192.168.10.239:11434/'), 'http://192.168.10.239:11434')
  assert.equal(normalizeOllamaUrl('http://192.168.10.239:11434/v1'), 'http://192.168.10.239:11434')
  assert.equal(normalizeOllamaUrl('http://192.168.10.239:11434/v1/'), 'http://192.168.10.239:11434')
  assert.equal(normalizeOllamaUrl('https://ollama.example.com'), 'https://ollama.example.com')
  assert.equal(normalizeOllamaUrl('https://ollama.example.com/v1/'), 'https://ollama.example.com')
})

// ---------------------------------------------------------------------------
// 4. 端点切换同时影响生成与核验(两条链路同源)
// ---------------------------------------------------------------------------

test('端点切换:生成补丁 baseURL 与核验请求都走新端点', async () => {
  cleanEnv()
  process.env.OLLAMA_URL = FAKE_OLLAMA
  // 生成链路:补丁 baseURL 指向新端点(带 /v1)
  const patch = renderModelPatch(resolveModelConfig())
  assert.ok(patch.includes(`baseURL: ${FAKE_OLLAMA}/v1`), '补丁 baseURL 应含新端点 + /v1')
  // 核验链路:judge 请求发到新端点(本地假 ollama 收到 /api/chat)
  const slug = 'test-model-cfg-ep'
  freshSite(slug)
  const verifyDir = path.join(ROOT, 'verify')
  fs.mkdirSync(verifyDir, { recursive: true })
  try {
    fakeHits.length = 0
    await runVerify({ taskId: 'model-cfg-ep', interest: '测试', sites: [slug] })
    assert.ok(fakeHits.length > 0, '核验应请求本地假 ollama')
    assert.equal(fakeHits[0].url, '/api/chat', '核验应打到 /api/chat')
    assert.equal(fakeHits[0].model, 'qwen4-35b-a3b:latest')
    assert.ok(fs.readFileSync(path.join(ROOT, 'sites', slug, 'rss.xml'), 'utf8').includes('<rss>'))
  } finally {
    cleanEnv()
    fs.rmSync(path.join(ROOT, 'sites', slug), { recursive: true, force: true })
    fs.rmSync(path.join(verifyDir, 'model-cfg-ep.json'), { force: true })
    getDb().prepare('DELETE FROM sites WHERE slug = ?').run(slug)
    getDb().prepare('DELETE FROM runs WHERE site_uid NOT IN (SELECT uid FROM sites)').run()
  }
})

// ---------------------------------------------------------------------------
// 5. 非法 OLLAMA_URL:任何请求/子进程之前抛错
// ---------------------------------------------------------------------------

test('非法 OLLAMA_URL:runAgent 抛错且 DB/agent.log 未动;judge 抛错且 0 请求', async () => {
  cleanEnv()
  process.env.OLLAMA_URL = 'not a url'
  const slug = 'test-model-cfg-bad'
  freshSite(slug)
  const logPath = path.join(ROOT, 'sites', slug, 'agent.log')
  try {
    // runAgent:spawn 前解析配置即抛错——DB 无 run 记录、agent.log 未写
    await assert.rejects(() => runAgent({ mode: 'generate', id: slug, url: 'https://fake.example.com/', interest: '测试', exclude: '' }))
    assert.equal(fs.existsSync(logPath), false, '非法端点不应写 agent.log')
    const runs = getDb().prepare('SELECT COUNT(*) c FROM runs').get() as { c: number }
    assert.equal(runs.c, 0, '非法端点不应开 runs 记录')
    // judge:runVerify 在发请求前抛错,本地假 ollama 0 请求
    fakeHits.length = 0
    await assert.rejects(() => runVerify({ taskId: 'model-cfg-bad', interest: '测试', sites: [slug] }))
    assert.equal(fakeHits.length, 0, '非法端点不应发出任何核验请求')
  } finally {
    cleanEnv()
    fs.rmSync(path.join(ROOT, 'sites', slug), { recursive: true, force: true })
    getDb().prepare('DELETE FROM sites WHERE slug = ?').run(slug)
    getDb().prepare('DELETE FROM runs WHERE site_uid NOT IN (SELECT uid FROM sites)').run()
  }
})

test('其它非法输入:ftp/空串/不可解析 URL 都抛错', () => {
  assert.throws(() => normalizeOllamaUrl('ftp://127.0.0.1:11434'), /http\/https/)
  assert.throws(() => normalizeOllamaUrl(''), /为空/)
  assert.throws(() => normalizeOllamaUrl('::::'), /不是合法 URL/)
  // 低风险审查修复:畸形 URL 的报错文案不得原样回显 userinfo 凭据
  // (错误经 worker catch 落 tasks.error/日志,正是「诊断隐藏凭据」要防的泄漏面)。
  const err = (() => {
    try {
      normalizeOllamaUrl('http://user:pass@host.internal:bad')
      return ''
    } catch (e) {
      return String((e as Error).message)
    }
  })()
  assert.match(err, /不是合法 URL/, '畸形 URL 应抛"不是合法 URL"')
  assert.ok(!err.includes('user') && !err.includes('pass'), '报错文案不应含凭据')
  assert.ok(err.includes('***'), '报错文案应留打码标记')
})

// ---------------------------------------------------------------------------
// 6. 并发不同配置:隔离补丁;同配置幂等
// ---------------------------------------------------------------------------

test('不同配置各得一个隔离补丁文件;同配置重复生成落同一文件', () => {
  cleanEnv()
  const dir = path.join(TMP, 'isolation')
  process.env.OLLAMA_URL = 'http://192.168.10.239:11434'
  process.env.W2RSS_MODEL = 'qwen3.8-27b:latest'
  const a = writeModelPatch({ dir })
  process.env.W2RSS_MODEL = 'qwen4-35b-a3b:latest'
  const b = writeModelPatch({ dir })
  assert.notEqual(a.path, b.path, '不同配置应落不同补丁文件')
  // 用 agent-default 模型行断言(模板静态候选列表本来就含多个模型名,
  // 不能用 includes 判"含/不含"某个模型 id)
  assert.match(a.content, /model: qwen3\.8-27b:latest/)
  assert.match(b.content, /model: qwen4-35b-a3b:latest/)
  assert.ok(a.content.includes('192.168.10.239:11434/v1'), 'a 补丁 baseURL 应为实际端点')
  assert.ok(b.content.includes('192.168.10.239:11434/v1'), 'b 补丁 baseURL 应为实际端点')
  // 同配置重复生成:内容哈希命名,落同一文件(幂等)。显式传 a 的配置
  // (env 此刻是 b 的配置,直接 writeModelPatch() 会解析成 b)。
  const aCfg = { ollamaUrl: 'http://192.168.10.239:11434', model: 'qwen3.8-27b:latest', verifyModel: 'qwen3.8-27b:latest' }
  const a2 = writeModelPatch({ dir, cfg: aCfg })
  assert.equal(a2.path, a.path, '同配置应落同一补丁文件')
  assert.equal(a2.content, a.content)
  // 模板与渲染结果不含占位符
  assert.ok(!a.content.includes('{{'), '渲染结果不应含未替换占位符')
  assert.ok(!b.content.includes('{{'))
})

// ---------------------------------------------------------------------------
// 7. 诊断隐藏凭据
// ---------------------------------------------------------------------------

test('诊断打码:URL userinfo 不出现在诊断串里', () => {
  const masked = maskCredentials('http://user:pass@192.168.10.239:11434')
  assert.ok(!masked.includes('user') && !masked.includes('pass'), '打码后不应含凭据')
  assert.ok(masked.includes('***'), '打码应留 *** 标记')
  const desc = describeModelConfig({ ollamaUrl: 'http://user:pass@192.168.10.239:11434', model: 'm', verifyModel: 'm' })
  assert.ok(!desc.includes('user') && !desc.includes('pass'), '诊断串不应含凭据')
  // 无凭据 URL 原样
  assert.equal(maskCredentials('http://127.0.0.1:11434'), 'http://127.0.0.1:11434')
})

// ---------------------------------------------------------------------------
// 8. runAgent 实际传 --patch 隔离补丁;agent.log 段头带脱敏配置
// ---------------------------------------------------------------------------

test('runAgent:--patch 指向运行时隔离补丁;agent.log 段头第二行带模型配置', async () => {
  cleanEnv()
  process.env.OLLAMA_URL = FAKE_OLLAMA
  process.env.W2RSS_MODEL = 'qwen3.5-9b:latest'
  const slug = 'test-model-cfg-spawn'
  const siteDir = freshSite(slug)
  try {
    const r = await runAgent({ mode: 'generate', id: slug, url: 'https://fake.example.com/', interest: '测试', exclude: '' })
    assert.equal(r.ok, true, '假 dsh 成功路径应判 ok')
    // 假 dsh 捕获的 argv 应含 --patch <运行时补丁路径>
    const cap = JSON.parse(fs.readFileSync(CAPTURE_FILE, 'utf8')) as { argv: string[]; stdin: string }
    const pi = cap.argv.indexOf('--patch')
    assert.ok(pi >= 0, 'spawn 应带 --patch')
    const patchPath = cap.argv[pi + 1]
    assert.ok(patchPath.startsWith(process.env.W2RSS_MODEL_PATCH_DIR!), `--patch 应指向隔离补丁目录,实际 ${patchPath}`)
    assert.ok(fs.existsSync(patchPath), '补丁文件应已落盘')
    const patchContent = fs.readFileSync(patchPath, 'utf8')
    assert.ok(patchContent.includes(`baseURL: ${FAKE_OLLAMA}/v1`), '补丁 baseURL 应为实际端点')
    assert.ok(patchContent.includes('model: qwen3.5-9b:latest'), '补丁模型应为 W2RSS_MODEL')
    // agent.log 段头:第二行带脱敏后的模型配置
    const log = fs.readFileSync(path.join(siteDir, 'agent.log'), 'utf8')
    assert.match(log, /=== run \d+ generate /, '段头格式不应被破坏')
    assert.ok(log.includes('model ollama='), '段头第二行应带模型配置')
    assert.ok(log.includes(`ollama=${FAKE_OLLAMA}`), '段头配置应含实际端点')
    assert.ok(log.includes('model=qwen3.5-9b:latest'), '段头配置应含实际模型')
  } finally {
    cleanEnv()
    fs.rmSync(siteDir, { recursive: true, force: true })
    getDb().prepare('DELETE FROM sites WHERE slug = ?').run(slug)
    getDb().prepare('DELETE FROM runs WHERE site_uid NOT IN (SELECT uid FROM sites)').run()
  }
})

test('清理:删临时目录', () => {
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch { /* ignore */ }
  ollamaSrv.close()
})
