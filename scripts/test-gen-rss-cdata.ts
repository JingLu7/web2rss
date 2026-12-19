/**
 * gen-rss CDATA 无损 + 原子发布验收(2026-12-18 issue #7)。
 *
 * 覆盖 issue 的测试方式与验收标准:
 *  1. 构造含一次、多次、开头和末尾 ]]>、中文、换行及特殊字符的正文,
 *     解析成品(linkedom 真 XML 解析)逐字核对正文——无损往返;
 *  2. 第二次刷新仅提供同一 URL 和标题,检查全文合并保持完整(含多段
 *     CDATA 的旧版 feed,按完整节点文本读回);
 *  3. 空列表 / 发布失败:旧文件哈希不变;发布期间循环读文件,只会看到
 *     完整旧版或完整新版(原子替换);失败路径不残留临时文件。
 *
 * 跑法: cd web2rss && W2RSS_DB_FILE=/tmp/w2rss-gen-rss-cdata.db npx tsx --test scripts/test-gen-rss-cdata.ts
 * (临时库 + W2RSS_ROOT 指向临时目录跑真实 gen-rss 子进程;不碰真实 sites/,
 *  不访问外部站点,零网络)
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(import.meta.dirname, '..')
const DB_FILE = process.env.W2RSS_DB_FILE || '/tmp/w2rss-gen-rss-cdata-test.db'
for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
  try { fs.unlinkSync(f) } catch { /* 首次 */ }
}
process.env.W2RSS_DB_FILE = DB_FILE

// 临时项目根:gen-rss 的 W2RSS_ROOT 覆盖把 sites/ 指到临时目录,
// 真实 sites/ 与生产库完全不被触碰。
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'w2rss-gencdata-'))
const SITES = path.join(TMP_ROOT, 'sites')

const { createSite } = await import('../src/db.js')
const { DOMParser } = await import('linkedom')

const SLUG = 'gcr-testsite'
before(() => {
  createSite({ slug: SLUG, url: `https://${SLUG}.example.com/`, interest: '测试' })
})
after(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true })
  for (const f of [DB_FILE, DB_FILE + '-wal', DB_FILE + '-shm']) {
    try { fs.unlinkSync(f) } catch { /* ignore */ }
  }
})

function siteDir(): string {
  return path.join(SITES, SLUG)
}
function rssPath(): string {
  return path.join(siteDir(), 'rss.xml')
}

/** 跑真实 gen-rss 子进程(stdin = 条目 JSON),返回 {code, err} */
function runGenRss(entries: unknown[]): { code: number; err: string } {
  const r = spawnSync('npx', ['tsx', path.join(ROOT, 'scripts', 'gen-rss.ts'), SLUG], {
    input: JSON.stringify(entries),
    encoding: 'utf8',
    env: { ...process.env, W2RSS_ROOT: TMP_ROOT },
    timeout: 60_000,
  })
  if (r.error) throw r.error
  return { code: r.status ?? -1, err: String(r.stderr ?? '') }
}

function readRss(): string {
  return fs.readFileSync(rssPath(), 'utf8')
}

/** 从成品 XML 里按 <link> 取 content:encoded 的完整文本(多段 CDATA 拼接;
 *  用 linkedom 真解析,不用被测代码自己的正则——避免循环验证)。 */
function fulltextOf(xml: string, link: string): string | null {
  const doc = new DOMParser().parseFromString(xml, 'text/xml')
  for (const it of doc.getElementsByTagName('item')) {
    const l = it.getElementsByTagName('link')[0]?.textContent
    if (l && l.trim() === link) {
      const c = it.getElementsByTagName('content:encoded')[0]
      return c ? c.textContent : null
    }
  }
  return null
}

const URL_A = `https://${SLUG}.example.com/a`
const URL_B = `https://${SLUG}.example.com/b`

// ---------- 1) 特殊字符无损往返(issue 测试方式 1) ----------

test('含 ]]> 的正文(一次/多次/开头/末尾/中文/换行/特殊字符)无损往返', () => {
  const nasty = [
    { key: 'once', url: URL_A, text: '前文]]>后文' },
    { key: 'multi', url: `${SLUG}.example.com/m`, text: 'a]]>b]]>c]]>d' },
    { key: 'lead', url: `${SLUG}.example.com/l`, text: ']]>开头的内容' },
    { key: 'trail', url: `${SLUG}.example.com/t`, text: '结尾的内容]]>' },
    { key: 'cn', url: `${SLUG}.example.com/c`, text: '中文正文,含《引号》与【括号】。\n第二行\t制表符' },
    { key: 'special', url: `${SLUG}.example.com/s`, text: '特殊 <script>alert("x")</script> & "引号" \'单引\' ]]]]>连续括号' },
  ]
  const entries = nasty.map((n) => ({
    title: `条目-${n.key}`,
    url: n.url.startsWith('http') ? n.url : `https://${n.url}/`,
    summary: `摘要-${n.key}`,
    content: n.text,
  }))
  const { code } = runGenRss(entries)
  assert.equal(code, 0, 'gen-rss 应成功退出')
  const xml = readRss()
  for (const n of nasty) {
    const url = n.url.startsWith('http') ? n.url : `https://${n.url}/`
    assert.equal(fulltextOf(xml, url), n.text, `正文应逐字无损: ${n.key}`)
  }
  // 旧版截断 bug 的反证:正文里的 ]]> 数量应多于 0 且全部保留(不丢内容)
  assert.ok(xml.includes(']]]]><![CDATA[>'), '含 ]]> 的正文应产出分段 CDATA')
})

