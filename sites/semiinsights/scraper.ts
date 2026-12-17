#!/usr/bin/env tsx
/**
 * web2rss scraper: semiinsights (https://www.semiinsights.com/)
 *
 * ── 站点观察结论 (2026-12-05, browser-skill / bsk CLI 真实浏览器 + curl/chromium 交叉验证) ──
 *
 * 1. 域名已重新停放/改用途 (re-parked / repurposed),与半导体完全无关:
 *    - www.semiinsights.com 现解析到 AWS (23.248.229.50-54),CNAME 指向
 *      hdjhkjj.g874v3fpi3s1.com,实际服务的是一个**中文体育赛事直播站「雨燕体育直播」**:
 *      <title>雨燕在线观看NBA_雨燕体育直播NBA直播免费看_...</title>,页脚
 *      "Copyright © 2023-2026 雨燕直播网 All Rights Reserved."
 *    - 全站栏目均为体育: 网站首页/足球直播/篮球直播/新闻/录像/集锦/视频/赛事/球队/球员;
 *      新闻栏目 (/news/) 仅含两个子栏目 /news/lanqiu/ (篮球) 与 /news/zuqiu/ (足球),
 *      列表条目全部是 NBA/CBA/足球 转会与赛评 (如 "Slater:勇士手握波尔津吉斯...")。
 *    - **不存在**与「半导体制造与检测: AOI缺陷检测、半导体视觉检测的行业动态与产品发布」
 *      相匹配的栏目/频道/板块。证据: 对首页与新闻列表渲染后 HTML 做关键词
 *      grep(半导体/晶圆/硅片/光刻/刻蚀/量测/AOI/缺陷检测/视觉检测/wafer/semiconductor/
 *      lithography/inspect/die/封装/暗场/明场) → 0 命中。
 *    - 排除栏目 (企业招聘/广告软文/产品商城/论坛灌水): 站点上不存在这些栏目;
 *      全部内容为体育直播与体育资讯,同样与用户关注无关。
 *
 * 2. 技术形态 (供复盘):
 *    - 站点前置 JS WAF 挑战: 页面注入 /_guard/auto.js,朴素 curl/fetch 拿到的
 *      HTML 只有 <script src="/_guard/auto.js"></script> (1 行);真实浏览器执行
 *      JS 后才能取到正文 → 运行期不能直接 fetch 静态 HTML。
 *    - 列表位于 /news/(带分页 /news/index_N.html),每页 20 个
 *      <article class="news-item">,含 <a href title>、<p class="intro"> 摘要、
 *      <span>📅 YYYY-MM-DD</span> 日期。
 *    - 无 JSON API: bsk network 显示数据/图片走 sportnanoapi.com CDN,新闻列表本身
 *      是服务端直出的静态 HTML(渲染后 DOM 中即完整存在,无 XHR 填充)。
 *
 * 抓取分支: C. JS 渲染(此处由 WAF JS 挑战 + 动态注入造成)
 *   → `/snap/bin/chromium --headless=new --dump-dom <url>` 拿渲染后 HTML 再解析。
 *   已实测: dump-dom 可正常通过 _guard 挑战并拿到完整列表页。
 *
 * ── 产出策略 ──
 *   main() 抓取 /news/ 首页 + 第 2 页 + 首页标题(共 3 次请求,顺序执行,正常 UA),
 *   解析 news-item 条目后按兴趣过滤: 只保留命中「半导体制造与检测 / AOI 缺陷检测 /
 *   半导体视觉检测」关键词的条目;明显不相关(全部为体育)一律丢弃——宁缺毋滥。
 *   当前站点内容 0 命中 → stdout 输出 [] 并以 exit code 1 退出,并让 gen-rss.mjs
 *   拒绝生成空 feed(不产 rss.xml),由 runner 将本站标记为 failed 并如实记录原因:
 *   域名已停放为体育直播站,无半导体内容可抓,需更换入口 URL 后重新生成。
 *   若该域名日后恢复为半导体站点,同一脚本无需改动即可自动产出条目。
 *
 * 依赖: 仅 node 内置模块 (child_process)。本机 chromium: /snap/bin/chromium。
 * 请求预算: 3 ≤ 15,顺序执行,无并发。
 */

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
// 2026-12-11 10-task 批二 2.0:chromium 二进制收口(原先写死 /snap/bin/chromium,
// 本机 snap chromium 已坏;收口到 scripts/chromium-bin.ts,优先 google-chrome)。
import { resolveChromiumBin, chromiumProfileDir } from '../../scripts/chromium-bin.ts'

