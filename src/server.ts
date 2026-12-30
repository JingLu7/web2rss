import Fastify from 'fastify'
import fastifyStatic from '@fastify/static'
import fs from 'node:fs'
import path from 'node:path'
import { ROOT, PUBLIC_DIR, SITES_DIR, PORT, HOST, ID_RE, LOGS_DIR, VERIFY_GATE_POLL_MS, VERIFY_GATE_MAX_MS, WORKER_DEAD_MS } from './config.js'
import { joinCdataSegments } from '../lib/cdata.ts'
import {
  validateId, siteExists, getMeta, getSiteFull, writeMeta, patchMeta, listSites,
  deleteSite as deleteSiteRow, agentLogTail,
} from './store.js'
import {
  createSite, patchSite, getSiteBySlug, listSites as dbListSites, searchSites,
  categoryTree, setSiteCategories, listCategoriesOf, listTags, setSiteTags,
  listRuns, migrateFromMeta, writeMetaMirror, deleteSite as dbDeleteSite, getDb,
  listSitesEx, latestFeedWrite,
} from './db.js'
import { assertPublicUrl, SsrfBlockedError } from '../lib/ssrf.ts'
import { enqueue, queueSnapshot } from './queue.js'
import { listTasks, taskCounts, cancelTask, enqueueTask } from './tasks.js'
import { recordDegraded } from './diag.js'
import { listTasks as listVerifyTasks, loadTask, rejudgeItem, verifyModel, TASK_ID_RE } from '../scripts/verify.js'

// 日志(2026-12-09 意见书#3):pino-roll transport 持续轮转。
// 此前只有 start-both/watchdog 启动时轮转,长跑期间日志无界增长
// (实测 673KB/天)。pino-roll 在 transport worker 线程内原子换 fd
// (Sonic-Boom),不受"进程持有 fd,rename 会写丢"限制——讨论书的
// 进程内 setInterval 方案因此被深度研究书否决,这里是执行书采定的修法。
// 轮转策略:单文件 20MB 或按天,保留 3 份历史。
// 注意:transport 形态下 fastify 的日志经 worker 线程写文件,
// start-both 的重定向文件(logs/api.log)不再承载 api 日志。
// 测试形态(W2RSS_TEST_NO_LOG=1,issue #22 的 CLI 测试用):pino-roll 的
// transport worker 会写隔离 logs/ 目录,但测试进程退出时 harness 会整体
// 删除该目录,transport 残留 fd 会刷 ENOENT 噪音;且测试不需要日志断言。
// 关闭 transport 改走 stdout(测试环境 stdio 已被接管,无副作用)。
const TEST_NO_LOG = process.env.W2RSS_TEST_NO_LOG === '1'
const app = Fastify({
  logger: TEST_NO_LOG
    ? { level: 'warn' }
    : {
        level: 'info',
        transport: {
          target: 'pino-roll',
          options: {
            file: path.join(LOGS_DIR, 'api.log'),
            size: '20m',
            frequency: 'daily',
            limit: { count: 3 },
            mkdir: true,
            symlink: true,
          },
        },
      },
})

// issue #22(只读诊断 CLI):/api/version 的两个字段。
// version = 代码版本,与 package.json 同步人工维护(发布约定,无独立 build 产物)。
// API_VERSION = 本服务实现的只读诊断 API 契约版本;契约变化时递增,
// CLI capabilities 与它协商(见 docs/agent-ops.md)。
const VERSION = '0.1.0'
const API_VERSION = '1'

await app.register(fastifyStatic, { root: PUBLIC_DIR, prefix: '/' })
await app.register(fastifyStatic, {
  root: SITES_DIR,
  prefix: '/sites',
  decorateReply: false,
})
app.setNotFoundHandler((req, reply) => {
  if (req.method === 'GET' && !req.raw.url?.startsWith('/api') && !req.raw.url?.startsWith('/rss')) {
    return reply.redirect('/index.html')
  }
  return reply.code(404).send({ error: 'not found' })
})

