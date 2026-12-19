# web2rss 工作原理与常见问题

> 面向:要看懂、要排障、要改这个系统的团队成员。
> 本文只解决两个问题:内部怎么工作、出了问题怎么排。是什么/怎么跑见根目录 `README.md`,架构决策的理由见 `web2rss-design.md`,字段与接口规格见 `web2rss-spec.md`。
> 核对日期 2026-12-16,口径以当前代码为准(关键事实已对照 worker.ts/scheduler 挂载点/tasks.ts/refresh.ts/runner.ts/config.ts 与反爬手册核验)。

## 定位

一句话:**api 负责收请求写数据库,worker 负责领任务跑执行,SQLite 是两者唯一的通道。**

理解这句话,整个系统就通了。没有消息中间件,没有 IPC,没有共享内存——api 插一行 `tasks` 表,worker 用一条 `UPDATE` 抢走它,就这么简单。所有复杂度都长在"任务怎么算成功、失败了怎么兜底"上。

## 链路总图

```
表单/curl --HTTP--> api(Fastify :8188) --INSERT tasks 行--> SQLite(WAL)
                                                          <--单条 UPDATE 认领--
                    worker 进程
                    ├─ pump:三轨独立循环,各自并发上限认领执行
                    ├─ 定时模块(只入队不执行):scheduler/health/alert/backfill
                    ├─ agent 轨 -> runner.runAgent -> spawn dsh headless -> agent 写 scraper.ts -> 自跑 -> gen-rss.ts -> rss.xml
                    ├─ refresh 轨 -> 重跑 scraper.ts + gen-rss.ts(零 token,不碰 agent)
                    └─ verify 轨 -> scripts/verify.ts(判定模型,错峰等 agent 轨空闲)
GET /rss/:id 由 api 直发 sites/<id>/rss.xml 文件,不经 worker
```

三个进程角色各自回答一个问题:

| 角色 | 回答的问题 | 重启语义 |
|---|---|---|
| api | 用户/阅读器想看什么、想提交什么 | 随时可重启,秒级零损失(不持有运行状态) |
| worker | 任务怎么跑、跑挂了怎么办、feed 怎么保鲜 | "最后停的那个",重启会打断在跑任务 |
| web(public/) | 人怎么看、怎么操作 | 纯静态页,只调 HTTP |

## 数据层:SQLite 是唯一事实源

库文件默认 `web2rss.db`(测试用 `W2RSS_DB_FILE` 指向临时库)。WAL 模式,两进程各开连接,并发写不是问题。

| 表 | 职责 | 关键点 |
|---|---|---|
| `sites` | 站点主记录 | `uid` 主键永不复用;`slug` 是用户可见 id(URL/目录名);刷新列 `next_fetch_at`/`interval_minutes`(默认 720)/`fail_count` |
| `tasks` | 队列事实源 | `mode` + `queue` + `status` + `payload`(JSON 类型契约);singleton:同站同 mode 不重复排队 |
| `runs` | agent 运行审计 | 每次 generate/maintain/fulltext 一条;refresh **不写** runs(见下方坑 4) |
| `categories`/`site_categories` | 两级分类树 | 站点与分类多对多 |
| `tags`/`site_tags` | 自由标签 | 与分类正交 |
| `worker_heartbeat` | worker 心跳 | api 读它展示 worker 状态;含 `rss_mb`/`heap_used_mb` 内存指标 |
| `alerts` | 未解决告警 | fail_count>=3、空 feed、半截任务 |

迁移机制:**没有 migrations/ 目录,没有 SQL 文件**。`src/db.ts` 建库函数内的代码幂等迁移(`addColumnIfMissing`、`CREATE TABLE IF NOT EXISTS`),启动时自动跑。加列改这里,不写 SQL 脚本。

`site.status` 里的 `last_run_at`/`last_run_ok` 两列是迁移化石——不再读、无写入方,最近运行看 `runs` 表(`db.ts` 的 `latestRunOf()`)。不动表结构是因为 node:sqlite 的 DROP COLUMN 行为未实测,保守保留。

