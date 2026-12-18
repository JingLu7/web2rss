/**
 * 部署就绪自检的回归测试(issue #4,2026-12-18)。
 *
 * 守行为不守写法(测试书原则):断言「产物/状态」,不断言内部常量与私有函数。
 * 覆盖本次改动的四个可观察承诺:
 *  1. 运行时依赖归位:fastify/@fastify/static/tsx/pino/pino-roll/linkedom 必须在
 *     dependencies(而非 devDependencies)——只装生产依赖也要能起服务/跑刷新/写日志;
 *     engines 声明 node:sqlite 所需的最低版本(>=22.5.0)。
 *  2. refresh 不再硬编码 npx:gen-rss 走 TSX_BIN 缓存(源码级断言,不跑真实刷新)。
 *  3. .env.example 存在、不含凭据、且被 Git 追踪(模板可被新机器拿到);.env 仍被忽略。
 *  4. selfcheck 脚本存在且可被 tsx 解析(--help 不炸;真跑五项由人工/CI 冒烟,
 *     这里只守「脚本在、入口对、不依赖外部站点」)。
 *
 * 跑法: cd web2rss && W2RSS_DB_FILE=/tmp/w2rss-deploy.db npx tsx --test scripts/test-deploy-readiness.ts
 * 零外部站点、零真实库、零真实 sites/ 触碰(纯静态断言 + 一次 tsx 语法解析)。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const readJson = (p: string) => JSON.parse(fs.readFileSync(p, 'utf8'))
const readText = (p: string) => fs.readFileSync(p, 'utf8')

// ---------- 1. 运行时依赖归位 ----------

test('运行必需包都在 dependencies(只装生产依赖也能跑)', () => {
  const pkg = readJson(path.join(ROOT, 'package.json'))
  const deps = pkg.dependencies ?? {}
  const devDeps = pkg.devDependencies ?? {}
  // 这些包是启动/刷新/日志链路的运行必需项,缺失即「仅安装生产依赖无法启动」。
  const runtime = ['fastify', '@fastify/static', 'tsx', 'pino', 'pino-roll', 'linkedom']
  for (const name of runtime) {
    assert.ok(name in deps, `${name} 应在 dependencies(运行必需,不能只在 devDependencies)`)
    assert.ok(!(name in devDeps), `${name} 不应同时留在 devDependencies`)
  }
  // typescript/@types/node 是纯开发期(类型检查),留 devDependencies 是对的。
  assert.ok('typescript' in devDeps, 'typescript 应留 devDependencies(仅类型检查用)')
  assert.ok('@types/node' in devDeps, '@types/node 应留 devDependencies')
})

test('engines 声明 node:sqlite 所需最低 Node(>=22.5.0)', () => {
  const pkg = readJson(path.join(ROOT, 'package.json'))
  const nodeSpec = pkg.engines?.node
  assert.ok(nodeSpec, 'package.json 应声明 engines.node(node:sqlite 自 v22.5.0 引入)')
  // 形如 >=22.5.0;抽出主次版本断言下限不低于 22.5。
  const m = /(\d+)\.(\d+)/.exec(nodeSpec)
  assert.ok(m, `engines.node 应含版本号,实际:${nodeSpec}`)
  const maj = Number(m[1])
  const min = Number(m[2])
  assert.ok(maj > 22 || (maj === 22 && min >= 5),
    `engines.node 下限应 >=22.5.0(node:sqlite 引入版本),实际:${nodeSpec}`)
})

test('运行必需包真实可解析(防声明与安装漂移)', async () => {
  // createRequire 只解析不加载;缺任何一个说明 node_modules 与 package.json 不一致。
  const { createRequire } = await import('node:module')
  const req = createRequire(path.join(ROOT, 'noop.cjs'))
  for (const name of ['fastify', '@fastify/static', 'tsx', 'pino', 'pino-roll', 'linkedom']) {
    assert.doesNotThrow(() => req.resolve(name), `${name} 应能在 node_modules 解析到`)
  }
})

// ---------- 2. refresh 不再硬编码 npx ----------

test('refresh 的 gen-rss 走 TSX_BIN 缓存,不再硬编码 npx', () => {
  const src = readText(path.join(ROOT, 'src', 'refresh.ts'))
  // 去掉注释行再断言(注释里会提到 npx 的历史说明)。
  const code = src.split('\n')
    .filter((l) => !l.trim().startsWith('*') && !l.trim().startsWith('//') && !l.trim().startsWith('/*'))
    .join('\n')
  // gen-rss 这一步必须经 scraperCmd(TSX_BIN 缓存),不能再出现 run('npx', ...)。
  assert.ok(!/run\(\s*'npx'/.test(code), 'refresh 不应再硬编码 run(\'npx\', ...) 跑子进程')
  assert.ok(/scraperCmd\(\s*'scripts\/gen-rss\.ts'\s*\)/.test(code),
    'gen-rss 应复用 scraperCmd(TSX_BIN 缓存),避免 npx 临时解析/下载')
})

// ---------- 3. .env.example ----------

test('.env.example 存在、被 Git 追踪、不含真实凭据', () => {
  const examplePath = path.join(ROOT, '.env.example')
  assert.ok(fs.existsSync(examplePath), '.env.example 应存在(新机器照它填环境)')
  const content = readText(examplePath)
  // 模板应列出关键变量(注释形式),但不含任何真实值/凭据。
  for (const key of ['W2RSS_PORT', 'W2RSS_DB_FILE', 'W2RSS_DSH_BIN', 'W2RSS_DSH_HOME', 'W2RSS_DSH_SRC_HOME']) {
    assert.ok(content.includes(key), `.env.example 应提到 ${key}`)
  }
  // 凭据红线:不得出现真实密钥/webhook/密码字样的赋值。
  assert.ok(!/sk-[A-Za-z0-9]{10,}/.test(content), '.env.example 不得含真实密钥')
  assert.ok(!/https:\/\/oapi\.dingtalk\.com\/robot\/send\?access_token=[A-Za-z0-9]/.test(content),
    '.env.example 不得含真实钉钉 webhook token')
  // .env.example 必须被 Git 追踪(否则新机器 clone 拿不到模板)。
  const ls = spawnSync('git', ['ls-files', '--error-unmatch', '.env.example'], { cwd: ROOT, encoding: 'utf8' })
  assert.equal(ls.status, 0, '.env.example 应被 Git 追踪(git ls-files 应能找到)')
  // .env(真实凭据落点)必须仍被忽略。
  const ig = spawnSync('git', ['check-ignore', '.env'], { cwd: ROOT, encoding: 'utf8' })
  assert.equal(ig.status, 0, '.env 应被 .gitignore 忽略(防凭据入库)')
})

// ---------- 4. selfcheck 脚本 ----------

test('selfcheck 脚本存在、有 selfcheck 入口、可被解析', () => {
  const pkg = readJson(path.join(ROOT, 'package.json'))
  assert.ok(pkg.scripts?.selfcheck, 'package.json 应有 selfcheck 脚本入口')
  const scPath = path.join(ROOT, 'scripts', 'selfcheck.ts')
  assert.ok(fs.existsSync(scPath), 'scripts/selfcheck.ts 应存在')

  // 语法可解析且不执行:node --experimental-strip-types --check 只解析不跑,
  // 语法错非零退出。不真跑五项(那会起进程/触网),五项冒烟由人工/CI 做。
  const r = spawnSync(process.execPath, ['--experimental-strip-types', '--check', scPath], {
    cwd: ROOT, encoding: 'utf8', timeout: 30_000,
  })
  assert.equal(r.status, 0, `selfcheck.ts 应能通过语法解析(--check):${(r.stderr || r.stdout).slice(-300)}`)
})
