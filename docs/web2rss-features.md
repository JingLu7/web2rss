# web2rss 功能书 v2

> 阶段:架构重构。本文是面向使用者(含 agent 操作员)的功能清单与使用方式。数据与接口规格见 `web2rss-spec.md`。

## 定位

web2rss 是源工厂:丢一个网址 + 一句"关注什么",产出一条稳定干净的 RSS,喂给外部阅读器。不做内容消费。

## 功能清单

### 站点管理

| 功能 | 入口 | 说明 |
|---|---|---|
| 提交站点 | `POST /api/subscriptions` 或 add.html | id/url/interest/exclude,202 入队 |
| 编辑站点 | `PATCH /api/subscriptions/:id` | url/title/interest/exclude/notes/status |
| 删除站点 | `DELETE /api/subscriptions/:id` | 默认连目录删,`?keepDir=1` 保留产物 |
| 分类/标签 | `POST .../category` `POST .../tags` | 两级分类树 + 自由标签,正交 |
| 搜索 | `GET /api/search?q=` | LIKE 子串,中文友好 |

### 任务与队列

| 功能 | 入口 | 说明 |
|---|---|---|
| 生成 | 提交站点自动入队 | agent 观察 + 写 scraper + 自跑,10–30min/站 |
| 维护 | `POST .../maintain` | 续会话修 bug,gongkong 实战验证过 |
| 全文优化 | `POST /api/subscriptions/fulltext`(人工) | 补 content:encoded;另有自动承接:worker 每 10min backfill 扫欠全文站自动入队(预算/冷却见 `web2rss-ops.md` 第 6 节) |
| 手动刷新 | `POST .../refresh`(v2 新增) | 重跑 scraper + gen-rss,零 token |
| 队列视图 | `GET /api/queue`(v1)/ `GET /api/tasks`(v2) | busy + 排队列表 |
| 撤销任务 | `POST /api/tasks/:id/cancel`(v2 新增) | 只撤 pending |

### feed 消费

| 功能 | 入口 | 说明 |
|---|---|---|
| 单站 RSS | `GET /rss/:id` | RSS 2.0 XML,阅读器订阅口 |
| 条目预览 | `GET /api/subscriptions/:id/items` | 前端 preview.html 用 |
| feed 健康度 | `GET /api/health`(v2 新增) | worker 心跳 + 告警数据 |

### 自动运维(v2,worker 内)

| 功能 | 周期 | 说明 |
|---|---|---|
| 定时刷新 | 每 5min 扫 | 到点的 ready 站自动 refresh,`next_fetch_at` 驱动 |
| 半截任务恢复 | 每 30min 扫 | running 超龄 -> 对账 agent.log -> 续会话或标 failed |
| 失败告警 | 每 30min 扫 | fail_count >= 3 或连续 0 条目 -> 日志 + 首页红点 |

### 核验(独立模块,手动为主)

| 功能 | 入口 | 说明 |
|---|---|---|
| 批量核验 | `POST /api/verify` | 判定模型 qwen4-35b-a3b,结果写 verify/<task>.json |
| 单条重判 | `POST /api/verify/tasks/:taskId/rejudge` | 疑似误判重跑 |

## 使用方式

### 日常(阅读器视角)

阅读器只认 `http://<host>:8188/rss/<id>`。web2rss 侧无感,feed 由 worker 定时保鲜。

### 操作员视角

1. 提交:`POST /api/subscriptions {"url":"...","interest":"...","exclude":"..."}` -> 202
2. 等生成:`GET /api/subscriptions/:id` 看 status 与 logTail;queued -> generating -> ready
3. 失败处置:failed 站先 `POST .../maintain` 续会话;连败 3 次以上才考虑删目录重新 generate
4. 批量健康检验:`npx tsx scripts/healthcheck-all.ts`(串行重跑全部 scraper,结果落 `reports/healthcheck-report.json`)
5. 长批次期间:`npx tsx scripts/check-queue.ts` 自检(只读,判 ok/stalled/stuck)

### 运维视角

- 服务:api 与 worker 两个进程;api 可随意重启,worker 重启会打断在跑任务(先看 `GET /api/health`)
- 换模型:改 env(`W2RSS_MODEL`,可选 `W2RSS_VERIFY_MODEL`/`OLLAMA_URL`),重启 worker;运行时补丁由 `src/model-config.ts` 按 env 渲染,不改仓库文件
- 看门狗:`pipeline/watchdog.mjs`(cron 每 10min,纯确定性,不调 LLM)

## 边界(现在不做,将来也不做)

- 内容消费(已读/排序/聚合流):阅读器的事
- 多机扩展 / 并行抓取:ollama 单模型约束下无收益
- 消息中间件 / Postgres:tasks 表 + 串行 pump 够用
- SSR web / 构建链:静态页不需要

## 验收口径

见 `web2rss-test-plan.md`。