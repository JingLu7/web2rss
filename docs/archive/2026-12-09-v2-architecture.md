# web2rss v2 架构落地实施计划

> ⚠️ 历史快照(2026-12-09,已执行完毕)。本文件只作过程留档,当前行为以 `docs/web2rss-design.md`、`docs/web2rss-spec.md` 与代码为准;文中行号/提交号/任务编号对应 2026-12-09 前后的仓库状态。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 web2rss 从"单进程 + JSON 队列文件"改成"api/worker 双进程 + SQLite tasks 表 + 定时刷新",让 api 可随意重启而不打断长任务,并让 feed 定时保鲜。

**Architecture:** 一个 SQLite 库(web2rss.db)作唯一事实源;api 进程只读写 DB 和入队;worker 进程独占 pump(串行消费 tasks 表)、定时模块(只入队不执行)与 runner(spawn dsh)。两进程通过 tasks 表通信,无 IPC。

**Tech Stack:** Node 24 + TypeScript(tsx 直跑,无构建步)、Fastify 5、node:sqlite(零依赖)、现有 dsh headless runner。

**Spec:** `web2rss/docs/web2rss-design.md` 与 `web2rss/docs/web2rss-spec.md`(本计划从 spec 推导,执行者两份都要读)。

## Global Constraints

- 零新依赖:不装 pg-boss/Redis/Postgres;队列就是 tasks 表。
- 串行不变:worker 一次只跑一个任务(ollama 单模型)。
- 兼容不破:现有 API 路径与返回结构不变;`GET /rss/:id` 仍由 api 直发文件。
- meta.json 镜像继续单向刷出(外部 pipeline 脚本仍读),但新代码一律走 DB。
- 迁移幂等:启动时执行,跑两次结果一致。
- 仓库无 git:不写 commit 步骤,每个 Task 末尾用"验证"代替。

## Review Focus

- 双进程并发写 SQLite:api 写任务行时 worker 正在 UPDATE 认领 —— WAL 模式 + 单条 UPDATE 认领语句防双领(Task 1/2 的测试钉住)。
- 服务重启时的状态残留:generating 站与 running 任务由谁收尾 —— worker 启动接管 + 超龄对账(Task 3/5 钉住)。
- 定时刷新风暴:重启后大量 next_fetch_at 过期 —— 每站每次 tick 只入队一次(singleton 语义,Task 5 钉住)。
- 刷新失败误伤:refresh 失败不应把 ready 站打成 failed —— 只加 fail_count(Task 5/6 钉住)。
- 旧调用方:queue-state.json 退役后 check-queue.mjs 等脚本读什么 —— 改读 /api/tasks(Task 7 钉住)。

---

### Task 1:tasks 表与 sites 刷新列(数据层)

**Files:**
- Modify: `web2rss/src/db.ts`(migrate 函数追加两表/两列;新增 tasks CRUD)
- Create: `web2rss/src/tasks.ts`(任务契约与队列操作,api/worker 共用)
- Test: `web2rss/scripts/test-tasks.ts`(node:test,零依赖)

**Interfaces:**
- Consumes: 现有 `getDb()`、`SiteRow`
- Produces:
  - `type TaskMode = 'generate' | 'maintain' | 'fulltext' | 'refresh'`
  - `interface TaskRow { id: number; siteUid: string; slug: string; mode: TaskMode; payload: Record<string, unknown>; status: 'pending'|'running'|'ok'|'failed'|'cancelled'; attempts: number; enqueuedAt: string; startedAt: string|null; finishedAt: string|null; error: string|null }`
  - `enqueueTask(siteSlug: string, mode: TaskMode, payload?: Record<string, unknown>): { id: number; queued: boolean }`(同站同 mode 已有 pending 时返回 `{queued:false}`,即 singleton)
  - `claimTask(): TaskRow | null`(单条 UPDATE 认领最早 pending)
  - `finishTask(id: number, patch: { status: 'ok'|'failed'; error?: string|null }): void`
  - `cancelTask(id: number): boolean`(仅 pending 可撤)
  - `listTasks(opts?: { status?: string; site?: string; limit?: number }): TaskRow[]`
  - sites 新列:`next_fetch_at TEXT`、`interval_minutes INTEGER DEFAULT 720`、`fail_count INTEGER DEFAULT 0`、`last_refresh_at TEXT`、`last_refresh_ok INTEGER`
  - `patchSiteRefresh(slug, patch)`:只动刷新列

