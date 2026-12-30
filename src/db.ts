import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { ROOT, SITES_DIR, META_MIRROR_ENABLED } from './config.js'
import { recordDegraded } from './diag.js'

/**
 * 基础设施层:SQLite 作为唯一事实源(single source of truth)。
 *
 * 设计取舍(参考成熟阅读器产品的基础设施):
 * - Miniflux:目录里的文件只是缓存,DB 才是事实源;条目带丰富元数据与来源
 *   (feed)关联;检索走全文索引。web2rss 对应:sites/ 目录保留 agent 产物
 *   (scraper.ts/rss.xml/日志),DB 记站点全生命周期信息,meta.json 只做兼容镜像。
 * - FreshRSS / Wallabag / Feedly:分类(层级文件夹)与标签(自由多对多)是正交
 *   的两个组织维度,不要混成一个字段。web2rss 早期只有 l1/l2 两级分类且几乎
 *   没人用,这里升级为 categories 树 + site_tags 多对多。
 * - 通用模式:所有状态变更落审计日志(runs 表),便于"这个站为什么失败/
 *   上次什么时候跑过"这类排障与后续扩展(定时刷新、成功率统计)。
 *
 * 迁移策略:幂等。启动时从 sites/<id>/meta.json 补齐 DB(仅当 DB 缺失或
 * meta.json 更新),已迁移的站点不会被旧文件覆盖(DB 里更新的编辑优先)。
 */

export type SiteStatus = 'queued' | 'generating' | 'ready' | 'failed' | 'archived'
export type RunMode = 'generate' | 'maintain' | 'fulltext'
export type RunStatus = 'running' | 'ok' | 'failed'

export interface SiteRow {
  uid: string
  slug: string
  url: string
  title: string
  host: string
  interest: string
  exclude: string
  status: SiteStatus
  notes: string
  sessionId: string | null
  createdAt: string
  updatedAt: string
  lastRunAt: string | null
  lastRunOk: number | null
  rssItems: number
  rssPath: string | null
  // issue #22(只读诊断 CLI):刷新/失败信号只读字段(2026-12-25 起有值;
  // 迁移前老库为默认值/NULL——lastRefreshAt null = 从未刷新过)。
  nextFetchAt: string | null
  intervalMinutes: number
  failCount: number
  lastRefreshAt: string | null
  lastRefreshOk: number | null
}

export interface SiteView extends SiteRow {
  hasRss: boolean
  rssUrl: string
  previewUrl: string
  categories: { l1: string; l2: string }[]
  tags: string[]
  /** meta.json 与 DB 是否一致(仅排障用) */
  mirrored?: boolean
}

export interface RunRow {
  id: number
  siteUid: string
  slug: string
  mode: RunMode
  status: RunStatus
  exitCode: number | null
  error: string | null
  agentResult: string | null
  sessionId: string | null
  startedAt: string
  finishedAt: string | null
  durationMs: number | null
  /** 触发该 run 的 task id(2026-12-11 02-task #6,可空;migrateFromMeta 补的历史 run 无 task) */
  taskId: number | null
}

/** 测试可用 W2RSS_DB_FILE 指向临时库;生产默认 ROOT/web2rss.db。 */
const DB_FILE = process.env.W2RSS_DB_FILE || path.join(ROOT, 'web2rss.db')

let db: DatabaseSync | null = null

export function getDb(): DatabaseSync {
  if (db) return db
  db = new DatabaseSync(DB_FILE)
  db.exec('PRAGMA journal_mode = WAL')
  // 显式 wal_autocheckpoint = 1000(2026-12-11 04-task 步骤 2.2 顺手项):SQLite
  // 默认就是 1000 页(≈4MB,page_size 4096),显式设置纯文档价值、行为不变。
  // 放这里与 journal_mode 并列;启动 TRUNCATE 在 worker.ts startupSweep(isStartup)。
  db.exec('PRAGMA wal_autocheckpoint = 1000')
  db.exec('PRAGMA foreign_keys = ON')
  // busy_timeout 5s(2026-12-11 03-task 步骤 3.1,L8):SQLite 默认 busy_timeout=0,
  // 写写抢锁失败直接抛 SQLITE_BUSY。5s 是稳妥值——单条 UPDATE 的微秒级持锁碰不到
  // 它,整表重建的长事务(如 relaxSiteUidNullable)有充分时间等对方让锁。
  // 一处改动覆盖 api/worker 所有连接;watchdog 的 readOnly 连接不加(只读不抢写锁)。
  db.exec('PRAGMA busy_timeout = 5000')
  migrate(db)
  return db
}

