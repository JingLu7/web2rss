# web2rss Agent 运维手册:只读诊断 CLI(issue #22)

面向独立 Agent 会话的远程观测入口:**不 clone 源码、不登录远端 shell、不读远端
DB/日志**,通过一个零依赖单文件 CLI 查询真实实例的运行信息,为远程开发、故障
分析与提出有证据的 Issue 提供支持。本期**仅只读**(只发 GET),不开放写操作、
服务管理面、集中资产管理或 MCP Server。

## 1. 能力索引

| 命令 | 事实源 | 说明 |
|---|---|---|
| `web2rss status --json` | `/api/health` + `/api/version` | api 存活、worker 心跳年龄、队列深度;**区分 worker 失联与 API 在线**;部署版本、观测时间 |
| `web2rss sites list --json` | `/api/subscriptions` | 站点状态、RSS 可用性/条目数、刷新时间、失败计数;不默认带正文与原始 agent.log |
| `web2rss sites get <id> --json` | `/api/subscriptions/:id` | 单站详情:最近任务(runs 投影)、最近 feed 写入、失败原因;**不含原始日志全文** |
| `web2rss tasks list --status <st> --site <id> --limit <n> --json` | `/api/tasks` | 任务过滤与有界分页;状态/任务 ID/时间/失败分类;不重复实现状态机 |
| `web2rss queue --json` | `/api/queue` | 队列快照:busy 与 pending 列表 |
| `web2rss alerts list --json` | `/api/alerts` | 未解决告警:抓取失败(refresh_fail)/内容异常(feed_missing/feed_drop/feed_drift)/长期无更新(feed_stale)/欠全文与降级(degraded)/状态对账(state_mismatch)/任务超龄(stale_task)/空 feed(empty_feed)——仅输出已有信号 |
| `web2rss verify list --json` | `/api/verify/tasks` | 当前核验任务状态;**不发起核验、不重新判定** |
| `web2rss capabilities --json` | 本地 | 命令、参数、只读属性、支持的 API 版本、已知限制 |

全部命令支持 `--json`(stdout 只输出机器可解析 JSON,诊断走 stderr)、
`--base-url`、`--profile`、`--timeout-ms`。`--help`/`--version` 见 CLI 内嵌帮助。

## 2. 部署与访问前提

- **CLI 分发形态**:`scripts/web2rss-cli.ts` 单文件,零 npm 依赖(Node >= 22.5,
  用到全局 fetch/AbortController)。调用端不需要 clone 仓库——把这一个文件拷到
  任何有 Node 22+ 的机器即可运行:`node web2rss-cli.ts <命令>`。
  (仓库内开发时用 `npx tsx scripts/web2rss-cli.ts`。)
- **目标实例**:web2rss api 进程(默认 `http://127.0.0.1:8188`,内网)。
  服务无鉴权,仅限可信内网;跨机访问走**已授权的私有网络/SSH 隧道**
  (如 `ssh -L 8188:127.0.0.1:8188 user@host` 后连 `http://127.0.0.1:8188`),
  服务端无需新增公网监听。**没有授权链路时 CLI 会报连接错误(退出码 3),
  不会也不应擅自改变生产监听或部署。**
- **连接配置**(优先级从高到低):
  1. `--base-url <url>`
  2. `--profile <name>` → `~/.web2rss/profiles/<name>.json`,内容
     `{"baseUrl": "...", "tokenEnv": "ENV_VAR_NAME"}`(**只存变量名,不存值**)
  3. `W2RSS_BASE_URL` 环境变量
  4. 默认 `http://127.0.0.1:8188`
- **凭据**:只走环境变量(profile 的 `tokenEnv` 指定变量名,或约定的
  `W2RSS_API_TOKEN`)。凭据不进命令行、不进仓库、不进输出。当前服务端无鉴权,
  该机制为将来加鉴权预留;未配置时请求不带凭据头。

## 3. 状态字段与单位

`status` 命令输出(全部命令共享的实例标识块 + status):

