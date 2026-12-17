#!/usr/bin/env tsx
/**
 * web2rss scraper: qbitai (量子位)
 * 入口/列表页: https://www.qbitai.com/category/%e8%b5%84%e8%ae%af (「资讯」频道列表)
 *
 * 站点观察结论(2026-12-05, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - www.qbitai.com 是「量子位」官网, WordPress 7.1 + 定制主题(liangziwei)。
 *   顶部频道导航: 首页 / 资讯(category/资讯) / 智能车(category/auto) /
 *   智库(category/zhiku) / 活动(category/huodong) / MEET大会 / AIGC,
 *   页脚另有 加入我们(page_id=101 招聘页) / 寻求报道 / 商务合作 / 关于量子位。
 * - 与用户关注「人工智能媒体中视觉方向内容: 视觉大模型、模型/算法、研究与
 *   基准的行业动态、观点趋势与产品发布」最匹配的是「资讯」频道
 *   (https://www.qbitai.com/category/%e8%b5%84%e8%ae%af, cat=21): 量子位全部
 *   AI 行业深度文章的列表流, 覆盖视觉大模型/多模态、模型/算法、研究与基准
 *   (评测/榜单)、产品发布与观点趋势。逐条标签(tag)可见: DeepSeek/Claude/
 *   具身智能/3D模型/AI 3D/benchmark/基模/开源模型 等, 视觉方向命中密集。
 *   明确不用: 智能车(专版频道, 非全量资讯)、智库(专题策划)、活动
 *   (category/huodong, 活动推广)、MEET大会(会议页)、AIGC(专题页);
 *   页脚「加入我们」为招聘页, 一律不抓取。
 * - 列表页为服务端渲染(bsk snapshot 与 curl 对照一致): 静态 HTML 即含完整
 *   文章列表, 每页 25 条(每条一个 <div class="picture_text">), 无 JSON 列表
 *   API(network 面板唯一 XHR 是 admin-ajax.php 统计请求, 无列表数据)。
 *   分页: 「加载更多」按钮用 jQuery GET
 *   https://www.qbitai.com?cat=21&page=N 拉取(301 重定向到规范 URL);
 *   等效的稳定 URL 为 https://www.qbitai.com/category/%e8%b5%84%e8%ae%af?page=N
 *   (已实测 page=2 返回 25 条, 标题「资讯 – 第 2 页 – 量子位」)。
 *   另有 WordPress 原生 RSS(/feed, 仅 10 条), 覆盖面不足以替代列表页。
 * - 列表条目结构(article_list 区域内每个 <div class="picture_text">):
 *     <div class="picture"><a href="https://www.qbitai.com/2026/12/515552.html">…</a></div>
 *     <div class="text_box">
 *       <h4><a href="…">标题</a></h4>
 *       <p><p>导语/摘要</p></p>          (可能缺失)
 *       <div class="info">
 *         <span class="author"><a href="/?author=…">作者</a></span>
 *         <span class="time">5小时前 | 昨天 18:29 | 前天 12:59 | 2026-12-02</span>
 *         <div class="tags_s"><a rel="tag">标签</a> …</div>
 *       </div>
 *     </div>
 *   时间为相对/半精确格式: 「N小时前」「昨天/前天 HH:mm」可推绝对时刻;
 *   「YYYY-MM-DD」只有日期(按 00:00:00 处理, 不伪造时刻)。
 * - 相关性过滤: 用「排除词 + AI 白名单」双层过滤。排除企业招聘(博士招生/
 *   招聘/岗位…)、活动会展(SuperLink/AICon/年会/闭幕/黑客松…)、广告软文与
 *   商城(促销/秒杀/购物车…), 以及非 AI 主题健康(失眠/维D)与财经行情;
 *   排除未命中时, 标题+标签命中 AI 白名单(视觉/多模态/3D/具身/物理AI/
 *   世界模型/大模型/基模/算法/论文/benchmark/评测/发布/开源/主流公司模型
 *   名等)才保留, 宁缺毋滥。
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch + 正则解析(运行期不需要浏览器)。
 *   1) 串行 fetch 「资讯」频道列表页第 1–3 页(每页 25 条, 共 3 个请求,
 *      带常规 User-Agent, 15s 超时, 失败重试 1 次, 页间间隔 500ms);
 *   2) 正则抽取 article_list 区域内 picture_text 条目的
 *      标题/URL/摘要/时间/标签, 只收录 qbitai.com/YYYY/M/ID.html 形态链接;
 *   3) 双层相关性过滤 + 按 url 去重, 至多取最新 20 条;
 *   4) 相对时间按本机(CST)当前时刻推算为 "YYYY/M/D H:mm:ss";
 *   5) 输出 JSON 数组到 stdout: {title, url, pubDate?, summary?, source?, content?},
 *      url 为 https://www.qbitai.com/ 绝对地址。
 *
 * 原文全文(content:encoded): 仅对产出列表的「前 8 条」(不足 8 条则全量,
 *   绝不触碰第 9 条及以后)逐条串行 fetch 原文页, 由 ./content.mjs 的
 *   extractArticleText 提取 <div class="article"> 正文纯文本(块级换行/
 *   行内拼接/去噪/合并空白), 每条截断 6000 字符; 单条 15s 超时、请求间隔
 *   ≥500ms、原文请求 ≤8 个、全文抓取总耗时目标 ≤90s(超出即停, 带已有
 *   结果收尾)。提取失败(超时/非 2xx/空/过短 <200 字符)该条留空 content,
 *   不报错、不影响其它条目与整站产出。文章页同为服务端渲染(实测 200),
 *   纯 fetch 即可, 无需浏览器渲染兜底。
 *
 * 产出: ≤20 条(实测 ≥15), 满足 ≥5 条。
 * 请求预算: 3 个(列表页 3 页) + ≤8 个(前 8 条原文页) = ≤11, 小于 ~15 上限。
 */

