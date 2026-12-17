# 任务:为已部署站点补充原文全文(content:encoded)

站点 `{{id}}` 已有可运行的抓取脚本 `sites/{{id}}/scraper.ts`,但 RSS 条目缺少原文全文。
任务:改造该脚本,让其为**前 8 条**条目抓取原文正文,输出纯文本到条目的 `content` 字段(gen-rss.ts 会写入 RSS 标准的 `<content:encoded>` 全文字段)。

## 站点信息
- id: `{{id}}`
- 入口 URL: {{url}}
- 用户关注: {{interest}}
- 用户不关注: {{exclude}}

## 硬约束(违反即任务失败)
1. **只对列表产出中的前 8 条抓原文,一条不多**(即使总数只有 3 条也只抓 3 条)。绝不抓取第 9 条及以后。
2. 时间预算:开始执行后 **30 分钟内必须出结果**(运行约 35 分钟后会被强制杀掉)。抓不动就带着已有结果收尾,部分完成好过被杀。
3. 条目集合不变:不加不删条目,不改其它字段。

## 步骤
1. 读 `sites/{{id}}/scraper.ts` 与 `sites/{{id}}/rss.xml`,了解现有抓取分支与当前条目集。
2. 在 `scraper.ts` 中实现正文提取(与列表抓取同分支;可新建辅助模块 `sites/{{id}}/content.mjs`):
   - 取列表前 8 条,逐条 fetch 原文页(正常 User-Agent,单条 15s 超时,串行,请求间隔 ≥500ms,全站原文请求 ≤10 个,总耗时目标 ≤90s)
   - 提取为**纯文本**:
     * JSON API 分支:API 直接带 full text 字段就直接取;
     * HTML 分支:解析 `<article>` / `main` / 常见正文容器(id/class 含 content|article|post|text|detail|entry),去 nav/header/footer/aside/script/style,块级换行、行内拼接、合并空白,保留段落;
     * 禁止把整页 HTML 塞进 content。
   - 每条截断 **6000 字符**;过短(<200 字符)视为提取失败,该条留空 content,不报错。
   - 单条失败(超时/非 2xx/为空)跳过该条 content,绝不让整站失败。
3. 条目对象新增字段 `content`(字符串,可缺省)。
4. 验证(必做,**严格用下面命令,逐条执行**;注意:不要手工编辑/拼 JSON 文件,验证脚本直接从 stdout 读):
   ```
   npx tsx sites/{{id}}/scraper.ts > /tmp/ft-{{id}}.json
   node -e "const a=JSON.parse(require('fs').readFileSync('/tmp/ft-{{id}}.json','utf8'));const n=a.filter(e=>e.content&&e.content.length>=200).length;console.log(JSON.stringify({items:a.length,withContent:n}))"
   npx tsx scripts/gen-rss.ts {{id}} < /tmp/ft-{{id}}.json
   python3 -c "import xml.dom.minidom;xml.dom.minidom.parse('sites/{{id}}/rss.xml');print('XML OK')"
   grep -c 'content:encoded' sites/{{id}}/rss.xml
   ```

## 及格线
- 条目数 ≥ 原 rss.xml 条目数;XML 良构;
- **withContent ≥ 3**(前 8 条里至少 3 条抓到 ≥200 字正文)。以"前 8 条全覆盖"为目标,但 3 条即算合格——**不得为凑数去抓第 9 条以后的条目**,重试(修提取逻辑后重跑)最多 4 轮。
- 确实抓不到(反爬/结构不支持)就如实以实际数收尾。

5. 收尾:最后一行单独输出:`WEB2RSS_RESULT: ok|fail: <一句话,含 entries= 与 withContent=>`

## 约束
- 只改 `sites/{{id}}/` 内文件
- 不要启动长期服务;不要并发轰炸目标站点
- WAF 类站点(403/406):纯 fetch 拿不到原文时,允许对前 8 条改用 `chromium --headless=new --dump-dom` 渲染后提取(仅当 fetch 分支整体失败时,且总请求仍 ≤15)
- **scraper 运行期行为边界**(2026-12-11 10-task,意见书第二节):scraper 被 refresh 以 `node` 直接执行(不经 agent、无审批人),运行期**只允许 fetch http(s) 外部地址,不写文件、不起子进程**——条目 JSON 走 stdout,rss.xml 由父进程 gen-rss.ts 写。chromium 类确需子进程的站除外,且只能在 `sites/{{id}}/` 内建 profile、结束后自清理。提示词级约束,机制级兜底见 refresh 的 bwrap+permission 降权(10-task 批二)。
