#!/usr/bin/env tsx
/**
 * web2rss scraper: gitee (https://gitee.com/)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - 首页 https://gitee.com/ 是营销页;「开源」入口 https://gitee.com/explore
 *   为 curated 推荐页(精选项目+组织 logo 墙,列表为 JS 渲染,无 JSON API)。
 * - explore 下有分类页,与用户关注「机器视觉开源项目、视觉算法库」最匹配的栏目:
 *     * https://gitee.com/explore/cv               计算机视觉/人脸识别/OCR
 *     * https://gitee.com/explore/image-processing 图像处理
 *   支持 ?order=latest(按最近更新排序)/ ?order=starred 与 ?page=N 分页,
 *   均为**服务端渲染 SSR HTML**(bsk network 面板确认列表不走 XHR/JSON API)。
 * - 卡片 DOM 结构(每页 15 条,div.item.explore-repo__list-item):
 *     <h3><a class="title project-namespace-path" href="/owner/repo">Title</a>
 *     <div class="project-desc mb-1" title="完整描述">…</div>
 *     <a class="project-language …">Python</a>
 *     <div class="stars-count" data-count="4366">
 *     <span class="text-muted …" title="2026-12-05 12:45:05 +0800">1年前</span>
 *   title 属性中含**精确更新时间戳**(YYYY-MM-DD HH:mm:ss +0800),可直接转 pubDate。
 * - 反爬: 普通 fetch/curl(任意 UA、带 Referrer/Cookie)请求 /explore/* 一律返回
 *   405(374 字节空壳);站内搜索 so.gitee.com 有滑块验证码;api/v5/search 未
 *   登录返回空数组、explore API 404。→ 静态 HTML fetch 不可行(排除分支 B),
 *   JSON API 不存在(排除分支 A)。
 * - 本地 /snap/bin/chromium --headless=new --dump-dom 可稳定渲染出完整列表
 *   (含 15 个仓库卡片+时间戳),已实测 cv / image-processing / cv?page=2 三页。
 *
 * 抓取分支: C. JS 渲染(且被反爬阻断裸 fetch)→
 *   `chromium --headless=new --dump-dom <url>` 拿渲染后 HTML,正则解析卡片。
 *   1) 串行渲染 3 个列表页(cv 第1页、cv 第2页、image-processing 第1页),
 *      order=latest 按最近更新排序,正常 UA、virtual-time-budget 20s;
 *   2) 解析每张卡片: 仓库路径(href→绝对 URL)/描述/语言/星标数/更新时间戳;
 *   3) 按 URL 去重(同一仓库跨页重复时保留 pubDate 更新的一条);
 *   4) 相关性过滤(宁缺毋滥): 标题+描述须命中≥1 个视觉强关键词
 *      (视觉/opencv/yolo/检测/分割/人脸/OCR/文字识别/车牌/图像/image/video/
 *      pose/tracking/标注/深度/工业视觉 等),同时不命中排除词
 *      (商城/招聘/广告/促销/报价/代理/加群/代做 等)与垃圾项目黑名单
 *      (游戏 mod 工具等) → 丢弃广告软文、商城、招聘、灌水、非视觉热点;
 *   5) 按 pubDate 倒序,取前 30 条输出 JSON 数组到 stdout。
 *
 * 产出: ≤30 条机器视觉/视觉算法库相关开源项目的最近动态(条目=仓库在
 *   cv 或 image-processing 栏目的最新一次代码推送,desc+语言+星标作 summary,
 *   pubDate 形如 "YYYY/M/D H:mm:ss",url 为 https://gitee.com/owner/repo 绝对地址,
 *   source=仓库属主 namespace)。
 * 请求预算: 3 次 chromium 渲染(页面加载各 1 次主文档请求) + 失败重试 ≤2 次
 *   ≈ ≤5 个页面请求,串行。
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
// 2026-12-11 10-task 批二 2.0:chromium 二进制收口(原 CHROMIUM_BIN env 约定保留,
// 现由 scripts/chromium-bin.ts 统一:env 优先 → google-chrome → snap 回退)。
import { resolveChromiumBin, chromiumProfileDir } from '../../scripts/chromium-bin.ts'

const pexec = promisify(execFile)

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const CHROMIUM = resolveChromiumBin() ?? '/snap/bin/chromium'
const BASE = 'https://gitee.com'

// 列表页: 计算机视觉/人脸识别/OCR 栏目(第1、2页) + 图像处理栏目(第1页),
// 均按 order=latest(最近更新)排序 —— 对应「视觉算法库的开源动态」
const PAGES = [
  'https://gitee.com/explore/cv?order=latest',
  'https://gitee.com/explore/cv?order=latest&page=2',
  'https://gitee.com/explore/image-processing?order=latest',
]

const MAX_ITEMS = 30
const MIN_ITEMS = 5

// 视觉强关键词(命中任一即认为相关,不区分大小写)
const STRONG = [
  '机器视觉', '计算机视觉', '工业视觉', '视觉', 'visual', 'computer vision',
  'opencv', 'yolo', '目标检测', '检测', 'detection', '分割', 'segmentation',
  '人脸', 'face', '车牌', 'ocr', '文字识别', '字符识别', '识别', 'recogn',
  '图像', 'image', '图片', '视频', 'video', '相机', 'camera',
  '姿态', 'pose', '跟踪', 'tracking', '标注', 'annotation',
  '深度', 'depth', '超分', 'denois', '去噪', '增强', 'enhanc',
  '条码', 'barcode', '二维码', 'qrcode', '遥感', '手势', 'gesture',
  '活体', '医学影像', '影像', '遥感', 'slam', '三维重建',
]
const STRONG_RE = new RegExp(STRONG.join('|'), 'i')

// 排除词: 广告软文/商城/招聘/灌水特征
const EXCLUDE_RE = /商城|店铺|招聘|求职|广告|促销|优惠|报价|代理|订购|加群|加v|加微|代做|付费教程|培训班|课程/i
// 明显的非视觉垃圾项目黑名单(按仓库路径小写包含匹配)
const JUNK_PATHS = ['infinity-nikki', 'nikki', 'game', '商城', 'shop']

type Entry = { title: string; url: string; pubDate?: string; summary?: string; source?: string }
type Parsed = Entry & { pubDateRaw?: string; starCount?: number }

/** 调用 chromium headless 拿渲染后的 DOM HTML(分支 C) */
async function render(url: string): Promise<string> {
  const args = [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    // 2026-12-12 10-task 批二降权配套:chrome headless 在 bwrap 沙箱内必须显式
    // --user-data-dir(沙箱里 HOME 指站点可写区时 chrome 拒绝起,报「Failed to
    // create a unique user data directory」)。profile 固定到站内 .chrome-profile。
    `--user-data-dir=${chromiumProfileDir('gitee')}`,
    '--dump-dom',
    '--lang=zh-CN',
    '--window-size=1280,800',
    '--virtual-time-budget=20000',
    `--user-agent=${UA}`,
    url,
  ]
  const { stdout } = await pexec(CHROMIUM, args, { timeout: 120_000, maxBuffer: 64 * 1024 * 1024 })
  return stdout
}

