#!/usr/bin/env tsx
/**
 * web2rss scraper: csdn (CSDN 博客, https://blog.csdn.net/)
 *
 * 站点观察结论(2026-12-05, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - 首页 https://blog.csdn.net/ 在真实浏览器里被 CSDN 的「拼图/滑块」反爬验证
 *   挡住(bsk 只看到 "Please complete puzzle" 遮挡层,~820 个节点不可操作),
 *   无法直接浏览首页栏目。
 * - CSDN 搜索 https://so.csdn.net/so/search?q=...&t=blog 是 JS 渲染的 SPA:
 *   curl 拿到的静态 HTML 仅 6KB、<title> 为空、无任何结果数据;结果列表完全
 *   由前端从后端 JSON API 渲染(bsk network 可见 so.csdn.net/api/v1/* 与 baidu
 *   站内搜索 XHR)。因此静态 HTML 解析(分支 B)不可行。
 * - 干净的列表 JSON API(无需登录、过拼图即可):
 *       GET https://so.csdn.net/api/v3/search?q=<urlencoded>&type=blog&pageSize=30&page=1
 *   返回 { total, result_vos: [...] },每条含:
 *       title(带 <em> 高亮)、url(blog.csdn.net/<user>/article/details/<id>?utm...),
 *       description / digest(AI 摘要)、type:"blog"、create_time(epoch ms)、
 *       create_time_str(CSDN 本地日期 "YYYY-MM-DD",仅到天)、nickname(作者)。
 *   pageSize 参数被忽略,固定返回 ~30 条;sort 参数无效,按相关度排序。
 *   create_time 为 UTC 午夜(=CSDN 本地当天),故 pubDate 精确到天。
 *
 * 抓取分支: A. 列表/分页有 JSON API → 直接 fetch 该 API(运行期不需要浏览器)。
 *   用 7 个主题查询覆盖用户关注的 6 个方向(读码OCR / 定位与测量 / 3D视觉 /
 *   缺陷检测 / 边缘视觉 / 开源视觉),每查询取第 1 页,顺序执行、正常 User-Agent、
 *   请求间隔 ~0.6s、每请求失败重试 1 次;共 7 个请求(≤15 预算)。
 *
 * 过滤(宁缺毋滥,要求 title+digest 命中任一主题词且不在黑名单):
 *   - 仅保留 type===blog 且 url 为 blog.csdn.net/<user>/article/details/<id> 的
 *     真博客文章 → 天然排除 download.csdn.net(产品/资源商城)、ask.csdn.net(灌水问答)、
 *     课程/社区/模型市场等。
 *   - 主题白名单(读码/扫码/二维码/OCR、定位/测量/标定、3D/点云/结构光、
 *     缺陷/瑕疵/裂纹/表面检测、边缘计算/jetson、opencv/机器视觉/工业视觉/缺陷检测…)
 *     命中 ≥1 才保留。
 *   - 黑名单直接丢弃:企业招聘(招聘/岗位/面试/求职/简历)、广告软文(软文/广告/
 *     推广/营销/折扣/算力/礼包)、产品商城(商城/报价/采购/经销商/招投标)、
 *     灌水水文(签到/积分/求大佬/小白/灌水/公告/吐槽)、前端/非视觉(前端/小程序/
 *     vue/react/安卓/数据库/运维/微服务/区块链…)。注意:用户要的是「教程实践基准」,
 *     故「教程」不在黑名单(区别于纯资源下载站)。
 *   - 按 create_time 归一化为绝对 URL + 文章 id 去重;按 pubDate 倒序;不足 5 条 exit(1)。
 * 只使用 node 内置模块(fetch),无 npm 依赖。输出 JSON 数组到 stdout。
 */

const API = 'https://so.csdn.net/api/v3/search'
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

/** 7 个主题查询:覆盖用户关注的 6 个方向(读码OCR / 定位测量 / 3D / 缺陷 / 边缘 / 开源) */
const QUERIES: string[] = [
  '读码',                       // 读码 OCR(扫码/二维码)
  '工业 OCR 识别',              // OCR
  '机器视觉 缺陷检测',          // 缺陷检测
  '3D视觉 工业',                // 3D 视觉
  '机器视觉 定位 测量',         // 定位与测量
  '边缘计算 视觉',              // 边缘视觉
  '开源 机器视觉',              // 开源视觉
]

/** 主题白名单:命中任一(在 title+digest 里,小写)即视为与工业视觉关注点相关 */
const TOPIC = [
  // 读码 / OCR
  '读码', '扫码', '二维码', '条码', '一维码', '数据矩阵', 'datamatrix', 'ocr',
  // 定位与测量
  '定位', '测量', '标定', '尺寸', '精密', '三维测量', '视觉定位',
  // 3D 视觉
  '3d', '三维', '点云', '深度图', '结构光', '立体视觉',
  // 缺陷检测
  '缺陷', '瑕疵', '裂纹', '破损', '断丝', '表面检测', '外观检测', '质检', '不良',
  // 边缘视觉
  '边缘计算', '边缘视觉', 'jetson', '嵌入式视觉', '边缘推理', '边缘部署', '端侧', '视觉芯片', '边缘设备',
  // 开源 / 工具 / 核心领域
  'opencv', 'halcon', 'vision master', 'yolo', '深度学习', 'deep learning', 'pytorch', 'open3d', '机器视觉', '工业视觉', '视觉算法', 'machine vision', '视觉系统', '视觉识别', '视觉测量',
]