// ---- 基础设施:SQLite 事实源 ----
// 启动即做幂等迁移(存量 meta.json → DB),之后 DB 是唯一事实源。
// meta.json 兼容镜像已退役(2026-12-11 02-task #2):W2RSS_META_MIRROR=0 停刷,
// 存量已备份删除;目录无 meta.json 属正常,不再据此判孤儿——
// 孤儿判据改为「目录存在但 DB 无行」(见下)。
const mig = migrateFromMeta()
if (mig.imported) app.log.info(`migrated ${mig.imported} site(s) from meta.json into web2rss.db`)
// 降级留痕(2026-12-09 01-task 执行书 #9):orphanDirs 只 warn 不留痕改为
// recordDegraded 结构化留痕(无站点上下文,落日志);孤儿目录撞 409 时排障有据。
// 2026-12-11 02-task #3c:镜像退役后「无 meta.json」不再是孤儿判据(全部目录都无),
// 真孤儿 = 目录存在但 DB 无行。含真实产物(rss.xml/scraper.ts)的另提示可认领或清理
// (删数据不在自动范围,需本人确认)。
if (mig.orphanDirs.length) {
  const orphanInDb = mig.orphanDirs.filter((slug) => !getSiteBySlug(slug))
  if (orphanInDb.length) {
    app.log.warn(`orphan site dirs (not in DB): ${orphanInDb.join(', ')}`)
    recordDegraded('orphanDirs', `孤儿目录(DB 无此站点): ${orphanInDb.join(', ')}`)
    const withArtifacts = orphanInDb.filter((slug) => mig.orphanArtifacts.includes(slug))
    if (withArtifacts.length) {
      app.log.warn(`orphan dirs with real artifacts (rss.xml/scraper.ts),可人工认领或清理: ${withArtifacts.join(', ')}`)
      recordDegraded('orphanDirs', `孤儿目录含真实产物,可人工认领或清理(删数据需本人确认): ${withArtifacts.join(', ')}`)
    }
  }
}
// issue #1 修复:坏 JSON/缺 id/url 的 meta.json 在迁移内已逐条 recordDegraded 留痕
// (见 db.ts migrateFromMeta),启动路径不再静默;这里补一条汇总 warn,运维一眼可见。
if (mig.invalid.length) {
  app.log.warn(`invalid meta.json skipped (corrupt or missing id/url): ${mig.invalid.join(', ')}`)
}
// issue #24 修复:DELETE 留痕目录(`<id>.deleted-<ts>`)迁移时跳过不导入(不再复活成
// 僵尸行),这里只 info 报数供运维感知——它们是待人工清理的删除产物,不是孤儿。
if (mig.deletedDirs.length) {
  app.log.info(`deleted-site dirs skipped by migration (待人工清理): ${mig.deletedDirs.join(', ')}`)
}

// 启动清扫:上次进程死掉时处于 generating 的站标记为 failed(可手动重建),
// 避免列表永久卡在"生成中"。清扫后再恢复排队任务(它们会被 pump 重新标 generating)。
for (const s of listSites()) {
  if (s.status === 'generating') {
    patchMeta(s.id, { status: 'failed' })
  }
}
// 2026-12-09 意见书#6:startQueue() no-op 调用已删(v2 起队列恢复归 worker 启动清扫)。

// ---- 站点 ----

app.get('/api/subscriptions', async (req) => {
  const q = (req.query ?? {}) as { status?: string; tag?: string; category?: string; sub?: string; q?: string; limit?: string }
  const opts: Parameters<typeof listSitesEx>[0] = {}
  if (q.status && ['queued', 'generating', 'ready', 'failed', 'archived'].includes(q.status)) {
    opts.status = q.status as any
  }
  if (q.tag) opts.tag = q.tag
  if (q.category) {
    // 格式 "l1" 或 "l1/l2"
    const [l1, l2] = q.category.split('/')
    if (l1) opts.category = { l1, l2: l2 || undefined }
  }
  if (q.q) opts.query = q.q
  if (q.limit) opts.limit = Number(q.limit) || undefined
  // id 是 slug 的兼容别名(旧前端/脚本用 id;新代码用 slug)
  // 2026-12-09 01-task 执行书 #7:query 检索故障时降级为不过滤,响应带警示字段。
  const r = listSitesEx(opts)
  const sites = r.sites.map((s) => ({ ...s, id: s.slug }))
  return r.queryDegraded ? { sites, queryDegraded: true } : sites
})

