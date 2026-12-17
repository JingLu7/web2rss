#!/usr/bin/env node
/**
 * scraper.ts — visionorg (www.vision.org, 《Vision》科学期刊杂志)
 *
 * 抓取分支: B(静态 HTML 含列表 → fetch + 正则/DOM 解析)
 *   observation(buk 真实浏览器): 站点为服务端渲染 Drupal 站,列表页无
 *   XHR/JSON API、非 JS 渲染,静态 HTML 即含完整列表(分支 B 成立)。
 *   与用户关注「视觉检测行业标准与行业动态(替补)」最匹配的栏目是
 *   "Science and Environment"(科学与环境,含 AI/基因/气候等技术行业动态):
 *     https://www.vision.org/search?content_type=1        (page 0,约 20 条)
 *     https://www.vision.org/search?content_type=1&page=1
 *     https://www.vision.org/search?content_type=1&page=2
 *   每条为 <article class="node node--type-(article|series|special-report)
 *   node--view-mode-list-teaser article-teaser"> 块:
 *     <div class="article-teaser__meta article-teaser__meta--issue">
 *       <a href="/fall-2026-9919">Fall 2026</a></div>          (期刊期次)
 *     <h2 class="article-teaser__title"><a href="/slug-9952"
 *       rel="bookmark"><span>Water Made Us</span></a></h2>
 *     <div class="article-teaser__meta article-teaser__meta--authors">…作者…</div>
 *     <div class="article-teaser__description"><p>摘要…</p></div>
 *
 * 过滤(宁缺毋滥):
 *   - 只保留 node--type-article;series(专题合集)/special-report(文章合集)
 *     是目录聚合页而非行业动态条目 → 丢弃;
 *   - 标题+摘要须命中科学/技术关键词才保留(行业标准与行业动态替补定位);
 *     纯信仰/道德类栏目条目(不命中关键词)自然被丢弃;
 *   - 无商城/招聘/广告页,不涉及;search 页本身即栏目过滤。
 *
 * pubDate: 列表只给期刊期次(季 + 年,如 Fall 2026),无精确日期;
 *   映射为当季代表日期(Fall/Autumn→10/1, Winter→1/1, Spring→4/1,
 *   Summer→7/1, "YYYY/M/D 00:00:00"),尽力解析,解析不出则缺省。
 *
 * 抓取克制: 3 个请求,串行,正常浏览器 User-Agent,无并发。
 */

const BASE = 'https://www.vision.org';
const LIST_URLS = [
  `${BASE}/search?content_type=1`,
  `${BASE}/search?content_type=1&page=1`,
  `${BASE}/search?content_type=1&page=2`,
];
const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

interface Entry {
  title: string;
  url: string;
  pubDate?: string;
  summary?: string;
  source?: string;
}

// 科学/技术/行业关键词(行业标准与"替补"定位:科技行业动态)。
// 短词用 \b 边界避免误伤(如 "ai" 不匹配 "maintain")。
const KEEP_RE = new RegExp(
  [
    '\\bAI\\b', 'artificial intelligence', '\\brobots?\\b', '\\bautomation\\b',
    '\\bmachine\\b', 'deep learning', 'neural', '\\bchips?\\b', '\\bcomputers?\\b',
    '\\bdata\\b', '\\bcyber', '\\bsensors?\\b', '\\bsoftware\\b',
    '\\bgene(?:tic|s|ome)?\\b', '\\bcrispr\\b', 'cloning', 'bio(?:tech|technolog|logy)',
    '\\bivf\\b', 'embryo', 'clon', '\\bbrains?\\b',
    '\\bmedic(?:ine|al)\\b', '\\bhealth(?:y|care)?\\b', '\\bpharma',
    '\\bcontraception\\b', '\\bbabies?\\b',
    '\\bclimate\\b', 'warming', '\\bcarbon\\b', '\\bclean energy', '\\benergy\\b',
    'solar', 'nuclear', 'radiation', '\\bfossil',
    '\\bplastics?\\b', '\\bchemicals?\\b', 'pollution', 'forever chemicals',
    '\\bwater\\b', '\\boceans?\\b', '\\bseas?\\b', 'flood', 'drought', 'freshwater',
    '\\bphysics\\b', '\\bspace\\b', '\\bstars?\\b', 'astronom', 'night sky',
    '\\benvironment', '\\brecycl', '\\bwaste\\b', 'compost',
    '\\bfood\\b', '\\bfarming?\\b', 'agriculture', '\\bpestic',
    '\\banimals?\\b', '\\bspecies\\b', 'wildlife', 'evolution', 'origin of life',
    'extinct', '\\bbiodiversity', 'invasiv',
    '\\bvirus(?:es)?\\b', '\\bbacteria\\b', '\\bdisease[sd]?\\b', 'superbug', '\\bpandemic\\b',
    '\\btechnology\\b', '\\bscien[ct]', '\\bengineer',
    '\\bquantum\\b', '\\bnanotech',
  ].join('|'),
  'i',
);