import { extractArticleText } from './content.mjs'
// 2026-12-14 07-task 共享抓取工具库(M4 迁移试点):解码层换 lib 分层解码
// (声明 charset -> UTF-8 fatal -> GBK 回退)+ 二进制拒绝。qbitai 是 UTF-8 站,
// 解码输出与改造前逐条一致(基线 diff 验证);换 lib 是为白拿二进制拒绝与
// 分层解码的健壮性(防未来页面改声明 GBK 或混入二进制资源)。
import { decodeResponse } from '../../lib/decode.ts'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const BASE = 'https://www.qbitai.com'
const CATEGORY_PATH = '/category/%e8%b5%84%e8%ae%af' // 「资讯」频道 (cat=21)
const PAGES = [1, 2, 3] // 列表前 3 页, 每页 25 条
const MAX_ITEMS = 20 // 至多取最新 20 条
const TIMEOUT_MS = 15_000
const PAGE_DELAY_MS = 500
const FULLTEXT_COUNT = 8 // 仅前 8 条抓原文(硬约束: 绝不抓第 9 条及以后)
const FULLTEXT_BUDGET_MS = 90_000 // 全文抓取总耗时目标, 超出即停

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
      // 2026-12-14 07-task M4 迁移:列表页解码也换 lib 分层解码(与原文页同口径)
      const text = await decodeResponse(res)
      if (text) return text
    } catch {
      if (i === 0) await sleep(1000)
    }
  }
  return null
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
  summary: string
  timeRaw: string | null // "5小时前" / "昨天 18:29" / "前天 12:59" / "2026-12-02"
  tags: string[]
}

/**
 * 抓取单篇原文页并提取正文纯文本。
 * 单条 15s 超时、单次尝试(不重试, 控制全站原文请求数);
 * 超时/非 2xx/空/提取失败(过短)一律返回 null, 由调用方跳过该条 content。
 */
async function fetchArticleContent(url: string): Promise<string | null> {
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
    if (!res.ok) {
      console.error(`[qbitai] 原文页非 2xx (${res.status}): ${url}`)
      return null
    }
    // 2026-12-14 07-task M4 迁移:盲 toString('utf8') 换 lib 分层解码(声明 charset
    // 优先 -> UTF-8 fatal -> GBK 回退)。qbitai 声明 UTF-8,解码输出与改造前一致。
    const html = await decodeResponse(res)
    return extractArticleText(html)
  } catch (e) {
    console.error(`[qbitai] 原文页抓取失败: ${url} (${e instanceof Error ? e.message : String(e)})`)
    return null
  }
}

