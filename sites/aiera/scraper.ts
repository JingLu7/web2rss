#!/usr/bin/env tsx
/**
 * web2rss scraper: aiera (新智元官网)
 * 入口/列表页: https://aiera.com.cn/asi-articles.html (ASI 启示录 · 文章列表)
 *
 * 站点观察结论(2026-12-05, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - aiera.com.cn 是「新智元」官网,基于 WordPress 定制主题(wp-content/themes/blocksy-child)。
 *   顶部频道导航仅 4 个: ASI 爆点(首页) / ASI 启示录(asi-articles.html) /
 *   ASI 坐标(asi-ceping.html, 模型评测数据表) / ASI 新天地(asi-newworld.html),
 *   另有 about.html。站内无招聘频道、无产品商城、无论坛灌水区。
 * - 与用户关注「人工智能与机器视觉大模型: 视觉大模型、模型/算法的行业动态、
 *   产品发布与观点趋势」最匹配的是「ASI 启示录」文章列表
 *   (https://aiera.com.cn/asi-articles.html, 副标题 "Apocalypse · Daily In-Depth"),
 *   即新智元每天更新的 AI 行业深度文章流(分类: ASI·综合 / Research·研究 /
 *   LLM·大模型 / Chip·芯片 / Embodied·具身智能 / Agent·智能体 / Opinion·观点,
 *   覆盖视觉大模型、模型/算法行业动态、产品发布与观点趋势)。
 *   明确不用: ASI 坐标(asi-ceping.html 为模型跑分数据墙,非资讯流)、
 *   ASI 新天地(叙事展示页)、关于我们; 站点本身无招聘/商城栏目。
 * - 列表页为服务端渲染(bbk snapshot 与 curl 对照一致): 静态 HTML 即含完整
 *   文章列表(5 头条 + 35 折叠项, 共 40 条), 无分页, 无 JSON 列表 API。
 *   network 面板唯一相关 XHR 是 /wp-json/aiera/v1/interactions?ids=wp:<id>,
 *   只返回阅读/热度等统计(reads/heat/up/down), 无发布时间, 不可用于列表。
 *   列表 JS(展开/收起)仅切换 CSS class, 不拉数据; /wp-json/aiera/v1/
 *   下未发现其余 REST 路由(WordPress 后台已隐藏 API, ?rest_route 亦未启用列表接口)。
 * - 列表条目结构(每个条目一个 <a class="art[ fold]">):
 *     <a class="art" href="asi-post.html?id=126746">
 *       <span class="cat">ASI · 综合</span>
 *       <h3>标题</h3>
 *       <p>导语/摘要</p>
 *       <div class="m"><span>2026.12.05</span><span class="go">阅读全文 →</span></div>
 *     </a>
 *   日期只有精确到天(2026.12.05); 文章详情页(asi-post.html?id=)无
 *   og:release_date/article:published_time 等精确时刻 meta, 故 pubDate 只到日期。
 * - 相关性过滤: 该列表整体为 AI 行业深度资讯, 用「排除词 + AI 白名单关键词」
 *   双层过滤: 排除企业招聘(招博士/招聘/岗位…)、软文/商城(促销/购买/广告…)
 *   及明显非模型/算法/产品发布的新闻(金融行情、人事公告、纯消费硬件评测等);
 *   保留标题或分类命中 AI 关键词(大模型/视觉/多模态/具身/智能体/算法/
 *   OpenAI/Anthropic/谷歌/GPT/Claude/Gemini/算力/开源/论文 等)的条目。
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch + 正则解析(运行期不需要浏览器)。
 *   1) fetch 文章列表页(单页 40 条, 无分页);
 *   2) 正则抽取 <a class="art..."> 条目(href/cat/h3/p/日期), 只收录
 *      asi-post.html?id=<数字> 形态的站内文章链接;
 *   3) 双层相关性过滤 + 按 url 去重, 至多取最新 20 条;
 *   4) 原文全文: 仅对前 8 条(硬约束, 一条不多)串行抓原文, 输出纯文本
 *      到 content 字段; JSON API 分支走 /wp-json/wp/v2/posts/<id>
 *      (文章页由 JS 注入 content.rendered, API 即数据源), HTML 兜底
 *      分支解析 <main>/<article>/常见正文容器; 每条截断 6000 字符,
 *      <200 字符视为失败留空, 单条失败跳过不拖垮整站(见 content.mjs);
 *   5) 输出 JSON 数组到 stdout: {title, url, pubDate?, summary?, source?, content?},
 *      url 为 https://aiera.com.cn/ 绝对地址, pubDate 形如 "YYYY/M/D"
 *      (站点不提供精确时刻, 不伪造)。
 *
 * 产出: ≤20 条(实测 ≥15), 满足 ≥5 条; 前 8 条带 content 全文。
 * 请求预算: 1 个(列表页) + ≤8 个(全文, 串行间隔 ≥500ms), 带常规
 * User-Agent, 超时 15s, 列表页失败重试 1 次; 总耗时目标 ≤90s。
 */