const BASE = 'https://www.semiinsights.com'
const PAGES = [
  `${BASE}/news/`,
  `${BASE}/news/index_2.html`,
  `${BASE}/`,
]
const CHROMIUM = resolveChromiumBin() ?? '/snap/bin/chromium'
const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const DUMP_TIMEOUT_MS = 90_000

interface Entry {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
}

const CJK_KW = [
  '半导体',
  '晶圆',
  '硅片',
  '光刻',
  '刻蚀',
  '量测',
  '缺陷检测',
  '视觉检测',
  '机器视觉',
  '暗场',
  '明场',
  '光学检测',
  '封装测试',
  '半导体制造',
  '半导体设备',
  '半导体材料',
]
const ASCII_KW = ['semiconductor', 'wafer', 'AOI', 'lithography', 'etching', 'defect', 'inspect']

/** 排除栏目(栏目级): 企业招聘/广告软文/产品商城/论坛灌水 → 栏目名命中即整条丢弃 */
export const EXCLUDED_CATEGORY = /招聘|职位|岗位|job|商城|商店|shop|广告|sponsored|论坛|灌水|bbs/i

export function matchesInterest(text: string): boolean {
  const t = text.toLowerCase()
  for (const kw of CJK_KW) {
    if (t.includes(kw)) return true
  }
  for (const kw of ASCII_KW) {
    // 词边界改用 ASCII 字符类: 中文相邻时 \b 不生效(中文是 \w),需显式排除 ASCII 邻字符
    // 使 "AOI缺陷"、"12英寸wafer" 等混排也能命中
    if (new RegExp(`(?<![a-z0-9])${kw}(?![a-z0-9])`, 'i').test(text)) return true
  }
  return false
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
}

function stripTags(s: string): string {
  return decodeEntities(s.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim()
}

export function dumpDom(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(
        CHROMIUM,
        [
          '--headless=new',
          '--no-sandbox',
          '--disable-gpu',
          '--disable-dev-shm-usage',
          // 2026-12-12 10-task 批二降权配套:chrome headless 在 bwrap 沙箱内必须显式
          // --user-data-dir(沙箱里 HOME 指站点可写区时 chrome 拒绝起,报「Failed to
          // create a unique user data directory」)。profile 固定到站内 .chrome-profile。
          `--user-data-dir=${chromiumProfileDir('semiinsights')}`,
          '--dump-dom',
          `--user-agent=${UA}`,
          `--timeout=${DUMP_TIMEOUT_MS - 5000}`,
          url,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      )
    } catch (e) {
      reject(e)
      return
    }
    let out = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGKILL')
      reject(new Error(`chromium dump-dom 超时: ${url}`))
    }, DUMP_TIMEOUT_MS)
    child.stdout.on('data', (d: Buffer) => {
      out += d.toString()
    })
    child.on('error', (e) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(e)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code === 0) resolve(out)
      else reject(new Error(`chromium exit ${code}: ${url}`))
    })
  })
}

