/**
 * refresh 执行器集成测试(node:test,隔离环境,零外部站点依赖)。
 *
 * issue #2 之前的版本真跑 gongkong scraper 抓真实站点、写 sites/gongkong/rss.xml
 * 与正式库,已按 issue 建议重写为本地假服务全链路:
 *   - 数据库:isolateTest() 临时库(不碰 web2rss.db);
 *   - 站点目录:isolateTest() 的 W2RSS_SITES_DIR(不碰真实 sites/);
 *   - 网络:本地 node:http 假服务(127.0.0.1 随机端口),不访问任何外部站点;
 *   - scraper:sites/gongkong/scraper.ts 的**逐行副本**,只改四处——列表页
 *     URL、decode import 路径、文章 URL 校验正则、http→https 归一;解析逻辑
 *     与真实 scraper 同源,测试的是 refresh 全链路(scraper spawn → gen-rss
 *     → rss.xml → DB 记录),不是 gongkong 站点结构。
 *
 * 沙箱:不关 bwrap,按生产同路径跑(scraperSandboxCmd 真实生效)。隔离站点
 * 目录在 /tmp 下,scraper-sandbox.ts 的 --bind siteDir 放在 --tmpfs /tmp 之后
 * (issue #2 同分支的改动),沙箱内 scraper 可读写自身目录,已实测验证。
 * bwrap 不可用的机器(如未装 bwrap 的 CI runner 若变更)自动回退 tsx 形态,
 * 测试不依赖沙箱存在。
 *
 * 跑法:cd web2rss && npx tsx --test scripts/test-refresh.ts
 * 或 pnpm test(默认集已含本文件)。
 */
import { isolateTest } from './test-harness.js'
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

const DB_FILE = isolateTest()
const { SITES_DIR } = await import('../src/config.js')
const { getDb, createSite, getSiteBySlug } = await import('../src/db.js')
const { runRefresh } = await import('../src/refresh.js')

const SLUG = 'fixture-news'
const siteDir = path.join(SITES_DIR, SLUG)

/* ---------- 本地假服务:gongkong 风格的列表页 + 文章页 ---------- */

const ITEM_COUNT = 6 // 真实 scraper 要求 ≥5 条才产出
const ART_PARA_LEN = 260 // 真实 scraper 正文 <200 字视为提取失败,给足余量

/** 文章 URL 形如 http://127.0.0.1:<port>/news/202612/<id>.html */
function articleUrl(port: number, id: number): string {
  return `http://127.0.0.1:${port}/news/202612/${1000 + id}.html`
}