/** 创建订阅。body: {id?, url, interest, exclude?, title?, notes?, category?: {l1,l2}, tags?: string[]}
 *  id 可省略 → 自动生成 slug(url host 派生 + 序号)。 */
app.post('/api/subscriptions', async (req, reply) => {
  const body = (req.body ?? {}) as Record<string, unknown>
  let url: URL
  try {
    url = new URL(String(body.url ?? '').trim())
    if (!/^https?:$/.test(url.protocol)) throw new Error('protocol')
  } catch {
    return reply.code(400).send({ error: 'url 必须是合法的 http(s) 地址' })
  }

  // SSRF 防护(issue #29):解析 URL 的 IP,命中私网/回环/链路本地段拒绝。
  // W2RSS_ALLOW_PRIVATE=1 显式放行(本地开发/测试用)。
  try {
    await assertPublicUrl(url.toString())
  } catch (e) {
    if (e instanceof SsrfBlockedError) {
      return reply.code(400).send({ error: `url 指向私网/回环/链路本地地址,已拒绝: ${e.message}` })
    }
    throw e
  }

  const interest = String(body.interest ?? '').trim()
  if (!interest) return reply.code(400).send({ error: '必须填写"关注的信息"' })

  // slug:用户给了就用,没给就从 host 派生
  let slug = String(body.id ?? '').trim().toLowerCase()
  if (!slug) {
    const base = url.hostname.replace(/^www\./, '').replace(/\.[^.]+$/, '').replace(/[^a-z0-9_-]+/g, '-').slice(0, 40) || 'site'
    slug = base
    let n = 2
    while (siteExists(slug) || fs.existsSync(path.join(SITES_DIR, slug))) slug = `${base}-${n++}`
  } else if (!validateId(slug)) {
    return reply.code(400).send({ error: 'id 只允许小写字母/数字/下划线/中划线,2-64 位' })
  }
  if (siteExists(slug)) return reply.code(409).send({ error: `id ${slug} 已存在` })
  if (fs.existsSync(path.join(SITES_DIR, slug))) {
    return reply.code(409).send({ error: `目录 sites/${slug} 已存在(无 meta.json 的孤儿目录),请先处理` })
  }

  const site = createSite({
    slug,
    url: url.toString(),
    interest,
    exclude: String(body.exclude ?? '').trim(),
    title: String(body.title ?? '').trim(),
    notes: String(body.notes ?? '').trim(),
  })
  const cat = body.category as { l1?: unknown; l2?: unknown } | undefined
  const catsBody = Array.isArray(body.categories) ? body.categories : undefined
  let cats: { l1: string; l2: string }[] = []
  if (catsBody) {
    cats = catsBody
      .map((c: any) => ({ l1: String(c?.l1 ?? '').trim().slice(0, 32), l2: String(c?.l2 ?? '').trim().slice(0, 32) }))
      .filter((c) => c.l1)
  } else if (cat?.l1) {
    cats = [{ l1: String(cat.l1).trim().slice(0, 32), l2: String(cat.l2 ?? '').trim().slice(0, 32) }]
  }
  if (cats.length) setSiteCategories(slug, cats)
  const tags = Array.isArray(body.tags) ? body.tags.map(String) : []
  if (tags.length) setSiteTags(slug, tags)
  writeMetaMirror(slug)

  enqueue(slug, 'generate')
  return reply.code(202).send({
    id: slug, uid: site.uid, status: 'queued',
    queuePosition: queueSnapshot().queue.length, rssUrl: `/rss/${slug}`,
  })
})

app.get('/api/subscriptions/:id', async (req, reply) => {
  const { id } = req.params as { id: string }
  if (!validateId(id)) return reply.code(400).send({ error: 'invalid id' })
  const full = getSiteFull(id)
  if (!full) return reply.code(404).send({ error: 'no such site' })
  // 02-task 第 3 组步骤 3.3:站点详情加「最近写入」(writer+at+items),
  // 排障时 feed_writes 就是 rss.xml 变更日志。
  const site = getSiteBySlug(id)
  const lastFeedWrite = site ? latestFeedWrite(site.uid) : null
  return {
    ...full,
    categories: listCategoriesOf(id),
    rssUrl: `/rss/${id}`,
    logTail: agentLogTail(id, 80),
    runs: listRuns(id, 20),
    lastFeedWrite,
  }
})