export function parseNewsItems(html: string): Entry[] {
  const entries: Entry[] = []
  const re = /<article class="news-item">[\s\S]*?<\/article>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(html))) {
    const block = m[0]
    const a = block.match(/<a[^>]+href="([^"]+)"[^>]*title="([^"]+)"/)
    if (!a) continue
    const href = a[1]
    const url = href.startsWith('http') ? href : BASE + (href.startsWith('/') ? '' : '/') + href
    const title = decodeEntities(a[2]).replace(/\s+/g, ' ').trim()
    if (!title) continue
    const intro = block.match(/<p class="intro">([\s\S]*?)<\/p>/)
    const summary = intro ? stripTags(intro[1]).slice(0, 300) : undefined
    const date = block.match(/📅\s*(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/)
    let pubDate: string | undefined
    if (date) {
      const y = +date[1]
      const mo = +date[2]
      const d = +date[3]
      if (y >= 2000 && y <= 2100 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
        pubDate = `${y}/${mo}/${d} 00:00:00`
      }
    }
    const cat = block.match(/📂\s*([^<]*?)\s*<\/span>/)
    const category = cat ? stripTags(cat[1]).trim() : ''
    entries.push({
      title,
      url,
      ...(pubDate ? { pubDate } : {}),
      ...(summary ? { summary } : {}),
      ...(category ? { source: category } : {}),
    })
  }
  return entries
}

async function main(): Promise<void> {
  // 顺序抓取: /news/ 第 1 页、第 2 页、首页(用于标题佐证),共 3 个请求,严格串行(不并发)
  const htmls: string[] = []
  for (let i = 0; i < PAGES.length; i++) {
    try {
      htmls.push(await dumpDom(PAGES[i]))
    } catch (e) {
      if (i < 2) throw e // 列表页是必需的,首页仅佐证,失败时降级(仍尝试过滤)
      htmls.push('')
    }
  }
  const homeTitle = (htmls[2].match(/<title>([^<]*)<\/title>/) ?? [])[1] ?? ''
  const related: Entry[] = []
  const seen = new Set<string>()
  let total = 0
  let excludedCat = 0
  for (const html of htmls.slice(0, 2)) {
    for (const e of parseNewsItems(html)) {
      total++
      if (seen.has(e.url)) continue
      seen.add(e.url)
      // 栏目级排除: 企业招聘/广告软文/产品商城/论坛灌水 → 整条丢弃
      if (EXCLUDED_CATEGORY.test(e.source ?? '') || EXCLUDED_CATEGORY.test(e.title)) {
        excludedCat++
        continue
      }
      if (matchesInterest(`${e.title} ${e.summary ?? ''}`)) related.push(e)
    }
  }

  console.error(`[semiinsights] page title = ${homeTitle}`)
  console.error(
    `[semiinsights] 新闻列表共解析 ${total} 条,排除栏目(招聘/商城/广告/论坛) ${excludedCat} 条,` +
      `命中兴趣(半导体制造与检测/AOI/视觉检测) ${related.length} 条`,
  )

  process.stdout.write(JSON.stringify(related, null, 2) + '\n')

  if (related.length < 5) {
    // 宁缺毋滥: 当前域名已被停放为体育直播站(雨燕直播网),全站无半导体制造与检测/
    // AOI 缺陷检测/半导体视觉检测相关内容。不产出任何条目、不伪造内容,如实报 fail。
    console.error(
      '[semiinsights] FAIL: www.semiinsights.com 已重新停放/改用途为中文体育直播站(雨燕体育直播), ' +
        '全站仅有 足球/篮球/直播/录像/集锦/赛事/球队/球员 栏目,无任何「半导体制造与检测/AOI缺陷检测/' +
        '半导体视觉检测」栏目或条目(关键词扫描 0 命中)。按宁缺毋滥原则不产出条目; ' +
        '需将入口 URL 更换为实际半导体站点后重新生成本脚本。',
    )
    process.exitCode = 1
  }
}

// 仅当直接运行本文件(npx tsx sites/semiinsights/scraper.ts)时执行 main();
// 被 import(例如自检 _selftest.ts)时不抓取,避免重复请求
const isMain =
  typeof process.argv[1] === 'string' &&
  process.argv[1].length > 0 &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  main().catch((e: unknown) => {
    console.error(
      '[semiinsights] ERROR:',
      e instanceof Error ? `${e.message}\n${e.stack}` : String(e),
    )
    process.exitCode = 1
  })
}