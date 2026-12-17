#!/usr/bin/env tsx
/**
 * web2rss scraper: basler-vision (Basler 机器视觉 中国, https://www.baslerweb.cn/zh-cn/)
 *
 * 站点观察结论(2026-12-05, browser-skill / bsk CLI 真实浏览器观察):
 * - Nuxt (Vue) 站点,列表由 SSR 首屏 HTML 携带(浏览器渲染后 article/time/a
 *   结构稳定);后端数据为 Contentful(`www.baslerweb.cn/api/contentful?slug=
 *   press-releases&locale=zh-cn`),但 Contentful 空间凭据只在服务端,JS bundle
 *   中无公开 CDN API → 分支 A(直读 JSON API)不可行。
 * - 站点有瑞数/JSC WAF:`curl`/Node `fetch`/硬 `--headless=new --dump-dom`
 *   一律 403 或落到「安全检测中」交互验证页(headless 指纹无法自动过验证)。
 *   实测(2026-12-05)只有「非 headless + 真实显示 + 默认 UA」的浏览器才能
 *   自动过验证(冷启动约 3–30s,随后渲染出完整列表)。→ 分支 C,但运行期用
 *   「Xvfb + 非 headless chromium + CDP」,全程 Node 内置模块
 *   (child_process / fetch / WebSocket / fs / os),无 npm 依赖。
 * - 栏目定位:用户关注「机器视觉、视觉检测、相机/镜头/光源/工业相机、大模型、
 *   算法等行业资讯」→ 最匹配的列表页是
 *     https://www.baslerweb.cn/zh-cn/press-releases/ (「Basler新闻发布」,
 *     无分页,当前 9 条带日期条目)。
 *   同页底部 3 张推广卡(「新闻」索引/线下展会/线上研讨会系列)无日期、
 *   非资讯条目 → 丢弃;/company/events/、/learning/webinars/ 属活动页,
 *   亦不单独抓取。招聘/商城(shop.baslerweb.cn)/论坛/视频花絮均不在该列表,
 *   无需额外过滤(仅按 URL + 日期做防御性兜底)。
 * - 条目结构(SSR HTML,渲染后):
 *     <article class="card ...">
 *       <a href="https://www.baslerweb.cn/zh-cn/news/<slug>/">
 *       <h2|<h3>标题</h2>
 *       <time class="teaser-card__date" datetime="2026-11-03">2026/11/3</time>
 *       <p>摘要正文…</p>
 *     </article>
 *   datetime 只含日期 → pubDate 补 00:00:00,输出 "YYYY/M/D H:mm:ss"。
 *
 * 抓取分支: C. JS 渲染 + 强 WAF → 本机 Xvfb 起非 headless chromium(CDP 驱动),
 *   等 WAF 自动过验证 + SSR 内容就绪后,用一次 Runtime.evaluate 抓取全部
 *   article(标题/绝对 URL/datetime/摘要)。运行期零外部依赖,只用 Node 内置:
 *   child_process(fetch/WebSocket/fs/os/crypto 可用但此处用前四者)。
 *
 * 运行方式: npx tsx sites/basler-vision/scraper.ts  (stdout = JSON 数组)
 *   1 个内容页请求 + WAF 验证的少量静态资源;浏览器与 Xvfb 在 finally 中
 *   随进程组一并杀掉,不留后台进程。
 */

import { spawn, execSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
// 2026-12-11 10-task 批二 2.0:chromium 二进制收口(原先写死 /snap/bin/chromium,
// 本机 snap chromium 已坏;收口到 scripts/chromium-bin.ts,优先 google-chrome)。
import { resolveChromiumBin } from '../../scripts/chromium-bin.ts'

const LIST_URL = 'https://www.baslerweb.cn/zh-cn/press-releases/'
const SOURCE = 'Basler 机器视觉(中国)·新闻发布'

type Entry = { title: string; url: string; pubDate?: string; summary?: string; source?: string }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** CDP 调试端口(避开常见 9222;本机无其它常驻调试浏览器) */
const CDP_PORT = 23461

async function getWsUrl(port: number): Promise<string> {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT', signal: AbortSignal.timeout(15_000) }) // 2026-12-14 07-task H1:显式超时
      if (r.ok) {
        const j = (await r.json()) as { webSocketDebuggerUrl: string }
        return j.webSocketDebuggerUrl
      }
    } catch {
      /* 端口还没起来 */
    }
    await sleep(500)
  }
  throw new Error('CDP 调试端口未就绪(chromium 可能启动失败)')
}

type Cdp = {
  send: (method: string, params?: Record<string, unknown>) => Promise<any>
  close: () => void
}

