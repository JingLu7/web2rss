#!/usr/bin/env node
/**
 * 16 并发 refresh 内存压测(2026-12-10 意见书#4,执行书第 3 批)。
 *
 * 目的:复核 refresh 并发 16 的内存峰值 vs 系统可用内存(深度研究书交叉发现 3:
 * 16 并发 tsx 的峰值未压测;ollama 只驻 qwen4、无其他大模型时结果才有参考意义)。
 *
 * 做法:spawn N 个真实 scraper(`node_modules/.bin/tsx sites/<id>/scraper.ts`),
 * 每 500ms 采样一次系统 MemAvailable/SwapFree 与各子进程 RSS,跑完出报告。
 * 零 DB 写入; scraper 本身会抓外网,与生产 refresh 同。
 *
 * 用法: npx tsx scripts/stress-refresh.ts [并发数,默认 16] [站点数,默认 16]
 * 前置:ollama ps 只驻 qwen4(或无大模型);报告落 reports/stress-report.json。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx')
const SAMPLE_MS = 500
const PER_SITE_TIMEOUT_MS = 10 * 60_000 // 单站最长 10min(refresh 轨同款上限)

const concurrency = Number(process.argv[2]) || 16
const siteCount = Number(process.argv[3]) || 16

interface SysSample { t: number; memAvailableKb: number; swapFreeKb: number; childSumKb: number }
interface SiteResult { slug: string; code: number; rssPeakKb: number; durMs: number; err: string }

function meminfo(): { memAvailableKb: number; swapFreeKb: number } {
  const txt = fs.readFileSync('/proc/meminfo', 'utf8')
  const grab = (k: string) => Number(txt.match(new RegExp(`^${k}:\\s+(\\d+)`, 'm'))?.[1] ?? 0)
  return { memAvailableKb: grab('MemAvailable'), swapFreeKb: grab('SwapFree') }
}

function procRssKb(pid: number): number {
  try {
    const statm = fs.readFileSync(`/proc/${pid}/statm`, 'utf8').split(' ')
    return Number(statm[1]) * 4 // 页 -> KB(x86 页 4KB)
  } catch {
    return 0
  }
}

async function main() {
  // 选站点:有 scraper.ts 的站,按 slug 排序取前 N
  const sites = fs.readdirSync(path.join(ROOT, 'sites'), { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(ROOT, 'sites', e.name, 'scraper.ts')))
    .map((e) => e.name)
    .sort()
    .slice(0, siteCount)
  if (sites.length < concurrency) {
    console.error(`站点不足:只有 ${sites.length} 个有 scraper.ts,需要 ${concurrency}`)
    process.exit(2)
  }

  const base = meminfo()
  console.error(`[stress] 并发 ${concurrency} × ${sites.length} 站;基线 MemAvailable=${(base.memAvailableKb / 1024 / 1024).toFixed(2)}GB SwapFree=${(base.swapFreeKb / 1024 / 1024).toFixed(2)}GB;cpu=${os.cpus().length}`)

  const samples: SysSample[] = []
  const results: SiteResult[] = []
  const peakBySlug = new Map<string, number>()
  const children = new Map<number, string>() // pid -> slug
  let idx = 0
  let stop = false
  let minMemAvailableKb = Infinity
  let minSwapFreeKb = Infinity
  let peakChildRssKb = 0
  let peakChildrenSumKb = 0

  const sampler = setInterval(() => {
    if (stop) return
    const m = meminfo()
    if (m.memAvailableKb < minMemAvailableKb) minMemAvailableKb = m.memAvailableKb
    if (m.swapFreeKb < minSwapFreeKb) minSwapFreeKb = m.swapFreeKb
    let childSum = 0
    for (const [pid, slug] of children) {
      const rss = procRssKb(pid)
      if (rss <= 0) continue
      childSum += rss
      const cur = peakBySlug.get(slug) ?? 0
      if (rss > cur) peakBySlug.set(slug, rss)
      if (rss > peakChildRssKb) peakChildRssKb = rss
    }
    if (childSum > peakChildrenSumKb) peakChildrenSumKb = childSum
    samples.push({ t: Date.now(), memAvailableKb: m.memAvailableKb, swapFreeKb: m.swapFreeKb, childSumKb: childSum })
  }, SAMPLE_MS)

  function spawnOne(slug: string): Promise<void> {
    return new Promise((resolve) => {
      const t0 = Date.now()
      const child = spawn(TSX, [path.join('sites', slug, 'scraper.ts')], { cwd: ROOT, stdio: ['ignore', 'ignore', 'pipe'] })
      let err = ''
      child.stderr.on('data', (d) => { err += d })
      const pid = child.pid
      if (pid !== undefined) children.set(pid, slug)
      const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* gone */ } }, PER_SITE_TIMEOUT_MS)
      const finish = (code: number | null, errorMsg: string) => {
        clearTimeout(timer)
        if (pid !== undefined) children.delete(pid)
        results.push({ slug, code: code ?? -1, rssPeakKb: peakBySlug.get(slug) ?? 0, durMs: Date.now() - t0, err: errorMsg })
        resolve()
      }
      child.on('close', (code) => finish(code, err.slice(-300)))
      child.on('error', (e) => finish(-1, 'spawn error: ' + e.message))
    })
  }

  // 池调度:同时最多 concurrency 个
  const workers = Array.from({ length: concurrency }, async () => {
    while (idx < sites.length && !stop) {
      const slug = sites[idx++]
      await spawnOne(slug)
    }
  })
  await Promise.all(workers)
  stop = true
  clearInterval(sampler)

  const ok = results.filter((r) => r.code === 0).length
  const failed = results.filter((r) => r.code !== 0)
  const report = {
    at: new Date().toISOString(),
    concurrency,
    siteCount: sites.length,
    cpuCores: os.cpus().length,
    baseline: { memAvailableGb: +(base.memAvailableKb / 1024 / 1024).toFixed(2), swapFreeGb: +(base.swapFreeKb / 1024 / 1024).toFixed(2) },
    minMemAvailableGb: +(minMemAvailableKb / 1024 / 1024).toFixed(2),
    minSwapFreeGb: +(minSwapFreeKb / 1024 / 1024).toFixed(2),
    peakSingleChildRssGb: +(peakChildRssKb / 1024 / 1024).toFixed(2),
    peakChildrenSumGb: +(peakChildrenSumKb / 1024 / 1024).toFixed(2),
    ok,
    failedCount: failed.length,
    failed: failed.map((f) => ({ slug: f.slug, code: f.code, err: f.err.slice(0, 160) })),
    perSite: results.map((r) => ({ slug: r.slug, code: r.code, rssPeakMb: Math.round(r.rssPeakKb / 1024), durS: Math.round(r.durMs / 1000) })),
    samples: samples.length,
  }
  fs.mkdirSync(path.join(ROOT, 'reports'), { recursive: true })
  fs.writeFileSync(path.join(ROOT, 'reports', 'stress-report.json'), JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify(report, null, 2))
  process.exit(failed.length ? 1 : 0)
}

main().catch((e) => { console.error(e); process.exit(1) })
