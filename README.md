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
| 运行期成本 | 日常刷新零 token(只重跑 scraper + gen-rss 脚本)。agent 出现在生成期、维护期,以及欠全文站的自动补全(backfill,有预算与冷却封顶,见「已知边界」) |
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
| `src/scheduler.ts` | 定时模块:到期刷新、超龄清扫、告警扫描、欠全文补数据、feed 健康巡检(骤减/漂移/无更新/缺 RSS) |
| `src/site-config.ts` | 站点配置导出/校验/导入(DB ↔ sites-config.json 快照,带版本号;部署恢复用) |
| `src/config.ts` | 全部超时/并发/周期常量的单一事实源,env 可覆盖 |
| `lib/` | 抓取与解析公共库(backoff、decode、extract) |
| `templates/` | agent 任务模板(generate/maintain/fulltext),`{{var}}` 渲染 |
| `sites/<id>/` | 每站一个目录:产物 + 日志,agent 的写入边界只有这里 |
| `scripts/` | 运维与测试脚本(check-queue、healthcheck-all、gen-rss、test-*) |
| `public/` | 静态前端(add/index/preview/verify 四页),只调 HTTP |
| `docs/` | 设计书、规格书、功能书、运维手册、本文档姊妹篇 |
| `dsh/ollama-model.patch.tmpl` | 模型补丁模板(带占位符,不含主机地址)。运行时由 `src/model-config.ts` 按 env 渲染成 `runtime/model-patches/` 下的隔离补丁;换模型/换主机只改 env,不改模板 |

`sites/<id>/` 里固定四件套:

```
scraper.ts   agent 写的抓取脚本(刷新期只重跑它)
rss.xml     产出,阅读器消费的对象
agent.log   agent 运行事件流(NDJSON,分段追加)
meta.json   DB 的兼容镜像,退役中(见下方"已知边界")
```

## 快速开始

支持范围:Linux(已在 Ubuntu/Debian 系验证),Node **>=22.5.0**(`node:sqlite` 自该版本引入,见 `package.json` 的 `engines`),pnpm 10(CI 同款;lockfile 是 pnpm 的)。macOS 未验证——`bwrap` 沙箱是 Linux 特性,macOS 上 scraper 会回退无沙箱直跑(功能不受影响)。

```sh
pnpm install           # 运行必需包都在 dependencies,装完即可起服务(无需 devDependencies)
cp .env.example .env   # 可选:按注释填值;.env 已被忽略,不入库
pnpm selfcheck         # 自检:五项能力逐项探测(见下),新机器先跑这个
pnpm bootstrap         # 首次:布置可写 DSH_HOME + 按实际模型配置生成补丁并冒烟(幂等,可重跑)
pnpm start:all         # 拉起 api + worker 双进程,日志分流 logs/
```

**`.env` 不会自动生效**:`start:all` 只读 shell 已注入的环境变量,代码不加载 `.env`。填好 `.env` 后必须二选一让它生效——① shell/systemd 注入环境后再 `pnpm start:all`(任何 Node 版本可用);② Node **>=22.7** 用 `node --env-file=.env` 方式启动(该 flag 在 22.5/22.6 不可用,高于本仓库 `engines` 下限 22.5)。都不做则服务按内置默认值跑,`.env` 里的配置是死配置。

`pnpm selfcheck` 逐项回答「这台机器能跑到哪一档」,全用临时库 + 隔离副本,不碰真实数据、不访问外部站点:

| 检查项 | 探测什么 | 缺失时的降级 |
|---|---|---|
| `api` | 临时库起 server.ts,真实 HTTP 打 `/api/health` | 必选项,失败 = 起不来 |
| `refresh` | 临时库 + 隔离根跑 `runRefresh`(scraper→gen-rss→rss.xml) | 必选项,失败 = 刷新轨不可用 |
| `browser` | Chromium / xvfb 是否在 | 缺 = 需渲染的站刷新失败,纯 fetch 站不受影响 |
| `agent` | dsh bin / DSH_HOME / 模型凭据源 | 缺 = 生成/维护/全文补全不可用,刷新轨不受影响 |
| `sandbox` | bwrap 是否在 + `node --permission` 实跑 | 缺 = scraper 回退无沙箱直跑(隔离降级) |

