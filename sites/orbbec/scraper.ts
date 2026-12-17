#!/usr/bin/env tsx
/**
 * web2rss scraper: orbbec (奥比中光 ORBBEC, https://www.orbbec.com/)
 *
 * 站点观察结论(2026-07-21, browser-skill / bsk CLI 真实浏览器观察):
 * - WordPress + Elementor 站点,首屏内容(含新闻列表)全部由服务端渲染进
 *   初始 HTML:`curl` 直取与浏览器 get-html 一致(75 个 loop-item),
 *   无 XHR/JSON 分页 API(网络面板只有静态资源与 GA 埋点)→ 分支 B 可行,
 *   分支 A 不可行;页面非 JS 渲染依赖,分支 C 不需要。
 * - 栏目定位:用户关注「3D视觉:奥比中光深度相机/3D传感器产品发布、行业
 *   动态与落地案例」→ 最匹配的列表页是
 *     https://www.orbbec.com/news/  (「In The News / Press Releases」,
 *     单页 75 条,无分页控件,覆盖 2023→2026 的产品发布、战略合作、
 *   展会动态与落地案例)。
 *   同页「Blog」「Events」是另外两个 tab(未渲染在主 DOM);
 *   /blog/ 是技术科普/买家指南博客(静态 HTML 32 条),内容偏教程,
 *   与「产品发布/行业动态/落地案例」相关性弱 → 不抓。
 *   「Store/Buy Now」(store.orbbec.com 商城)与招聘页面一律不碰。
 * - 条目结构(初始 HTML,Elementor loop-item):
 *     <a class="... news-section ..." href="https://www.orbbec.com/news/<slug>/">
 *       <div class="... newswrapimg ...">
 *         <img ... src="https://new-orbbec3d-s3.s3.amazonaws.com/
 *              wp-content/uploads/YYYY/MM/HHMMSSxx/news...<ext>">
 *       </div>
 *       <h2 class="elementor-heading-title...">标题</h2>
 *       <div class="... theme-post-excerpt ..."><div class="elementor-widget-container">
 *          摘要文字…(可能含 <a> 等内联标签)
 *       </div></div>
 *     </a>
 *   - 列表无日期字段;条目封面图上传路径含时间戳 `/uploads/YYYY/MM/HHMMSS..`,
 *     取该时间戳作 pubDate(粒度到秒,与真实发布日一致,误差极小),
 *     解析失败则缺省 pubDate。
 *   - 标题/摘要用正则从每个 loop-item 片段提取,绝对 URL 直接取 a[href]。
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch + 正则解析(运行期不需要浏览器)。
 *
 * 正文全文(content / <content:encoded>):
 * - 文章页同样是服务端渲染,正文在 Elementor `content-post` /
 *   `elementor-widget-theme-post-content` 容器(见 content.mjs),fetch 直取可解析;
 *   仅对列表产出的前 8 条逐条抓原文页,串行、单条 15s 超时、总时长预算 ~85s,
 *   合计请求 ≤ 9 个(列表 1 + 原文 8),带正常 UA。
 * - 每条正文提取为纯文本(块级换行/行内拼接/空白合并/保留段落),截断 6000 字符;
 *   提取结果 <200 字符视为失败,该条不带 content 字段;
 *   单条失败(超时/非 2xx/解析不到)只跳过该条,绝不让整站失败。
 *
 * 运行方式: npx tsx sites/orbbec/scraper.ts  (stdout = JSON 数组)
 */
import process from 'node:process';
import { extractArticleText } from './content.mjs';

const LIST_URL = 'https://www.orbbec.com/news/';
const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

const decodeEntities = (s: string): string =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&#39;|&#8217;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');

const stripTags = (s: string): string =>
  decodeEntities(s.replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();

interface Entry {
  title: string;
  url: string;
  pubDate?: string;
  summary?: string;
  source: string;
  /** 原文全文(纯文本,≤6000 字符);提取失败时缺省 */
  content?: string;
}

// 正文抓取限制:只取前 8 条;单条 15s 超时;单站正文总预算 ~85s
const CONTENT_MAX_ENTRIES = 8;
const CONTENT_TIMEOUT_MS = 15000;
const CONTENT_BUDGET_MS = 85000;
const CONTENT_MAX_LEN = 6000;
const CONTENT_MIN_LEN = 200;

async function fetchArticle(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'text/html' },
      redirect: 'follow',
      signal: AbortSignal.timeout(CONTENT_TIMEOUT_MS),
    });
    if (!res.ok) {
      // 非 2xx:跳过该条(403/406 等 WAF 拦截不重试,控制请求量)
      console.error(`orbbec: 原文页 HTTP ${res.status}: ${url}`);
      return null;
    }
    return await res.text();
  } catch (err) {
    console.error(`orbbec: 原文页失败(${(err as Error).message}): ${url}`);
    return null;
  }
}

