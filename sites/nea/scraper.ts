#!/usr/bin/env tsx
/**
 * web2rss scraper: nea (https://www.nea.gov.cn/)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - 首页(index.htm)是服务端渲染静态 HTML(bsk snapshot/get-html 均可见完整栏目)。
 * - 但所有列表页(能源要闻/最新文件/通知/解读/网上公示及调查)是"薄壳"页面:
 *   静态 HTML 只有 ~3.5KB 的 Vue 模板 + 数据源 id(`data="datasource:<32位hex>"`
 *   `datatype="ds"`),列表内容由 XHW 框架(2015nyj/xinban/js/nyjcb_dw_es5_2023.js)
 *   在 window.onload 时经 XHR 注入。bsk network 可见框架 JS,无其它 JSON API。
 * - XHR 端点(由该 JS 源码反推:sourceUrl = "./" + preview + datasourceId + ".json",
 *   相对列表页自身目录):`<列表页目录>/ds_<datasourceId>.json`,响应为
 *   {categoryName, listUrl, datasource: [item, ...]}。
 *   单个 JSON 含该栏目几乎全部历史(数百~1000 条,按发布时间倒序),
 *   站点分页(pageSize:25)是客户端对该数组切片,服务端无独立分页参数;
 *   故取 JSON 头部 N 条即等价于"列表前 1~3 页"。
 * - item 字段结构(已抽样验证):
 *   title(纯文本或 <a> 标记混排,可能带换行/引号)、publishUrl(绝对 http:// 或
 *   相对 "../YYYYMMDD/<id>/c.html")、publishTime("YYYY-MM-DD HH:mm:ss",北京时间)、
 *   summary、keywords(逗号分隔标签)、sourceText(原发媒体,如新华网/人民日报/国家能源局)、
 *   contentType(Link/MultiMedia/...)。
 * - 用户关注「能源与新能源领域政策:新能源、光伏、储能、电动化行业政策、动态与标准」
 *   对应的栏目(列表页 → ds 数据源,均在列表页 HTML 的 data 属性确认):
 *     能源要闻        /xwzx/nyyw.htm            ds_8839d76f7cb542ca8cbaab7122cc9b83
 *     政策-最新文件   /policy/zxwj.htm          ds_40d365c13659452aa06cdb7268d6192e
 *     政策-通知       /policy/tz.htm            ds_7290c82b05cc4d49be4971ade193edfc
 *     政策-解读       /policy/jd.htm            ds_694d98bc00ff4b8aa78ee2782c27acba
 *     网上公示及调查  /hudong/gongshi/index.htm ds_7b502c5ac9484fc587dbbafd8719b6df
 *     (每页另有一个 n=10 的"首页挂件"数据源,已剔除,只取全量数据源)
 *   明确不用:时政要闻(politics/,系 news.cn 时政要闻链接,非能源政策)、局领导/人事、
 *   网民留言、纪检举报、招标投标投诉渠道、各在线办事平台(注册/审批系统)——
 *   均非"政策/动态/标准"内容。
 *
 * 抓取分支: A. 列表有 JSON API → 直接 fetch `ds_*.json`(运行期不需要浏览器)。
 *   1) 串行 fetch 5 个 JSON(每栏目一个),各取最新 30 条;
 *   2) 规范化:剥标题标签/实体、publishUrl 解析为 https 绝对地址、
 *      publishTime 转 "YYYY/M/D H:mm:ss";
 *   3) 过滤:标题命中「人事任免/广告/商城/招聘」类直接丢弃;
 *      标题+keywords+summary 未命中能源/新能源领域关键词(新能源、光伏、风电、
 *      储能、电动化、电力、绿电、标准、政策类公文词等)的丢弃(宁缺毋滥);
 *   4) 按 url 去重,按发布时间倒序,封顶 40 条,输出 JSON 数组到 stdout。
 *
 * 产出: 10~40 条,pubDate 精确到秒(官方 JSON 自带),url 绝对地址。
 * 请求预算: 5 个 JSON,串行,正常 User-Agent,栏目间隔 400ms。
 */

type Entry = {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
}

