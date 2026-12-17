#!/usr/bin/env tsx
/**
 * web2rss scraper: cnblogs (博客园, https://www.cnblogs.com/)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器):
 * - 首页 https://www.cnblogs.com/ 是全站聚合流(各主题混杂),无单一主题频道;
 *   首页「分类」菜单(#cate-menu,JS 下拉)列出全部网站分类,形如 /cate/<slug>/。
 * - 分类列表页(如 /cate/cg/ 计算机图形学)与首页一样**不是**纯服务端渲染:
 *   静态 HTML 中 #post_list 为空,博文列表由前端 JS 异步加载
 *   (cdn-www.cnblogs.com/js/aggsite-new.min.js 里的 aggSite.loadCategoryPostList)。
 *   每个分类页内嵌一个 window.aggSiteModel 配置,例如:
 *       {"CategoryType":"SiteCategory","ParentCategoryId":4,"CategoryId":106885,
 *        "PageIndex":1,"PageSize":20,"TotalPostCount":20,...,"ItemListActionName":"AggSitePostList"}
 * - 列表数据端点(JSON API,无登录、无 token,普通 UA 即可):
 *       POST https://www.cnblogs.com/AggSite/AggSitePostList
 *       Content-Type: application/json;charset=utf-8, body = 上面的 aggSiteModel
 *     返回 HTML 片段(一段 <article class="post-item"> 列表),每条含:
 *       <a class="post-item-title" href="https://www.cnblogs.com/<user>/p/<id>">标题</a>
 *       <p class="post-item-summary"> 头像 + 摘要文本 ...
 *       <a class="post-item-author"><span>作者</span></a>
 *       <span class="post-meta-item"><span>2026-11-30 15:21</span></span>
 *     首页对应 CategoryType=SiteHome / CategoryId=808 / ItemListActionName=AggSitePostList。
 * - 页面 head 里的官方分类 RSS (feed.cnblogs.com/blog/sitecateogry/<slug>/rss)
 *   实测 2026-12-06 返回 500,不可用,故不用。
 * - 与「机器视觉、OpenCV、视觉算法、缺陷检测」最匹配的板块(均真实浏览器点选确认):
 *     机器学习 /cate/ml/        (AI>机器学习, CategoryId=108776, 238 篇) — 含目标检测/
 *                               Ultralytics/车辆流量统计/CNN 鲁棒性等大量 CV 实践
 *     计算机图形学 /cate/cg/   (其他, CategoryId=106885, 20 篇) — 图像去噪/中值滤波/
 *                               脉冲噪声处理等经典图像处理算法
 *     算法与数据结构 /cate/algorithm/ (其他, CategoryId=108741, 95 篇) — 视觉算法类
 *     实时音视频 /cate/rtc/    (其他, CategoryId=108778, 19 篇) — 视频处理/分析类
 *   明确不用:新闻(news.cnblogs.com)、周边商城(cnblogs.vip/store)、赞助商、求职面试
 *   /cate/job/、非技术区/cate/life/、博问/闪存/班级、程序人生等灌水/招聘/商城栏目。
 *
 * 抓取分支: A. 列表/分页有 JSON API → 直接 POST fetch 该 API(运行期不需要浏览器)。
 *   4 个匹配分类各取第 1 页(每页 20 条,共 80 条候选);若过滤后 <5 条,依次补取
 *   ml/cg 第 2 页(最多加 4 个请求)。全部请求串行,普通 User-Agent,间隔 ~0.4s,
 *   总请求数 4(最多 8)≤ 15 预算。
 *
 * 过滤(宁缺毋滥,title+summary 上判断):
 *   - 白名单:机器视觉/计算机视觉/OpenCV/图像处理/图像识别/目标检测/缺陷检测/
 *     视觉算法/图像分割/点云/立体视觉/深度(相机)/工业视觉/机器视觉/视觉测量/
 *     视觉定位/结构光/图像分类/图像分析/视觉检测/图像去噪/滤波/OCR 等视觉词,
 *     命中 ≥1 才保留;
 *   - 黑名单(直接丢弃):招聘面试(招聘/求职/面试/简历/跳槽/offer)、广告软文
 *     (软文/广告/推广/营销/优惠/折扣/带货/代写)、商城(商城/售价/报价/采购),
 *     灌水站务(签到/抽奖/公告/灌水)。
 *   - 仅保留 href 形如 https://www.cnblogs.com/<user>/p/<id> 的随笔(天然排除
 *     新闻 news.cnblogs.com 等非博客条目);按 URL 去重,按 pubDate 倒序;
 *     <5 条则 exit(1)。
 * 只使用 node 内置模块(fetch),无 npm 依赖。输出 JSON 数组到 stdout,
 * 元素:{title, url, pubDate("YYYY/M/D H:mm:ss"), summary, source}。
 */

