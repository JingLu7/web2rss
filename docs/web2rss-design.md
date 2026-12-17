# web2rss 架构设计书 v2

> 阶段:架构重构(2026-12-08 起)。本文是 v2 架构的总纲,回答"系统长什么样、为什么这样分"。
> 规格细节见 `web2rss-spec.md`,验收口径见 `web2rss-test-plan.md`,功能清单见 `web2rss-features.md`。

## 背景

1.1 为什么要做:web2rss 已跑通"URL + 关注信息 -> agent 观察 -> scraper.ts -> rss.xml"的单机骨架,106 个站点、SQLite 事实源、串行队列都在。但骨架期欠了三笔账:队列状态与站点状态不同源、api 与长任务绑死在一个进程、"刷新"在数据模型里不存在。
1.2 现在有什么问题:改一次前端或接口就要重启整个服务,重启会打断正在跑的 agent 任务(单站 10–30 分钟);定时刷新、feed 健康度、失败通知都没有落点。
1.3 要解决什么问题:把系统拆成"可随意重启的 api"与"独占长任务的 worker",给"源保鲜"建一等公民的数据模型,同时保持零外部依赖(SQLite、单模型、串行)。

## 定位

一句话:web2rss 是源工厂,不是阅读器。把一个任意网站按一句"关注什么"变成稳定干净的 RSS feed,喂给外部阅读器消费;web2rss 自己不做已读、排序、聚合流。

拆成三个模块,每个模块负责回答一个问题:

| 模块 | 核心职责 | 负责回答的问题 |
|---|---|---|
| api | 读写 DB、收 POST 写任务行、转发状态查询 | "用户/阅读器想看什么、想提交什么" |
| worker | 独占 pump、定时模块、runner(spawn dsh) | "任务怎么跑、跑挂了怎么办、feed 怎么保鲜" |
| web | 纯静态前端,只调 HTTP | "人怎么看、怎么操作" |

## 范围

要做什么:

- api / worker 双进程拆分,tasks 表成为唯一队列事实
- 定时刷新(sites 加 `next_fetch_at` / `interval_minutes` / `fail_count`,定时模块只入队不执行)
- 恢复语义(worker 扫半截任务,会话续跑优先)
- feed 健康度判据 + 失败通知出口(起步:日志 + 首页红点,留 webhook 接口位)
- 存量迁移(tasks 表、sites 加列,幂等落地)

明确不做什么:

- 不做内容消费(阅读器功能一律不做)
- 不做多机扩展(单机单 worker,ollama 单模型约束下并行无收益)
- 不引入消息中间件(pg-boss/Redis/RabbitMQ 都不要,tasks 表 + 串行 pump 就是全部基础设施)
- 不做 SSR web(静态页不需要服务端运行时,不引入构建链)
- 不做付费请求回执与预算熔断(本地模型零成本,没有"钱"这个维度)

参照物:AIHOT(`/data/taoming/project/AIHOT`)的三进程 + pg-boss 模式。抄它的形态(类型契约、定时只生产、优雅停机、ops.recover),不抄它的重 infra(Postgres、回执、SSR、agent 接管告警)。

## 架构

```
web(静态) --HTTP--> api(Fastify) --写 tasks 行--> SQLite(唯一事实源)
                                              <--读 tasks 行-- worker
worker = pump(串行消费) + 定时模块(只入队) + runner(spawn dsh headless)
worker 产物 = sites/<id>/{scraper.ts, rss.xml, agent.log, healthcheck.json}
GET /rss/<id> 由 api 直接发文件(阅读器消费口,不经 worker)
```

### api 模块

- 输入:HTTP 请求(站点 CRUD、分类标签、任务触发、状态查询)
- 处理:校验 -> 写 DB -> 返回;从不执行任务,从不碰浏览器和模型
- 输出:JSON;`GET /rss/:id` 读 `sites/<id>/rss.xml` 原样发出
- 重启语义:随时可重启,秒级,零损失(它不持有任何运行中状态)

### worker 模块(2026-12-09 v2.1:按资源分轨道)

- 输入:tasks 表里 `status=pending` 的行,按 `queue` 列分四条轨道
- 处理:每队列一个独立循环,按各自并发上限认领(仿 AIHOT `boss.work(queue, {localConcurrency})`);
  认领约束:同站同时只有 1 个任务(防写竞争);agent 轨锁 1,refresh 轨 16,verify/ops 各 1
- 并发数来源:2026-12-09 主机压测(8 核)。CPU 密集饱和点 16;IO 密集(300ms 延迟)64 并发墙钟仅 +2.5%;
  混合负载 64 并发堆内存 +94MB。refresh 取 16(CPU 饱和点附近 + 对目标站克制);
  agent 锁 1 是约束非猜测(bsk 浏览器会话独占 + ollama 实测并发不提速:小请求 1-8 并发恒 127 tok/s)
