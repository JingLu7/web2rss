#!/usr/bin/env tsx
/**
 * web2rss scraper: dahuatech(大华股份官网, https://www.dahuatech.com/)
 *
 * 站点观察结论(2026-12-06, browser-skill/bsk CLI 真实浏览器观察):
 * - 纯服务端渲染的传统站点,首页 https://www.dahuatech.com/ 302 到 /cn/,
 *   静态 HTML 即完整内容;bsk network 未见任何列表/分页 XHR/JSON API。
 *   本机 curl 与 Node fetch 带正常 UA 均 200 且内容完整(无 WAF 拦截)
 *   → 分支 A(JSON API)不可行,采用分支 B(静态 HTML fetch + 正则解析),
 *   运行期不需要浏览器。
 * - 栏目定位:用户关注「相机与成像/头部厂商:大华智慧视觉产品发布与行业
 *   解决方案」→ 最匹配栏目是「新闻中心」(/cn/news.html,导航中挂「新闻
 *   活动 > 新闻中心」,页内另有「公司资讯」同指该页)。该频道即公司官方
 *   新闻发布:产品发布、行业/行业解决方案落地案例、战略合作等,全部
 *   为官方一手发布,无商城/招聘/论坛灌水内容(招聘在独立子站
 *   job.dahuatech.com,商城不在主站,故无需额外排除栏)。
 *   同频道「电视媒体」(/cn/news/video.html)为视频链接页,不作为列表源。
 * - 分页:静态 HTML 分页,/cn/news.html(第 1 页)、/cn/news/index/2.html …
 *   每页 9 条,共 41 页(2026-12-06 观察)。本脚本抓前 2 页(18 条),
 *   满足 ≥5 条且请求克制。
 * - 条目结构(静态 HTML,列表区):
 *     <li class="cut">
 *       <a href="https://www.dahuatech.com/cn/news/info/1275.html?page=1 ">
 *         <p class="pic"><img ... alt="标题"></p>
 *         <span class="con">
 *           <h2 title="标题">标题</h2>
 *           <p class="time">2026-11-20</p>
 *           <p class="font">摘要正文…</p>
 *         </span>
 *       </a>
 *     </li>
 *   time 只含日期 → pubDate 补 00:00:00,输出 "YYYY/M/D H:mm:ss"。
 *   href 带尾部空格与 ?page=1 查询串 → trim 后去掉查询串得绝对地址。
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch + 正则解析,只用 Node 内置模块。
 *
 * 运行方式: npx tsx sites/dahuatech/scraper.ts  (stdout = JSON 数组)
 *   共 2 个列表页请求,无并发,带正常桌面 UA,无 Cookie/后台进程。
 */

const LIST_URLS = [
  'https://www.dahuatech.com/cn/news.html',
  'https://www.dahuatech.com/cn/news/index/2.html',
];
const SOURCE = '大华股份官网·新闻中心';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const decode = (s: string) =>
  s
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();

const ITEM_RE =
  /<a\s+href="([^"]*news\/info\/[^"]*)"[^>]*>[\s\S]*?<h2[^>]*>([\s\S]*?)<\/h2>[\s\S]*?<p[^>]*class="time"[^>]*>([\s\S]*?)<\/p>(?:[\s\S]*?<p[^>]*class="font"[^>]*>([\s\S]*?)<\/p>)?/g;

function parseDate(raw: string): string | undefined {
  const m = raw.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (!m) return undefined;
  return `${m[1]}/${+m[2]}/${+m[3]} 00:00:00`;
}

function normalizeUrl(href: string): string | undefined {
  let h = decodeURIComponent(href.trim());
  h = h.split('?')[0];
  if (!/^https?:\/\//.test(h)) h = 'https://www.dahuatech.com' + (h.startsWith('/') ? h : '/' + h);
  return h;
}

/** 与「大华智慧视觉产品发布与行业解决方案」相关的过滤:丢弃明显非厂商发布/资讯的条目。 */
function relevant(title: string): boolean {
  const t = title.toLowerCase();
  // 排除:招聘、商城/产品促销页、视频栏目、公告/采购(非新闻频道不会出现,防御性保留)
  if (/招聘|求职|商城|促销|优惠|视频|教程|下载/.test(t)) return false;
  // 该频道内新闻均为公司官方发布;保留与视觉/成像/智能/解决方案/合作/产品相关条目
  if (/(相机|成像|视觉|监控|摄像机|镜头|热成像|热像|ai|智能|大模型|算法|物联|解决方案|产品|发布|战略|合作|智慧|数字|巡检|行业)/.test(t)) return true;
  // 标题无法判断的相关性兜底:保留(宁缺勿滥优先,该频道本身即官方新闻频道)
  return true;
}

async function fetchPage(url: string, attempt = 1): Promise<string> {
  const res = await fetch(url, {
  signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
  headers: { 'User-Agent': UA, Accept: 'text/html' }, redirect: 'follow' });
  if (!res.ok) {
    if (attempt < 2) {
      await new Promise((r) => setTimeout(r, 1500));
      return fetchPage(url, attempt + 1);
    }
    throw new Error(`HTTP ${res.status} for ${url}`);
  }
  return res.text();
}

export async function main() {
  const entries: { title: string; url: string; pubDate?: string; summary?: string; source?: string }[] = [];
  const seen = new Set<string>();
  for (const url of LIST_URLS) {
    const html = await fetchPage(url);
    for (const m of html.matchAll(ITEM_RE)) {
      const [ , href, titleRaw, timeRaw, summaryRaw ] = m;
      const title = decode(titleRaw.replace(/<[^>]+>/g, ''));
      const u = normalizeUrl(href);
      if (!title || !u || seen.has(u)) continue;
      if (!relevant(title)) continue;
      seen.add(u);
      const summary = decode((summaryRaw ?? '').replace(/<[^>]+>/g, '')).replace(/\.\.\.|…$/, '');
      entries.push({
        title,
        url: u,
        pubDate: parseDate(timeRaw),
        summary: summary.slice(0, 300) || undefined,
        source: SOURCE,
      });
    }
    await new Promise((r) => setTimeout(r, 800)); // 克制抓取,串行小间隔
  }
  console.log(JSON.stringify(entries, null, 2));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(`dahuatech scraper failed: ${e?.message ?? e}`);
    process.exit(1);
  });
}
