/**
 * 脚本侧只读 DB helper(2026-12-09 review#1:meta.json 镜像退役)。
 *
 * 外部 pipeline 脚本(gen-rss/verify-batch 等)历史上读 sites/<id>/meta.json;
 * v2 起 DB 是唯一事实源,本模块让它们直接读 sites 表,不再依赖镜像文件。
 * 只读连接、无迁移副作用——DB 打不开或查不到时返回 null/[],
 * 由调用方决定降级行为(与旧版 meta.json 缺失时同语义)。
 *
 * 用法: import { siteMetaFromDb } from './db-read.js'
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DB_FILE = process.env.W2RSS_DB_FILE || path.join(ROOT, 'web2rss.db')
// 站点目录与 src/config.ts 的 SITES_DIR 同语义:W2RSS_SITES_DIR 可覆盖
// (issue #2 测试隔离)。生产不设该变量,行为与旧版一致。
const SITES_ROOT = process.env.W2RSS_SITES_DIR || path.join(ROOT, 'sites')

let db: InstanceType<typeof DatabaseSync> | null = null
let dbFailed = false

function open(): InstanceType<typeof DatabaseSync> | null {
  if (db || dbFailed) return db
  try {
    db = new DatabaseSync(DB_FILE, { readOnly: true })
    return db
  } catch (e) {
    console.error(`[db-read] 打开 ${DB_FILE} 失败: ${(e as Error).message}`)
    dbFailed = true
    return null
  }
}

export interface SiteMeta {
  id: string
  url: string
  interest: string
  exclude: string
  status: string
  title?: string
  notes?: string
}

/**
 * 返回 { id, url, interest, exclude, status, title, notes } 或 null。
 * 字段名与旧 meta.json 对齐,调用方无需改语义。
 */
export function siteMetaFromDb(slug: string): SiteMeta | null {
  const d = open()
  if (!d) return null
  try {
    const r = d.prepare('SELECT slug, url, interest, exclude, status, title, notes FROM sites WHERE slug = ?').get(slug) as
      | { slug: string; url: string | null; interest: string | null; exclude: string | null; status: string | null; title: string | null; notes: string | null }
      | undefined
    if (!r) return null
    return {
      id: r.slug,
      url: r.url ?? '',
      interest: r.interest ?? '',
      exclude: r.exclude ?? '',
      status: r.status ?? '',
      ...(r.title ? { title: r.title } : {}),
      ...(r.notes ? { notes: r.notes } : {}),
    }
  } catch (e) {
    console.error(`[db-read] 查询 ${slug} 失败: ${(e as Error).message}`)
    return null
  }
}

export interface SiteRow {
  id: string
  url: string
  interest: string
  exclude: string
  status: string
}

/** 列出全部站点行(供批量脚本);失败返回 []。 */
export function allSitesFromDb(): SiteRow[] {
  const d = open()
  if (!d) return []
  try {
    return (d.prepare('SELECT slug, url, interest, exclude, status FROM sites').all() as Array<
      { slug: string; url: string | null; interest: string | null; exclude: string | null; status: string | null }
    > ?? []).map((r) => ({
      id: r.slug,
      url: r.url ?? '',
      interest: r.interest ?? '',
      exclude: r.exclude ?? '',
      status: r.status ?? '',
    }))
  } catch {
    return []
  }
}

/**
 * 批量脚本的统一站点列表(2026-12-11 02-task #9):站点判据收敛到 DB,
 * 不再 readdirSync sites/ 目录——目录扫描会把测试站(demo-fake/multi-cat 等)
 * 和孤儿目录一并捞进来。规则:排除 archived 站 + 排除 test-* 前缀测试站;
 * requireFiles 再按产物文件存在性过滤(healthcheck 要 scraper.ts、
 * validate-feed/verify 要 rss.xml,目录只是产物容器,产物不存在跳过)。
 * 注意:demo-fake 无 test-* 前缀,是宿主链路测试站(02-task 执行前置 2 定性,
 * 有意保留),它 name 不含 test 但 status=ready 会进列表——healthcheck 对它是
 * 既有行为(12-08 全量检验含它),本轮不动;要排除它先改名 test-*。
 */
export function listScriptSites(requireFiles: string[] = []): string[] {
  return allSitesFromDb()
    .filter((s) => s.status !== 'archived' && !s.id.startsWith('test-'))
    .filter((s) => requireFiles.every((f) => fs.existsSync(path.join(SITES_ROOT, s.id, f))))
    .map((s) => s.id)
    .sort()
}