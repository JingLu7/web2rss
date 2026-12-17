# 任务:维护已部署的站点抓取脚本

站点 `{{id}}` 的抓取脚本 `sites/{{id}}/scraper.ts` 目前不可用或数据陈旧,请修复。

## 站点信息
- id: {{id}}
- 入口 URL: {{url}}
- 关注: {{interest}}
- 不关注: {{exclude}}

## 步骤

1. 先读 `sites/{{id}}/agent.log`(若有)了解上次结果;读现有 `sites/{{id}}/scraper.ts`。站点元信息已迁到 SQLite `web2rss.db` 的 `sites` 表(字段:slug/url/interest/exclude/status/title/notes),可用 `node -e "const{DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('web2rss.db',{readOnly:true});console.log(d.prepare('SELECT * FROM sites WHERE slug=?').get('{{id}}'))"` 查看。
2. 运行 `npx tsx sites/{{id}}/scraper.ts`(不带管道)看当前失败模式(网络错误/解析不到条目/反爬页)。
3. 用 browser-skill 重新观察站点(与生成任务相同的三分支策略:JSON API → 静态 DOM → headless 渲染),scope 用 `web2rss-{{id}}`,结束 `bsk close --scope web2rss-{{id}}`。
4. 修改 `sites/{{id}}/scraper.ts` 修复(保持输出契约不变:stdout JSON 数组 `{title,url,pubDate?,summary?,source?}`)。
   - **请求健壮性**(2026-12-11 07-task,违反即返工):每个 fetch 必须带 `AbortSignal.timeout(15_000)`~`AbortSignal.timeout(30_000)`,**禁止裸 fetch**。Node 内置 fetch 有默认超时(undici headersTimeout/bodyTimeout 均 300s),但 bodyTimeout 是 chunk 间空闲超时——服务器每次在 300s 内滴 1 个字节就能无限拖住连接(07-task 深度研究书本机实测成立),显式 signal 是唯一可靠约束;正文/详情抓取沿用克制协议默认值(单条 15s 超时 + 串行 + 间隔 ≥500ms + 单条失败跳过);反爬/限流应对见 `docs/反爬应对手册.md`。
   - **编码**(2026-12-11 07-task):响应按声明 charset 解码(响应头 `Content-Type: charset=` -> HTML `<meta charset>`),声明缺失或非 UTF-8 时 UTF-8 fatal 试解(`new TextDecoder('utf-8',{fatal:true})`)、抛错回退 GBK/GB18030,都失败才报错,**禁止盲 `toString('utf8')`**(GBK 字节流盲解产出 U+FFFD 乱码且不报错)。
   - **结构变化优先保留能解析的部分**(2026-12-11 07-task M7):站点改版导致列表页结构变化时,修复以「恢复可用」为先——能解析的栏目/字段先保住(哪怕条目数减少),不要为了凑数重写整个解析;只有列表页完全不可解析时才考虑换分支(JSON API/headless)或按失败形态收尾。
   - **共享抓取工具库**(2026-12-14 07-task 立项,修复时优先用):解码/正文提取/限流退避已收编进 `web2rss/lib/`——`decodeResponse`(分层解码)、`fetchArticleText`/`fillTopContents`(正文提取+二进制拒绝)、`fetchWithBackoff`(429/Retry-After 退避)。修解码/正文/限流问题时先 import lib,别手写;lib 是 .ts 源,`.ts` 后缀 import 在 tsx 与 `node --experimental-strip-types` 下均可解析。
5. 验证:`npx tsx sites/{{id}}/scraper.ts | npx tsx scripts/gen-rss.ts {{id}}`,条目 ≥5 且 XML 合法。
6. 最后一行单独输出:`WEB2RSS_RESULT: ok|fail: <一句话说明>`

## 失败形态(2026-12-11 07-task,反爬不可解/站点失效时照此执行,不自由发挥)

修不好、抓不到真实内容时(反爬拦截、域名被劫持/停放、站点下线、结构全变),**宁缺毋滥、不伪造条目**,按 mvision/semiinsights 范本输出:

- **stdout**:只输出 `[]`(空 JSON 数组,不输出半截 JSON、不输出伪造条目凑数);
- **exit code**:1(让 runner 如实标 failed,旧 rss.xml 不被冲掉);
- **stderr**:必含三段诊断——① 实测到的页面特征(标题/关键词命中数/跳转目标,证明「为什么判不可解」);② 处置结论(劫持/停放/反爬/下线,哪种);③ 建议(换源 URL、重新观察、人工接管)。
- 最后一行仍输出 `WEB2RSS_RESULT: fail: <一句话,含判定依据>`。

参考实现:`sites/mvision/scraper.ts`(域名劫持判定)、`sites/semiinsights/scraper.ts`(站点改用途判定)。

## 约束
- 只写 `sites/{{id}}/` 内文件
- 请求克制(~15 个以内),正常 User-Agent
- 不启动长期服务;不改项目其他文件
- **scraper 运行期行为边界**(2026-12-11 10-task,意见书第二节):scraper 被 refresh 以 `node` 直接执行(不经 agent、无审批人),运行期**只允许 fetch http(s) 外部地址,不写文件、不起子进程**——条目 JSON 走 stdout,rss.xml 由父进程 gen-rss.ts 写。chromium 类确需子进程的站除外,且只能在 `sites/{{id}}/` 内建 profile、结束后自清理。提示词级约束,机制级兜底见 refresh 的 bwrap+permission 降权(10-task 批二)。