const decode = (s: string) =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim()

/** 解析渲染后 DOM 中的仓库卡片列表(div.item.explore-repo__list-item) */
function parseCards(html: string): Parsed[] {
  const cards = html.split(/<div class="item explore-repo__list-item"/).slice(1)
  const out: Parsed[] = []
  for (const chunk of cards) {
    const href = /class="title project-namespace-path" href="([^"]+)"/.exec(chunk)?.[1]
    if (!href) continue
    const desc = /class="project-desc mb-1"(?: title="([^"]*)")?/.exec(chunk)?.[1]
    const ts = /title="(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/.exec(chunk)?.[1]
    const lang = /class="project-language[^"]*"[^>]*>([^<]+)</.exec(chunk)?.[1]
    const stars = /class="stars-count" data-count="(\d+)"/.exec(chunk)?.[1]
    const repoUrl = href.startsWith('http') ? href : `${BASE}${href}`
    const owner = href.replace(/^\//, '').split('/')[0]
    const m = ts && /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(ts)
    const pubDate = m ? `${+m[1]}/${+m[2]}/${+m[3]} ${m[4]}:${m[5]}:${m[6]}` : undefined
    const descText = desc ? decode(desc) : undefined
    const langText = lang ? decode(lang) : ''
    const meta = [langText && `语言: ${langText}`, stars && `star ${stars}`].filter(Boolean).join(' | ')
    const summary = [descText, meta].filter(Boolean).join(' | ').slice(0, 800) || undefined
    out.push({
      title: decode(href.replace(/^\//, '')),
      url: repoUrl,
      pubDate,
      pubDateRaw: ts,
      starCount: stars ? Number(stars) : undefined,
      summary,
      source: owner,
    })
  }
  return out
}

/** 相关性过滤: 命中视觉强关键词且不命中排除词/黑名单 */
function relevant(e: Entry): boolean {
  const text = `${e.title} ${e.summary ?? ''}`
  if (EXCLUDE_RE.test(text)) return false
  if (JUNK_PATHS.some((p) => e.url.toLowerCase().includes(p))) return false
  return STRONG_RE.test(text)
}

async function main() {
  const all = new Map<string, Parsed>()
  let okPages = 0
  for (const url of PAGES) {
    let html = ''
    for (let attempt = 0; attempt < 2 && !html; attempt++) {
      try {
        html = await render(url)
      } catch (err) {
        console.error(`[gitee] 渲染失败 ${url} (attempt ${attempt + 1}): ${String(err).split('\n')[0].slice(0, 200)}`)
        await new Promise((r) => setTimeout(r, 2000))
      }
    }
    if (!html) continue
    const items = parseCards(html)
    if (items.length) okPages++
    for (const it of items) {
      const prev = all.get(it.url)
      if (!prev || (it.pubDateRaw && (!prev.pubDateRaw || it.pubDateRaw > prev.pubDateRaw))) {
        all.set(it.url, it)
      }
    }
    // 抓取克制: 页间串行 + 轻微间隔
    await new Promise((r) => setTimeout(r, 800))
  }

  if (!okPages) throw new Error('所有列表页均渲染失败(chromium 不可用或被反爬拦截)')

  const entries = [...all.values()].filter(relevant)
  entries.sort((a, b) => (b.pubDateRaw ?? '').localeCompare(a.pubDateRaw ?? ''))
  const top = entries.slice(0, MAX_ITEMS).map(({ pubDateRaw, starCount, ...e }: Parsed) => {
    void pubDateRaw; void starCount
    return e
  })

  if (top.length < MIN_ITEMS) {
    throw new Error(`过滤后仅 ${top.length} 条(不足 ${MIN_ITEMS}),页面结构可能已变化`)
  }
  console.log(JSON.stringify(top, null, 2))
}

main().catch((err) => {
  console.error(`[gitee] 抓取失败: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
})