| 字段 | 含义 | 单位/取值 |
|---|---|---|
| `target` | 目标实例地址(已打码凭据) | URL |
| `observedAt` | 观测时间 | ISO 8601 UTC |
| `apiVersion` | 本 CLI 期望的 API 契约版本 | 字符串(当前 "1") |
| `server.version` | 目标实例代码版本 | 字符串;未知为 null |
| `server.apiVersion` | 目标实例 API 契约版本 | 字符串;未知为 null |
| `server.deployCommit` | 部署 commit | 字符串或 **null**(未注入 `W2RSS_DEPLOY_COMMIT` 时显式 null,**不用客户端版本冒充**) |
| `status.api` | api 进程存活 | "up" / "unknown" |
| `status.worker.alive` | worker 是否存活 | 布尔 |
| `status.worker.lastTickAt` | worker 最近心跳时间 | ISO 8601;从未心跳为 null |
| `status.worker.heartbeatAgeSec` | 心跳年龄 | 秒;无法得知为 null |
| `status.worker.running` | 正在执行的任务 | 对象或 null |
| `status.queue.pending/running` | 队列深度 | 整数 |
| `status.overall` | 综合判定 | "healthy"(api up 且 worker alive)/ "degraded" / "unhealthy" |

**worker 失联判定**:心跳年龄 > 120s(心跳间隔 30s × 4,与 pipeline watchdog
同口径)。服务端新字段 `worker.alive`/`heartbeatAgeSec` 优先;旧服务端无该字段
时 CLI 按 `lastTickAt` 本地推算(同一判据)。**worker 失联 ≠ API 挂**:两个信号
独立报告,API 在线但 worker 心跳过期时 `overall` 不是 healthy。

`sites list` 每站字段:`id/slug/uid/title/url/status/hasRss/rssItems/rssUrl/
createdAt/updatedAt/lastRefreshAt/lastRefreshOk/failCount/nextFetchAt/
intervalMinutes/error`。语义注意:
- `hasRss`/`rssItems` 是**文件与写追溯事实**,`status=ready` 不代表 RSS 健康
  (ready 是生成状态;rssItems=0 或 hasRss=false 就是没有可用 feed)。
- `lastRefreshAt=null` = 从未刷新过;`failCount` 是连续失败计数(≥3 触发告警)。
- `error` 是已有失败原因摘要(已脱敏截断),不是完整日志。

`tasks list` 每任务字段:`id/slug/mode/queue/status/attempts/enqueuedAt/
startedAt/finishedAt/error`。`error` 为失败分类摘要(脱敏、截断 500 字符),
完整日志在服务端 `logs/worker.log` 与 `sites/<slug>/`(CLI 不返回全文)。

## 4. 退出码与错误约定

| 退出码 | 含义 |
|---|---|
| 0 | 命令成功(**含空结果**——空结果不等于失败) |
| 2 | 参数/用法错误(未知命令、limit 越界、profile 缺失、凭据环境变量未设置) |
| 3 | 连接失败或超时(不可达、拒绝、超时;`--timeout-ms` 默认 10000,上限 60000) |
| 4 | HTTP 错误(401/403/404/500 等;响应错误体透传到 `error.message`) |
| 1 | CLI 内部错误(实现 bug,应报告) |

`--json` 模式下错误也是 JSON:`{"ok":false,"error":{"code":N,"message":"..."}}`。
**服务请求成功不等于实例健康**——健康判定看 `status.overall` 与各资源字段,
不看退出码。

## 5. 常见诊断路径

1. **整体看一眼**:`web2rss status --json` → api/worker/队列 + 版本 + 观测时间。
   worker alive=false 且 api up → worker 挂了或心跳断(看 pipeline watchdog)。
2. **某站为什么不更新**:`sites list --json` 找该站 → `status`/`failCount`/
   `lastRefreshAt`/`hasRss` → `tasks list --site <id> --status failed --json`
   看失败分类 → `alerts list --json` 看是否已触发告警(refresh_fail/empty_feed/
   feed_stale/feed_missing)。
3. **队列卡住**:`queue --json` 看 busy 与 pending;`tasks list --status running`
   看在跑什么;`status` 的 queue.pending 是否持续增长。
