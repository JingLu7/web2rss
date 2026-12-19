# web2rss 部署与重启手册(ops)

- 核对日期:2026-12-12(对应提交 2bf8c42;本文所有行号/口径以该提交为准)
- 来源:09-task 执行书批一 3.1(意见书第三/四节 + 讨论书三处修正 + 深度研究书第四节实测口径)
- 分工:本文只管「怎么拉起来、怎么安全重启、重启后看什么、站点坏了怎么安全恢复」;规格见 `web2rss-spec.md`,总纲见 `web2rss-design.md`,运行命令清单见 README「日常操作」节。
- **外部组件边界(独立部署必读)**:本文多处提到的 `pipeline/watchdog.mjs`(cron 拉起)、`pipeline/shared-const.json`(双端常量)、`pipeline/.env`(ollama 地址)、`reader/import-feeds.mjs`(Miniflux 导入)都在**本仓库之外**的原主机目录里。独立检出时它们不存在:config.ts 读不到 shared-const.json 会退回内置默认值,服务照常起,只是没有外层 watchdog 兜底,进程管理靠人工 `pnpm start:all`。各外部组件的集成方式单列见下方「9. 外部组件集成说明」。

## 1. 首次部署

```sh
pnpm install           # 运行必需包都在 dependencies,装完即可起服务
cp .env.example .env   # 可选:按注释填值(.env 已被忽略,不入库)
pnpm selfcheck         # 自检:五项能力逐项探测,新机器先跑这个(见 README「快速开始」)
pnpm bootstrap         # 首次:布置可写 DSH_HOME + 模型 patch 冒烟(幂等)
pnpm start:all         # 一条命令拉起 api + worker 双进程
```

**`.env` 不会自动生效**:`start:all` 只读 shell 已注入的环境变量,代码不加载 `.env`。填好 `.env` 后必须二选一让它生效——① shell/systemd 注入环境后再 `pnpm start:all`(任何 Node 版本可用);② Node **>=22.7** 用 `node --env-file=.env` 方式启动(该 flag 在 22.5/22.6 不可用,高于本仓库 `engines` 下限 22.5)。都不做则服务按内置默认值跑,`.env` 里的配置是死配置。

支持范围:Linux(Ubuntu/Debian 系已验证),Node >=22.5.0(`node:sqlite` 引入版本,见 `package.json` engines),pnpm 10。macOS 未验证(bwrap 沙箱是 Linux 特性,macOS 上 scraper 回退无沙箱直跑)。

## 2. 进程形态(当前终态)

人工 `pnpm start:all`(scripts/start-both.ts,api + worker 双进程)+ pipeline/watchdog.mjs(cron 每 10min)单层兜底。

- watchdog 规则 1 管 api:8188 无响应 → ss 找 pid → SIGKILL → 按 recipe 重启裸 tsx 进程;
- watchdog 规则 5 管 worker:worker_heartbeat.last_tick_at 超 2min(30s 心跳 × 4 容错)判死 → setsid nohup 拉起裸 tsx 进程;
- queue-stuck 重启分支已退役(fb7fc4e,2026-12-11):队头卡死只记事件不重启,真卡死由 sweepStaleTasks + 心跳检查兜底;
- fulltext-watchdog 与 ensure-fulltext-watchdog.sh 已于 2026-12-11 退役(5a473e1),不再有第二层巡检。

## 3. 安全重启

