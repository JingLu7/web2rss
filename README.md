# web2rss

web2rss 是源工厂:丢一个网址 + 一句"关注什么",产出一条稳定干净的 RSS feed,喂给外部阅读器。它不做内容消费——已读、排序、聚合流都是阅读器的事。

本文只解决三件事:这个项目是什么、怎么跑起来、日常怎么用。工作原理见 `docs/web2rss-principles.md`,部署与重启见 `docs/web2rss-ops.md`,接口与数据规格见 `docs/web2rss-spec.md`。

## 定位

| 维度 | 口径 |
|---|---|
| 是什么 | 网站 -> RSS 的转换工厂,单机本地服务 |
| 给谁用 | 自己 + 内网阅读器(Miniflux 等容器经 `http://172.17.0.1:8188` 抓 feed) |
| 核心输入 | `id` / `url` / `interest`(关注什么)/ `exclude`(不关注什么) |
| 核心输出 | `sites/<id>/rss.xml`,`GET /rss/:id` 直发 |
| 运行期成本 | 零 token。agent 只出现在生成期与手动维护期,日常刷新只重跑脚本 |
| 规模现状 | 105 个站点目录,SQLite 单库,api + worker 双进程 |

一句话价值:从"我知道有哪些网站"转变为"我知道自己关注什么"。站点结构变了、反爬升级了,由 agent 在维护期修脚本,人不碰代码。

## 目录导览

| 路径 | 职责 |
|---|---|
| `src/server.ts` | api 进程入口(Fastify,:8188),读写 DB、发 RSS、托管静态页 |
| `src/worker.ts` | worker 进程入口,心跳 + 队列消费 + 定时模块 + 清扫 |
| `src/db.ts` | SQLite 建库与幂等迁移,所有表的读写 helper |
| `src/tasks.ts` | 队列事实源:入队/认领/完结,任务 payload 的 TS 类型契约 |
| `src/runner.ts` | spawn dsh headless 跑 agent,NDJSON 事件落 `agent.log` |
| `src/refresh.ts` | 零 token 刷新:重跑 `scraper.ts` + `gen-rss.ts` |
| `src/scheduler.ts` | 定时模块:到期刷新、超龄清扫、告警扫描、欠全文补数据 |
| `src/config.ts` | 全部超时/并发/周期常量的单一事实源,env 可覆盖 |
| `lib/` | 抓取与解析公共库(backoff、decode、extract) |
| `templates/` | agent 任务模板(generate/maintain/fulltext),`{{var}}` 渲染 |
| `sites/<id>/` | 每站一个目录:产物 + 日志,agent 的写入边界只有这里 |
| `scripts/` | 运维与测试脚本(check-queue、healthcheck-all、gen-rss、test-*) |
| `public/` | 静态前端(add/index/preview/verify 四页),只调 HTTP |
| `docs/` | 设计书、规格书、功能书、运维手册、本文档姊妹篇 |
| `dsh/ollama-model.patch` | agent 用的模型补丁,换模型改这里 |

`sites/<id>/` 里固定四件套:

```
scraper.ts   agent 写的抓取脚本(刷新期只重跑它)
rss.xml     产出,阅读器消费的对象
agent.log   agent 运行事件流(NDJSON,分段追加)
meta.json   DB 的兼容镜像,退役中(见下方"已知边界")
```

## 快速开始

```sh
pnpm install
pnpm bootstrap     # 首次:布置可写 DSH_HOME + 模型 patch 冒烟(幂等,可重跑)
pnpm start:all     # 拉起 api + worker 双进程,日志分流 logs/
```

验证起来没有:

```sh
curl http://127.0.0.1:8188/api/health   # 期望 api up、worker 心跳在跳
curl http://127.0.0.1:8188/rss/gongkong # 期望返回 RSS 2.0 XML
```

