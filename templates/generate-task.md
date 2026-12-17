# 任务:为新网站生成抓取脚本与 RSS

你要为 web2rss 项目生成一份站点抓取脚本。工作目录是 web2rss 项目根,你只能写 `sites/{{id}}/` 目录。

## 站点信息
- id: {{id}}
- 首页/入口 URL: {{url}}
- 用户关注: {{interest}}
- 用户不关注: {{exclude}}

## 步骤

1. **观察**(用 browser-skill 技能,bsk CLI 驱动真实浏览器):
   - `bsk open "{{url}}" --scope web2rss-{{id}}` 打开站点
   - `bsk network --scope web2rss-{{id}}` 查看列表/分页是否走 XHR/JSON API
   - 需要看结构时 `bsk get-html` / `bsk snapshot`(带 @eN 引用);列表区域可用 `bsk extract`
   - 若页面是 JS 渲染(静态 HTML 为空),记录这一点
   - 找到与「{{interest}}」最匹配的栏目/频道/板块的列表页 URL;「{{exclude}}」指向的栏目一律不用
   - 观察结束执行 `bsk close --scope web2rss-{{id}}`,不要留下会话

2. **定抓取分支**(三选一,写进 scraper.ts 头部注释):
   - A. 列表/分页有 JSON API → 直接 fetch 该 API(运行期不需要浏览器)
   - B. 静态 HTML 含列表 → fetch + 正则/DOM 解析
   - C. JS 渲染 → `chromium --headless=new --dump-dom <url>` 拿渲染后 HTML 再解析(本机有 /snap/bin/chromium)

3. **写 `sites/{{id}}/scraper.ts`**:
   - 入口: `main()` 抓取列表页(如有分页可取前 1–3 页),输出 JSON 数组到 **stdout**
   - 数组元素: `{title, url, pubDate?, summary?, source?}`;pubDate 形如 `YYYY/M/D H:mm:ss`(尽力解析,解析不出可缺省);url 必须是绝对地址
   - 条目只保留与「{{interest}}」相关的(明显不相关或属于「{{exclude}}」栏目的丢弃);宁缺毋滥,至少产出 5 条
   - 只允许使用 node 内置模块(fetch/crypto/fs 等),不要 npm install
   - **请求健壮性**(2026-12-11 07-task,违反即返工):
     * 每个 fetch 必须带 `AbortSignal.timeout(15_000)`~`AbortSignal.timeout(30_000)`,**禁止裸 fetch**。Node 内置 fetch 有默认超时(undici headersTimeout/bodyTimeout 均 300s),但 bodyTimeout 是 chunk 间空闲超时——服务器每次在 300s 内滴 1 个字节就能无限拖住连接(07-task 深度研究书本机实测成立),默认值挡不住慢速响应,显式 signal 是唯一可靠约束;
     * 正文/详情抓取沿用 content.mjs 克制协议默认值:单条 15s 超时 + 串行 + 请求间隔 ≥500ms + 单条失败跳过(绝不让整站失败);
     * 反爬/限流应对见 `docs/反爬应对手册.md`(403/406/JS 挑战/429 各走什么分支);被限流时读 `Retry-After` 头退避,不硬撞。
   - **编码**(2026-12-11 07-task,违反即返工):响应按声明 charset 解码——先看响应头 `Content-Type: charset=`,缺失再看 HTML `<meta charset>`;声明缺失或非 UTF-8 时,UTF-8 fatal 试解(`new TextDecoder('utf-8',{fatal:true})`),抛错回退 GBK/GB18030;都失败才报错,**禁止盲 `toString('utf8')`**(GBK 字节流盲解产出 U+FFFD 乱码,页面照样「解析成功」,比报错更危险)。
   - **共享抓取工具库**(2026-12-14 07-task 立项,推荐优先用):解码/正文提取/限流退避已收编进 `web2rss/lib/`,新站直接 import,别重写——
     * `import { decodeResponse } from '../../lib/decode.ts'`:分层解码(声明 charset 优先 -> UTF-8 fatal -> GBK 回退),替代手写解码;
     * `import { fetchArticleText, fillTopContents } from '../../lib/extract.ts'`:正文提取 + 二进制拒绝(Content-Type/魔数判 PDF/图片,防 vatoptec/smtc 类二进制混入)+ 克制协议默认值;
     * `import { fetchWithBackoff } from '../../lib/backoff.ts'`:429/Retry-After 限流退避(读 Retry-After、最多 4 次、封顶 120s);
     * lib 是 .ts 源,scraper 用 `node --experimental-strip-types` 或 tsx 跑均可解析 `.ts` 后缀 import(已验证)。
   - 写完后必须真实运行验证:
     `npx tsx sites/{{id}}/scraper.ts | npx tsx scripts/gen-rss.ts {{id}}`
     检查: stdout 条目 ≥5;`sites/{{id}}/rss.xml` 生成且 XML 合法(可用 `python3 -c "import xml.dom.minidom;xml.dom.minidom.parse('sites/{{id}}/rss.xml')"` 验证)
   - **链接自检(必做)**: 从产出条目里抽 3 条,用 bsk 真实浏览器逐个打开,确认:
     a) 页面能打开且不是错误页/空壳(注意 SPA 站点 HTTP 200 不代表内容存在,必须看渲染结果);
     b) 页面内容与条目 title/summary 对得上;
     c) 链接是从站点真实点击/列表观察到的 URL 形态,不是自己按规律拼出来的(域名、参数格式都要与实测一致)
     任一条不满足就修正 scraper 的 URL 构造并重跑,直到通过
   - 不合格就修改脚本重跑,最多 3 轮;仍不合格就停下来如实报告