/** 编辑站点字段(body 任意子集):url/title/interest/exclude/notes/status */
app.patch('/api/subscriptions/:id', async (req, reply) => {
  const { id } = req.params as { id: string }
  if (!validateId(id)) return reply.code(400).send({ error: 'invalid id' })
  if (!getSiteBySlug(id)) return reply.code(404).send({ error: 'no such site' })
  const body = (req.body ?? {}) as Record<string, unknown>
  const patch: Parameters<typeof patchSite>[1] = {}
  for (const k of ['url', 'title', 'interest', 'exclude', 'notes'] as const) {
    if (body[k] !== undefined) (patch as any)[k] = String(body[k])
  }
  // SSRF 防护(issue #29):PATCH 改 url 同样要过私网拦截,与 POST 同口径。
  // 只校验 url 这一个字段,其它字段不动。
  if (patch.url !== undefined) {
    try {
      await assertPublicUrl(patch.url)
    } catch (e) {
      if (e instanceof SsrfBlockedError) {
        return reply.code(400).send({ error: `url 指向私网/回环/链路本地地址,已拒绝: ${e.message}` })
      }
      throw e
    }
  }
  // 02-task #8b:status 只允许 queued/ready/failed/archived——generating 是
  // worker 的领地(pump 运行前标、收尾清),人工 PATCH 改 generating 会留下
  // 永远没人清的中间态(启动清扫只兜进程死亡,不兜运行中误改)。
  // setSiteStatus 状态机收敛是长期方向,本轮先堵误伤入口(执行书拍板 b 先行)。
  if (body.status !== undefined && ['queued', 'ready', 'failed', 'archived'].includes(String(body.status))) {
    patch.status = String(body.status) as any
  } else if (body.status !== undefined && String(body.status) === 'generating') {
    return reply.code(400).send({ error: 'status=generating 不允许人工设置(worker 领地)' })
  }
  const updated = patchSite(id, patch)
  writeMetaMirror(id)
  return updated
})

/** 删除站点:先删目录与 meta.json,再删 DB 行(默认;?keepDir=1 只删 DB 行保留产物)
 *  2026-12-09 01-task 执行书 #8 第一步+第二步(收尾 5.2):
 *  - 第一步:目录删除吞错改为改名留痕(rename 为 <id>.deleted-<ts>,不真删)。
 *  - 第二步(5.2):删除顺序调整——先 rename 目录,成功才删 DB 行 + meta.json;
 *    rename 失败不删 DB,站点标 archived 不真删(防中间态与复活)。
 *  - meta.json 删除失败记日志 + 响应带出"目录未删净,存在复活风险"。 */
app.delete('/api/subscriptions/:id', async (req, reply) => {
  const { id } = req.params as { id: string }
  if (!validateId(id)) return reply.code(400).send({ error: 'invalid id' })
  if (!getSiteBySlug(id)) return reply.code(404).send({ error: 'no such site' })
  const q = (req.query ?? {}) as { keepDir?: string }
  let dirNote: string | undefined
  if (q.keepDir === '1') {
    // 只删 DB 行,保留产物目录
    const del = deleteSiteRow(id)
    if (del.ok && !del.metaUnlinked) dirNote = 'meta.json 未删除,站点可能复活'
    return { deleted: id, ...(dirNote ? { warning: dirNote } : {}) }
  }
  // 5.2 顺序:先 rename 目录(留痕),成功才删 DB 行 + meta.json
  // 注意:rename 目标是 `<id>.deleted-<ts>`,migrateFromMeta 对这类目录跳过导入
  // (db.ts issue #24 修复),已删站点不再被启动迁移复活成僵尸行。
  const dir = path.join(SITES_DIR, id)
  const ts = new Date().toISOString().replace(/[:.]/g, '-')
  try {
    fs.renameSync(dir, `${dir}.deleted-${ts}`)
  } catch (renameErr) {
    // rename 失败(占用/权限):不删 DB,站点标 archived 不真删。
    // archived 站不会被 scheduler 扫中(scheduleDueSites 只扫 ready),
    // 也不会被 migrateFromMeta 复活(DB 行还在,migrateFromMeta 只导 DB 无此 slug 的)。
    app.log.error({ err: renameErr }, `delete site ${id}: rename 失败,标 archived 不真删`)
    patchSite(id, { status: 'archived' })
    recordDegraded('delete-site', `site ${id} 目录 rename 失败,已标 archived 不真删: ${String(renameErr).slice(0, 120)}`, getSiteBySlug(id)?.uid)
    return reply.code(500).send({ error: '目录删除失败(rename 失败),站点已标 archived 未真删', id })
  }
  // rename 成功:目录(含 meta.json)已随 rename 走,删 DB 行(级联删 tasks/runs/alerts)。
  // 注意:此时 sites/<id>/meta.json 已不存在(目录被 rename),store.deleteSite 的
  // unlink 会 ENOENT 失败——这是预期(镜像已随目录走),不算"未删净",不报 warning。
  const del = deleteSiteRow(id)
  if (!del.ok) dirNote = 'DB 行删除失败'
  return { deleted: id, ...(dirNote ? { warning: dirNote } : {}) }
})

