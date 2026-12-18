# web2rss 测试书 v2

> 阶段:架构重构。本文定义 v2 的验收口径:每项功能怎么测、过了的标准是什么。架构见 `web2rss-design.md`,接口见 `web2rss-spec.md`。
> 本文是「该怎么测」的验收口径;**当前仓库测试的实际副作用与跑法**见 README「测试」节(两者不一致处以 README 为准)。

## 测试原则

- 测试守行为,不守写法:断言状态与产物,不断言内部常量、CSS 类名、私有函数。
- 长任务测试用本地假服务(仿 AIHOT:模型与付费接口都由本地假服务回答),不访问外部站点。
- 每个迁移在空库副本上跑一遍,验证幂等(跑两次结果一致)。
- **副作用现状(诚实口径)**:原则是「零外部依赖」,当前实现已落地(issue #2):每个测试文件头部 `isolateTest()` 在加载任何 src/ 模块前建随机临时目录,DB/站点/日志/核验四类目录全部指进去,退出时只删自建目录。默认测试集不访问外部站点、不读写真实库与真实 `sites/`。`test-refresh.ts` 已重写为本地假服务全链路进默认集;`test-backfill-prod-dryrun.ts` 属只读真实库的显式集成测试,不在默认集。跑法与副作用清单见 README「测试」节。

## 一、数据层

| 用例 | 方法 | 通过标准 |
|---|---|---|
| tasks 表迁移幂等 | 空库跑 `migrations/` 两次 | 第二次无报错,表结构与第一次一致 |
| 存量迁移不覆盖 | 已有 106 站数据的库跑 v2 迁移 | sites 行不丢,next_fetch_at 按规则初始化 |
| 任务抢占不双领 | 两个 worker 并发 claim 同一 pending 任务 | 恰有一个拿到(status=running 只出现一次) |
| sites 加列后旧查询兼容 | v1 的列表/搜索 API 在 v2 库上跑 | 返回结构不变,新列不影响旧字段 |

## 二、任务流水线

| 用例 | 方法 | 通过标准 |
|---|---|---|
| 入队即持久 | POST 提交站点后杀 api,重启 | 任务仍在 tasks 表 pending,worker 恢复后继续 |
| api 重启不伤任务 | worker 跑任务期间重启 api | 任务不受影响,worker 无感 |
| worker 重启续跑 | 任务 running 期间杀 worker,再起 | health.sweep 对账:agent.log 仍在写 -> 续会话;死了 -> 标 failed |
| 刷新零 token | refresh 任务跑完查 runs | 无 dsh spawn 记录,只有 scraper + gen-rss 进程 |
| 同站不重复入队 | 同一站连续触发两次 refresh | tasks 表只有一行 pending(singleton 语义) |
| 失败不自动重生成 | 制造连续 3 次 refresh 失败 | fail_count=3,触发告警,不自动 generate |

## 三、定时模块

| 用例 | 方法 | 通过标准 |
|---|---|---|
| 到点入队 | 把某站 next_fetch_at 调到过去,等 scheduler.tick | tasks 表出现该站 refresh 行 |
| 过期补跑一次 | 停机 2h 后启动,多个站 next_fetch_at 已过期 | 每站只入队一次,不堆积 |
| 定时只生产 | 观察 scheduler.tick 运行期间 | 无 scraper 进程由 tick 直接拉起,任务全走 pump |

## 四、feed 产出(回归基线)

| 用例 | 方法 | 通过标准 |
|---|---|---|
| 单站全链路 | gongkong:提交 -> 生成 -> `GET /rss/gongkong` | 200 application/rss+xml,条目 >= 5,XML 合法 |
| 批量健康检验 | `npx tsx scripts/healthcheck-all.ts` 全量跑 | 报告落 `reports/healthcheck-report.json`,ok/empty/failed 三类计数明确 |
| XML 良构 | `validate-feed.ts` 全部站点 | 全部 xmlOk=true |
| 全文保留 | refresh 前后对比 rss.xml | 既有 content:encoded 按 link 合并不丢 |

## 五、对外消费

| 用例 | 方法 | 通过标准 |
|---|---|---|
| RSS 订阅口 | 阅读器(或 curl)轮询 `GET /rss/:id` | 200,内容随刷新更新 |
| 条目 API | `GET /api/subscriptions/:id/items` | 字段齐全(title/link/pubDate) |

## 当前已验证(2026-12-08,骨架期)

| 项 | 证据 |
|---|---|
| demo-fake 纯宿主链路 | example.com JS 渲染页 -> 分支 C -> 8 条,XML 合法 |
| gongkong 真实站全链路 | 23 条真实新闻,`GET /rss/gongkong` 200 |
| 维护期续会话 | gongkong maintain 自主定位 Date.parse 不补零 bug |
| 单 scraper 重跑 | 2026-12-08 gongkong 重跑 exit 0,22 条 |

## 下一步

- v2 迁移与双进程落地后,按本书第一、二节补自动化测试(目前仓库无测试框架,倾向 node:test 零依赖起步)
- 批量健康检验的全量报告出来后,failed/empty 清单进 maintain/refresh 处置流程