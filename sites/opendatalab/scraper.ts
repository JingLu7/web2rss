#!/usr/bin/env tsx
/**
 * web2rss scraper: opendatalab (OpenDataLab, https://opendatalab.com/, 上海AI实验室开放数据平台)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - 首页 https://opendatalab.com/ 与 /datasets 路由均为 JS 渲染:静态 HTML 仅 ~1.7KB
 *   空壳(<title>OpenDataLab 引领AI大模型时代的开放数据平台</title>,无列表内容),
 *   列表数据全部由前端 JS 拉取(分支 B 不可行;也无需走分支 C)。
 * - 导航「动态」(https://opendatalab.com/news)的「精选文章」列表不经过 XHR API,
 *   而是由静态 JSON 文件驱动(前端 bundle p__dynamics__index 中
 *   axios.get("<base>/data.json?t=1") 写死):
 *       GET https://static.openxlab.org.cn/opendatalab/dynamics/featuredArticles/data.json
 *   返回 88 篇文章数组,字段:id、title、date("YYYY/M/D")、sort、img(封面)。
 *   文章详情 URL 为 https://opendatalab.com/news/details/article/<id>(实测 HTTP 200)。
 *   内容即上海AI实验室/OpenDataLab 的动态:视觉数据集解读与开放、多模态大模型与
 *   语料开源、平台功能/社区活动(需过滤)。
 * - 数据集列表走 POST JSON API(真实浏览器 network 可见):
 *       POST https://opendatalab.com/datasets/api/v3/datasets/list
 *       body: {"page":N,"pageSize":M}   (Content-Type: application/json)
 *     返回 {code:0, data:{list[60], selected, total:8076, searchId}};
 *     条目字段:displayName、name("OpenDataLab/SlimPajama-627B" 形式)、
 *     introduction.zh/.en(摘要)、attrs(含 industry/labelTypes/mediaTypes,
 *     combined 形如 "Image | 图像 | 2"、"Multi Modal | 多模态 | 9377")、
 *     publicTime/createdAt/updatedAt(epoch 毫秒,publicTime 可能为 0)。
 *     未发现可用的排序参数(各页均重复返回置顶清单,顺序固定),故只取第 1 页 60 条,
 *   其中视觉/图像/视频/多模态数据集足以覆盖「图像数据集」关注点。
 *     数据集详情 URL 用 https://opendatalab.com/datasets/<id>(实测 HTTP 200)。
 *
 * 抓取分支: A. 列表/分页有 JSON API → 直接 fetch JSON(运行期不需要浏览器)。
 *   共 2 个请求、顺序执行、正常 User-Agent、请求间隔 ~0.5s、单请求失败重试 1 次,
 *   最坏 ~4 请求,远小于 15 预算:
 *     1) GET  featuredArticles/data.json   (动态·精选文章,88 篇)
 *     2) POST datasets/api/v3/datasets/list (数据集列表第 1 页,60 条,pageSize=60)
 *
 * 过滤(宁缺毋滥,只保留与「上海AI实验室:视觉基础模型、多模态大模型、图像数据集
 *   与开源动态」相关的条目):
 *   - 黑名单直接丢弃(广告软文/商城/招聘/灌水及活动水帖):奖品/奖金/大放送/
 *     获奖名单/We want/形象大曝光/直播/回放/解数Talk/挑战赛/Tutorial/
 *     回顾/圆满落幕/分会场/功能上新/赠礼/征集/成功举办/开放日/大会/
 *     广告/推广/营销/促销/优惠/报名/抽奖/福利/商城/购物车/下单/购买/
 *     招聘/求职/求职/简历/校招/社招/灌水/签到/打卡。
 *   - 动态文章保留规则:
 *       (1) 标题命中视觉/多模态关键词(视觉/图像/图片/视频/多模态/图文/3D/三维/
 *           点云/分割/检测/跟踪/OCR/遥感/自动驾驶/人脸/手部/人体/超分辨率/
 *           BEV/LiDAR/激光雷达/CVPR/ICCV/ECCV/vision/image/video/multimodal/
 *           point cloud/segmentation/detection/tracking/face/depth/saliency 等)→ 保留;
 *       (2) 否则需同时命中「开放/发布/上线」类开源发布词 与 上海AI实验室系标识
 *           (上海AI实验室/上海AI Lab/上海人工智能实验室/书生/浦语/浦医/
 *           MinerU/Label-LLM/LabelU/OpenDataLab)→ 保留(即其「开源动态」);
 *       (3) 纯文本语料、LLM 科普、平台导流等不保留。
 *   - 数据集保留规则:attrs 的 combined 标签命中 "Image"/"Video"/"Multi Modal"/
 *     "多模态"/"CV"/"计算机视觉",或 displayName+简介 命中视觉/多模态关键词
 *     (图像/视频/多模态/3D/点云/分割/检测/视觉/OCR/遥感/自动驾驶/face/image/
 *     video/multimodal/segmentation/detection/tracking/point cloud/lidar 等)→ 保留。
 *   - pubDate:文章 date("YYYY/M/D")→ "YYYY/M/D 00:00:00";数据集 publicTime 优先,
 *     0 值退回 updatedAt/createdAt(epoch 毫秒,东八区)→ "YYYY/M/D HH:mm:ss";
 *     解析不出则缺省。
 *   - 按 url 去重、按时间倒序;最终不足 5 条 exit(1)。只使用 node 内置模块(fetch),
 *     输出 JSON 数组到 stdout。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

const FEATURED_URL =
  'https://static.openxlab.org.cn/opendatalab/dynamics/featuredArticles/data.json'
const DATASETS_API = 'https://opendatalab.com/datasets/api/v3/datasets/list'
const ARTICLE_BASE = 'https://opendatalab.com/news/details/article/'
const DATASET_BASE = 'https://opendatalab.com/datasets/'

interface Entry {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
}

/* ---------------- 关键词 ---------------- */

