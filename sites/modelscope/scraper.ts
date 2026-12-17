#!/usr/bin/env tsx
/**
 * web2rss scraper: modelscope (魔搭社区)
 *
 * 抓取分支: A. 列表/分页有 JSON API → 直接 fetch 该 JSON API(运行期不需要浏览器)。
 *
 * 站点观察结论(2026-12-06, browser-skill / bsk CLI 真实浏览器 + curl 对照):
 * - modelscope.cn 是「魔搭社区」(阿里发起的开源模型社区)官网, 全站 React SPA,
 *   静态 HTML 为空壳(JS 渲染), 但所有列表数据都走无鉴权的 JSON API:
 *     1) POST https://modelscope.cn/api/v1/dolphin/articles
 *        body {"PageSize":N,"PageNumber":P,"Sort":"updated"} → {Code:200,Data:{Articles:[...]}}
 *        (Spotlight「社区工坊」文章流, 共 ~285 篇, 含教程/模型发布动态;
 *         API 不认 Tag/Keyword 等过滤参数, 只能客户端过滤)
 *     2) PUT https://www.modelscope.cn/api/v1/dolphin/models
 *        body {"PageSize":100,"PageNumber":P,"Sort":"gmt_modified","Target":"downloads"}
 *        → {Code:200,Data:{Model:{Models:[...],TotalCount}}}
 *        (模型库列表, 每条含 Tasks[{Name,ChineseName,DomainName}]、LastUpdatedTime、
 *         Stars、Description; TotalCount≈30万)
 *   另有 /api/v1/tasks 提供任务体系: cv 域下含 vision-detection-tracking(视觉检测跟踪)/
 *   ocr(光学字符识别)等; 多模态域含 image-text-to-text(视觉多模态理解)。
 * - 文章/模型详情页均为 SPA, 但 URL 形态稳定且 og:url 校验可达:
 *     文章: https://www.modelscope.cn/learn/article/<Id>
 *     模型: https://www.modelscope.cn/models/<Path>/<Name>
 * - 与用户关注「开源模型社区:视觉大模型、目标检测、OCR模型动态与教程」最匹配的是:
 *     a) 模型库中 cv/多模态任务(视觉多模态理解、视觉检测跟踪、ocr、视觉分割、
 *        视觉定位、文档理解等)的模型 → 开源视觉模型动态;
 *     b) Spotlight 文章流中标题/摘要/标签命中视觉/多模态/检测/OCR/教程的文章 → 教程与动态。
 *   明确不用: 竞赛/活动/挑战赛、白皮书月报中纯运营内容、AIGC 文生图/文生视频/
 *   音频类(与关注点无关)、个人风格 LoRA/量化重传(GGUF/FP8/MLX)、招聘;
 *   模型库无商城/招聘栏目, 站点整体即开源模型社区。
 *
 * 抓取流程(全运行期纯 fetch, 无需 chromium):
 *   1) PUT dolphin/models 取前 2 页(每页 100, 页间 500ms 间隔, 带常规 UA, 15s 超时,
 *      失败重试 1 次) → 2 个请求;
 *   2) POST dolphin/articles 取 1 页 100 条(Sort=updated 最新优先) → 1 个请求;
 *   3) 客户端相关性过滤(宁缺毋滥):
 *      模型 — 仅保留 Tasks 任务名明确为视觉/CV 任务(视觉多模态理解/视觉检测跟踪/
 *      ocr/文字识别/文档理解/视觉分割/视觉定位等, 且不含文生图/文生视频/音频类)
 *      的模型; 任务标签为空的仅当模型名本身是视觉命名(ocr/检测/vlm/vision 等)才收;
 *      排除量化重传/衍生打包名(GGUF/FP8/NVFP4/MLX/多段拼接名);
 *      文章 — 标题+摘要+标签命中视觉白名单(视觉/检测/OCR/多模态/VLM/空间理解等);
 *      排除 canary 测试帖、活动/门票/竞赛/直播预告/招聘、纯 AIGC 文生图/文生视频推广;
 *   4) pubDate 用 LastUpdatedTime / GmtPublished(epoch) 转 UTC+8 的 "YYYY/M/D H:mm:ss";
 *   5) 分源按 url 去重, 合并后按日期倒序交错输出(模型 ≤10、教程/动态文章 ≤8),
 *      至多 18 条(≥5 条, 不足 exit 1)。
 *
 * 产出: ≤18 条(≥5 条)。请求预算: 3 个(模型 2 + 文章 1), 远小于 ~15 上限。
 */

