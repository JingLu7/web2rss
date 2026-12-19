/**
 * web2rss feed 确定性检查与统计(2026-12-18 issue #8 信源质量)。
 *
 * 背景:刷新末端此前只数 `<item>` 字符串(refresh.ts 验证段)——XML 能解析但
 * 50 条骤减到 1 条、栏目漂移、长期重复都可能被当正常;rss.xml 缺失的 ready 站
 * (mvision/semiinsights 类)也没有明确诊断。本模块把「XML 良构 + RSS 2.0」
 * 检查与「feed 统计」收进一个零依赖纯函数模块:
 *
 *  - 良构检查:复用 lib/cdata.ts 的 checkWellFormed/checkXml/checkRssXml
 *    (issue #7 已把同一份检查收进 cdata;本模块再抽一份就是重复实现,
 *    这里 re-export 保持刷新链路单点 import,语义不变);
 *  - 统计(feedStats):条目数、有效链接清单、最近文章时间、频道时间、来源集合,
 *    供刷新落 sites/<id>/feed-stats.json 与告警判据(sweepFeedHealth)使用;
 *  - 比较(compareFeedStats):本次 vs 上次的链接新增/丢失、条目变化比、
 *    来源集合差异——骤减(50→1)与栏目漂移(来源集合变化)由此可量化;
 *  - 无更新判定(staleHoursOf):最近文章时间距今小时数,与站点 interval_minutes
 *    派生的阈值比较(低频站阈值天然放宽,不强制停用)。
 *
 * 全部是纯函数(读文件/写文件由调用方做),零外部依赖,不访问网络。
 * 站点 scraper 不 import 本模块(刷新链路的消费方是 refresh/gen-rss/scheduler)。
 */

import fs from 'node:fs'
import path from 'node:path'
// 良构/RSS 2.0 检查复用 lib/cdata.ts(issue #7 已把同一份检查收进 cdata,
// 本模块不再重复实现;re-export 让刷新链路仍从 feedcheck 单点 import)。
import { checkWellFormed, checkXml, checkRssXml } from './cdata.ts'

export { checkWellFormed, checkXml, checkRssXml }

// ---------- feed 统计 ----------

export interface FeedStats {
  /** 本次统计时刻(ISO) */
  at: string
  /** <item> 总数 */
  items: number
  /** 有效链接条目数(item 的 <link> 是 http(s)) */
  validLinks: number
  /** 去重后的有效链接清单(升序;骤减/新增量/栏目变化按它比较) */
  links: string[]
  /** 最近文章时间(所有 item pubDate 的最大值,ISO;解析不出为 null) */
  latestPubDate: string | null
  /** 频道 <lastBuildDate>(ISO;解析不出为 null) */
  lastBuildDate: string | null
  /** 条目来源集合(item <source> 去重排序;无 source 字段时为空数组) */
  sources: string[]
}

/** XML 实体反转义(&amp; 是 XML 转义,链接统计前必须还原;与 validate-feed 同序) */
export function unescapeXml(s: string): string {
  return s
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .replace(/&amp;/g, '&')
}