// 黑名单:广告软文 / 商城 / 招聘 / 灌水 / 活动水帖
const BLACKLIST: string[] = [
  '奖品', '奖金', '大放送', '获奖名单', 'we want you', '形象大曝光',
  '直播', '回放', '解数talk', '挑战赛', 'tutorial',
  '回顾', '圆满落幕', '分会场', '功能上新', '赠礼', '征集', '成功举办', '开放日',
  '大会', '广告', '推广', '营销', '促销', '优惠', '报名', '抽奖', '福利',
  '商城', '购物车', '下单', '购买', '招聘', '求职', '简历', '校招', '社招',
  '灌水', '签到', '打卡',
]

// 视觉 / 多模态 / 图像(中英文,判定前先全部小写)
const VISUAL_KW: string[] = [
  '视觉', '图像', '图片', '视频', '多模态', '图文', '视觉语言', '三维', '点云',
  '分割', '检测', '跟踪', '遥感', '自动驾驶', '人脸', '手部', '人体', '姿态',
  '超分辨率', '语义分割', '车道线', '深度图', '立体视觉', '激光雷达', '医学影像',
  '医学图像', '视觉指令', '图像生成', '视频生成', '文生图', '场景渲染',
  '3d', '2d', 'ocr', 'bev', 'lidar', 'cvpr', 'iccv', 'eccv', 'vlm',
  'vision', 'image', 'images', 'video', 'videos', 'multimodal', 'multi-modal',
  'point cloud', 'segmentation', 'detection', 'tracking',
  'face', 'depth', 'saliency', 'pose',
]

// 上海AI实验室系开源发布标识(开源动态)
const LAB_KW: string[] = [
  '上海ai实验室', '上海ai lab', '上海人工智能实验室',
  '书生', '浦语', '浦医', 'mineru', 'label-llm', 'labellm', 'labelu',
  'opendatalab',
]

// 开源发布动作词
const RELEASE_KW: string[] = ['开源', '开放', '发布', '上线', 'open source', 'open-sourced']

/* ---------------- 工具 ---------------- */

function norm(s: string): string {
  return s.toLowerCase().replace(/\s+/g, ' ')
}

function isBlacklisted(text: string): boolean {
  const t = norm(text)
  return BLACKLIST.some((k) => t.includes(k.toLowerCase()))
}

function hitAny(text: string, kws: string[]): boolean {
  const t = norm(text)
  return kws.some((k) => t.includes(k.toLowerCase()))
}

function fmtTs(ms: number): string | undefined {
  if (!ms || ms <= 0) return undefined
  // epoch 毫秒 → 东八区 "YYYY/M/D HH:mm:ss"
  const d = new Date(ms + 8 * 3600 * 1000)
  const p = (x: number) => String(x)
  return `${d.getUTCFullYear()}/${d.getUTCMonth() + 1}/${d.getUTCDate()} ` +
    `${p(d.getUTCHours()).padStart(2, '0')}:${p(d.getUTCMinutes()).padStart(2, '0')}:${p(d.getUTCSeconds()).padStart(2, '0')}`
}

function fmtArticleDate(dateStr: string): string | undefined {
  const m = String(dateStr).match(/^(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})$/)
  if (!m) return undefined
  return `${m[1]}/${+m[2]}/${+m[3]} 00:00:00`
}

