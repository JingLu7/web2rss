#!/usr/bin/env tsx
/**
 * web2rss scraper: adlink (ADLINK Technology, https://www.adlinktech.com/)
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器观察):
 * - 站点为 ASP.NET(.aspx),www.adlinktech.com 会 302 到 www.adlinktech.com.cn。
 *   News & Events 板块入口 https://www.adlinktech.com/en/news 是「Latest News /
 *   Events / In the News / Latest Blog」组合页,不是完整列表。
 *   「See All News」指向的完整新闻列表页:
 *     https://www.adlinktech.com/en/news-press-releases   (10 页 × 10 条 = 100 条)
 *   该页带「All Categories / Product News / Company News」分类筛选与按日期/标题
 *   排序,全部走前端 switchPage() / newsSortChange() 客户端逻辑(非 URL 分页)。
 * - 列表不在页面静态 HTML 中(curl 实测 0 个 news-list-item):
 *   页面 JS 通过 `$("#news-container-id").load(
 *       "/Products/NewsServiceHandler.ashx?lang=en&isSubView=yes")` 拉取
 *   一个 **HTML 片段**(非 JSON),内含全部 100 条(含 data-page 属性,
 *   客户端据此做 10 页分页与筛选排序)。该端点用普通 UA + Referer 直取即可,
 *   运行期不需要浏览器 → 抓取分支:
 *   B. 静态 HTML 含列表 → fetch + 正则解析
 *     (对本站特化为:直接 fetch 列表 AJAX 端点返回的 HTML 片段再解析,
 *      端点非 JSON,故不属分支 A;页面静态 HTML 无列表且无需 headless
 *      渲染,分支 C 不需要。)
 * - 列表页中「Product News / Company News」两分类均含与用户关注
 *   「3D视觉/边缘部署:嵌入式视觉/边缘计算与机器视觉行业信息」相关的内容;
 *   站点无商城/招聘栏目(官网 Products 为产品目录页,非购物流程;Careers
 *   为招聘页,一律不碰)。广告软文/灌水不存在独立栏目,由关键词兜底过滤。
 * - 条目结构(HTML 片段,DOM 顺序即最新在前):
 *     <a href="/en/news/<slug>" class="news-list-item" data-page="N"
 *        data-sort-date="-63..." data-sort-title="N" data-filter-type="0|1">
 *       <div class="news-list-item-img"><img ...></div>
 *       <div class="news-list-item-info">
 *         <h3>标题(可能含 &ndash; 等实体)</h3>
 *         <p>摘要,尾部常有 "..." 截断</p>
 *         <p>Sep 04, 2026</p>
 *         <div class="btn btn-red pull-right">Read More</div>
 *       </div>
 *     </a>
 *   - pubDate: 仅日期无时间(如 "Sep 04, 2026"),解析为 "YYYY/M/D 00:00:00"。
 *     不用 data-sort-date(其为负值 .NET tick,量级异常,仅作前端排序用)。
 *   - data-filter-type: 0=Product News, 1=Company News,不参与过滤。
 *
 * 抓取策略:
 * - 仅 1 个请求(列表端点),带正常 UA/Referer,无并发。
 * - 列表共 10 页(客户端分页),等效于取最新 3 页(30 条)后做相关性过滤。
 * - 相关性过滤(宁缺毋滥):
 *   硬排除(标题命中即弃):显示器/监视器/触摸屏/面板电脑/医疗/游戏/SSD/
 *   媒体播放器/vRAN/私有网络/办公室设立/出口合规/FDA/认证/奖项/收购投资等
 *   明显与「嵌入式视觉/边缘计算/机器视觉」无关或属「广告软文」性质的企业公告。
 *   保留(标题或摘要命中):edge AI/边缘计算平台、NVIDIA/Jetson/GPU/RTX、
 *   视觉(3D vision/stereo/深度/相机/machine vision/robot vision)、
 *   机器人/AMR、IIoT 边缘网关、嵌入式(AI/视觉/计算)部署等。
 *   摘要中的套话("ADLINK Technology Inc., a global leader in edge ...")
 *   先剥离,避免企业公告靠模板词误命中。
 *
 * 运行方式: npx tsx sites/adlink/scraper.ts  (stdout = JSON 数组)
 */
import process from 'node:process';
// @ts-expect-error 相邻辅助模块(ESM, 无类型声明)
import { attachContent } from './content.mjs';

const LIST_API =
  'https://www.adlinktech.com/Products/NewsServiceHandler.ashx?lang=en&isSubView=yes';
const LIST_PAGE = 'https://www.adlinktech.com/en/news-press-releases';
const BASE = 'https://www.adlinktech.com';
const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const MAX_ITEMS = 30; // 等效最新 3 页(10 条/页)

const decodeEntities = (s: string): string =>
  s
    .replace(/&nbsp;/g, ' ')
    .replace(/&ndash;/g, '–')
    .replace(/&mdash;/g, '—')
    .replace(/&rsquo;/g, '’')
    .replace(/&lsquo;/g, '‘')
    .replace(/&ldquo;/g, '“')
    .replace(/&rdquo;/g, '”')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&reg;/g, '®')
    .replace(/&trade;/g, '™')
    .replace(/&copy;/g, '©')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');