const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const MODELS_API = 'https://www.modelscope.cn/api/v1/dolphin/models'
const ARTICLES_API = 'https://modelscope.cn/api/v1/dolphin/articles'
const MODEL_PAGES = [1, 2] // 模型库前 2 页 × 100 条
const ARTICLE_PAGE_SIZE = 100
const MAX_ITEMS = 18
const MIN_ITEMS = 5
const ARTICLE_CAP = 8 // 文章/教程流保留的名额上限(其余留给模型动态), 按日期交错合并
const TIMEOUT_MS = 20_000
const PAGE_DELAY_MS = 500

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

interface Entry {
  title: string
  url: string
  pubDate?: string
  summary?: string
  source?: string
  _epoch?: number // 内部排序用, 输出前移除
}

/** 带超时+UA 的 fetch, 失败返回 null(最多重试 1 次) */
async function jfetch(url: string, method: 'GET' | 'POST' | 'PUT', body?: object): Promise<any | null> {
  for (let i = 0; i < 2; i++) {
    try {
      const ctrl = new AbortController()
      const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
      const resp = await fetch(url, {
        method,
        signal: ctrl.signal,
        headers: { 'User-Agent': UA, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      })
      clearTimeout(t)
      if (!resp.ok) return null
      return await resp.json()
    } catch {
      if (i === 0) await sleep(800)
    }
  }
  return null
}

/** epoch 秒 → "YYYY/M/D H:mm:ss"(UTC+8) */
function fmtDate(epochSec: number | null | undefined): string | undefined {
  const n = typeof epochSec === 'number' ? epochSec : Number(epochSec)
  if (!Number.isFinite(n) || n < 946684800 || n > 4102444800) return undefined // 无效/太旧/太新则缺省
  const d = new Date(Math.floor(n) * 1000 + 8 * 3600 * 1000) // UTC+8 视图
  if (Number.isNaN(d.getTime())) return undefined
  const p = (x: number) => String(x)
  return `${d.getUTCFullYear()}/${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
}
function pad(n: number) {
  return String(n).padStart(2, '0')
}

function toStrArr(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x)).filter(Boolean)
  if (typeof v === 'string' && v) {
    try {
      const p = JSON.parse(v)
      if (Array.isArray(p)) return p.map((x) => String(x)).filter(Boolean)
    } catch {
      /* not json */
    }
    return [v]
  }
  return []
}

// ---------- 模型过滤 ----------
/** 视觉相关任务白名单(按 Tasks[].ChineseName / Name 匹配, 子串) */
const CV_TASK_KW = [
  '视觉', // 视觉多模态理解/视觉检测跟踪/视觉分类/视觉分割/视觉定位/视觉问答/视觉表征/视觉评价/底层视觉…
  '检测',
  '跟踪',
  '光学字符识别',
  'ocr',
  '文字识别',
  '视觉检测',
  '文档理解',
  '图像描述',
  '图像分类',
  '人脸人体',
  '三维视觉',
  '视频理解',
  '视觉多模态',
  'image-text-to-text',
  'visual-grounding',
  'visual-question-answering',
  'video-question-answering',
  'document-understanding',
  'visual-document-retrieval',
  'vision-',
  'ocr',
]
/** 与关注点无关的任务(命中即整体排除, 防止误匹配) */
const NONCV_TASK_KW = [
  '文本生成图片',
  '图片生成图片',
  '图片生成视频',
  '文本生成视频',
  '文本生成音频',
  '语音',
  '音频',
  'speech',
  'audio',
  'text-to-image',
  'text-to-video',
  'text-to-speech',
  'image-to-image',
  'image-to-video',
  'audio-visual-speech',
]
/** 模型名噪声(量化重传/衍生打包/风格 LoRA 等) */
const NAME_NOISE =
  /\b(GGUF|FP8|FP16|INT8|INT4|INT3|MLX|AWQ|GPTQ|NVFP4|Q4|Q5|Q6|Q8|VQ)\b|量化|精简版|蒸馏版|lora\b|LoRA/i
  // 衍生打包名(如 "xxx-Coder390-EfficientThink-Opus5.5-...-SFT-RLOO-MTP-...")
const DERIV_NAME = /-([A-Za-z0-9]{3,}){3,}(?:-(?:SFT|RLOO|MTP|DFlash|RLHF|LoRA)[A-Za-z0-9.-]*)?(?:-[A-Za-z0-9.]+){2,}-[A-Z]/

/** 模型名是否命中视觉关注点标题词(名称层面: OCR/检测/视觉大模型等) */
function nameIsVision(name: string): boolean {
  const n = name.toLowerCase()
  return (
    /\bocr|paddleocr|rapidocr|cabinetocr/.test(n) ||
    /detection|detector|yolo|sam\b|segmentation|seg-|tracking|tracker|pose|face[-_.]/.test(n) ||
    /-vl\b|vlm|vl-|vision|-vis\b|vlt|-video|video-|spatial/.test(n) ||
    /ocr/.test(n)
  )
}

/** 判断模型是否与「视觉大模型/目标检测/OCR」相关 */
function modelRelevant(m: any): boolean {
  const name: string = String(m.Name ?? '')
  if (NAME_NOISE.test(name)) return false
  if (DERIV_NAME.test(name)) return false
  const tasks = (Array.isArray(m.Tasks) ? m.Tasks : []).filter(
    (t: any) => t && (t.ChineseName || t.Name),
  )
  const cn = tasks.map((t: any) => String(t.ChineseName ?? '')).join(' ')
  const en = tasks.map((t: any) => String(t.Name ?? '')).join(' ').toLowerCase()
  const all = (cn + ' ' + en).toLowerCase()
  // 路径 1: 任务标签明确是视觉/CV 任务(仅看任务名, 不看标题/描述, 避免空标签+描述蹭词)
  if (tasks.length > 0 && !NONCV_TASK_KW.some((k) => all.includes(k)) && CV_TASK_KW.some((k) => all.includes(k))) {
    return true
  }
  // 路径 2: 任务标签为空时, 仅当模型名本身是视觉命名(OCR/检测/VL/视觉等)才算
  if (tasks.length === 0 && nameIsVision(name)) return true
  return false
}

function modelEntry(m: any): Entry | null {
  const name = String(m.Name ?? '').trim()
  const path = String(m.Path ?? '').trim()
  if (!name || !path) return null
  const title = `${name}（${path}）`
  const cnTasks = Array.isArray(m.Tasks)
    ? m.Tasks.map((t: any) => String(t.ChineseName ?? '')).filter(Boolean).join(' / ')
    : ''
  const desc = String(m.Description ?? '').replace(/\s+/g, ' ').trim()
  const summary = [desc.slice(0, 200), cnTasks ? `任务: ${cnTasks}` : '', `Stars: ${m.Stars ?? 0}`]
    .filter(Boolean)
    .join(' · ')
  const epoch = Number(m.LastUpdatedTime ?? m.CreatedTime) || 0
  return {
    title,
    url: `https://www.modelscope.cn/models/${encodeURIComponent(path)}/${encodeURIComponent(name)}`,
    pubDate: fmtDate(m.LastUpdatedTime ?? m.CreatedTime),
    summary: summary.slice(0, 800) || undefined,
    source: 'ModelScope 模型库',
    _epoch: epoch,
  }
}