async function fetchJson(
  url: string,
  init?: RequestInit,
): Promise<any | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
        ...init,
        headers: {
          'User-Agent': UA,
          ...(init?.headers ?? {}),
        },
      })
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`)
      return await res.json()
    } catch (e) {
      if (attempt === 1) {
        console.error(`[scraper] fetch 失败 ${url}: ${(e as Error).message}`)
        return null
      }
      await new Promise((r) => setTimeout(r, 1500))
    }
  }
  return null
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/* ---------------- 抓取:动态·精选文章 ---------------- */

async function scrapeFeaturedArticles(): Promise<Entry[]> {
  const data = await fetchJson(FEATURED_URL)
  if (!Array.isArray(data)) return []

  const entries: Entry[] = []
  for (const it of data) {
    const title = String(it?.title ?? '').trim()
    const id = it?.id
    if (!title || id === undefined || id === null) continue

    const t = norm(title)
    if (BLACKLIST.some((k) => t.includes(k.toLowerCase()))) continue

    const visual = VISUAL_KW.some((k) => t.includes(k.toLowerCase()))
    const release = RELEASE_KW.some((k) => t.includes(k.toLowerCase()))
    const lab = LAB_KW.some((k) => t.includes(k.toLowerCase()))
    if (!visual && !(release && lab)) continue

    entries.push({
      title,
      url: `${ARTICLE_BASE}${id}`,
      pubDate: fmtArticleDate(String(it.date ?? '')),
      summary: title,
      source: 'OpenDataLab 动态',
    })
  }
  return entries
}

/* ---------------- 抓取:数据集列表(第 1 页) ---------------- */

interface DatasetItem {
  id?: number
  name?: string
  displayName?: string
  introduction?: { zh?: string; en?: string }
  attrs?: Record<string, unknown>
  publicTime?: number
  createdAt?: number
  updatedAt?: number
}

function datasetRelevant(it: DatasetItem): boolean {
  const attrsStr = JSON.stringify(it.attrs ?? {})
  const blob = norm(
    `${it.displayName ?? ''} ${it.name ?? ''} ` +
      `${it.introduction?.zh ?? ''} ${it.introduction?.en ?? ''} ${attrsStr}`,
  )
  // attrs 标签 combined 形如 "Image | 图像 | 2"、"Multi Modal | 多模态 | 9377"、"CV | CV | 9322"
  const tag =
    /"image|"video|"multimodal|multi modal|多模态|计算机视觉|\bcv\b/.test(norm(attrsStr))
  if (tag) return true
  return VISUAL_KW.some((k) => blob.includes(k.toLowerCase()))
}

async function scrapeDatasets(): Promise<Entry[]> {
  const body = JSON.stringify({ page: 1, pageSize: 60 })
  const data = await fetchJson(DATASETS_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  })
  const list: DatasetItem[] = data?.data?.list
  if (!Array.isArray(list)) return []

  const entries: Entry[] = []
  const seen = new Set<number>()
  for (const it of list) {
    const name = String(it.displayName ?? it.name ?? '').trim()
    // 站点真实详情路由是 /datasets/<namespace>/<name>(如 /datasets/OpenDataLab/SlimPajama-627B,
    // canonical 标签实测确认);数字 id 路由会渲染「私有/暂无数据」
    const path = String(it.name ?? '').trim()
    if (!name || !path || !it.id || seen.has(it.id)) continue
    seen.add(it.id)

    const intro = (it.introduction?.zh || it.introduction?.en || '').trim()
    if (isBlacklisted(`${name} ${intro}`)) continue
    if (!datasetRelevant(it)) continue

    const ts = it.publicTime || it.updatedAt || it.createdAt || 0
    entries.push({
      title: name,
      url: `${DATASET_BASE}${path}`,
      pubDate: fmtTs(ts),
      summary: intro.slice(0, 300),
      source: 'OpenDataLab 数据集',
    })
  }
  return entries
}

/* ---------------- 主流程 ---------------- */

async function main(): Promise<void> {
  const articles = await scrapeFeaturedArticles()
  await sleep(500)
  const datasets = await scrapeDatasets()

  // 按 url 去重
  const seen = new Set<string>()
  const dedup = (e: Entry) => (seen.has(e.url) ? false : (seen.add(e.url), true))

  // 时间倒序(无日期的放最后):解析 "YYYY/M/D HH:mm:ss" 为 UTC-like 键
  const timeKey = (s?: string): number => {
    if (!s) return 0
    const m = s.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})(?: (\d{1,2}):(\d{1,2}):(\d{1,2}))?$/)
    if (!m) return 0
    return (
      +m[1] * 1e10 +
      +m[2] * 1e8 +
      +m[3] * 1e6 +
      +((m[4] ?? 0) * 3600 + +((m[5] ?? 0) * 60) + +(m[6] ?? 0)) * 10
    )
  }
  const all = [...articles, ...datasets]
    .filter((e) => e.title && e.url)
    .filter(dedup)
    .sort((a, b) => timeKey(b.pubDate) - timeKey(a.pubDate))

  if (all.length < 5) {
    console.error(
      `[scraper] 过滤后条目不足 5 条(实际 ${all.length}),拒绝输出`,
    )
    process.exit(1)
  }
  console.log(JSON.stringify(all, null, 2))
}

main().catch((e) => {
  console.error('[scraper] 未捕获异常:', e)
  process.exit(1)
})