const API_URL = 'https://www.cnblogs.com/AggSite/AggSitePostList'
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

type Cat = { label: string; parentId: number; categoryId: number; slug: string }

/** 与机器视觉/视觉算法最匹配的网站分类(bsk 真实浏览器点选观察所得) */
const CATEGORIES: Cat[] = [
  { label: '机器学习', parentId: 108775, categoryId: 108776, slug: 'ml' },
  { label: '计算机图形学', parentId: 4, categoryId: 106885, slug: 'cg' },
  { label: '算法与数据结构', parentId: 4, categoryId: 108741, slug: 'algorithm' },
  { label: '实时音视频', parentId: 4, categoryId: 108778, slug: 'rtc' },
]

const PAGE_SIZE = 20
const TIMEOUT_MS = 20_000
const DELAY_MS = 400

/** 视觉主题白名单:命中标题或摘要任一关键词即视为相关。
 *  注意:3D 图形学「渲染」类文章属于图形学而非机器视觉,不计入(宁缺毋滥)。 */
const TOPIC_WHITELIST = [
  '机器视觉', '计算机视觉', '视觉算法', '缺陷检测', 'opencv', '图像处理', '图像识别',
  '图像分析', '图像分类', '图像去噪', '图像分割', '目标检测', '物体检测',
  '视觉检测', '视觉测量', '视觉定位', '视觉识别', '视觉系统', '视觉方案',
  '图像测量', '图像定位', '图像增强', '图像配准', '图像重建', '图像拼接',
  '工业视觉', '视觉ai', '视觉 ai', 'ai视觉', '视觉模型', '视觉网络',
  '点云', '立体视觉', '双目视觉', '深度相机', '结构光', '3d视觉', '三维视觉',
  '图像滤波', '中值滤波', '高斯滤波', '形态学滤波', '频域滤波',
  '图像压缩', '图像编码', '图像解码', '图像水印', '图像恢复', '图像复原',
  'ocr', '字符识别', '文字识别', '读码', '扫码', '条码识别',
  '视频分析', '视频处理', '视频检测', '视频理解', '视频分割', '视频跟踪',
  '目标跟踪', '行人检测', '车辆检测', '车辆流量', '车牌识别', '人脸',
  '姿态估计', '无人机', '遮挡', 'cnn', 'yolo', 'ultralytics',
  '图像生成', '图像编辑', '图像优化',
]

/** 黑名单:用户明确不关注的栏目/内容,出现即丢弃 */
const BLACKLIST = [
  '招聘', '求职', '面试', '简历', '跳槽', 'offer', '校招', '社招',
  '软文', '广告', '推广', '营销', '优惠', '折扣', '带货', '代写', '售卖',
  '合作', '专业...技术公司', '厂商', '客户案例', '解决方案提供商',
  '商城', '售价', '报价', '采购', '经销商', '招投标', '特价',
  '签到', '抽奖', '公告', '灌水', '站务',
]

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function unescapeHtml(s: string): string {
  return s
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
}