/** 解析列表页第 N 页: 只取 article_list 区域(排除右栏「热门文章」等) */
function parseListPage(html: string): ListEntry[] {
  const start = html.indexOf('class="article_list"')
  const endMark = html.indexOf('class="more_btn"')
  const endFallback = html.indexOf('class="content_right')
  const end = endMark > start ? endMark : endFallback > start ? endFallback : start + 200_000
  if (start < 0) return []
  const region = html.slice(start, end)

  const blocks = region.split(/<div class="picture_text">/).slice(1)
  const out: ListEntry[] = []
  for (const b of blocks) {
    const tm = /<h4>\s*<a href="(https:\/\/www\.qbitai\.com\/\d{4}\/\d{2}\/\d+\.html)"[^>]*>([\s\S]*?)<\/a>\s*<\/h4>/.exec(b)
    if (!tm) continue
    const sm = /<p>\s*<p>([\s\S]*?)<\/p>\s*<\/p>/.exec(b)
    const tim = /<span class="time">([^<]+)<\/span>/.exec(b)
    const tags: string[] = []
    const tagRe = /rel="tag">([^<]+)<\/a>/g
    let g: RegExpExecArray | null
    while ((g = tagRe.exec(b)) !== null) {
      const t = clean(g[1])
      if (t && !tags.includes(t)) tags.push(t)
    }
    out.push({
      title: clean(tm[2]),
      url: tm[1],
      summary: sm ? clean(sm[1]) : '',
      timeRaw: tim ? clean(tim[1]) : null,
      tags,
    })
  }
  return out
}