function migrate(d: DatabaseSync): void {
  d.exec(`
    CREATE TABLE IF NOT EXISTS sites (
      uid        TEXT PRIMARY KEY,            -- 系统生成唯一 id(site-xxxxxxxx),永不复用
      slug       TEXT NOT NULL UNIQUE,        -- 用户自定义 id,URL/目录名用它
      url        TEXT NOT NULL,               -- 注意:url 无唯一约束,重复是预期(2026-12-11 02-task 补 A)。
                                             -- 定性:demo-fake(宿主链路测试站)与 multi-cat(分类测试假站,
                                             -- 删除属删数据待本人确认)共用 https://example.com/ 是有意为之;
                                             -- 每站有独立 uid/slug/rss.xml,url 重复不导致数据错乱。
                                             -- 定性前不加唯一索引(深挖点三:会卡住建改站路径),定性后再议。
      title      TEXT NOT NULL DEFAULT '',    -- 站点显示名(可空,默认取 host)
      host       TEXT NOT NULL DEFAULT '',
      interest   TEXT NOT NULL DEFAULT '',
      exclude    TEXT NOT NULL DEFAULT '',
      status     TEXT NOT NULL DEFAULT 'queued',
      notes      TEXT NOT NULL DEFAULT '',
      session_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      -- 迁移化石(2026-12-09 意见书#2):lastRun 唯一事实源 = runs 表最近一条。
      -- 这两列自 v2 迁移后再无 UPDATE 写入(冻结值),代码已不再读;
      -- 保留至确认无回退需要,勿新增写入方。
      last_run_at TEXT,
      last_run_ok INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_sites_status ON sites(status);
    CREATE INDEX IF NOT EXISTS idx_sites_updated ON sites(updated_at DESC);

    -- 分类树:两级(l1 必填,l2 可空)。站点-分类多对多(一个站可归多个栏目)。
    CREATE TABLE IF NOT EXISTS categories (
      id      INTEGER PRIMARY KEY AUTOINCREMENT,
      l1      TEXT NOT NULL,
      l2      TEXT NOT NULL DEFAULT '',
      UNIQUE(l1, l2)
    );
    CREATE TABLE IF NOT EXISTS site_categories (
      site_uid    TEXT NOT NULL REFERENCES sites(uid) ON DELETE CASCADE,
      category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
      PRIMARY KEY (site_uid, category_id)
    );

    -- 标签:自由文本,多对多,与分类正交(供后续扩展:按主题聚合、跨站检索)
    CREATE TABLE IF NOT EXISTS tags (
      id   INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE
    );
    CREATE TABLE IF NOT EXISTS site_tags (
      site_uid TEXT NOT NULL REFERENCES sites(uid) ON DELETE CASCADE,
      tag_id   INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
      PRIMARY KEY (site_uid, tag_id)
    );

    -- 运行审计:每次 generate/maintain/fulltext 一条,永不删除
    -- 审计口径(2026-12-11 05-task 执行书第 3 组,意见书五-5.1 选项 B):
    -- **refresh 不写本表**——refresh 审计只走 tasks + refresh.log(tasks 表本就有
    -- 每次任务的 status/error/时间戳,"这个站最近 10 次刷新失败在哪"按 slug+mode
    -- 过滤 tasks 即可)。理由:refresh ~200 条/天,写进"永不删除"的 runs 表是
    -- 把无界增长引进审计表(讨论书五-5.1/深度研究书发现七)。startRun/finishRun
    -- 仍只有 runner.ts(agent 轨)调用。tasks 表清理与第六节拍板捆绑(B 把清理
    -- 压力转移到 tasks 表,tasks 当前 ~200 行/天无清理,不清理只是转移无界增长)。
    CREATE TABLE IF NOT EXISTS runs (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      site_uid     TEXT NOT NULL REFERENCES sites(uid) ON DELETE CASCADE,
      mode         TEXT NOT NULL,
      status       TEXT NOT NULL DEFAULT 'running',
      exit_code    INTEGER,
      error        TEXT,
      agent_result TEXT,
      session_id   TEXT,
      started_at   TEXT NOT NULL,
      finished_at  TEXT,
      duration_ms  INTEGER,
      task_id      INTEGER            -- 触发该 run 的 task id(2026-12-11 02-task #6,可空)
    );
    CREATE INDEX IF NOT EXISTS idx_runs_site ON runs(site_uid, id DESC);
    CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);

    -- feed 写追溯(2026-12-11 02-task 第 3 组,深挖点一长期方案 + 深挖点二):
    -- rss.xml 有三个写入方(refresh/agent/fulltext-fast),此前 DB 只认 runs 一个,
    -- feed 实体变更无追溯。本表是 rss.xml 的变更日志:每写入方落盘后记一条。
    -- writer: refresh / agent / fulltext;items: 该次写入后的 <item> 总数;
    -- content_encoded: 该次写入后的 <content:encoded> 总数(fulltext 关心,其余可空)。
    -- 消费方:sweepAlerts empty_feed 判据、站点详情「最近写入」、列表项计数
    -- (替代每次列表请求读文件解析 rss.xml;rss_items 缓存列永远不做,见执行书放弃清单)。
    CREATE TABLE IF NOT EXISTS feed_writes (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      site_uid        TEXT NOT NULL REFERENCES sites(uid) ON DELETE CASCADE,
      writer          TEXT NOT NULL,   -- refresh / agent / fulltext
      at              TEXT NOT NULL,
      items           INTEGER,
      content_encoded INTEGER,
      note            TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_feed_writes_site ON feed_writes(site_uid, id DESC);

    -- 检索:走 sites 表 LIKE 子串匹配(searchSites),支持中文无需分词器。
    -- (早期建过 fts5 表,但 contentless 表不支持 DELETE 且中文分词受限,已弃用)
  `)

  // v2 增量迁移(幂等:已存在则跳过)。sites 加刷新列,tasks 表作队列事实源。
  addColumnIfMissing(d, 'sites', 'next_fetch_at', 'TEXT')
  addColumnIfMissing(d, 'sites', 'interval_minutes', 'INTEGER NOT NULL DEFAULT 720')
  addColumnIfMissing(d, 'sites', 'fail_count', 'INTEGER NOT NULL DEFAULT 0')
  addColumnIfMissing(d, 'sites', 'last_refresh_at', 'TEXT')
  addColumnIfMissing(d, 'sites', 'last_refresh_ok', 'INTEGER')
  d.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      site_uid    TEXT NOT NULL REFERENCES sites(uid) ON DELETE CASCADE,
      mode        TEXT NOT NULL,               -- generate / maintain / fulltext / refresh
      queue       TEXT NOT NULL DEFAULT 'agent', -- 轨道:agent / refresh / verify(ops 轨已删,2026-12-11 03-task L7;历史行不受影响,DEFAULT 兜底)
      payload     TEXT NOT NULL DEFAULT '{}',  -- JSON,按 mode 定型
      status      TEXT NOT NULL DEFAULT 'pending', -- pending / running / ok / failed / cancelled
      attempts    INTEGER NOT NULL DEFAULT 0,
      enqueued_at TEXT NOT NULL,
      started_at  TEXT,
      finished_at TEXT,
      error       TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, id);
    CREATE INDEX IF NOT EXISTS idx_tasks_queue ON tasks(queue, status, id);
    CREATE INDEX IF NOT EXISTS idx_tasks_site ON tasks(site_uid, id DESC);

    CREATE TABLE IF NOT EXISTS worker_heartbeat (
      key        TEXT PRIMARY KEY,
      value      TEXT,
      updated_at TEXT
    );

    CREATE TABLE IF NOT EXISTS alerts (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      site_uid   TEXT NOT NULL REFERENCES sites(uid) ON DELETE CASCADE,
      kind       TEXT NOT NULL,                -- refresh_fail / empty_feed / stale_task
      detail     TEXT,
      created_at TEXT NOT NULL,
      resolved   INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_alerts_site ON alerts(site_uid, id DESC);
  `)
  // 存量库补列(tasks 表早期版本无 queue 列)
  addColumnIfMissing(d, 'tasks', 'queue', "TEXT NOT NULL DEFAULT 'agent'")
  // 2026-12-11 02-task #6:runs 加 task_id 列(可空、幂等)——落地 spec 承诺的
  // 0003-runs-add-task-id(spec 的 migrations/ 目录与 sql 文件从未存在,实际迁移
  // 一直是本函数内的代码幂等迁移;08-task 意见书已指出该 spec 漂移)。
  // runAgent 调用方传当前 task id,站点详情 runs 列表带上 taskId,排障时
  // 「哪次 agent 运行由哪个任务触发」可追溯。
  addColumnIfMissing(d, 'runs', 'task_id', 'INTEGER')
  // 2026-12-11 02-task 第 3 组:feed_writes 表在上方主 DDL 块 CREATE TABLE IF NOT
  // EXISTS 建(幂等)。存量站无历史记录,首条从下次写入开始;empty_feed 判据在
  // 「无 feed_write 记录」时回退文件判据(第 2 组内容判据),见 scheduler。
  // 2026-12-14 13-task 步骤 2:欠全文自动重排的站级预算状态(幂等加列)。
  // fulltext_retry_count:backfillFulltext 每入队一次 +1,封顶 3;
  // fulltext_last_retry_at:入队时刻(ISO),60min 冷却载体,NULL=首捞可入队。
  // 两列刻意不进 listSitesEx SELECT(前端不可见,排障走 DB 直查,讨论书五节)。
  addColumnIfMissing(d, 'sites', 'fulltext_retry_count', 'INTEGER NOT NULL DEFAULT 0')
  addColumnIfMissing(d, 'sites', 'fulltext_last_retry_at', 'TEXT')
  // 2026-12-09 01-task 执行书 #6(verify 收编):tasks.site_uid 改可空。
  // verify 任务不绑定单个站点(taskId/interest/sites 等参数全在 payload),
  // site_uid 为 NULL;可空列的外键对 NULL 值不触发检查(SQL 标准),保留
  // REFERENCES 不影响站点任务的级联删除。幂等:已是可空则跳过。
  relaxSiteUidNullable(d)
  // 2026-12-11 02-task #5a:同站同 mode 不重复 pending 的数据库兜底。
  // 部分唯一索引只约束 status='pending';NULL site_uid(verify 任务)不参与
  // 唯一约束(SQLite 部分索引对 NULL 的处理),verify singleton 仍靠应用层
  // payload.taskId 查重。建索引前预检重复 pending(防 CREATE UNIQUE INDEX 失败),
  // 有重复则跳过建索引并留痕,不阻断启动。upsert 方案缓做(深挖点四 D)。
  ensurePendingUniqueIndex(d)
}

/**
 * 02-task #5a:tasks 部分唯一索引(site_uid, mode) WHERE status='pending'。
 * 预检有重复 pending 时跳过(留 degraded 痕),不让迁移失败阻断启动;
 * 幂等:索引已存在则跳过。
 */
function ensurePendingUniqueIndex(d: DatabaseSync): void {
  const idx = d.prepare(`SELECT name FROM sqlite_master WHERE type='index' AND name='idx_tasks_pending_site_mode'`).get()
  if (idx) return
  const dupes = d.prepare(`
    SELECT site_uid, mode, COUNT(*) AS n FROM tasks
    WHERE status = 'pending' AND site_uid IS NOT NULL
    GROUP BY site_uid, mode HAVING COUNT(*) > 1
  `).all() as { site_uid: string; mode: string; n: number }[]
  if (dupes.length) {
    console.error(`[db] 存在重复 pending 任务,跳过 idx_tasks_pending_site_mode 建索引:`, dupes)
    recordDegraded('tasks-index', `重复 pending 任务(${dupes.length} 组),部分唯一索引未建: ${dupes.map((x) => `${x.site_uid}/${x.mode}×${x.n}`).join(', ')}`)
    return
  }
  d.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_pending_site_mode ON tasks(site_uid, mode) WHERE status = 'pending'`)
}

