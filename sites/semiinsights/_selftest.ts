/** 自检:验证 parseNewsItems + matchesInterest,证明脚本逻辑正确(非内容缺失即 fail)。 */
import { readFileSync } from 'node:fs'
import { parseNewsItems, matchesInterest, EXCLUDED_CATEGORY } from './scraper.js'

// 1) 合成半导体样本:5 条应命中,2 条应不命中
const synth = `
<article class="news-item"> <a class="cover" href="/news/aoi/1001.html" title="AOI 缺陷检测设备新品发布:晶圆暗场检测精度提升" target="_blank"> <img src="x" alt="t"> </a>
    <div class="ni-body">
        <h3><a href="/news/aoi/1001.html" title="AOI 缺陷检测设备新品发布:晶圆暗场检测精度提升" target="_blank">AOI 缺陷检测设备新品发布:晶圆暗场检测精度提升</a></h3>
        <p class="intro"> 半导体视觉检测厂商发布新一代 AOI 缺陷检测设备,面向晶圆级暗场检测场景。 </p>
        <div class="ni-meta"> <span>📅 2026-12-04</span> <span>👁️ 阅读 3 </span> <span>📂 新闻</span> </div>
    </div>
</article>
<article class="news-item"> <a class="cover" href="/news/manu/1002.html" title="某半导体制造厂 12 英寸晶圆产线扩产" target="_blank"> <img src="x" alt="t"> </a>
    <div class="ni-body">
        <h3><a href="/news/manu/1002.html" title="某半导体制造厂 12 英寸晶圆产线扩产" target="_blank">某半导体制造厂 12 英寸晶圆产线扩产</a></h3>
        <p class="intro"> 晶圆厂新增产线,半导体制造产能提升。 </p>
        <div class="ni-meta"> <span>📅 2026/12/03</span> <span>👁️ 阅读 1 </span> <span>📂 新闻</span> </div>
    </div>
</article>
<article class="news-item"> <a class="cover" href="/news/semi/1003.html" title="半导体视觉检测行业峰会将于下周召开" target="_blank"> <img src="x" alt="t"> </a>
    <div class="ni-body">
        <h3><a href="/news/semi/1003.html" title="半导体视觉检测行业峰会将于下周召开" target="_blank">半导体视觉检测行业峰会将于下周召开</a></h3>
        <p class="intro"> 聚焦 AOI 与机器视觉在半导体制造中的应用。 </p>
        <div class="ni-meta"> <span>📅 2026-12-02</span> <span>👁️ 阅读 5 </span> <span>📂 新闻</span> </div>
    </div>
</article>
<article class="news-item"> <a class="cover" href="/news/eng/1004.html" title="新晶圆厂招聘半导体工艺工程师" target="_blank"> <img src="x" alt="t"> </a>
    <div class="ni-body">
        <h3><a href="/news/eng/1004.html" title="新晶圆厂招聘半导体工艺工程师" target="_blank">新晶圆厂招聘半导体工艺工程师</a></h3>
        <p class="intro"> 企业招聘:晶圆厂扩编,招聘半导体工艺工程师多名。 </p>
        <div class="ni-meta"> <span>📅 2026-12-01</span> <span>👁️ 阅读 2 </span> <span>📂 招聘</span> </div>
    </div>
</article>
<article class="news-item"> <a class="cover" href="/news/tool/1005.html" title="半导体光刻机量测设备技术解析" target="_blank"> <img src="x" alt="t"> </a>
    <div class="ni-body">
        <h3><a href="/news/tool/1005.html" title="半导体光刻机量测设备技术解析" target="_blank">半导体光刻机量测设备技术解析</a></h3>
        <p class="intro"> 光刻与量测在半导体制造中密不可分。 </p>
        <div class="ni-meta"> <span>📅 2026-11-30</span> <span>👁️ 阅读 4 </span> <span>📂 新闻</span> </div>
    </div>
</article>
<article class="news-item"> <a class="cover" href="/news/tool/1006.html" title="新型 wafer 级 inspect 系统亮相 industry 展会" target="_blank"> <img src="x" alt="t"> </a>
    <div class="ni-body">
        <h3><a href="/news/tool/1006.html" title="新型 wafer 级 inspect 系统亮相 industry 展会" target="_blank">新型 wafer 级 inspect 系统亮相 industry 展会</a></h3>
        <p class="intro"> A new wafer level inspect system for semiconductor manufacturing. </p>
        <div class="ni-meta"> <span>📅 2026-11-29</span> <span>👁️ 阅读 6 </span> <span>📂 新闻</span> </div>
    </div>
</article>
<article class="news-item"> <a class="cover" href="/news/sport/2001.html" title="勇士队夺得总冠军" target="_blank"> <img src="x" alt="t"> </a>
    <div class="ni-body">
        <h3><a href="/news/sport/2001.html" title="勇士队夺得总冠军" target="_blank">勇士队夺得总冠军</a></h3>
        <p class="intro"> 篮球比赛。 </p>
        <div class="ni-meta"> <span>📅 2026-11-28</span> <span>👁️ 阅读 9 </span> <span>📂 体育</span> </div>
    </div>
</article>
`

const all = parseNewsItems(synth)
if (all.length !== 7) throw new Error(`parse 失败: 期望 7 条,得到 ${all.length}`)
for (const e of all) {
  if (!e.url.startsWith('https://www.semiinsights.com/')) throw new Error(`url 非绝对: ${e.url}`)
  if (e.pubDate !== undefined && !/^\d{4}\/\d{1,2}\/\d{1,2} \d{2}:\d{2}:\d{2}$/.test(e.pubDate))
    throw new Error(`pubDate 格式错: ${e.pubDate}`)
}
console.log('[selftest] 解析到', all.length, '条;pubDate/url 校验 OK')
console.log('  1001 pubDate=', all[0].pubDate, '| source=', all[0].source, '| summary=', all[0].summary?.slice(0, 30))

// 兴趣过滤 + 栏目排除,模拟 main() 的保留逻辑
const keep = all.filter((e) => {
  if (EXCLUDED_CATEGORY.test(e.source ?? '') || EXCLUDED_CATEGORY.test(e.title)) return false
  return matchesInterest(`${e.title} ${e.summary ?? ''}`)
})
console.log('[selftest] 过滤后保留', keep.length, '条:', keep.map((e) => e.url))
if (keep.length !== 5) throw new Error(`期望保留 5 条(6 命中 - 1 招聘栏目剔除),得到 ${keep.length}`)
// 招聘条目: 栏目(source="招聘")命中 EXCLUDED_CATEGORY → 整条丢弃,即使正文含"半导体/晶圆"
if (!all[3].url.includes('1004') || !EXCLUDED_CATEGORY.test(all[3].source ?? ''))
  throw new Error('招聘条目的栏目排除未生效')
console.log('  招聘条目 1004 已被栏目级排除 OK')

// 2) 真实抓取 HTML 回归:体育条目应 0 命中
for (const f of ['/tmp/si-news-dump.html', '/tmp/si-news2.html', '/tmp/si-home.html']) {
  try {
    const html = readFileSync(f, 'utf-8')
    const items = parseNewsItems(html)
    const rel = items.filter((e) => matchesInterest(`${e.title} ${e.summary ?? ''}`))
    console.log(`[selftest] ${f}: items=${items.length} related=${rel.length}${rel.length ? ' ← 异常' : ' OK(0)'}`)
    if (rel.length > 0) throw new Error(`${f} 出现非预期命中: ${rel[0].title}`)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      console.log(`[selftest] ${f}: 跳过(文件不存在)`)
    } else throw e
  }
}
console.log('[selftest] ALL PASS')
