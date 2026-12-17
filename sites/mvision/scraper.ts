#!/usr/bin/env tsx
/**
 * web2rss scraper: mvision (入口 https://www.mvision.cc/)
 *
 * 站点观察结论(2026-12-05 首查; 2026-12-07 维护期三分支复核, browser-skill/bsk
 * 真实浏览器 + curl 多变体 + chromium headless 全量验证):
 * - www.mvision.cc 经 Cloudflare(104.21.72.205/172.67.187.83) 回源, 但所有
 *   host/scheme 变体(www/non-www、http/https)返回的都不是任何工业视觉/机器
 *   视觉内容站, 而是一整页「伪装型」跳转页: 静态 HTML 标题「欢迎光临」,
 *   正文 canvas 假进度条「通过安全加密检测 / AG直营,20周年信誉保障!」,
 *   进度 >90% 后按钮变「立即进入k8凯发」, onclick 跳转 IP 直连博彩站
 *   https://34.92.151.133:15555/ (「k8凯发」在线博彩)。页面挂 51.la 统计
 *   与 Cloudflare Insights 像素(仅用于博彩团伙统计, 无内容 API)。
 *
 * 三分支复核(2026-12-07, 均不成立):
 *   - A. JSON API: bsk network 面板仅有 首页HTML / cloudflareinsights.beacon /
 *     sdk.51.la / collect-v6.51.la / cdn-cgi/rum —— 无任何列表/XHR JSON 接口。
 *   - B. 静态 DOM: 4 个变体 URL 首页同页, 无任何栏目/导航/文章列表结构,
 *     robots.txt 为 Cloudflare 模板, sitemap.xml 404(主机商默认页)。
 *   - C. headless 渲染: /snap/bin/chromium --headless=new --dump-dom
 *     (virtual-time-budget 15s) 渲染后 DOM 仍仅含「请点击进入 / 安全加密
 *     检测 / 凯发 / k8」, 机器视觉/视觉检测/machine vision 信号词命中 0。
 *   - 历史: Wayback CDX(matchType=domain) 与 availability API 对该域名均为
 *     0 条快照 —— 该域名从未被归档出任何真实机器视觉站内容。
 * - 结论: 该域名已被博彩团伙劫持/冒用, 其下不存在「视觉检测、相机与成像
 *   的产品发布、行业动态与落地案例」的任何栏目/列表页, 也不存在可作为
 *   替代源的真实内容路径。
 *
 * 处置(修复动作): 抓取分支 无适用分支(A/B/C 均不成立)。
 *   本脚本保持诚实: 每次运行真实探测当前站点状态, 用「视觉行业强信号词 +
 *   伪装/博彩特征」双层判定。当前站点仍处于劫持态 → stdout 输出空 JSON
 *   数组 [](不伪造任何条目, 宁缺毋滥; 亦不抓博彩页凑数, 避免把诈骗
 *   链接灌进用户的机器视觉 RSS feed), 诊断写 stderr, 退出码非 0
 *   (表示「运行成功但验收不达标: 0 条 < 5 条」)。
 *   若未来域名恢复为真实机器视觉站, 本脚本会检测到视觉信号词命中并提示
 *   重新生成观察; 届时按 README 流程删站点目录重新提交即可。
 *   建议上游: 将该源标记为 失效/被劫持, 替换为真实存在的机器视觉源。
 *
 * 运行期行为: fetch 首页 1 次(常规 UA, 15s 超时, 失败重试 1 次), 判定后
 *   输出; 总请求 ≤2。
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const HOME_URL = 'https://www.mvision.cc/'
const DOMAIN = 'https://www.mvision.cc'
const TIMEOUT_MS = 15_000

interface Entry {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
}

const log = (msg: string) => process.stderr.write(msg + '\n')

async function fetchText(url: string): Promise<string | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      if (!res.ok) {
        log(`[mvision] ${url} -> HTTP ${res.status} (attempt ${attempt + 1})`)
        continue
      }
      return res.text()
    } catch (e) {
      log(`[mvision] ${url} 请求失败 (attempt ${attempt + 1}): ${(e as Error).message}`)
    }
  }
  return null
}

// 「工业视觉与机器视觉」强信号词: 命中才说明页面是真正的相关站点
const VISION_SIGNALS = [
  '机器视觉',
  '工业视觉',
  '视觉检测',
  '视觉测量',
  '视觉系统',
  '工业相机',
  '机器视觉相机',
  '成像',
  '光学检测',
  '机器视觉解决方案',
  'machine vision',
  'industrial vision',
]

// 伪装/博彩劫持特征: 命中即判定该域名仍被博彩团伙劫持冒用
const CLOAKED_SIGNALS = [
  '安全加密检测',
  '通过安全加密检测',
  'AG直营',
  '凯发',
  'k8',
  '信誉保障',
  '链接检测中',
  '立即进入',
  'casino',
]

function countHits(text: string, words: string[]): string[] {
  const lower = text.toLowerCase()
  return words.filter((w) => lower.includes(w.toLowerCase()))
}

const stripTags = (html: string) =>
  html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

/** 若站点未来恢复, 从导航中找视觉行业相关栏目链接(当前预期为空) */
function findListLinks(html: string): string[] {
  const out: string[] = []
  const rx = /<a[^>]+href="(https?:\/\/[^"]+|\/[^"]+)"[^>]*>([\s\S]{0,120}?)<\/a>/gi
  let m: RegExpExecArray | null
  while ((m = rx.exec(html)) !== null) {
    const text = stripTags(m[2] || '')
    if (!countHits(text, VISION_SIGNALS).length) continue
    let href = m[1]
    if (href.startsWith('/')) href = new URL(href, DOMAIN).href
    if (new URL(href).host === new URL(DOMAIN).host) out.push(href)
  }
  return [...new Set(out)].slice(0, 2)
}

