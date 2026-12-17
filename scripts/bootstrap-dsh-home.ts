#!/usr/bin/env tsx
// 一次性布置可写的 DSH_HOME:
//   1. 目录 + pnpm-workspace.yaml(profile 初始化需要)
//   2. 从会话 DSH_HOME(/data/taoming/.dsh,只读)复制 .credentials.yaml(模型凭据)
//   3. 跑一次 headless 小任务触发 headless profile 自动初始化
// 幂等,可重复执行。
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { DSH_HOME, DSH_BIN } from '../src/config.js'

// 2026-12-11 06-task 执行书问题三:SRC_HOME 走 env(W2RSS_DSH_SRC_HOME),
// 缺省兜底现路径;凭据复制改"每次覆盖复制 + chmod 600"——原来的幂等检查
// ("副本不存在才复制")会让源凭据更新后副本停留在旧版(06-task 实测:源 12-09
// 新、副本 12-04 旧,md5 已漂移),覆盖复制一次改动永久消除"双份漂移"。
const SRC_HOME = process.env.W2RSS_DSH_SRC_HOME || '/data/taoming/.dsh'

fs.mkdirSync(DSH_HOME, { recursive: true })

const ws = path.join(DSH_HOME, 'pnpm-workspace.yaml')
if (!fs.existsSync(ws)) {
  fs.writeFileSync(ws, 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n')
  console.log(`[bootstrap] wrote ${ws}`)
}

const credSrc = path.join(SRC_HOME, '.credentials.yaml')
const credDst = path.join(DSH_HOME, '.credentials.yaml')
if (fs.existsSync(credSrc)) {
  fs.copyFileSync(credSrc, credDst)
  fs.chmodSync(credDst, 0o600)
  console.log(`[bootstrap] credentials synced (overwrite) -> ${credDst}`)
}

console.log('[bootstrap] initializing headless profile via a trivial task ...')
const r = spawnSync('node', [DSH_BIN, '--profile', 'headless', 'reply with exactly: ok'], {
  env: { ...process.env, DSH_HOME, DSH_PROFILE: 'headless', DSH_PERMISSION_MODE: 'danger-full-access' },
  encoding: 'utf8',
  timeout: 5 * 60_000,
})
process.stdout.write(r.stdout ?? '')
if (r.stderr) process.stderr.write(r.stderr)
if (r.status !== 0) {
  console.error(`[bootstrap] headless init failed (exit ${r.status}); check DSH_HOME=${DSH_HOME}`)
  process.exit(1)
}
console.log('[bootstrap] done. headless profile initialized.')
