import { StringDecoder } from 'node:string_decoder'

/**
 * 子进程输出缓冲工具(2026-12-11 04-task 执行书第 1 组,runner.ts/refresh.ts 共用)。
 *
 * 两个工具:
 * - TailBuffer:子进程 stderr 只保留尾部 N 字节的滑动窗口(默认 64KB,
 *   config.STDERR_TAIL_BYTES)。超限从头部丢弃 Buffer 片段;转字符串统一过
 *   StringDecoder——尾窗切点落在多字节字符(中文/emoji)中间时,半个字符不会
 *   变成 U+FFFD。字符串累加再 slice 的写法会切坏多字节字符且坏字符无法修复
 *   (深度研究书发现一实测:逐 chunk toString 已让现网 stderr/refresh.log 出现
 *   U+FFFD),Buffer 尾窗 + StringDecoder 无损。
 * - LineAccumulator:NDJSON 行缓冲用 chunk 数组收集,遇换行一次 concat 出整行。
 *   逐次 Buffer.concat([buf, chunk]) 是 O(n²):20MB 单行实测 2001ms vs 数组方案
 *   8.4ms(238 倍,深度研究书发现二)。正常几 KB 行无感,异常超长行时收益显形。
 */

/**
 * 尾窗缓冲:推入 chunk,只保留尾部 maxBytes 字节;toString() 过 StringDecoder,
 * 切点劈开的半个字符不会变成 U+FFFD。
 *
 * 内存有界:任意时刻驻留 ≤ maxBytes(实测 50MB stderr 喂入后驻留 ≈64KB,
 * 深度研究书实测策略 B)。toString() 可重复调用(每次用新 StringDecoder 全量
 * 解码,幂等);流结束时若尾字节是不完整多字节字符,按无效尾丢弃(正确语义)。
 *
 * 窗口开头的不完整字符(04-task 实施修正):尾窗从头部丢片段后,窗口开头可能
 * 落在一个多字节字符的中间(如「测」的 3 字节被丢 1 字节)。StringDecoder 只
 * 缓冲「结尾」的不完整序列,开头的残缺序列会原样解出 U+FFFD 且无法修复
 * (深度研究书发现一限定 2 的同一坑,研究书未覆盖此实现细节)。toString() 先
 * 跳过开头的 1-3 个无效引导字节(UTF-8 续字节 0x80-0xBF 不作引导,最多丢 3
 * 个就遇到合法引导或 ASCII),窗口内容从第一个完整字符开始解码,无损。
 */
export class TailBuffer {
  private chunks: Buffer[] = []
  private total = 0
  private trimmed = false

  constructor(private readonly maxBytes: number) {}

  push(chunk: Buffer | string): void {
    const b = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    if (b.length === 0) return
    this.chunks.push(b)
    this.total += b.length
    // 超限从头部丢片段,只留尾部 maxBytes(尾窗语义:保留最新的)
    while (this.total > this.maxBytes) {
      const head = this.chunks[0]
      const over = this.total - this.maxBytes
      if (this.chunks.length === 1) {
        // 单段就超限:只留该段最后 maxBytes 字节
        this.chunks[0] = head.subarray(head.length - this.maxBytes)
        this.total = this.maxBytes
      } else if (head.length <= over) {
        this.chunks.shift()
        this.total -= head.length
      } else {
        this.chunks[0] = head.subarray(over)
        this.total -= over
      }
      this.trimmed = true
    }
  }

  /** 当前缓冲字节数(截断后恒为窗口大小)。 */
  get size(): number {
    return this.total
  }

  /** 是否发生过截断(总推入量曾超过 maxBytes)。落盘截断标记用(refresh.log)。 */
  get truncated(): boolean {
    return this.trimmed
  }

  /** 当前缓冲内容的字符串(过 StringDecoder,无损;可重复调用)。 */
  toString(): string {
    if (this.chunks.length === 0) return ''
    const all = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks)
    // 跳过开头的残缺字符(截断切点劈开多字节字符时,窗口开头可能是半个字符:
    // 引导字节 + 不完整的续字节,或纯续字节)。StringDecoder 只缓冲「结尾」的
    // 不完整序列,开头的残缺会原样解出 U+FFFD 且无法修复(深度研究书发现一
    // 限定 2 的同一坑,研究书未覆盖此实现细节)。逐字节判定:ASCII 或完整
    // 多字节序列即停;残缺引导(引导字节存在但续字节不足/混入非续字节)则
    // 整字符丢弃后重新判定。最多丢 3 字节(UTF-8 最长 4 字节,引导 1 + 续 3)。
    let start = 0
    while (start < all.length && start < 3) {
      const b = all[start]
      if (b < 0x80) break // ASCII:合法,窗口从这开始
      if ((b & 0xE0) === 0xC0) { // 2 字节引导
        if (start + 1 < all.length && (all[start + 1] & 0xC0) === 0x80) break
        start++ // 引导后无续字节:残缺,丢引导字节重判
        continue
      }
      if ((b & 0xF0) === 0xE0) { // 3 字节引导
        if (start + 2 < all.length && (all[start + 1] & 0xC0) === 0x80 && (all[start + 2] & 0xC0) === 0x80) break
        start++
        continue
      }
      if ((b & 0xF8) === 0xF0) { // 4 字节引导
        if (start + 3 < all.length && (all[start + 1] & 0xC0) === 0x80 && (all[start + 2] & 0xC0) === 0x80 && (all[start + 3] & 0xC0) === 0x80) break
        start++
        continue
      }
      if ((b & 0xC0) === 0x80) { start++; continue } // 纯续字节:残缺,丢
      break // 非法引导(0xF8-0xFD 等):交 StringDecoder 处理,不再丢
    }
    const body = start > 0 ? all.subarray(start) : all
    return new StringDecoder('utf8').write(body)
  }
}

/**
 * NDJSON 行累积器:chunk 数组收集,遇换行一次 concat 出整行交 onLine。
 * pending 是「当前未换行部分」的字节数(实时累计),供调用方做超限告警
 * (runner.ts 对超过 NDJSON_LINE_MAX_BYTES 的单行记 degraded,不截断不杀任务,
 * 04-task 执行书步骤 1.4)。未换行部分无第二道闸:任务超时封顶天然有界。
 */
export class LineAccumulator {
  private chunks: Buffer[] = []
  private pendingBytes = 0

  constructor(private readonly onLine: (line: string) => void) {}

  get pending(): number {
    return this.pendingBytes
  }

  push(chunk: Buffer): void {
    let prevEnd = 0
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] === 10 /* \n */) {
        // 行体 = 之前攒下的 chunk + 本 chunk 从上个行尾到 i 的前段,一次 concat
        const parts: Buffer[] = this.chunks.length ? [...this.chunks] : []
        if (i > prevEnd) parts.push(chunk.subarray(prevEnd, i))
        if (parts.length) this.onLine(Buffer.concat(parts).toString('utf8'))
        this.chunks = []
        prevEnd = i + 1
      }
    }
    if (prevEnd < chunk.length) this.chunks.push(chunk.subarray(prevEnd))
    this.pendingBytes = this.chunks.reduce((n, c) => n + c.length, 0)
  }
}