必选项(node/deps/api/refresh)任一失败退出码 1;能力项(browser/agent/sandbox)缺失只降级、不翻退出码——与「缺一个依赖只影响对应能力」的产品语义一致。

验证起来没有:

```sh
curl http://127.0.0.1:8188/api/health   # 期望 api up、worker 心跳在跳
curl http://127.0.0.1:8188/rss/gongkong # 期望返回 RSS 2.0 XML
```

前置依赖两个,缺一个 worker 的 agent 轨(生成/维护/欠全文补全)就跑不起来:ollama 服务(默认 `127.0.0.1:11434`,生成与核验两条链路都走 `OLLAMA_URL`,见下方"模型与端点"),dsh checkout 在 `/data/taoming/project/dsh`(agent 运行时,可用 `W2RSS_DSH_BIN` 覆盖)。刷新轨不依赖这两个,但也不只依赖 node:部分站点的 scraper 要 Chromium(缺失时这些站刷新失败),bwrap 不可用时 scraper 回退为无沙箱直跑(隔离降级,见 `src/scraper-sandbox.ts`)。

外部组件(不在本仓库,独立部署时读不到属预期):`../pipeline/shared-const.json`(双端常量,缺失退回 `src/config.ts` 内置默认)、`pipeline/watchdog.mjs`(外层存活守护)、`reader/import-feeds.mjs`(Miniflux 导入)。边界与降级行为详见 `docs/web2rss-ops.md`「外部组件边界」一节;`pnpm selfcheck` 的 `shared-const` 行会报出当前是否读到。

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

1. 先看日志定位形态:`sites/<id>/refresh.log` 最后一段 + `GET /api/subscriptions/<id>` 的失败原因。告警已按形态归类(改版→maintain、反爬→maintain 换分支、网络超时→稍后重刷、劫持/下线→换源或归档)
2. `POST /api/subscriptions/<id>/maintain` 续会话修脚本(便宜,首选)
3. 仍失败才考虑彻底重建(贵,agent 从零观察)。**不要直接删 `sites/<id>/` 目录**:DB 记录还在,用原 id 重新提交会 409,还损失 scraper 与历史全文。正确姿势:
   ```sh
   cp -a sites/<id> /tmp/w2rss-backup-<id>-$(date +%s)   # ① 备份唯一副本
   curl -X DELETE http://127.0.0.1:8188/api/subscriptions/<id>  # ② 走接口删(DB 行 + 目录 rename 留痕,可回滚)
   # ③ 重新 POST /api/subscriptions 提交同 id,等生成
   # ④ 验证:curl /rss/<id> 条目正常、validate-feed.ts 通过
   # 失败则回滚:删新行、把备份目录拷回 sites/<id>/
   ```
   走接口删是安全的(目录 rename 留痕不真删、DB 级联清任务记录);直接删目录不是——没有安全的原地重建接口,重建必须走上面的备份流程。

批量与自检:

```sh
npx tsx scripts/check-queue.ts        # 长批次期间看队列,只读,判 ok/stalled/stuck
npx tsx scripts/healthcheck-all.ts   # 串行重跑全部 scraper,结果落 reports/
npx tsx scripts/validate-feed.ts <id> # 校验单站 rss.xml 合法性
```

远程只读诊断(给独立 Agent 会话/远程排障用,零依赖单文件 CLI,只发 GET):

```sh
node scripts/web2rss-cli.ts status --json                 # api/worker/队列健康 + 版本 + 观测时间
node scripts/web2rss-cli.ts sites list --json             # 站点状态/RSS/刷新信号
node scripts/web2rss-cli.ts tasks list --status failed --json
node scripts/web2rss-cli.ts alerts list --json            # 未解决告警(已脱敏)
node scripts/web2rss-cli.ts capabilities --json           # 命令/参数/限制清单
```

跨机访问走已授权隧道(`--base-url`/`--profile`),不新开公网监听;能力索引、
字段单位、诊断路径与写 Issue 示例见 **`docs/agent-ops.md`**。

## 环境变量