/** 黑名单:命中任一词即丢弃(企业招聘 / 广告软文 / 产品商城 / 灌水水文 / 前端非视觉) */
const BLACK = [
  // 企业招聘
  '招聘', '岗位', '面试', '求职', '简历', '薪酬', '待遇', '兼职', '外包', '内推',
  // 广告软文 / 营销
  '软文', '广告', '推广', '营销', '赞助', '折扣', '优惠', '促销', '抽奖', '报名', '礼包', '算力币', '算力', '会员日', '开通', '抢购', '限时', '新人礼包',
  // 产品商城 / 商务
  '商城', '店铺', '购物车', '下单', '报价', '采购', '招投标', '供应商', '经销', '代理', '销售', '批发', '零售',
  // 课程 / 培训(付费课程=广告/商城)
  '培训', '学费', '训练营', '公开课', '直播课',
  // 前端 / 非视觉技术
  '前端', '小程序', 'uniapp', 'vue', 'react', 'angular', 'weex', 'android', '安卓', 'webapp', '数据库', 'mysql', 'redis', 'kubernetes', 'k8s', '运维', 'spring', '微服务', '区块链', '大数据平台',
  // 灌水水文
  '签到', '积分', '求大佬', '求推荐', '求教', '求助', '小白', '萌新', '新人', '报到', '吐槽', '水贴', '公告', '灌水', '闲聊',
]

type Entry = { title: string; url: string; pubDate?: string; summary?: string; source?: string }

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
}

/** 去掉 <em> 高亮等标签 + HTML 实体 + 压缩空白 */
function cleanText(s: string | null | undefined): string {
  if (!s) return ''
  return decodeEntities(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
}

/** 把 epoch ms 或 "YYYY-MM-DD"/"YYYYMMDD" 归一成 "YYYY/M/D 00:00:00"(CSDN 本地=东八区,仅到天) */
function toPubDate(v: unknown): string | undefined {
  const s = String(v ?? '').trim()
  let m = s.match(/^(\d{4})\D(\d{1,2})\D(\d{1,2})$/) // YYYY-MM-DD (CSDN 本地日期,直接用)
  if (!m && /^\d{13}$/.test(s)) {
    // epoch ms(UTC 午夜)→ 东八区本地日期
    const d = new Date(+s)
    d.setMinutes(d.getMinutes() + d.getTimezoneOffset() + 480)
    m = [String(d.getFullYear()), String(d.getMonth() + 1), String(d.getDate())]
  }
  if (!m) return undefined
  return `${+m[1]}/${+m[2]}/${+m[3]} 00:00:00`
}

function matchesBlacklist(text: string): boolean {
  const low = text.toLowerCase()
  return BLACK.some((k) => low.includes(k))
}

function matchesTopic(text: string): boolean {
  const low = text.toLowerCase()
  return TOPIC.some((k) => low.includes(k))
}

async function fetchSearch(q: string): Promise<any[]> {
  const url = `${API}?q=${encodeURIComponent(q)}&type=blog&pageSize=30&page=1`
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
          Referer: 'https://so.csdn.net/',
        },
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data: any = await res.json()
      const vos = Array.isArray(data?.result_vos) ? data.result_vos : []
      return vos
    } catch (e) {
      lastErr = e
      if (attempt === 0) await new Promise((r) => setTimeout(r, 1500))
    } finally {
      clearTimeout(timer)
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
}

async function main(): Promise<void> {
  const out: Entry[] = []
  const seen = new Set<string>() // 按文章 id 去重(跨查询重复)

  for (const q of QUERIES) {
    let vos: any[]
    try {
      vos = await fetchSearch(q)
    } catch (e) {
      console.error(`[skip] q="${q}": ${(e as Error).message}`)
      continue
    }
    for (const v of vos) {
      const rawUrl: string = v?.url || ''
      const m = rawUrl.match(/blog\.csdn\.net\/([A-Za-z0-9_\-]+)\/article\/details\/(\d+)/)
      if (!m) continue // 非博客文章(下载/商城/问答/社区/课程等) → 丢弃
      const url = `https://blog.csdn.net/${m[1]}/article/details/${m[2]}`
      if (seen.has(url)) continue
      const title = cleanText(v?.title)
      if (!title) continue
      const digest = cleanText(v?.description ?? v?.digest)
      const text = `${title} ${digest}`.toLowerCase()
      if (matchesBlacklist(text)) continue // 招聘/广告/商城/灌水/前端非视觉 → 丢弃
      if (!matchesTopic(text)) continue // 与关注主题不相关 → 丢弃
      seen.add(url)
      const nickname = cleanText(v?.nickname)
      out.push({
        title,
        url,
        pubDate: toPubDate(v?.create_time_str ?? v?.create_time),
        summary: digest || undefined,
        source: nickname ? `CSDN博客 · ${nickname}` : 'CSDN博客',
      })
    }
    await new Promise((r) => setTimeout(r, 600)) // 请求间隔,克制抓取
  }

  // 按日期倒序(新条目在前),无日期者排最后
  const ts = (s?: string): number => {
    const m = s?.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})/)
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : 0
  }
  out.sort((a, b) => ts(b.pubDate) - ts(a.pubDate))

  const top = out.slice(0, 40)
  if (top.length < 5) {
    console.error(`fail: 与工业视觉相关的条目不足 5 条(仅 ${top.length} 条)`)
    process.exit(1)
  }
  process.stdout.write(JSON.stringify(top, null, 2) + '\n')
}

main().catch((e) => {
  console.error(`fatal: ${(e as Error).message}`)
  process.exit(1)
})
