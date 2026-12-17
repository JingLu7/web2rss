#!/usr/bin/env tsx
/**
 * web2rss scraper: nvidia-cn (NVIDIA 开发者技术博客, https://developer.nvidia.cn/)
 *
 * 站点观察结论(2026-12, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - 入口 https://developer.nvidia.cn/ 是 JS 组件拼装,但「博客」栏目
 *   (https://developer.nvidia.cn/blog/ ,WordPress 主题,站点 developer-blogs.nvidia.com
 *   /zh-cn-blog)的列表卡片是服务端渲染的;列表页 https://developer.nvidia.cn/blog/recent-posts/
 *   首屏 16 张 post-card(js-post-card,含日期/分类/标题/摘要/链接)。
 * - 「加载更多」走 JS 分页(?page=2 被忽略,需 AJAX),静态 HTML 翻页不可靠。
 * - 但这是标准 WordPress,直接有干净 REST JSON API,无需登录、无反爬:
 *       GET https://developer.nvidia.cn/blog/wp-json/wp/v2/posts?categories=<ids>&per_page=<n>
 *     每条含 date(ISO 站点本地时间, UTC+8)、link(绝对地址)、title.rendered、
 *     excerpt.rendered、categories[];分页靠 per_page / page 参数,X-WP-Total 给总数。
 * - 关注方向「视觉大模型、边缘视觉部署、机器视觉SDK/算法」对应的博客分类(实测 405 篇):
 *     #32  计算机视觉/视频分析 (computer-vision)
 *     #1232 边缘计算 (edge-computing)
 *     #31  智能图像分析/物联网 (iva-iot)
 *     #921 机器人 (robotics,物理AI/端机器人/Isaac/JetPack,含边缘视觉内容)
 *   不含商城/培训/招聘相关分类(本站无商城栏目;培训类属 www.nvidia.cn 外链,天然排除)。
 *
 * 抓取分支: A. 列表/分页有 JSON API → 直接 fetch 该 API(运行期不需要浏览器)。
 *   只发 1 个请求:categories=32,1232,31,921&per_page=60(约相当于列表页前 3~4「页」),
 *   正常 User-Agent、30s 超时、失败重试 1 次(总请求 ≤2,远小于 15 预算)。
 *
 * 过滤(宁缺毋滥,要求 title+excerpt 主题命中且不在黑名单):
 *   - 主题白名单(大小写不敏感,中文+英文):
 *     纯视觉方向:视觉/视频/图像/影像/相机/摄像头/镜头/多模态/点云/三维/3d/追踪/立体/
 *       缺陷/ocr/deepstream/vss/computer vision/machine vision/视觉大模型/vla 等;
 *     或(边缘方向 AND 模型部署技术方向):边缘/jetson/jetpack/orin/嵌入式/端侧/on-device
 *       与 大模型/vlm/llm/tensorrt/推理/部署/训练/微调/量化/dla 等组合命中。
 *   - 黑名单直接丢弃:招聘(招聘/岗位/面试/求职)、广告软文(广告/软文/推广/促销/折扣/抽奖/
 *     报名/优惠/礼包)、商城(商城/采购/报价/经销商)、灌水与活动(签到/抽奖/活动通知)。
 *     (博客栏目实际无此类内容,防御性保留。)
 *   - pubDate 尽力解析:API 的 date 为站点本地(UTC+8)ISO 时间,转 "YYYY/M/D H:mm:ss";
 *     解析不出则缺省。
 *   - 按 link 去重,按 pubDate 倒序,最多输出 15 条;不足 5 条 exit(1)。
 * 只使用 node 内置模块(fetch),无 npm 依赖。输出 JSON 数组到 stdout。
 */

const API = 'https://developer.nvidia.cn/blog/wp-json/wp/v2/posts'
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

/** 与用户关注匹配的博客分类:计算机视觉/边缘计算/智能图像分析/机器人(物理AI) */
const CATEGORIES = [32, 1232, 31, 921]

/** 纯视觉方向关键词:命中任一(标题+摘要,小写)即保留 */
const VISION = [
  '视觉', '视频', '图像', '影像', '相机', '摄像头', '镜头', '多模态', '点云',
  '三维', '3d', '追踪', '立体', '缺陷', 'ocr', 'deepstream', 'vss',
  'visual', 'vision', 'machine vision', 'computer vision', '视频理解', '视觉大模型', 'vla',
]

/** 边缘方向关键词 */
const EDGE = [
  '边缘', 'jetson', 'jetpack', 'orin', 'tx2', '嵌入式', '端侧',
  'on-device', 'on device', 'device-side', '本地部署',
]

