import fs from 'node:fs'
import path from 'node:path'
import { getDb, getSiteBySlug, listCategoriesOf, getTagsOf, ensureCategory, ensureTag, newUid } from './db.js'

/**
 * 站点配置导出/校验/导入(issue #1)。
 *
 * 背景:数据库被 Git 忽略,退役镜像后全新部署需要可靠的配置来源。
 * 本模块提供带版本号的站点配置快照(sites-config.json),把 DB 里的站点
 * 配置(slug/url/关注与排除条件/标题/标签/备注/多分类/刷新间隔)导出为
 * 可入库、可校验、可导入的文件;导入按站点事务、默认保护已有记录、
 * 输出缺失/冲突/无效清单、支持预演(--dry-run)。
 *
 * 运行历史(runs)与会话(session)另做数据库备份,不在本快照范围。
 * 旧 meta.json 兼容:import 接受旧格式 category 单对象,也接受新格式
 * categories 数组;导出统一写新格式。
 *
 * 与 migrateFromMeta 的分工:migrateFromMeta 是「目录 meta.json → DB」的
 * 一次性存量迁移(启动自动跑);本模块是「DB ↔ 配置文件」的双向搬运,
 * 供全新部署/迁移/备份恢复用,不自动跑,由 scripts/site-config.ts 驱动。
 */

/** 快照格式版本。字段增删时递增,导入侧按版本分支处理。 */
export const CONFIG_VERSION = 1

export interface SiteConfigEntry {
  slug: string
  url: string
  title: string
  interest: string
  exclude: string
  notes: string
  status: string
  /** 多分类(新格式);旧 meta.json 的单分类导入时归一到这里。 */
  categories: { l1: string; l2: string }[]
  tags: string[]
  intervalMinutes: number
  createdAt: string
  updatedAt: string
}

export interface SiteConfigFile {
  version: number
  generatedAt: string
  /** 站点配置条目,按 slug 排序(导出确定性,便于 diff)。 */
  sites: SiteConfigEntry[]
}

export type ImportAction = 'imported' | 'skipped' | 'conflict' | 'invalid'

export interface ImportItemReport {
  slug: string
  action: ImportAction
  reason?: string
}

export interface ImportReport {
  imported: number
  skipped: number
  conflicts: number
  invalid: number
  items: ImportItemReport[]
}

const SITE_STATUSES = new Set(['queued', 'generating', 'ready', 'failed', 'archived'])

/** 从 DB 导出全部站点配置(确定性:按 slug 排序)。
 * categories 逐条归一成普通对象:node:sqlite 返回 null-prototype 行,
 * 直接 JSON.stringify 没问题,但消费方做深比较/原型检查时会踩坑。 */
export function exportSiteConfig(): SiteConfigFile {
  const d = getDb()
  const rows = d.prepare('SELECT * FROM sites ORDER BY slug').all() as any[]
  const sites: SiteConfigEntry[] = rows.map((r) => {
    const slug = String(r.slug)
    return {
      slug,
      url: String(r.url ?? ''),
      title: String(r.title ?? ''),
      interest: String(r.interest ?? ''),
      exclude: String(r.exclude ?? ''),
      notes: String(r.notes ?? ''),
      status: String(r.status ?? 'queued'),
      categories: listCategoriesOf(slug).map((c) => ({ l1: c.l1, l2: c.l2 })),
      tags: getTagsOf(d, String(r.uid)),
      intervalMinutes: Number(r.interval_minutes ?? 720),
      createdAt: String(r.created_at ?? ''),
      updatedAt: String(r.updated_at ?? ''),
    }
  })
  return { version: CONFIG_VERSION, generatedAt: new Date().toISOString(), sites }
}

/**
 * 校验一份配置快照,返回问题清单(不抛错,供报告)。
 * 校验项:version、sites 数组、每条的 slug 合法/唯一、url 合法、status 合法、
 * intervalMinutes 正整数、categories/tags 形态。
 */