- runner 加固:子进程存活探测(60s 一次 `kill -0`),防外部杀死子进程后 close 不触发、promise 永挂堵死 agent 轨
- 定时模块:按 `next_fetch_at` 扫到点的站,只往 tasks 表写 refresh 行,自己绝不执行(与 pump 同进程,天然不抢资源)
- 恢复:启动时/定时扫 tasks 表 running 超龄行 -> 对账 agent.log 是否还在写 -> 能续会话的续,不能的标 failed
- 重启语义:worker 是"最后停的那个";SIGTERM 后等在跑任务收尾,各任务截止按 mode 分计(refresh 20min / fulltext 55min / generate 130min,各含 10min 宽限),到点交 runner 总闸收尾(回写日期 2026-12-11,依据 worker.ts:513-540、fb7fc4e;原「对齐 GENERATE_TIMEOUT 统一上限」是旧口径,已删)

### tasks 表(队列即数据)

| 字段 | 说明 |
|---|---|
| id | 自增 |
| site_uid | 关联 sites |
| mode | generate / maintain / fulltext / refresh |
| payload | JSON,按 mode 定型(类型契约,见规格书) |
| status | pending / running / ok / failed |
| attempts | 重试计数 |
| enqueued_at / started_at / finished_at | 时间戳 |
| error | 失败原因 |

`queue-state.json` 退役。api 入队 = 插一行;worker 领任务 = `UPDATE ... WHERE status='pending'` 抢占。SQLite WAL 模式下两进程各开连接,并发写不是问题。

### sites 表加列(刷新与健康的落点)

| 列 | 说明 |
|---|---|
| next_fetch_at | 下次该刷新的时刻;定时模块的扫描依据 |
| interval_minutes | 刷新间隔(起步固定,后续按产出自适应) |
| fail_count | 连续失败计数(健康度判据) |
| last_refresh_at / last_refresh_ok | 最近一次刷新结果 |

`last_run_at` / `last_run_ok` 冗余列移除(runs 表已有,列表页按需 JOIN)。

## 关键决策与理由

| 决策 | 理由 |
|---|---|
| 拆 api + worker 双进程 | 部署频率隔离:api 跟前端/接口改动脉络走,worker 跟长任务走;绑在一个进程里重启互相绑架 |
| tasks 表代替 pg-boss | 单机零依赖;串行约束下多队列多 handler 没有收益;类型契约用 TS 类型照样能钉住 payload |
| 定时模块只生产不执行 | 定时器与执行器永不抢资源;`check-queue.ts` 类外部自检可自然演进成 tasks 表里的一类任务 |
| 刷新 = 重跑 scraper + gen-rss | 不碰 agent、零 token,守住"运行期零 token"定位;agent 只在生成期/失败维护/全文优化出现 |
| 会话续跑优先于重新生成 | maintain 模式已验证(`--session-id` 续会话,gongkong 实战修过 bug);中断续跑比重来便宜得多 |
| web 不拆第三进程 | 静态页无服务端运行时需求,AIHOT 拆 web 是因为 SSR,咱们没有;代码分离 + api 托管静态即可 |

## 遗留

- 进程管理形态已评估:systemd 双 unit 方案经 01-task 执行书评估否决(部署方式变更超意见书范围,watchdog 已覆盖存活监控),当前终态 = 人工 `pnpm start:all` + 单层 cron watchdog(10min)兜底。本机已有 user-level systemd 先例(dsh-web.service 等),收益真实存在但切换的收益/风险比不划算;未来要上 systemd 另开意见书评估。worker 停机已按 mode 分计(见 spec 运行规格),不再是统一上限旧口径。(回写日期 2026-12-11,依据:01-task 执行书 :36-37、fb7fc4e)
- ~~失败通知的具体通道(webhook 字段、首页红点)未定,先留接口位~~
  已落地(2026-12-09 review#3):`W2RSS_NOTIFY_WEBHOOK`(钉钉/飞书自定义机器人
  通用 text 格式 + 可选钉钉加签)+ 首页红点;未配置时只落 alerts 表
- verify 模块归入定时巡检还是保持手动,未定;但已加错峰闸门(review#8):
  verify 开跑前等 agent 轨空闲(查 tasks 表,跨进程可见),避免与采集抢 ollama
- 自适应刷新间隔(仿 AIHOT `adaptIntervals`)推迟到固定间隔跑稳之后
- meta.json 镜像退役(2026-12-09 review#1):外部消费方已全部改读 DB
  (`scripts/db-read.ts` 等);镜像受 `W2RSS_META_MIRROR` 开关控制,
  默认留一个版本周期,之后 `npx tsx scripts/retire-meta-mirror.ts --yes` 清存量
- 失败任务自动重排(2026-12-09 review#6):agent 轨失败后限流重排
  (每站 ≤2 次、冷却 30min,`W2RSS_AUTO_RETRY_*` 可调);达上限转人工
- 队列并发配置化(2026-12-09 review#2):`W2RSS_QC_*` 覆盖默认值,默认=压测结论
- 单站超时 per-site 化(2026-12-09 review#7)暂缓:总闸+自动重排已覆盖痛点,
  等真实误杀/漏杀案例再加