4. **收尾**:
   - rss.xml 已由 gen-rss.ts 写入 `sites/{{id}}/rss.xml`
   - 最后一行输出(单独一行,不要换行符):
     `WEB2RSS_RESULT: ok|fail: <一句话说明,含条目数或失败原因>`

## 失败形态(2026-12-11 07-task,反爬不可解/站点失效时照此执行,不自由发挥)

抓不到真实内容时(反爬拦截、域名被劫持/停放、站点下线、结构全变),**宁缺毋滥、不伪造条目**,按 mvision/semiinsights 范本输出:

- **stdout**:只输出 `[]`(空 JSON 数组,不输出半截 JSON、不输出伪造条目凑数);
- **exit code**:1(让 runner 如实标 failed,旧 rss.xml 不被冲掉);
- **stderr**:必含三段诊断——① 实测到的页面特征(标题/关键词命中数/跳转目标,证明「为什么判不可解」);② 处置结论(劫持/停放/反爬/下线,哪种);③ 建议(换源 URL、重新观察、人工接管)。
- 最后一行仍输出 `WEB2RSS_RESULT: fail: <一句话,含判定依据>`。

参考实现:`sites/mvision/scraper.ts`(域名劫持判定)、`sites/semiinsights/scraper.ts`(站点改用途判定)。

## 约束
- 只写 `sites/{{id}}/` 内的文件;不要改项目其他文件
- 不要启动任何长期服务/后台进程
- 不要执行删库、rm -rf 等破坏性命令
- 抓取要克制:总请求数控制在 ~15 个以内,带正常 User-Agent,不要并发轰炸
- **scraper 运行期行为边界**(2026-12-11 10-task,意见书第二节):scraper 被 refresh 以 `node` 直接执行(不经 agent、无审批人),运行期**只允许 fetch http(s) 外部地址,不写文件、不起子进程**——条目 JSON 走 stdout,rss.xml 由父进程 gen-rss.ts 写,scraper 自己不落盘。chromium 类确需子进程的站除外,且子进程(chromium/Xvfb)只能在 `sites/{{id}}/` 内建 profile、结束后自清理。此条是提示词级约束(防幻觉不防诱导),机制级兜底见 refresh 的 bwrap+permission 降权(10-task 批二)。
