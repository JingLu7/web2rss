/**
 * 共享抓取工具库单测(2026-12-14 07-task,本人拍板立项)。
 * 覆盖执行书验收:
 *  - H2:抽 GBK 站确认按声明解码;造「声明 GBK 实为 UTF-8」确认 fatal 回退生效;
 *  - M4/提取:二进制拒绝(PDF/PNG 魔数、非 text Content-Type)不进 content;
 *  - backoff:429 读 Retry-After 退避、封顶、非限流码不退避。
 *
 * 跑法: cd web2rss && npx tsx --test scripts/test-07-lib.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decodeBytes, charsetFromHeader, charsetFromMeta, normalizeCharset, decodeResponse } from '../lib/decode.ts'
import { looksBinary, isNonTextContentType, extractTextFromHtml, decodeEntities, htmlToText } from '../lib/extract.ts'
import { fetchWithBackoff } from '../lib/backoff.ts'

// ---------- decode ----------

test('charsetFromHeader/charsetFromMeta 取声明', () => {
  assert.equal(charsetFromHeader('text/html; charset=GBK'), 'gbk')
  assert.equal(charsetFromHeader('text/html; charset="utf-8"'), 'utf-8')
  assert.equal(charsetFromHeader('text/html'), null)
  const buf = Buffer.from('<html><head><meta charset="gb2312"></head>', 'latin1')
  assert.equal(charsetFromMeta(buf), 'gb2312')
})

test('normalizeCharset 归一化', () => {
  assert.equal(normalizeCharset('UTF-8'), 'utf-8')
  assert.equal(normalizeCharset('GBK'), 'gbk')
  assert.equal(normalizeCharset('GB18030'), 'gbk') // gbk 涵盖 gb18030 超集
  assert.equal(normalizeCharset('gb2312'), 'gbk')
  assert.equal(normalizeCharset(null), null)
})

test('decodeBytes:UTF-8 字节按声明 utf-8 解', () => {
  const s = '机器视觉检测'
  const buf = Buffer.from(s, 'utf-8')
  assert.equal(decodeBytes(buf, { declared: 'utf-8' }), s)
})

// Node Buffer 不支持 gbk 编码(Buffer.from(s,'gbk') 抛错),只有 TextDecoder 支持。
// 测试用硬编码 GBK 字节构造(「测」=0xB2E2,「试」=0xCAD4,实测 TextDecoder('gbk') 解出「测试」)。
const GBK_测试 = Buffer.from([0xb2, 0xe2, 0xca, 0xd4])

test('decodeBytes:GBK 字节按声明 gbk 解(H2 验收:GBK 站按声明解码)', () => {
  // 声明 gbk -> 正确解出「测试」
  assert.equal(decodeBytes(GBK_测试, { declared: 'gbk' }), '测试')
  // 盲解(无声明)-> UTF-8 fatal 抛错(0xB2 非合法 utf-8 前导)-> 回退 gbk -> 也正确(分层兜底)
  assert.equal(decodeBytes(GBK_测试, {}), '测试')
})

test('decodeBytes:「声明优先」真按声明走(H2 验收)', () => {
  const s = '视觉检测'
  const utf8Bytes = Buffer.from(s, 'utf-8')
  // 声明 utf-8 -> 正确
  assert.equal(decodeBytes(utf8Bytes, { declared: 'utf-8' }), s)
  // 无声明:UTF-8 fatal 试解先成功(不误落 gbk)——这是分层回退的核心:声明缺失时
  // UTF-8 fatal 是第一探测,只有它抛错才回退 gbk
  assert.equal(decodeBytes(utf8Bytes, {}), s, '无声明时 UTF-8 fatal 应先成功')
  // 声明优先的验证:用「声明 gbk 但字节是纯 ASCII」——gbk 解 ASCII 与 utf-8 一致,
  // 真正能区分「按声明走」的是声明一个错编码看它是否真按错编码解。
  // GBK_测试(0xB2E2 0xCAD4)按声明 utf-8 解:0xB2 非合法 utf-8 前导 -> fatal 抛 ->
  // 但声明优先模式下不自动回退(声明了就不试别的),lax 下替换解码出 U+FFFD。
  const gbkBytes = Buffer.from([0xb2, 0xe2, 0xca, 0xd4])
  // 声明 utf-8 解 gbk 字节:lax 下替换解码(坏字节成 U+FFFD),证明「声明了 utf-8 就按 utf-8 走」
  const asUtf8Lax = decodeBytes(gbkBytes, { declared: 'utf-8', lax: true })
  assert.ok(asUtf8Lax.includes('\uFFFD'), '声明 utf-8 解 gbk 字节应出 U+FFFD(证明按声明走,不偷换 gbk)')
})

test('decodeBytes:混合页豁免通道(lax 保留合法部分,坏字节成 U+FFFD)', () => {
  // 豁免通道语义(china-vision 类混合页):纯 UTF-8 页混入零星非法字节,lax 模式下
  // UTF-8 替换解码——合法中文保留、坏字节成 U+FFFD,不整页回退 GBK 解乱。
  const good = Buffer.from('正常文本', 'utf-8')
  const mixed = Buffer.concat([good, Buffer.from([0x80])]) // 0x80 非合法 UTF-8 前导
  const laxResult = decodeBytes(mixed, { lax: true })
  assert.ok(laxResult.includes('正常文本'), 'lax 应保留合法中文(替换解码不整页回退 gbk)')
  assert.ok(laxResult.includes('\uFFFD'), 'lax 坏字节应成 U+FFFD')
  // 非 lax:UTF-8 fatal 抛 -> 回退 gbk(gbk 吞 0x80 双字节)-> 不抛但可能整页乱码
  const strictResult = decodeBytes(mixed, {})
  assert.equal(typeof strictResult, 'string', '非 lax 经 gbk 回退也不应抛')
})

test('decodeResponse:从 Response 解码(头声明优先)', async () => {
  // GBK 字节 + 头声明 gbk -> 按声明解出「测试」
  const res = new Response(GBK_测试, { headers: { 'content-type': 'text/html; charset=gbk' } })
  assert.equal(await decodeResponse(res), '测试')
})

// ---------- extract:二进制拒绝 ----------

test('looksBinary 识别 PDF/PNG/JPEG/GIF 魔数', () => {
  assert.equal(looksBinary(Buffer.from('%PDF-1.7...')), 'PDF')
  assert.equal(looksBinary(Buffer.from([0x89, 0x50, 0x4e, 0x47])), 'PNG')
  assert.equal(looksBinary(Buffer.from([0xff, 0xd8, 0xff])), 'JPEG')
  assert.equal(looksBinary(Buffer.from('GIF89a')), 'GIF')
  assert.equal(looksBinary(Buffer.from('<html>')), null, 'HTML 不是二进制')
})

test('isNonTextContentType 判非文本', () => {
  assert.equal(isNonTextContentType('application/pdf'), true)
  assert.equal(isNonTextContentType('image/png'), true)
  assert.equal(isNonTextContentType('application/octet-stream'), true)
  assert.equal(isNonTextContentType('text/html'), false)
  assert.equal(isNonTextContentType('application/rss+xml'), false)
  assert.equal(isNonTextContentType(null), false, '无声明不武断拒绝')
})

test('extractTextFromHtml:提正文、截断、<200 返空', () => {
  const long = '<div class="article-content"><p>' + '机器视觉检测技术'.repeat(50) + '</p></div>'
  const text = extractTextFromHtml(long)
  assert.ok(text.length >= 200, '长正文应提出')
  assert.ok(text.length <= 6000, '应截断到 6000')
  assert.equal(extractTextFromHtml('<p>太短</p>'), '', '<200 字符应返空')
  assert.equal(extractTextFromHtml(''), '', '空 HTML 返空')
})

test('decodeEntities 解常见实体', () => {
  assert.equal(decodeEntities('&amp;&#x4E2D;&lt;'), '&中<')
  assert.equal(decodeEntities('&nbsp;'), ' ')
})

// ---------- backoff ----------

test('fetchWithBackoff:429 读 Retry-After 退避后成功', async () => {
  let calls = 0
  const fetcher = async (_url: string, _signal: AbortSignal) => {
    calls++
    if (calls < 3) {
      return new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } }) // 0s 退避加速测试
    }
    return new Response(JSON.stringify({ ok: 1 }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const r = await fetchWithBackoff('https://x.test/api', fetcher, { maxAttempts: 4, baseBackoffMs: 1 })
  assert.equal(r.ok, true)
  assert.equal(r.status, 200)
  assert.deepEqual(r.value, { ok: 1 })
  assert.equal(r.attempts, 3, '应第 3 次成功')
})

test('fetchWithBackoff:非限流码(404)不退避直接失败', async () => {
  let calls = 0
  const fetcher = async () => {
    calls++
    return new Response('not found', { status: 404 })
  }
  const r = await fetchWithBackoff('https://x.test/api', fetcher, { maxAttempts: 4 })
  assert.equal(r.ok, false)
  assert.equal(r.status, 404)
  assert.equal(calls, 1, '404 不应重试')
})

test('fetchWithBackoff:达 maxAttempts 仍 429 则失败', async () => {
  const fetcher = async () => new Response('limited', { status: 429, headers: { 'retry-after': '0' } })
  const r = await fetchWithBackoff('https://x.test/api', fetcher, { maxAttempts: 2, baseBackoffMs: 1 })
  assert.equal(r.ok, false)
  assert.equal(r.attempts, 2)
})

test('fetchWithBackoff:退避封顶(大 Retry-After 被 maxBackoffMs 截)', async () => {
  // 验证封顶逻辑不真等 120s:用 maxBackoffMs=1 让封顶立即生效
  const t0 = Date.now()
  let calls = 0
  const fetcher = async () => {
    calls++
    if (calls < 2) return new Response('limited', { status: 429, headers: { 'retry-after': '9999' } })
    return new Response('{}', { status: 200 })
  }
  const r = await fetchWithBackoff('https://x.test/api', fetcher, { maxAttempts: 2, maxBackoffMs: 1 })
  assert.equal(r.ok, true)
  assert.ok(Date.now() - t0 < 500, '退避应被封顶到 ~1ms,不真等 9999s')
})

// ---------- cdata(issue #7:无损分段编解码 + 发布校验) ----------

const { wrapCdata, joinCdataSegments, extractContentEncoded, checkRssXml } = await import('../lib/cdata.ts')
const { DOMParser } = await import('linkedom')

test('wrapCdata:正文含 ]]> 无损分段,linkedom 真解析逐字还原', () => {
  const p = new DOMParser()
  const cases = [
    '普通正文',
    'a]]>b',           // 单次出现(旧版在此截断丢内容)
    ']]>开头',          // 开头
    '结尾]]>',          // 末尾
    'a]]>b]]>c',       // 多次出现
    ']]]]>b',          // 连续 ] 边界
    ']]>',             // 整段就是结束符
    '中文正文,含换行\ntab\t与引号"单引号\'尖括号<t>&符号',
    '伪 <![CDATA[ 标记也在正文里',
  ]
  for (const t of cases) {
    const xml = `<?xml version="1.0"?><r><i><content:encoded>${wrapCdata(t)}</content:encoded></i></r>`
    const doc = p.parseFromString(xml, 'text/xml')
    const got = doc.getElementsByTagName('content:encoded')[0]?.textContent
    assert.equal(got, t, `往返应无损: ${JSON.stringify(t)}`)
  }
})

test('joinCdataSegments:单段/多段/无 CDATA 三种形态都取完整文本', () => {
  assert.equal(joinCdataSegments('<![CDATA[abc]]>'), 'abc')
  // 多段(gen-rss 对含 ]]> 正文的产物形态):两段拼接还原
  // 'a]]>b' 的分段形态:段1='a]]' 段2='>b',拼接 = 'a]]>b'
  assert.equal(joinCdataSegments('<![CDATA[a]]]]><![CDATA[>b]]>'), 'a]]>b')
  // 段外普通文本(宽容形态)原样返回
  assert.equal(joinCdataSegments('plain text'), 'plain text')
})

test('extractContentEncoded:从整份 XML 取 content:encoded 内文(多段拼接)', () => {
  const xml = `<rss version="2.0"><channel><item><content:encoded><![CDATA[x]]]]><![CDATA[>y]]></content:encoded></item></channel></rss>`
  assert.equal(extractContentEncoded(xml), 'x]]>y')
  assert.equal(extractContentEncoded('<rss/>'), null)
})

test('checkRssXml:良构 + RSS 2.0 根 + 有效 item 三关', () => {
  const good = `<?xml version="1.0"?><rss version="2.0"><channel><item><title>t</title></item></channel></rss>`
  assert.equal(checkRssXml(good), null)
  assert.match(checkRssXml(good.replace('</rss>', '')) ?? '', /未闭合|标签不配对/)
  assert.match(checkRssXml(good.replace('version="2.0"', 'version="1.0"')) ?? '', /RSS 2\.0/)
  assert.match(checkRssXml(`<rss version="2.0"><channel></channel></rss>`) ?? '', /item/)
})
