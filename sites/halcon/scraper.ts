#!/usr/bin/env tsx
/**
 * web2rss scraper: halcon (Halcon视觉技术网, https://www.51halcon.com/)
 *
 * 站点观察结论(2026-12-04, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - 站点为 Discuz! 老版(2.x/3.x)论坛,页面全部服务端渲染:bsk network 只见
 *   静态资源/统计(51.la)与 annpopup ajax,列表无 JSON API。curl 直接拿到的
 *   HTML(43KB)与浏览器渲染 DOM(46KB)内容一致 → 无需 headless。
 * - 站点结构:门户(./、portal.php 基本是论坛首页的 DIY 包装)+ 社区 9 个版块:
 *     forum-11 硬件资料 / forum-12 硬件开发 / forum-13 视觉广场(灌水+闲聊为主)
 *     forum-21 Halcon软件 / forum-22 OpenCV软件 / forum-23 C++/C#/Python
 *     forum-31 2D/3D视觉 / forum-32 AI/深度/大模型 / forum-33 编程语言学习
 *   无独立「新闻/资讯」频道;与用户关注(机器视觉、视觉检测、相机/镜头/光源、
 *   大模型、视觉算法等)最匹配的是三个版块:
 *     forum-31 2D/3D视觉(算法/检测案例,最新头条全在此)
 *     forum-32 AI/深度/大模型(视觉大模型/深度学习应用)
 *     forum-11 硬件资料(相机/镜头/光源/标定等硬件资讯)
 *   论坛灌水版块(视觉广场/编程语言学习)与工具/授权/资源商城(rescenter/
 *   visiontool/lichelper)、签到、招聘等一律不抓。
 * - 列表 URL: https://www.51halcon.com/forum-<fid>-<page>.html (fid∈{31,32,11})
 *   单条结构(Discuz 经典 threadlist):
 *     <tbody id="stickthread_XXX">… 置顶帖(全部版块共享的 4 条:软件下载/
 *       技术群/翻译/案例)→ 一律跳过
 *     <tbody id="normalthread_TID">
 *       <a href="thread-TID-1-1.html" class="s xstt">标题</a>
 *       <em>[<a …>栏目标签</a>]</em>           (可选)
 *       日期: 近期帖 <span title="2026-12-3 00:35">昨天 00:35</span>
 *             更早帖 <span>2026-8-6 10:04</span>(无 title)
 *   列表只有日期无摘要 → summary 缺省,source 记版块名。
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch + 正则解析(运行期无需浏览器)。
 *   共取 3 个版块 × 2 页 = 6 个请求(≤15 预算),顺序执行、正常 User-Agent,
 *   失败重试 1 次;单页彻底失败则跳过并继续。
 *
 * 过滤(宁缺毋滥,两层):
 *   1) 硬规则:置顶帖、黑名单词(下载/软件/安装/驱动/SDK/pdf/网盘/教程/开通/
 *      会员/技术群/微信/QQ/签到/积分/招聘/外包/报错/求…/…视频/新手报到等)
 *      命中 → 丢弃;
 *   2) 白名单打分:标题命中机器视觉/视觉检测/相机/镜头/光源/标定/检测/
 *      深度学习/缺陷/3D(需工业语境)/算法/Halcon 等关键词(≥1)→ 保留。
 *   去重(置顶帖跨版块重复出现)后按日期倒序;不足 5 条 exit(1) 如实报 fail。
 * 只使用 node 内置模块(fetch 等),无 npm 依赖。
 */

const BASE = 'https://www.51halcon.com'
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

/** 抓哪些版块、各取几页(合计 6 个请求) */
const BOARDS: { fid: number; name: string; pages: number }[] = [
  { fid: 31, name: '2D/3D视觉', pages: 2 },
  { fid: 32, name: 'AI/深度/大模型', pages: 2 },
  { fid: 11, name: '硬件资料', pages: 2 },
]

/** 黑名单:命中任一词即丢弃(下载/软件资源、群/账号、灌水求助、视频花絮等) */
const KW_BAD = [
  '下载', '软件', '安装', '驱动', 'sdk', '更新', 'pdf', '网盘', '百度云',
  '教程', '开通', '会员', '技术群', '微信群', '微信', 'qq', '签到', '积分',
  '招聘', '外包', '报错', '求大神', '求助', '求带', '求问', '求推荐', '求指点', '求大佬',
  '推荐', '视频', '直播', '小白', '萌新', '报到', '新人', '新手', '入门', '公告',
  '公众号', '备份', '开发包', '安装盘', '二次开发',
]

