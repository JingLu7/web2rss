#!/usr/bin/env tsx
/**
 * 站点: inovance (https://www.inovance.com/)
 * 关注: 工业自动化:汇川技术伺服/视觉/机器人控制产品发布、行业动态与落地案例
 * 排除: 广告软文、商城、招聘、灌水（及财报/党建/招聘/商城栏目）
 *
 * 抓取分支: A — 列表有 JSON API，直接 fetch（运行期不需要浏览器）
 *
 * 观察结论（bsk 真实浏览器实测, scope=web2rss-inovance, 2026-12 复验）:
 * - /portal/news 新闻中心页的四个 tab 全部走 portal-front JSON API（XHR GET，无鉴权）：
 *   - 重点新闻/最新新闻/展会活动  ← GET /portal-front/api/news/index
 *       返回 { mainNews[10], nomalNews[10], actNews[10] }（分页参数 pageNum/pageSize 被忽略，
 *       每板块固定 10 条，够用，无翻页需求）。
 *       条目字段: newsTitle / summary(可空) / pcNewsUrl(绝对地址,多为 mp.weixin.qq.com 外链或
 *       newweb.inovance.com 附件) / beginDate("YYYY-MM-DD HH:mm:ss",展会为活动开始日期)。
 *   - 新品发布 ← GET /portal-front/api/product/launch/listPage?pageNum=1&pageSize=18
 *       仅 3 张"爆品发布会"活动卡片（name/slogan/launchDate/id），无逐条文章列表；
 *       卡片跳到 SPA 详情路由 /portal/product/launch/detail/<id>（真实浏览器可打开，
 *       静态 fetch 为空壳，故仅作入口链接）。
 * - ⚠ 实测坑：该站 WAF 对 portal-front API 请求的 Accept 头敏感——
 *   Accept: text/html 会返回 406；Accept: application/json 或不带 Accept 均正常。
 *   故 fetch API 一律用 Accept: application/json，绝不发 text/html。
 * - 页面为 JS 渲染（Nuxt/Vue SPA），静态 HTML 无列表内容 —— 但列表数据全部来自上述 API，
 *   因此无需 headless，直接 fetch API（分支 A）。
 * - 排除栏目：投资者关系/加入我们/商城(EASY321·我要采购)/招聘等与自动化新闻无关，未纳入数据源。
 *
 * 相关性过滤（宁缺毋滥）:
 *   白名单关键词（命中 title+summary 任一即保留）覆盖"产品发布/行业动态/落地案例"：
 *     工博会|工业博览|破局利器|架构|首发|全球首发|标准|白皮书|行业大奖|ICA|智能制造|
 *     工业控制|全栈|数自|AMTS|工业母机|煤科|铝展|签约|VIMF|越南|爆品发布会
 *   黑名单（命中 title 即丢弃，防漏网软文/公告/财报）：
 *     经营业绩|年报|半年报|季度报|财务报告|党组织|党企|七一|价格调整|邀请函|即将亮相|
 *     抢占|演讲实录|WE CARE|储能展|携手
 *
 * 请求: 2 个（news/index + product/launch/listPage），顺序执行，正常 UA，无并发。
 * 输出: stdout 打印 JSON 数组 [{title,url,pubDate?,summary?,source?}]
 *   pubDate 形如 "YYYY/M/D H:mm:ss"（解析不出则缺省）；url 为绝对地址。
 */

const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'
const API_BASE = 'https://www.inovance.com/portal-front/api'

const KEEP = [
  '工博会', '工业博览', '破局利器', '架构', '全球首发', '首发',
  '标准', '白皮书', '行业大奖', 'ICA', '智能制造', '工业控制',
  '全栈', '数自', 'AMTS', '工业母机', '煤科', '铝展', '签约',
  'VIMF', '越南', '爆品发布会',
]
const DROP = [
  '经营业绩', '年报', '半年报', '季度报', '财务报告', '党组织', '党企', '七一',
  '价格调整', '邀请函', '即将亮相', '抢占', '演讲实录', 'WE CARE', '储能展', '携手',
]

/**
 * "YYYY-MM-DD HH:mm:ss" | "YYYY-MM-DD" → 展示用 "YYYY/M/D H:mm:ss"
 * 与排序用零填充键 "YYYY-MM-DD HH:mm:00"；解析不出返回 undefined
 */
function normDate(raw: string | null | undefined): { pub?: string; srt: string } {
  if (!raw) return { srt: '' }
  const m = String(raw).trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/)
  if (!m) return { srt: '' }
  const [, y, mo, d, hh = '0', mi = '0'] = m
  const p = (x: number) => String(x).padStart(2, '0')
  return { pub: `${+y}/${+mo}/${+d} ${+hh}:${mi}:00`, srt: `${p(+y)}-${p(+mo)}-${p(+d)} ${p(+hh)}:${mi}:00` }
}