1. **重启前查在跑任务**:`curl http://127.0.0.1:8188/api/health` 的 `worker.running` 为空(避开 agent 轨在跑任务;running 非空时重启会打断它)。
2. **重跑 start:all 若报 8188 被占用,先停裸 api 再重跑**:watchdog 已拉起裸 api 时,人工重跑 start:all 会因 8188 被占而 api 启动失败、连带 start-both 退出(级联形态实录见 start-all.log 与 09-task 讨论书第三节)。12-task B2 落地后 start-both 会在 spawn 前探测 API 实际监听端口,被占即主动退出(退出码 2)并打印「已被占用」,不再级联(部署重启后生效)。探测目标与 api 监听目标同源(config.ts 的 PORT/HOST,issue #6):改 W2RSS_PORT 时预检、日志、监听三者一致,不会再误报无关端口或漏报真实冲突。
3. **停**:SIGTERM start-both(`kill <start-both pid>`)。worker 收到后停止领新任务、等在跑任务收尾,各任务截止按 mode 分计:refresh 20min / fulltext 55min / generate 130min(各含 10min 宽限);到点未收尾的交给 runner 总闸(generate 120min / fulltext 45min)收尾。start-both 语义是「任一子进程退出则杀另一个」,worker 停完 start-both 整体退出。
4. **重跑** `pnpm start:all`。

## 4. 重启后验收(结果态)

- `/api/health` 的 `worker.running` 为空、`api: "up"`;
- `worker_heartbeat.last_tick_at` 在跳(30s 间隔);
- 无 generating 卡站:api 启动清扫把所有 generating 标 failed(server.ts:86-90);worker startupSweep 按任务对账超龄标 failed、未超龄记 degraded(worker.ts:146 起);
- 队列恢复:`/api/queue` 或 tasks 表 pending 任务开始被认领。

## 5. 日志指引

- **api 主日志不在 logs/api.log**:pino-roll transport 接管(server.ts:21-35 注释自述),主日志是编号文件 `api.N.log` + `current.log` symlink(单文件 20MB 或按天,保留 3 份;api 侧 symlink:true);api.log 只剩 console 输出(双轨)。
- **worker 主日志**:`worker.N.log`,**无 symlink**(worker 侧 pino-roll symlink:false,2026-12-14 9c9f2b5,worker.ts 头注释自述);current.log 语义归 api。console 残留进 worker.log。
- **current.log 过渡态(12-task 记录)**:当前 current.log 指向 worker 编号文件(实测 12-15 00:00 轮转后指向 worker.8.log),且在跑的 worker(12-14 09:10 起)还是 symlink:true 旧代码(9c9f2b5 09:21 提交晚于该次重启),api 与 worker 各自轮转时**持续互抢**这个链接(pino-roll createSymlinkSync 启动+轮转各调一次,发现指向他人即 unlink 重建);排障以 `readlink logs/current.log` 实测为准,不要假设 current.log 一定归 api,**worker 重启换上 symlink:false 代码后才稳定归 api**。
- **console 残留归属**:start-both 与 watchdog 拉起时都 append 同一 api.log/worker.log(watchdog.mjs restartServer/restartWorker),两种拉起形态的 console 残留混在一个文件里,排障按时间/pid 分段看。
- **轮转后 fd 漂移**:pino-roll rename 后,重定向 fd 仍指旧文件,崩溃栈可能落进历史文件(见 start-both.ts 头注释);排障时崩溃栈不在最新文件里是正常现象。

## 6. 已知缺口(已知且接受 / 待办)

1. **start-both 整体退出无人拉起**:watchdog 只兜单进程;最坏 12min 停摆窗口(cron 10min + 判死 2min,watchdog.mjs 头部注释自述「个人自用非生产,接受现状」)。worker 被 OOM 杀(如 004#4 的 137)即走这条路径。
2. **SIGKILL 级联**:watchdog 杀 8188 时,若 api 由 start-both 拉起,其退出会级联 SIGTERM worker,在跑任务连根拔起(watchdog.mjs killPids 处注释已加);watchdog 拉起的裸 api 无此效应。queue-stuck 重启分支已退役(fb7fc4e),watchdog 主动杀 api 的路径已收窄到「8188 无响应」一条。
3. **watchdog 拉起的是裸 tsx 进程**,不是 start-both 的进程对(语义缺口,接受);人工重跑 start:all 前先看第 3 节第 2 步。
4. **fulltext 欠全文已有自动承接方(2026-12-14 落地,`scheduler.backfillFulltext`)**:fulltext-watchdog 退役(5a473e1)造成的「从未入队过的站无人捞」缺口,已由 worker 内的周期补全接上。口径与代码(`src/scheduler.ts` backfillFulltext、`src/config.ts` BACKFILL_FULLTEXT_*)一致:
   - **扫描**:worker 每 10min(sweepTimer 内与 startupSweep 并列,各自 try/catch)扫 `status=ready` 的站;
   - **判据**:rss.xml 内 `content:encoded` 开标签计数 < 3(`W2RSS_BACKFILL_FULLTEXT_THRESHOLD`,改阈值属判据变更需拍板)即欠全文;rss.xml 缺失/读失败(计数 -1)不捞——scraper 已坏的站 fulltext 救不回,出口是 maintain/换源/归档;
   - **排除**:`demo*` 前缀测试站、`test-cat-flow` 分类测试假站、非 ready 站;
   - **限流三层**:每站预算 ≤3 次(`W2RSS_BACKFILL_FULLTEXT_MAX_RETRY`,sites.fulltext_retry_count 封顶)+ 冷却 60min(`W2RSS_BACKFILL_FULLTEXT_COOLDOWN_MIN`,记入队时刻,fulltext_last_retry_at)+ singleton(同站同 mode 不重复 pending);
   - **与 autoRequeue 分工**:autoRequeue 管「失败后的短期重试」(agent 轨 30min 冷却、≤2 次);backfill 管「从未入队过的欠全文站」。预算各自封顶不互相续杯;最近一条 fulltext failed 且 autoRequeue 预算耗尽且无 pending 时 backfill 跳过,不重复兜;
   - **自愈与放弃信号**:全文补齐(≥3)后计数残留自愈复位 0;烧满预算仍欠全文记 degraded 告警——这是「自动机制放弃、需要人看」的唯一信号点;
   - **含义**:worker 会在后台为补全启动 agent(烧 token、访问外网),日常 refresh 仍是零 token。不想让某站被自动补全,没有排除开关(排除口径写死 demo/test),预算封顶是天然上限。
   人工补数据仍是 `POST /api/subscriptions/fulltext`(可对全部 ready 站或指定 ids)。历史数据缺口(arxivcv/d1ev 的 runs=failed 假 ok、circuitnet 从未补过)已由补全与 tasks/runs 对账巡检覆盖,不再单列。
5. **`ss -ltnp` 格式依赖**:watchdog 的 port8188Pids 依赖 ss 输出的 `pid=` 字段(watchdog.mjs),换发行版/版本时注意。
6. **pino-roll 孤儿文件**:limit.count 只清本进程创建的文件,跨重启遗留的孤儿(如 api.1.log 4.4MB,12-10 旧进程遗留)永不清理——与日志清理策略拍板相关(已开卡片等本人决定:保留天数/单文件上限/是否允许定时删),那边拍板后此处补一句。
7. **tasks/runs 状态矛盾已有对账巡检承接**(2026-12-14 落地,`scheduler.reconcileRuns`):worker 启动时全量对账一次,之后每 1h(独立低频周期,避免对不会再变的历史行重复告警)对 tasks 终态与 runs 状态对账,不一致记 `state_mismatch` 告警 + notify。历史矛盾行(arxivcv/d1ev 实例 runs=failed 而 tasks=ok)由此暴露,**清理修法仍另立意见书**,本文只记巡检存在与口径。
8. **feed 健康巡检已承接「刷新成功≠内容正常」缺口**(2026-12-18 issue #8 落地,`scheduler.sweepFeedHealth`):刷新末端此前只数 `<item>` 字符串,50→1 骤减、栏目漂移、长期重复都可能被当正常;ready 站缺 rss.xml(mvision/semiinsights 类)也没有明确诊断。口径与代码(`src/scheduler.ts` sweepFeedHealth、`lib/feedcheck.ts`、`src/config.ts` FEED_*)一致:
   - **三层区分**:脚本就绪(status)/ 最近执行结果(tasks 表)/ Feed 实际可读性(rss.xml 文件+内容)——sweepFeedHealth 判的是第三层;
   - **扫描**:worker 每 10min(sweepTimer 内与 backfill 并列,各自 try/catch)扫 `status=ready` 的站;排除 `demo*`/`test-cat-flow`/非 ready 站;
   - **feed_missing**:rss.xml 不存在/读取失败/严重格式错误(XML 良构+RSS 2.0,`lib/cdata.checkRssXml`,issue #7 收进 cdata、feedcheck 复用同一份),告警 detail 带最近一次刷新结果(诊断「缺什么文件、为什么」);rss.xml 恢复可读即自动解除;
   - **feed_drop/feed_drift/feed_stale**:对着 `sites/<id>/feed-stats.json` 基线判(基线=最近一次无告警状态,由本巡检独占写入;refresh 不写基线——每轮成功都重锚会让骤减永远检测不到)。骤减=本次 < 基线×比例(默认 0.5)且绝对减少 ≥5(双条件防小站波动误报);漂移=来源集合变化达占比阈值(差异来源数 ≥ 基线来源数×0.5 才判;双方都有来源才判,老格式 feed 不判——**占比阈值随站点来源规模缩放:单一来源站换 1 个来源即告,csdn/gitee/juejin 类多来源波动站需换掉一半才告,防正常抓取波动常态误报**);无更新=最近文章时间距今 > 阈值(按站点 interval_minutes 派生 ×4、下限 24h,**低频站天然放宽,不强制停用**;无 pubDate 不判);
   - **告警闭环**:骤减/漂移/无更新只告警待核验,不自动停用站点;内容恢复(不再满足判据)后告警自动解除并重新锚定基线;同站同 kind 未解决不重复记;
   - **阈值 env 可调**:`W2RSS_FEED_DROP_RATIO`(0.5)/`W2RSS_FEED_DROP_MIN_ITEMS`(5)/`W2RSS_FEED_DRIFT_RATIO`(0.5)/`W2RSS_FEED_STALE_FACTOR`(4)/`W2RSS_FEED_STALE_MIN_HOURS`(24);
   - **发布侧防线**:gen-rss 产出先过 checkRssXml,严重格式错误拒绝发布(旧 rss.xml 不动)+ 原子替换(写临时文件再 rename,审查要点 5);
   - **与既有告警关系**:feed_missing 与 refresh_fail/empty_feed 是不同 kind(不同层的问题),同站可能同时挂多条,属预期(诊断视角不同,处置出口也不同)。

## 7. 观察项(不改代码,翻活时重审)

fulltext-watchdog 若未来翻活,须重审三处(09-task 执行书批一 2.3):

1. `mv logs/api.log logs/api.log.1` 轮转——与 pino-roll symlink 冲突(01-task 补 F 同语义,rename/mv 只会破坏 current.log 指向);
2. 写死的 SESSION_ID——指向的会话目录已不存在(06-task 讨论书核实),翻活即空转;
3. ensure-fulltext-watchdog.sh 的 pidfile 竞态——`rm -f PIDFILE` 后立刻 setsid 的窗口,cron 每 5min 一轮,双开会互踩(都写同一 STATE/LAST 文件)。
4. **watchdog.mjs 自身双开**(12-task 四节第 4 条):watchdog 无 pidfile/flock,cron 叠加触发理论可双开(上一轮没跑完下一轮仍触发,两个 watchdog 各自判死各自拉起,双 worker 风险翻倍);实测单轮 187-288ms(watchdog-cron.log),叠加概率极低。不加 flock(cron 语义 + 毫秒级单轮,投入产出不成比例),翻活时重审。

## 8. 站点故障的安全恢复流程(排查 → 修复 → 重建)

站点 feed 坏了/长期失败时的标准处置。**核心原则:唯一副本不删,重建走接口 + 备份回滚。**

1. **判形态**(只读):`sites/<id>/refresh.log` 最后一段(段头 `=== refresh <taskId> ===` 按时间定位);`GET /api/subscriptions/<id>` 看 status/fail_count/最近错误;`GET /api/alerts` 看告警归类(劫持/停放→换源或归档,反爬→maintain 换分支,解析 0 条→maintain 修解析,网络超时→稍后重刷)。
2. **先修不重建**:`POST /api/subscriptions/<id>/maintain` 续会话修脚本(便宜,首选)。失败自动重排会再试 ≤2 次(冷却 30min),达上限转人工。
3. **验证输出**:修完看 `GET /rss/<id>` 条目与 `npx tsx scripts/validate-feed.ts <id>`;refresh 是否真的成功以 `fail_count` 归零 + rss.xml mtime 更新为准,不信单一状态字段(参见第 6 节第 7 条的 tasks/runs 矛盾史)。
4. **确需重建时才删,且按此顺序**(直接删 `sites/<id>/` 目录是错误做法:DB 记录还在,同 id 重新提交返回 409,还损失 scraper 与历史全文;当前也没有安全的原地重建接口):
   ```sh
   cp -a sites/<id> /tmp/w2rss-backup-<id>-$(date +%s)            # ① 备份
   curl -X DELETE http://127.0.0.1:8188/api/subscriptions/<id>    # ② 接口删:目录 rename 留痕(.deleted-时间戳),DB 行级联删任务记录;rename 失败自动标 archived 不真删
   curl -X POST http://127.0.0.1:8188/api/subscriptions -H 'content-type: application/json' -d '{"id":"<id>","url":"...","interest":"..."}'  # ③ 同 id 重新提交,从零 generate
   ```
   ④ 验证同第 3 步;失败回滚:删掉新记录,把备份目录拷回 `sites/<id>/`(DB 行已删,需重新提交或人工恢复)。`?keepDir=1` 只删 DB 行留目录,用于「站点不要了但产物留档」。
5. **孤儿目录**(目录存在但 DB 无行):api 启动会 warn 并记 degraded;含真实产物的孤儿可人工认领(补 DB 行)或清理,**清理属删数据,需本人确认**。

## 9. 外部组件集成说明(独立部署单列)

以下组件都在**本仓库之外**,不在版本控制里。独立检出时它们不存在——这是预期形态,不是故障。`pnpm selfcheck` 会逐项报出当前是否读到。

| 组件 | 原主机位置 | 作用 | 缺失时的行为 | 独立部署怎么办 |
|---|---|---|---|---|
| `pipeline/shared-const.json` | `../pipeline/`(与 web2rss/ 平级) | 双端常量单一事实源:心跳间隔 / WAL 告警阈值 / watchdog 日志上限,`src/config.ts` 与 `watchdog.mjs` 同读 | `config.ts` 退回内置默认值,服务照常起;只是与 watchdog 失去同源 | 不需要。想要同源就把文件放到 `../pipeline/`,否则用 env(`W2RSS_HEARTBEAT_INTERVAL_S` 等)覆盖 |
| `pipeline/watchdog.mjs` | `../pipeline/`,cron 每 10min | 外层存活守护:api 8188 无响应 / worker 心跳超 2min 判死并拉起 | 无兜底,进程挂了要人工 `pnpm start:all` 重拉 | 不需要。进程管理靠人工或自配 systemd;watchdog 的判死阈值与心跳同源逻辑见本文第 2 节 |
| `pipeline/.env` | `../pipeline/` | ollama 地址等(旧链路);现模型/端点已收口到 env | `verify.ts`/`check-queue.ts` 读不到用内置默认 | 不需要。用 `OLLAMA_URL` / `W2RSS_MODEL` 等 env 直接注入 |
| `reader/import-feeds.mjs` | `../reader/` | Miniflux 导入脚本,默认抓 `http://172.17.0.1:8188` | 无阅读器导入 | 不需要。独立部署没有这个消费方;要接阅读器就自行配 Miniflux 抓 `http://<host>:8188/rss/<id>` |

要点:

- **shared-const.json 是唯一的"同源"依赖**,且可缺。它只影响双端常量是否同改一处,不影响服务起停。改常量优先用 env(优先级高于文件),文件只是"改一处两端同变"的便利。
- **watchdog 不是运行必需**。本服务的存活自愈有内置一层(worker 心跳 + scheduler 清扫 + 超龄任务收敛),watchdog 只是外层兜底。独立部署可以先不要它,跑稳后再决定要不要自配进程守护。
- **reader 是消费方,不是依赖**。web2rss 只负责产出 `sites/<id>/rss.xml` 与 `GET /rss/:id`,谁来回抓是消费方的事。
- 这些组件的完整口径(尤其 watchdog 的判死/重启规则、current.log 归属)见本文第 2/5/6 节,那里描述的是原主机的运行形态;独立部署按上表"缺失时的行为"理解即可。
