#!/usr/bin/env node
/**
 * web2rss feed 机器校验
 *
 * 用法:
 *   npx tsx scripts/validate-feed.ts [siteId ...]        # 默认只查 XML 结构(确定性,零误报)
 *   npx tsx scripts/validate-feed.ts --links [siteId ..] # 附加 HTTP 链接检查(仅参考,见下)
 *
 * 检查项:
 *   1. XML 合法性(默认):能解析、根元素是 <rss version="2.0">
 *   2. 链接可达性(--links):逐条请求 <item><link>,报告非 2xx 状态
 *
 * ⚠ 链接检查的已知局限(2026-12-07 实测结论,为什么默认关闭):
 *   - 误报:csdn 521 / gitee 405 / basler 406 / seeed 403 —— 浏览器实测均正常,
 *     纯 HTTP 请求被反爬 WAF 拦截,状态码不可信;
 *   - 漏报:opendatalab 链接 HTTP 200,但 SPA 前端渲染「数据不存在」,
 *     应用层故障 HTTP 状态码完全探测不到。
 *   → 链接是否有效只能在「有真浏览器的环节」验证:
 *     生成阶段由 agent 用 bsk 抽检(见 templates/generate-task.md 链接自检),
 *     维护阶段同理;本模块的链接检查仅作粗筛参考。
 *
 * 结果同时写入 sites/<id>/validate.json。
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { listScriptSites } from './db-read.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SITES_DIR = path.join(ROOT, 'sites')
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const TIMEOUT_MS = 15000
const CONCURRENCY = 6
const CHECK_LINKS = process.argv.includes('--links')

/** 轻量 XML 良构检查:标签配对(忽略自闭合与注释/CDATA),返回 null 或错误信息 */
function checkWellFormed(xml: string): string | null {
  const clean = xml.replace(/<!--[\s\S]*?-->/g, '').replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, 'CDATA')
  const stack: string[] = []
  const re = /<\/?([a-zA-Z][\w:.-]*)([^>]*?)(\/?)>/g
  let m
  while ((m = re.exec(clean))) {
    const [whole, name, , selfClose] = m
    if (selfClose) continue
    if (whole.startsWith('</')) {
      const top = stack.pop()
      if (top !== name) return `标签不配对: 期望 </${top}> 实际 </${name}> @${m.index}`
    } else {
      stack.push(name)
    }
  }
  if (stack.length) return `未闭合标签: ${stack.join(',')}`
  return null
}

function checkXml(xml: string): string | null {
  const decl = xml.slice(0, 200)
  if (/<rss[^>]*version="2\.0"/.test(decl) || /<rss[^>]*version="2\.0"/.test(xml)) return null
  return '不是 RSS 2.0(缺少 <rss version="2.0">)'
}

interface LinkCheck { url: string; ok: boolean; status?: number; waf?: boolean; error?: string }

async function checkLink(url: string): Promise<LinkCheck> {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'text/html,*/*' },
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    // 用后即弃:读掉 body 让连接复用
    await res.arrayBuffer().catch(() => {})
    if (res.ok) return { url, ok: true, status: res.status }
    if (res.status === 403 || res.status === 429) return { url, ok: false, status: res.status, waf: true }
    return { url, ok: false, status: res.status }
  } catch (e) {
    const err = e as Error
    return { url, ok: false, error: err.name === 'TimeoutError' ? '超时' : String(err.message ?? err) }
  }
}

async function pool<T, R>(items: T[], fn: (item: T) => Promise<R>, n: number): Promise<R[]> {
  const ret: R[] = new Array(items.length)
  let i = 0
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < items.length) {
      const idx = i++
      ret[idx] = await fn(items[idx])
    }
  }))
  return ret
}

interface SiteValidate {
  id: string
  xmlOk: boolean
  errors: string[]
  linkFails: LinkCheck[]
  total: number
}

async function validateSite(id: string): Promise<SiteValidate> {
  const p = path.join(SITES_DIR, id, 'rss.xml')
  const result: SiteValidate = { id, xmlOk: false, errors: [], linkFails: [], total: 0 }

  if (!fs.existsSync(p)) {
    result.errors.push('rss.xml 不存在')
    return result
  }
  const xml = fs.readFileSync(p, 'utf8')

  const xmlErr = checkWellFormed(xml) ?? checkXml(xml)
  if (xmlErr) result.errors.push(xmlErr)
  else result.xmlOk = true

  // ⚠ 必须先做 XML 实体反转义再请求:&amp; 是 XML 转义,字面请求必 404(barcodewang 案例)
  const links = [...xml.matchAll(/<item>[\s\S]*?<link>([^<]+)<\/link>/g)]
    .map((m) => m[1].trim()
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
      .replace(/&amp;/g, '&'))
    .filter((u) => /^https?:\/\//.test(u))
  // 频道 link 不在 item 里,天然排除
  result.total = links.length
  if (CHECK_LINKS) {
    const checks = await pool(links, checkLink, CONCURRENCY)
    for (const c of checks) {
      if (!c.ok) result.linkFails.push(c)
    }
  }
  return result
}

async function main() {
  const args = process.argv.slice(2).filter((a) => a !== '--links')
  // 2026-12-11 02-task #9:默认列表判据收敛到 DB(排除 archived/test-*),不再按目录扫
  const ids = args.length ? args : listScriptSites(['rss.xml'])

  let failed = 0
  for (const id of ids) {
    const r = await validateSite(id)
    fs.writeFileSync(path.join(SITES_DIR, id, 'validate.json'), JSON.stringify(r, null, 2) + '\n')
    const bad = r.errors.length || r.linkFails.length
    if (bad) failed++
    const head = `${bad ? '✗' : '✓'} ${id} (${r.total} 条链接${CHECK_LINKS ? '' : ',未检查'})`
    const lines = [head]
    for (const e of r.errors) lines.push(`    XML: ${e}`)
    for (const f of r.linkFails) {
      lines.push(`    ${f.waf ? '[WAF?] ' : ''}${f.status ?? ''}${f.error ?? ''} ${f.url}`)
    }
    console.log(lines.join('\n'))
  }
  console.log(`\n== 共 ${ids.length} 个站点,${failed} 个异常 ==`)
  process.exit(failed ? 1 : 0)
}

main()