// ---------- 文章过滤 ----------
/** 文章视觉白名单(标题+摘要+标签; 小写后匹配) */
const ART_KW = [
  '视觉',
  '目标检测',
  'ocr',
  '文字识别',
  '文档理解',
  '图像理解',
  '视频理解',
  '视觉问答',
  '多模态',
  'vlm',
  'vision-language',
  '空间理解',
  '三维',
  '3d',
  'iccv',
  'cvpr',
  '计算机视觉',
]
/** 文章排除(活动/营销/竞赛/生成类/测试帖/招聘等) */
const ART_EXCLUDE = [
  /canary/i,
  /i10110/,
  /招募|招聘/,
  /门票|运动会/,
  /直播预告/,
  /挑战赛|竞赛|赛题/,
  /邀请函|报名/,
  /文生图|文生视频|文本生成图片|文本生成视频|图像生成|视频生成|数字人|音频驱动|视频创作|图像编辑/,
  /AIGC专区|AIGC赛/,
  /月报|速报|白皮书/,
]

function articleRelevant(a: any): boolean {
  const title = String(a.Title ?? '')
  const desc = String(a.Desc ?? '')
  const tags = toStrArr(a.Tags).join(' ')
  if (ART_EXCLUDE.some((re) => re.test(title + ' ' + desc))) return false
  const hay = `${title} ${desc} ${tags}`.toLowerCase()
  return ART_KW.some((k) => hay.includes(k.toLowerCase()))
}