## 任务生命周期

状态机两条,站点与任务各一条:

```
site.status:   queued -> generating -> ready
                           |            ^
                           v            |
                        failed --maintain--+

task.status:   pending -> running -> ok
                    |-----------> failed(attempts 未达上限时定时模块可重排)
                    `-----------> cancelled(人工撤销,只撤 pending)
```

五种 mode 与轨道的映射(`tasks.ts` 的 `queueForMode`,新 mode 默认进最保守的 agent 轨):

| mode | 轨道 | 并发 | 干什么 | token |
|---|---|---|---|---|
| generate | agent | 1 | 首生成:agent 观察站点 + 写 scraper + 自跑 | 烧 |
| maintain | agent | 1 | 续会话修 bug(`--session-id` 续跑) | 烧 |
| fulltext | agent | 1 | 给 scraper 补正文提取(content:encoded) | 烧 |
| refresh | refresh | 16 | 重跑 scraper.ts + gen-rss.ts | 零 |
| verify | verify | 1 | 核验判定,碰 ollama,错峰等 agent 轨空闲 | 烧(本地) |

认领语义——防双领靠单条原子 UPDATE:

```sql
UPDATE tasks SET status='running', started_at=?, attempts=attempts+1
WHERE id = (SELECT id FROM tasks WHERE status='pending' ORDER BY id LIMIT 1)
  AND status='pending';
