#!/usr/bin/env tsx
/**
 * web2rss scraper: demo-fake (https://example.com/)
 *
 * 站点观察结论(2026-12-04, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - example.com 是 IANA 保留的文档示例域,无栏目/频道/板块,无分页,无 JSON API。
 * - 关键点:**页面为 JS 渲染**。静态 HTML 只有 <title>Example Domain</title>
 *   和 1 个英文版 <p>(577 字节);其余 5 个 <p lang=...> 段落(阿语/中文/法/俄/西)
 *   以及唯一链接 <a>Learn more → https://iana.org/help/example-domains</a>
 *   全部由 <script src=/s.js> 在运行时 insertAdjacentHTML 注入。
 * - 因此分支 B 直接 fetch 静态 HTML 只能解析出 2 条(标题+英文段),不足 5 条;
 *   必须走 **分支 C:JS 渲染**。
 *
 * 抓取分支: C. JS 渲染 → `chromium --headless=new --dump-dom <url>` 拿渲染后
 *   HTML 再解析(chromium 路径 /snap/bin/chromium,子进程调用,只解析其 stdout)。
 *   chromium 不可用/失败时回退解析静态 shell(宁缺毋滥,不足 5 条则 exit 1 如实报 fail)。
 *
 * 产出(用户关注: “尽量产出条目,产不出就如实报 fail”,无排除栏目):
 *   页面标题(1) + 6 条多语言说明段(6) + 唯一外链(1) = 8 条,全部绝对 URL,
 *   去重后输出 JSON 数组到 stdout。页面不含日期,故不产 pubDate(由 gen-rss 用当前时间)。
 * 请求预算: chromium dump-dom 一次(内部 2 个请求)+ 回退 fetch 一次(仅失败时)≤ 3 个。
 */

import { spawn } from 'node:child_process'
// 2026-12-11 10-task 批二 2.0:chromium 二进制收口(原先写死 /snap/bin/chromium,
// 本机 snap chromium 已坏;收口到 scripts/chromium-bin.ts,优先 google-chrome)。
import { resolveChromiumBin, chromiumProfileDir } from '../../scripts/chromium-bin.ts'

const HOME_URL = 'https://example.com/'
const LEARN_MORE_URL = 'https://iana.org/help/example-domains'
const CHROMIUM = resolveChromiumBin() ?? '/snap/bin/chromium'

function decodeEntities(s: string): string {
  const amp = /&amp;/g
  const lt = /&lt;/g
  const gt = /&gt;/g
  const quot = /&quot;/g
  return s.replace(amp, '&').replace(lt, '<').replace(gt, '>').replace(quot, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
}

function stripTags(s: string): string {
  return decodeEntities(s.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim()
}

/** 从(渲染后的)HTML 提取条目:标题 + 各 <p lang=...> + 唯一外链 */
function parseHtml(html: string, pageTitle: string): { title: string; url: string; summary?: string }[] {
  const entries: { title: string; url: string; summary?: string }[] = []

  entries.push({
    title: pageTitle,
    url: HOME_URL,
    summary: 'example.com 是 IANA 保留给文档示例使用的域名,本条目为页面标题。',
  })

  // 各语言说明段(s.js 注入后形如 <p lang="zh">…,静态 shell 里英文段无 lang 属性,
  // 用 <p[^>]*> 兜底匹配,lang 为空时以 "en" 标出)
  const paraRe = /<p(?:\s[^>]*?)?>([\s\S]*?)<\/p>/gi
  const seenLang = new Set<string>()
  let m: RegExpExecArray | null
  while ((m = paraRe.exec(html)) !== null) {
    const tag = m[0]
    if (tag.includes('<svg')) continue
    const rawLang = /lang="([a-zA-Z-]+)"/.exec(tag)?.[1] ?? /lang=([a-zA-Z-]+)/.exec(tag)?.[1] ?? ''
    const lang = rawLang.toLowerCase() || 'en'
    const text = stripTags(m[1])
    if (!text || seenLang.has(lang)) continue
    seenLang.add(lang)
    entries.push({
      title: `[${lang}] ${pageTitle}`,
      url: `${HOME_URL}#para-${lang}`,
      summary: text,
    })
  }

  // 页面唯一外链(s.js 注入,静态 shell 中不存在)
  const a = /<a\s[^>]*?href=("([^"]+)"|'([^']+)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/i.exec(html)
  if (a) {
    const href = decodeEntities(a[2] ?? a[3] ?? a[4] ?? '')
    const text = stripTags(a[5] || 'Learn more')
    const abs = new URL(href, HOME_URL).toString()
    entries.push({
      title: `${text} — IANA: Example Domains`,
      url: abs,
      summary: `example.com 页面唯一链接 “${text}”,指向 IANA 对示例域名的说明。`,
    })
  }

  return entries
}

/** 分支 C:chromium headless 拿渲染后 DOM(stdout 只含 HTML) */
function dumpRenderedDom(url: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars',
      // 2026-12-12 10-task 批二降权配套:chrome headless 在 bwrap 沙箱内必须显式
      // --user-data-dir(沙箱里 HOME 指站点可写区时 chrome 拒绝起,报「Failed to
      // create a unique user data directory」)。profile 固定到站内 .chrome-profile。
      `--user-data-dir=${chromiumProfileDir('demo-fake')}`,
      `--virtual-time-budget=8000`, '--dump-dom', url]
    let out = ''
    let stderr = ''
    const child = spawn(CHROMIUM, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`chromium dump-dom 超时(${timeoutMs}ms)`))
    }, timeoutMs)
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (stderr += d))
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(new Error(`无法启动 chromium: ${e.message}`))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0 || !out.includes('<title')) {
        reject(new Error(`chromium 退出码 ${code}: ${stderr.slice(-300)}`))
        return
      }
      resolve(out)
    })
  })
}

async function main(): Promise<void> {
  let entries: { title: string; url: string; summary?: string }[] = []
  let rendered = false

  try {
    const dom = await dumpRenderedDom(HOME_URL, 60_000)
    rendered = true
    const title = stripTags(dom.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '') || 'Example Domain'
    entries = parseHtml(dom, title)
  } catch (e) {
    console.error(`demo-fake: 分支 C(chromium 渲染)失败,回退静态解析: ${e instanceof Error ? e.message : String(e)}`)
  }

  if (entries.length < 5) {
    try {
      const res = await fetch(HOME_URL, {
      signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
      headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) web2rss/0.1', Accept: 'text/html' } })
      if (res.ok) {
        const shell = await res.text()
        entries = parseHtml(shell, stripTags(shell.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '') || 'Example Domain')
      }
    } catch (e) {
      console.error(`demo-fake: 静态回退 fetch 失败: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  // 去重(按 url)
  const seen = new Set<string>()
  const out = entries.filter((e) => (seen.has(e.url) ? false : (seen.add(e.url), true)))

  if (out.length < 5) {
    // 页面构成元素不足 5 条 —— 不伪造,如实 fail(宿主按退出码/结果行判定)
    console.error(`demo-fake: 仅解析出 ${out.length} 条(rendered=${rendered}),不足 5 条,如实报 fail`)
    process.exit(1)
  }
  process.stdout.write(JSON.stringify(out, null, 2) + '\n')
}

void main().catch((e) => {
  console.error(`demo-fake scraper 失败: ${e instanceof Error ? e.message : String(e)}`)
  process.exit(1)
})
