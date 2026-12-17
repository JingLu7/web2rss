#!/usr/bin/env tsx
/**
 * web2rss scraper: seeed (Seeed Studio, https://www.seeedstudio.com/)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器观察):
 * - 首页(www.seeedstudio.com)是 Next.js 商城 SPA + Cloudflare 挑战;
 *   主导航无独立资讯入口(/news、/news-articles 均 404),sitemap.xml
 *   全部为商城产品/分类 URL,无栏目列表。
 * - 真实资讯栏目是 WordPress 子站 /blog/(标题 "Latest News from
 *   Seeed Studio"):浏览器打开 /blog/ 时首页内容服务端渲染进初始 HTML
 *   (Elementor 文章网格,29 个 article,2026-10-29→2026-12-04,
 *   含标题/日期/摘要),网络面板无 XHR/JSON 分页接口;
 *   但 /blog/ 的 HTML 直连被 Cloudflare 403。
 * - 抓取分支: A. 列表/分页有 JSON API。WordPress REST API 直连可用
 *   (真实浏览器与 curl 均验证,HTTP 200,无需 Cloudflare 放行):
 *     https://www.seeedstudio.com/blog/wp-json/wp/v2/posts?per_page=20&page=N
 *   返回 JSON 数组,字段含 id/date(ISO8601)/link/title.rendered/
 *   excerpt.rendered/category_info/tag_info 等,分页用 page=N,
 *   超总页数返回空数组。运行期不需要浏览器。
 *   (分支 B 因 Cloudflare 403 不可行;分支 C 无需,因 API 直连可用。)
 * - 栏目定位:用户关注「开源硬件与边缘视觉部署:树莓派/视觉传感器/嵌入
 *   式机器视觉的教程实践与产品发布」→ /blog/ 全栏目即为 Seeed 官方向
 *   的技术博客/产品发布/教程栏目(含 reComputer/Jetson 边缘 AI、感知/
 *   视觉、机器人实践、XIAO/ESP32 开源硬件教程与新品发布),无其他更
 *   匹配栏目;商城产品页/论坛/招聘(Join Us)/大促(Black Friday)等
 *   通过标题+摘要关键词规则过滤丢弃。
 *
 * 抓取分支: A. 列表/分页有 JSON API → 直接 fetch 该 API(运行期不需要浏览器)。
 *
 * 运行方式: npx tsx sites/seeed/scraper.ts  (stdout = JSON 数组)
 *   仅 2 个请求(page=1,2,per_page=20,共 40 条候选),带正常 UA,
 *   串行带 2s 间隔,无并发。
 */
import process from 'node:process';

const API_BASE = 'https://www.seeedstudio.com/blog/wp-json/wp/v2/posts';
const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const PAGES = 2; // 分页取前 2 页(40 条候选)
const PER_PAGE = 20;