```

同站同时只允许 1 个任务(防写竞争),这条约束对所有轨道生效。

并发数不是拍脑袋:agent 锁 1 是约束不是猜测(bsk 浏览器会话独占 + ollama 实测小请求 1-8 并发恒 127 tok/s,并行只会互相排队);refresh 取 16 是 8 核主机压测的 CPU 饱和点,且对目标站克制;verify 锁 1 防抢模型。改 `W2RSS_QC_*` 前重测。

## 逐模块拆解

### api(src/server.ts, 542 行)

- 位置:`src/server.ts`
- 功能:HTTP 入口。站点 CRUD、分类标签、任务触发、状态查询、`GET /rss/:id` 直发文件、托管 public/ 静态页
- 含义:**从不执行任务,从不碰浏览器和模型**。它只校验、写 DB、返回。所以重启零损失
- 两个启动清扫:把所有 `generating` 站标 failed(进程死了状态不会自己翻转);api 日志走 pino-roll(20MB/天/3 份),主日志是编号文件 `api.N.log`

### worker(src/worker.ts, 632 行)

- 位置:`src/worker.ts`
- 功能:启动清扫(接管上次进程死掉的残留)+ 30s 心跳 + 三轨 pump + 定时模块挂载点 + SIGTERM 优雅停机
- 关键代码(停机截止,按 mode 分计):

```ts
// 各任务截止 = startedAt + mode 超时 + 10min 宽限
// refresh 20min / fulltext 55min / generate 130min
// 到点未收尾的交给 runner 总闸收尾
```

- 含义:worker 是"最后停的那个"。SIGTERM 后停止领新任务、等在跑任务收尾;start-both 的语义是任一子进程退出则杀另一个
- 心跳写 6 个 key:`last_tick_at`/`running_task_ids`/`running_count`/`pid`/`rss_mb`/`heap_used_mb`。watchdog 判死 = `last_tick_at` 超 2min(30s × 4 容错)

### runner(src/runner.ts, 419 行)

- 位置:`src/runner.ts` 的 `runAgent()`
- 功能:spawn 一次 dsh headless,stdin 注入渲染后的任务模板,NDJSON 事件流逐行落 `sites/<id>/agent.log`
- 流程:`渲染 templates/<mode>-task.md` -> `src/model-config.ts` 按 env 渲染模型补丁到 `runtime/model-patches/`(2026-12-18 issue #5 收口) -> `spawn dsh bin(headless + 运行时补丁)` -> agent 用 bsk 观察站点 -> 写 `sites/<id>/scraper.ts` -> 自跑 -> 管道给 `scripts/gen-rss.ts` -> `rss.xml`
- 判定链(六条件**合取**,任一不满足即 failed):退出码 0、未超时、agent 未自报 fail(`WEB2RSS_RESULT` 行以 `fail` 开头)、`rss.xml` 存在、rss 新鲜(mtime >= 任务开始 - 1s 容差)、有 `WEB2RSS_RESULT` 结果行。失败时 `failReason` 按固定优先级取第一个命中分支:timeout -> 退出码非 0 -> agent 自报 fail -> rss 不存在 -> rss 是旧文件 -> 缺结果行。旧版只查 rssExists 不查新鲜度,曾让"上一轮的旧 rss.xml 把本轮失败判成成功",现以 mtime 对任务 started_at 比较堵死
- 返回 `AgentRunResult` 对象(ok/error/runId/failReason/...)而不是 Promise<void>——worker 直接用返回值落 tasks 表,判定者与落库者同源,"事后重读库导致两表记反"在类型上不可能再发生(这是修过真实 bug 的设计:12-09 曾出现 8 对 tasks=ok 而 runs=failed)
- 加固:子进程 60s 一次 `kill -0` 存活探测(防外部杀死子进程后 close 不触发、promise 永挂堵死 agent 轨);超时先 SIGTERM、10s 后 SIGKILL

### refresh(src/refresh.ts, 276 行)

- 位置:`src/refresh.ts` 的 `runRefresh()`
- 功能:零 token 刷新。`spawn scraper.ts`(管道)`gen-rss.ts` -> 验证 XML -> 写 `sites` 刷新列
- 含义:不 spawn dsh、不碰 agent。"运行期零 token"这条定位就是靠它守住的
- 两个细节:ready 站刷新失败**不改 site.status**(仍是 ready,只加 fail_count);scraper 完整 stdout/stderr 追加写 `sites/<slug>/refresh.log`(按 taskId 分段,1MB 上限截最旧段)——这是 scraper 失败的唯一完整证据,排障先看它
- 保险丝:scraper stdout 上限 50MB(`REFRESH_STDOUT_MAX_BYTES`),超限 SIGKILL。防异常 scraper 死循环输出——无上限时 10min 窗口 × 16 并发可攒 93.8GB 打爆 15GB 主机内存

### scheduler(src/scheduler.ts, 417 行)

- 位置:`src/scheduler.ts`
- 功能:四个定时模块,**只生产不执行**——定时器与执行器永不抢资源

| 模块 | 周期 | 动作 |
|---|---|---|
| scheduler.tick | 5min | 扫 `next_fetch_at <= now()` 且 ready 的站 -> 入队 refresh(同站 singleton) |
| health.sweep | 10min | running 超龄(> mode 超时 + 10min)标 failed;agent.log 静默 >20min 判半截任务 -> failed + autoRequeue 限流重排 |
| backfill.fulltext | 10min | 挂在 sweep 同一定时器里并列调用(各自 try/catch,一个炸不连累另一个);rss.xml 内 content:encoded < 3 即欠全文 -> 入队 fulltext(每站 ≤3 次、冷却 60min) |
| alert.sweep | 30min | fail_count>=3 或 feed 连续 2 次 0 条目 -> 写 alerts + 可选 webhook |
| reconcile | 1h | tasks 终态与 runs 状态对账(事后审计,独立低频周期避免重复告警噪音);worker 启动时先跑一次全量 |

- 重启后错过的刷新补跑一次(`next_fetch_at` 已过期直接入队,不堆积)
- 自动续会话已退役:半截任务只自动**重排**(≤2 次/站、冷却 30min),续会话只人工

### 抓取三分支(agent 在生成期自选)

| 分支 | 适用 | 手段 |
|---|---|---|
| A | 站点有 JSON API | 直读接口,最稳,优先 |
| B | 列表页服务端渲染 | 静态 fetch + DOM 解析(lib/ 提供 backoff/decode/extract) |
| C | JS 渲染页 | chromium headless dump-dom(bsk),最贵 |

agent 观察站点后自己选分支,写进 `scraper.ts`。分支判定的历史验收实例见根目录 README"验收记录"与 `docs/反爬应对手册.md` 登记台账(gongkong 选 B、demo-fake 选 C 等,均为当时快照;站点产物随刷新变动,以 `sites/<id>/` 现状为准)。

反爬升级时按 `docs/反爬应对手册.md` 的决策表走:JS WAF 挑战先试 headless dump-dom,过不了上 Xvfb + 非 headless CDP;UA 特征型换简短 UA;IP 级 403 换可达镜像域名;429 读 Retry-After 退避(`lib/backoff.ts` 的 `fetchWithBackoff`,最多 4 次、120s 封顶);交互式验证(拼图/滑块)与域名劫持不硬撞,按失败形态收尾(`[]` + exit 1 + stderr 诊断)。诚实失败是范本:runner 如实标 failed、不冲掉旧 rss.xml,阅读器端表现为"最近一次成功内容仍在,新内容断供",比伪造条目好。每站实测出的 WAF 特征写进该站 scraper.ts 头部注释并在手册登记台账。

## 自动运维闭环

失败不是终点,系统有四层兜底,按触发顺序:

```
任务失败 -> autoRequeue 限流重排(agent 轨 ≤2 次/站,冷却 30min;refresh 冷却 10min)
        -> 达上限 -> fail_count 累计 -> alert.sweep(30min)写 alerts
        -> 首页红点 + /api/alerts + 可选 webhook(钉钉/飞书)
        -> 人工介入:maintain 续会话,或删目录重新 generate
