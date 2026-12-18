# GitHub 同形态架构调研(2026-12-08)

> ⚠️ 历史快照(2026-12-08 调研结论,star 数/项目状态以当时为准)。只作留档,不代表当前判断。

> 任务来源:2026-12-08 晚长程任务的 8:30 检查点前置完成项——通过 browser-skill 上 GitHub 调研大型的同形态(网站 -> RSS 源工厂)架构项目。本文是调研结论,只解决"业界已有哪些形态、web2rss 能借鉴什么"。

## 调研方法

- 工具:browser-skill(bsk CLI)真实浏览器,未登录态访问 github.com/search
- 查询词:website to rss generator / firecrawl rss / agent-rss / rss-bridge / full-page-rss / rss-fetch / llm-rss-bridge
- 时间:2026-12-08 22:40 前后;结果均为当时搜索结果

## 发现:同形态项目清单

| 项目 | 形态 | 规模 | 与 web2rss 的关系 |
|---|---|---|---|
| RSS-Bridge/rss-bridge | PHP,为没有 RSS 的网站造 RSS,每站一个 bridge 类 | 9.4k star,4616 commits,活跃 | 最接近的"源工厂"同形态,但 bridge 是手写的,不是 agent 生成 |
| html2rss/html2rss | Ruby,从网站/JSON API 自动或按 CSS 选择器生成 RSS 2.0 | 172 star,816 commits,活跃 | 配置驱动(rss-configs 仓库),选择器即契约 |
| we-mp-rss(rachelos) | Python,微信公众号转 RSS/Markdown/PDF,定时更新 | 5.3k star | 单信源类型的深度垂直,定时+webhook 形态 |
| feedgrab(iBigQiang) | Python,7+ 平台(微信/XHS/X/YouTube/B站/Telegram/RSS)统一抓取归一化 | 626 star | 多平台归一化层,值得参考其 normalize 设计 |
| firecrawl/fireround | TypeScript,Firecrawl 之上的融资动态 feed(dashboard/Slack/API/MCP) | 14 star | Firecrawl 生态的下游应用 |
| mhingston/feeder | TypeScript,从 Firecrawl extraction 生成 Atom/RSS | 0 star | Firecrawl 抓取 -> RSS 的最短链路样板 |
| Syntopica(ZanebonoAlter) | Go,RSS 订阅语义归类,AI 按主题分板块 | 29 star | 消费侧的 AI 归类,与 web2rss 正交 |
| news-digest(zhangyan560) | Python,RSS + Tavily/Brave + Firecrawl + LLM 摘要,无密钥可跑 | 0 star | 与 web2rss 最像的"零成本本地"思路 |
| china-finance-rss(yuxuan-made) | Python,中文财经 RSS bridge(CLS/东财/同花顺/雪球) | 33 star | 中文站 bridge 的实例 |

## 结论

1. **"源工厂"形态成立且活跃**:RSS-Bridge 9.4k star 证明"为没有 RSS 的网站造 RSS"是真实需求;但主流实现都是**人手写 bridge/selector**,没有 agent 生成这一层。web2rss 的差异点(agent 观察站点 -> 写 scraper -> 自跑)在 GitHub 上没有同形态对手,这是定位优势。
2. **配置驱动是主流契约**:html2rss 用 rss-configs 仓库把"站点 -> 选择器"变成可版本化的配置;web2rss 的 `sites/<id>/scraper.ts` 本质等价,但 scraper 是代码不是配置——可借鉴其"配置即契约"思路,把 scraper 的观察结论(分支/选择器/栏目映射)沉淀成结构化元数据,便于维护期 agent 读取。
3. **抓取与生成分离**:fireround/feeder 把 Firecrawl(抓取)与 RSS 生成(格式化)分成两层;web2rss 的 scraper.ts + gen-rss.mjs 已经是这个形状,方向正确。
4. **定时 + webhook 是标配**:we-mp-rss 的定时更新订阅、fireround 的 Slack 推送,都印证了 v2 架构里"定时模块 + 失败通知"的必要性。
5. **没有可借鉴的"agent 生成 scraper"先例**:调研范围内未发现用 LLM agent 自动生成抓取脚本的开源项目(只有 Syntopica 等消费侧 AI)。web2rss 在这一步上是独创,没有现成模式可抄,只能自己迭代。

## 可借鉴清单(落到 v2 设计)

| 借鉴点 | 来源 | 落点 |
|---|---|---|
| 观察结论结构化沉淀 | html2rss rss-configs | scraper.ts 头部注释 -> meta 字段(分支/栏目/选择器),维护期 agent 直接读 |
| 抓取/生成两层分离 | fireround/feeder | 已是现状(scraper + gen-rss),保持 |
| 定时 + 通知标配 | we-mp-rss/fireround | v2 定时模块 + 失败通知(已设计) |
| 多平台归一化 | feedgrab | 将来扩展非网页信源(微信/X)时参考其 normalize 层 |
| 零成本本地思路 | news-digest | 与"运行期零 token"定位一致,坚持 |

## 下一步

- 把"观察结论结构化沉淀"写进 v2 spec 的 sites 表设计(scraper_meta 字段或独立表)
- 调研只覆盖 GitHub 搜索页,未深入每个项目的代码;若要深抄 html2rss 的 config 契约,需要再读其仓库源码