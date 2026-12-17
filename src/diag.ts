import { getDb, getSiteBySlug } from './db.js'

/**
 * 降级留痕(2026-12-09 01-task 执行书 #9):
 * catch 降级路径统一写 alerts 表 kind='degraded',不再只 console.error/warn。
 * alerts 表 kind 列是 TEXT 无约束(db.ts 建表注释:refresh_fail/empty_feed/stale_task),
 * 新增 'degraded' 零迁移;前端红点与 /api/alerts 已通,零新增基础设施。
 *
 * 语义:scope 标记降级发生的模块/路径(如 'orphanDirs'、'sweep'、'task-payload'),
 * detail 带可定位上下文(slug/taskId)。
 * siteUid 可选:alerts.site_uid NOT NULL 且有外键,有站点上下文(清扫/认领路径)
 * 时传 uid 落库;无站点上下文(如启动孤儿目录扫描)退化为结构化日志留痕,
 * 不因缺站丢记录。写库失败只记日志,绝不抛异常(留痕不该把主流程搞挂)。
 *
 * 循环依赖说明:db.ts 也 import 本模块(检索降级留痕),双方都只在函数体内
 * 调用对方导出,不在模块初始化时调用,ESM 函数声明提升下安全。
 */
export function recordDegraded(scope: string, detail: string, siteUid?: string): void {
  const full = `${scope}: ${detail}`
  try {
    if (!siteUid) {
      console.error(`[diag] degraded: ${full}`)
      return
    }
    const d = getDb()
    d.prepare(`INSERT INTO alerts(site_uid, kind, detail, created_at) VALUES (?, 'degraded', ?, ?)`)
      .run(siteUid, full, new Date().toISOString())
  } catch (e) {
    console.error(`[diag] recordDegraded 写 alerts 失败(${scope}):`, e)
  }
}