type RawItem = {
  title?: string
  publishUrl?: string
  publishTime?: string
  summary?: string
  keywords?: string
  sourceText?: string
}

interface Channel {
  name: string
  /** 列表页所在目录,publishUrl 相对路径按它解析 */
  base: string
  json: string
}

const CHANNELS: Channel[] = [
  {
    name: '能源要闻',
    base: 'https://www.nea.gov.cn/xwzx/',
    json: 'https://www.nea.gov.cn/xwzx/ds_8839d76f7cb542ca8cbaab7122cc9b83.json',
  },
  {
    name: '政策-最新文件',
    base: 'https://www.nea.gov.cn/policy/',
    json: 'https://www.nea.gov.cn/policy/ds_40d365c13659452aa06cdb7268d6192e.json',
  },
  {
    name: '政策-通知',
    base: 'https://www.nea.gov.cn/policy/',
    json: 'https://www.nea.gov.cn/policy/ds_7290c82b05cc4d49be4971ade193edfc.json',
  },
  {
    name: '政策-解读',
    base: 'https://www.nea.gov.cn/policy/',
    json: 'https://www.nea.gov.cn/policy/ds_694d98bc00ff4b8aa78ee2782c27acba.json',
  },
  {
    name: '网上公示及调查',
    base: 'https://www.nea.gov.cn/hudong/gongshi/',
    json: 'https://www.nea.gov.cn/hudong/gongshi/ds_7b502c5ac9484fc587dbbafd8719b6df.json',
  },
]

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const TIMEOUT_MS = 20_000
const PER_CHANNEL_LIMIT = 30 // 每栏目取最新 N 条(≈列表前 1~3 页)
const FINAL_LIMIT = 40 // 合并后输出上限

/** 关注域关键词(能源与新能源:新能源/光伏/风电/储能/电动化/电力/标准/政策公文) */
const DOMAIN_RE =
  /新能源|光伏|太阳能|风电|绿电|绿证|可再生|储能|氢能|生物质|地热|充电|换电|车网|电动汽车|电动|虚拟电厂|电力市场|电力|电网|配电|售电|分布式|微电网|核电|水电|火电|油气|油气管|煤炭|能源|供电|供电企业|能效|节能|碳达峰|碳中和|低碳|非化石|新型电力系统|保供|智能化|数字化|人工智能|标准|规范|实施细则|统计监测|招标/

/** 明确排除:人事任免、广告软文、商城、招聘、灌水(标题命中即丢) */
const EXCLUDE_RE =
  /任免|任命|任职|免职|人事|干部|招录|招聘|广告|商城|招租|促销|吃空饷|征订|订阅/

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** 内置 fetch,重试 1 次(仅网络错误;4xx/5xx 不重试),返回解析后的 JSON 或 null */
async function fetchJson(url: string): Promise<unknown | null> {
  for (let i = 0; i < 2; i++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          Accept: 'application/json, text/plain;q=0.9, */*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'follow',
      })
      if (!res.ok) break
      return (await res.json()) as unknown
    } catch {
      if (i + 1 < 2) await sleep(1000)
    }
  }
  return null
}

const decodeEntities = (s: string): string =>
  s
    .replace(/&#(\d+);/g, (_, d) => {
      const c = Number(d)
      return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ''
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => {
      const c = parseInt(h, 16)
      return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ''
    })
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')

/** 剥标签 + 解码实体 + 压缩空白(官方数据里 title 可能混 <a> 标记与换行) */
const stripHtml = (s: string): string =>
  decodeEntities(s).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()

/** "YYYY-MM-DD HH:mm:ss"(北京时间)→ "YYYY/M/D H:mm:ss";解析不出返回 undefined */
function normalizeTime(t: string | undefined): string | undefined {
  if (!t) return undefined
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/.exec(t.trim())
  if (!m) return undefined
  const [full, y, mo, d, h, mi, s] = m
  const Y = Number(y), MO = Number(mo), D = Number(d), H = Number(h), MI = Number(mi), S = Number(s ?? 0)
  if (Y < 2000 || Y > 2100 || MO < 1 || MO > 12 || D < 1 || D > 31 || H > 23 || MI > 59 || S > 59) return undefined
  void full
  const pad = (x: number) => String(x).padStart(2, '0')
  return `${Y}/${MO}/${D} ${H}:${pad(MI)}:${pad(S)}`
}