export function validateSiteConfig(file: unknown): string[] {
  const problems: string[] = []
  if (!file || typeof file !== 'object') return ['根不是对象']
  const f = file as any
  if (typeof f.version !== 'number') problems.push('缺 version(数字)')
  else if (f.version > CONFIG_VERSION) problems.push(`version ${f.version} 高于本实现支持的 ${CONFIG_VERSION}`)
  if (!Array.isArray(f.sites)) { problems.push('缺 sites 数组'); return problems }
  const seen = new Set<string>()
  f.sites.forEach((s: any, i: number) => {
    const at = `sites[${i}]`
    if (!s || typeof s !== 'object') { problems.push(`${at} 不是对象`); return }
    const slug = typeof s.slug === 'string' ? s.slug : ''
    const where = slug ? `sites[${i}](${slug})` : at
    if (!/^[a-z0-9_-]{2,64}$/.test(slug)) problems.push(`${where} slug 非法(需 ^[a-z0-9_-]{2,64}$)`)
    else if (seen.has(slug)) problems.push(`${where} slug 重复`)
    else seen.add(slug)
    if (typeof s.url !== 'string' || !/^https?:\/\//.test(s.url)) problems.push(`${where} url 非法(需 http/https)`)
    if (typeof s.status === 'string' && !SITE_STATUSES.has(s.status)) problems.push(`${where} status 非法:${s.status}`)
    if (s.intervalMinutes !== undefined && !(Number.isInteger(s.intervalMinutes) && Number(s.intervalMinutes) > 0)) {
      problems.push(`${where} intervalMinutes 需正整数`)
    }
    for (const k of ['title', 'interest', 'exclude', 'notes'] as const) {
      if (s[k] !== undefined && typeof s[k] !== 'string') problems.push(`${where} ${k} 需字符串`)
    }
    if (s.categories !== undefined) {
      if (!Array.isArray(s.categories)) problems.push(`${where} categories 需数组`)
      else s.categories.forEach((c: any, j: number) => {
        if (!c || typeof c.l1 !== 'string' || !c.l1.trim()) problems.push(`${where} categories[${j}] 缺 l1`)
      })
    }
    if (s.tags !== undefined) {
      if (!Array.isArray(s.tags)) problems.push(`${where} tags 需数组`)
      else s.tags.forEach((t: any, j: number) => {
        if (typeof t !== 'string') problems.push(`${where} tags[${j}] 需字符串`)
      })
    }
  })
  return problems
}

/** 归一化一条配置:兼容旧 meta.json 的 category 单对象/字符串形态,补齐默认值。 */
function normalizeEntry(raw: any): { entry?: SiteConfigEntry; error?: string } {
  if (!raw || typeof raw !== 'object') return { error: '不是对象' }
  const slug = typeof raw.slug === 'string' ? raw.slug.trim() : ''
  if (!/^[a-z0-9_-]{2,64}$/.test(slug)) return { error: `slug 非法:${String(raw.slug)}` }
  const url = typeof raw.url === 'string' ? raw.url.trim() : ''
  let parsed: URL
  try { parsed = new URL(url) } catch { return { error: `url 非法:${url}` } }
  if (!/^https?:$/.test(parsed.protocol)) return { error: `url 协议非 http/https:${url}` }

  // 分类:新格式 categories 数组优先;兼容旧 meta.json 的 category 单对象。
  const categories: { l1: string; l2: string }[] = []
  if (Array.isArray(raw.categories)) {
    for (const c of raw.categories) {
      if (c && typeof c.l1 === 'string' && c.l1.trim()) {
        categories.push({ l1: c.l1.trim(), l2: typeof c.l2 === 'string' ? c.l2.trim() : '' })
      }
    }
  } else if (raw.category && typeof raw.category === 'object' && typeof raw.category.l1 === 'string' && raw.category.l1.trim()) {
    categories.push({ l1: raw.category.l1.trim(), l2: typeof raw.category.l2 === 'string' ? raw.category.l2.trim() : '' })
  }

  const tags: string[] = Array.isArray(raw.tags)
    ? raw.tags.map((t: any) => String(t ?? '').trim()).filter(Boolean)
    : []

  const status = typeof raw.status === 'string' && SITE_STATUSES.has(raw.status) ? raw.status : 'queued'
  const intervalMinutes = Number.isInteger(raw.intervalMinutes) && raw.intervalMinutes > 0 ? raw.intervalMinutes : 720

  return {
    entry: {
      slug,
      url,
      title: typeof raw.title === 'string' ? raw.title : '',
      interest: typeof raw.interest === 'string' ? raw.interest : '',
      exclude: typeof raw.exclude === 'string' ? raw.exclude : '',
      notes: typeof raw.notes === 'string' ? raw.notes : '',
      status,
      categories,
      tags,
      intervalMinutes,
      createdAt: typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : new Date().toISOString(),
      updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : new Date().toISOString(),
    },
  }
}

/**
 * 导入配置快照到 DB。
 * 规则:
 *  - DB 无此 slug → 插入(按站点事务:site 行 + 分类 + 标签,全成全败)。
 *  - DB 已有此 slug → 默认保护(不动),记 conflict;--force 才用文件值覆盖。
 *  - 无效条目(slug/url 非法)→ invalid,不入库。
 *  - 重复导入幂等:已存在的记 conflict/skip,不产生重复分类/标签关联
 *    (site_categories/site_tags 主键 + INSERT OR IGNORE 兜底)。
 * dryRun=true 只算报告不写库。
 */
export function importSiteConfig(file: unknown, opts: { dryRun?: boolean; force?: boolean } = {}): ImportReport {
  const dryRun = !!opts.dryRun
  const force = !!opts.force
  const report: ImportReport = { imported: 0, skipped: 0, conflicts: 0, invalid: 0, items: [] }
  const f = file as any
  if (!f || !Array.isArray(f.sites)) {
    report.invalid++
    report.items.push({ slug: '', action: 'invalid', reason: '根缺 sites 数组' })
    return report
  }
  const d = getDb()
  for (const raw of f.sites) {
    const { entry, error } = normalizeEntry(raw)
    if (!entry) {
      report.invalid++
      report.items.push({ slug: String((raw as any)?.slug ?? ''), action: 'invalid', reason: error })
      continue
    }
    const existing = getSiteBySlug(entry.slug)
    if (existing && !force) {
      report.conflicts++
      report.items.push({ slug: entry.slug, action: 'conflict', reason: 'DB 已有此 slug,默认保护不覆盖' })
      continue
    }
    if (dryRun) {
      report.imported++
      report.items.push({ slug: entry.slug, action: 'imported', reason: existing ? 'force 覆盖(dry-run 未写)' : '新站点(dry-run 未写)' })
      continue
    }
    d.exec('BEGIN')
    try {
      let uid: string
      if (existing) {
        uid = existing.uid
        // force 覆盖:更新基础字段;分类/标签全量替换(见下)
        d.prepare(`
          UPDATE sites SET url=?, title=?, host=?, interest=?, exclude=?, status=?, notes=?,
            interval_minutes=?, created_at=?, updated_at=?
          WHERE uid=?
        `).run(entry.url, entry.title, hostOf(entry.url), entry.interest, entry.exclude, entry.status,
          entry.notes, entry.intervalMinutes, entry.createdAt, entry.updatedAt, uid)
        // 覆盖语义:分类/标签全量替换(与 setSiteCategories/setSiteTags 同)。
        d.prepare('DELETE FROM site_categories WHERE site_uid=?').run(uid)
        d.prepare('DELETE FROM site_tags WHERE site_uid=?').run(uid)
      } else {
        uid = newUid()
        while (d.prepare('SELECT 1 FROM sites WHERE uid = ?').get(uid)) uid = newUid()
        d.prepare(`
          INSERT INTO sites(uid, slug, url, title, host, interest, exclude, status, notes,
            interval_minutes, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(uid, entry.slug, entry.url, entry.title, hostOf(entry.url), entry.interest, entry.exclude,
          entry.status, entry.notes, entry.intervalMinutes, entry.createdAt, entry.updatedAt)
      }
      for (const c of entry.categories) {
        const cid = ensureCategory(c.l1, c.l2)
        d.prepare('INSERT OR IGNORE INTO site_categories(site_uid, category_id) VALUES (?, ?)').run(uid, cid)
      }
      for (const t of entry.tags) {
        const tid = ensureTag(t)
        d.prepare('INSERT OR IGNORE INTO site_tags(site_uid, tag_id) VALUES (?, ?)').run(uid, tid)
      }
      d.exec('COMMIT')
      report.imported++
      report.items.push({ slug: entry.slug, action: 'imported', reason: existing ? 'force 覆盖' : '新站点' })
    } catch (e) {
      try { d.exec('ROLLBACK') } catch { /* 无活动事务 */ }
      report.invalid++
      report.items.push({ slug: entry.slug, action: 'invalid', reason: `导入失败已回滚:${String(e).slice(0, 160)}` })
    }
  }
  return report
}

function hostOf(url: string): string {
  try { return new URL(url).host } catch { return '' }
}

/** 把快照写到文件(原子:临时文件 + rename)。 */
export function writeSiteConfigFile(file: SiteConfigFile, outPath: string): void {
  const tmp = outPath + '.tmp'
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  fs.writeFileSync(tmp, JSON.stringify(file, null, 2) + '\n')
  fs.renameSync(tmp, outPath)
}

/** 从文件读快照;读/解析失败抛错(调用方转报告)。 */
export function readSiteConfigFile(inPath: string): SiteConfigFile {
  const text = fs.readFileSync(inPath, 'utf8')
  return JSON.parse(text) as SiteConfigFile
}