```

进程级兜底在代码外:`pipeline/watchdog.mjs`(cron 每 10min,纯确定性不调 LLM)。规则 1 管 api(8188 无响应 -> SIGKILL -> 重启裸 tsx),规则 5 管 worker(心跳超 2min -> setsid nohup 拉起)。systemd 双 unit 已评估否决。

注意 watchdog 拉起的是**裸 tsx 进程**,不是 start-both 的进程对——人工重跑 `start:all` 前先看 ops 手册第 3 节(8188 被占的级联形态)。

## 常见问题

**Q1:提交站点后一直 queued,不动**

按顺序查:① `curl :8188/api/health` 看 worker 心跳 `last_tick_at` 是否在跳——不跳说明 worker 死了,看 `logs/worker.N.log` 尾部崩溃栈;② 心跳在跳但任务不动,`npx tsx scripts/check-queue.ts` 判 ok/stalled/stuck;③ stalled 多半是 agent 轨被一个长任务占着(并发 1),看 `running_task_ids` 里是什么任务、跑了多久。

**Q2:generate 任务 failed,怎么救**

先看 `sites/<id>/agent.log` 尾部(NDJSON,找最后一个 `=== run` 段头之后的内容)和 tasks 表 error 字段。处置顺序:failed 站先 `POST .../maintain` 续会话(便宜);连败 3 次以上才删 `sites/<id>/` 目录重新 generate(贵,agent 从零观察)。不要直接反复点 generate——每次都是 10-30 分钟的完整 agent 运行。

**Q3:refresh 成功但 rss.xml 条目是 0**

feed 空与抓取失败是两回事。空条目连续 2 次会触发 alert(sweep 30min 内)。常见原因:站点改版导致 scraper 的选择器失配但脚本没抛错(正常退出、空数组)。手动跑一遍看输出:`npx tsx sites/<id>/scraper.ts | head -c 500`,空数组就是选择器问题,走 maintain。

**Q4:改了代码/配置怎么生效**

api 改动:重启 api 即可(pnpm start:api 或重跑 start:all)。worker 改动:重启 worker,**会打断在跑任务**——先 `curl :8188/api/health` 确认 `worker.running` 为空。配置常量改动:env 覆盖立即生效(重启进程);`shared-const.json` 改动要同时影响 watchdog,两端都读它。模型改动:改 env(`W2RSS_MODEL` 等)+ 重启 worker(运行时补丁按 env 渲染,不改仓库文件,2026-12-18 issue #5 收口)。

**Q5:ollama 模型想换**

改 env:`W2RSS_MODEL`(生成模型,默认 qwen4-35b-a3b),候选集见 `dsh/ollama-model.patch.tmpl` 的模型列表;ollama 地址走 `OLLAMA_URL`(默认 127.0.0.1:11434,生成与核验同源)。重启 worker 生效。核验模型独立,默认跟随 `W2RSS_MODEL`,显式设置 `W2RSS_VERIFY_MODEL` 时优先(2026-12-18 issue #5 收口:运行时补丁由 `src/model-config.ts` 按 env 渲染,不再改仓库文件)。换模型后建议跑一次 `npx tsx scripts/healthcheck-all.ts` 验证存量 scraper 不受影响(刷新轨不依赖模型,但生成/维护轨依赖)。

**Q6:怎么确认两个进程都活着**

```sh
curl -s :8188/api/health | jq '{api, worker: .worker.running}'  # api up + 心跳
sqlite3 web2rss.db "SELECT key,value FROM worker_heartbeat"      # last_tick_at 在跳
ps aux | grep -E 'tsx.*(server|worker)\.ts' | grep -v grep        # 双进程都在
```

## 坑清单

以下都是踩过的,不是假设。每条给出"坑 -> 正确做法"。

**坑 1:日志文件比想象的复杂,排障前先看这段**

api 主日志**不在** `logs/api.log`——pino-roll 接管后主日志是编号文件 `api.N.log` + `current.log` symlink;`api.log` 只剩 console 输出(双轨)。worker 主日志是 `worker.N.log`,**无 symlink**(worker 侧 symlink:false,防两进程互抢链接);`current.log` 语义归 api。console 残留(崩溃栈)进 start-both/watchdog 重定向的 `api.log`/`worker.log`,两种拉起形态混在一个文件里,按时间/pid 分段看。**pino-roll rename 轮转后,重定向 fd 仍指旧文件——崩溃栈可能不在最新文件里,这是正常现象。**

**坑 2:agent.log 是追加+分段的,扫描结果行必须从最后一个段头截取**

早期版本每次运行前清空 agent.log,导致"runs 表有 100 次记录而磁盘只有最后一轮输出,第 99 次失败的原因永远查不到"。现在改为追加 + `=== run` 段头分段(2MB 上限截最旧段)。副作用:**上一轮的结果行还在文件里**,扫 `WEB2RSS_RESULT` 判成败必须从最后一个段头往后扫,否则会命中上一轮结果行、把失败判成成功。手工排障同理:先看最后一个段头在哪。

**坑 3:refresh 不写 runs 表,别拿 runs 表查刷新历史**

refresh 每天约 200 条,写进"永不删除"的 runs 表是把无界增长引进审计表。refresh 的审计只走 tasks 表 + `sites/<slug>/refresh.log`。查"这个站最近 10 次刷新失败在哪"用:`sqlite3 web2rss.db "SELECT status,error,finished_at FROM tasks WHERE slug='xxx' AND mode='refresh' ORDER BY id DESC LIMIT 10"`。

**坑 4:meta.json 是镜像不是事实源,且退役中**

`sites/<id>/meta.json` 由 DB 单向刷出(兼容镜像),外部消费方已全部改读 DB(helper:`scripts/db-read.ts`)。直接编辑 meta.json 不会生效(下次刷出被覆盖),要改站点信息走 API/PATCH。退役流程:`W2RSS_META_MIRROR=0` 重启服务 -> `npx tsx scripts/retire-meta-mirror.ts --yes` 清存量。

**坑 5:测试必须设 W2RSS_DB_FILE,否则碰生产库**

所有 test-*.ts 都靠 `W2RSS_DB_FILE=/tmp/xxx.db` 隔离。漏设会直接读写生产 `web2rss.db`。真实发生过:一次回归测试的 worker 子进程因缺 `W2RSS_DB_FILE` 守卫,把宿主旧 worker 还要用的 `gen-rss.mjs` 垫片误删(已 revert)。现在 worker 启动路径的垫片自清理也带测试守卫(`W2RSS_DB_FILE` 已设置 = 测试上下文,一律不碰生产文件)。

**坑 6:两个"2 小时超时"不是一回事**

`W2RSS_GENERATE_TIMEOUT_MIN`(默认 120)是**整任务总闸**——杀跑飞的整个 generate 任务;`dsh/ollama-model.patch.tmpl`(运行时渲染)里的 2h 是**单 LLM 流空闲超时**——防慢模型单次请求断流。后者正常不应先于前者触发。排障时看触发的是哪层:总闸触发 = 任务级 failed;流超时触发 = agent 内部重试后可能仍成功。

**坑 7:改 W2RSS_HOST=127.0.0.1 会断掉容器抓取**

Miniflux 等容器经网桥用 `http://172.17.0.1:8188` 抓宿主机 feed。服务一旦绑 127.0.0.1,容器立刻抓不到,且**表现为静默断流**(容器侧只报抓取失败,服务侧毫无日志)。改之前先确认无此依赖,改后 `ss -ltn | grep 8188` 核实。

