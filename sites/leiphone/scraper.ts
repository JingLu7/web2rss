#!/usr/bin/env tsx
/**
 * web2rss scraper: leiphone (雷峰网)
 * 入口/列表页:
 *   https://www.leiphone.com/category/ai      (「人工智能」频道, 共 500+ 页)
 *   https://www.leiphone.com/category/robot   (「机器人」频道, AIoT 子频道)
 *   各取前 2 页, 分页形如 /category/ai/page/N。
 *
 * 站点观察结论(2026-12-05, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - www.leiphone.com 为「雷峰网」(深圳英鹏信息技术)官方站, 栏目导航:
 *   业界 / 人工智能(含 人工智能开发者 category/yanxishe、
 *   人工智能学术 category/academic 子页签) / 智能驾驶 / 数智化 / 金融科技 /
 *   医疗科技 / 芯片 / 政企安全 / 智慧城市 / 行业云 / 工业互联网 / AIoT
 *   (含 机器人 category/robot 子页签) 等。
 *   AI 频道页的「全部」页签已聚合 人工智能/开发者/学术 三类的最新文章流,
 *   是覆盖「视觉大模型、机器人视觉引导、机器视觉落地案例」的主力。
 *   明确不用: 雷峰早报(资讯摘要栏目, 灌水向)、专题页(special, 活动/
 *   推广向)、GAIR 大会页(会议推广)、爱搞机(外部站)、活动中心/公开课。
 * - 列表为服务端渲染(bsk snapshot 与 curl 静态 HTML 完全一致):
 *   静态 HTML 即含完整 16 条文章列表, 无 JSON 列表 API
 *   (network 面板唯一 XHR 是 home.leiphone.com/main/isLoginJson 登录检查,
 *   与列表无关) → 运行期不需要浏览器。
 * - 列表条目结构(.lph-pageList .list ul.clr 内每个 <li>):
 *     <div class="box">
 *       <div class="img">
 *         <a href="…/category/ai" class='sort rgzn'>人工智能</a>   (栏目角标)
 *         <a href="https://www.leiphone.com/category/ai/XXXX.html">…<img>…</a>
 *       </div>
 *       <div class="word">
 *         <h3><a href="同上" target="_blank" title="标题">标题</a></h3>
 *         <div class="des">导语/摘要</div>
 *         <div class="msg clr">
 *           <a class="aut">作者</a>
 *           <div class="time">昨天 11:30 | 12月02日 18:23 | 11月30日 18:58</div>
 *           <div class="tags"><a … /tag/…>标签</a>…</div>
 *         </div>
 *       </div>
 *     </div>
 *   时间格式: 「昨天/前天 HH:mm」(相对, 按北京时间当前时刻推算) 与
 *   「M月D日 HH:mm」(无年份, 按当前年份, 若比当前晚 3 天以上则减一年)。
 * - 页面顶部 .lph-slider / .list-topPush 是运营位图(链接为
 *   /banner/homepageUrl/id/N), 与文章无关, 解析时排除; 右侧 每周精选/
 *   热门文章(.justTxt) 为重复条目, 按 url 去重即可。
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch + 正则解析(运行期不需要浏览器)。
 *   1) 串行 fetch 4 个列表页: /category/ai 与 /category/robot 各前 2 页
 *      (每页 16 条, 共 4 个请求, 带常规 User-Agent, 15s 超时, 失败重试 1 次,
 *      页间间隔 500ms);
 *   2) 正则抽取 .lph-pageList 区域内每个 <li> 的 标题/URL/摘要/时间/标签;
 *   3) 相关性过滤: 先排除(招聘/软文广告/商城/早报摘要/纯生成式
 *      生图生视频内容), 再要求 标题+标签+摘要 命中「机器视觉/
 *      机器人视觉/视觉大模型」强信号白名单(视觉/具身/机器人/
 *      世界模型/3D 感知/激光雷达/视频理解/机械臂抓取/物理AI 等),
 *      宁缺毋滥;
 *   4) 按 url 去重, 按日期倒序取至多 15 条;
 *   5) 相对/无年份时间统一换算为北京时间 "YYYY/M/D H:mm:ss";
 *   6) 输出 JSON 数组到 stdout: {title, url, pubDate?, summary?, source?},
 *      url 为 https://www.leiphone.com/ 绝对地址。
 *
 * 产出: ≤15 条(实测 ≥8), 满足 ≥5 条。
 * 请求预算: 4 个列表页 + ≤8 个原文页, 远小于 ~15 上限。
 *
 * 原文全文(content:encoded): 仅对产出列表的「前 8 条」(不足 8 条则全量,
 *   绝不触碰第 9 条及以后)逐条串行 fetch 原文页, 由 ./content.mjs 的
 *   extractArticleText 提取 <div class="article-left"> 正文纯文本(截到
 *   「相关文章」/ article-right 结束标记, 块级换行/行内拼接/实体解码,
 *   截断 6000 字符), 写入条目 content 字段(gen-rss.ts 写入 <content:encoded>)。
 *   单条 15s 超时、单次尝试(不重试, 控制全站原文请求数 ≤8), 页间间隔
 *   500ms, 总预算 90s; 提取失败(超时/非 2xx/空/过短 <200 字符)该条留空
 *   content, 单条失败绝不让整站失败(带已有结果收尾)。
 */

