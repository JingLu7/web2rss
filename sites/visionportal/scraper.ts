#!/usr/bin/env node
/**
 * scraper.ts — visionportal (www.0755vc.com, 盈泰德 机器视觉)
 *
 * 抓取分支: B(静态 HTML 含列表 → fetch + 正则/DOM 解析)
 *   列表页 https://www.0755vc.com/dongtai (WordPress "start" 主题,服务端渲染,
 *   静态 HTML 即含完整列表,无 XHR/JSON API,无需浏览器):
 *     https://www.0755vc.com/dongtai          (首页,8~9 条)
 *     https://www.0755vc.com/dongtai/page/N   (分页,共 1700+ 页)
 *   每条为 <article class="post"> 块:
 *     <h2 class="post-title"><a href="文章绝对URL">标题</a></h2>
 *     <li class="time">YYYY-M-D</li>
 *     <li class="categories"><a class="meta-category" href="栏目">栏目</a></li>
 *     <div class="post-content"><p>摘要…</p></div>
 *   栏目混合出现: 行业动态 / 行业技术(均属「机器视觉行业动态、产品发布与教程」,保留);
 *   若混入 公司动态(企业自宣,偏广告软文)/ 招聘 等栏目 → 丢弃。
 *
 * 抓取克制: 只取前 2 页(2 个请求),串行,普通 User-Agent。
 */

const BASE = 'https://www.0755vc.com';
const LIST_URLS = [`${BASE}/dongtai`, `${BASE}/dongtai/page/2`];
const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

// 用户关注: 机器视觉行业动态、产品发布与教程 → 保留这些栏目;
// 用户不关注: 广告软文/商城/招聘/灌水 → 这些栏目的条目丢弃。
const KEEP_CATS = new Set(['行业动态', '行业技术']);

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  hellip: '…', mdash: '—', ndash: '–', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’',
  trade: '™', copy: '©', reg: '®', bull: '•',
};
function decodeEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, d) => String.fromCodePoint(parseInt(d, 16)))
    .replace(/&([a-zA-Z][a-zA-Z0-9]*);/g, (_, name: string) => NAMED_ENTITIES[name] ?? `&${name};`)
    .trim();
}

function firstMatch(html: string, re: RegExp): string | null {
  const m = html.match(re);
  return m ? m[1] : null;
}

function parseListPage(html: string) {
  const entries = [] as { title: string; url: string; pubDate?: string; summary?: string; source?: string }[];
  const articleRe = /<article class="post">([\s\S]*?)<\/article>/g;
  let m: RegExpExecArray | null;
  while ((m = articleRe.exec(html)) !== null) {
    const block = m[1];

    const title = firstMatch(block, /<h2 class="post-title">\s*<a href="([^"]+)">([\s\S]*?)<\/a>/);
    const titleUrl = title ? decodeEntities(title) : null;
    let titleText = null as string | null;
    if (title) {
      const t = block.match(/<h2 class="post-title">\s*<a href="[^"]+">([\s\S]*?)<\/a>/);
      titleText = t ? decodeEntities(t[1]) : null;
    }
    if (!titleUrl || !titleText) continue;

    const time = firstMatch(block, /<li class="time">([^<]+)<\/li>/);
    // 2025-11-1 → 2025/11/1 00:00:00;解析不出则缺省
    let pubDate: string | undefined;
    if (time) {
      const tm = time.trim().match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
      if (tm) pubDate = `${tm[1]}/${+tm[2]}/${+tm[3]} 00:00:00`;
    }

    const cat = firstMatch(block, /<a class="meta-category"[^>]*>\s*([^<]+?)\s*<\/a>/);

    const summaryRaw = firstMatch(block, /<div class="post-content">[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/);
    const summary = summaryRaw ? decodeEntities(summaryRaw.replace(/<[^>]+>/g, '')) : undefined;

    entries.push({
      title: titleText,
      url: titleUrl,
      pubDate,
      summary: summary || undefined,
      source: cat || undefined,
    });
  }
  return entries;
}

async function fetchPage(url: string): Promise<string> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
    headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'zh-CN,zh;q=0.9' },
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`fetch ${url} → HTTP ${res.status}`);
  return await res.text();
}

async function main(): Promise<void> {
  const seen = new Set<string>();
  const out: { title: string; url: string; pubDate?: string; summary?: string; source?: string }[] = [];

  for (const url of LIST_URLS) {
    let html: string;
    try {
      html = await fetchPage(url);
    } catch (e) {
      // 首页失败直接中断;分页失败则用已有结果(宁缺毋滥)
      if (url === LIST_URLS[0]) {
        console.error(`[visionportal] ${e}`);
        process.exit(1);
      }
      console.error(`[visionportal] 分页跳过: ${e}`);
      continue;
    }
    for (const e of parseListPage(html)) {
      if (seen.has(e.url)) continue;
      // 宁缺毋滥: 只保留机器视觉行业动态/技术教程栏目;
      // 无栏目信息的条目无法确认相关性,同样丢弃。
      if (e.source && !KEEP_CATS.has(e.source)) {
        console.error(`[visionportal] 丢弃不相关栏目条目: ${e.source} - ${e.title}`);
        continue;
      }
      if (!e.source) {
        console.error(`[visionportal] 丢弃无栏目条目: ${e.title}`);
        continue;
      }
      seen.add(e.url);
      out.push(e);
    }
  }

  const valid = out.filter((e) => e.title && e.url && e.url.startsWith('http'));
  if (valid.length < 5) {
    console.error(`[visionportal] 有效条目不足 5 条(仅 ${valid.length}),输出失败`);
    process.exit(1);
  }
  process.stdout.write(JSON.stringify(valid, null, 2) + '\n');
  console.error(`[visionportal] 完成: ${valid.length} 条`);
}

main().catch((e) => {
  console.error(`[visionportal] fatal: ${e?.stack ?? e}`);
  process.exit(1);
});