- [ ] **Step 1: 写失败测试** `scripts/test-tasks.ts`:用 `node:test`,把 `DB_FILE` 指到临时文件(通过环境变量 `W2RSS_DB_FILE` 让 db.ts 支持测试库),断言:enqueue 后 listTasks 有一行 pending;同站同 mode 二次 enqueue 返回 queued=false;claimTask 认领后 status=running 且第二次 claim 拿到别的任务;finishTask 后 status=ok;cancelTask 对 running 任务返回 false;sites 新列默认值正确。
- [ ] **Step 2: 跑测试确认失败** Run: `cd web2rss && W2RSS_DB_FILE=/tmp/w2rss-test.db npx tsx --test scripts/test-tasks.ts` Expected: FAIL(tasks.ts 不存在)
- [ ] **Step 3: 实现** db.ts migrate 追加 `CREATE TABLE IF NOT EXISTS tasks(...)`(字段见 Interfaces)与 sites 五列(`ALTER TABLE ... ADD COLUMN` 包 try/catch 保幂等);config.ts 支持 `W2RSS_DB_FILE` 覆盖 DB_FILE;新建 src/tasks.ts 实现全部函数,claimTask 用 spec 里那条单语句 UPDATE + 回读。
- [ ] **Step 4: 跑测试确认通过** 同 Step 2 命令,Expected: PASS 全部断言
- [ ] **Step 5: 验证** 对现有 web2rss.db 跑一次 migrate(启动 server 即可),`sqlite3 web2rss.db ".schema tasks"` 有表、`.schema sites` 有五列;重启后 schema 不报错(幂等)。

### Task 2:api 进程接入 tasks 表

**Files:**
- Modify: `web2rss/src/server.ts`(POST subscriptions 改走 enqueueTask;新增 /api/tasks、/api/tasks/:id/cancel、/api/subscriptions/:id/refresh、/api/health;删除启动清扫中"generating→failed"对 worker 的误伤逻辑——改为只清"无 worker 认领"的残留,见 Task 3 语义,本任务先保留但打日志)
- Modify: `web2rss/src/queue.ts`(enqueue 改为写 tasks 表;pump 移除,queueSnapshot 改读 tasks)
- Test: `scripts/test-api.ts`(node:test + fastify inject)

**Interfaces:**
- Consumes: Task 1 的 `enqueueTask/listTasks/cancelTask`
- Produces:
  - `GET /api/tasks?status=&site=&limit=` -> `{ tasks: TaskRow[], pending: number, running: number }`
  - `POST /api/tasks/:id/cancel` -> `{ cancelled: boolean }`(404/409 语义)
  - `POST /api/subscriptions/:id/refresh` -> 202 `{ id, status:'queued', mode:'refresh' }`
  - `GET /api/health` -> `{ api:'up', worker: { lastTickAt: string|null, running: TaskRow|null }, queue: { pending: number } }`(worker 心跳由 Task 5 写入 `worker_heartbeat` 表或 sites 旁路——本任务先返回 worker 字段为 null,Task 5 补)
  - 旧 `GET /api/queue` 保持可用(内部改读 tasks 表,返回 `{ busy, queue }` 兼容结构)

- [ ] **Step 1: 写失败测试** `scripts/test-api.ts`:inject 请求断言:POST subscriptions 后 /api/tasks 有一行 pending generate;POST refresh 返回 202 且 tasks 出现 refresh 行;cancel pending 任务后 status=cancelled;GET /api/queue 兼容结构仍在。
- [ ] **Step 2: 跑测试确认失败** Run: `cd web2rss && npx tsx --test scripts/test-api.ts` Expected: FAIL
- [ ] **Step 3: 实现** server.ts 与 queue.ts 按 Interfaces 改造;queue.ts 的 pump/持久化逻辑整体删除(文件保留 enqueue 的兼容壳,内部调 enqueueTask);POST subscriptions 的响应里 queuePosition 改从 listTasks 数 pending。
- [ ] **Step 4: 跑测试确认通过** 同 Step 2,Expected: PASS
- [ ] **Step 5: 验证** 重启服务,`curl -X POST .../api/subscriptions` 提交一个测试站后 `curl /api/tasks` 可见 pending 行;`curl /api/queue` 结构不变。

### Task 3:worker 进程(pump + runner 迁移)

**Files:**
- Create: `web2rss/src/worker.ts`(独立进程入口:启动清扫 -> 心跳 -> pump 循环)
- Modify: `web2rss/src/runner.ts`(runAgent 增加 task 关联:finishRun 时写 tasks 表 finishTask;入参增加 taskId)
- Modify: `web2rss/package.json`(scripts: `start:api`、`start:worker`、`start` 保持单进程兼容)
- Test: `scripts/test-worker.ts`(node:test,claim->run 假任务->finish 全链路,runner 用 stub)