**坑 8:verify 默认无限等 agent 轨,不是 bug**

`W2RSS_VERIFY_GATE_MAX_MIN` 默认 0 = verify 开跑前无限等 agent 轨空闲(错峰防抢 ollama)。旧版 30min 上限与 agent 轨 20-120min 任务对撞几乎必然超时照跑,与"串行防抢模型"意图相反,已改。看到 verify 任务长时间 pending 先想它是不是在等 agent,而不是队列卡死。设 >0 才降级为"最多等这么久照跑"。

**坑 9:watchdog 拉起的进程形态与人工拉起不同**

watchdog 兜底拉起的是裸 tsx 进程(setsid nohup),不是 start-both 进程对。后果:① 人工重跑 `start:all` 会因 8188 被占而级联失败(现在 start-both 会探测端口、被占即退出码 2 并打印提示);② watchdog 杀 8188 时,若 api 是 start-both 拉起的,其退出会级联 SIGTERM worker,在跑任务连根拔起。重启操作前读 `docs/web2rss-ops.md` 第 3 节。

**坑 10:start-both 整体退出后,最坏有 12min 停摆窗口**

watchdog 只兜单进程,不兜 start-both 进程对。worker 被 OOM 杀(退出码 137)即走这条路径:cron 10min 一轮 + 判死 2min,最坏 12min 无人拉起。这是"个人自用非生产,接受现状"的显式决策。要消除:自己包一层进程守护,或等 systemd 方案翻活(已评估否决,翻活需另开意见书)。

## 遗留与下一步

- meta.json 镜像退役(流程见坑 4),退役后 `sites/<id>/` 只剩三件套
- tasks/runs 状态矛盾的历史数据(arxivcv/d1ev 等 runs=failed 而 tasks=ok)修法另立意见书;结构性错位已由 `AgentRunResult` 返回值化堵住,存量矛盾行待 reconcile 对账后人工清
- 欠全文自动补全已落地(`scheduler.backfillFulltext`,worker 每 10min 扫,判据/限流见上表与 `docs/web2rss-ops.md` 第 6 节);人工补数据仍是 `POST /api/subscriptions/fulltext`。烧满预算仍欠全文的站记 degraded 等人处置
- 自适应刷新间隔推迟到固定 720min 跑稳之后
- pino-roll 孤儿文件(跨重启遗留的编号文件)清理策略待拍板