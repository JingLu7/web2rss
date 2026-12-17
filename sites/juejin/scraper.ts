#!/usr/bin/env tsx
/**
 * web2rss scraper: juejin (https://juejin.cn/)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - 首页是 JS 渲染的个性化推荐流:静态 HTML 无文章列表,列表走
 *   `POST https://api.juejin.cn/recommend_api/v1/article/recommend_all_feed`
 *   (aid=2608,依赖 msToken/a_bogus 等浏览器签名参数),且内容与登录态/
 *   个性化强相关 —— 不作为数据源。
 * - 站内搜索走干净 JSON API(在 bsk network 面板确认,并直接 curl 验证
 *   无需任何浏览器 token/cookie):
 *     GET https://api.juejin.cn/search_api/v1/search
 *         ?aid=2608&uuid=&spider=0&query=<关键词>&id_type=0
 *         &cursor=<游标>&limit=20&search_type=0&sort_type=1&version=1
 *   - `sort_type=0/3`=综合(相关性)排序,`sort_type=1`=**时间倒序**(RSS 需要的);
 *   - 分页用上一页响应里的 `cursor` 字符串 + `limit`(实测 20 条/页),
 *     `has_more` 指示是否还有下一页;
 *   - `id_type=0` 为全部结果,其中文章条目 `result_type==2`,
 *     (实测 `id_type=1` 反而只返回用户,`id_type=2` 同 0,故固定 0 并只取 result_type==2);
 *   - 文章字段在 `result_model.article_info`:article_id / title /
 *     brief_content(摘要)/ ctime(Unix 秒字符串,可精确转 pubDate)/
 *     以及 result_model.tags(标签名数组)、author_user_info.user_name(作者)。
 *     注意:`link_url` 对新文章普遍为空串 —— 不可依赖;文章 URL 一律由
 *     article_id 构造为 https://juejin.cn/post/<id>(实测 200,im 域名为旧域)。
 * - 与关注点最匹配的入口 = 以视觉关键词检索该搜索 API(覆盖:机器视觉、
 *   视觉算法、CV/目标检测/分割教程、视觉模型部署与工业实践,sort_type=1
 *   保证拿到最新内容)。
 *   明确不用:课程(课程售卖/引流)、招聘/求职帖(避雷公司/岗位/面试)、
 *   厂商选型报价软文(LED 光源/滤光片/标定板品牌营销)、沸点(短帖灌水)、
 *   首页个性化热点(大模型排名扯淡等与视觉无关热点) —— 全部不进数据源。
 *
 * 抓取分支: A. 列表/分页有 JSON API → 直接 fetch 该 API(运行期不需要浏览器)。
 *   1) 用 9 个视觉关键词各取第 1 页(limit=20,sort_type=1 时间倒序),
 *      串行抓取、正常 UA、间隔 500ms;
 *   2) 只保留 result_type==2(文章),按 article_id / url 合并去重;
 *   3) 相关性 + 排除过滤(宁缺毋滥):
 *        - 保留: 标题/标签命中强视觉词 ≥1(机器视觉/计算机视觉/目标检测/
 *          图像分割/YOLO/OpenCV/RKNN/kmeans 类 3D 视觉/相机/标定/OCR 等);
 *          标题只有弱视觉词(视觉/视觉部署/CV)时需摘要再补一个载体证据;
 *        - 丢弃: 招聘求职(岗位/面试/薪资/避雷公司/简历/招聘)、
 *          课程资料售卖(源码课/课程分享/免费下载/公众号/二维码/999it/
 *          电话/订购/微信/QQ 群)、厂商营销(解决方案/助力/就选/发布会/
 *          旗舰/新一代/选型+品牌报价)、广告软文特征;
 *      同标题(去空白/去除尾部营销词)只保留 ctime 最新一条,防厂商换号重发。
 *   4) 按 ctime 倒序,取前 30 条输出 JSON 数组到 stdout。
 *
 * 产出: ≥5 条机器视觉/视觉算法/CV 模型部署相关技术文章(pubDate 形如
 *   "YYYY/M/D H:mm:ss",UTC+8;url 均为 https 绝对地址,source=作者名)。
 * 请求预算: 9(关键词搜索,各 1 页)+ 每关键词失败重试最多 1 次 ≈ ≤12 个请求,串行。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const API = 'https://api.juejin.cn/search_api/v1/search'
const AID = '2608' // 掘金 Web 端 aid(bsk network 面板确认)
const LIMIT = 20
const SORT_BY_TIME = 1 // sort_type=1 → 时间倒序
const TIMEOUT_MS = 20_000
const SLEEP_MS = 500
const MAX_ITEMS = 30
const MIN_ITEMS = 5

// 视觉关键词 → 搜索召回(覆盖:机器视觉、视觉算法、CV 模型部署与工业实践)
const KEYWORDS = [
  '机器视觉',
  '计算机视觉',
  '视觉算法',
  '目标检测',
  '图像分割',
  'YOLO',
  'OpenCV',
  '工业相机',
  '视觉部署',
]

/**
 * 强视觉词:机器视觉/CV 任务与工具本身。命中 title 或 tags 即视为相关
 * (搜索召回本身已被上面 9 个关键词圈定,这里只是防"蹭词"噪声)。
 */
