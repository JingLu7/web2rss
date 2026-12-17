#!/usr/bin/env tsx
/**
 * web2rss scraper: jiqizhixin (机器之心, https://www.jiqizhixin.com/)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - www.jiqizhixin.com 的所有 HTML 页面(首页、/articles 文章库、搜索、/graphql
 *   POST)对无浏览器的 curl 直接返回 Cloudflare Turnstile 质询页(<title>机器之心·数据
 *   服务</title>, ~3.4KB 空壳),静态 HTML 解析(分支 B)不可行。
 * - 真实浏览器中首页正常渲染。首页「文章库」组件走 JSON API:
 *       GET https://www.jiqizhixin.com/api/article_library/articles.json?sort=time
 *   返回最近 20 篇原创文章(与 JS bundle 中硬编码的首页请求一致;page/per 参数被
 *   服务端忽略,固定 20 条),字段:id、title、category(industry|practice)、
 *   slug、tagList[]、author、publishedAt("YYYY/MM/DD HH:mm")、content(150 字
 *   摘要)、source。文章 URL 为 https://www.jiqizhixin.com/articles/<slug>。
 * - 「SOTA!模型」(机器之心自有模型/产品榜单,与用户关注的「产品发布」最对口)
 *   走可分页 JSON API(真实浏览器 network 可见 sota.jiqizhixin.com XHR):
 *       GET https://sota.jiqizhixin.com/api/v2/sota/terms?order=generationAt&per=50&page=N
 *   返回 {success, data[], totalCount, currentPage, totalPages, hasNextPage};
 *   data[].source 含 name、slug、category[]、summary(摘要)、generationAt(epoch
 *   秒,UTC)。per/page 生效(totalPages≈1250),条目详情 URL 为
 *   https://sota.jiqizhixin.com/sota/<slug>(浏览器内可正常渲染详情页)。
 * - /graphql 的 column 栏目流(PaperWeekly、我爱计算机视觉等)可用(需页面内
 *   CSRF 令牌),但顶级 articles 查询未登录返回 500、且栏目多为第三方公众号
 *   转载(偏软文/灌水属性),故不采用。
 *
 * 抓取分支: A. 列表/分页有 JSON API → 直接 fetch 该 API(运行期不需要浏览器)。
 *   共 3 个请求、顺序执行、正常 User-Agent、请求间隔 ~0.5s,单请求失败重试 1 次,
 *   最坏 ~6 请求,远小于 15 预算:
 *     1) 文章库最近 20 篇(机器之心原创,覆盖「行业动态/观点趋势」)
 *     2) SOTA 模型榜单第 1 页 per=50
 *     3) SOTA 模型榜单第 2 页 per=50(覆盖「产品发布」)
 *
 * 过滤(宁缺毋滥,只保留与「视觉大模型、机器视觉、多模态算法的行业动态、观点
 *   趋势与产品发布」相关的条目):
 *   - 关键词白名单:在(标题+标签+摘要,小写)中命中 ≥2 个不同关键词才保留 ——
 *     视觉/图像/视频/多模态/视觉语言/VLM/VLA/OCR/3D·三维·点云·深度/世界模型/
 *     具身·机器人/自动驾驶/目标检测·图像分割/文生图·图像生成·视频生成/
 *     computer vision/machine vision 等。单一弱信号(纯 TTS、AI4S、纯 LLM 条目
 *     仅含"扩散/omni/多模态/3D"之一)被拒。
 *   - 黑名单直接丢弃:广告软文(推广/营销/报名/优惠/促销/课程/直播课/福利/
 *     抽奖)、商城(商城/购物车/下单/购买/优惠券)、招聘(招聘/岗位/面试/求职/
 *     简历/校招/社招)、灌水(灌水/签到/打卡/求推荐)。
 *   - SOTA 条目按归一化模型名去重(同一模型多次上榜只留最新);SOTA 摘要中若
 *     命中「招聘/优惠券」等黑名单词同样丢弃。
 *   - pubDate: 文章 publishedAt → "YYYY/M/D HH:mm:00";SOTA generationAt(epoch
 *     秒,UTC)→ 东八区 "YYYY/M/D HH:mm:ss"。
 *   - 按时间倒序,不足 5 条 exit(1)。只使用 node 内置模块(fetch),输出 JSON
 *     数组到 stdout。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const ARTICLES_API = 'https://www.jiqizhixin.com/api/article_library/articles.json?sort=time'
const SOTA_API = 'https://sota.jiqizhixin.com/api/v2/sota/terms'

/**
 * 关注主题白名单:视觉大模型 / 机器视觉 / 多模态算法(行业动态、观点趋势、产品发布)。
 * 判定规则:命中 ≥2 个不同关键词才保留(单一弱信号如"扩散/omni/多模态/3d"
 * 的泛模型、TTS、AI4S 条目会因只有 1 个命中而被丢弃)。
 */