/** 设置/修改分类(body: {categories: [{l1,l2?}]} 或旧版 {l1,l2};l1 空 = 清空) */
app.post('/api/subscriptions/:id/category', async (req, reply) => {
  const { id } = req.params as { id: string }
  if (!validateId(id)) return reply.code(400).send({ error: 'invalid id' })
  if (!getSiteBySlug(id)) return reply.code(404).send({ error: 'no such site' })
  const body = (req.body ?? {}) as { categories?: unknown; l1?: unknown; l2?: unknown }
  let cats: { l1: string; l2: string }[]
  if (Array.isArray(body.categories)) {
    cats = body.categories
      .map((c: any) => ({ l1: String(c?.l1 ?? '').trim().slice(0, 32), l2: String(c?.l2 ?? '').trim().slice(0, 32) }))
      .filter((c) => c.l1)
  } else if (body.l1) {
    cats = [{ l1: String(body.l1).trim().slice(0, 32), l2: String(body.l2 ?? '').trim().slice(0, 32) }]
  } else {
    cats = []
  }
  setSiteCategories(id, cats)
  writeMetaMirror(id)
  return { id, categories: listCategoriesOf(id) }
})

/** 设置标签(body: {tags: string[]}) */
app.post('/api/subscriptions/:id/tags', async (req, reply) => {
  const { id } = req.params as { id: string }
  if (!validateId(id)) return reply.code(400).send({ error: 'invalid id' })
  if (!getSiteBySlug(id)) return reply.code(404).send({ error: 'no such site' })
  const body = (req.body ?? {}) as { tags?: unknown }
  const tags = Array.isArray(body.tags) ? body.tags.map((t) => String(t).trim().slice(0, 32)).filter(Boolean) : []
  setSiteTags(id, tags)
  writeMetaMirror(id)
  return { id, tags }
})

// ---- 分类 / 标签 / 检索(侧边栏与搜索用) ----

app.get('/api/categories', async () => {
  const tree = categoryTree()
  const uncat = dbListSites().filter((s) => s.categories.length === 0).length
  return { tree, uncat }
})

app.get('/api/tags', async () => listTags())

// 2026-12-09 01-task 执行书 #7:searchSites 故障不再吞成"无结果"。
// /api/search 故障返回 503 +「搜索暂不可用」(可区分故障与无结果),
// 异常不穿透 Fastify 默认错误处理变 500 裸响应。
app.get('/api/search', async (req, reply) => {
  const q = ((req.query ?? {}) as { q?: string }).q ?? ''
  try {
    const hits = searchSites(q)
    return { q, hits: hits.map((s) => ({ uid: s.uid, slug: s.slug, url: s.url, title: s.title, host: s.host, interest: s.interest, status: s.status })) }
  } catch (e) {
    app.log.error({ err: e }, 'search failed')
    return reply.code(503).send({ error: '搜索暂不可用', q, degraded: true })
  }
})

// ---- 队列 ----

app.get('/api/queue', async () => queueSnapshot())

/** v2:任务列表(tasks 表)。status/site 过滤,新在前。 */
app.get('/api/tasks', async (req) => {
  const q = (req.query ?? {}) as { status?: string; site?: string; limit?: string }
  const opts: Parameters<typeof listTasks>[0] = {}
  if (q.status && ['pending', 'running', 'ok', 'failed', 'cancelled'].includes(q.status)) {
    opts.status = q.status as any
  }
  if (q.site) opts.site = q.site
  if (q.limit) opts.limit = Number(q.limit) || undefined
  const tasks = listTasks(opts)
  const counts = taskCounts()
  return { tasks, pending: counts.pending, running: counts.running }
})

