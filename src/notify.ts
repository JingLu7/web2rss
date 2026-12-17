import { createHmac } from 'node:crypto'
import { NOTIFY_WEBHOOK_URL, NOTIFY_WEBHOOK_SECRET } from './config.js'

/**
 * 告警通知出口(2026-12-09 review#3)。
 *
 * 设计:
 *  - 未配置 W2RSS_NOTIFY_WEBHOOK 时完全静默(告警只落 alerts 表 + 首页红点,
 *    行为与旧版一致);配置后才推送。
 *  - 钉钉/飞书自定义机器人都是"POST JSON 就完事"的 webhook,这里发通用
 *    格式 { msgtype:'text', text:{content} };钉钉若开了加签,带
 *    timestamp+sign 查询参数(密钥走 W2RSS_NOTIFY_SECRET)。
 *  - 推送失败绝不影响主流程:只记日志,不抛异常(告警通道自己挂了
 *    不该让告警扫描崩掉)。
 *  - 调用方负责"新告警才推"(scheduler.recordAlert 已做去重);
 *    本模块不做去重,保持纯函数好测。
 */

export interface NotifyPayload {
  /** 标题行,如 "[web2rss] 刷新连续失败" */
  title: string
  /** 正文详情(可多行) */
  detail?: string
  /** 机器可读上下文,如 { slug, kind, failCount } */
  extra?: Record<string, unknown>
}

/** 钉钉加签:timestamp\nsecret 的 HMAC-SHA256 再 base64(URL 编码由 fetch 处理)。 */
export function dingSign(timestamp: number, secret: string): string {
  return createHmac('sha256', secret).update(`${timestamp}\n${secret}`).digest('base64')
}

/** 拼 webhook URL:无密钥原样;有密钥(钉钉加签)带 timestamp+sign 查询参数。 */
export function buildWebhookUrl(baseUrl: string, secret: string): string {
  if (!secret) return baseUrl
  const ts = Date.now()
  const sign = encodeURIComponent(dingSign(ts, secret))
  const sep = baseUrl.includes('?') ? '&' : '?'
  return `${baseUrl}${sep}timestamp=${ts}&sign=${sign}`
}

export function formatNotify(p: NotifyPayload): string {
  const lines = [`[${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}]`, p.title]
  // 截断点统一带日志指针(2026-12-09 01-task 执行书 #4a):通知 detail 截 200 字符,
  // 截断后附「完整日志见 logs/worker.log」,防止通知里的截断信息成为唯一线索。
  const detail = p.detail && p.detail.length > 200 ? p.detail.slice(0, 200) + ';完整日志见 logs/worker.log' : p.detail
  if (detail) lines.push(detail)
  return lines.join('\n')
}

/**
 * 推送一条告警。返回 true=已发出(或未配置时返回 false 表示"无出口")。
 * 永不抛异常。超时 5s,失败记 console.error。
 */
export async function notify(p: NotifyPayload): Promise<boolean> {
  if (!NOTIFY_WEBHOOK_URL) return false
  try {
    const res = await fetch(buildWebhookUrl(NOTIFY_WEBHOOK_URL, NOTIFY_WEBHOOK_SECRET), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ msgtype: 'text', text: { content: formatNotify(p) } }),
      signal: AbortSignal.timeout(5_000),
    })
    if (!res.ok) {
      console.error(`[notify] webhook HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`)
      return false
    }
    return true
  } catch (e) {
    console.error('[notify] webhook 推送失败:', (e as Error).message)
    return false
  }
}