function addColumnIfMissing(d: DatabaseSync, table: string, column: string, decl: string): void {
  const cols = d.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
  if (cols.some((c) => c.name === column)) return
  d.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`)
}

/**
 * tasks.site_uid 改可空(2026-12-09 01-task #6 verify 收编)。
 * SQLite 不能 ALTER 去掉 NOT NULL,只能重建表。幂等:检测 site_uid 列的
 * notnull,已为 0(可空)则跳过。重建期间关闭 foreign_keys(连接级 PRAGMA),
 * 重建完恢复;数据/索引全量复制。
 */
function relaxSiteUidNullable(d: DatabaseSync): void {
  const cols = d.prepare(`PRAGMA table_info(tasks)`).all() as { name: string; notnull: number }[]
  const siteUid = cols.find((c) => c.name === 'site_uid')
  if (!siteUid || siteUid.notnull === 0) return // 已可空或无此列(理论不会)
  d.exec(`PRAGMA foreign_keys = OFF`)
  try {
    d.exec(`BEGIN`)
    d.exec(`
      CREATE TABLE tasks_new (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        site_uid    TEXT REFERENCES sites(uid) ON DELETE CASCADE,
        mode        TEXT NOT NULL,
        queue       TEXT NOT NULL DEFAULT 'agent',
        payload     TEXT NOT NULL DEFAULT '{}',
        status      TEXT NOT NULL DEFAULT 'pending',
        attempts    INTEGER NOT NULL DEFAULT 0,
        enqueued_at TEXT NOT NULL,
        started_at  TEXT,
        finished_at TEXT,
        error       TEXT
      )
    `)
    d.exec(`
      INSERT INTO tasks_new(id, site_uid, mode, queue, payload, status, attempts, enqueued_at, started_at, finished_at, error)
      SELECT id, site_uid, mode, queue, payload, status, attempts, enqueued_at, started_at, finished_at, error FROM tasks
    `)
    d.exec(`DROP TABLE tasks`)
    d.exec(`ALTER TABLE tasks_new RENAME TO tasks`)
    d.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, id)`)
    d.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_queue ON tasks(queue, status, id)`)
    d.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_site ON tasks(site_uid, id DESC)`)
    d.exec(`COMMIT`)
  } catch (e) {
    try { d.exec(`ROLLBACK`) } catch { /* 无活动事务 */ }
    throw e
  } finally {
    d.exec(`PRAGMA foreign_keys = ON`)
  }
}

// ---------- FTS 同步(已删,2026-12-09 意见书#6) ----------
// 原空实现 ftsSync 及其四处调用(createSite/patchSite/setSiteTags/migrateFromMeta)
// 一并删除。原注释的顾虑("contentless FTS5 表不支持 DELETE,且当前无消费方,
// 保留空实现避免误用")已不成立:FTS5 表早已弃用,检索走 sites 表 LIKE
// (见 searchSites),不存在会被误用的 FTS 同步路径。勿再捡回。

// ---------- sites ----------

export function newUid(): string {
  return 'site-' + cryptoRandomId()
}

function cryptoRandomId(): string {
  // 8 位 base36,碰撞概率对百级站点可忽略;冲突时调用方重试。
  // 2026-12-10 意见书#12:Math.random() 换 crypto.randomBytes(密码学安全,零成本);
  // 冲突重试已核实存在——createSite 与 migrateFromMeta 两处都有 while 查重循环。
  const bytes = crypto.randomBytes(6)
  let n = 0n
  for (const b of bytes) n = (n << 8n) | BigInt(b)
  return n.toString(36).padStart(8, '0').slice(-8)
}