4. **核验状态**:`verify list --json`(只读,不发起核验)。
5. **写 Issue 时**:附 `status --json` 输出(带观测时间与版本)+ 相关
   `sites/tasks/alerts` 的 JSON 片段。事实与假设分开写(见第 7 节示例)。

## 6. 已知限制

- 只读:仅 GET,不触发任务/推理/写入;不实现 refresh/maintain/fulltext、
  删除/重建、配置写入(那些是写操作,不在本期范围)。
- 服务版本/部署 commit 来自目标实例 `/api/version`;未注入
  `W2RSS_DEPLOY_COMMIT` 时为 null(unknown),**不用客户端 checkout 冒充**。
- 输出为最小必要投影:不含原始 agent.log 全文、完整请求体;凭据/URL userinfo
  一律打码(`token=`/`key=`/`Bearer`/`user:pass@` 等形态)。
- 跨环境实测(另一台主机)需已授权的私有网络/SSH 隧道;无授权链路时报阻塞
  (退出码 3),不擅自改生产监听。
- `--limit` 上限 500;分页是有界的,不提供全量导出。
- API 契约版本协商:目标实例 `apiVersion` 不在支持列表时 CLI 输出警示但继续
  (只读查询向前兼容),字段可能缺失。

## 7. 凭 CLI 输出写 Issue 的示例草稿

以下示例**仅凭 CLI 输出**形成(不 clone 源码、不登远端),演示跨会话接手
无需重新分析源码。事实与假设分开。

```
标题:[站点] gongkong 连续 3 次刷新失败,RSS 停更 2 天

观察时间:2026-12-25T06:00:00Z(web2rss status --json 的 observedAt)
实例:target=http://10.0.0.5:8188,server.version=0.1.0,deployCommit=null(未注入)

事实(命令输出):
1. `web2rss status --json`:api=up,worker.alive=true,queue.pending=0
   → 服务整体在跑,不是全局故障。
2. `web2rss sites list --json | jq '.sites[] | select(.id=="gongkong")'`:
   status=failed,failCount=3,lastRefreshAt=2026-12-23T02:00:00Z,
   lastRefreshOk=0,hasRss=true,rssItems=41
   → 该站连续 3 次刷新失败,RSS 是 2 天前的旧文件。
3. `web2rss tasks list --site gongkong --status failed --json`:
   最近 3 条 failed,error 摘要均为 "scraper 退出码 1: <脱敏>"
   → 失败发生在 scraper 执行阶段,不是队列/调度问题。
4. `web2rss alerts list --json`:含一条 kind=refresh_fail,siteUid 对应 gongkong
   → 已触发告警,与 failCount>=3 判据一致。

假设(待验证,非事实):
- 站点改版导致 scraper 选择器失效(连续失败 + 停更 2 天的常见原因);
- 或站点临时不可达(需看服务端 scraper 日志确认,CLI 不返回全文)。

建议下一步(需写权限,本 CLI 只读不执行):
- 人工跑该站 scraper 看真实报错,或开 maintain 任务重建。
```

## 8. 服务端配套(本 issue 落地的最小改动)

- `GET /api/version`(新增,只读):返回 `{version, apiVersion, deployCommit}`。
  `deployCommit` 读环境变量 `W2RSS_DEPLOY_COMMIT`(部署方注入;未注入显式 null)。
- `GET /api/health`(增量字段,向后兼容):新增 `worker.heartbeatAgeSec` 与
  `worker.alive`(判据 = 心跳年龄 > 120s,与 watchdog 同口径);老客户端忽略。
- `GET /api/subscriptions` 与 `/api/subscriptions/:id`(增量字段,向后兼容):
  站点对象新增 `nextFetchAt/intervalMinutes/failCount/lastRefreshAt/lastRefreshOk`
  (DB 既有列的只读投影,无新迁移)。

这些字段都是**只读增量**,不改变任何既有端点语义与写路径;双进程职责、
agent 写入边界、config 常量体系、DB schema 均未动。