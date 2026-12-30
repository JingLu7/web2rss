import fs from 'node:fs'
import path from 'node:path'

/**
 * 半截任务清扫的存活确认(2026-12-25 issue #25):sweepStaleTasks 此前只看
 * agent.log 静默 20min 就标 failed,不确认子进程死活——dsh 模型补丁允许"单
 * LLM 流空闲 2h"(长 prompt prefill 在本机 ~300 tok/s 下轻松超 20min 无输出),
 * 此时任务被误标 failed:重试预算照烧、真 agent 收尾写不回、同站互斥被解除
 * (issue 正文后果 ①②③)。
 *
 * 机制:worker 认领任务执行前把 agent 子进程 pid 登记到
 * sites/<slug>/agent-run.json,子进程退出后清掉;清扫器读登记 + 探测存活:
 *  - 存活(或登记缺失但任务未超龄)→ 不标 failed,跳过等下一轮;
 *  - 已死/登记缺失且任务超龄 → 才标 failed(兜底路径,与 startupSweep 同语义)。
 *
 * 为什么用文件而不是 DB 列:worker 与 agent 子进程同机,登记文件走站点目录
 * (sites/<id>/agent.log 同款形态),不碰 DB schema——AGENTS.md 红线:DB schema
 * 与迁移策略属架构改动,须开卡;文件登记零 schema 变更,且重启后残留文件
 * (pid 已死)天然表达"进程没了"。
 *
 * 并发纪律:同站任务互斥(claimTask NOT EXISTS)保证同一时刻每站最多一个
 * agent 子进程,登记文件单一写方(worker 进程),读方是 sweepStaleTasks,
 * 无并发写竞争。
 */

/** agent 子进程登记文件名(sites/<slug>/ 下,与 agent.log 同目录)。 */
export const AGENT_RUN_FILE = 'agent-run.json'

export interface AgentRunReg {
  pid: number
  mode: string
  startedAt: string
}

function regPath(slug: string, sitesDir: string): string {
  return path.join(sitesDir, slug, AGENT_RUN_FILE)
}

/**
 * 登记 agent 子进程(worker 在 runAgent 前调用)。
 * 写失败不抛异常(登记只是加速收敛,登记丢了还有超龄兜底),失败只 console.error 记日志,不记 degraded。
 */
export function registerAgentProc(
  sitesDir: string,
  slug: string,
  pid: number,
  mode: string,
): void {
  try {
    fs.mkdirSync(path.join(sitesDir, slug), { recursive: true })
    const reg: AgentRunReg = { pid, mode, startedAt: new Date().toISOString() }
    fs.writeFileSync(regPath(slug, sitesDir), JSON.stringify(reg) + '\n')
  } catch (e) {
    console.error(`[agent-proc] 登记 agent 子进程失败 ${slug}:`, e)
  }
}

/** 清掉 agent 子进程登记(worker 在 runAgent 结束后调用;幂等)。 */
export function clearAgentProc(sitesDir: string, slug: string): void {
  try {
    fs.rmSync(regPath(slug, sitesDir), { force: true })
  } catch (e) {
    console.error(`[agent-proc] 清理 agent 子进程登记失败 ${slug}:`, e)
  }
}

/** 读登记(文件不存在/损坏返回 null,损坏只按「无登记」处理,不记 degraded)。 */
export function readAgentProc(sitesDir: string, slug: string): AgentRunReg | null {
  try {
    const raw = fs.readFileSync(regPath(slug, sitesDir), 'utf8')
    const reg = JSON.parse(raw) as AgentRunReg
    if (Number.isFinite(reg?.pid) && reg.pid > 0) return reg
    return null
  } catch {
    return null
  }
}

/**
 * 探测 pid 是否存活。信号 0 只探测不杀(与 runner.ts 存活探测同款)。
 * EPERM = 进程存在但不属于当前用户(同机同用户下不出现,保守按存活)。
 * ESRCH = 进程不存在。
 */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}