/** 站点相对时间 → "YYYY/M/D H:mm:ss"(尽力解析; 纯日期按 00:00:00, 不伪造时刻) */
function parseTime(raw: string | null, now: Date): string | undefined {
  if (!raw) return undefined
  const t = raw.trim()
  const pad = (x: number) => String(x).padStart(2, '0')
  const fmt = (d: Date) =>
    `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(t)
  if (m) return `${m[1]}/${Number(m[2])}/${Number(m[3])} 00:00:00`
  if ((m = /^(\d+)\s*小时前$/.exec(t))) {
    const h = Math.min(Number(m[1]), 72)
    const d = new Date(now.getTime() - h * 3_600_000)
    d.setSeconds(0, 0) // 分钟为近似, 秒未知
    return fmt(d)
  }
  if ((m = /^(昨天|前天)\s*(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(t))) {
    const dayOffset = m[1] === '昨天' ? 1 : 2
    const d = new Date(now)
    d.setDate(d.getDate() - dayOffset)
    d.setHours(Number(m[2]), Number(m[3]), m[4] !== undefined ? Number(m[4]) : 0, 0)
    return fmt(d)
  }
  return undefined
}

/** 硬性排除: 企业招聘、广告软文、产品商城、活动会展, 以及非 AI 主题(健康/财经) */
const EXCLUDE_RE =
  /(招聘|招博|博士招生|博士招收|招全奖|全奖博士|校招|社招|内推|实习|岗位|急聘|诚聘|诚聘精英|加入我们|商城|购物车|促销|优惠|秒杀|抢购|购买|扫码|下单|支付立减|广告|软文|带货|直播预告|SuperLink|AICon|大会|年会|会议|峰会|论坛|展会|展览|开幕式|开幕在即|闭幕|倒计时|报名|参会|议程|黑客松|hackathon|失眠|维D|维生素|睡眠|健康|医疗|疾病|养生|药品|股价|涨停|跌停|市值|财报|A股|美股|港股|汇率)/

/** AI/机器视觉/模型算法/研究评测/产品发布/观点 白名单(标题+标签联合判定) */
const INCLUDE_RE =
  /(视觉大模型|视觉模型|视觉能力|视觉|多模态|机器视觉|视频生成|文生视频|文生图|数字人|3D|点云|SLAM|三维重建|空间智能|具身|物理AI|机器人|世界模型|自动驾驶|自驾|智能驾驶|无人机|大模型|基模|基座模型|基础模型|端侧模型|LLM|Transformer|扩散模型|Sora|Veo|GPT|Claude|Gemini|Grok|文心|混元|Qwen|开源|算法|论文|基准|评测|benchmark|实测|榜单|登顶|训练|推理|微调|量化|蒸馏|对齐|强化学习|发布|首发|官宣|上线|落地|融资|收购|反超|OpenAI|Anthropic|DeepMind|Google|谷歌|xAI|Meta|微软|英伟达|NVIDIA|百度|阿里|腾讯|字节|华为|小米|小鹏|大疆|商汤|旷视|面壁|阶跃|智谱|月之暗面|MiniMax|Kimi|DeepSeek|豆包|通义|讯飞|科大)/

/** 双层过滤: 排除词命中即丢; 排除未命中时, 命中白名单才保留(宁缺毋滥) */
function isRelevant(e: ListEntry): boolean {
  const text = `${e.title} ${e.tags.join(' ')}`
  if (EXCLUDE_RE.test(text)) return false
  return INCLUDE_RE.test(text)
}

async function main(): Promise<void> {
  const now = new Date()
  const all: ListEntry[] = []

  for (let i = 0; i < PAGES.length; i++) {
    const p = PAGES[i]
    const url = p === 1 ? BASE + CATEGORY_PATH : `${BASE}${CATEGORY_PATH}?page=${p}`
    const html = await fetchText(url)
    if (!html) {
      console.error(`[qbitai] 列表页第 ${p} 页抓取失败: ${url}`)
      if (all.length === 0) process.exit(1)
      continue // 部分页失败可容忍, 只要有候选就用已抓到的
    }
    const entries = parseListPage(html)
    if (entries.length === 0) {
      console.error(`[qbitai] 列表页第 ${p} 页解析出 0 条, 结构可能已变化`)
      continue
    }
    console.error(`[qbitai] 第 ${p} 页: ${entries.length} 条`)
    all.push(...entries)
    if (i < PAGES.length - 1) await sleep(PAGE_DELAY_MS)
  }

  if (all.length === 0) {
    console.error('[qbitai] 所有列表页均无有效条目')
    process.exit(1)
  }

  // 按 url 去重(保持列表新→旧顺序) + 相关性过滤
  const seen = new Set<string>()
  const kept: ListEntry[] = []
  for (const e of all) {
    if (seen.has(e.url)) continue
    if (!isRelevant(e)) continue
    seen.add(e.url)
    kept.push(e)
  }

  const result: { title: string; url: string; pubDate?: string; summary?: string; source?: string; content?: string }[] = []
  const top = kept.slice(0, MAX_ITEMS)
  for (const e of top) {
    const item: { title: string; url: string; pubDate?: string; summary?: string; source?: string; content?: string } = {
      title: e.title,
      url: e.url,
    }
    const pub = parseTime(e.timeRaw, now)
    if (pub) item.pubDate = pub
    if (e.summary.length >= 8) item.summary = e.summary
    item.source = e.tags.length > 0 ? `量子位 · ${e.tags[0]}` : '量子位'
    result.push(item)
  }

  if (result.length < 5) {
    console.error(`[qbitai] 相关条目不足 (${result.length} < 5), 拒绝产出`)
    process.exit(1)
  }

  // 原文全文: 仅前 FULLTEXT_COUNT 条(不足则全量, 绝不碰第 9 条及以后)。
  // 串行 + 间隔 ≥500ms + 总预算 90s, 单条失败跳过, 绝不让整站失败。
  const ftStart = Date.now()
  const ftTargets = result.slice(0, FULLTEXT_COUNT)
  let ftOk = 0
  for (let i = 0; i < ftTargets.length; i++) {
    if (Date.now() - ftStart > FULLTEXT_BUDGET_MS) {
      console.error(`[qbitai] 全文抓取超预算(${FULLTEXT_BUDGET_MS}ms), 剩余 ${ftTargets.length - i} 条跳过`)
      break
    }
    if (i > 0) await sleep(PAGE_DELAY_MS)
    const text = await fetchArticleContent(ftTargets[i].url)
    if (text && text.replace(/\s/g, '').length >= 200) {
      ftTargets[i].content = text
      ftOk++
    } else {
      console.error(`[qbitai] 第 ${i + 1} 条正文提取失败(为空/过短), content 留空: ${ftTargets[i].url}`)
    }
  }
  console.error(`[qbitai] 全文: 前 ${ftTargets.length} 条中 ${ftOk} 条成功, 耗时 ${Math.round((Date.now() - ftStart) / 1000)}s`)

  process.stdout.write(JSON.stringify(result, null, 2) + '\n')
}

// 仅使用 Node 内置模块(fetch/Buffer 等), 无需 npm 安装第三方依赖
main().catch((e: unknown) => {
  console.error('[qbitai] 抓取异常:', e instanceof Error ? e.message : String(e))
  process.exit(1)
})
