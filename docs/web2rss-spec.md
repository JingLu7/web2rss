# web2rss 规格书 v2

> 阶段:架构重构。本文定义 v2 的数据模型、任务契约、API 与运行规格。总纲见 `web2rss-design.md`。
>
> **权威规则**(2026-12-10 意见书#10):spec 跟代码走——每完成一个 review 项,
> 同步更新本文件对应节;代码与本文冲突时以代码为准并回写本文。README 只留
> 运行手册(安装/启动/环境变量/验收记录),不承担规格描述。

## 数据模型(SQLite,唯一事实源)

### sites

| 列 | 类型 | 说明 |
|---|---|---|
| uid | TEXT PK | 系统生成,永不复用 |
| slug | TEXT UNIQUE | 用户自定义 id,URL/目录名用它 |
| url / title / host | TEXT | 站点基本信息 |
| interest / exclude / notes | TEXT | 关注语义 |
| status | TEXT | queued / generating / ready / failed / archived |
| session_id | TEXT | 最近一次 agent 会话(续跑用) |
| next_fetch_at | TEXT | 下次刷新时刻(新增) |
| interval_minutes | INTEGER | 刷新间隔,默认 720(新增) |
| fail_count | INTEGER | 连续刷新失败计数(新增) |
| last_refresh_at / last_refresh_ok | TEXT / INTEGER | 最近刷新结果(新增) |
| created_at / updated_at | TEXT | ISO8601 |

移除:`last_run_at` / `last_run_ok`(runs 表已覆盖,列表页 JOIN)。
> 2026-12-09 落地(意见书#2):两列保留为迁移化石(不再读、无写入方,建表注释已标明),
> lastRun 唯一事实源 = runs 表最近一条(`db.ts latestRunOf()`,store 的 rowToMeta 拼出)。
> 不动表结构是因为 node:sqlite 内置 3.53 的 DROP COLUMN 行为未实测(深度研究书保守决定)。

### tasks(新增,队列即数据)

| 列 | 类型 | 说明 |
|---|---|---|
| id | INTEGER PK AUTOINCREMENT | |
| site_uid | TEXT REFERENCES sites(uid) ON DELETE CASCADE | |
| mode | TEXT | generate / maintain / fulltext / refresh |
| payload | TEXT(JSON) | 按 mode 定型,见下 |
| status | TEXT | pending / running / ok / failed / cancelled |
| attempts | INTEGER DEFAULT 0 | 已尝试次数 |
| enqueued_at / started_at / finished_at | TEXT | ISO8601 |
| error | TEXT | 失败原因(截断 4KB) |

索引:`idx_tasks_status(status, id)`、`idx_tasks_site(site_uid, id DESC)`。

抢占语义:worker 用单条 UPDATE 认领,防双领:

```sql
UPDATE tasks SET status='running', started_at=?, attempts=attempts+1
WHERE id = (SELECT id FROM tasks WHERE status='pending' ORDER BY id LIMIT 1)
  AND status='pending';
```

### categories / tags / site_categories / site_tags / runs

维持现状(两级分类树、自由标签、运行审计)。runs 表补 `task_id` 列关联 tasks。

## 任务契约(payload 类型,一处定义)

```ts
type TaskPayload =
  | { mode: 'generate' }                                  // 首生成:观察 + 写 scraper
  | { mode: 'maintain'; sessionId?: string }             // 维护:续会话修 bug
  | { mode: 'fulltext' }                                 // 全文优化:补 content:encoded
  | { mode: 'refresh'; force?: boolean }                 // 刷新:重跑 scraper + gen-rss,零 token
```

`src/tasks.ts` 导出 `TaskPayload` 类型与 `enqueueTask()` / `claimTask()` / `finishTask()`;api 与 worker 都 import 它,payload 漂移由 TS 编译拦住(仿 AIHOT `JobData`)。

## 状态机

```
site.status:  queued -> generating -> ready
                          |            ^
                          v            |
                       failed --maintain--+

task.status:  pending -> running -> ok
                      |----------> failed (attempts < max 时定时模块可重排)
                      `----------> cancelled (人工撤销)
```

- 刷新不改 site.status(ready 站刷新失败只加 fail_count,状态回退 ready,仿 maintain 失败回退的既有语义)
- failed 站超过 `fail_count >= 3` 触发告警,不自动重生成(防 watchdog 反复烧 LLM,沿用既有教训)

## API 规格(v2 增量)

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | /api/tasks?status=&site= | 任务列表(替代 /api/queue 的队列视图) |
| POST | /api/subscriptions/:id/refresh | 手动触发单站刷新(入队 refresh 任务) |
| POST | /api/tasks/:id/cancel | 撤销 pending 任务 |
| GET | /api/health | worker 心跳(last_tick_at、running task、queue 深度) |

既有端点不变。`GET /rss/:id` 保持由 api 直发文件。

## 定时模块规格(worker 内)

| 任务 | 周期 | 动作 |
|---|---|---|
| scheduler.tick | 每 5min | 扫 `next_fetch_at <= now()` 且 status=ready 的站 -> 入队 refresh(每站 singleton,同站不重复入队) |
| health.sweep | 每 10min | 扫 tasks 表 running 超龄(> 对应 mode 超时 + 10min)行 -> 标 failed;另按 agent.log 静默(>20min)判半截任务,但**静默只是疑似信号,标 failed 前先做存活确认**(issue #25,2026-12-25):runner spawn 子进程后把 pid 登记到 sites/<slug>/agent-run.json(退出后清掉),清扫时探测 pid——活着(可能是等 LLM 响应的合法空闲,dsh 模型补丁允许单 LLM 流空闲 2h)跳过等下一轮;已死才标 failed 并接 autoRequeue 自动重排(限流,≤2 次/站);登记缺失且任务超龄(mode 超时+宽限)兜底标 failed。自动续会话已于 2026-12-09 退役,续会话只人工;半截任务告警随标 failed 发出(时点取决于存活确认:pid 活着可能 2h 无告警),pipeline watchdog 的 90min warning 仍是二次留痕(存活确认落地后 20min 即发/20–90min 空窗的旧口径已废,issue #25) |
| backfill.fulltext | 每 10min | 挂在 sweep 同一定时器并列调用(各自 try/catch)。扫 status=ready 站,rss.xml 内 content:encoded < 3 即欠全文 -> 入队 fulltext;每站预算 ≤3 次 + 冷却 60min + singleton;排除 demo*/test-cat-flow/rss.xml 缺失站;全文补齐自愈复位计数;烧满预算仍欠全文记 degraded。口径细节见 `web2rss-ops.md` 第 6 节(2026-12-14 落地) |
| feed.health | 每 10min | 挂在 sweep 同一定时器并列调用(各自 try/catch)。扫 status=ready 站rss.xml 三层判:缺文件/读取失败/严重格式错误 -> feed_missing(诊断带最近刷新结果);内容异常对着 sites/<id>/feed-stats.json 基线判——条目骤减(比例+绝对量双条件)/来源栏目变化(差异来源数达基线来源数×占比阈值才判,防多来源波动站常态误报)/长期无更新(阈值按 interval_minutes 派生,低频站放宽)分别告 feed_drop/feed_drift/feed_stale;骤减/漂移期间基线保持不动,内容恢复后告警自动解除并重新锚定基线。排除 demo*/test-cat-flow;非 ready 站不扫。阈值 env 可覆盖(W2RSS_FEED_DROP_RATIO/DROP_MIN_ITEMS/DRIFT_RATIO/STALE_FACTOR/STALE_MIN_HOURS)。口径细节见 `web2rss-ops.md` 第 6 节(2026-12-18 issue #8 落地) |
| alert.sweep | 每 30min | fail_count >= 3 或 feed 连续 2 次 0 条目 -> 写告警(日志 + 首页红点数据) |
| reconcile | 每 1h(启动时先全量) | tasks 终态(仅 generate/maintain/fulltext)与 runs 状态对账,不一致记 state_mismatch 告警 + notify(2026-12-14 落地,事后审计低频周期) |

重启后错过的刷新补跑一次(仿 AIHOT `missed: once`):`next_fetch_at` 已过期直接入队,不堆积。

## 运行规格

- 进程:api(`tsx src/server.ts`,端口 8188)+ worker(`tsx src/worker.ts`),同一 SQLite 文件
- 并发:三队列并发——agent 1 / refresh 16 / verify 1(`config.ts QUEUE_CONCURRENCY` + `tasks.ts QUEUES`),ollama 单模型约束仍在,形态是 agent 轨锁 1 + verify 错峰闸门(回写日期 2026-12-11,依据 v2 初始提交 9274eae 即有此形态,02/03-task 并发批次 fb7fc4e 收尾;原「worker 串行单任务」描述是旧形态,已删)。
- 超时:generate/maintain 120min 总闸,fulltext 45min,refresh 10min(scraper 重跑不需要观察期)
- 停机:SIGTERM -> 停止领新任务 -> 等在跑任务收尾,各任务截止 = startedAt + mode 超时 + 10min 宽限(refresh 20min / fulltext 55min / generate 130min);到点未收尾的交给 runner 总闸(generate 120min / fulltext 45min)收尾(依据 worker.ts:513-540、runner.ts:129,fb7fc4e)。api 无优雅停机,SIGTERM 即走(Fastify 默认)。(回写日期 2026-12-11,原统一上限旧口径已删)
- 模型:`W2RSS_MODEL`(默认 qwen4-35b-a3b,2026-12-08 用户指令);运行时由 `src/model-config.ts` 渲染 `dsh/ollama-model.patch.tmpl` 成隔离补丁(2026-12-18 issue #5 收口)
- 进程形态:人工 `pnpm start:all`(api + worker 双进程,scripts/start-both.ts),生产/日常即此形态;外层由 pipeline/watchdog.mjs(cron 10min)兜底拉起单进程(api 挂→重启、worker 心跳超 2min→拉起)。无隐藏的单命令拉 worker 开关(旧规格里的 worker 环境变量从未实现);systemd 双 unit 已被 01-task 评估否决,暂不引入(依据 01-task 执行书 :36-37、fb7fc4e;09-task 执行书批一 1.2 认领回写)。(回写日期 2026-12-11)

## 存量迁移规格

- 实际机制(回写日期 2026-12-11,08-task#5/提交 42f0802):迁移是 `src/db.ts` 建库函数内的**代码幂等迁移**(`addColumnIfMissing` 补列、`relaxSiteUidNullable` 改列可空、`CREATE TABLE IF NOT EXISTS` 建表),启动时自动跑,**没有 `migrations/` 目录、没有 0001-0003 sql 文件**——此前三行引用的是从未存在的机制,已删。
- 增量迁移记录:tasks 表补 `queue` 列(存量库);sites 表补 next_fetch_at/interval_minutes/fail_count/last_refresh_at/last_refresh_ok;**runs.task_id 已于 2026-12-11 落地(42f0802,02-task#6,可空幂等列)**;tasks.site_uid 改可空(verify 任务不绑站点,01-task#6)。
- 存量 106 站:`next_fetch_at` 初始为 `created_at + interval`,首夜自然铺开;不批量回填
- `meta.json` 镜像:消费方已全部改读 DB(2026-12-09 review#1,helper `scripts/db-read.ts`);
  镜像写入受 `W2RSS_META_MIRROR` 开关控制(默认留一个版本周期),退役用
  `npx tsx scripts/retire-meta-mirror.ts --yes`
- `migrateFromMeta()` 字段保真(2026-12-19,issue #1):按 meta.json 原值导入 title/notes/tags,分类兼容 `category` 单对象与 `categories` 数组两种形态,intervalMinutes 有则导入;单站导入包事务(任一步失败整站回滚);坏 JSON/缺 id/url 进报告 `invalid` 清单并逐条留痕。函数可选 `sitesDir` 参数供隔离副本测试,缺省行为不变。
- 站点配置快照(issue #1):`src/site-config.ts` 提供 DB ↔ `sites-config.json` 的双向搬运(带版本号),CLI 在 `scripts/site-config.ts`(export/validate/import,支持 --dry-run 预演与 --force 覆盖)。导入默认保护已有记录(DB 是唯一事实源),输出冲突/无效清单。

## 2026-12-09 review 落地(8 条)

| # | 项 | 落地 |
|---|---|---|
| 1 | meta.json 退役时机 | 消费方全改读 DB;镜像开关化,退役工具就位 |
| 2 | refresh 并发 16 静态假设 | `W2RSS_QC_*` 配置化(默认值=压测结论不变) |
| 3 | 告警只有首页红点 | `W2RSS_NOTIFY_WEBHOOK` 出口(钉钉/飞书通用+加签),新告警即推 |
| 4 | server.log 无轮转 | (回写日期 2026-12-11,08-task#5)api 日志已由 pino-roll 持续轮转(server.ts:21-35,20MB/天/3 份),start-both 的启动时轮转只剩兜底;原「退役文件已清」不实——web2rss/server.log 僵尸文件仍在(90B,处置挂 08-task 批三) |
| 5 | 搜索 LIKE | 百级量维持现状;千级再上 jieba+FTS5(README 已记触发条件) |
| 6 | 半截任务不自动续 | agent 轨失败限流自动重排(≤2 次/站,冷却 30min);续会话仍人工 |
| 7 | 生成超时 120min | per-site 暂缓(总闸+自动重排覆盖痛点);等真实误杀案例 |
| 8 | verify 抢 ollama | verify 开跑前等 agent 轨空闲(查 tasks 表);2026-12-11 03-task 步骤 2.3 起默认无限等(VERIFY_GATE_MAX_MS=0),设 >0 才降级为最多等这么久照跑 |

## 2026-12-10 review 落地(意见书 004-cwdtest 剩余项)

| # | 项 | 落地 |
|---|---|---|
| 9 | scripts/*.mjs 不在类型检查 | 全部改 .ts(db-read/gen-rss/check-queue/retire-meta-mirror/validate-feed/verify-batch/verify/healthcheck-all/start-both),`npx tsc --noEmit` 覆盖 scripts;调用方(refresh.ts spawn、package.json、模板、docs)同步改 |
| 10 | README/spec 脱节 | 验收记录加"当时模型"限定;串行段并入分轨描述;本文件头部加权威规则(spec 跟代码走) |
| 12 | 小改进三项 | cryptoRandomId 换 crypto.randomBytes;worker 停机按 mode 分别计时;refresh 缓存 tsx 路径(免 npx 解析) |
| 4 | 16 并发压测 | `scripts/stress-refresh.ts` 实测(2026-12-10,ollama 只驻 qwen4):16 个真实 scraper 并发,峰值子进程 RSS 合计 0.81GB、单进程峰值 52MB、MemAvailable 最低 3.03GB(基线 6.75GB)、swap 几乎不动(19.95/20.04GB)。结论:16 并发内存余量充足,瓶颈不在内存;失败 2 站是站点侧(CDP 端口未就绪/抓取超时),与并发无关。并发 16 维持不变 |