import { extractArticleText } from './content.mjs'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const LISTS = [
  'https://www.leiphone.com/category/ai',
  'https://www.leiphone.com/category/ai/page/2',
  'https://www.leiphone.com/category/robot',
  'https://www.leiphone.com/category/robot/page/2',
]
const MAX_ITEMS = 15 // 至多取最新 15 条
const FULLTEXT_COUNT = 8 // 原文全文仅抓产出列表前 8 条(绝不碰第 9 条及以后)
const FULLTEXT_BUDGET_MS = 90_000 // 全文抓取总预算 90s
const TIMEOUT_MS = 15_000
const PAGE_DELAY_MS = 500
const BASE = 'https://www.leiphone.com'
const SOURCE = '雷峰网'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** 仅用内置 fetch 抓取页面, 返回 UTF-8 文本; 失败返回 null(克制: 最多重试 1 次) */
async function fetchText(url: string): Promise<string | null> {
  for (let i = 0; i < 2; i++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9',
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'follow',
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return await res.text()
    } catch {
      if (i === 1) return null
      await sleep(1000)
    }
  }
  return null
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
        'Accept-Language': 'zh-CN,zh;q=0.9',
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: 'follow',
    })
    if (!res.ok) {
      process.stderr.write(`[leiphone] 原文页非 2xx (${res.status}): ${url}\n`)
      return null
    }
    const html = await res.text() // 站点声明 UTF-8(Content-Type: text/html; charset=UTF-8)
    return extractArticleText(html)
  } catch (e) {
    process.stderr.write(
      `[leiphone] 原文页抓取失败: ${url} (${e instanceof Error ? e.message : String(e)})\n`,
    )
    return null
  }
}

/** 当前北京时间的"墙上时间"字段(与本机时区无关) */
function beijingNow() {
  const d = new Date(Date.now() + 8 * 3600 * 1000)
  return {
    y: d.getUTCFullYear(),
    m: d.getUTCMonth() + 1,
    d: d.getUTCDate(),
    h: d.getUTCHours(),
    min: d.getUTCMinutes(),
    ms: d.getTime(), // 即 Date.now()+8h, 用于与北京时间候选比较
  }
}

const pad2 = (n: number) => String(n).padStart(2, '0')

/**
 * 解析 leiphone 列表时间: "昨天 11:30" / "前天 09:12" / "12月02日 18:23"。
 * 返回 "YYYY/M/D H:mm:ss" (北京时间), 解析失败返回 null。
 */
function parseTime(raw: string, now: ReturnType<typeof beijingNow>): string | null {
  let s = raw.replace(/\u00a0/g, ' ').trim()
  let hm: RegExpMatchArray | null = s.match(/(\d{1,2}):(\d{2})$/)
  if (!hm) return null
  const H = +hm[1]
  const M = +hm[2]
  if (H > 23 || M > 59) return null
  s = s.slice(0, s.length - hm[0].length).trim()

  let y = now.y
  let mo: number
  let day: number
  if (s === '昨天') {
    const d = new Date(now.ms - 86_400_000)
    y = d.getUTCFullYear(); mo = d.getUTCMonth() + 1; day = d.getUTCDate()
  } else if (s === '前天') {
    const d = new Date(now.ms - 2 * 86_400_000)
    y = d.getUTCFullYear(); mo = d.getUTCMonth() + 1; day = d.getUTCDate()
  } else if ((hm = s.match(/^(\d{1,2})月(\d{1,2})日$/))) {
    mo = +hm[1]
    day = +hm[2]
    if (mo < 1 || mo > 12 || day < 1 || day > 31) return null
    // 无年份: 默认当前年份; 若比当前晚 3 天以上说明是上一年
    const cand = Date.UTC(y, mo - 1, day)
    if (cand - now.ms > 3 * 86_400_000) y -= 1
    const d = new Date(Date.UTC(y, mo - 1, day))
    if (d.getUTCMonth() + 1 !== mo) {
      // 该月没有这一天(如 2/30), 回退一天
      const d2 = new Date(cand - 86_400_000)
      y = d2.getUTCFullYear(); mo = d2.getUTCMonth() + 1; day = d2.getUTCDate()
    }
  } else {
    return null
  }
  return `${y}/${mo}/${day} ${H}:${pad2(M)}:00`
}