/** 模型/部署/训练技术方向关键词(与 EDGE 组合使用) */
const MODEL = [
  '大模型', 'vlm', 'llm', '多模态', '深度学习', 'deep learning', 'pytorch',
  'tensorrt', 'triton', 'cuda', '推理', '部署', '训练', '微调', '量化',
  '蒸馏', '模型', 'dla', 'transformer',
]

/** 黑名单:命中任一即直接丢弃(广告软文/商城/招聘/灌水) */
const BLACK = [
  '招聘', '岗位', '面试', '求职', '简历',
  '软文', '广告', '推广', '促销', '折扣', '抽奖', '报名', '优惠', '礼包', '限时抢购',
  '商城', '采购', '报价', '经销商', '招投标',
  '签到', '灌水',
]

interface WpPost {
  date: string
  link: string
  title: { rendered: string }
  excerpt: { rendered: string }
  categories: number[]
}

function stripHtml(s: string): string {
  return s
    .replace(/<[^>]*>/g, ' ')
    // 数字实体 &#x2026; / &#8230;
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    // 常见命名实体
    .replace(/&nbsp;/g, ' ')
    .replace(/&hellip;/g, '…')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    // 其余未知命名实体防御性去除
    .replace(/&[a-z0-9#x]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** ISO 站点本地时间(UTC+8)→ "YYYY/M/D H:mm:ss";解析不出返回 undefined */
function toPubDate(iso: string): string | undefined {
  const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/)
  if (!m) return undefined
  const [, y, mo, d, h, mi, s] = m
  return `${y}/${Number(mo)}/${Number(d)} ${Number(h)}:${mi.padStart(2, '0')}:${s.padStart(2, '0')}`
}

function norm(s: string): string {
  return s.toLowerCase()
}

function hitsAny(s: string, kws: string[]): boolean {
  return kws.some((k) => s.includes(k))
}

async function fetchJson(url: string): Promise<unknown> {
  const doFetch = async () => {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 30_000)
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, Accept: 'application/json' },
        signal: ctrl.signal,
        redirect: 'follow',
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return (await res.json()) as unknown
    } finally {
      clearTimeout(timer)
    }
  }
  try {
    return await doFetch()
  } catch (e) {
    // 失败重试 1 次
    await new Promise((r) => setTimeout(r, 1500))
    return await doFetch()
  }
}

async function main(): Promise<void> {
  const url = `${API}?categories=${CATEGORIES.join(',')}&per_page=60&_fields=date,link,title,excerpt,categories`
  const data = (await fetchJson(url)) as WpPost[]
  if (!Array.isArray(data) || data.length === 0) {
    console.error('scraper: API 未返回条目数组')
    process.exit(1)
  }

  const seen = new Set<string>()
  const entries: { title: string; url: string; pubDate?: string; summary?: string; source?: string }[] = []

  for (const p of data) {
    const title = stripHtml(p.title?.rendered ?? '')
    const url = (p.link ?? '').trim()
    if (!title || !/^https?:\/\/.+/.test(url)) continue
    if (seen.has(url)) continue

    const summaryRaw = stripHtml(p.excerpt?.rendered ?? '').replace(/…?\s*Continued/i, '').trim()
    const text = norm(`${title} ${summaryRaw}`)

    // 黑名单优先丢弃(广告软文/商城/招聘/灌水)
    if (hitsAny(text, BLACK)) continue
    // 主题白名单:纯视觉 或 边缘×模型
    if (!hitsAny(text, VISION) && !(hitsAny(text, EDGE) && hitsAny(text, MODEL))) continue

    seen.add(url)
    entries.push({
      title,
      url,
      pubDate: toPubDate(p.date),
      summary: summaryRaw || undefined,
      source: 'NVIDIA 开发者技术博客',
    })
  }

  // 按日期倒序(缺省视为最早),最多 15 条;归一化后按字段数值比较避免 "9月" 排在 "11月" 前
  const ts = (p?: string) => {
    const m = p?.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2}) (\d{1,2}):(\d{2}):(\d{2})$/)
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : -Infinity
  }
  entries.sort((a, b) => ts(b.pubDate) - ts(a.pubDate))
  const out = entries.slice(0, 15)

  if (out.length < 5) {
    console.error(`scraper: 过滤后仅 ${out.length} 条(<5),终止`)
    process.exit(1)
  }
  console.log(JSON.stringify(out, null, 2))
}

main().catch((e) => {
  console.error(`scraper: ${e instanceof Error ? e.message : String(e)}`)
  process.exit(1)
})