const TOPIC: Array<string | RegExp> = [
  // 视觉 / 机器视觉核心
  '视觉', '图像', '视频', '相机', '画面', '视野', '图文',
  '视觉传感', '视觉算法', '视觉感知', '视觉理解', '视觉定位', '视觉跟踪', '视觉检测',
  '视觉模型', '视觉大模型', '纯视觉', '视觉基础', '机器视觉',
  /\b(machine|computer)\s+vision\b/,
  // 具体任务
  '目标检测', '图像分割', '语义分割', '实例分割', '行人重', '重识别', '姿态估计', '人体解析',
  '点云', '三维', '深度图', '深度估计', '单目', '双目', '立体视觉', '空间关系', '相机运动',
  /\b3d\b/,
  '文字识别', '文档解析',
  '视频理解', '视频生成', '图像生成', '文生图', '图像编辑',
  // 多模态 / 视觉语言
  '多模态', '多模输入',
  /\b(ocr|multimodal|vlm|omni|vla|vision[- ]language)\b/,
  '视觉语言',
  // 世界模型 / 具身 / 自动驾驶(视觉密集方向)
  '世界模型', 'world model', '具身', '机器人', '自动驾驶',
  /\b(robot|autonomous driving|perception)\b/,
]

/** 黑名单:广告软文 / 商城 / 招聘 / 灌水 → 命中即丢弃 */
const BLACK = [
  // 招聘
  '招聘', '岗位', '面试', '求职', '简历', '校招', '社招', '内推',
  // 广告软文 / 营销
  '软文', '广告', '推广', '营销', '报名', '优惠', '促销', '折扣', '抽奖', '福利', '免费领', '领取', '会员日', '直播课', '特训营',
  // 商城 / 商务
  '商城', '购物车', '下单', '购买', '优惠券', '采购',
  // 灌水
  '灌水', '签到', '打卡', '求推荐', '求教', '求教大', '小白求',
]

type Entry = { title: string; url: string; pubDate?: string; summary?: string; source?: string }

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/** epoch 秒(UTC)→ 东八区 "YYYY/M/D HH:mm:ss" */
function epochToPubDate(epochSec: number | null | undefined): string | undefined {
  if (!epochSec) return undefined
  const d = new Date((Number(epochSec) + 8 * 3600) * 1000)
  return `${d.getUTCFullYear()}/${d.getUTCMonth() + 1}/${d.getUTCDate()} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`
}

/** "YYYY/MM/DD HH:mm" → "YYYY/M/D HH:mm:00" */
function articleToPubDate(s: string | null | undefined): string | undefined {
  const m = String(s ?? '').match(/^(\d{4})[/\-](\d{1,2})[/\-](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2}))?/)
  if (!m) return undefined
  const [, y, mo, d, h = '0', mi = '0'] = m
  return `${+y}/${+mo}/${+d} ${pad2(+h)}:${pad2(+mi)}:00`
}

function cleanText(s: string | null | undefined): string {
  if (!s) return ''
  return s.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim()
}

/** 主题相关:命中 ≥2 个不同关键词(避免"扩散/omni/3d/多模态"等单一弱信号的误召) */
function hitsTopic(text: string): boolean {
  const low = text.toLowerCase()
  let hits = 0
  for (const k of TOPIC) {
    const matched = typeof k === 'string' ? low.includes(k.toLowerCase()) : k.test(low)
    if (matched) hits++
    if (hits >= 2) return true
  }
  return false
}

function hitsBlacklist(text: string): boolean {
  const low = text.toLowerCase()
  return BLACK.some((k) => low.includes(k.toLowerCase()))
}