function stripTags(s: string): string {
  return unescapeHtml(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
}

/** POST aggSiteModel → 分类博文 HTML 片段;失败返回 '' */
async function fetchCategoryList(c: Cat, pageIndex: number): Promise<string> {
  const model = JSON.stringify({
    CategoryType: 'SiteCategory',
    ParentCategoryId: c.parentId,
    CategoryId: c.categoryId,
    PageIndex: pageIndex,
    PageSize: PAGE_SIZE,
    TotalPostCount: 0,
    ItemListActionName: 'AggSitePostList',
  })
  try {
    const res = await fetch(API_URL, {
      method: 'POST',
      headers: {
        'User-Agent': UA,
        'Content-Type': 'application/json; charset=utf-8',
        Referer: `https://www.cnblogs.com/cate/${c.slug}/`,
        Accept: 'text/html, */*; q=0.01',
        'X-Requested-With': 'XMLHttpRequest',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
      body: model,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!res.ok) {
      console.error(`[cnblogs] ${c.label} p${pageIndex}: HTTP ${res.status}`)
      return ''
    }
    return await res.text()
  } catch (e) {
    console.error(`[cnblogs] ${c.label} p${pageIndex}: ${String(e)}`)
    return ''
  }
}

type Item = {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
}

type RawItem = Item & { dateSort: string }

/** 解析 AggSitePostList 返回的 <article class="post-item"> 列表 */
function parsePostList(html: string): RawItem[] {
  const items: RawItem[] = []
  const re = /<article class="post-item"[^>]*>[\s\S]*?<\/article>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(html)) !== null) {
    const block = m[0]
    const tm = block.match(/class="post-item-title" href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/)
    if (!tm) continue
    const url = unescapeHtml(tm[1])
    const title = stripTags(tm[2])
    // 只保留 www.cnblogs.com/<user>/p/<id> 的随笔,排除新闻/外链等
    if (!/^https?:\/\/(www\.)?cnblogs\.com\/[^/]+\/p\/\d+/.test(url)) continue
    if (!title) continue
    const sm = block.match(/<p class="post-item-summary">([\s\S]*?)<\/p>/)?.[1] ?? ''
    const summary = stripTags(sm)
    const dm = block.match(/post-meta-item">\s*<span>(\d{4}-\d{2}-\d{2} \d{2}:\d{2})<\/span>/)
    const am = block.match(/class="post-item-author"[^>]*>\s*<span>([^<]+)</)?.[1]
    let pubDate: string | undefined
    if (dm) {
      const [d, t] = dm[1].split(' ') // "2026-11-30" "15:21"
      const [y, mo, da] = d.split('-').map(Number)
      const [hh, mm] = t.split(':').map(Number)
      pubDate = `${y}/${mo}/${da} ${hh}:${String(mm).padStart(2, '0')}:00`
    }
    const dateSort = dm ? dm[1] : ''
    items.push({
      title,
      url,
      pubDate,
      summary: summary || undefined,
      source: am ? `博客园·${am}` : '博客园',
      dateSort,
    })
  }
  return items
}

/** 白名单命中 & 黑名单未命中 & 是视觉相关 */
function isVisionItem(it: Item): boolean {
  const text = (it.title + ' ' + (it.summary ?? '')).toLowerCase()
  if (BLACKLIST.some((w) => text.includes(w))) return false
  return TOPIC_WHITELIST.some((w) => text.includes(w))
}

/** 去重 + 视觉过滤,不产生副作用 */
function filterVision(items: RawItem[]): RawItem[] {
  const seen = new Set<string>()
  const out: RawItem[] = []
  for (const it of items) {
    if (!it.url || seen.has(it.url)) continue
    seen.add(it.url)
    if (isVisionItem(it)) out.push(it)
  }
  return out
}

async function main() {
  const all: RawItem[] = []
  // 第 1 轮:4 个匹配分类各取第 1 页
  for (const c of CATEGORIES) {
    const html = await fetchCategoryList(c, 1)
    const parsed = parsePostList(html)
    console.error(`[cnblogs] ${c.label}(/cate/${c.slug}/) 第1页: ${parsed.length} 条`)
    all.push(...parsed)
    await sleep(DELAY_MS)
  }
  // 第 1 轮过滤后不足 5 条时,兜底补取机器学习与计算机图形学第 2 页
  if (filterVision(all).length < 5) {
    for (const c of CATEGORIES.slice(0, 2)) {
      const html = await fetchCategoryList(c, 2)
      const parsed = parsePostList(html)
      console.error(`[cnblogs] ${c.label}(/cate/${c.slug}/) 第2页: ${parsed.length} 条`)
      all.push(...parsed)
      await sleep(DELAY_MS)
      if (filterVision(all).length >= 5) break
    }
  }
  const result = filterVision(all)
    .sort((a, b) => b.dateSort.localeCompare(a.dateSort))
    .map(({ title, url, pubDate, summary, source }) => ({ title, url, pubDate, summary, source }))
  if (result.length < 5) {
    console.error(`[cnblogs] 过滤后仅 ${result.length} 条,<5,放弃输出`)
    process.exit(1)
  }
  console.log(JSON.stringify(result, null, 2))
}

main().catch((e) => {
  console.error('[cnblogs] fatal:', e)
  process.exit(1)
})