const VISION_STRONG = [
  '机器视觉', '计算机视觉', '视觉算法', '视觉模型', '视觉系统', '视觉检测',
  '视觉识别', '视觉感知', '视觉任务', '视觉标定', '视觉大模型', '视觉语言',
  '三维视觉', '立体视觉', '深度估计', '点云', '光流', '视觉里程计',
  '目标检测', '目标识别', '目标跟踪', '图像分割', '图像识别', '图像分类',
  '图像处理', '图像配准', '图像复原', '图像增强', '缺陷检测', '表面检测',
  '相机标定', '手眼标定', '机器视觉相机', '工业相机', '工业视觉',
  '视觉相机', '视觉光源',
  'yolo', 'opencv', 'rknn', 'tensorrt', 'halcon', 'vit', 'resnet', 'cnn',
  'ocr', '人脸识别', '人脸检测', '车道线', '字符识别', '车牌识别',
  '深度学习', '神经网络', '卷积网络',
]
/** 弱视觉词:单凭它不够(比如"视觉"偶尔出现在"视觉化设计") */
const VISION_WEAK = ['视觉', 'cv model', 'cv 模型', '模型部署', '视觉部署']
/** 弱词条目需要的载体补充证据(摘要或标签中出现) */
const VISION_CARRIER_RE = /(图像|相机|检测|分割|识别|标定|缺陷|相机|打光|光源|视觉|相机|3d|点云|深度|ocr)/i

// 招聘/求职/公司避雷帖 —— 用户明确不关注
const JOB_RE = /(招聘|诚聘|急招|岗位|面试题|面试经验|面试总结|薪资|月薪|年薪|待遇|简历|求职|offer|\bhr\b|加入我们|团队(扩|扩招))/i
// 课程/资料/知识付费售卖
const COURSE_RE = /(源码课|课程分享|课程介绍|课程推荐|公开课|训练营|免费(领取|下载)|资料(包|分享)|公众号|后台回复|微信(扫码|群|号)|扫码|二维码|\bqq群\b|qq群|电话[:：]|订购|下单|优惠(券)?|限时(免费|特价)|999it|学习通|网盘(链接|提取))/i
// 厂商营销软文(光源/滤光片/标定板/相机品牌 + 产品话术)。
// "选型"仅在与营销上下文组合时视为软文(单独"相机如何选型"是工程教程,保留)。
const VENDOR_RE = /(解决方案|助力|赋能(生产|制造|工厂|行业|企业)|就选|旗舰|新一代|正式发布|发布会|新品(上市|首发)|招商|代理(商)?|经销|批发|现货|出厂价|报价|选型避坑|选型指南|光效测试|打光为什么决定)/i
// 广告/引流通用特征
const SPAM_RE = /(商务合作|联系我们|官方(下载|渠道|门店)|热线|客服(电话)?|官网(地址)?|推广|软文|广告位)/
// 注:掘金上大量"xx 光源"软文用词重复,命中 VENDOR_RE 即弃,宁缺毋滥。

interface ArticleInfo {
  article_id?: string
  title?: string
  link_url?: string
  brief_content?: string
  ctime?: string
}
interface Src {
  article_id: string
  title: string
  url: string
  ctime: number
  brief: string
  tags: string
  author: string
}