/** v2:撤销 pending 任务。running/终态 409。 */
app.post('/api/tasks/:id/cancel', async (req, reply) => {
  const id = Number((req.params as { id: string }).id)
  if (!Number.isInteger(id) || id <= 0) return reply.code(400).send({ error: 'invalid task id' })
  const ok = cancelTask(id)
  if (!ok) return reply.code(409).send({ error: '任务不存在或已不在 pending 状态' })
  return { cancelled: true, id }
})

/** v2:手动触发单站刷新(零 token,重跑 scraper + gen-rss)。 */
app.post('/api/subscriptions/:id/refresh', async (req, reply) => {
  const { id } = req.params as { id: string }
  if (!validateId(id)) return reply.code(400).send({ error: 'invalid id' })
  if (!getSiteBySlug(id)) return reply.code(404).send({ error: 'no such site' })
  const r = enqueue(id, 'refresh')
  return reply.code(202).send({ id, status: 'queued', mode: 'refresh', queuePosition: r.position })
})

/** v2:健康检查。worker 心跳读 worker_heartbeat 表(api 与 worker 分进程后唯一通道)。
 *  2026-12-25 issue #22(只读诊断 CLI):补只读字段 workerHeartbeatAgeSec / workerAlive
 *  ——worker 心跳年龄与「是否失联」判定,让远端 CLI 不必自己推算(判据 = 心跳间隔 × 4,
 *  与 watchdog 同口径)。纯增量字段,老客户端忽略即可,兼容性不变。 */
app.get('/api/health', async () => {
  const d = getDb()
  const hb = d.prepare(`SELECT key, value, updated_at FROM worker_heartbeat`).all() as { key: string; value: string | null; updated_at: string }[]
  const map: Record<string, string> = {}
  for (const h of hb) map[h.key] = h.value ?? ''
  const counts = taskCounts()
  const running = listTasks({ status: 'running', limit: 1 })
  const lastTickAt = map.last_tick_at ?? null
  const ageSec = lastTickAt ? Math.max(0, Math.round((Date.now() - Date.parse(lastTickAt)) / 1000)) : null
  const alive = lastTickAt != null && ageSec != null && ageSec * 1000 < WORKER_DEAD_MS
  return {
    api: 'up',
    worker: {
      lastTickAt,
      running: running.length ? { id: running[0].id, slug: running[0].slug, mode: running[0].mode } : null,
      // issue #22:只读增量字段(老客户端忽略)。
      heartbeatAgeSec: ageSec,
      alive,
    },
    queue: { pending: counts.pending, running: counts.running },
  }
})

/** issue #22(只读诊断 CLI):最小版本/部署信息只读端点。
 *  返回 api 进程代码版本(package.json version)与部署 commit(环境变量
 *  W2RSS_DEPLOY_COMMIT,由部署方注入;未注入显式 null,不猜测)。
 *  部署 commit 无法确认时保持 null,远端不得用客户端 checkout 冒充。 */
app.get('/api/version', async () => {
  return {
    version: VERSION,
    apiVersion: API_VERSION,
    deployCommit: process.env.W2RSS_DEPLOY_COMMIT ?? null,
  }
})

/** v2:未解决告警列表(前端红点用)。 */
app.get('/api/alerts', async () => {
  const { listOpenAlerts } = await import('./scheduler.js')
  return { alerts: listOpenAlerts(50) }
})

// ---- RSS / 条目 ----