/** 逐条(串行,预算内)给前 N 条补纯文本正文;任何单条失败只留空 content。 */
async function attachContent(entries: Entry[]): Promise<void> {
  const start = Date.now();
  for (const e of entries.slice(0, CONTENT_MAX_ENTRIES)) {
    if (Date.now() - start > CONTENT_BUDGET_MS) {
      console.error('orbbec: 正文抓取总预算耗尽,剩余条目跳过 content');
      break;
    }
    const html = await fetchArticle(e.url);
    if (!html) continue;
    const text = extractArticleText(html);
    if (text.length >= CONTENT_MIN_LEN) {
      e.content = text.slice(0, CONTENT_MAX_LEN);
    } else {
      console.error(`orbbec: 正文过短(${text.length} 字符),跳过 content: ${e.url}`);
    }
  }
}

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
  // 每个 Elementor loop-item 一段(首段是 CSS 残留,靠 regex 兜底)
  const chunks = html.split(/data-elementor-type="loop-item"/);
  for (const chunk of chunks) {
    const anchor = chunk.match(/<a[^>]*href="(https:\/\/www\.orbbec\.com\/news\/[^"?#]+)"/);
    if (!anchor) continue;
    const url = decodeEntities(anchor[1]);

    const titleMatch = chunk.match(
      /elementor-heading-title[^>]*>([\s\S]*?)<\/h[123456]>/,
    );
    const title = titleMatch ? stripTags(titleMatch[1]) : '';
    if (!title) continue;

    const excerptMatch = chunk.match(
      /theme-post-excerpt[\s\S]{0,400}?elementor-widget-container">([\s\S]*?)<\/div>/,
    );
    const summary = excerptMatch ? stripTags(excerptMatch[1]) : '';

    // 封面图上传时间戳 → pubDate (YYYY/MM/D H:mm:ss)
    // /uploads/YYYY/MM/DDHHMMSS...  (WordPress 上传路径时间戳,8 位 DDTMSS)
    const imgDateMatch = chunk.match(
      /uploads\/(\d{4})\/(\d{2})\/(\d{2})(\d{2})(\d{2})(\d{2})(?![0-9])/i,
    );
    let pubDate: string | undefined;
    if (imgDateMatch) {
      const [, y, mo, dd, hh, mi, ss] = imgDateMatch;
      // 时间戳小时字段有时是两位小时,校验范围,越界则退化为整天
      if (+hh <= 23 && +mi <= 59 && +ss <= 59) {
        pubDate = `${y}/${+mo}/${+dd} ${hh}:${mi}:${ss}`;
      } else {
        pubDate = `${y}/${+mo}/${+dd} 00:00:00`;
      }
    }

    out.push({
      title,
      url,
      ...(pubDate ? { pubDate } : {}),
      ...(summary ? { summary: summary.slice(0, 300) } : {}),
      source: 'ORBBEC News',
    });
  }

  // 去重(保持列表原始顺序,通常最新在前)
  const seen = new Set<string>();
  return out.filter((e) => {
    if (seen.has(e.url)) return false;
    seen.add(e.url);
    return true;
  });
}

// 关注范围过滤:该列表页本身就是「新闻/发布」栏目,
// 这里做防御性兜底,丢弃明显的非资讯项(商城/招聘等)
function relevant(e: Entry): boolean {
  if (/<\/?a[\s>]|click here/i.test(e.title)) return false;
  return /3d|vision|camera|depth|lidar|robot|oem|partner|launch|unveil|debut|showcas|integrat|market|standard|manufactur|data collection|ai/i.test(
    e.title + ' ' + (e.summary ?? ''),
  );
}

async function main(): Promise<void> {
  const html = await fetchList();
  const entries = parse(html).filter(relevant);
  if (entries.length === 0) {
    console.error('orbbec: 未解析到任何条目,列表结构可能已变化');
    process.exit(1);
  }
  // 给前 8 条补原文纯文本正文(串行、预算内;失败不影响条目本身)
  await attachContent(entries);
  process.stdout.write(JSON.stringify(entries, null, 2) + '\n');
}

main().catch((err) => {
  console.error(`orbbec: 抓取失败: ${(err as Error).message}`);
  process.exit(1);
});