const stripTags = (s: string): string =>
  decodeEntities(s.replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();

// 摘要中的公司套话,命中过滤前先剥离
const BOILERPLATE =
  /adlink technology inc\.?[,–-]?\s*(?:a global leader in (?:edge (?:ai )?computing|industrial (?:edge (?:ai )?computing|embedded computing))|(?:a global leader in edge (?:ai )?computing),?)[\s,.-]*/gi;

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

function parsePubDate(raw: string): string | undefined {
  const m = raw.match(/([A-Z][a-z]{2})\s+(\d{1,2}),?\s+(\d{4})/);
  if (!m) return undefined;
  const mo = MONTHS[m[1].toLowerCase()];
  if (!mo) return undefined;
  return `${+m[3]}/${mo}/${+m[2]} 00:00:00`;
}

interface Entry {
  title: string;
  url: string;
  pubDate?: string;
  summary?: string;
  source: string;
  content?: string; // 原文全文(纯文本),由 attachContent 附在前 8 条上,抓取失败则缺省
}

async function fetchList(): Promise<string> {
  const res = await fetch(LIST_API, {
    signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
    headers: {
      'User-Agent': UA,
      Accept: 'text/html, */*; q=0.01',
      Referer: LIST_PAGE,
    },
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`GET ${LIST_API} -> HTTP ${res.status}`);
  return res.text();
}

function parse(html: string): Entry[] {
  const out: Entry[] = [];
  const itemRe =
    /<a href="(\/en\/news\/[^"]+)"\s+class="news-list-item"[\s\S]*?<h3>([\s\S]*?)<\/h3>[\s\S]*?<div class="btn\b[\s\S]*?<\/a>/g;
  const seen = new Set<string>();
  for (let m = itemRe.exec(html); m; m = itemRe.exec(html)) {
    const url = BASE + m[1];
    if (seen.has(url)) continue;
    seen.add(url);
    const title = stripTags(m[2]);
    if (!title) continue;
    // h3 之后、按钮之前的 <p> 里:一般是先摘要后日期,也可能只有一处日期
    const paras = Array.from(
      m[0].slice(m[0].indexOf('</h3>')).matchAll(/<p[^>]*>[\s\S]*?<\/p>/g),
    ).map((p) => stripTags(p[0]));
    let pubDate: string | undefined;
    let summary = '';
    for (const p of paras) {
      if (parsePubDate(p)) pubDate = parsePubDate(p)!;
      else if (p) summary = p; // 取最后一个非日期 <p>(即摘要)
    }
    out.push({
      title,
      url,
      ...(pubDate ? { pubDate } : {}),
      ...(summary ? { summary: summary.slice(0, 300) } : {}),
      source: 'ADLINK News',
    });
  }
  return out;
}

// 标题命中即弃:明显与关注方向无关的栏目/主题(宁缺毋滥)
const TITLE_EXCLUDE =
  /best[- ]?in[- ]?show|\b(monitor|monitors|touch screen|touchscreen|panel pc|panel pcs|medical|medtech|himss|medica|operat\w* room|gaming|game( |-)?media player|media players?|ssd|ssds|vran|virtualized radio|microran|micro-ran|private network|offices?|establish(es|ed|ment)?|expansion in|new office|compliance|certification|certified|certifies|is[o ]?26262|\bfda\b|awards?|award|excellence|acqui\w*|investment|spin-?out|spin out|tt[- ]?tech|zettascale|partner center|eRMA)\b/i;

// 相关性:边缘AI/边缘计算/3D视觉/嵌入式视觉/机器视觉/机器人/IIoT 部署
const RELEVANT =
  /\bedge (?:ai|comput\w*|platform\w*|server\w*|solution\w*|device\w*|network\w*|gateway\w*|transform\w*|data)|\bphysical ai\b|\bai\b|jetson|nvidia|rtx|\bgpu\b|inference|machine vision|robotic vision|\bvision\b|\bvisual\w*|\b3[- ]?d\b|\bcamera\w*|\bstereo\b|\bdepth\b|\brobot\w*|\bamr\b|\baiot\b|\biiot\b|\bautonom\w*|\bperception\b|\bdlap\b|embedded (?:vision|ai|computing|edge|solution\w*)/i;

function relevant(e: Entry): boolean {
  const title = e.title;
  if (TITLE_EXCLUDE.test(title)) return false;
  const blob = `${title} ${e.summary ?? ''}`.replace(BOILERPLATE, ' ');
  return RELEVANT.test(blob);
}

async function main(): Promise<void> {
  const html = await fetchList();
  const entries = parse(html).slice(0, MAX_ITEMS).filter(relevant);
  if (entries.length === 0) {
    console.error('adlink: 未解析到任何相关条目,列表结构可能已变化');
    process.exit(1);
  }
  // 对列表前 8 条抓原文正文(纯文本): 串行/单条 15s 超时/间隔 >=500ms,
  // 全文请求 <=10 个, 90s 截止; 单条失败留空 content, 绝不让整站失败。
  try {
    const r = await attachContent(entries, {
      maxItems: 8,
      maxRequests: 10,
      deadline: Date.now() + 90000,
    });
    console.error(`adlink: content 抓取 requested=${r.requested} withContent=${r.withContent}`);
  } catch (err) {
    console.error(`adlink: content 阶段异常(忽略, 以现有条目输出): ${(err as Error).message}`);
  }
  process.stdout.write(JSON.stringify(entries, null, 2) + '\n');
}

main().catch((err) => {
  console.error(`adlink: 抓取失败: ${(err as Error).message}`);
  process.exit(1);
});