前置依赖两个,缺一个 worker 的 agent 轨就跑不起来:ollama 服务在 `127.0.0.1:11434`(生成期用),dsh checkout 在 `/data/taoming/project/dsh`(agent 运行时)。刷新轨不依赖这两个,只依赖 node。

`pnpm start` 已禁用:它只起 api,任务无人执行,现在会打印指路警告后退出。完整形态只有 `start:all`。

## 日常操作

提交一个站:

```sh
curl -X POST http://127.0.0.1:8188/api/subscriptions \
  -H 'content-type: application/json' \
  -d '{"id":"myfeed","url":"https://example.com/news","interest":"机器视觉行业动态","exclude":"招聘广告"}'
```

返回 202 即入队。之后看状态:

```sh
curl http://127.0.0.1:8188/api/subscriptions/myfeed   # status + agent.log 尾部
```

状态流转:`queued -> generating -> ready`,失败进 `failed`。单站生成 10-30 分钟,个别深站点更久,总闸 120 分钟封顶。

失败处置按这个顺序,不要跳步:

1. `POST /api/subscriptions/<id>/maintain` 续会话修脚本(便宜,首选)
2. 连败 3 次以上才考虑删 `sites/<id>/` 目录重新 generate(贵,agent 从零观察)

批量与自检:

```sh
npx tsx scripts/check-queue.ts        # 长批次期间看队列,只读,判 ok/stalled/stuck
npx tsx scripts/healthcheck-all.ts   # 串行重跑全部 scraper,结果落 reports/
npx tsx scripts/validate-feed.ts <id> # 校验单站 rss.xml 合法性
```

## 环境变量

全部常量集中在 `src/config.ts`,env 覆盖优先级高于代码默认值。只列会真正常改的:

| 变量 | 默认 | 说明 |
|---|---|---|
| `W2RSS_PORT` | 8188 | 服务端口 |
| `W2RSS_HOST` | 0.0.0.0 | 监听地址。**改 127.0.0.1 前必看下方"断流检查"** |
| `W2RSS_MODEL` | qwen4-35b-a3b:latest | 生成/核验默认模型 |
| `W2RSS_GENERATE_TIMEOUT_MIN` | 120 | 单站生成整任务总闸(分钟) |
| `W2RSS_FULLTEXT_TIMEOUT_MIN` | 45 | 全文优化总闸(分钟) |
| `W2RSS_QC_AGENT` / `W2RSS_QC_REFRESH` / `W2RSS_QC_VERIFY` | 1 / 16 / 1 | 各轨并发上限。默认值来自主机压测,改前重测 |
| `W2RSS_AUTO_RETRY_MAX` | 2 | agent 轨失败自动重排的每站次数上限,0 = 关闭 |
| `W2RSS_AUTO_RETRY_COOLDOWN_MIN` | 30 | 自动重排冷却(分钟) |
| `W2RSS_NOTIFY_WEBHOOK` | 空 | 告警 webhook(钉钉/飞书通用 text 格式);空 = 只落库 + 首页红点 |
| `W2RSS_NOTIFY_SECRET` | 空 | 钉钉加签密钥,飞书用 keyword 时留空 |
| `W2RSS_DB_FILE` | web2rss.db | SQLite 路径。**测试必设**,指向临时库 |
| `W2RSS_META_MIRROR` | 1 | meta.json 镜像写入开关,退役流程见"已知边界" |

超时/心跳/WAL/日志上限这类双端常量读 `../pipeline/shared-const.json`(watchdog 与 config.ts 同源),改一处两端同变。完整清单见 `config.ts` 的常量区块注释。

## 安全边界

服务无鉴权。默认监听 0.0.0.0 意味着**内网任意机器可访问,且能触发 agent 任务**——会烧 token、会访问外网。仅限可信内网使用;内网不受信时先设 `W2RSS_HOST=127.0.0.1` + 反代/隧道。