全部常量集中在 `src/config.ts`,env 覆盖优先级高于代码默认值。可填的变量模板见 **`.env.example`**(复制为 `.env`,不含任何凭据;`.env` 已被 `.gitignore` 忽略)。代码不自动加载 `.env`——用 systemd/shell 注入环境,或 Node **>=22.7**(高于 `engines` 下限 22.5)起 `node --env-file=.env` 启动;`pnpm start:all` 本身不读 `.env`,详见「快速开始」。只列会真正常改的:

| 变量 | 默认 | 说明 |
|---|---|---|
| `W2RSS_PORT` | 8188 | 服务端口 |
| `W2RSS_HOST` | 0.0.0.0 | 监听地址。**改 127.0.0.1 前必看下方"断流检查"** |
| `W2RSS_ALLOW_PRIVATE` | 空 | SSRF 防护显式放行开关。设 `1` 时允许订阅私网/回环/链路本地地址(本地开发/测试用);生产不应设置 |
| `W2RSS_MODEL` | qwen4-35b-a3b:latest | 生成链路模型(2026-12-08 用户指令)。核验未显式指定时回落跟随本变量;运行时渲染进模型补丁,改 env 重启 worker 即生效 |
| `OLLAMA_URL` | http://127.0.0.1:11434 | ollama 基础地址,生成(补丁 baseURL)与核验(`/api/chat`)两条链路同源。末尾 `/v1` 与斜杠会被归一化,非法 URL 在发请求前抛错 |
| `W2RSS_VERIFY_MODEL` | 空(回落 `W2RSS_MODEL`) | 核验链路模型覆盖,显式设置时优先于 `W2RSS_MODEL` |
| `W2RSS_GENERATE_TIMEOUT_MIN` | 120 | 单站生成整任务总闸(分钟) |
| `W2RSS_FULLTEXT_TIMEOUT_MIN` | 45 | 全文优化总闸(分钟) |
| `W2RSS_QC_AGENT` / `W2RSS_QC_REFRESH` / `W2RSS_QC_VERIFY` | 1 / 16 / 1 | 各轨并发上限。默认值来自主机压测,改前重测 |
| `W2RSS_AUTO_RETRY_MAX` | 2 | agent 轨失败自动重排的每站次数上限,0 = 关闭 |
| `W2RSS_AUTO_RETRY_COOLDOWN_MIN` | 30 | 自动重排冷却(分钟) |
| `W2RSS_NOTIFY_WEBHOOK` | 空 | 告警 webhook(钉钉/飞书通用 text 格式);空 = 只落库 + 首页红点 |
| `W2RSS_NOTIFY_SECRET` | 空 | 钉钉加签密钥,飞书用 keyword 时留空 |
| `W2RSS_DB_FILE` | web2rss.db | SQLite 路径。**测试必设**,指向临时库(测试由 `isolateTest()` 自动设,见「测试」节) |
| `W2RSS_SITES_DIR` | sites | 站点目录根。测试隔离用;生产不设 |
| `W2RSS_LOGS_DIR` | logs | 日志目录根。测试隔离用;生产不设 |
| `W2RSS_VERIFY_DIR` | verify | 核验结果目录根。测试隔离用;生产不设 |
| `W2RSS_META_MIRROR` | 1 | meta.json 镜像写入开关,退役流程见"已知边界" |
| `W2RSS_FEED_DROP_RATIO` / `W2RSS_FEED_DROP_MIN_ITEMS` | 0.5 / 5 | feed 骤减判据:本次 < 基线×比例 且绝对减少 ≥ 下限才告(双条件防小站波动误报) |
| `W2RSS_FEED_STALE_FACTOR` / `W2RSS_FEED_STALE_MIN_HOURS` | 4 / 24 | 长期无更新阈值 = 刷新间隔(小时)× 倍数,下限 24h;低频站阈值天然放宽,不强制停用 |

超时/心跳/WAL/日志上限这类双端常量读 `../pipeline/shared-const.json`(watchdog 与 config.ts 同源),改一处两端同变。**该文件与外部 watchdog 都不在本仓库内**:独立部署时读不到就退回 config.ts 内置默认值(服务照常起,只是与 watchdog 失去同源);完整清单见 `config.ts` 的常量区块注释。