function listHtml(port: number): string {
  const blocks = Array.from({ length: ITEM_COUNT }, (_, i) => {
    const url = articleUrl(port, i)
    return (
      `<div class="recommend">` +
      `<div class="recommend-title-index"><a href="${url}">测试文章标题 ${i}_中国工控网</a></div>` +
      `<div class="recommend-status"><a href="#">工控网</a><p>${i + 1}小时前</p></div>` +
      `<div class="recommend-right"></div>` +
      `</div>`
    )
  }).join('\n')
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>业界动态</title></head><body>${blocks}</body></html>`
}

function articleHtml(port: number, id: number): string {
  const para = `这是第 ${id} 篇测试文章的正文段落,内容足够长以满足抓取脚本对全文最小长度的要求,` +
    `用于验证 refresh 全链路里 content:encoded 的生成与合并逻辑,不携带任何真实站点数据。`.repeat(3)
  return (
    `<!DOCTYPE html><html><head><meta charset="utf-8">` +
    `<meta property="og:release_date" content="2026/12/18 9:30:00"/>` +
    `<meta name="description" content="第 ${id} 篇测试文章的摘要,长度超过最小阈值,用于验证 summary 提取。"/>` +
    `</head><body><div class="msg"><div class="summary"><p>${para}</p></div></div></body></html>`
  )
}

let server: http.Server
let port = 0
/** 假服务收到的请求路径计数(验证 scraper 真的打了本地服务,没碰外网)。 */
const requestLog: string[] = []

before(async () => {
  server = http.createServer((req, res) => {
    const url = req.url ?? '/'
    requestLog.push(url)
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    const listM = /^\/news\/list\/0_1\.html$/.exec(url)
    if (listM) {
      res.end(listHtml(port))
      return
    }
    const artM = /^\/news\/202612\/(\d+)\.html$/.exec(url)
    if (artM) {
      res.end(articleHtml(port, Number(artM[1]) - 1000))
      return
    }
    res.statusCode = 404
    res.end('not found')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  port = (server.address() as AddressInfo).port

  // 站点目录:scraper.ts 是 sites/gongkong/scraper.ts 的逐行副本,只改四处
  // (见文件头注释)。lib/decode.ts 复制到站点目录内 lib/ 并把 import 改写为
  // ./lib/decode.ts——沙箱内 /tmp 是 tmpfs,只有 --bind 的站点目录可见,
  // 隔离根下的 lib/ 进不了沙箱;副本内部自洽即可。
  fs.mkdirSync(path.join(siteDir, 'lib'), { recursive: true })
  fs.copyFileSync(path.join(import.meta.dirname, '..', 'sites', 'gongkong', 'scraper.ts'), path.join(siteDir, 'scraper.ts'))
  fs.copyFileSync(path.join(import.meta.dirname, '..', 'lib', 'decode.ts'), path.join(siteDir, 'lib', 'decode.ts'))
  const scraperPath = path.join(siteDir, 'scraper.ts')
  let src = fs.readFileSync(scraperPath, 'utf8')
  const realListUrl = /const LIST_URL = '([^']+)'/.exec(src)![1]
  src = src.replace(
    /const LIST_URL = '[^']+'/,
    `const LIST_URL = 'http://127.0.0.1:${port}/news/list/0_1.html'`,
  )
  // import 路径:../../lib/decode.ts → ./lib/decode.ts(副本落在站点目录内)。
  const oldImport = `from '../../lib/decode.ts'`
  const newImport = `from './lib/decode.ts'`
  assert.ok(src.includes(oldImport), '真实 scraper 的 decode import 形态变化时需同步本测试')
  src = src.replace(oldImport, newImport)
  // 文章 URL 校验正则:真实站是 www.gongkong.com/news/YYYYMM/ID.html,
  // 副本放宽到任意 host 的 /news/YYYYMM/ID.html(本地假服务用 127.0.0.1)。
  const oldDomainCheck = String.raw`/^https?:\/\/www\.gongkong\.com\/news\/\d{6}\/\d+\.html$/`
  const newDomainCheck = String.raw`/^https?:\/\/[^\/]+\/news\/\d{6}\/\d+\.html$/`
  assert.ok(src.includes(oldDomainCheck), '真实 scraper 的域名校验正则形态变化时需同步本测试')
  src = src.replace(oldDomainCheck, newDomainCheck)
  // http→https 归一行:本地假服务只有 http,副本保留 http(否则 fetch 失败)。
  const oldNormalize = `url = url.replace(/^http:\\/\\//, 'https://')`
  const newNormalize = `url = url.replace(/^http:\\/\\//, 'http://')`
  assert.ok(src.includes(oldNormalize), '真实 scraper 的 http→https 归一行形态变化时需同步本测试')
  src = src.replace(oldNormalize, newNormalize)
  fs.writeFileSync(scraperPath, src)
  // 四处替换必须都命中,否则测试跑的是半改写 scraper,假绿。
  assert.ok(src.includes(`http://127.0.0.1:${port}/news/list/0_1.html`), 'LIST_URL 应已替换为本地假服务')
  assert.ok(src.includes(newDomainCheck), 'URL 校验正则应已放宽')
  assert.ok(!src.includes('www\\.gongkong\\.com'), '副本不应残留真实站域名校验')
  assert.ok(src.includes(newImport), 'decode import 应已改写为副本内路径')
  assert.ok(src.includes(newNormalize), 'http→https 归一应已改为保留 http(本地假服务只有 http)')
  assert.ok(realListUrl.startsWith('https://www.gongkong.com/'), '真实 scraper 的 LIST_URL 形态变化时需同步本测试')

  createSite({ slug: SLUG, url: `http://127.0.0.1:${port}/`, interest: '测试隔离 fixture' })
  // 预置失败计数与调度时间,验证刷新成功后的重置/推后语义。
  const d = getDb()
  d.prepare(`UPDATE sites SET fail_count = 3, next_fetch_at = '2020-01-01T00:00:00.000Z' WHERE slug = ?`).run(SLUG)
})

after(() => {
  try { server.close() } catch { /* ignore */ }
})