**断流检查(改 127.0.0.1 前必看)**:先确认没有容器或局域网设备在抓 8188。`reader/import-feeds.mjs` 的 `FEED_HOST` 默认 `http://172.17.0.1:8188`,Miniflux 容器经网桥访问宿主机。服务一旦绑 127.0.0.1,容器立刻抓不到,表现为抓取静默断流。确认无此依赖再改,改后用 `ss -ltn | grep 8188` 核实只剩 127.0.0.1。

agent 的写入边界是模板约束:只允许写 `sites/<id>/`。越界写其它路径属 bug,不是能力。

## 测试

每个测试用独立临时库,互不污染:

```sh
W2RSS_DB_FILE=/tmp/w2rss-tasks.db  npx tsx --test scripts/test-tasks.ts      # 数据层与队列
W2RSS_DB_FILE=/tmp/w2rss-api.db    npx tsx --test scripts/test-api.ts        # api 兼容壳
W2RSS_DB_FILE=/tmp/w2rss-worker.db npx tsx --test scripts/test-worker.ts     # 清扫/FIFO
W2RSS_DB_FILE=/tmp/w2rss-sched.db  npx tsx --test scripts/test-scheduler.ts  # 定时模块
W2RSS_DB_FILE=/tmp/w2rss-cfg.db    npx tsx --test scripts/test-config-notify.ts # 并发配置/webhook
W2RSS_DB_FILE=/tmp/w2rss-req.db    npx tsx --test scripts/test-requeue.ts   # 失败自动重排契约
npx tsx --test scripts/test-refresh.ts   # refresh 全链路(真跑 gongkong,不设库变量)
```

类型检查:`npx tsc --noEmit`(覆盖 src 与 scripts)。

## 文档索引

| 文档 | 回答什么问题 |
|---|---|
| `docs/web2rss-principles.md` | 内部怎么工作、常见报错怎么排、有哪些坑 |
| `docs/web2rss-design.md` | 为什么这样拆架构、关键决策与理由 |
| `docs/web2rss-spec.md` | 数据模型、任务契约、API 与运行规格(权威规则:spec 跟代码走) |
| `docs/web2rss-features.md` | 功能清单与三种视角的使用方式 |
| `docs/web2rss-ops.md` | 怎么拉起来、怎么安全重启、重启后看什么 |
| `docs/web2rss-test-plan.md` | 验收口径 |
| `docs/反爬应对手册.md` | 站点反爬升级时的应对手段 |

## 已知边界

- 刷新间隔固定 720 分钟。自适应间隔(按产出台调整)推迟到固定间隔跑稳之后
- `meta.json` 镜像退役中:消费方已全部改读 DB,镜像默认仍单向刷出一个版本周期。确认稳定后设 `W2RSS_META_MIRROR=0` 重启,再跑 `npx tsx scripts/retire-meta-mirror.ts --yes` 清存量
- 半截任务与失败任务:agent 轨失败自动重排(每站 ≤2 次、冷却 30 分钟),达上限转人工(续会话或重新生成)
- 单站超时不做 per-site 配置:现有"整任务总闸 + 自动重排"已覆盖两个方向的痛点,等真实误杀案例再加
- 搜索走 LIKE 子串匹配(中文友好),FTS5 已弃用(unicode61 不分中文词)。百级站点无性能问题,扩到千级再考虑 jieba 分词
- fulltext 兜底重排随 fulltext-watchdog 退役,当前入队只剩人工触发与 autoRequeue。欠全文站需按 `docs/web2rss-ops.md` 第 6 节口径人工排查
- systemd 双 unit 方案已评估否决:watchdog 已覆盖存活监控,切换的收益/风险比不划算。未来要上另开意见书

## 下一步

- meta.json 镜像按上述流程退役,退役后 `sites/<id>/` 只剩三件套
- 自适应刷新间隔:固定间隔跑稳一个周期后再评估
- 欠全文站的代码化补数据(scheduler 侧)与 tasks/runs 状态矛盾修法,均另立意见书,不在当前范围