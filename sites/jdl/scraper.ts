/**
 * 站点: 京东物流 jdl.com
 * 抓取分支: A —— 列表/分页走 JSON API,运行期直接 fetch,无需浏览器。
 *
 * 观察记录(bsk 真实浏览器):
 *  - 入口 https://www.jdl.com/ 首页含「新闻动态」板块,更多新闻 → https://www.jdl.com/news/list
 *  - 新闻列表由 POST https://api.jdl.com/cms/queryContentListWithPage 驱动(带分页 index/pageSize)
 *  - 列表请求 body:  [{"contentType":2,"projectCode":"100025","resCode":"100097","index":<页>,"pageSize":10}]
 *  - 列表项字段: id, contentCode, contentTitle, createTime(ms)
 *  - 详情正文由 POST https://api.jdl.com/cms/queryContentInfo 驱动,
 *    body: [{"contentType":2,"projectCode":"100025","resCode":"100097","contentCode":"<code>","id":<id>}]
 *  - 关键请求头: LOP-DN: jdwl.com (缺它会报 "Invalid Host: api.jdl.com")
 *  - 正文 URL 规律: https://www.jdl.com/news/{id}-{contentCode}
 *
 * 关注: 物流科技——仓储自动化、机器视觉分拣、物流机器人、AI/数字化 行业动态与案例
 * 丢弃: 财务/经营数据、ESG/奖项、商城、招聘、纯服务开通、台风天气提示等
 *
 * 依赖: 仅 node 内置 (global fetch)。总请求约 3(列表) + 通过条目的详情数,控制在 ~15 内,串行不打并发。
 */

const API_LIST = 'https://api.jdl.com/cms/queryContentListWithPage'
const API_INFO = 'https://api.jdl.com/cms/queryContentInfo'
const SITE = 'https://www.jdl.com'
const SOURCE = '京东物流'

// 物流科技关键词(命中任一即保留;宁缺毋滥,避免纯服务/财务/ESG/天气/招聘)
const TECH_KW = [
  '自动化', '机器人', '机器视觉', '视觉', '分拣', '无人', '无人机', '智能物流', '智慧物流',
  '智能仓', '智慧仓', '智狼', '狼族', 'AI', '人工智能', '智能体', '大模型', '数字孪生',
  '物联网', '算法', '数智化', '数字化', '智能装备', '技术',
]

// 明确排除的栏目/主题词(命中直接丢弃)
const EXCLUDE_KW = [
  '招聘', '招新', '台风', '暴雨', '天气', '满意度', '经营利润', '收入同比',
  'ESG', '碳', '脱碳', '可持续价值', '标普', 'AEO', '海关', '海关认证', '认证', '奖章', '劳动奖章', '示范案例',
  // 促销/服务发布软文标记
  '护航', '又快又省心', '系列好服务', '又好又便宜', '服务升级',
]

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

const HEADERS: Record<string, string> = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/plain, */*',
  'LOP-DN': 'jdwl.com',
  'User-Agent': UA,
  Origin: SITE,
  Referer: `${SITE}/`,
}

interface ListItem {
  id: number
  contentCode: string
  contentTitle: string
  contentAbstract?: string
  createTime: number
}

function absUrl(id: number, code: string): string {
  return `${SITE}/news/${id}-${code}`
}

// createTime(ms) → "YYYY/M/D H:mm:ss"(UTC+8,无前导零)
function fmtDate(ms: number): string | undefined {
  if (!ms) return undefined
  const d = new Date(ms + 8 * 3600 * 1000)
  return [
    d.getUTCFullYear(),
    d.getUTCMonth() + 1,
    d.getUTCDate(),
  ].join('/') +
    ' ' +
    String(d.getUTCHours()).padStart(2, '0') + ':' +
    String(d.getUTCMinutes()).padStart(2, '0') + ':' +
    String(d.getUTCSeconds()).padStart(2, '0')
}

// 粗去 HTML 标签/实体 → 纯文本
function stripHtml(html: string): string {
  return String(html || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&ldquo;/g, '“')
    .replace(/&rdquo;/g, '”')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#\d+;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

async function post(url: string, body: unknown): Promise<any> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} on ${url}`)
  return res.json()
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function fetchListPage(index: number, pageSize = 10): Promise<ListItem[]> {
  const data = await post(API_LIST, [
    { contentType: 2, projectCode: '100025', resCode: '100097', index, pageSize },
  ])
  if (data?.code !== 1 || !Array.isArray(data.data?.itemList)) {
    throw new Error(`list page ${index} failed: ${JSON.stringify(data)?.slice(0, 200)}`)
  }
  return data.data.itemList
}

async function fetchSummary(id: number, code: string): Promise<string> {
  try {
    const data = await post(API_INFO, [
      { contentType: 2, projectCode: '100025', resCode: '100097', contentCode: code, id },
    ])
    const text = stripHtml(data?.data?.content ?? '')
    return text.slice(0, 180)
  } catch {
    return ''
  }
}

function isRelevant(title: string): boolean {
  const t = String(title || '')
  if (EXCLUDE_KW.some((k) => t.includes(k))) return false
  return TECH_KW.some((k) => t.includes(k))
}

export async function main(): Promise<void> {
  const pages = [1, 2, 3]
  const seen = new Set<number>()
  const relevant: ListItem[] = []

  for (const p of pages) {
    let items: ListItem[]
    try {
      items = await fetchListPage(p)
    } catch (e) {
      process.stderr.write(`[jdl] list page ${p} error: ${(e as Error).message}\n`)
      continue
    }
    for (const it of items) {
      if (seen.has(it.id)) continue
      seen.add(it.id)
      if (isRelevant(it.contentTitle)) relevant.push(it)
    }
    await sleep(300)
  }

  const entries: Array<{ title: string; url: string; pubDate?: string; summary?: string; source?: string }> = []
  for (const it of relevant) {
    const summary = it.contentAbstract ? stripHtml(it.contentAbstract).slice(0, 180) : await fetchSummary(it.id, it.contentCode)
    entries.push({
      title: it.contentTitle,
      url: absUrl(it.id, it.contentCode),
      pubDate: fmtDate(it.createTime),
      summary: summary || undefined,
      source: SOURCE,
    })
    await sleep(200)
  }

  if (entries.length === 0) {
    process.stderr.write('[jdl] 过滤后无相关条目\n')
    process.stdout.write('[]')
    process.exit(1)
  }

  process.stdout.write(JSON.stringify(entries, null, 2))
}

main().catch((e) => {
  process.stderr.write(`[jdl] fatal: ${(e as Error).message}\n`)
  process.stdout.write('[]')
  process.exit(1)
})
