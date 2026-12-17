/**
 * web2rss 抓取脚本: megvii(旷视科技官网 news 栏目)
 *
 * 抓取分支: A —— 列表有 JSON API,直接 fetch(运行期不需要浏览器)。
 *
 * 观察记录:
 * - 入口/列表页: https://www.megvii.com/news/ (SPA,静态 HTML 无列表,JS 渲染列表)
 * - 列表数据来自 XHR:
 *     GET https://www.megvii.com/prod-api/home/public/article/list?categoryId={id}&lang=zh-CN&page={p}&pageSize={s}
 * - 分类: 1=新闻动态, 4=行业观察, 5=行业报告, 6=媒体观点
 *   (来自 https://www.megvii.com/prod-api/home/public/article/category/all)
 *   「广告软文、商城、招聘、灌水」无对应栏目;新闻栏目内无商城/招聘内容。
 * - 文章详情页: https://www.megvii.com/news_detail/{articleId}
 * - 用户关注: 旷视机器视觉、视觉大模型、零售/安防视觉产品发布与落地案例 →
 *   新闻动态(产品发布/落地案例)+ 行业观察/行业报告(技术、报告)最匹配;
 *   对条目做关键词软过滤,剔除纯 PR/招聘/公关声明类。
 *
 * 输出: stdout 一个 JSON 数组,元素 {title, url, pubDate?, summary?, source?}
 * 仅用 node 内置模块(fetch)。请求: 4 个分类 × 1 页(pageSize=12) + 新闻第 2 页,约 5 次。
 */

const BASE = 'https://www.megvii.com';
const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

interface RawItem {
  articleId: number;
  title: string;
  description?: string | null;
  tag?: string | null;
  releaseTime?: string | null;
  createTime?: string | null;
  categoryName?: string | null;
  externalUrl?: string | null;
}

async function fetchJson(url: string): Promise<any> {
  const res = await fetch(url, {
  signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
  headers: { 'User-Agent': UA, Accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

/** 关注相关度过滤: 命中任一关键词才保留(宁缺毋滥) */
const POSITIVE = [
  '视觉', '视频', '感知', '摄像机', '大模型', '多模态', '人脸', '门禁',
  '智能体', '智能门锁', '算法', '生产安全', '安全生产', '智慧通行', '智慧巡检',
  '智能巡检', '智慧', '智慧通行', '零售', '机器人', '城市大脑', '城市治理',
  '空间', '视觉', 'ICML', 'ACL', '电力', '石油', '石化', '消防', '矿山',
  '计算', 'AI', 'Ai', '物理世界', '多模态', '天枢', '盘古', '云瞰', '鸿图',
  '幻方', '魔方', '神行', '敏观', 'POA', '视联网', '运动猿', '安全', '安防',
];
/** 明显不相关的标题特征(公关/招聘/广告) */
const NEGATIVE = ['郑重声明', '招聘', '加入我们', '促销', '广告', '声明'];

function isRelevant(it: RawItem): boolean {
  const text = [it.title, it.tag, it.description].filter(Boolean).join(' ');
  if (NEGATIVE.some((w) => text.includes(w))) return false;
  return POSITIVE.some((w) => text.includes(w));
}

/** "2026-11-27 12:00:00" → "2026/11/27 12:00:00"; 解析不出返回 undefined */
function toPubDate(s?: string | null): string | undefined {
  if (!s) return undefined;
  const m = String(s).match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?: (\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/);
  if (!m) return undefined;
  const [, y, mo, d, h = '0', mi = '0', se = '0'] = m;
  return `${y}/${+mo}/${+d} ${+h}:${mi}:${se}`;
}

async function fetchCategory(categoryId: number, pages: number): Promise<RawItem[]> {
  const out: RawItem[] = [];
  for (let page = 1; page <= pages; page++) {
    const url = `${BASE}/prod-api/home/public/article/list?categoryId=${categoryId}&lang=zh-CN&page=${page}&pageSize=12`;
    const data = await fetchJson(url);
    const list: RawItem[] = data?.data?.list ?? [];
    out.push(...list);
    if (list.length < 12) break; // 没有更多页
  }
  return out;
}

async function main() {
  // 分类与页数: 新闻动态取 2 页(最新 + 上页凑够数量), 其余 1 页
  const cats: Array<{ id: number; pages: number }> = [
    { id: 1, pages: 2 }, // 新闻动态
    { id: 4, pages: 1 }, // 行业观察
    { id: 5, pages: 1 }, // 行业报告
    { id: 6, pages: 1 }, // 媒体观点(第三方报道,内容相关则保留)
  ];

  let raw: RawItem[] = [];
  for (const c of cats) {
    try {
      raw.push(...(await fetchCategory(c.id, c.pages)));
    } catch (e) {
      console.error(`megvii: 分类 ${c.id} 抓取失败: ${(e as Error).message}`);
    }
  }

  // 去重(按 articleId)
  const byId = new Map<number, RawItem>();
  for (const it of raw) if (it.articleId) byId.set(it.articleId, it);

  const entries = [...byId.values()]
    .filter(isRelevant)
    .map((it) => {
      const rawDate = String(it.releaseTime ?? it.createTime ?? '');
      return {
        title: String(it.title).trim(),
        url: it.externalUrl ?? `${BASE}/news_detail/${it.articleId}`,
        pubDate: toPubDate(rawDate),
        summary: String(it.description ?? it.tag ?? '').trim(),
        source: it.categoryName ?? '新闻动态',
        _sort: rawDate, // "YYYY-MM-DD HH:mm:ss" 可字典序比较
      };
    })
    .filter((e) => e.title && e.url)
    .sort((a, b) => b._sort.localeCompare(a._sort))
    .map(({ _sort, ...e }) => e);

  if (entries.length === 0) {
    console.error('megvii: 过滤后无相关条目');
    process.exit(1);
  }
  console.log(JSON.stringify(entries, null, 2));
}

main().catch((e) => {
  console.error(`megvii: 抓取失败 ${(e as Error).message}`);
  process.exit(1);
});
