import { enqueueTask, listTasks, taskCounts, type TaskMode } from './tasks.js'

/**
 * /api/queue 契约的实现(pipeline 限速 pacing.cjs、watchdog、人工巡检依赖)。
 * 2026-12-11 08-task#1 拍板:queue.ts 以「契约实现」身份保留,不随镜像退役收掉;
 * enqueue()/queueSnapshot() 为活契约函数,不再挂起。
 *
 * 历史:v1 兼容壳时期的 dequeue()/startQueue() 已删(08-task#1 修法(a),
 * startQueue 零调用方死代码、dequeue 仅测试引用且 cancelTask 已有自己的测试覆盖)。
 * queue-state.json 已退役(v2 起任务状态只存 DB,tasks 表是唯一事实源)。
 */

interface Pending {
  id: string
  mode: TaskMode
  /** 入队时间,供自检/前端展示 */
  enqueuedAt: string
}

/**
 * 入队一个任务。正在跑或已排队的 id 幂等(不重复排队)。
 * 立即返回;任务由 worker 进程的 pump 串行推进。
 */
export function enqueue(id: string, mode: TaskMode): { queued: boolean; position: number } {
  const r = enqueueTask(id, mode)
  const position = listTasks({ status: 'pending' }).length
  return { queued: r.queued, position }
}

/** 旧结构兼容:busy 由 tasks 表是否有 running 推导,queue 为 pending 列表。 */
export function queueSnapshot(): { busy: boolean; queue: Pending[] } {
  const counts = taskCounts()
  const pending = listTasks({ status: 'pending' }).map((t) => ({
    id: t.slug,
    mode: t.mode,
    enqueuedAt: t.enqueuedAt,
  }))
  return { busy: counts.running > 0, queue: pending }
}
