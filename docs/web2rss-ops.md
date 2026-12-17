# web2rss 部署与重启手册(ops)

- 核对日期:2026-12-12(对应提交 2bf8c42;本文所有行号/口径以该提交为准)
- 来源:09-task 执行书批一 3.1(意见书第三/四节 + 讨论书三处修正 + 深度研究书第四节实测口径)
- 分工:本文只管「怎么拉起来、怎么安全重启、重启后看什么」;规格见 `web2rss-spec.md`,总纲见 `web2rss-design.md`,运行命令清单见 README「运行」节。

## 1. 首次部署

```sh
pnpm install
pnpm bootstrap     # 首次:布置可写 DSH_HOME + 模型 patch 冒烟(幂等)
pnpm start:all     # 一条命令拉起 api + worker 双进程
```

## 2. 进程形态(当前终态)

人工 `pnpm start:all`(scripts/start-both.ts,api + worker 双进程)+ pipeline/watchdog.mjs(cron 每 10min)单层兜底。

- watchdog 规则 1 管 api:8188 无响应 → ss 找 pid → SIGKILL → 按 recipe 重启裸 tsx 进程;
- watchdog 规则 5 管 worker:worker_heartbeat.last_tick_at 超 2min(30s 心跳 × 4 容错)判死 → setsid nohup 拉起裸 tsx 进程;
- queue-stuck 重启分支已退役(fb7fc4e,2026-12-11):队头卡死只记事件不重启,真卡死由 sweepStaleTasks + 心跳检查兜底;
- fulltext-watchdog 与 ensure-fulltext-watchdog.sh 已于 2026-12-11 退役(5a473e1),不再有第二层巡检。

## 3. 安全重启

1. **重启前查在跑任务**:`curl http://127.0.0.1:8188/api/health` 的 `worker.running` 为空(避开 agent 轨在跑任务;running 非空时重启会打断它)。
2. **重跑 start:all 若报 8188 被占用,先停裸 api 再重跑**:watchdog 已拉起裸 api 时,人工重跑 start:all 会因 8188 被占而 api 启动失败、连带 start-both 退出(级联形态实录见 start-all.log 与 09-task 讨论书第三节)。12-task B2 落地后 start-both 会在 spawn 前探测 8188,被占即主动退出(退出码 2)并打印「8188 已被占用」,不再级联(部署重启后生效)。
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
4. **fulltext 兜底重排已随 fulltext-watchdog 退役(5a473e1),无承接方**:当前 fulltext 入队只剩人工 `POST /api/subscriptions/fulltext`(server.ts:427)与 worker autoRequeue(只重排已存在且失败的任务)。**已造成数据缺口**——arxivcv/d1ev(12-09 fulltext 记 ok 实为 runs 表 failed、rss.xml 全文 0)、circuitnet(100 条目从未补过);multi-cat 是分类测试假站(02-task 定性,删除另等本人确认)。**欠全文站查询口径**(只读):扫 `web2rss/sites/*/rss.xml` 数 `<item>` 内 `content:encoded` 计数,<3 的站即欠全文。补数据(人工 POST fulltext)与「scheduler 欠全文重排」代码化均挂起/另立(09-task 执行书挂起 A/另立 B),不在本文范围。
5. **`ss -ltnp` 格式依赖**:watchdog 的 port8188Pids 依赖 ss 输出的 `pid=` 字段(watchdog.mjs),换发行版/版本时注意。
6. **pino-roll 孤儿文件**:limit.count 只清本进程创建的文件,跨重启遗留的孤儿(如 api.1.log 4.4MB,12-10 旧进程遗留)永不清理——与日志清理策略拍板相关(已开卡片等本人决定:保留天数/单文件上限/是否允许定时删),那边拍板后此处补一句。
7. **tasks/runs 状态矛盾**(arxivcv/d1ev 实例 runs=failed 而 tasks=ok)属调度/判定 bug,另立意见书(09-task 执行书另立 C),本文只记第 4 条的欠全文站查询口径,不记修法。

## 7. 观察项(不改代码,翻活时重审)

fulltext-watchdog 若未来翻活,须重审三处(09-task 执行书批一 2.3):

1. `mv logs/api.log logs/api.log.1` 轮转——与 pino-roll symlink 冲突(01-task 补 F 同语义,rename/mv 只会破坏 current.log 指向);
2. 写死的 SESSION_ID——指向的会话目录已不存在(06-task 讨论书核实),翻活即空转;
3. ensure-fulltext-watchdog.sh 的 pidfile 竞态——`rm -f PIDFILE` 后立刻 setsid 的窗口,cron 每 5min 一轮,双开会互踩(都写同一 STATE/LAST 文件)。
4. **watchdog.mjs 自身双开**(12-task 四节第 4 条):watchdog 无 pidfile/flock,cron 叠加触发理论可双开(上一轮没跑完下一轮仍触发,两个 watchdog 各自判死各自拉起,双 worker 风险翻倍);实测单轮 187-288ms(watchdog-cron.log),叠加概率极低。不加 flock(cron 语义 + 毫秒级单轮,投入产出不成比例),翻活时重审。