async function fetchJson(url: string): Promise<any> {
  let lastErr: unknown
  for (let attempt = 0; attempt < 2; attempt++) {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 20000)
    try {
      const res = await fetch(url, {
        redirect: 'follow',
        signal: ctrl.signal,
        headers: {
          'User-Agent': UA,
          Accept: 'application/json, text/javascript, */*;q=0.01',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      // 防御 Turnstile 质询页混入 JSON API(HTML 会直接抛错)
      const text = await res.text()
      const j = JSON.parse(text)
      if (j && j.success === false) throw new Error('API success=false')
      return j
    } catch (e) {
      lastErr = e
      if (attempt === 0) await new Promise((r) => setTimeout(r, 1200))
    } finally {
      clearTimeout(timer)
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
}

async function main(): Promise<void> {
  const out: Entry[] = []
  const seenUrl = new Set<string>()
  const seenSotaName = new Set<string>()

  // ---- 1) 文章库:最近 20 篇原创文章(行业动态 / 观点趋势) ----
  let articlesJson: any
  try {
    articlesJson = await fetchJson(ARTICLES_API)
  } catch (e) {
    console.error(`[fatal] 文章库 API 失败: ${(e as Error).message}`)
    process.exit(1)
  }
  const arts: any[] = Array.isArray(articlesJson?.articles) ? articlesJson.articles : []
  for (const a of arts) {
    const slug: string = a?.slug || ''
    if (!/^\d{4}-\d{2}-\d{2}/.test(slug)) continue
    const url = `https://www.jiqizhixin.com/articles/${slug}`
    if (seenUrl.has(url)) continue
    const title = cleanText(a?.title)
    if (!title) continue
    const tags = Array.isArray(a?.tagList) ? a.tagList.join(' ') : ''
    const summary = cleanText(a?.content)
    const text = `${title} ${tags} ${summary}`
    if (hitsBlacklist(text)) continue // 广告软文/商城/招聘/灌水 → 丢弃
    if (!hitsTopic(text)) continue // 与视觉/多模态关注点不相关 → 丢弃
    seenUrl.add(url)
    out.push({
      title,
      url,
      pubDate: articleToPubDate(a?.publishedAt),
      summary: summary || undefined,
      source: '机器之心',
    })
  }

  await new Promise((r) => setTimeout(r, 500))

  // ---- 2) SOTA 模型榜单 第 1、2 页(产品发布,per=50) ----
  for (const page of [1, 2]) {
    let sotaJson: any
    try {
      sotaJson = await fetchJson(`${SOTA_API}?order=generationAt&per=50&page=${page}`)
    } catch (e) {
      console.error(`[skip] SOTA p${page}: ${(e as Error).message}`)
      continue
    }
    const data: any[] = Array.isArray(sotaJson?.data) ? sotaJson.data : []
    for (const item of data) {
      const src = item?.source || {}
      const slug: string = src?.slug || ''
      const name = cleanText(src?.name)
      if (!slug || !name) continue
      const url = `https://sota.jiqizhixin.com/sota/${slug}`
      const key = name.toLowerCase().replace(/\s+/g, '')
      if (seenSotaName.has(key)) continue // 同模型多次上榜 → 只留最新
      const summary = cleanText(src?.summary)
      const cats = Array.isArray(src?.category) ? src.category.join(' ') : ''
      const text = `${name} ${cats} ${summary}`
      if (hitsBlacklist(text)) continue
      if (!hitsTopic(text)) continue
      seenSotaName.add(key)
      seenUrl.add(url)
      out.push({
        title: name,
        url,
        pubDate: epochToPubDate(src?.generationAt),
        summary: summary || undefined,
        source: '机器之心 · SOTA!模型',
      })
    }
    await new Promise((r) => setTimeout(r, 500)) // 克制抓取
  }

  // 按时间倒序(无日期排最后),去重兜底
  const ts = (s?: string): number => {
    const m = s?.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2}) (\d{1,2}):(\d{1,2})/)
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], Number(m[5])) : 0
  }
  out.sort((a, b) => ts(b.pubDate) - ts(a.pubDate))

  const top = out.slice(0, 30)
  if (top.length < 5) {
    console.error(`fail: 与视觉/多模态相关的条目不足 5 条(仅 ${top.length} 条)`)
    process.exit(1)
  }
  process.stdout.write(JSON.stringify(top, null, 2) + '\n')
}

main().catch((e) => {
  console.error(`fatal: ${(e as Error).message}`)
  process.exit(1)
})
