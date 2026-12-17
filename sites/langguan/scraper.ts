#!/usr/bin/env tsx
/**
 * web2rss scraper: langguan (朗观视觉 / 朗观机器视觉, https://www.langguan-vision.com/)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk 真实浏览器 + curl 直连验证):
 * - 企业官网(CMS 整页服务端渲染,无 WAF、无 XHR 列表):
 *   bsk 打开首页及 /news/ 时 DOM 与 curl 抓到的静态 HTML 完全一致,
 *   列表/分页均为整页跳转,未观察到 JSON API。
 *   → 分支 B: fetch 列表页 + 正则解析(运行期不需要浏览器)。
 * - 导航结构(顶部"新闻中心"下拉 + 各列表页侧栏):
 *     /news/  新闻中心总列表(catid=16, 分页 /news/list_16_N/, 共 780 页, 前几页基本是 SEO 城市软文)
 *     /hyxw/  行业新闻  (catid=11, 分页 /hyxw/list_11_N/)  —— 环保排放标准公告
 *     /hbdt/  环保创A   (catid=?, 未采用:站内几乎无内容,且偏 PR)
 *     /gsxw/  公司新闻  (catid=12, 分页 /gsxw/list_12_N/)  —— 近期清一色"遵义流水线异物检测…推荐/解析"城市 SEO 软文,弃用
 *     /yyjc/  鹰眼降尘  (catid=20, 分页 /yyjc/list_20_N/)  —— 鹰眼降尘/扬尘监测方案软文居多,少量技术文
 *     /hyzp/  黑烟抓拍  (catid=21, 分页 /hyzp/list_21_N/)  —— 黑烟车抓拍方案与政策,核心栏目之一
 *     /jqsj/  机器视觉  (catid=22, 分页 /jqsj/list_22_N/)  —— 机器视觉技术/应用(工业为主),核心栏目之一
 *     /khal/  客户案例  (不分页, 落地案例:黑烟车抓拍系统案例、厂区鹰眼降尘系统案例、
 *             环保超低排平台系统案例、外来夹杂物智能识别系统产品案例、大气精细网格监测监管案例等),核心栏目之一
 *   用户关注「黑烟车抓拍、扬尘监测等环保/工业视觉方案 + 行业动态 + 落地案例」:
 *   采用 /hyzp/ + /yyjc/ + /jqsj/ + /khal/ + /hyxw/ 五个栏目;
 *   /gsxw/ 公司新闻近期内容全部为 SEO 软文(城市名+行业词+推荐/解析模板),整体弃用;
 *   商城(/product/ 产品中心)、招聘、论坛、友情链接(拉线编码器/粮食烘干机/白刚玉等外链)
 *   均不在本脚本抓取范围内,天然排除。
 * - 列表条目结构(list-3, /news/ 与 /khal/ 条目完全同构,每条):
 *     <li> <a href="/news/7138.html" title="标题">
 *         <div class="img-cover"><span style="background-image: url(...);"></span></div>
 *         <div class="text">
 *           <h4>标题</h4>
 *           <div class="date">2026-12-04</div>
 *           <i></i>
 *           <p>摘要(可能为空)</p>
 *         </div>
 *       </a> </li>
 *   日期只有 YYYY-MM-DD,转换输出为 "YYYY/M/D 0:00:00"。
 *
 * 抓取分支: B. 静态 HTML → fetch + 正则解析。顺序抓取 6 个列表页(约 700ms 间隔),
 *   带常规 User-Agent;按「环保/工业机器视觉 + 黑烟抓拍 + 扬尘/降尘 + 行业标准 + 落地案例」
 *   关键词保留,按 SEO 软文特征(解析/推荐/哪家好/性价比/服务商等)丢弃,并丢弃与环保/工业
 *   视觉无关的条目(医疗、食品、洗车机改造等)。去重后输出 JSON 数组到 stdout。
 *   仅使用 Node 内置模块。
 *
 * 运行方式: npx tsx sites/langguan/scraper.ts   (stdout = JSON 数组)
 *   总请求: 6 个列表页 URL(每页少量内嵌静态资源不跟)。远小于 15。
 */

import { setTimeout as sleep } from 'node:timers/promises'

const BASE = 'https://www.langguan-vision.com'
const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const SOURCE = '朗观视觉'

type Entry = { title: string; url: string; pubDate?: string; summary?: string; source?: string }

/**
 * 抓取目标栏目: [路径, 频道名]
 * - hyzp 黑烟抓拍:用户点名关注的黑烟车抓拍方案(取第 1、2 页)
 * - yyjc 鹰眼降尘:扬尘/降尘监测方案(取第 1 页;该栏软文多,靠过滤兜底)
 * - jqsj 机器视觉:机器视觉技术与工业应用(取第 1、2 页)
 * - khal 客户案例:落地案例(单页)
 * - hyxw 行业新闻:环保排放标准等行业动态(取第 1 页)
 */