**Interfaces:**
- Consumes: Task 1 `claimTask/finishTask/listTasks`;现有 `runAgent(input, hooks)`
- Produces:
  - worker 主循环:`while(true){ const t=claimTask(); if(!t){ await sleep(5s); continue } await runTask(t) }`
  - `runTask(t)`:mode 分发(generate/maintain/fulltext 走 runAgent;refresh 走 Task 6 的 runRefresh);结束后 finishTask + 写 sites 状态 + writeMetaMirror
  - 启动清扫:tasks 表 running 且 started_at 超 130min -> 标 failed;sites generating 但无 running 任务 -> 标 failed(旧行为收敛到这里)
  - 心跳:每 30s 写 `worker_heartbeat` 表(key/value:last_tick_at、running_task_id)——Task 2 的 /api/health 读它
  - SIGTERM:停止领新任务,等在跑任务结束(最长 REFRESH/GENERATE 超时),finishTask 后退出

- [ ] **Step 1: 写失败测试** `scripts/test-worker.ts`:临时库里 enqueue 两个任务,stub runner,断言 pump 按 id 顺序认领并执行、finishTask 落 ok、心跳表有记录、SIGTERM 处理函数存在且幂等。
- [ ] **Step 2: 跑测试确认失败** Run: `cd web2rss && npx tsx --test scripts/test-worker.ts` Expected: FAIL
- [ ] **Step 3: 实现** worker.ts 按 Interfaces 写;runner.ts 的 runAgent 签名加 `taskId?: number`,close 回调里补 finishTask;package.json 加 scripts。
- [ ] **Step 4: 跑测试确认通过** 同 Step 2,Expected: PASS
- [ ] **Step 5: 验证** 手动:起 worker,API 提交一个站,观察 tasks 行 pending->running->ok/failed 翻转,agent.log 有输出;杀 worker 重启,running 超龄行被清扫。

### Task 4:meta.json 镜像与旧脚本收敛

**Files:**
- Modify: `web2rss/scripts/check-queue.mjs`(改读 /api/tasks 判 stuck;保留只读语义)
- Modify: `pipeline/watchdog.mjs`(队列判断改读 /api/tasks;maintain 触发不变)
- 不删 meta.json 镜像(外部脚本仍读,spec 已定"迁移完成后退役"——本任务只收敛队列读取,镜像退役留到 v2.1)

**Interfaces:**
- Consumes: `GET /api/tasks`
- Produces: check-queue.mjs 的 verdict 语义不变(ok/stalled/stuck/server-down),stuck 判定改为"tasks 有 pending 且无 running 超过 10min"

- [ ] **Step 1: 改 check-queue.mjs** 读 /api/tasks 替代 queue-state.json;stuck 判定按上面语义;输出结构加 `tasks:{pending,running}`。
- [ ] **Step 2: 改 watchdog.mjs** 同上;其余职责(服务重启、maintain 续会话)不动。
- [ ] **Step 3: 验证** 服务跑着时 `node scripts/check-queue.mjs` 输出 verdict=ok 且含 tasks 字段;入队一个任务后重跑,running 出现。

### Task 5:定时模块(scheduler + health.sweep + 心跳落库)

**Files:**
- Modify: `web2rss/src/worker.ts`(注册三个定时循环:scheduler.tick 5min、health.sweep 10min、alert.sweep 30min;心跳写 worker_heartbeat 表)
- Create: `web2rss/src/scheduler.ts`(纯函数:扫到期站 -> enqueueTask refresh;对账半截任务)
- Test: `scripts/test-scheduler.ts`(node:test,临时库)

**Interfaces:**
- Consumes: Task 1 `enqueueTask`(singleton)、`claimTask`;sites 新列
- Produces:
  - `scheduleDueSites(): { enqueued: number }`:扫 `status='ready' AND (next_fetch_at IS NULL OR next_fetch_at <= now())` -> 每站 enqueueTask(slug,'refresh');入队成功后 `UPDATE sites SET next_fetch_at = now() + interval_minutes`
  - `sweepStaleTasks(): { swept: number }`:running 超 130min -> finishTask failed;对账 agent.log mtime(>20min 无写入 -> 标 failed,日志记录"待续会话")
  - `sweepAlerts(): AlertRow[]`:`fail_count >= 3` 或 rss.xml 连续 2 次 0 条目 -> 写 `alerts` 表(site_uid、kind、detail、created_at、resolved)
  - worker_heartbeat 表:`CREATE TABLE IF NOT EXISTS worker_heartbeat(key TEXT PRIMARY KEY, value TEXT, updated_at TEXT)`

- [ ] **Step 1: 写失败测试** `scripts/test-scheduler.ts`:临时库插两个 ready 站(next_fetch_at 一个过期一个未到期),断言 scheduleDueSites 只入队过期站且入队后 next_fetch_at 被推后;同站二次调用不入队;running 超龄行被 sweep 标 failed。
- [ ] **Step 2: 跑测试确认失败** Run: `cd web2rss && npx tsx --test scripts/test-scheduler.ts` Expected: FAIL
- [ ] **Step 3: 实现** scheduler.ts 按 Interfaces;scheduler.tick/health.sweep/alert.sweep 挂进 worker 主循环(setInterval,错误只记日志不崩进程)。
- [ ] **Step 4: 跑测试确认通过** 同 Step 2,Expected: PASS
- [ ] **Step 5: 验证** 起 worker,手动把某站 next_fetch_at 调到过去,5min 内 tasks 出现 refresh 行且站点 next_fetch_at 被推后;`/api/health` 的 worker 字段非 null。