const decodeEntities = (s: string): string =>
  s
    .replace(/&#8217;|&#039;|&#39;/g, "'")
    .replace(/&#8220;|&#8221;/g, '"')
    .replace(/&#8211;|&#8212;/g, '–')
    .replace(/&amp;/g, '&')
    .replace(/&#\d+;/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');

const stripTags = (s: string): string =>
  decodeEntities(s.replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();

// 排除:大促/软文/招聘/活动注册/PCBA 工艺等与关注无关的内容
const EXCLUDE = RegExp(
  [
    'black[\\s\\-]?friday', 'spend[\\s\\-]?less', 'discount', 'free[\\s\\-]?shippin',
    '\\boffers?\\b', '\\bdeals?\\b', 'promo[\\s\\-]?', 'merry\\s?make', 'christmas',
    'holiday\\s?(season|greeting)', 'giveaway', 'registration', '\\bsummit\\b',
    'factory[\\s\\-]?tour', '\\bhitour\\b', 'career', 'recruit', 'hiring',
    'join[\\s\\-]?us', '\\bjobs?\\b', 'ordering[\\s\\-]?page', '\\bpcba\\b',
    '\\bpcbs?\\b', 'fusion[\\s\\-]?light', 'monthly[\\s\\-]?wrap', 'tombston',
  ].join('|'),
  'i',
);

// 关注:开源硬件/边缘 AI/机器视觉/嵌入式部署/机器人实践/新品发布。
// 仅标题命中才保留(宁缺毋滥);短词用词边界避免误配
// (如 \borin\b 不命中 "Orchard", pi 需字母前缀检查避免 "pi7" 歧义)。
const RELEVANT = new RegExp(
  '(vision|machine[\\s\\-]?vision|camera|lidar|recomputer|sensecap|goggle|glasses|' +
    'opencv|yolo|slam|nav2|inference|deploy|perception|' +
    'edge[\\s\\-]?(?:ai|computing)|ai[\\s\\-]?(?:box|camera)|' +
    'raspberry|(?<![a-z])pi(?!\\d)|jetson|\\borin\\b|' +
    '\\bros\\b|robot(ics)?|embedded|open[\\s\\-]?source|\\bvla\\b)',
  'i',
);

interface Entry {
  title: string;
  url: string;
  pubDate?: string;
  summary?: string;
  source: string;
}

interface WpPost {
  id: number;
  date: string; // ISO8601, e.g. 2026-12-04T12:12:54
  link: string;
  title: { rendered: string };
  excerpt: { rendered: string };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchPage(page: number): Promise<WpPost[]> {
  const res = await fetch(
    `${API_BASE}?per_page=${PER_PAGE}&page=${page}`,
    {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      redirect: 'follow',
    },
  );
  if (!res.ok) throw new Error(`GET ${API_BASE} (page=${page}) -> HTTP ${res.status}`);
  const data = (await res.json()) as WpPost[];
  // 用 x-total-pages 截断:超总页数时 API 返回空数组
  return Array.isArray(data) ? data : [];
}

// "2026-12-04T12:12:54" -> "2026/12/4 12:12:54"(尽力解析,失败则缺省)
function toPubDate(iso: string): string | undefined {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return undefined;
  const [, y, mo, d, h, mi, s] = m;
  return `${+y}/${+mo}/${+d} ${h}:${mi}:${s}`;
}

function relevant(p: WpPost): boolean {
  const title = stripTags(p.title.rendered);
  const summary = stripTags(p.excerpt.rendered);
  const haystackAll = title + ' ' + summary;

  if (EXCLUDE.test(haystackAll)) return false;
  // 标题命中关注关键词才保留 → 宁缺毋滥
  return RELEVANT.test(title);
}

async function main(): Promise<void> {
  const all: WpPost[] = [];
  for (let i = 1; i <= PAGES; i++) {
    const page = await fetchPage(i);
    if (page.length === 0) break; // 超出总页数
    all.push(...page);
    if (i < PAGES) await sleep(2000); // 克制,串行间隔
  }

  const seen = new Set<number>();
  const entries: Entry[] = [];
  for (const p of all) {
    if (seen.has(p.id)) continue;
    seen.add(p.id);
    if (!relevant(p)) continue;
    const title = stripTags(p.title.rendered);
    const summary = stripTags(p.excerpt.rendered);
    entries.push({
      title,
      url: p.link,
      ...(toPubDate(p.date) ? { pubDate: toPubDate(p.date)! } : {}),
      ...(summary ? { summary: summary.slice(0, 300) } : {}),
      source: 'Seeed Studio Blog',
    });
  }

  if (entries.length === 0) {
    console.error('seeed: 未解析到任何相关条目,API 结构可能已变化');
    process.exit(1);
  }
  process.stdout.write(JSON.stringify(entries, null, 2) + '\n');
}

main().catch((err) => {
  console.error(`seeed: 抓取失败: ${(err as Error).message}`);
  process.exit(1);
});