function rowToSite(r: any): SiteRow {
  return {
    uid: r.uid,
    slug: r.slug,
    url: r.url,
    title: r.title ?? '',
    host: r.host ?? '',
    interest: r.interest ?? '',
    exclude: r.exclude ?? '',
    status: r.status,
    notes: r.notes ?? '',
    sessionId: r.session_id ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lastRunAt: r.last_run_at ?? null,
    lastRunOk: r.last_run_ok === null || r.last_run_ok === undefined ? null : r.last_run_ok,
    rssItems: 0,
    rssPath: null,
    // issue #22:刷新/失败信号(只读;老库默认值 720/0/NULL 见接口注释)。
    nextFetchAt: r.next_fetch_at ?? null,
    intervalMinutes: r.interval_minutes ?? 720,
    failCount: r.fail_count ?? 0,
    lastRefreshAt: r.last_refresh_at ?? null,
    lastRefreshOk: r.last_refresh_ok === null || r.last_refresh_ok === undefined ? null : r.last_refresh_ok,
  }
}

/** 创建站点(调用方负责校验 slug 唯一与目录冲突)。 */
export function createSite(input: {
  slug: string
  url: string
  interest: string
  exclude?: string
  title?: string
  notes?: string
}): SiteRow {
  const d = getDb()
  const now = new Date().toISOString()
  let uid = newUid()
  while (d.prepare('SELECT 1 FROM sites WHERE uid = ?').get(uid)) uid = newUid()
  let host = ''
  try { host = new URL(input.url).host } catch { /* 非法 url 由调用方拦 */ }
  d.prepare(`
    INSERT INTO sites(uid, slug, url, title, host, interest, exclude, status, notes, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)
  `).run(uid, input.slug, input.url, input.title ?? '', host, input.interest,
    input.exclude ?? '', input.notes ?? '', now, now)
  return getSiteBySlug(input.slug)!
}

export function getSiteBySlug(slug: string): SiteRow | undefined {
  const d = getDb()
  const r = d.prepare('SELECT * FROM sites WHERE slug = ?').get(slug)
  return r ? rowToSite(r as any) : undefined
}

export function getSiteByUid(uid: string): SiteRow | undefined {
  const d = getDb()
  const r = d.prepare('SELECT * FROM sites WHERE uid = ?').get(uid)
  return r ? rowToSite(r as any) : undefined
}

export function siteExists(slug: string): boolean {
  return !!getSiteBySlug(slug)
}

/** 字段级 patch;undefined 字段不动。返回更新后的行。 */
export function patchSite(slug: string, patch: Partial<{
  url: string; title: string; interest: string; exclude: string;
  notes: string; status: SiteStatus; sessionId: string | null;
}>): SiteRow | undefined {
  const d = getDb()
  const cur = getSiteBySlug(slug)
  if (!cur) return undefined
  const sets: string[] = []
  const vals: any[] = []
  const put = (col: string, v: any) => { sets.push(`${col} = ?`); vals.push(v) }
  if (patch.url !== undefined) {
    put('url', patch.url)
    let host = ''
    try { host = new URL(patch.url).host } catch { /* keep */ }
    if (host) put('host', host)
  }
  if (patch.title !== undefined) put('title', patch.title)
  if (patch.interest !== undefined) put('interest', patch.interest)
  if (patch.exclude !== undefined) put('exclude', patch.exclude)
  if (patch.notes !== undefined) put('notes', patch.notes)
  if (patch.status !== undefined) put('status', patch.status)
  if (patch.sessionId !== undefined) put('session_id', patch.sessionId)
  if (!sets.length) return cur
  put('updated_at', new Date().toISOString())
  vals.push(slug)
  d.prepare(`UPDATE sites SET ${sets.join(', ')} WHERE slug = ?`).run(...vals)
  return getSiteBySlug(slug)
}

export function deleteSite(slug: string): boolean {
  const d = getDb()
  const s = getSiteBySlug(slug)
  if (!s) return false
  d.prepare('DELETE FROM sites WHERE slug = ?').run(slug)
  // site_categories/site_tags/runs 走外键级联;meta.json 镜像由调用方清理
  pruneEmptyOrg(d)
  return true
}

/** 删除站点后清理:无站点引用的分类与标签(避免侧边栏出现空栏目) */
export function pruneEmptyOrg(d: DatabaseSync = getDb()): void {
  d.exec('DELETE FROM categories WHERE id NOT IN (SELECT category_id FROM site_categories)')
  d.exec('DELETE FROM tags WHERE id NOT IN (SELECT tag_id FROM site_tags)')
}

// ---------- 分类 ----------

export function ensureCategory(l1: string, l2 = ''): number {
  const d = getDb()
  const found = d.prepare('SELECT id FROM categories WHERE l1 = ? AND l2 = ?').get(l1, l2) as any
  if (found) return found.id
  const r = d.prepare('INSERT INTO categories(l1, l2) VALUES (?, ?)').run(l1, l2)
  return Number(r.lastInsertRowid)
}

export function setSiteCategories(slug: string, cats: { l1: string; l2?: string }[]): void {
  const d = getDb()
  const s = getSiteBySlug(slug)
  if (!s) return
  // 02-task #4:DELETE + 逐条 INSERT 包进一个事务(参照 relaxSiteUidNullable 模板)。
  // 定位是「防未来第二个写进程」的兜底:单进程 Fastify + 同步单连接下两请求
  // 本就串行,窗口不存在;有第二个写进程(脚本直调)时 autocommit 下每条
  // DELETE/INSERT 各自成事务,交错执行会得到并集而非「后写赢」。
  // 「差异更新」方案否掉(算差集比全量替换复杂,收益不显)。
  d.exec(`BEGIN`)
  try {
    d.prepare('DELETE FROM site_categories WHERE site_uid = ?').run(s.uid)
    for (const c of cats) {
      const l1 = String(c.l1 ?? '').trim()
      if (!l1) continue
      const id = ensureCategory(l1, String(c.l2 ?? '').trim())
      d.prepare('INSERT OR IGNORE INTO site_categories(site_uid, category_id) VALUES (?, ?)').run(s.uid, id)
    }
    d.exec(`COMMIT`)
  } catch (e) {
    try { d.exec(`ROLLBACK`) } catch { /* 无活动事务 */ }
    throw e
  }
}

/** 分类树:l1 -> l2[],带站点计数。含"未分类"计数由调用方算。 */
export function categoryTree(): { l1: string; l2: string; count: number }[] {
  const d = getDb()
  return d.prepare(`
    SELECT c.l1 AS l1, c.l2 AS l2, COUNT(sc.site_uid) AS count
    FROM categories c
    LEFT JOIN site_categories sc ON sc.category_id = c.id
    GROUP BY c.id ORDER BY count DESC, c.l1, c.l2
  `).all() as any[]
}