type NewsItem = {
  newsTitle?: string | null
  summary?: string | null
  pcNewsUrl?: string | null
  appNewsUrl?: string | null
  beginDate?: string | null
  createTime?: string | null
}

type Row = {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source: string
  srt: string // 排序键（内部字段，输出前剔除）
}

function keepDecision(title: string, summary: string): boolean {
  const text = title + ' ' + summary
  if (DROP.some((k) => title.includes(k) || text.includes(k))) return false
  return KEEP.some((k) => text.includes(k))
}

async function getJson(url: string, referer: string): Promise<any> {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Referer: referer, Accept: 'application/json' },
    signal: AbortSignal.timeout(30_000),
  })
  if (!res.ok) throw new Error(`GET ${url} → HTTP ${res.status}`)
  return res.json()
}

/** 拉取纯文本（product/launch API 用）。注意: 该站 WAF 拒绝 Accept: text/html，勿改。 */
async function getText(url: string, referer: string): Promise<string> {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Referer: referer, Accept: 'application/json' },
    signal: AbortSignal.timeout(30_000),
  })
  if (!res.ok) throw new Error(`GET ${url} → HTTP ${res.status}`)
  return res.text()
}

async function main(): Promise<void> {
  const rows: Row[] = []
  const seen = new Set<string>()
  const add = (r: Row) => {
    if (!r.title || !r.url || !/^https?:\/\//.test(r.url)) return
    if (seen.has(r.url)) return
    seen.add(r.url)
    rows.push(r)
  }

  // 1) 新闻中心: 重点新闻 / 最新新闻 / 展会活动（各 10 条，无分页）
  const news: any = await getJson(`${API_BASE}/news/index`, 'https://www.inovance.com/portal/news')
  if (!news?.data) throw new Error('news/index 响应缺少 data')
  const sections: Array<[keyof any, string]> = [
    ['mainNews', '汇川技术-重点新闻'],
    ['nomalNews', '汇川技术-最新新闻'],
    ['actNews', '汇川技术-展会活动'],
  ]
  for (const [key, src] of sections) {
    const list: NewsItem[] = news.data?.[key] ?? []
    for (const it of list) {
      const title = (it.newsTitle ?? '').trim()
      if (!title) continue
      const url = it.pcNewsUrl || it.appNewsUrl
      if (!url) continue
      const summary = (it.summary ?? '').trim()
      if (!keepDecision(title, summary)) continue
      const dt = normDate(it.beginDate).pub ? normDate(it.beginDate) : normDate(it.createTime)
      add({ title, url, pubDate: dt.pub, srt: dt.srt, summary, source: src })
    }
  }

  // 2) 新品发布: 爆品发布会活动卡片（官方产品发布会，3 张）。
  //    卡片 id 为 19 位大整数，JSON.parse 会丢精度（末位四舍五入），
  //    故对原文按正则提取，保持 id 为字符串（字段序实测稳定: id,name,slogan,launchDate）。
  try {
    const raw = await getText(
      `${API_BASE}/product/launch/listPage?pageNum=1&pageSize=18`,
      'https://www.inovance.com/portal/product/launch',
    )
    const itemRe =
      /\{\s*"id":(\d+)\s*,\s*"name":"((?:[^"\\]|\\.)*)"\s*,\s*"slogan":"((?:[^"\\]|\\.)*)"\s*,\s*"launchDate":"(\d{4}-\d{2}-\d{2})"/g
    for (const m of raw.matchAll(itemRe)) {
      const [, id, name, slogan, launchDate] = m
      add({
        title: name.trim(),
        url: `https://www.inovance.com/portal/product/launch/detail/${id}`,
        pubDate: normDate(launchDate).pub,
        srt: normDate(launchDate).srt,
        summary: slogan.trim(),
        source: '汇川技术-新品发布',
      })
    }
  } catch (e) {
    console.error(`warn: product/launch 抓取失败(跳过): ${(e as Error).message}`)
  }

  // 按日期倒序（新→旧；无日期排最后）
  rows.sort((a, b) => b.srt.localeCompare(a.srt))

  // 兜底: 过滤后不足 5 条则报错退出（宁缺毋滥但不交空 feed）
  if (rows.length < 5) throw new Error(`过滤后条目不足 5 条（实际 ${rows.length}），请检查站点结构是否变化`)

  // 剔除内部字段 srt 后输出（最多 20 条）
  const out = rows
    .slice(0, 20)
    .map(({ srt, ...rest }) => rest)
  console.log(JSON.stringify(out, null, 2))
}

main().catch((e) => {
  console.error(`scraper(inovance) failed: ${(e as Error).message}`)
  process.exit(1)
})