test('runRefresh: 本地假服务全链路 ok(rss.xml 生成、DB 记录重置)', async () => {
  const r = await runRefresh(SLUG)
  assert.equal(r.ok, true, 'refresh 应成功: ' + (r.error ?? ''))
  assert.equal(r.items, ITEM_COUNT, `应产出 ${ITEM_COUNT} 条,实际 ${r.items}`)

  // rss.xml 落隔离站点目录(不碰真实 sites/),内容断言守行为不守实现细节。
  const rssPath = path.join(siteDir, 'rss.xml')
  assert.ok(fs.existsSync(rssPath), 'rss.xml 应存在')
  const xml = fs.readFileSync(rssPath, 'utf8')
  assert.ok(xml.includes('<rss version="2.0"'), '应为 RSS 2.0')
  assert.equal((xml.match(/<item>/g) ?? []).length, ITEM_COUNT)
  assert.ok(xml.includes('测试文章标题 0'), '首条标题应在 feed 里')
  assert.ok(xml.includes('<content:encoded>'), '正文应写入 content:encoded')
  assert.ok(xml.includes('第 0 篇测试文章的正文段落'), '正文内容应在 feed 里')
  // source 字段:真实 scraper 解析 recommend-status 里的站点名。
  assert.ok(xml.includes('<source>'), 'source 应存在')

  // 请求全部打到本地假服务(零外部站点依赖的直接证据)。
  assert.ok(requestLog.length >= ITEM_COUNT + 1, `应至少请求列表页+${ITEM_COUNT} 篇文章,实际 ${requestLog.length}`)
  assert.ok(requestLog.every((u) => u.startsWith('/news/')), '请求路径都应是假服务的 /news/ 路径')

  // DB 记录:fail_count 重置、last_refresh_ok=1、next_fetch_at 推后。
  const d = getDb()
  const s = d.prepare(`SELECT fail_count, last_refresh_ok, next_fetch_at FROM sites WHERE slug = ?`).get(SLUG) as any
  assert.equal(Number(s.fail_count), 0, '成功后 fail_count 应重置')
  assert.equal(Number(s.last_refresh_ok), 1, 'last_refresh_ok 应为 1')
  assert.ok(s.next_fetch_at && s.next_fetch_at > new Date().toISOString(), 'next_fetch_at 应推后到未来')

  // meta.json 镜像落隔离站点目录(不写真实 sites/)。
  assert.ok(fs.existsSync(path.join(siteDir, 'meta.json')), 'meta.json 镜像应落隔离目录')

  // 重跑一次:无跨用例污染,结果一致(issue #2 验收:重跑无脏状态)。
  const r2 = await runRefresh(SLUG)
  assert.equal(r2.ok, true, '重跑应成功: ' + (r2.error ?? ''))
  assert.equal(r2.items, ITEM_COUNT, '重跑条目数应一致')
  const xml2 = fs.readFileSync(rssPath, 'utf8')
  assert.equal((xml2.match(/<item>/g) ?? []).length, ITEM_COUNT, '重跑后 item 数应一致')
})

test('runRefresh: 不存在的站点报错且不建目录', async () => {
  // 2026-12-11 02-task #3a:DB 前置检查在一切 mkdir 之前,不存在的 slug
  // 直接拒绝,不新建 sites/<slug>/ 目录(no-such-site-xyz 教训)。
  // 目录路径走隔离 SITES_DIR(issue #2),不碰真实 sites/。
  const ghost = 'ghost-site-02task'
  const ghostDir = path.join(SITES_DIR, ghost)
  assert.ok(!fs.existsSync(ghostDir), '前置:幽灵目录不应存在')
  const r = await runRefresh(ghost)
  assert.equal(r.ok, false)
  assert.ok(r.error)
  assert.match(r.error!, /站点不在 DB/)
  assert.ok(!fs.existsSync(ghostDir), 'refresh 失败不应新建目录')
})

test('runRefresh: scraper.ts 不存在的站点报错且不产出', async () => {
  // DB 有记录但站点目录没有 scraper.ts:报错、fail_count 累加,不产出 rss.xml。
  const slug2 = 'fixture-no-scraper'
  createSite({ slug: slug2, url: 'http://127.0.0.1:1/', interest: '测试' })
  const r = await runRefresh(slug2)
  assert.equal(r.ok, false)
  assert.match(r.error ?? '', /scraper\.ts 不存在/)
  const d = getDb()
  const s = d.prepare(`SELECT fail_count FROM sites WHERE slug = ?`).get(slug2) as any
  assert.equal(Number(s.fail_count), 1, '失败应累加 fail_count')
  assert.ok(!fs.existsSync(path.join(SITES_DIR, slug2, 'rss.xml')), '失败不应产出 rss.xml')
})