// 信仰/道德类栏目排除(即使误命中 keep 关键词也丢弃)
const EXCLUDE_RE = /bible|christian|gospel|church|sin\b|salvation|prayer|godly|providence|christ\b/i;

const SEASON_MONTH: Record<string, number> = {
  winter: 1,
  spring: 4,
  summer: 7,
  fall: 10,
  autumn: 10,
};

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
  nbsp: ' ', hellip: '…', mdash: '—', ndash: '–',
  ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', rsquo2: '’',
  trade: '™', copy: '©', reg: '®', bull: '•',
};

function decodeEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, d) => String.fromCodePoint(parseInt(d, 16)))
    .replace(/&([a-zA-Z][a-zA-Z0-9]*);/g, (_, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? `&${name};`);
}

function stripTags(s: string): string {
  return decodeEntities(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function issueToPubDate(issue: string | undefined): string | undefined {
  if (!issue) return undefined;
  const m = issue.trim().match(/(winter|spring|summer|fall|autumn)\s+(\d{4})/i);
  if (!m) return undefined;
  const month = SEASON_MONTH[m[1].toLowerCase()];
  return `${m[2]}/${month}/1 00:00:00`;
}

function parseListPage(htmlRaw: string): Entry[] {
  // Drupal 主题调试注释会干扰解析,先去掉
  const html = htmlRaw.replace(/<!--[\s\S]*?-->/g, '');
  const entries: Entry[] = [];
  const teaserRe = /<article class="node node--type-([a-z-]+) node--view-mode-list-teaser article-teaser">[\s\S]*?<\/article>/g;
  let m: RegExpExecArray | null;
  while ((m = teaserRe.exec(html)) !== null) {
    const type = m[1];
    if (type !== 'article') continue; // 只保留单篇文章,丢弃专题合集页
    const block = m[0];

    const titleM = block.match(/<h2 class="article-teaser__title">\s*<a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>\s*<\/h2>/);
    if (!titleM) continue;
    const url = new URL(titleM[1], BASE).href;
    const title = stripTags(titleM[2]);
    if (!title) continue;

    const issueM = block.match(/article-teaser__meta--issue">[\s\S]*?<a[^>]*>\s*([^<]+?)\s*<\/a>/);
    const issue = issueM ? stripTags(issueM[1]) : undefined;

    const authorsM = block.match(/article-teaser__meta--authors">([\s\S]*?)<\/div>/);
    const authors = authorsM ? stripTags(authorsM[1]) : undefined;

    const descM = block.match(/article-teaser__description">\s*<p>([\s\S]*?)<\/p>/);
    const summary = descM ? stripTags(descM[1]) : undefined;

    const text = `${title} ${summary ?? ''}`.toLowerCase();
    if (EXCLUDE_RE.test(text)) continue; // 信仰/道德类栏目
    if (!KEEP_RE.test(text)) continue;   // 非科技行业动态

    entries.push({
      title,
      url,
      pubDate: issueToPubDate(issue),
      summary: [issue ? `《Vision》${issue}刊` : '', summary].filter(Boolean).join(' — '),
      source: authors ? `Vision: ${authors}` : 'Vision',
    });
  }
  return entries;
}

async function fetchList(url: string): Promise<string> {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'text/html' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

async function main() {
  const all: Entry[] = [];
  const seen = new Set<string>();
  for (const url of LIST_URLS) {
    const html = await fetchList(url);
    for (const e of parseListPage(html)) {
      if (seen.has(e.url)) continue;
      seen.add(e.url);
      all.push(e);
    }
    // 串行、克制
    await new Promise((r) => setTimeout(r, 800));
  }
  if (all.length === 0) {
    console.error('visionorg: 未解析到任何条目');
    process.exit(1);
  }
  process.stdout.write(JSON.stringify(all, null, 2) + '\n');
  console.error(`visionorg: 产出 ${all.length} 条`);
  if (all.length < 5) {
    console.error('visionorg: 条目不足 5 条');
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`visionorg: 抓取失败: ${err?.message ?? err}`);
  process.exit(1);
});