test('不含 ]]> 的普通正文保持单段 CDATA(形态不回归)', () => {
  const { code } = runGenRss([{ title: '普通', url: URL_B, content: '普通正文,无特殊字符。' }])
  assert.equal(code, 0)
  const xml = readRss()
  assert.ok(xml.includes('<content:encoded><![CDATA[普通正文,无特殊字符。]]></content:encoded>'), '普通正文应仍是单段 CDATA')
  assert.equal(fulltextOf(xml, URL_B), '普通正文,无特殊字符。')
})

// ---------- 2) 重复刷新不丢全文(issue 测试方式 2) ----------

test('第二次刷新只给 URL+标题,旧全文(含多段 CDATA)合并保持完整', () => {
  // 第一轮:URL_A 带含 ]]> 的全文,URL_B 不带全文
  const first = runGenRss([
    { title: 't1', url: URL_A, content: '第一轮全文,含]]>分段,重复刷新不能丢。' },
    { title: 't2', url: URL_B, summary: 't2 摘要' },
  ])
  assert.equal(first.code, 0)
  const xml1 = readRss()
  assert.ok(xml1.includes(']]]]><![CDATA[>'), '第一轮应产出多段 CDATA')

  // 第二轮:同样两条,只给 URL+标题(无 content)——全文应从旧 feed 合并回来
  const second = runGenRss([
    { title: 't1-改标题', url: URL_A },
    { title: 't2', url: URL_B, content: '第二轮新增全文' },
  ])
  assert.equal(second.code, 0)
  assert.match(second.err, /保留既有全文 1 条/, '应按 link 合并回 1 条旧全文')
  const xml2 = readRss()
  assert.equal(fulltextOf(xml2, URL_A), '第一轮全文,含]]>分段,重复刷新不能丢。', '多段 CDATA 旧全文应无损合并')
  assert.equal(fulltextOf(xml2, URL_B), '第二轮新增全文')
  // 合并回来的全文再写出去仍是分段形态,第三轮还能继续合并
  assert.ok(fulltextOf(xml2, URL_A)!.includes(']]>'))
})

test('第三轮刷新:合并后的全文依然完整(多轮不衰减)', () => {
  const third = runGenRss([{ title: 't1', url: URL_A }])
  assert.equal(third.code, 0)
  assert.equal(fulltextOf(readRss(), URL_A), '第一轮全文,含]]>分段,重复刷新不能丢。')
})

// ---------- 3) 失败与并发:旧版不被破坏(issue 测试方式 3) ----------

test('空列表 / 非法 JSON / 无有效条目:拒绝发布,旧文件哈希不变', () => {
  runGenRss([{ title: 't', url: URL_A, content: '基线全文' }])
  const hash = crypto.createHash('sha256').update(readRss()).digest('hex')
  const mtime = fs.statSync(rssPath()).mtimeMs

  const cases: Array<[string, string]> = [
    ['空数组', '[]'],
    ['非法 JSON', '{not json'],
    ['无有效条目(缺 title/url)', '[{"summary":"x"}]'],
  ]
  for (const [name, stdin] of cases) {
    const r = spawnSync('npx', ['tsx', path.join(ROOT, 'scripts', 'gen-rss.ts'), SLUG], {
      input: stdin,
      encoding: 'utf8',
      env: { ...process.env, W2RSS_ROOT: TMP_ROOT },
      timeout: 60_000,
    })
    assert.equal(r.status, 1, `${name} 应 exit 1`)
    const h = crypto.createHash('sha256').update(readRss()).digest('hex')
    assert.equal(h, hash, `${name} 后旧 rss.xml 内容应不变`)
    assert.equal(fs.statSync(rssPath()).mtimeMs, mtime, `${name} 后旧 rss.xml 不应被触碰`)
  }
})

test('发布失败路径:不残留临时文件(失败清理)', () => {
  // sites 目录被换成只读 -> mkdirSync/writeFileSync 失败,应清理且不丢旧版
  runGenRss([{ title: 't', url: URL_A, content: '基线全文' }])
  const hash = crypto.createHash('sha256').update(readRss()).digest('hex')
  fs.chmodSync(siteDir(), 0o555) // 只读:目录内不可写
  try {
    const r = spawnSync('npx', ['tsx', path.join(ROOT, 'scripts', 'gen-rss.ts'), SLUG], {
      input: JSON.stringify([{ title: 't', url: URL_A, content: '新全文' }]),
      encoding: 'utf8',
      env: { ...process.env, W2RSS_ROOT: TMP_ROOT },
      timeout: 60_000,
    })
    assert.equal(r.status, 1, '发布失败应 exit 1')
    assert.match(String(r.stderr), /发布失败|校验失败/, '应报告发布失败')
  } finally {
    fs.chmodSync(siteDir(), 0o755)
  }
  // 旧版完好;目录里没有残留 .rss.xml.tmp-*
  assert.equal(crypto.createHash('sha256').update(readRss()).digest('hex'), hash)
  const leftovers = fs.readdirSync(siteDir()).filter((f) => f.startsWith('.rss.xml.tmp-'))
  assert.deepEqual(leftovers, [], '失败后不应残留临时文件')
})