// content.mjs 为纯 JS 辅助模块(类型声明见 content.d.mts)
import { htmlToPlainText, extractFromHtmlPage, postIdFromUrl } from './content.mjs'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const LIST_URL = 'https://aiera.com.cn/asi-articles.html'
const ORIGIN = 'https://aiera.com.cn'
const MAX_ITEMS = 20 // 至多取最新 20 条, 保持 feed 新鲜且克制
const TIMEOUT_MS = 15_000
const FULLTEXT_COUNT = 8 // 只为前 8 条抓原文全文(硬约束: 绝不碰第 9 条)
const FULLTEXT_MAX = 6000 // 每条全文截断 6000 字符
const FULLTEXT_MIN = 200 // 少于 200 字符视为提取失败, 该条留空 content

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** 仅用内置 fetch 抓取页面, 返回 UTF-8 文本; 失败返回 null(克制: 最多重试 1 次) */
async function fetchText(url: string): Promise<string | null> {
  for (let i = 0; i < 2; i++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'follow',
      })
      if (!res.ok) break // 4xx/5xx 不重试
      return Buffer.from(await res.arrayBuffer()).toString('utf8')
    } catch {
      if (i === 0) await sleep(1000)
    }
  }
  return null
}

/** 单条请求间隔(串行, ≥500ms, 避免并发轰炸目标站点) */
const REQUEST_GAP_MS = 600

/**
 * 抓取单篇文章原文全文(纯文本)。
 * 两条分支(与列表抓取同为主分支 B, 均为普通 fetch, 不需要浏览器):
 *   1) JSON API 分支: 文章页由 JS 从 /wp-json/wp/v2/posts/<id> 注入正文,
 *      直接请求该 API, 取 content.rendered(直接带全文 HTML 字段)再转纯文本;
 *   2) HTML 兜底分支: 请求文章页本身, 按 <main>/<article>/常见正文容器
 *      (id/class 含 content|article|post|text|detail|entry)提取纯文本。
 * 单条失败(超时/非 2xx/为空/过短)返回空串, 绝不让整站失败。
 */