export function listCategoriesOf(slug: string): { l1: string; l2: string }[] {
  const d = getDb()
  const s = getSiteBySlug(slug)
  if (!s) return []
  return d.prepare(`
    SELECT c.l1, c.l2 FROM site_categories sc
    JOIN categories c ON c.id = sc.category_id
    WHERE sc.site_uid = ? ORDER BY c.l1, c.l2
  `).all(s.uid) as any[]
}

// ---------- 标签 ----------

export function ensureTag(name: string): number {
  const d = getDb()
  const n = name.trim()
  if (!n) throw new Error('tag name empty')
  const found = d.prepare('SELECT id FROM tags WHERE name = ?').get(n) as any
  if (found) return found.id
  const r = d.prepare('INSERT INTO tags(name) VALUES (?)').run(n)
  return Number(r.lastInsertRowid)
}

export function setSiteTags(slug: string, tags: string[]): void {
  const d = getDb()
  const s = getSiteBySlug(slug)
  if (!s) return
  // 02-task #4:同 setSiteCategories,DELETE + 逐条 INSERT 包事务(后写赢兜底)。
  d.exec(`BEGIN`)
  try {
    d.prepare('DELETE FROM site_tags WHERE site_uid = ?').run(s.uid)
    for (const t of tags) {
      const name = String(t ?? '').trim()
      if (!name) continue
      const id = ensureTag(name)
      d.prepare('INSERT OR IGNORE INTO site_tags(site_uid, tag_id) VALUES (?, ?)').run(s.uid, id)
    }
    d.exec(`COMMIT`)
  } catch (e) {
    try { d.exec(`ROLLBACK`) } catch { /* 无活动事务 */ }
    throw e
  }
}

export function getTagsOf(d: DatabaseSync, siteUid: string): string[] {
  return d.prepare('SELECT t.name FROM site_tags st JOIN tags t ON t.id = st.tag_id WHERE st.site_uid = ? ORDER BY t.name')
    .all(siteUid).map((r: any) => r.name)
}

export function listTags(): { name: string; count: number }[] {
  const d = getDb()
  return d.prepare(`
    SELECT t.name AS name, COUNT(st.site_uid) AS count
    FROM tags t LEFT JOIN site_tags st ON st.tag_id = t.id
    GROUP BY t.id ORDER BY count DESC, t.name
  `).all() as any[]
}

// ---------- 运行审计 ----------

export function startRun(siteUid: string, mode: RunMode, taskId?: number | null): number {
  const d = getDb()
  const r = d.prepare(`
    INSERT INTO runs(site_uid, mode, status, started_at, task_id) VALUES (?, ?, 'running', ?, ?)
  `).run(siteUid, mode, new Date().toISOString(), taskId ?? null)
  return Number(r.lastInsertRowid)
}

export function finishRun(runId: number, patch: {
  status: RunStatus
  exitCode?: number | null
  error?: string | null
  agentResult?: string | null
  sessionId?: string | null
}): void {
  const d = getDb()
  const r = d.prepare('SELECT started_at FROM runs WHERE id = ?').get(runId) as any
  if (!r) return
  const finishedAt = new Date().toISOString()
  const durationMs = Date.now() - Date.parse(r.started_at)
  // 状态保护(2026-12-14 11-task 执行书二节):加 AND status='running' 与
  // tasks.ts finishTask 同语义——终态行重复 finishRun 变 no-op,第一次写入的
  // 终态(含 error 文案)不被第二次静默覆盖。深度研究书发现三实证 spawn ENOENT
  // 场景 error 先于 close 触发、closeRun 与正常路径确实双写 finishRun;
  // runner.ts:122 注释「幂等,重复调用无害」从此与实现一致。
  d.prepare(`
    UPDATE runs SET status = ?, exit_code = ?, error = ?, agent_result = ?,
      session_id = COALESCE(?, session_id), finished_at = ?, duration_ms = ?
    WHERE id = ? AND status = 'running'
  `).run(patch.status, patch.exitCode ?? null, patch.error ?? null,
    patch.agentResult ?? null, patch.sessionId ?? null, finishedAt, durationMs, runId)
}

/**
 * 某站点最近一条运行记录(runs 表,id 最大;走 idx_runs_site 索引)。
 * lastRun 的唯一事实源(2026-12-09 意见书#2):sites.last_run_at/last_run_ok
 * 是迁移化石,不再读;接口与列表的 lastRun 一律从这里拼。无 run 记录返回 null。
 */
export function latestRunOf(siteUid: string): {
  mode: RunMode
  status: RunStatus
  exitCode: number | null
  error: string | null
  agentResult: string | null
  startedAt: string
  finishedAt: string | null
  durationMs: number | null
} | null {
  const d = getDb()
  const r = d.prepare(`
    SELECT mode, status, exit_code AS exitCode, error,
      agent_result AS agentResult, started_at AS startedAt,
      finished_at AS finishedAt, duration_ms AS durationMs
    FROM runs WHERE site_uid = ? ORDER BY id DESC LIMIT 1
  `).get(siteUid) as any
  if (!r) return null
  return {
    mode: r.mode,
    status: r.status,
    exitCode: r.exitCode ?? null,
    error: r.error ?? null,
    agentResult: r.agentResult ?? null,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt ?? null,
    durationMs: r.durationMs ?? null,
  }
}

export function listRuns(siteSlug: string, limit = 50): RunRow[] {
  const d = getDb()
  const s = getSiteBySlug(siteSlug)
  if (!s) return []
  return d.prepare(`
    SELECT r.id, r.site_uid AS siteUid, s.slug AS slug, r.mode, r.status,
      r.exit_code AS exitCode, r.error, r.agent_result AS agentResult,
      r.session_id AS sessionId, r.started_at AS startedAt,
      r.finished_at AS finishedAt, r.duration_ms AS durationMs,
      r.task_id AS taskId
    FROM runs r JOIN sites s ON s.uid = r.site_uid
    WHERE r.site_uid = ? ORDER BY r.id DESC LIMIT ?
  `).all(s.uid, limit) as any[]
}

// ---------- feed 写追溯(2026-12-11 02-task 第 3 组) ----------

export interface FeedWriteRow {
  id: number
  siteUid: string
  writer: string
  at: string
  items: number | null
  contentEncoded: number | null
  note: string | null
}

/**
 * 记一条 feed 写入(三写入方各在落盘 rss.xml 后调用)。
 * 写失败只记日志不抛:feed 已落盘是事实,追溯记录丢了不该反噬主流程。
 */