function pickTag(item: string, tag: string): string {
  const m = item.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`))
  return m ? unescapeXml(m[1].replace(/^<!\[CDATA\[|\]\]>$/g, '')).trim() : ''
}

function toIsoDate(s: string | undefined): string | null {
  if (!s) return null
  const t = Date.parse(s)
  return Number.isFinite(t) ? new Date(t).toISOString() : null
}

/**
 * 从 rss.xml 文本提取统计。只做确定性解析(正则 + 时间戳),不访问网络。
 * XML 良构性不在这里检查(调用方先 checkRssXml);解析不出的字段为 null/空,
 * 不抛异常——统计尽力而为,严重格式错误由 checkRssXml 在发布侧拦截。
 */
export function feedStats(xml: string, at?: string): FeedStats {
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => m[1])
  const links = new Set<string>()
  let validLinks = 0
  const sources = new Set<string>()
  let latest: string | null = null
  for (const item of items) {
    const link = pickTag(item, 'link')
    if (/^https?:\/\//.test(link)) {
      validLinks++
      links.add(link)
    }
    const src = pickTag(item, 'source')
    if (src) sources.add(src)
    const iso = toIsoDate(pickTag(item, 'pubDate'))
    if (iso && (!latest || iso > latest)) latest = iso
  }
  const ch = xml.match(/<channel>([\s\S]*?)<item>/)
  const lastBuild = ch ? toIsoDate(pickTag(ch[1], 'lastBuildDate')) : null
  return {
    at: at ?? new Date().toISOString(),
    items: items.length,
    validLinks,
    links: [...links].sort(),
    latestPubDate: latest,
    lastBuildDate: lastBuild,
    sources: [...sources].sort(),
  }
}

// ---------- 本次 vs 上次比较(骤减/新增量/来源漂移的量化) ----------

export interface FeedStatsCompare {
  /** 本次有、上次没有的链接数(新增加载量;prev 为 null 时 = 本次链接数) */
  newLinks: number
  /** 上次有、本次没有的链接数(丢失量;prev 为 null 时 0) */
  lostLinks: number
  /** 条目数变化比例:(now.items - prev.items) / prev.items;prev.items=0 或无 prev 时为 null */
  itemsDeltaRatio: number | null
  /** 来源集合是否变化(栏目漂移信号;prev 为 null 或 prev.sources 为空时 false——没有基线不判) */
  sourcesChanged: boolean
  /** 新增的来源(本次有、上次没有) */
  addedSources: string[]
  /** 消失的来源(上次有、本次没有) */
  removedSources: string[]
}

/**
 * 比较两次统计。prev 为 null(该站首次有统计)时:新增量 = 本次全部链接,
 * 不判骤减/漂移(itemsDeltaRatio=null、sourcesChanged=false)——没有基线就没有
 * 「变化」,只记新增,避免首抓站被误判。
 */
export function compareFeedStats(prev: FeedStats | null, now: FeedStats): FeedStatsCompare {
  const nowLinks = new Set(now.links)
  if (!prev) {
    return {
      newLinks: now.links.length, lostLinks: 0, itemsDeltaRatio: null,
      sourcesChanged: false, addedSources: [], removedSources: [],
    }
  }
  const prevLinks = new Set(prev.links)
  let newLinks = 0
  for (const l of nowLinks) if (!prevLinks.has(l)) newLinks++
  let lostLinks = 0
  for (const l of prevLinks) if (!nowLinks.has(l)) lostLinks++
  const itemsDeltaRatio = prev.items > 0 ? (now.items - prev.items) / prev.items : null
  const prevSources = new Set(prev.sources)
  const nowSources = new Set(now.sources)
  const addedSources = now.sources.filter((s) => !prevSources.has(s))
  const removedSources = prev.sources.filter((s) => !nowSources.has(s))
  return {
    newLinks,
    lostLinks,
    itemsDeltaRatio,
    sourcesChanged: addedSources.length > 0 || removedSources.length > 0,
    addedSources,
    removedSources,
  }
}

/**
 * 最近文章时间距今的小时数。latestPubDate 为 null(全部条目无 pubDate)时返回
 * null——调用方按「无法判定」处理,不判长期无更新(避免把无日期站误杀)。
 */
export function staleHoursOf(stats: FeedStats | null, nowMs: number = Date.now()): number | null {
  if (!stats?.latestPubDate) return null
  const t = Date.parse(stats.latestPubDate)
  if (!Number.isFinite(t)) return null
  return (nowMs - t) / 3600_000
}

// ---------- 文件读取(scheduler 判据用;refresh 写盘形态的单一读取方) ----------

/** feed-stats.json 文件名(sites/<id>/ 下,与 rss.xml 同级;gitignore 不收,运行时产物) */
export const FEED_STATS_FILE = 'feed-stats.json'

/**
 * 读 sites/<id>/feed-stats.json。文件不存在/JSON 损坏/字段缺失一律返回 null
 * (调用方按「无基线」处理:不判骤减/漂移,不拿坏数据当事实)。
 * 这是刷新写盘形态的唯一读取方,refresh 侧写、scheduler 侧读,形态变更只改两处。
 */
export function readFeedStats(siteDir: string): FeedStats | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(siteDir, FEED_STATS_FILE), 'utf8'))
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.links) || !Array.isArray(raw.sources)
      || typeof raw.items !== 'number' || typeof raw.validLinks !== 'number') return null
    return {
      at: typeof raw.at === 'string' ? raw.at : '',
      items: raw.items,
      validLinks: raw.validLinks,
      links: raw.links.filter((l: unknown): l is string => typeof l === 'string'),
      latestPubDate: typeof raw.latestPubDate === 'string' ? raw.latestPubDate : null,
      lastBuildDate: typeof raw.lastBuildDate === 'string' ? raw.lastBuildDate : null,
      sources: raw.sources.filter((s: unknown): s is string => typeof s === 'string'),
    }
  } catch {
    return null
  }
}

// ---------- 告警判据(纯函数,sweepFeedHealth 与测试共用) ----------

/**
 * 条目骤减判据:本次 < 基线 × ratio 且 绝对减少 ≥ minItems 才算骤减。
 * 双条件防小站正常波动误报(3→1 比例 0.67 不过半、绝对减少 2 < 5 都不告)。
 * 基线为 null(首抓/无基线)不判——没有参照点就没有「骤减」。
 */
export function isFeedDrop(baseline: FeedStats | null, now: FeedStats, ratio: number, minItems: number): boolean {
  if (!baseline || baseline.items <= 0) return false
  if (now.items >= baseline.items * ratio) return false
  return baseline.items - now.items >= minItems
}

/**
 * 栏目漂移判据(占比阈值防误报):
 *  1. 基线与本次来源集合都非空(老格式 feed / 一直无 source 的站不判);
 *  2. 差异来源数(新增+消失)≥ 基线来源数 × ratio。
 * 真实站点大量是多来源/按文章波动的集合(csdn 40 条 36 个 source、gitee 20、
 * juejin 17),来源随抓取内容逐轮变化;只要求「存在任意差异」即判漂移会让
 * 这类站常态误报、每轮巡检重发通知、且长期压着基线不重锚。占比阈值让判据
 * 随站点来源规模缩放:小来源集(单一来源站)换 1 个来源即触发(1 ≥ 1×0.5),
 * 大来源集(多来源波动站)需换掉一半以上才触发,只放过「栏目整体换掉」这类
 * 真改版。阈值由调用方传入(config.ts 的 FEED_DRIFT_RATIO,env 可覆盖)。
 */
export function isFeedDrift(baseline: FeedStats | null, now: FeedStats, ratio: number): boolean {
  if (!baseline || baseline.sources.length === 0 || now.sources.length === 0) return false
  const prev = new Set(baseline.sources)
  const cur = new Set(now.sources)
  let changed = 0
  for (const s of cur) if (!prev.has(s)) changed++
  for (const s of prev) if (!cur.has(s)) changed++
  return changed >= baseline.sources.length * ratio
}

/**
 * 长期无更新阈值(小时):按站点自己的刷新间隔派生——
 * threshold = max(interval_minutes/60 × factor, minHours)。
 * 低频站 interval 大、阈值天然放宽(「为低频站点保留可调阈值」,issue #8);
 * factor/minHours 全局 env 可覆盖。返回阈值本身,是否超阈由调用方比
 * (staleHoursOf 可能为 null = 无日期可判,不告)。
 */
export function feedStaleThresholdHours(intervalMinutes: number, factor: number, minHours: number): number {
  const byInterval = (Number.isFinite(intervalMinutes) && intervalMinutes > 0 ? intervalMinutes : 720) / 60 * factor
  return Math.max(byInterval, minHours)
}