async function fetchFullText(url: string): Promise<string> {
  // 分支 1: JSON API(正文容器由页面脚本注入, API 即数据源)
  const id = postIdFromUrl(url)
  if (id) {
    const apiUrl = `${ORIGIN}/wp-json/wp/v2/posts/${id}`
    try {
      const res = await fetch(apiUrl, {
        headers: {
          'User-Agent': UA,
          Accept: 'application/json,text/html;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          Referer: LIST_URL,
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'follow',
      })
      if (res.ok) {
        const data = (await res.json()) as { content?: { rendered?: string; protected?: boolean } }
        const rendered = String(data?.content?.rendered ?? '')
        if (!data?.content?.protected && rendered.trim().length > 0) {
          const text = htmlToPlainText(rendered, FULLTEXT_MAX)
          if (text.length >= FULLTEXT_MIN) return text
        }
      }
    } catch {
      /* 落到分支 2 */
    }
  }
  // 分支 2: 文章页 HTML 兜底
  try {
    const html = await fetchText(url)
    if (!html) return ''
    const text = extractFromHtmlPage(html, FULLTEXT_MAX)
    return text.length >= FULLTEXT_MIN ? text : ''
  } catch {
    return ''
  }
}

/** 解码常见 HTML 实体并压平空白 */
function clean(s: string): string {
  const named: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    hellip: '…', middot: '·', mdash: '—', ndash: '–', copy: '©',
    laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  }
  return s
    .replace(/&#(\d+);/g, (_, d) => {
      const c = Number(d)
      return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ''
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => {
      const c = parseInt(h, 16)
      return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : ''
    })
    .replace(/&([a-zA-Z]+);/g, (m, name) => named[name.toLowerCase()] ?? m)
    .replace(/<[^>]*>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

interface ListEntry {
  title: string
  url: string
  cat: string
  listDate: string | null // "YYYY.MM.DD"
  summary: string
}

/** 解析列表页: 只取 #secArts 文章区(排除 #videos 视频区与页面其他链接) */
function parseListPage(html: string): ListEntry[] {
  const i = html.indexOf('class="arts"')
  const j = html.indexOf('id="videos"')
  const region = i >= 0 ? html.slice(i, j > i ? j : i + 200_000) : ''
  const blocks = region.split(/<a class="art(?:\s|")/).slice(1)
  const out: ListEntry[] = []
  for (const b of blocks) {
    const hm = /\bhref="([^"]+)"[\s\S]*?<span class="cat">([^<]*)<\/span>\s*<h3>([\s\S]*?)<\/h3>[\s\S]*?<p>([\s\S]*?)<\/p>\s*<div class="m"><span>([^<]*)<\/span>/.exec(b)
    if (!hm) continue
    let url = clean(hm[1])
    if (!/^asi-post\.html\?id=\d+$/.test(url)) continue // 只收录站内文章
    url = ORIGIN + '/' + url
    const title = clean(hm[3])
    if (!title) continue
    const summary = clean(hm[4])
    const dm = /^(\d{4})[./-](\d{1,2})[./-](\d{1,2})$/.exec(clean(hm[5]))
    const listDate = dm ? `${dm[1]}.${Number(dm[2])}.${Number(dm[3])}` : null
    out.push({ title, url, cat: clean(hm[2]), listDate, summary })
  }
  return out
}

/** 硬性排除: 企业招聘、广告软文、产品商城、灌水水文 */
const EXCLUDE_RE =
  /(招聘|招博士|招收|招全奖|博士招生|博士招聘|实习|校招|社招|内推|岗位|急聘|诚聘|商城|购物车|促销|优惠|秒杀|购买|扫码(下单|支付)|点击(购买|下单)|广告|软文|赞助|带货|直播预告)/

/** AI/机器视觉/模型算法/产品发布/观点 白名单(标题+分类联合判定) */
const INCLUDE_RE =
  /(大模型|视觉|多模态|机器视觉|机器学习|深度学习|人工智能|智能体|具身|算法|AIGC|生成式|LLM|Transformer|扩散模型|世界模型|视觉大模型|OpenAI|Anthropic|DeepMind|Google|谷歌|百度|阿里|腾讯|字节|华为|昇腾|英伟达|NVIDIA|Gemini|GPT|Claude|Grok|DeepSeek|Qwen|文心|通义|混元|智谱|月之暗面|MiniMax|科大讯飞|科大|商汤|旷视|依图|地平线|大疆|算力|芯片|GPU|NPU|CUDA|机器人|自动驾驶|无人机|开源|论文|基准|评测|benchmark|SOTA|训练|推理|微调|量化|蒸馏|对齐|强化学习|RLHF|视觉Transformer|ViT|CLIP|SAM|Segment|检测|分割|姿态|点云|SLAM|三维重建|发布|首发|上线|落地|应用|融资|收购|榜单|Fellow|顶会|CVPR|ICCV|ECCV|NeurIPS|ICML|ACL|观点|趋势|预警|警告|突破|登顶|反超)/i