export function recordFeedWrite(
  siteUid: string,
  writer: 'refresh' | 'agent' | 'fulltext',
  items: number | null,
  contentEncoded: number | null,
  note?: string | null,
): void {
  try {
    const d = getDb()
    d.prepare(`
      INSERT INTO feed_writes(site_uid, writer, at, items, content_encoded, note)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(siteUid, writer, new Date().toISOString(), items, contentEncoded, note ?? null)
  } catch (e) {
    console.error(`[db] recordFeedWrite(${writer}) 失败:`, e)
  }
}

/** 某站最后一次 feed 写入(无记录返回 null;消费方据此判 empty_feed/列表计数)。 */
export function latestFeedWrite(siteUid: string): FeedWriteRow | null {
  const d = getDb()
  const r = d.prepare(`
    SELECT id, site_uid AS siteUid, writer, at, items,
      content_encoded AS contentEncoded, note
    FROM feed_writes WHERE site_uid = ? ORDER BY id DESC LIMIT 1
  `).get(siteUid) as any
  if (!r) return null
  return {
    id: Number(r.id),
    siteUid: r.siteUid,
    writer: r.writer,
    at: r.at,
    items: r.items == null ? null : Number(r.items),
    contentEncoded: r.contentEncoded == null ? null : Number(r.contentEncoded),
    note: r.note ?? null,
  }
}

// ---------- 检索 ----------

/** 子串检索(与 147 行建表注释同口径):query 为空返回空;
 *  每个词做 LIKE 子串匹配(转义 \ % _ 并带 ESCAPE 子句,防 LIKE 注入,
 *  issue #31:无 ESCAPE 时反斜杠只是字面量,含 %/_ 的查询会静默查空)。
 *  2026-12-09 01-task 执行书 #7:不再 catch 吞错,SQL 故障抛给调用方,
 *  由路由层决定降级文案(/api/search 503、listSites 降级不过滤)。 */
export function searchSites(query: string): SiteRow[] {
  const d = getDb()
  const q = query.trim()
  if (!q) return []
  const words = q.split(/\s+/).map((w) => w.trim()).filter(Boolean)
  if (!words.length) return []
  // trigram FTS 对 <3 字符的词不支持 MATCH,统一走 LIKE 子串匹配
  const conds: string[] = []
  const vals: any[] = []
  for (const w of words) {
    // issue #31:SQLite LIKE 默认无转义符(反斜杠是字面量),转义必须配
    // ESCAPE 子句才生效;转义符本身(\)也要先转义,否则查询里的 \ 会
    // 被当成转义前缀吃掉后面的字符。
    conds.push(`(s.slug LIKE ? ESCAPE '\\' OR s.url LIKE ? ESCAPE '\\' OR s.title LIKE ? ESCAPE '\\' OR s.interest LIKE ? ESCAPE '\\' OR s.exclude LIKE ? ESCAPE '\\' OR s.notes LIKE ? ESCAPE '\\'
      OR EXISTS (SELECT 1 FROM site_tags st JOIN tags t ON t.id = st.tag_id WHERE st.site_uid = s.uid AND t.name LIKE ? ESCAPE '\\'))`)
    const like = '%' + w.replace(/[\\%_]/g, (c) => '\\' + c) + '%'
    vals.push(like, like, like, like, like, like, like)
  }
  return d.prepare(`
    SELECT s.* FROM sites s
    WHERE ${conds.join(' OR ')}
    ORDER BY s.updated_at DESC LIMIT 100
  `).all(...vals).map((r: any) => rowToSite(r))
}

// ---------- 告警 ----------

/**
 * 把某站某类的未解决告警置 resolved=1(2026-12-09 意见书#11:告警闭环)。
 * 触发点:refresh/generate 成功(同站同类熄灭)、worker 重排成功(stale_task)。
 * 按类对齐,不跨类误熄;返回熄灭条数。手动 resolve API 挂起(误报边缘情况再补)。
 */
export function resolveAlerts(siteUid: string, kind?: string): number {
  const d = getDb()
  const r = kind === undefined
    ? d.prepare(`UPDATE alerts SET resolved = 1 WHERE site_uid = ? AND resolved = 0`).run(siteUid)
    : d.prepare(`UPDATE alerts SET resolved = 1 WHERE site_uid = ? AND kind = ? AND resolved = 0`).run(siteUid, kind)
  return Number(r.changes)
}

// ---------- 列表(含派生字段) ----------

export interface ListSitesResult {
  sites: SiteView[]
  /** 检索降级警示:searchSites 故障时为 true,本次结果未过滤(2026-12-09 01-task #7) */
  queryDegraded?: boolean
}

export function listSites(opts: {
  status?: SiteStatus
  tag?: string
  category?: { l1: string; l2?: string }
  query?: string
  limit?: number
} = {}): SiteView[] {
  return listSitesEx(opts).sites
}

/** listSites 的完整版:query 过滤失败时降级为不过滤并带警示字段(2026-12-09 01-task #7)。 */
export function listSitesEx(opts: {
  status?: SiteStatus
  tag?: string
  category?: { l1: string; l2?: string }
  query?: string
  limit?: number
} = {}): ListSitesResult {
  const d = getDb()
  let sql = 'SELECT * FROM sites WHERE 1=1'
  const vals: any[] = []
  if (opts.status) { sql += ' AND status = ?'; vals.push(opts.status) }
  if (opts.category?.l1) {
    sql += ` AND uid IN (
      SELECT sc.site_uid FROM site_categories sc JOIN categories c ON c.id = sc.category_id
      WHERE c.l1 = ? ${opts.category.l2 ? 'AND c.l2 = ?' : ''}
    )`
    vals.push(opts.category.l1)
    if (opts.category.l2) vals.push(opts.category.l2)
  }
  if (opts.tag) {
    sql += ` AND uid IN (
      SELECT st.site_uid FROM site_tags st JOIN tags t ON t.id = st.tag_id WHERE t.name = ?
    )`
    vals.push(opts.tag)
  }
  sql += ' ORDER BY updated_at DESC'
  if (opts.limit) { sql += ' LIMIT ?'; vals.push(opts.limit) }
  let rows = d.prepare(sql).all(...vals).map((r: any) => rowToSite(r))

  let queryDegraded = false
  if (opts.query?.trim()) {
    try {
      const hits = new Set(searchSites(opts.query).map((s) => s.uid))
      rows = rows.filter((s) => hits.has(s.uid))
    } catch (e) {
      // 降级(2026-12-09 01-task 执行书 #7):检索故障不让列表"看起来空了",
      // 降级为不过滤并在响应带警示字段;结构化错误留痕。
      queryDegraded = true
      console.error(`[db] listSites query 检索失败,降级为不过滤:`, e)
      recordDegraded('listSites-query', `query="${opts.query}" 检索失败,降级为不过滤: ${String(e).slice(0, 200)}`)
    }
  }

  // 派生:rss 条目数 / 分类 / 标签(站点量级小,直接逐站取)
  // 02-task 第 3 组步骤 3.4:条目计数优先读最后一次 feed_write 的 items
  // (三写入方落盘后都记,同源不过期),无记录/写追溯未落时回退文件判据——
  // 替代「每次列表请求逐站读文件解析 rss.xml」(105 站 × 每次列表 = 105 次文件读)。
  // rss_items 缓存列永远不做(执行书放弃清单:三写入方挡不住缓存过期,
  // feed_writes 是替代方案)。
  const fwBySite = new Map<string, FeedWriteRow | null>()
  const out: SiteView[] = []
  for (const s of rows) {
    const hasRss = fs.existsSync(path.join(SITES_DIR, s.slug, 'rss.xml'))
    let fw = fwBySite.get(s.uid)
    if (fw === undefined) {
      fw = latestFeedWrite(s.uid)
      fwBySite.set(s.uid, fw)
    }
    const rssItems = fw && fw.items != null ? fw.items : (hasRss ? countRssItems(s.slug) : 0)
    out.push({
      ...s,
      rssItems,
      rssPath: hasRss ? `/rss/${s.slug}` : null,
      hasRss,
      rssUrl: `/rss/${s.slug}`,
      previewUrl: `/preview.html?id=${s.slug}`,
      categories: listCategoriesOf(s.slug),
      tags: getTagsOf(d, s.uid),
    })
  }
  return { sites: out, ...(queryDegraded ? { queryDegraded: true } : {}) }
}

/** 解析 rss.xml 的 <item> 数(轻量,不建条目表;后续如需条目级扩展再加)。 */
export function countRssItems(slug: string): number {
  try {
    const xml = fs.readFileSync(path.join(SITES_DIR, slug, 'rss.xml'), 'utf8')
    return (xml.match(/<item>/g) ?? []).length
  } catch {
    return -1
  }
}

/**
 * 解析 rss.xml 的 <content:encoded> 元素数(2026-12-14 13-task 步骤 1)。
 * 欠全文判据的事实源函数:数开标签出现次数即元素数(CDATA 内容跨行时
 * 开/闭标签都可能出现,但闭标签 </content:encoded> 不含开标签前缀,
 * split 开标签不受干扰;与退役看门狗 fulltext-watchdog.mjs.retired-20261211
 * 的 xml.split('<content:encoded>').length - 1 同款)。
 * 读失败(rss.xml 缺失/不可读)返 -1,与 countRssItems 同语义——调用方
 * (backfillFulltext)据此跳过,不捞 scraper 已坏的站。
 */
export function countFulltextItems(slug: string): number {
  try {
    const xml = fs.readFileSync(path.join(SITES_DIR, slug, 'rss.xml'), 'utf8')
    return xml.split('<content:encoded>').length - 1
  } catch {
    return -1
  }
}

// ---------- meta.json 兼容镜像 ----------

/**
 * sites/<id>/meta.json 兼容镜像:DB 是事实源,镜像由 writeMetaMirror 单向刷出。
 * 2026-12-09 review#1:外部消费方(gen-rss/verify-batch/fulltext-fast/tick.sh/
 * maintain 模板)已全部改读 DB;镜像写入受 W2RSS_META_MIRROR 开关控制
 * (默认仍写,留一个版本周期回退窗口;设 0 停写后可用 scripts/retire-meta-mirror.ts 清存量)。
 */
export function writeMetaMirror(slug: string): void {
  if (!META_MIRROR_ENABLED) return
  const d = getDb()
  const s = getSiteBySlug(slug)
  if (!s) return
  const lastRun = d.prepare(
    'SELECT * FROM runs WHERE site_uid = ? ORDER BY id DESC LIMIT 1',
  ).get(s.uid) as any
  const meta: any = {
    id: s.slug,
    url: s.url,
    interest: s.interest,
    exclude: s.exclude,
    status: s.status,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  }
  if (s.title) meta.title = s.title
  if (s.notes) meta.notes = s.notes
  const cats = listCategoriesOf(slug)
  if (cats.length) meta.category = cats[0]
  const tags = getTagsOf(d, s.uid)
  if (tags.length) meta.tags = tags
  if (s.sessionId) meta.sessionId = s.sessionId
  if (lastRun) {
    meta.lastRun = {
      ok: lastRun.status === 'ok',
      exitCode: lastRun.exit_code,
      finishedAt: lastRun.finished_at ?? lastRun.started_at,
      ...(lastRun.error ? { error: lastRun.error } : {}),
      ...(lastRun.agent_result ? { agentResult: lastRun.agent_result } : {}),
    }
  }
  const dir = path.join(SITES_DIR, slug)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n')
}

// ---------- 存量迁移 ----------

export interface MigrationReport {
  imported: number
  skipped: number
  orphanDirs: string[]
  /** 含真实产物(rss.xml/scraper.ts)的孤儿目录,2026-12-11 02-task #3c:可人工认领或清理。 */
  orphanArtifacts: string[]
  /** 损坏或缺 id/url 的 meta.json(issue #1:原来静默计入 skipped,无法定位)。 */
  invalid: string[]
  /**
   * DELETE 接口改名留痕的目录(`.deleted-<ts>` 后缀,含 meta.json),
   * 只报告不导入、不计 skipped——它们是待人工清理的删除产物,不是孤儿
   * (issue #24:原实现把这类目录当孤儿导入,以目录名为 slug 建回僵尸行)。
   */
  deletedDirs: string[]
}

/**
 * 幂等迁移:sites/<id>/meta.json → DB。
 * 规则:DB 无此 slug 才导入;DB 已有此 slug 即 skip(DB 是唯一事实源,
 * 不做字段比对——镜像退役后 meta.json 无外部更新源,比对没有输入;
 * 原注释「updatedAt 更新则覆盖基础字段」与代码不符,2026-12-11 02-task #7 修正)。
 * 孤儿目录(无 meta.json)只报告;含 rss.xml/scraper.ts 真实产物的另列
 * orphanArtifacts,提示可人工认领或清理(删数据不在自动范围,02-task #3c)。
 *
 * issue #24 修复(已删站点不再被启动迁移复活):
 *   DELETE 接口把目录 rename 成 `<id>.deleted-<ts>`(meta.json 随目录走)再删
 *   DB 行;原实现下次启动 migrateFromMeta 扫 sites/ 时把这类目录当孤儿导入,
 *   以目录名为 slug 建回僵尸行(status=ready、next_fetch_at 空,被 scheduler
 *   入队白跑抓取;slug 含 '.' 过不了 validateId,API 全 400,只能手工删库)。
 *   修法:名字含 '.deleted-' 的目录是删除留痕,跳过导入并单列 deletedDirs
 *   报告(不计 skipped,不是"无效 meta.json"语义;不进 orphanDirs,避免
 *   server.ts 的孤儿汇总把它当待认领孤儿告警)。真实站点 ID 匹配
 *   ID_RE /^[a-z0-9_-]{2,64}$/,不含 '.deleted-' 子串,不会误伤正常目录。
 *
 * issue #1 字段保真修复(原实现三处丢数据):
 *   ① title/notes 原来被 INSERT 写死空串 → 现按 meta.json 原值导入;
 *   ② tags 原来完全没导 → 现导 tags/site_tags(与 setSiteTags 同语义);
 *   ③ 分类原来只认旧 category.l1 单对象 → 现兼容 category 单对象与
 *      categories 数组两种形态(与 API 创建/修改入口同语义)。
 * 单站导入包事务:任一步失败整站回滚,不留半截行;坏 JSON/缺 id/url 进
 * invalid 清单不再静默。sitesDir 参数供隔离副本测试(issue #1 测试方式 1),
 * 缺省用生产 SITES_DIR,行为与旧版一致。
 */
export function migrateFromMeta(sitesDir?: string): MigrationReport {
  const d = getDb()
  const dir0 = sitesDir ?? SITES_DIR
  const report: MigrationReport = { imported: 0, skipped: 0, orphanDirs: [], orphanArtifacts: [], invalid: [], deletedDirs: [] }
  if (!fs.existsSync(dir0)) return report
  for (const entry of fs.readdirSync(dir0, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const slug = entry.name
    // issue #24:DELETE 接口改名留痕的目录(`.deleted-<ts>`),不导入、不计 skipped,
    // 单列 deletedDirs 报告。判据是名字含 '.deleted-'(DELETE 的固定后缀形态),
    // 与 server.ts 的 rename 目标 `${dir}.deleted-${ts}` 同口径。
    if (slug.includes('.deleted-')) {
      report.deletedDirs.push(slug)
      continue
    }
    const metaPath = path.join(dir0, slug, 'meta.json')
    if (!fs.existsSync(metaPath)) {
      report.orphanDirs.push(slug)
      // 02-task #3c:目录若含真实产物,说明曾有真站——单列出来供人工认领或清理
      const dir = path.join(dir0, slug)
      if (fs.existsSync(path.join(dir, 'rss.xml')) || fs.existsSync(path.join(dir, 'scraper.ts'))) {
        report.orphanArtifacts.push(slug)
      }
      continue
    }
    let m: any
    try { m = JSON.parse(fs.readFileSync(metaPath, 'utf8')) } catch {
      report.skipped++; report.invalid.push(slug)
      recordDegraded('migrate', `meta.json 损坏无法解析,跳过: ${slug}`)
      continue
    }
    if (!m?.id || !m?.url) {
      report.skipped++; report.invalid.push(slug)
      recordDegraded('migrate', `meta.json 缺 id/url,跳过: ${slug}`)
      continue
    }

    const existing = getSiteBySlug(slug)
    if (existing) {
      report.skipped++
      continue
    }
    let uid = newUid()
    while (d.prepare('SELECT 1 FROM sites WHERE uid = ?').get(uid)) uid = newUid()
    let host = ''
    try { host = new URL(m.url).host } catch { /* keep empty */ }
    // 单站事务:site 行 + 分类 + 标签 + runs 审计要么全成要么全无(issue #1)
    d.exec('BEGIN')
    try {
      d.prepare(`
        INSERT INTO sites(uid, slug, url, title, host, interest, exclude, status, notes, session_id, created_at, updated_at, last_run_at, last_run_ok, interval_minutes)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        uid, slug, m.url, String(m.title ?? ''), host, m.interest ?? '', m.exclude ?? '',
        m.status ?? 'queued', String(m.notes ?? ''), m.sessionId ?? null,
        m.createdAt ?? new Date().toISOString(), m.updatedAt ?? new Date().toISOString(),
        m.lastRun?.finishedAt ?? null,
        m.lastRun ? (m.lastRun.ok ? 1 : 0) : null,
        Number.isInteger(m.intervalMinutes) && m.intervalMinutes > 0 ? m.intervalMinutes : 720,
      )
      // 分类:兼容旧 category 单对象({l1,l2})与新 categories 数组(issue #1)
      const catList: { l1: string; l2?: string }[] = []
      if (Array.isArray(m.categories)) {
        for (const c of m.categories) {
          if (c && typeof c.l1 === 'string' && c.l1.trim()) catList.push({ l1: c.l1.trim(), l2: typeof c.l2 === 'string' ? c.l2.trim() : '' })
        }
      } else if (m.category && typeof m.category.l1 === 'string' && m.category.l1.trim()) {
        catList.push({ l1: m.category.l1.trim(), l2: typeof m.category.l2 === 'string' ? m.category.l2.trim() : '' })
      }
      for (const c of catList) {
        const cid = ensureCategory(c.l1, c.l2 ?? '')
        d.prepare('INSERT OR IGNORE INTO site_categories(site_uid, category_id) VALUES (?, ?)').run(uid, cid)
      }
      // 标签:与 setSiteTags 同语义(trim、去空、重名合并)(issue #1)
      if (Array.isArray(m.tags)) {
        for (const t of m.tags) {
          const name = String(t ?? '').trim()
          if (!name) continue
          const tid = ensureTag(name)
          d.prepare('INSERT OR IGNORE INTO site_tags(site_uid, tag_id) VALUES (?, ?)').run(uid, tid)
        }
      }
      // 旧 lastRun → runs 审计(补一条历史,便于统一查看)
      if (m.lastRun?.finishedAt) {
        const startedAt = m.lastRun.finishedAt // 旧数据无开始时间,以结束时间近似
        d.prepare(`
          INSERT INTO runs(site_uid, mode, status, exit_code, error, agent_result, session_id, started_at, finished_at, duration_ms)
          VALUES (?, 'generate', ?, ?, ?, ?, ?, ?, ?, 0)
        `).run(uid,
          m.lastRun.ok ? 'ok' : 'failed',
          m.lastRun.exitCode ?? null,
          m.lastRun.error ?? null,
          m.lastRun.agentResult ?? null,
          m.sessionId ?? null,
          startedAt, m.lastRun.finishedAt)
      }
      d.exec('COMMIT')
    } catch (e) {
      try { d.exec('ROLLBACK') } catch { /* 无活动事务 */ }
      recordDegraded('migrate', `meta.json 导入失败,整站回滚: ${slug}: ${String(e).slice(0, 200)}`)
      report.skipped++
      report.invalid.push(slug)
      continue
    }
    report.imported++
  }
  return report
}