async function main(): Promise<void> {
  log(`[mvision] 维护期探测 ${HOME_URL} (预算 ≤2 请求)`)
  const html = await fetchText(HOME_URL)

  const entries: Entry[] = []
  if (html === null) {
    log('[mvision] 首页不可达(重试 1 次后仍失败), 输出空结果, 退出码 1')
    console.log(JSON.stringify(entries))
    process.exitCode = 1
    return
  }

  const text = stripTags(html)
  const visionHits = countHits(html, VISION_SIGNALS)
  const cloakedHits = countHits(html, CLOAKED_SIGNALS)

  if (visionHits.length === 0 || cloakedHits.length > 0) {
    log(
      `[mvision] 判定: 域名仍处于伪装型博彩劫持/冒用状态, 无工业视觉相关内容。\n` +
        `  - 视觉行业信号词命中: ${visionHits.length ? visionHits.join(', ') : '(无)'}\n` +
        `  - 伪装/博彩特征命中: ${cloakedHits.join(', ')}\n` +
        `  - 页面标题/摘要: ${text.slice(0, 120)}\n` +
        `  - 跳转目标: 页面 JS 将用户导向 IP 直连博彩站 (k8凯发, 34.92.x.x:15555)。\n` +
        `  - 处置: 不伪造条目、不抓博彩页, 输出空数组; 建议上游标记该源失效/被劫持并替换为真实机器视觉源。`,
    )
    console.log(JSON.stringify(entries))
    process.exitCode = 1
    return
  }

  // 站点若恢复为真实机器视觉站: 发现视觉栏目即提示重新生成, 不盲目盲解析
  const listLinks = findListLinks(html)
  log(
    `[mvision] 检测到视觉行业信号: ${visionHits.join(', ')} —— 域名可能已恢复。\n` +
      `  候选栏目: ${listLinks.length ? listLinks.join(', ') : '(未发现, 请重新用浏览器观察)'}\n` +
      `  处置: 按 README 流程删除本目录重新提交生成任务, 以新观察重建解析逻辑。`,
  )
  console.log(JSON.stringify(entries))
  process.exitCode = entries.length ? 0 : 1
}

main().catch((e) => {
  log(`[mvision] 未预期错误: ${(e as Error).message}`)
  console.log(JSON.stringify([]))
  process.exit(1)
})