### Task 6:refresh 任务执行器(零 token 刷新)

**Files:**
- Create: `web2rss/src/refresh.ts`(`runRefresh(slug)`:spawn `npx tsx sites/<id>/scraper.ts` -> 管道给 `node scripts/gen-rss.mjs <id>` -> validate;超时 10min;成功/失败写 sites 刷新列与 fail_count;不动 site.status)
- Modify: `web2rss/src/worker.ts`(runTask 的 refresh 分支调 runRefresh)
- Test: `scripts/test-refresh.ts`(node:test,用 gongkong 真 scraper 或 stub)

**Interfaces:**
- Consumes: 现有 scraper.ts 契约(stdout JSON 数组)、gen-rss.mjs、validate-feed.mjs
- Produces: `runRefresh(slug: string): Promise<{ ok: boolean; items: number; error?: string }>`;成功:`fail_count=0, last_refresh_at=now, last_refresh_ok=1, next_fetch_at=now+interval`;失败:`fail_count+1, last_refresh_ok=0`(status 不变)

- [ ] **Step 1: 写失败测试** `scripts/test-refresh.ts`:对 gongkong 跑 runRefresh,断言 ok=true、items>=5、rss.xml 的 lastBuildDate 更新、fail_count=0;对不存在的 scraper 跑,断言 ok=false 且 fail_count+1。
- [ ] **Step 2: 跑测试确认失败** Run: `cd web2rss && npx tsx --test scripts/test-refresh.ts` Expected: FAIL
- [ ] **Step 3: 实现** refresh.ts 按 Interfaces;worker runTask 接线。
- [ ] **Step 4: 跑测试确认通过** 同 Step 2,Expected: PASS
- [ ] **Step 5: 验证** 手动 POST /api/subscriptions/gongkong/refresh,观察 tasks 行 ok、rss.xml 时间戳更新、零 dsh 进程(ps 确认无 headless spawn)。

### Task 7:前端与运维收尾

**Files:**
- Modify: `web2rss/public/index.html`(任务视图从 /api/queue 切到 /api/tasks;首页红点读 /api/health 的 alerts 数)
- Modify: `web2rss/README.md`(架构图、运行方式双进程、API 速查补新端点)
- Modify: `web2rss/package.json`(`start` 改为 `node scripts/start-all.mjs`?——不,保持 `tsx src/server.ts` 单进程兼容;新增 `start:all` 用 `node scripts/start-both.mjs` 依次拉起 api 与 worker 并各自落日志)
- Create: `web2rss/scripts/start-both.mjs`(spawn api 与 worker 两个子进程,日志分流 logs/api.log、logs/worker.log;任一退出则提示)

**Interfaces:**
- Consumes: Task 2/5 的 API
- Produces: `pnpm start:all` 一条命令起双进程;前端任务视图可用

- [ ] **Step 1: 改前端** index.html 的队列轮询改 /api/tasks(保留旧字段兼容),加 alerts 红点(读 /api/health)。
- [ ] **Step 2: 写 start-both.mjs** 按 Interfaces;`pnpm start:all` 验证两进程都起、日志分流、kill 一个另一个有提示。
- [ ] **Step 3: 更新 README** 架构图换成双进程;运行段落写双进程与单进程两种起法;API 速查补 /api/tasks、/api/health、refresh、cancel。
- [ ] **Step 4: 验证** `pnpm start:all` 起服务,浏览器开首页:站点列表正常、提交测试站任务在任务视图可见、刷新 gongkong 成功、红点逻辑在 fail_count>=3 时出现(可手动造数)。

## 实施顺序与依赖

Task 1 -> 2 -> 3 是主干(数据层 -> api -> worker),必须串行;Task 4 可与 3 并行;Task 5、6 依赖 3;Task 7 最后。每个 Task 完成即验证,不攒批。

## 验收标准(对应 spec)

1. 能否在 worker 跑任务期间重启 api 而不影响任务?(Task 2/3)
2. 能否只重启 worker 而 api 无感?(Task 3)
3. 到点的站能否被自动刷新且零 token?(Task 5/6)
4. 重启后过期刷新是否只补一次不堆积?(Task 5 singleton)
5. 旧脚本(check-queue/watchdog)是否仍工作?(Task 4)
6. 现有 105 站数据是否无损?(Task 1 幂等迁移 + 全程不删 sites 目录)