const CHANNELS: Array<[string, string]> = [
  ['/hyzp/', '黑烟抓拍'],
  ['/hyzp/list_21_2/', '黑烟抓拍'],
  ['/yyjc/', '鹰眼降尘'],
  ['/jqsj/', '机器视觉'],
  ['/jqsj/list_22_2/', '机器视觉'],
  ['/khal/', '客户案例'],
  ['/hyxw/', '行业新闻'],
]

/** SEO 软文特征:城市名+行业词+"解析/推荐/哪家好/性价比/服务商" 模板 */
const SPAM_RE =
  /(解析|推荐|哪家好|哪家专业|哪家靠谱|哪家比较|谁家|性价比|选择指南|值得选择|靠谱|值得信赖|合作伙伴|服务商|揭秘|你不得不知|三大原因|卓越…利器)/
/** 与「环保/工业机器视觉、黑烟车、扬尘监测」无关的方向(宁缺毋滥) */
const OFF_TOPIC_RE = /(医疗|医学|医院|制药|食品|农业|水利|洗车机|餐饮|物流园)/
/** 与关注点相关的正向关键词(任一命中即保留) */
const KEEP_RE =
  /(黑烟|扬尘|降尘|雾炮|抓拍|林格曼|尾气|机器视觉|视觉检测|视觉系统|视觉算法|异物检测|夹杂物识别|超低排|无组织|大气|环境|排放标准|监测|环保|粉尘|污染|相机|摄像头|传感器|图像)/

/** 抓一个列表页 */
async function fetchHtml(path: string): Promise<string> {
  const res = await fetch(BASE + path, {
    signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
    headers: { 'User-Agent': UA, Accept: 'text/html' },
    redirect: 'follow',
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${path}`)
  return await res.text()
}

/** 从 list-3 列表里抽出条目(/news/ 与 /khal/ 同构) */
function parseItems(html: string): Array<{ title: string; url: string; date: string; summary: string; channel: string }> {
  const re =
    /<li>\s*<a href="(\/(?:news|khal)\/\d+\.html)" title="([^"]*)">[\s\S]*?<div class="date">(\d{4}-\d{2}-\d{2})<\/div>[\s\S]*?<p>([\s\S]*?)<\/p>/g
  const out = []
  let m: RegExpExecArray | null
  while ((m = re.exec(html))) {
    out.push({
      title: (m[2] || '').trim(),
      url: BASE + m[1],
      date: m[3].replace(/-/g, '/'),
      summary: (m[4] || '').replace(/\s+/g, ' ').trim(),
      channel: '',
    })
  }
  return out
}

/** "2026-12-04" → "2026/12/4 0:00:00";hyxw 摘要里偶见 zip 文件名,清掉 */
function cleanSummary(s: string): string {
  return s.replace(/\S+\.(zip|pdf|doc|docx|xls|xlsx)$/i, '').trim()
}

function keep(title: string, channel: string): boolean {
  if (SPAM_RE.test(title)) return false
  if (OFF_TOPIC_RE.test(title)) return false
  // 客户案例栏目整体是落地案例,放宽:只要不是软文/无关方向即保留
  if (channel === '客户案例') return true
  return KEEP_RE.test(title)
}

async function main(): Promise<void> {
  const entries: Entry[] = []
  const seen = new Set<string>()

  for (const [path, channel] of CHANNELS) {
    let html: string
    try {
      html = await fetchHtml(path)
    } catch (e) {
      console.error(`[langguan] 抓取失败,跳过 ${path}: ${(e as Error).message}`)
      continue
    }
    let n = 0
    for (const it of parseItems(html)) {
      if (seen.has(it.url)) continue
      if (!keep(it.title, channel)) continue
      seen.add(it.url)
      const summary = cleanSummary(it.summary)
      entries.push({
        title: it.title,
        url: it.url,
        pubDate: it.date ? `${it.date} 0:00:00` : undefined,
        summary: summary || undefined,
        source: `${SOURCE}·${channel}`,
      })
      n++
    }
    console.error(`[langguan] ${path} (${channel}): 保留 ${n} 条`)
    await sleep(700) // 克制:顺序抓取,页间小间隔
  }

  // 按 pubDate 倒序(缺日期的排最后)
  entries.sort((a, b) => String(b.pubDate ?? '').localeCompare(String(a.pubDate ?? '')))

  if (entries.length < 5) {
    throw new Error(`条目不足 5 条(仅 ${entries.length} 条),放弃输出`)
  }
  process.stdout.write(JSON.stringify(entries, null, 2) + '\n')
}

main().catch((e) => {
  console.error('[langguan] fatal:', e)
  process.exit(1)
})
