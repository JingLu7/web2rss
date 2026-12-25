import fs from 'node:fs'
import path from 'node:path'
import { SITES_DIR, ID_RE } from './config.js'
import {
  getSiteBySlug, patchSite, deleteSite as dbDeleteSite, writeMetaMirror,
  listCategoriesOf, setSiteCategories, getTagsOf, getDb, countRssItems,
  listSites as dbListSites, latestRunOf, latestFeedWrite,
  type SiteRow, type SiteStatus,
} from './db.js'

/**
 * 兼容层:历史上 server/queue/runner 都走这里的 SiteMeta 接口。
 * 2026-12-08 起事实源迁到 SQLite(src/db.ts),本模块只做两件事:
 *  1. 保持旧 API 签名不变(getMeta/patchMeta/listSites/...),调用方无感;
 *  2. 每次写操作后把 DB 状态单向刷回 sites/<id>/meta.json(兼容镜像,
 *     外部 pipeline 脚本仍在读它)。
 * 新代码应直接用 src/db.ts 的分类/标签/运行历史能力。
 */

export type { SiteStatus }
export interface Category {
  l1: string
  l2: string
}

export interface LastRun {
  ok: boolean
  exitCode: number | null
  finishedAt: string
  error?: string
  /** agent 最终输出的 WEB2RSS_RESULT 行(若有) */
  agentResult?: string
}

export interface SiteMeta {
  id: string
  url: string
  interest: string
  exclude: string
  /** 两级分类,未分类站点无此字段(兼容镜像字段;DB 里是多对多) */
  category?: Category
  status: SiteStatus
  sessionId?: string
  createdAt: string
  updatedAt: string
  lastRun?: LastRun
}

export interface SiteView extends SiteMeta {
  rssUrl: string
  hasRss: boolean
  error?: string
  /** DB 新增字段(旧调用方可忽略) */
  uid?: string
  title?: string
  notes?: string
  tags?: string[]
  rssItems?: number
  /** issue #22(只读诊断 CLI):刷新/失败信号(增量只读字段,旧调用方可忽略)。 */
  nextFetchAt?: string | null
  intervalMinutes?: number
  failCount?: number
  lastRefreshAt?: string | null
  lastRefreshOk?: number | null
}

function siteDir(id: string): string {
  return path.join(SITES_DIR, id)
}

function metaPath(id: string): string {
  return path.join(siteDir(id), 'meta.json')
}

export function validateId(id: string): boolean {
  return ID_RE.test(id)
}

export function siteExists(id: string): boolean {
  return getSiteBySlug(id) !== undefined
}

function rowToMeta(r: SiteRow): SiteMeta {
  const meta: SiteMeta = {
    id: r.slug,
    url: r.url,
    interest: r.interest,
    exclude: r.exclude,
    status: r.status,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  }
  // 兼容字段:DB 的多分类取第一个作 category 镜像
  const cats = listCategoriesOf(r.slug)
  if (cats.length) meta.category = cats[0]
  if (r.sessionId) meta.sessionId = r.sessionId
  // lastRun 唯一事实源 = runs 表最近一条(2026-12-09 意见书#2)。
  // sites.last_run_at/last_run_ok 是迁移化石,不再读。
  const lr = latestRunOf(r.uid)
  if (lr) {
    meta.lastRun = {
      ok: lr.status === 'ok',
      exitCode: lr.exitCode,
      finishedAt: lr.finishedAt ?? lr.startedAt,
      ...(lr.error ? { error: lr.error } : {}),
      ...(lr.agentResult ? { agentResult: lr.agentResult } : {}),
    }
  }
  return meta
}

export function getMeta(id: string): SiteMeta | undefined {
  const r = getSiteBySlug(id)
  return r ? rowToMeta(r) : undefined
}