app.get('/api/subscriptions/:id/items', async (req, reply) => {
  const { id } = req.params as { id: string }
  if (!validateId(id)) return reply.code(400).send({ error: 'invalid id' })
  const p = path.join(SITES_DIR, id, 'rss.xml')
  if (!fs.existsSync(p)) return reply.code(404).send({ error: 'rss not ready' })

  const xml = fs.readFileSync(p, 'utf8')
  const meta = getMeta(id)
  // CDATA 剥离(2026-12-18 issue #7):gen-rss 对含 ]]> 的正文做无损分段,一个
  // 元素里可能有多段 CDATA——旧版只剥首尾包裹会把中间段标记当正文。改用
  // joinCdataSegments 拼接全部段(单段/多段通吃),无 CDATA 时原样返回。
  const pick = (item: string, tag: string) => {
    const m = item.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`))
    return m ? joinCdataSegments(m[1]).trim() : ''
  }
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => ({
    title: pick(m[1], 'title'),
    link: pick(m[1], 'link'),
    description: pick(m[1], 'description'),
    pubDate: pick(m[1], 'pubDate'),
    source: pick(m[1], 'source'),
  }))
  const ch = xml.match(/<channel>([\s\S]*?)<item>/)
  return {
    id,
    url: meta?.url ?? '',
    interest: meta?.interest ?? '',
    channelTitle: ch ? pick(ch[1], 'title') : '',
    total: items.length,
    items,
  }
})

app.get('/rss/:id', async (req, reply) => {
  const { id } = req.params as { id: string }
  if (!validateId(id)) return reply.code(400).send({ error: 'invalid id' })
  const p = path.join(SITES_DIR, id, 'rss.xml')
  if (!fs.existsSync(p)) return reply.code(404).send({ error: 'rss not ready' })
  reply.header('content-type', 'application/rss+xml; charset=utf-8')
  return fs.readFileSync(p)
})

// ---- 任务触发 ----

app.post('/api/subscriptions/:id/maintain', async (req, reply) => {
  const { id } = req.params as { id: string }
  const meta = getMeta(id)
  if (!meta) return reply.code(404).send({ error: 'no such site' })
  const r = enqueue(id, 'maintain')
  return reply.code(202).send({ id, status: 'queued', mode: 'maintain', queuePosition: r.position })
})

app.post('/api/subscriptions/fulltext', async (req, reply) => {
  const body = (req.body ?? {}) as { ids?: unknown }
  const ids = Array.isArray(body.ids) ? body.ids.map((s) => String(s)) : null
  const ready = dbListSites({ status: 'ready' })
  const targets = ids ? ready.filter((s) => ids.includes(s.slug)) : ready
  let n = 0
  for (const s of targets) {
    const r = enqueue(s.slug, 'fulltext')
    if (r.queued) n++
  }
  return reply.code(202).send({ enqueued: n, of: targets.length, queue: queueSnapshot() })
})

// ---- 网站核验(解耦模块:独立于采集队列,判定后端为 ollama) ----
// 2026-12-09 01-task 执行书 #6(verify 收编):verify 任务进 tasks 表,worker
// 认领执行(错峰 + runVerify + finishTask),api 只入队不再进程内异步执行。
// 重启可恢复:任务在 tasks 表,worker 重启后重新认领。
// rejudge(单条重判定)仍是人工即时操作,留在 api 内同步执行(带错峰闸门)。

/**
 * verify 错峰闸门(rejudge 单条用):verify 判定碰 ollama,与 agent 轨共用
 * 同一模型(NUM_PARALLEL=1)。开跑前若 agent 轨有 running 任务则等待其让出
 * (每 15s 查一次 tasks 表,跨进程可见)。
 * 「等而不超时」(2026-12-11 03-task 步骤 2.3,M6):VERIFY_GATE_MAX_MS <= 0 时
 * 无限等,agent 轨空了自然跑;设 >0 = 降级开关(最多等这么久照跑,旧行为)。
 * 与 worker.ts waitForAgentIdle 同款闸门,两处一起改。
 * verify 主任务的错峰已搬到 worker 侧(见 src/worker.ts waitForAgentIdle)。
 * VERIFY_GATE_* 已集中到 config.ts(2026-12-09 01-task #10)。
 */

async function agentTrackBusy(): Promise<boolean> {
  const d = getDb()
  const n = Number((d.prepare(
    `SELECT COUNT(*) AS n FROM tasks WHERE queue = 'agent' AND status = 'running'`,
  ).get() as any)?.n ?? 0)
  return n > 0
}

async function waitForAgentIdle(tag: string): Promise<void> {
  const t0 = Date.now()
  while (VERIFY_GATE_MAX_MS <= 0 || Date.now() - t0 < VERIFY_GATE_MAX_MS) {
    if (!(await agentTrackBusy())) return
    app.log.info(`verify ${tag}: agent 轨在跑,等待错峰(已等 ${Math.round((Date.now() - t0) / 1000)}s)`)
    await new Promise((r) => setTimeout(r, VERIFY_GATE_POLL_MS))
  }
  app.log.warn(`verify ${tag}: 等待错峰超降级上限 ${Math.round(VERIFY_GATE_MAX_MS / 60000)}min,照跑`)
}

app.get('/api/verify/tasks', async () => listVerifyTasks())
// 2026-12-18 issue #5 收口:返回调用时解析的核验模型(原来返回 import 时定格
// 的模块级常量,env 后设不生效)。
app.get('/api/verify/model', async () => ({ model: verifyModel() }))

app.get('/api/verify/tasks/:taskId', async (req, reply) => {
  const taskId = String((req.params as any).taskId)
  // 2026-12-11 10-task 批一 1.1:端点前置校验(意见书验收点「返 400」)。
  // 收口点仍在路径函数层(taskPath 内 assertTaskId,读写两端全覆盖),
  // 这里只是把「非法 taskId」从 404 提前成更准确的 400;不合法直接拒,
  // 不进入 loadTask 的文件读取。
  if (!TASK_ID_RE.test(taskId)) {
    return reply.code(400).send({ error: 'taskId 只允许中英文/数字/下划线/中划线,2-64 位' })
  }
  const t = loadTask(taskId)
  if (!t) return reply.code(404).send({ error: 'no such task' })
  return t
})

// 单条重新判定(人工核验时对疑似误判的条目重跑模型),结果写回任务文件
app.post('/api/verify/tasks/:taskId/rejudge', async (req, reply) => {
  const taskId = String((req.params as any).taskId)
  // 2026-12-11 10-task 批一 1.1:写面端点前置校验(同 GET;收口点仍在
  // taskPath 的 assertTaskId,这里提前返 400 语义更准)。
  if (!TASK_ID_RE.test(taskId)) {
    return reply.code(400).send({ error: 'taskId 只允许中英文/数字/下划线/中划线,2-64 位' })
  }
  const body = (req.body ?? {}) as { site?: unknown; link?: unknown }
  const site = String(body.site ?? '').trim()
  const link = String(body.link ?? '').trim()
  if (!site || !link) return reply.code(400).send({ error: 'site 与 link 必填' })
  try {
    await waitForAgentIdle(`rejudge ${site}`)
    const rec = await rejudgeItem(taskId, site, link)
    return rec
  } catch (e) {
    return reply.code(400).send({ error: (e as Error).message })
  }
})

app.post('/api/verify', async (req, reply) => {
  const body = (req.body ?? {}) as {
    taskId?: unknown; interest?: unknown; exclude?: unknown
    sites?: unknown; limit?: unknown; model?: unknown
  }
  const taskId = String(body.taskId ?? '').trim()
  const interest = String(body.interest ?? '').trim()
  const exclude = String(body.exclude ?? '').trim()
  const sites = Array.isArray(body.sites) ? body.sites.map(String) : undefined
  const limit = Math.max(0, Number(body.limit ?? 0) || 0)
  const model = String(body.model ?? '').trim() || undefined
  try {
    if (!taskId) return reply.code(400).send({ error: 'taskId 必填' })
    if (!interest) return reply.code(400).send({ error: 'interest 必填' })
    // 2026-12-09 01-task #6:只入队,worker 认领执行(错峰+runVerify)。
    // singleton:同 taskId 有 pending verify 任务时不重复入队(enqueueTask 保证)。
    const r = enqueueTask('', 'verify', { taskId, interest, exclude, sites, limit, model })
    if (!r.queued) return reply.code(409).send({ error: '该任务正在运行中' })
    return reply.code(202).send({ taskId, status: 'queued', taskId2: r.id })
  } catch (e) {
    return reply.code(400).send({ error: (e as Error).message })
  }
})

app.listen({ port: PORT, host: HOST }, (err) => {
  if (err) {
    app.log.fatal(err)
    process.exit(1)
  }
  app.log.info({ launchedBy: process.env.W2RSS_LAUNCHED_BY ?? 'unknown' }, `web2rss listening on http://${HOST}:${PORT} (root: ${ROOT}, db: ${path.join(ROOT, 'web2rss.db')})`)
})