function articleEntry(a: any): Entry | null {
  const id = a.Id
  const title = String(a.Title ?? '').trim()
  if (!id || !title) return null
  const epoch = Number(a.GmtPublished ?? a.GmtCreated) || 0
  return {
    title,
    url: `https://www.modelscope.cn/learn/article/${id}`,
    pubDate: fmtDate(a.GmtPublished ?? a.GmtCreated),
    summary: String(a.Desc ?? '').replace(/\s+/g, ' ').trim().slice(0, 400) || undefined,
    source: 'ModelScope Spotlight',
    _epoch: epoch,
  }
}

async function main() {
  // 1) 模型库前 2 页
  const models: any[] = []
  for (let i = 0; i < MODEL_PAGES.length; i++) {
    const page = MODEL_PAGES[i]
    const data = await jfetch(MODELS_API, 'PUT', {
      PageSize: 100,
      PageNumber: page,
      Sort: 'gmt_modified',
      Target: 'downloads',
    })
    const list = data?.Data?.Model?.Models
    if (Array.isArray(list)) models.push(...list)
    if (i < MODEL_PAGES.length - 1) await sleep(PAGE_DELAY_MS)
  }

  // 2) Spotlight 文章流 1 页
  const data2 = await jfetch(ARTICLES_API, 'POST', {
    PageSize: ARTICLE_PAGE_SIZE,
    PageNumber: 1,
    Sort: 'updated',
  })
  const articles: any[] = Array.isArray(data2?.Data?.Articles) ? data2!.Data.Articles : []

  // 3) 过滤 + 组装(分源, 各自去重排序, 再按日期交错合并; 文章预留名额避免被模型挤出)
  const uniqBy = (arr: Entry[]) => {
    const seen = new Set<string>()
    const u = arr.filter((e) => (seen.has(e.url) ? false : (seen.add(e.url), true)))
    u.sort((a, b) => (b._epoch ?? 0) - (a._epoch ?? 0))
    return u
  }
  const modelEntries = uniqBy(
    models.map((m) => (modelRelevant(m) ? modelEntry(m) : null)).filter((e): e is Entry => !!e),
  )
  const articleEntries = uniqBy(
    articles.map((a) => (articleRelevant(a) ? articleEntry(a) : null)).filter((e): e is Entry => !!e),
  )

  // 5) 合并输出: 按日期倒序交错, 每源按名额截断(模型 ≤MAX_ITEMS-ARTICLE_CAP, 文章 ≤ARTICLE_CAP)
  const maxModels = Math.max(0, MAX_ITEMS - ARTICLE_CAP)
  const mergedAll: Entry[] = [...modelEntries, ...articleEntries].sort(
    (a, b) => (b._epoch ?? 0) - (a._epoch ?? 0),
  )
  const mc: Record<string, number> = {}
  const out: Entry[] = []
  for (const e of mergedAll) {
    if (out.length >= MAX_ITEMS) break
    const k = e.source ?? '?'
    mc[k] = (mc[k] ?? 0) + 1
    const cap = k === 'ModelScope Spotlight' ? ARTICLE_CAP : maxModels
    if (mc[k] > cap) continue
    out.push(e)
  }
  const finalOut = out.map(({ _epoch, ...e }) => e)

  if (finalOut.length < MIN_ITEMS) {
    console.error(`modelscope: 相关条目不足 ${MIN_ITEMS} 条(实际 ${finalOut.length}), 放弃输出`)
    process.exit(1)
  }
  process.stdout.write(JSON.stringify(finalOut, null, 2))
}

main().catch((e) => {
  console.error(`modelscope: 抓取失败: ${e?.message ?? e}`)
  process.exit(1)
})