/** 工业视觉相关性白名单(标题命中任一即保留) */
const KW_GOOD = [
  '机器视觉', '视觉检测', '视觉算法', '视觉大模型', '机器视觉大模型',
  '工业视觉', '工业相机', '相机', '镜头', '光源', '光学', '成像', '标定',
  '检测', '算法', '深度学习', '机器学习', '神经网络', '缺陷', '点云',
  '机器视觉产业', '图像', 'yolo', 'onnx', 'anomalib', 'halcon',
]

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
}

type Entry = { title: string; url: string; pubDate?: string; summary?: string; source?: string }

async function fetchHtml(url: string, timeoutMs = 20000): Promise<string> {
  let lastErr: unknown
  for (let attempt = 0; attempt < 2; attempt++) {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    try {
      const res = await fetch(url, {
        redirect: 'follow',
        signal: ctrl.signal,
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          Referer: BASE + '/',
        },
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const html = await res.text()
      if (html.length < 5000) throw new Error(`响应过短(${html.length}B),疑似拒绝页`)
      return html
    } catch (e) {
      lastErr = e
      if (attempt === 0) await new Promise((r) => setTimeout(r, 2000))
    } finally {
      clearTimeout(timer)
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
}

/** 从一个版块列表页 HTML 解析出候选线程(不区分置顶,交给 main 过滤) */
function parseBoard(html: string, boardName: string): (Entry & { sticky: boolean })[] {
  const out: (Entry & { sticky: boolean })[] = []
  const bodyRe = /<tbody id="(stickthread_\d+|normalthread_\d+)">([\s\S]*?)<\/tbody>/g
  let m: RegExpExecArray | null
  while ((m = bodyRe.exec(html))) {
    const sticky = m[1].startsWith('stick')
    const block = m[2]
    const t = block.match(/<a href="thread-(\d+)-1-1\.html"[^>]*class="s xstt[^"]*">([\s\S]*?)<\/a>/)
    if (!t) continue
    const title = decodeEntities(t[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
    if (!title) continue
    // 日期:近期帖在 title 属性里,老帖在裸 <span> 里
    const d =
      block.match(/ title="(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})\s+(\d{1,2}):(\d{2})"/) ||
      block.match(/<span>[ ]?(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})\s+(\d{1,2}):(\d{2})<\/span>/)
    const pub = d ? `${+d[1]}/${+d[2]}/${+d[3]} ${String(+d[4]).padStart(2, '0')}:${String(+d[5]).padStart(2, '0')}:00` : undefined
    out.push({
      title,
      url: `${BASE}/thread-${t[1]}-1-1.html`,
      pubDate: pub,
      source: `Halcon视觉技术网·${boardName}`,
      sticky,
    })
  }
  return out
}

/** 两层过滤:黑名单(下载资源/群/灌水/视频花絮) → 白名单(工业视觉相关性) */
function keep(title: string): boolean {
  const low = title.toLowerCase()
  if (KW_BAD.some((k) => low.includes(k))) return false
  return KW_GOOD.some((k) => low.includes(k))
}

async function main(): Promise<void> {
  const all: Entry[] = []
  const seen = new Set<string>()

  for (const b of BOARDS) {
    for (let p = 1; p <= b.pages; p++) {
      const url = `${BASE}/forum-${b.fid}-${p}.html`
      try {
        const html = await fetchHtml(url)
        for (const e of parseBoard(html, b.name)) {
          if (e.sticky) continue // 全版块共享的置顶帖
          if (seen.has(e.url)) continue
          if (!keep(e.title)) continue // 与工业视觉无关 / 下载·灌水·广告类 → 丢弃
          seen.add(e.url)
          const { sticky, ...entry } = e
          all.push(entry)
        }
      } catch (e) {
        console.error(`[skip] ${url}: ${(e as Error).message}`)
      }
    }
  }

  // 有日期的排前;日期解析 "YYYY/M/D H:mm:ss" → 时间戳(仅用于排序)
  const ts = (s?: string): number => {
    const m = s?.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2}) (\d{1,2}):(\d{2}):(\d{2})$/)
    return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : 0
  }
  all.sort((a, b) => ts(b.pubDate) - ts(a.pubDate))

  if (all.length < 5) {
    console.error(`fail: 与工业视觉相关的条目不足 5 条(仅 ${all.length} 条)`)
    process.exit(1)
  }
  process.stdout.write(JSON.stringify(all, null, 2) + '\n')
}

main().catch((e) => {
  console.error(`fatal: ${(e as Error).message}`)
  process.exit(1)
})