test('发布期间并发读取:只看到完整旧版或完整新版(原子替换)', async () => {
  // 两个已知版本交替发布;发布循环里持续读文件,每次读到的要么是
  // 完整旧版、要么是完整新版(完整 = 能被 XML 解析且 item 数正确),
  // 绝不出现半份/解析失败。
  // 注意:必须用异步 spawn——spawnSync 阻塞事件循环,setInterval/ watcher
  // 回调都不触发,观测不到发布窗口。
  const runGenRssAsync = (entries: unknown[]): Promise<number> =>
    new Promise((resolve, reject) => {
      const child = spawn('npx', ['tsx', path.join(ROOT, 'scripts', 'gen-rss.ts'), SLUG], {
        env: { ...process.env, W2RSS_ROOT: TMP_ROOT },
        stdio: ['pipe', 'ignore', 'pipe'],
      })
      let err = ''
      child.stderr.on('data', (d) => (err += String(d)))
      child.on('error', reject)
      child.on('close', (code) => {
        if (code !== 0) reject(new Error(`gen-rss exit ${code}: ${err.slice(0, 300)}`))
        else resolve(code ?? 0)
      })
      child.stdin!.end(JSON.stringify(entries))
    })

  const v1 = runGenRss([
    { title: 'v1-1', url: URL_A, content: '版本一正文' },
    { title: 'v1-2', url: URL_B, content: '版本一正文二' },
  ])
  assert.equal(v1.code, 0)
  const xmlOld = readRss()

  const p = new DOMParser()
  const complete = (xml: string): boolean => {
    if (!xml.startsWith('<?xml')) return false
    const doc = p.parseFromString(xml, 'text/xml')
    const items = doc.getElementsByTagName('item')
    if (items.length !== 2) return false
    // 每个 item 的 link 都应是已知 URL(半份文件会截断 item)
    for (const it of items) {
      const l = it.getElementsByTagName('link')[0]?.textContent?.trim()
      if (l !== URL_A && l !== URL_B) return false
    }
    return true
  }
  // 逻辑等价:按 link 取全文文本比较(lastBuildDate 每次发布都变,不能按字节比)
  const logical = (xml: string) => `${fulltextOf(xml, URL_A) ?? ''}|${fulltextOf(xml, URL_B) ?? ''}`
  const sigOld = logical(xmlOld)
  const sigNew = logical(
    `<?xml version="1.0"?><rss version="2.0"><channel><item><link>${URL_A}</link><content:encoded><![CDATA[版本二正文,含]]]]><![CDATA[>分段字符]]></content:encoded></item><item><link>${URL_B}</link><content:encoded><![CDATA[版本二正文二]]></content:encoded></item></channel></rss>`,
  )
  assert.notEqual(sigOld, sigNew, '两个版本的全文应不同(测试前提)')

  let reads = 0
  let torn = 0
  const samples: string[] = []
  const reader = setInterval(() => {
    reads++
    try {
      const xml = fs.readFileSync(rssPath(), 'utf8')
      if (!complete(xml)) torn++
      else samples.push(xml)
    } catch {
      torn++ // 读不到文件也算异常
    }
  }, 1)

  try {
    // 交替发布 8 轮(异步,事件循环不被阻塞,读取循环全程运行)
    for (let i = 0; i < 4; i++) {
      await runGenRssAsync([
        { title: 'v1-1', url: URL_A, content: '版本一正文' },
        { title: 'v1-2', url: URL_B, content: '版本一正文二' },
      ])
      await runGenRssAsync([
        { title: 'v2-1', url: URL_A, content: '版本二正文,含]]>分段字符' },
        { title: 'v2-2', url: URL_B, content: '版本二正文二' },
      ])
    }
  } finally {
    clearInterval(reader)
  }
  const xmlNew = readRss()
  assert.ok(reads > 10, `读取循环应观测到多次读取(实际 ${reads})`)
  assert.equal(torn, 0, `读取端不应看到半份文件(异常 ${torn}/${reads})`)
  // 观测到的版本应只有两种已知形态(完整旧版或完整新版,无中间态)
  for (const s of samples) {
    const sig = logical(s)
    assert.ok(sig === sigOld || sig === sigNew, '观测到的版本只能是完整的旧版或新版')
  }
  // 最终态是完整新版
  assert.equal(fulltextOf(xmlNew, URL_A), '版本二正文,含]]>分段字符')
})