/** 清理文本: 去首尾空白与非断行空格, 压缩连续空白 */
function clean(s: string): string {
  return s.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim()
}

interface Entry {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
  ts: number // 用于倒序; Date.UTC(y,mo-1,d,h,m) 北京时间
  _text: string // title+tags+summary, 供相关性过滤
}

/** 解码常见 HTML 实体 */
function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
}

/** 抽取一个列表页 .lph-pageList 区域内的文章条目 */
function parseListPage(html: string, now: ReturnType<typeof beijingNow>): Entry[] {
  const start = html.indexOf('lph-pageList')
  if (start < 0) return []
  const seg = html.slice(start, html.indexOf('<div class="lph-page"', start))
  const out: Entry[] = []
  const liRe = /<li>([\s\S]*?)<\/li>/g
  let m: RegExpExecArray | null
  while ((m = liRe.exec(seg))) {
    const li = m[1]
    if (!li.includes('class="box"')) continue
    const tM =
      li.match(/<h3>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>\s*<\/h3>/) ||
      li.match(/<a[^>]*href="(https:\/\/www\.leiphone\.com\/category\/[a-z0-9]+\/[A-Za-z0-9]+\.html)"[^>]*class="headTit"[^>]*>/)
    if (!tM) continue
    const url = tM[1].startsWith('http') ? tM[1] : BASE + tM[1]
    if (!/^https:\/\/www\.leiphone\.com\/category\/[a-z0-9]+\/[A-Za-z0-9]+\.html$/.test(url)) continue
    let title = tM[2] !== undefined ? clean(decodeEntities(tM[2])) : ''
    if (!title) {
      const tm2 = li.match(/title="([^"]+)"[^>]*class="headTit"/)
      title = tm2 ? clean(decodeEntities(tm2[1])) : ''
    }
    if (!title) continue
    const desM = li.match(/<div class="des">\s*([\s\S]*?)\s*<\/div>/)
    const summary = desM ? clean(decodeEntities(desM[1])) : ''
    const timeM = li.match(/<div class="time">([^<]*)<\/div>/)
    const tags: string[] = []
    const tagRe = /<a [^>]*href="https:\/\/www\.leiphone\.com\/tag\/[^"]*"[^>]*>([^<]+)<\/a>/g
    let tm3: RegExpExecArray | null
    while ((tm3 = tagRe.exec(li))) tags.push(clean(decodeEntities(tm3[1])))

    let pubDate: string | undefined
    let ts = now.ms
    if (timeM) {
      pubDate = parseTime(timeM[1], now)
      if (pubDate) {
        const [yd, t] = pubDate.split(' ')
        const [y, mo, d] = yd.split('/').map(Number)
        const [h, mi] = t.split(':').map(Number)
        ts = Date.UTC(y, mo - 1, d, h, mi)
      }
    }
    out.push({
      title,
      url,
      pubDate,
      summary: summary || undefined,
      source: SOURCE,
      ts,
      _text: `${title} ${tags.join(' ')} ${summary}`,
    })
  }
  return out
}

/* ---------- 相关性过滤 ---------- */

// 排除(命中即丢弃): 企业招聘 / 广告软文 / 产品商城 / 灌水摘要(早报) /
// 与机器视觉无关的生成式内容(生图/生视频/海报设计/数字人——属生成式 AI,
// 非机器视觉/机器人视觉感知方向)
const EXCLUDE = [
  /招聘|招募|招贤纳士|求职|岗位|应届|实习|校招|社招|招聘|年薪|薪水/,
  /促销|限时|折扣|秒杀|抢购|优惠券|商城|购物车|买一送一|预售|下单|扫码|二维码|免费领取/,
  /雷峰早报|早报来啦/,
  /生图|生成图片|生视频|文生图|图生视频|分镜|海报|AI短剧|视觉设计|数字人/,
]