/** DB 版完整视图(含 uid/tags/rssItems 等派生字段)。 */
export function getSiteFull(id: string): SiteView | undefined {
  const r = getSiteBySlug(id)
  if (!r) return undefined
  const hasRss = fs.existsSync(path.join(siteDir(r.slug), 'rss.xml'))
  // 02-task 第 3 组步骤 3.4:条目计数优先读最后一次 feed_write 的 items(同源不过期),
  // 无记录回退文件判据;rss_items 缓存列永远不做(执行书放弃清单)。
  const fw = latestFeedWrite(r.uid)
  const rssItems = fw && fw.items != null ? fw.items : (hasRss ? countRssItems(r.slug) : 0)
  return {
    ...rowToMeta(r),
    uid: r.uid,
    title: r.title,
    notes: r.notes,
    tags: getTagsOf(getDb(), r.uid),
    rssItems,
    rssUrl: `/rss/${r.slug}`,
    hasRss,
    // issue #22(只读诊断 CLI):站点详情的刷新/失败信号(增量只读字段,
    // 老客户端忽略即可;字段语义见 db.ts SiteRow 注释)。
    nextFetchAt: r.nextFetchAt,
    intervalMinutes: r.intervalMinutes,
    failCount: r.failCount,
    lastRefreshAt: r.lastRefreshAt,
    lastRefreshOk: r.lastRefreshOk,
  }
}

export function writeMeta(meta: SiteMeta): void {
  // 兼容入口:把 SiteMeta 摊平写进 DB(分类走多对多,其余字段级 patch)。
  // 注意:不触碰分类(2026-12-09 意见书#1)——meta.category 只是分类表第一条的
  // 镜像,写回多对多表会静默清空站点的其它分类。分类唯一写入口是
  // server.ts 的 /api/subscriptions/:id/category → setSiteCategories。
  patchSite(meta.id, {
    url: meta.url,
    interest: meta.interest,
    exclude: meta.exclude,
    status: meta.status,
    sessionId: meta.sessionId ?? null,
  })
  writeMetaMirror(meta.id)
}

export function patchMeta(id: string, patch: Partial<SiteMeta>): void {
  const dbPatch: Parameters<typeof patchSite>[1] = {}
  if (patch.url !== undefined) dbPatch.url = patch.url
  if (patch.interest !== undefined) dbPatch.interest = patch.interest
  if (patch.exclude !== undefined) dbPatch.exclude = patch.exclude
  if (patch.status !== undefined) dbPatch.status = patch.status
  if (patch.sessionId !== undefined) dbPatch.sessionId = patch.sessionId ?? null
  patchSite(id, dbPatch)
  // 分类不经 patchMeta 写(2026-12-09 意见书#1,同 writeMeta 的理由);
  // 传入的 patch.category 被忽略,防止未来造成第二条分类写路径。
  writeMetaMirror(id)
}

export function listSites(): SiteView[] {
  // lastRun 经 rowToMeta 从 runs 表取(意见书#2);化石列 lastRunAt/lastRunOk 不再外发
  return dbListSites().map((s) => ({
    ...rowToMeta(s),
    uid: s.uid,
    title: s.title,
    notes: s.notes,
    tags: s.tags,
    rssItems: s.rssItems,
    rssUrl: `/rss/${s.slug}`,
    hasRss: s.hasRss,
  }))
}

/** 删除站点 DB 行;meta.json 镜像一并清掉。目录本身由调用方决定去留。
 *  2026-12-09 01-task 执行书 #8 第一步:meta.json unlink 失败改为记日志 + 返回标志,
 *  路由层在响应带出"目录未删净,存在复活风险"。
 *  注意:5.2 顺序调整后,路由层先 rename 目录再调本函数,此时 meta.json 已随目录
 *  rename 走,unlink ENOENT 是预期(不算"未删净");只有非 ENOENT 失败才真有风险。 */
export function deleteSite(id: string): { ok: boolean; metaUnlinked: boolean } {
  const ok = dbDeleteSite(id)
  let metaUnlinked = false
  if (ok) {
    try {
      fs.unlinkSync(metaPath(id))
      metaUnlinked = true
    } catch (e: any) {
      if (e?.code === 'ENOENT') {
        // 目录已被 rename(5.2 顺序),meta.json 随目录走,预期内
        metaUnlinked = true
      } else {
        console.error(`[store] deleteSite ${id}: meta.json 删除失败(站点可能复活):`, e)
      }
    }
  }
  return { ok, metaUnlinked }
}

/** 取 agent.log 末尾 maxLines 行,供前端展示生成进度。 */
export function agentLogTail(id: string, maxLines = 80): string {
  const p = path.join(siteDir(id), 'agent.log')
  if (!fs.existsSync(p)) return '(尚无日志)'
  const text = fs.readFileSync(p, 'utf8')
  const lines = text.split('\n').filter(l => l.trim() !== '')
  return lines.slice(-maxLines).join('\n') || '(日志为空)'
}