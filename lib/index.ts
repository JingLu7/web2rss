/**
 * web2rss 共享抓取工具库入口(2026-12-14 07-task,本人拍板立项)。
 *
 * 四模块:
 *   - decode:分层解码(声明 charset -> UTF-8 fatal -> GBK 回退),治 charset 盲解;
 *   - extract:正文提取 + 二进制拒绝(Content-Type/魔数),治 vatoptec/smtc 类二进制混入;
 *   - backoff:429/Retry-After 限流退避(抽自 github),被限流的标准应对;
 *   - cdata:CDATA 无损分段编解码 + 发布前校验(issue #7:正文含 ]]> 不再截断,
 *     写端 gen-rss 与读端合并/校验共用一份实现)。
 *
 * 站点 scraper.ts/content.mjs 迁移时 import 本库;agent 写入边界仍在 sites/<id>/,
 * lib/ 由人工维护(执行书 M4/H2 拍板:lib/ 由人工建、模板引导 import)。
 *
 * feedcheck(2026-12-18 issue #8):feed 确定性检查与统计,消费方是刷新链路
 * (refresh/gen-rss/scheduler/validate-feed),不进本入口——站点 scraper 用不到,
 * 避免误导 scraper 作者把发布侧检查当抓取侧工具。直接 import lib/feedcheck.ts。
 */
export * from './decode.ts'
export * from './extract.ts'
export * from './backoff.ts'
export * from './cdata.ts'