// 保留(强信号): 机器视觉 / 机器人视觉 / 视觉大模型 方向
// (视觉大模型、机器人视觉引导、机器视觉落地案例; 具身智能/世界模型/
//  3D 感知/激光雷达/机械臂抓取 同属该方向, 按宁缺毋滥保留)
const INCLUDE = [
  /视觉/, // 机器视觉/视觉大模型/视觉引导/3D 视觉研究者
  /具身/,
  /机器人|机甲|机械臂|灵巧手|人形/,
  /世界模型/,
  /视觉大模型|多模态大模型|VLA/,
  /三维视觉|3D 重建|点云|深度相机|双目|立体视觉/,
  /激光雷达|毫米波雷达/,
  /摄像头|相机|光学|成像|镜头/,
  /视频理解|图像理解/,
  /感知/, // 机器感知/机器人感知/自动驾驶感知
  /SLAM|定位导航/,
  /抓取/,
  /空间智能/,
  /物理AI|Physical AI/,
  /自动驾驶|智能驾驶/,
]

function relevant(e: Entry): boolean {
  const t = e._text
  for (const r of EXCLUDE) if (r.test(t)) return false
  return INCLUDE.some((r) => r.test(t))
}

async function main(): Promise<void> {
  const now = beijingNow()
  const all: Entry[] = []
  for (let i = 0; i < LISTS.length; i++) {
    if (i > 0) await sleep(PAGE_DELAY_MS)
    const html = await fetchText(LISTS[i])
    if (!html) {
      process.stderr.write(`[leiphone] fetch failed: ${LISTS[i]}\n`)
      continue
    }
    all.push(...parseListPage(html, now))
  }

  // 按 url 去重(保留更早 ts=更新的)
  const seen = new Map<string, Entry>()
  for (const e of all) {
    const p = seen.get(e.url)
    if (!p || e.ts > p.ts) seen.set(e.url, e)
  }

  const kept = [...seen.values()]
    .filter(relevant)
    .sort((a, b) => b.ts - a.ts)
    .slice(0, MAX_ITEMS)

  const out: { title: string; url: string; pubDate?: string; summary?: string; source?: string; content?: string }[] = kept.map(
    ({ title, url, pubDate, summary, source }) => ({
      title,
      url,
      ...(pubDate ? { pubDate } : {}),
      ...(summary ? { summary } : {}),
      ...(source ? { source } : {}),
    }),
  )

  // 原文全文: 仅前 FULLTEXT_COUNT 条(不足则全量, 绝不碰第 9 条及以后)。
  // 串行 + 间隔 ≥500ms + 总预算 90s, 单条失败跳过, 绝不让整站失败。
  const ftStart = Date.now()
  const ftTargets = out.slice(0, FULLTEXT_COUNT)
  let ftOk = 0
  for (let i = 0; i < ftTargets.length; i++) {
    if (Date.now() - ftStart > FULLTEXT_BUDGET_MS) {
      process.stderr.write(
        `[leiphone] 全文抓取超预算(${FULLTEXT_BUDGET_MS}ms), 剩余 ${ftTargets.length - i} 条跳过\n`,
      )
      break
    }
    if (i > 0) await sleep(PAGE_DELAY_MS)
    const text = await fetchArticleContent(ftTargets[i].url)
    if (text && text.replace(/\s/g, '').length >= 200) {
      ftTargets[i].content = text
      ftOk++
    } else {
      process.stderr.write(
        `[leiphone] 第 ${i + 1} 条正文提取失败(为空/过短), content 留空: ${ftTargets[i].url}\n`,
      )
    }
  }
  process.stderr.write(
    `[leiphone] 全文: 前 ${ftTargets.length} 条中 ${ftOk} 条成功, 耗时 ${Math.round((Date.now() - ftStart) / 1000)}s\n`,
  )

  process.stdout.write(JSON.stringify(out, null, 2) + '\n')
}

main().catch((e) => {
  process.stderr.write(`[leiphone] fatal: ${e?.message ?? e}\n`)
  process.exit(1)
})
