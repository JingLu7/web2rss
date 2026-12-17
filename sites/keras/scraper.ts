/**
 * web2rss scraper: keras (keras.io)
 *
 * 关注: 深度学习框架:Keras视觉模型教程与模型算法动态
 * 排除: 广告软文、商城、招聘、灌水 (keras.io 为官方文档站,无此类栏目)
 *
 * 抓取分支: B. 静态 HTML 含列表 → fetch + 正则/DOM 解析
 * 观察结论(2026-12,bsk 真实浏览器验证):
 *   - 首页/列表页均为服务端渲染的静态 HTML(无 XHR/JSON API,network 面板无列表类请求)
 *   - /examples/vision/  —— "Computer Vision" 代码示例目录,71 张 example-card 卡片,
 *     即「Keras 视觉模型教程」,与用户关注最匹配。无分页,单页全量。
 *   - /keras_hub/presets/ —— KerasHub 预训练模型表(527 行),按视觉模型家族过滤后
 *     作为「模型算法动态」信号(新架构/新模型上线都会出现在这里)。
 *   - /guides/blog/ 等为 404,站点无博客;sitemap.xml 为 2019 年旧站遗留,无有效 lastmod,
 *     因此条目不附 pubDate(缺省,由 gen-rss 用当前时间兜底)。
 *   - 请求克制: 每次运行共 2 个 GET,串行,带常规 User-Agent。
 *
 * 输出: JSON 数组到 stdout,元素 {title, url, pubDate?, summary?, source?},url 为绝对地址。
 */

const SITE = 'https://keras.io'
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 web2rss/0.1 (+research)'

// KerasHub 预训练模型表中与「视觉」相关的模型家族(Model API 页 slug)
// 纯视觉: 分类/分割/检测/深度估计/对比学习/OCR/超分/生成 等
// 多模态(带图像输入): vision-language 与视频模型
const VISION_MODEL_SLUGS = new Set([
  // 纯视觉
  'basnet', 'clip', 'cspnet', 'deeplab_v3', 'deit', 'densenet', 'depth_anything',
  'dinov2', 'dinov3', 'efficientnet', 'hgnetv2', 'metaclip_2', 'mit', 'mobilenet',
  'mobilenetv5', 'parseq', 'resnet', 'retinanet', 'sam', 'sam3', 'siglip',
  'stable_diffusion_3', 'swin_transformer', 'vgg', 'vit', 'xception',
  // 视觉多模态(vision-language / video)
  'blip2', 'pali_gemma', 't5gemma', 't5gemma2', 'smolvlm2', 'video_prism', 'gemma3', 'gemma3n',
])

const MAX_EXAMPLES = 30 // 教程条目上限,保持 feed 可消化
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function abs(href: string): string {
  return new URL(href, SITE + '/').href
}

function textOf(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

async function fetchPage(url: string): Promise<string> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(15_000), // 2026-12-14 07-task H1:显式超时(trickle 绕过实测,默认 300s 挡不住)
    headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml' },
  })
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`)
  return await res.text()
}

/** 解析 /examples/vision/ 主内容区的 example-card 列表 */
function parseVisionExamples(html: string) {
  const main = html.slice(html.indexOf('k-main-inner'))
  if (!main) return []
  type Item = { pos: number; kind: 'h3' | 'card'; text: string; href?: string }
  const items: Item[] = []
  let m: RegExpExecArray | null
  const subcatRe = /<h3 class="example-subcategory-title">([\s\S]*?)<\/h3>/g
  while ((m = subcatRe.exec(main))) items.push({ pos: m.index, kind: 'h3', text: textOf(m[1]) })
  const cardRe = /<a href="(\/examples\/vision\/[^"]+)"[^>]*>\s*<div class="example-card">([\s\S]*?)<\/a>/g
  while ((m = cardRe.exec(main))) {
    const title = (m[2].match(/example-card-title">\s*([^<]+?)\s*</)?.[1] ?? '').trim()
    if (title) items.push({ pos: m.index, kind: 'card', text: title, href: m[1] })
  }
  items.sort((a, b) => a.pos - b.pos)
  const out: { title: string; url: string; summary: string; source: string }[] = []
  let subcat = ''
  for (const it of items) {
    if (it.kind === 'h3') { subcat = it.text; continue }
    if (!it.href) continue
    out.push({
      title: it.text,
      url: abs(it.href),
      summary: `Keras Computer Vision example${subcat ? ` · ${subcat}` : ''}`,
      source: 'keras.io Examples',
    })
  }
  return out
}

/** 解析 /keras_hub/presets/ 的预训练模型表,过滤视觉家族并聚合 */
function parseVisionPresets(html: string) {
  const start = html.indexOf('<table')
  if (start < 0) return []
  const seg = html.slice(start, html.indexOf('</table>', start))
  const rows = seg.match(/<tr>([\s\S]*?)<\/tr>/g) ?? []
  type Fam = { slug: string; name: string; href: string; count: number; first: { preset: string; params: string; desc: string } }
  const fams = new Map<string, Fam>()
  for (const row of rows) {
    const cells = row.match(/<td>([\s\S]*?)<\/td>/g)
    if (!cells || cells.length < 3) continue
    const apiMatch = cells[1].match(/href="\/keras_hub\/api\/models\/([^"/?#]+)"[^>]*>([\s\S]*?)</)
    if (!apiMatch) continue
    const slug = apiMatch[1]
    if (!VISION_MODEL_SLUGS.has(slug)) continue
    const presetName = textOf(cells[0])
    const params = textOf(cells[2])
    const desc = textOf(cells[3])
    let fam = fams.get(slug)
    if (!fam) {
      fam = { slug, name: apiMatch[2].trim(), href: apiMatch[1], count: 0, first: { preset: presetName, params, desc } }
      fams.set(slug, fam)
    }
    fam.count += 1
  }
  return [...fams.values()].map((f) => ({
    title: `${f.name}: KerasHub 视觉预训练模型 (${f.count} presets)`,
    url: abs('/keras_hub/api/models/' + f.slug),
    summary: `预训练 preset: ${f.first.preset} (${f.first.params})。${f.first.desc}`,
    source: 'keras.io KerasHub',
  }))
}

export async function main() {
  const entries: { title: string; url: string; pubDate?: string; summary?: string; source?: string }[] = []

  // 1) 视觉模型教程 /examples/vision/ (静态 HTML, 无分页)
  const visionHtml = await fetchPage(SITE + '/examples/vision/')
  const examples = parseVisionExamples(visionHtml).slice(0, MAX_EXAMPLES)
  entries.push(...examples)

  // 2) 模型算法动态 /keras_hub/presets/ (视觉家族预训练模型)
  await sleep(500)
  const presetsHtml = await fetchPage(SITE + '/keras_hub/presets/')
  const presets = parseVisionPresets(presetsHtml)
  entries.push(...presets)

  // 去重(url),保证 ≥5
  const seen = new Set<string>()
  const out = entries.filter((e) => (seen.has(e.url) ? false : (seen.add(e.url), true)))
  if (out.length < 5) {
    console.error(`scraper keras: 仅 ${out.length} 条(需 ≥5),站点结构可能已变化`)
    process.exit(1)
  }
  process.stdout.write(JSON.stringify(out, null, 2) + '\n')
}

main().catch((err) => {
  console.error('scraper keras failed:', err)
  process.exit(1)
})