/** 列表日期 "YYYY.MM.DD" → "YYYY/M/D"(站无时刻信息, 不伪造时间) */
function fmtListDate(d: string): string {
  const m = /^(\d{4})[./-](\d{1,2})[./-](\d{1,2})$/.exec(d)
  if (!m) return ''
  return `${m[1]}/${Number(m[2])}/${Number(m[3])}`
}

/** 双层过滤: 排除词命中即丢; 排除未命中时, 命中白名单才保留(宁缺毋滥) */
function isRelevant(e: ListEntry): boolean {
  const text = `${e.title} ${e.cat}`
  if (EXCLUDE_RE.test(text)) return false
  return INCLUDE_RE.test(text)
}

async function main(): Promise<void> {
  const html = await fetchText(LIST_URL)
  if (!html) {
    console.error(`[aiera] 列表页抓取失败: ${LIST_URL}`)
    process.exit(1)
  }

  let entries = parseListPage(html)
  if (entries.length === 0) {
    console.error('[aiera] 列表页无有效条目, 页面结构可能已变化')
    process.exit(1)
  }

  // 按 url 去重(保持列表新→旧顺序) + 相关性过滤
  const seen = new Set<string>()
  const kept: ListEntry[] = []
  for (const e of entries) {
    if (seen.has(e.url)) continue
    if (!isRelevant(e)) continue
    seen.add(e.url)
    kept.push(e)
  }

  const result: { title: string; url: string; pubDate?: string; summary?: string; source?: string; content?: string }[] = []
  const picked = kept.slice(0, MAX_ITEMS)
  for (const e of picked) {
    const item: { title: string; url: string; pubDate?: string; summary?: string; source?: string; content?: string } = {
      title: e.title,
      url: e.url,
    }
    if (e.listDate) {
      const f = fmtListDate(e.listDate)
      if (f) item.pubDate = f
    }
    if (e.summary.length >= 10) item.summary = e.summary
    item.source = `新智元${e.cat ? ' · ' + e.cat : ''}`
    result.push(item)
  }

  // 原文全文: 仅对列表前 8 条抓原文(硬约束, 绝不碰第 9 条及以后)。
  // 串行 + 请求间隔 ≥500ms; 单条失败跳过 content, 绝不让整站失败。
  const fullTextTargets = result.slice(0, FULLTEXT_COUNT)
  let fullOk = 0
  for (let i = 0; i < fullTextTargets.length; i++) {
    if (i > 0) await sleep(REQUEST_GAP_MS)
    try {
      const text = await fetchFullText(fullTextTargets[i].url)
      if (text && text.length >= FULLTEXT_MIN) {
        fullTextTargets[i].content = text
        fullOk++
        console.error(`[aiera] 全文 ${i + 1}/${fullTextTargets.length} 成功 (${text.length} 字): ${fullTextTargets[i].title.slice(0, 30)}`)
      } else {
        console.error(`[aiera] 全文 ${i + 1}/${fullTextTargets.length} 未达标, 留空: ${fullTextTargets[i].title.slice(0, 30)}`)
      }
    } catch (err) {
      console.error(`[aiera] 全文 ${i + 1}/${fullTextTargets.length} 异常跳过: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  console.error(`[aiera] 全文抓取: ${fullOk}/${fullTextTargets.length} 条达到 ${FULLTEXT_MIN} 字`)

  if (result.length < 5) {
    console.error(`[aiera] 相关条目不足 (${result.length} < 5), 拒绝产出`)
    process.exit(1)
  }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
}

// 仅使用 Node 内置模块(fetch/Buffer 等), 无需 npm 安装第三方依赖
main().catch((e: unknown) => {
  console.error('[aiera] 抓取异常:', e instanceof Error ? e.message : String(e))
  process.exit(1)
})