/** 极简 CDP 客户端(WebSocket + 顺序 id,够用即可) */
function makeCdp(ws: WebSocket): Cdp {
  let mid = 0
  const pending = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>()
  ws.onmessage = (ev: MessageEvent) => {
    let m: any
    try {
      m = JSON.parse(String(ev.data))
    } catch {
      return
    }
    if (m?.id && pending.has(m.id)) {
      const { res, rej } = pending.get(m.id)!
      pending.delete(m.id)
      m.error ? rej(new Error(`CDP ${m.error.message ?? 'error'}`)) : res(m.result)
    }
  }
  return {
    send(method: string, params: Record<string, unknown> = {}) {
      return new Promise((res, rej) => {
        const id = ++mid
        pending.set(id, { res, rej })
        ws.send(JSON.stringify({ id, method, params }))
      })
    },
    close() {
      try {
        ws.close()
      } catch {
        /* noop */
      }
    },
  }
}

/** 在页面上下文执行表达式(等待 Promise 结果) */
async function evIn(cdp: Cdp, expression: string): Promise<any> {
  const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (r?.exceptionDetails) {
    throw new Error('页面脚本异常: ' + (r.exceptionDetails?.exception?.description ?? 'unknown'))
  }
  return r?.result?.value
}

async function main(): Promise<void> {
  const port = CDP_PORT
  const profDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w2rss-basler-proj-'))
  const chromeBin = resolveChromiumBin() ?? 'chromium'
  const xvfbBin = fs.existsSync('/usr/bin/xvfb-run') ? '/usr/bin/xvfb-run' : 'xvfb-run'

  // 每次用全新干净的 profile:WAF 对干净指纹走「静默验证」,可自动通过;
  // 脏 profile(曾被标记/残留验证态)反而更容易卡死。
  const args = [
    xvfbBin, '-a', '-s', '-screen 0 1280x1400x24', chromeBin,
    '--no-sandbox',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--window-size=1280,1400',
    '--lang=zh-CN',
    '--accept-lang=zh-CN,zh',
    `--user-data-dir=${profDir}`,
    `--remote-debugging-port=${port}`,
    'about:blank',
  ]
  // detached 让 xvfb-run 自成进程组,结束时整组杀掉,保证不留 Xvfb/chromium。
  const br = spawn(args[0], args.slice(1), { detached: true, stdio: ['ignore', 'ignore', 'pipe'] })
  let chromeErr = ''
  br.stderr?.on('data', (d: Buffer) => {
    chromeErr += d.toString().slice(-2000)
  })

  const t0 = Date.now()
  const HARD_TIMEOUT_MS = 180_000
  let ws: WebSocket | null = null
  let entries: Entry[] | null = null

  try {
    const wsUrl = await getWsUrl(port)
    ws = new WebSocket(wsUrl)
    await new Promise<void>((res, rej) => {
      const to = setTimeout(() => rej(new Error('CDP WebSocket 连接超时')), 20_000)
      ws!.onopen = () => {
        clearTimeout(to)
        res()
      }
      ws!.onerror = () => {
        clearTimeout(to)
        rej(new Error('CDP WebSocket 连接失败'))
      }
    })
    const cdp = makeCdp(ws)

    await cdp.send('Page.navigate', { url: LIST_URL })

    // 等 WAF 自动过验证 + SSR 内容渲染:列表页就绪标志 = ≥3 个 article 且标题含「新闻发布」
    for (let i = 0; i < 90; i++) { // ≤180s
      if (Date.now() - t0 > HARD_TIMEOUT_MS) break
      await sleep(2000)
      try {
        const info = await evIn(cdp, `(()=>({n:document.querySelectorAll('article').length, t:document.title}))()`)
        if (info && info.n >= 3 && String(info.t).includes('新闻发布')) break
        const title = String(info?.t ?? '')
        if (/安全检测|Security Check|请求被阻断|403 Forbidden/.test(title) && Date.now() - t0 > HARD_TIMEOUT_MS - 10_000) {
          throw new Error(`WAF 拦截未能自动通过(title=${title});非 headless + Xvfb + 默认 UA 是已验证的通过方式,请勿改用 --headless=new --dump-dom`)
        }
      } catch (e) {
        if ((e as Error).message.startsWith('WAF')) throw e
        /* 导航/验证进行中,继续轮询 */
      }
    }

    const ready = await evIn(cdp, `(()=>({n:document.querySelectorAll('article').length, t:document.title}))()`)
    if (!ready || ready.n < 3 || !String(ready.t).includes('新闻发布')) {
      throw new Error(`列表页未就绪(articles=${ready?.n ?? 0}, title=${ready?.t ?? '?'})${chromeErr ? '; chrome: ' + chromeErr.slice(-200) : ''}`)
    }

    // 一次 evaluate 抓完:标题/绝对链接/datetime/摘要/栏目类名
    const raw = await evIn(cdp, `(() => {
      const base = location.origin
      return Array.from(document.querySelectorAll('article')).map(a => {
        const h = a.querySelector('h2, h3, h4')
        const t = a.querySelector('time')
        const p = a.querySelector('p')
        const l = a.querySelector('a[href]')
        let href = l ? l.getAttribute('href') || '' : ''
        if (href && !/^https?:\\/\\//.test(href)) href = new URL(href, base).href
        return {
          title: h ? h.textContent.trim() : '',
          url: href,
          date: t ? (t.getAttribute && (t.getAttribute('datetime') || '')) || '' : (t ? t.textContent.trim() : ''),
          summary: p ? p.textContent.trim() : ''
        }
      })
    })()`)
    if (!Array.isArray(raw) || raw.length === 0) throw new Error('解析到 0 个条目')

    const clean = (s: string) => String(s ?? '').replace(/\s+/g, ' ').trim()
    const seen = new Set<string>()
    const parsed: Entry[] = []
    for (const it of raw as { title: string; url: string; date: string; summary: string }[]) {
      const title = clean(it.title)
      let url = clean(it.url)
      const dateRaw = clean(it.date)
      const summary = clean(it.summary)
      if (!title || !url) continue
      if (!/^https?:\/\//.test(url)) url = new URL(url, LIST_URL).href
      // 兜底:只保留 press-release/news 详情页,排除索引/活动/学习页与外部
      if (!/baslerweb\.cn\/zh-cn\/(news|press-releases)\//.test(url) && !/baslerweb\.cn\/zh-cn\/[a-z0-9-]+\/$/.test(url)) continue
      if (/\/(company\/events|learning\/webinars|news\/?)$/.test(url)) continue // 推广卡/索引卡
      if (seen.has(url)) continue
      seen.add(url)
      // pubDate:优先 ISO datetime(YYYY-MM-DD)→ "YYYY/M/D 00:00:00";退化到 "2026/11/3" 文本
      let pubDate: string | undefined
      const iso = dateRaw.match(/^(\d{4})-(\d{2})-(\d{2})$/)
      const mtxt = dateRaw.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/)
      if (iso) pubDate = `${+iso[1]}/${+iso[2]}/${+iso[3]} 00:00:00`
      else if (mtxt) pubDate = `${+mtxt[1]}/${+mtxt[2]}/${+mtxt[3]} 00:00:00`
      // 无日期的卡片不是资讯条目 → 丢弃(宁缺毋滥)
      if (!pubDate) continue
      parsed.push({ title, url, pubDate, summary: summary.slice(0, 800) || undefined, source: SOURCE })
    }

    // 按日期倒序
    const ts = (e: Entry) => {
      const m = (e.pubDate ?? '').match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})/)
      return m ? new Date(+m[1], +m[2] - 1, +m[3]).getTime() : 0
    }
    parsed.sort((a, b) => ts(b) - ts(a))
    entries = parsed
  } finally {
    // 清理:整组杀掉 xvfb-run + chromium,同步删除临时 profile。绝不留后台进程。
    // (必须在 process.exit 之前同步完成,否则 pending 的异步清理不会执行)
    ws?.close()
    try {
      process.kill(-br.pid, 'SIGKILL')
    } catch {
      try {
        br.kill('SIGKILL')
      } catch {
        /* noop */
      }
    }
    try {
      // 短同步等待组内进程退出,便于删除 profile 文件(Linux 下 kill 后文件即释放)
      execSync(`pkill -9 -f 'remote-debugging-port=${port}' 2>/dev/null || true`, { timeout: 5000 })
      execSync(`pkill -9 -f 'w2rss-basler-proj' 2>/dev/null || true`, { timeout: 5000 })
    } catch {
      /* noop */
    }
    try {
      fs.rmSync(profDir, { recursive: true, force: true })
    } catch {
      /* noop */
    }
  }

  if (!entries || entries.length < 5) {
    console.error(`fail: 有效条目不足 5 条(仅 ${entries?.length ?? 0} 条)`)
    process.exit(1)
  }
  process.stdout.write(JSON.stringify(entries, null, 2) + '\n')
  console.error(`ok: ${entries.length} entries in ${Math.round((Date.now() - t0) / 1000)}s`)
  process.exit(0)
}

main().catch((e: Error) => {
  console.error(`fatal: ${e.message}`)
  process.exit(1)
})
