# web2rss（源工厂）

网站 → RSS 的转换工厂：丢一个网址 + 一句"关注什么"，产出稳定干净的 RSS feed。单机本地服务，api + worker 双进程，SQLite 单库，105 个站点目录。agent 只出现在生成期与手动维护期，日常刷新零 token（只重跑 scraper + gen-rss 脚本）。

## 结构

- `src/server.ts`：api 进程入口（Fastify，:8188），读写 DB、发 RSS、托管静态页
- `src/worker.ts`：worker 进程入口，心跳 + 队列消费 + 定时模块 + 清扫
- `src/db.ts`：SQLite 建库与幂等迁移，所有表的读写 helper
- `src/tasks.ts`：队列事实源（入队/认领/完结），任务 payload 的 TS 类型契约
- `src/runner.ts`：spawn dsh headless 跑 agent，NDJSON 事件落 agent.log
- `src/refresh.ts`：零 token 刷新（重跑 scraper.ts + gen-rss.ts）
- `src/scheduler.ts`：定时模块（到期刷新、超龄清扫、告警扫描、欠全文补数据）
- `src/config.ts`：全部超时/并发/周期常量的单一事实源，env 可覆盖
- `lib/`：抓取与解析公共库（backoff、decode、extract）
- `templates/`：agent 任务模板（generate/maintain/fulltext），`{{var}}` 渲染
- `sites/<id>/`：每站一个目录（scraper.ts / rss.xml / agent.log / meta.json），**agent 的写入边界只有这里**
- `scripts/`：运维与测试脚本（check-queue、healthcheck-all、gen-rss、web2rss-cli、test-*）
- `public/`：静态前端（add/index/preview/verify 四页），只调 HTTP
- `docs/`：设计书、规格书、功能书、运维手册、测试书；`docs/agent-ops.md` 是只读诊断 CLI 的运维手册

## 命令

- `pnpm run typecheck`：tsc 类型检查（tsconfig noEmit + strict）
- `pnpm test`：node:test 全量测试（零依赖，`npx tsx --test scripts/test-*.ts`，默认用临时库）
- `pnpm start:all`：拉起 api + worker 双进程（本地运行用，CI 不跑）
- `node scripts/web2rss-cli.ts <命令>`：只读诊断 CLI（issue #22，零依赖单文件、只发 GET；能力索引与字段语义见 `docs/agent-ops.md`）

## 测试原则（来自 docs/web2rss-test-plan.md）

- 测试守行为，不守写法：断言状态与产物，不断言内部常量、CSS 类名、私有函数。
- **长任务测试用本地假服务**（模型与付费接口都由本地假服务回答），**不访问外部站点**。
- 每个迁移在空库副本上跑一遍，验证幂等（跑两次结果一致）。
- 测试必须能在干净检出下通过：默认用临时库/临时目录，不依赖真实站点、不依赖本机正在跑的服务。

## 审查要点

审查这个项目的改动时，重点看：

1. **架构改动需人工审核（红线）**：双进程职责边界（api 只读写 DB/发 RSS，worker 只消费队列/跑定时）、`sites/<id>/` 的 agent 写入边界、`src/config.ts` 常量单一事实源、DB schema 与迁移策略——这些动了属于架构改动，**必须开卡等人审核，不能自动合并**。
2. **测试隔离（红线）**：测试不得访问外部站点、不得清理/改写真实库或真实 sites/ 目录。新增测试要用临时库 + 本地假服务；**真实联网抓取只能是显式选择的集成测试**（用复制的站点与预置测试库），默认测试集必须零外部依赖。`scripts/test-refresh.ts`、`scripts/test-backfill-fulltext.ts` 这类碰真实站点的，不能进默认测试集。
3. **存储迁移幂等**：db.ts 的 schema 变更必须带幂等迁移（跑两次结果一致），不能假设库是新的；迁移要在空库副本上验证。
4. **队列并发正确性**：tasks 表的认领/完结不能双领（两个 worker 并发 claim 同一任务恰有一个拿到）；singleton 语义（同站不重复入队）要有测试。
5. **RSS 产出原子性**：rss.xml 的写入要校验通过后原子替换（写临时文件再 rename），避免读取接口读到半份文件；CDATA 等特殊字符要正确转义。
6. **零 token 刷新不被破坏**：refresh 任务只重跑 scraper + gen-rss，不得引入 dsh spawn；改动 runner/refresh 要确认这条边界还在。
7. **不动 sites/ 下的真实产物**：除非任务明确要改某个站点的 scraper/配置，否则不碰 sites/<id>/ 的 rss.xml、meta.json、agent.log（那是生产产物与 agent 运行记录）。

## 红线（必须开卡等人，不要自己决定）

- **架构改动**：双进程职责、agent 写入边界、config 常量体系、DB schema 与迁移策略、新增/删除进程或模块
- **删数据 / 改生产**：删除或改写真实站点数据、真实 rss.xml、正式库；轮换密钥、改服务配置
- **对外提交**：给仓库以外的人发消息、真实访问外部网站（抓真实站点属于此类，除非是显式集成测试且用复制数据）
- **花钱 / 改产品方向**：调用付费 API、改变项目定位

红线之外的判断（功能实现、bug 修复、测试补充、文档修订、命名、范围取舍）自己定，并在执行日志留痕「决定：XXX，理由：XXX」。