function cleanText(s: unknown) {
  return String(s ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function normUrl(u: string) {
  let r = String(u || '').trim()
  if (!r) return ''
  if (r.startsWith('//')) r = 'https:' + r
  if (r.startsWith('http://')) r = 'https://' + r.slice(7)
  if (!/^https:\/\//.test(r)) return '' // 必须绝对 https 地址
  // juejin.im → juejin.cn(im 域名为旧域,现 301 到 cn)
  r = r.replace('juejin.im', 'juejin.cn')
  return r
}

/** Unix 秒 → "YYYY/M/D H:mm:ss"(UTC+8,与站点内容时区一致) */
function toPubDate(unixSec: number) {
  if (!Number.isFinite(unixSec) || unixSec <= 0) return ''
  const d = new Date(unixSec * 1000 + 8 * 3600 * 1000)
  const y = d.getUTCFullYear()
  const mo = d.getUTCMonth() + 1
  const dd = d.getUTCDate()
  const h = d.getUTCHours()
  const mi = String(d.getUTCMinutes()).padStart(2, '0')
  const se = String(d.getUTCSeconds()).padStart(2, '0')
  return `${y}/${mo}/${dd} ${h}:${mi}:${se}`
}

async function fetchKeyword(keyword: string): Promise<Src[]> {
  const url = `${API}?aid=${AID}&uuid=&spider=0&query=${encodeURIComponent(keyword)}&id_type=0&cursor=0&limit=${LIMIT}&search_type=0&sort_type=${SORT_BY_TIME}&version=1`
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          'Accept': 'application/json, text/plain, */*',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'Referer': 'https://juejin.cn/',
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      if (!res.ok) return []
      const body = (await res.json()) as {
        err_no?: number
        data?: {
          result_type?: number
          result_model?: {
            article_info?: ArticleInfo
            tags?: { tag_name?: string }[]
            author_user_info?: { user_name?: string }
          }
        }[]
      }
      const out: Src[] = []
      for (const it of body?.data ?? []) {
        if (it.result_type !== 2) continue // 只要文章
        const rm = it?.result_model
        const ai = rm?.article_info
        if (!ai?.article_id || !ai.title) continue
        // link_url 对新文章常为空(实测普遍为 ""),文章 URL 一律由 id 构造;
        // 若 link_url 非空且为 /post/ form,也归一到 cn 域名。
        const url =
          (ai.link_url ? normUrl(ai.link_url) : '') ||
          `https://juejin.cn/post/${ai.article_id}`
        out.push({
          article_id: ai.article_id,
          title: cleanText(ai.title),
          url,
          ctime: Number(ai.ctime) || 0,
          brief: cleanText(ai.brief_content),
          tags: (rm?.tags ?? []).map((t) => t?.tag_name ?? '').filter(Boolean).join(' '),
          author: cleanText(rm?.author_user_info?.user_name),
        })
      }
      return out
    } catch {
      if (attempt === 0) await sleep(1500)
    }
  }
  return []
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms))
}

function hitsAny(text: string, terms: string[]): number {
  const t = text.toLowerCase()
  let n = 0
  for (const term of terms) {
    if (t.includes(term.toLowerCase())) n++
  }
  return n
}

/** 视觉相关性:强词命中 title/tags 即保留;弱词需摘要载体佐证 */
function isVision(it: Src): boolean {
  if (hitsAny(`${it.title} ${it.tags}`, VISION_STRONG) >= 1) return true
  if (hitsAny(it.title, VISION_WEAK) >= 1 && VISION_CARRIER_RE.test(`${it.tags} ${it.brief}`)) return true
  return false
}

function isExcluded(it: Src): boolean {
  const all = `${it.title} ${it.tags} ${it.brief}`
  if (JOB_RE.test(all)) return true
  if (COURSE_RE.test(all)) return true
  if (VENDOR_RE.test(all)) return true
  if (SPAM_RE.test(all)) return true
  return false
}

function main(): void {
  void (async () => {
    // 1) 关键词串行搜索,按 article_id 合并去重
    const byId = new Map<string, Src>()
    for (const kw of KEYWORDS) {
      const items = await fetchKeyword(kw)
      for (const s of items) {
        if (!byId.has(s.article_id)) byId.set(s.article_id, s)
      }
      await sleep(SLEEP_MS)
    }

    if (byId.size === 0) {
      console.error('juejin scraper: 搜索 API 全部失败或无结果')
      process.exit(1)
    }

    // 2) 相关性 + 排除过滤(宁缺毋滥)
    let good = [...byId.values()].filter((it) => isVision(it) && !isExcluded(it))

    // 3) 同标题(去空白比较)只保留 ctime 最新一条(防厂商多账号重发)
    {
      const byTitle = new Map<string, Src>()
      for (const it of good) {
        const k = it.title.replace(/\s+/g, '')
        const prev = byTitle.get(k)
        if (!prev || it.ctime >= prev.ctime) byTitle.set(k, it)
      }
      good = [...byTitle.values()]
    }

    // 4) 按发布时间倒序,取前 MAX_ITEMS 输出
    good.sort((a, b) => b.ctime - a.ctime)
    const out = good.slice(0, MAX_ITEMS).map((it) => ({
      title: it.title,
      url: it.url,
      pubDate: toPubDate(it.ctime) || undefined,
      summary: it.brief || undefined,
      source: it.author || '掘金',
    }))

    if (out.length < MIN_ITEMS) {
      console.error(`juejin scraper: 过滤后仅 ${out.length} 条,不足 ${MIN_ITEMS} 条(候选 ${byId.size})`)
      process.exit(1)
    }
    process.stdout.write(JSON.stringify(out, null, 2) + '\n')
  })()
}

main()
