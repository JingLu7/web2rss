#!/usr/bin/env tsx
/**
 * web2rss scraper: humanplus (人加智能 Human+, http://www.humanplustech.com/)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器观察):
 * - 首页为 swiper/layui 企业展示页,导航「动态」→ 列表页
 *   /News(「新闻动态 - 全部新闻」)。bsk network 全程只见图片/静态资源与
 *   百度统计、zvo 翻译接口,无列表 XHR/JSON 分页 API;bsk get-html 的
 *   初始 HTML 即含完整 27 条新闻 <li>,纯 curl(无 JS)直取 /News 与浏览器一致
 *   → 静态 HTML 渲染,非 JS 渲染依赖。
 * - 栏目定位:用户关注「物流仓储/机器人视觉:3D相机与机器视觉、仓储机器人
 *   行业信息」→ 唯一匹配的列表页就是
 *     https://www.humanplustech.com/News
 *   (单页 27 条,仅按年份筛选 ?year=2026..2020,无数字分页;条目 id 为
 *   NewsShow.aspx?id=N)。站内无商城/招聘/灌水栏目,「加入我们」(招聘)
 *   不在列表页内,无需排除页面级栏目;对条目做关键词兜底过滤即可。
 * - 条目结构(初始 HTML,ASP.NET 服务端渲染):
 *     <li class="wow fadeInUpBig" ...>
 *       <a href="/NewsShow.aspx?id=35" class="new_item">
 *         <div class="mimg"><img src='/upload/2611/2611-....webp' alt='' /></div>
 *         <div class="mfont">
 *           <span>新品发布</span>
 *           <h3>新品发布 | 让人类操作数据规模化:...</h3>
 *         </div>
 *         <div class="mbom">
 *           <p>2026-11-02</p>
 *           <div class="micon">...</div>
 *         </div>
 *       </a>
 *     </li>
 *   - 列表自带 YYYY-MM-DD 日期(仅到天)→ pubDate 归一为 "Y/M/D 00:00:00"。
 *   - 列表无摘要文字,summary 缺省(避免为 19 条逐条进详情页、请求数超预算)。
 *   - 页面输出顺序非严格时间序(尾部混入一条 2024 旧闻),抓取后按
 *     pubDate 降序排序。
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch + 正则解析(运行期不需要浏览器)。
 *
 * 运行方式: npx tsx sites/humanplus/scraper.ts  (stdout = JSON 数组)
 *   1 个列表 GET(https://www.humanplustech.com/News)+ 前 8 条详情页 GET
 *   (串行,单条 15s 超时,间隔 ≥500ms,全站原文请求 ≤10),正常 UA,无并发。
 *   详情页(NeWSHow.aspx?id=N → /NewsShow?id=N)正文在
 *   <div id="nav_body_html_info" class="xhRich_text">,辅助模块 ./content.mjs
 *   提取为纯文本(截断 6000 字符,<200 字符视为失败留空)。
 */
import process from 'node:process';
import { fetchContents } from './content.mjs';

const LIST_URL = 'https://www.humanplustech.com/News';
const BASE = 'https://www.humanplustech.com';
const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
// 只给列表产出中的前 N 条抓原文全文,一条不多(gen-rss.mjs 写入 <content:encoded>)
const CONTENT_TOP_N = 8;

interface Entry {
  title: string;
  url: string;
  pubDate?: string;
  summary?: string;
  content?: string;
  source: string;
}

const decodeEntities = (s: string): string =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&#39;|&#8217;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();

async function fetchList(): Promise<string> {
  const res = await fetch(LIST_URL, {
    signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
    headers: { 'User-Agent': UA, Accept: 'text/html' },
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`GET ${LIST_URL} -> HTTP ${res.status}`);
  return res.text();
}

function parse(html: string): Entry[] {
  const out: Entry[] = [];
  const chunks = html.match(
    /<a href="\/NewsShow\.aspx\?id=\d+" class="new_item">[\s\S]*?<\/a>/g,
  );
  if (!chunks) return out;
  for (const chunk of chunks) {
    const idMatch = chunk.match(/<a href="\/NewsShow\.aspx\?id=(\d+)"/);
    if (!idMatch) continue;
    const url = `${BASE}/NewsShow.aspx?id=${idMatch[1]}`;

    const titleMatch = chunk.match(/<h3>([\s\S]*?)<\/h3>/);
    const title = titleMatch ? decodeEntities(titleMatch[1]) : '';
    if (!title) continue;

    // 列表日期形如 2026-11-02(仅到天),归一为 "Y/M/D 00:00:00"
    const dateMatch = chunk.match(/<p>(\d{4})-(\d{1,2})-(\d{1,2})<\/p>/);
    let pubDate: string | undefined;
    if (dateMatch) {
      const [, y, mo, dd] = dateMatch;
      pubDate = `${y}/${+mo}/${+dd} 00:00:00`;
    }

    out.push({
      title,
      url,
      ...(pubDate ? { pubDate } : {}),
      source: '人加智能 Human+ 新闻动态',
    });
  }

  // 去重(按 url)
  const seen = new Set<string>();
  const unique = out.filter((e) => {
    if (seen.has(e.url)) return false;
    seen.add(e.url);
    return true;
  });

  // 页面输出非严格时间序,按日期降序(无日期的排最后)
  // pubDate 月份未补零(如 2025/5/16),先补零再比较,避免字典序错排
  const dateKey = (e: Entry): string => {
    const m = (e.pubDate ?? '').match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})/);
    return m
      ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`
      : '';
  };
  return unique.sort((a, b) => dateKey(b).localeCompare(dateKey(a)));
}

/**
 * 关注范围过滤:用户关注「物流仓储/机器人视觉:3D相机与机器视觉、仓储机器人
 * 行业信息」。/News 是该 3D 视觉/机器人公司的新闻列表,条目整体相关;
 * 这里做防御性兜底,丢弃明显不相关的(零售/营销软文、公司 PR 奖项、
 * 与机器视觉/物流仓储无关的场景):
 */
function relevant(e: Entry): boolean {
  const t = e.title;
  // 明显不相关:零售/连锁/营销软文、PR 荣誉奖项、抗疫媒体报道、
  // 与仓储物流无关的交通/计数场景(公交客流、机场排队、门店人员计数)
  const exclude =
    /门店|零售|连锁|客户心智|心智|专精特新|认定|大赛|奖项|荣誉|ChinaBang|抗疫|媒体报道|限流|机场|排队|公交|客流|人员计数|计数|煤流|采矿|矿山/;
  if (exclude.test(t)) return false;
  // 商城/招聘/灌水兜底(当前列表页不会出现,防御性保留)
  if (/商城|招聘|求职|加盟/.test(t)) return false;
  return true;
}

async function main(): Promise<void> {
  const html = await fetchList();
  const entries = parse(html).filter(relevant);
  if (entries.length < 5) {
    console.error(
      `humanplus: 仅解析到 ${entries.length} 条相关条目(<5),列表结构可能已变化`,
    );
    process.exit(1);
  }
  // 只给列表产出中的前 CONTENT_TOP_N 条抓原文全文(串行、限流;单条失败留空,不影响整站)
  const top = entries.slice(0, CONTENT_TOP_N);
  const contents = await fetchContents(top.map((e) => e.url));
  top.forEach((e, i) => {
    if (contents[i]) e.content = contents[i];
  });
  process.stdout.write(JSON.stringify(entries, null, 2) + '\n');
}

main().catch((err) => {
  console.error(`humanplus: 抓取失败: ${(err as Error).message}`);
  process.exit(1);
});