/** publishUrl(绝对或相对)→ https 绝对地址;解析失败返回空串 */
function resolveUrl(u: string | undefined, base: string): string {
  if (!u) return ''
  const t = u.trim()
  if (!/^https?:\/\//i.test(t) && !t.startsWith('../') && !t.startsWith('./')) return ''
  try {
    return new URL(t, base).toString().replace(/^http:\/\//, 'https://')
  } catch {
    return ''
  }
}

/** 摘要:去标签/两端引号,过短则缺省(官方数据 summary 常为单句或带 " 包裹) */
function cleanSummary(s: string | undefined): string | undefined {
  if (!s) return undefined
  let t = stripHtml(s)
  // 去掉首尾配对的引号("…"/“…”)
  if (t.length >= 2) {
    const pairs: Array<[string, string]> = [
      ['"', '"'],
      ['“', '”'],
      ['「', '」'],
    ]
    for (const [a, b] of pairs) {
      if (t.startsWith(a) && t.endsWith(b) && t.length >= 2) {
        t = t.slice(1, -1).trim()
        break
      }
    }
  }
  if (t.length < 15) return undefined
  return t.slice(0, 300)
}

function normalizeItem(it: RawItem, ch: Channel): Entry | null {
  const title = stripHtml(it.title ?? '')
  const url = resolveUrl(it.publishUrl, ch.base)
  if (!title || !url || !/^https:\/\/www\.nea\.gov\.cn\//.test(url)) return null
  const e: Entry = { title, url }
  const pub = normalizeTime(it.publishTime)
  if (pub) e.pubDate = pub
  const summary = cleanSummary(it.summary)
  if (summary) e.summary = summary
  const source = stripHtml(it.sourceText ?? '')
  if (source && source !== '国家能源局') e.source = source
  return e
}

async function main(): Promise<void> {
  const candidates: Array<{ e: Entry; ts: string }> = []
  for (const ch of CHANNELS) {
    const data = await fetchJson(ch.json)
    const ds = (data as { datasource?: unknown } | null)?.datasource
    if (!Array.isArray(ds)) {
      console.error(`[nea] 栏目 ${ch.name} 无 datasource 数组: ${ch.json}`)
      continue
    }
    const items = ds as RawItem[]
    let kept = 0
    for (const it of items.slice(0, PER_CHANNEL_LIMIT)) {
      const e = normalizeItem(it, ch)
      if (!e) continue
      // 排除:人事任免/广告/商城/招聘(标题)
      if (EXCLUDE_RE.test(e.title)) continue
      // 保留:标题+keywords+summary 命中能源/新能源领域关键词
      const text = `${e.title} ${it.keywords ?? ''} ${it.summary ?? ''}`
      if (!DOMAIN_RE.test(text)) continue
      candidates.push({ e, ts: it.publishTime ?? '' })
      kept++
    }
    console.error(`[nea] ${ch.name}: ${(ds as unknown[]).length} 条,取前 ${PER_CHANNEL_LIMIT},保留 ${kept}`)
    await sleep(400) // 轻量限速,克制请求
  }

  // 按时间倒序(publishTime 为 YYYY-MM-DD HH:mm:ss,字符串序即时间序),url 去重
  candidates.sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0))
  const seen = new Set<string>()
  const result: Entry[] = []
  for (const { e } of candidates) {
    if (seen.has(e.url)) continue
    seen.add(e.url)
    result.push(e)
    if (result.length >= FINAL_LIMIT) break
  }

  if (result.length < 5) {
    console.error(`[nea] 有效条目不足 (${result.length} < 5),拒绝产出`)
    process.exit(1)
  }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
}

// 仅使用 Node 内置 fetch,无第三方依赖
main().catch((e: unknown) => {
  console.error('[nea] 抓取异常:', e instanceof Error ? e.message : String(e))
  process.exit(1)
})