模型与端点(2026-12-18 issue #5 收口):两条链路同源,全部经 `src/model-config.ts` 解析。生成链路每次 spawn 前按 env 把 `dsh/ollama-model.patch.tmpl` 渲染成 `runtime/model-patches/` 下的隔离补丁(内容哈希命名、原子写;并发任务配置不同互不覆盖),模型 id 取 `W2RSS_MODEL`、baseURL 取 `OLLAMA_URL` 补 `/v1`;核验链路(`scripts/verify.ts`)同一解析器,模型取 `W2RSS_VERIFY_MODEL || W2RSS_MODEL`。换主机/换模型只改 env,不改任何受 Git 管理的文件;agent.log 段头第二行带脱敏后的实际配置,排障不用翻 env。

## 安全边界

服务无鉴权。默认监听 0.0.0.0 意味着**内网任意机器可访问,且能触发 agent 任务**——会烧 token、会访问外网。仅限可信内网使用;内网不受信时先设 `W2RSS_HOST=127.0.0.1` + 反代/隧道。

**SSRF 防护(issue #29)**:提交订阅 URL 时(`POST /api/subscriptions` 与 `PATCH /api/subscriptions/:id`)会解析目标 IP,命中**私网/回环/链路本地**段(如 `127.0.0.1`、`10.x`、`192.168.x`、`169.254.169.254` 等)直接拒绝(400),防止攻击者借服务抓取内网资源并经 feed 外带。`lib/extract.ts` 的正文抓取也走同样的防护,逐跳检查重定向目标。若确需访问内网(如本地开发、测试假服务),设 `W2RSS_ALLOW_PRIVATE=1` 显式放行;生产环境不应设置。

**断流检查(改 127.0.0.1 前必看)**:先确认没有容器或局域网设备在抓 8188。本机部署里 Miniflux 容器经网桥访问宿主机(仓库外的 `reader/import-feeds.mjs` 导入脚本默认 `http://172.17.0.1:8188`)。服务一旦绑 127.0.0.1,容器立刻抓不到,表现为抓取静默断流。确认无此依赖再改,改后用 `ss -ltn | grep 8188` 核实只剩 127.0.0.1。独立部署没有这个消费方时不受影响。

agent 的写入边界是模板约束:只允许写 `sites/<id>/`。越界写其它路径属 bug,不是能力。

## 测试

默认测试集零外部依赖:不访问真实站点、不读写真实库与真实 `sites/`。统一入口:

```sh
pnpm test          # 默认测试集全集(scripts/run-tests.sh,与 CI 同源)
pnpm run typecheck # tsc --noEmit(覆盖 src 与 scripts)
```

单个测试:

```sh
npx tsx --test scripts/test-tasks.ts   # 数据层与队列
npx tsx --test scripts/test-api.ts     # api 兼容壳
npx tsx --test scripts/test-worker.ts  # 清扫/FIFO
```

每个测试文件头部 `isolateTest()`(`scripts/test-harness.ts`)在加载任何 src/ 模块**前**建一个随机临时目录,把 DB / 站点 / 日志 / 核验四类运行时目录全部指进去(`W2RSS_DB_FILE` / `W2RSS_SITES_DIR` / `W2RSS_LOGS_DIR` / `W2RSS_VERIFY_DIR`),进程退出时只删本次自建的目录;外部显式传入的路径一律不碰。生产进程不设这些变量,行为不变。`W2RSS_TMP_KEEP=1` 可保留隔离目录供排障。

CI(`.github/workflows/check.yml`)跑的 27 个测试即默认集全集(与 `scripts/run-tests.sh` 同源,含 `test-cli`)。

显式选择的集成测试(不属于默认集,不要顺手跑):

| 测试 | 副作用 | 定位 |
|---|---|---|
| `scripts/test-backfill-prod-dryrun.ts` | **只读**真实生产库与真实 sites/ 做对照断言;生产数据变化时断言可能过期,干净检出(无生产库)时失败属预期 | 显式集成测试,只读无写路径 |
| `scripts/test-12-b1.ts` | 依赖仓库外的 `pipeline/watchdog.mjs` | 干净检出跑不了 |
| `scripts/test-05g1.ts` | 真拉 worker 子进程 + 日志级别断言 | 时序敏感,不进 CI |
| `scripts/test-concurrency.ts` | 双进程并发 enqueueTask 偶发 database is locked(并发时序竞态,隔离已修但竞态未修) | 不进 CI,修竞态另立任务 |

`scripts/test-refresh.ts` 已进默认集:issue #2 把它从「真跑 gongkong 抓真实站点」重写为本地假服务全链路(临时库 + 隔离站点目录 + 127.0.0.1 假服务 + gongkong scraper 的逐行副本),零外部站点依赖。

## 文档索引

| 文档 | 回答什么问题 |
|---|---|
| `docs/web2rss-principles.md` | 内部怎么工作、常见报错怎么排、有哪些坑 |
| `docs/web2rss-design.md` | 为什么这样拆架构、关键决策与理由 |
| `docs/web2rss-spec.md` | 数据模型、任务契约、API 与运行规格(权威规则:spec 跟代码走) |
| `docs/web2rss-features.md` | 功能清单与三种视角的使用方式 |
| `docs/web2rss-ops.md` | 怎么拉起来、怎么安全重启、重启后看什么、站点故障的安全恢复 |
| `docs/agent-ops.md` | 只读诊断 CLI(Agent 远程观测):能力索引、字段单位、诊断路径、写 Issue 示例 |
| `docs/web2rss-test-plan.md` | 验收口径 |
| `docs/反爬应对手册.md` | 站点反爬升级时的应对手段 |
| `docs/archive/` | 历史快照(实施计划、外部调研、固定日期的信源清单),只作留档,不代表当前行为 |

## 已知边界

- 刷新间隔固定 720 分钟。自适应间隔(按产出台调整)推迟到固定间隔跑稳之后
- `meta.json` 镜像退役中:消费方已全部改读 DB,镜像默认仍单向刷出一个版本周期。确认稳定后设 `W2RSS_META_MIRROR=0` 重启,再跑 `npx tsx scripts/retire-meta-mirror.ts --yes` 清存量
- 数据库被 Git 忽略,全新部署的配置来源是站点配置快照:`npx tsx scripts/site-config.ts export` 导出 `sites-config.json`(可入库),新环境 `import` 恢复;运行历史与会话另做数据库备份。快照谁导、何时入库是运维约定,仓库不强制。`migrateFromMeta()` 启动时仍从目录 meta.json 补齐 DB 缺的站点(行为见 `src/db.ts` 注释)
- 半截任务与失败任务:agent 轨失败自动重排(每站 ≤2 次、冷却 30 分钟),达上限转人工(续会话或重新生成)
- 单站超时不做 per-site 配置:现有"整任务总闸 + 自动重排"已覆盖两个方向的痛点,等真实误杀案例再加
- 搜索走 LIKE 子串匹配(中文友好),FTS5 已弃用(unicode61 不分中文词)。百级站点无性能问题,扩到千级再考虑 jieba 分词
- 欠全文自动补全(backfillFulltext,worker 内每 10min 扫一轮):`status=ready` 且 rss.xml 内 `content:encoded` < 3 的站自动入队 fulltext,每站预算 ≤3 次、冷却 60min,烧满仍欠全文记 degraded 等人处置。排除项:`demo*` 前缀、`test-cat-flow`、generating/failed 站、rss.xml 缺失或读失败的站(那是 scraper 坏了,fulltext 救不回,走 maintain/换源出口);全文补齐后计数自愈复位。**这意味着 worker 可能在后台为补全启动 agent(烧 token、访问外网)**——日常 refresh 本身仍是零 token,不会调模型。判据与限流细节见 `docs/web2rss-ops.md` 第 6 节
- systemd 双 unit 方案已评估否决:watchdog 已覆盖存活监控,切换的收益/风险比不划算。未来要上另开意见书

## 下一步

- meta.json 镜像按上述流程退役,退役后 `sites/<id>/` 只剩三件套
- 自适应刷新间隔:固定间隔跑稳一个周期后再评估
- 测试隔离统一入口(issue #2)、模型与端点收口(issue #5)、start:all 端口探测与监听一致性(issue #6)在修;tasks/runs 状态矛盾已有对账巡检告警(scheduler.reconcile,启动全量 + 每 1h),存量矛盾行的清理另立意见书