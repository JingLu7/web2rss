/**
 * web2rss 共享解码模块(2026-12-14 07-task 共享抓取工具库,本人拍板立项)。
 *
 * 分层解码(执行书 H2 拍板:ofweek-vm 分层模式,不是「事后统计失败率」):
 *   声明 charset 优先 -> UTF-8 fatal 试解 -> 回退 GBK/GB18030 -> 都失败才抛错。
 *
 * 种子(三处现成实现抽取,不从零设计):
 *   - ofweek-vm:UTF-8 fatal -> GBK 回退(sites/ofweek-vm/scraper.ts:77-79);
 *   - autohome:声明 GBK 直接解(sites/autohome/scraper.ts:97);
 *   - cambricon:U+FFFD 探测兜 GB18030 重叠区边角(sites/cambricon/scraper.ts:95-97)。
 *
 * 豁免通道(执行书 H2 依据:不误杀 china-vision 类混合编码页):
 *   china-vision 页脚含 GBK 碎片,纯 UTF-8 页混入零星非法字节——这种页「替换解码
 *   不抛错」是豁免的。decodeHtml 提供 lax 选项:不抛错、坏字节替换为 U+FFFD。
 *
 * B 步体检结论(2026-12-14,15 盲解站实测):当前声明的全是 UTF-8,盲解暂无实际
 * 乱码;本模块防的是「未来站点改声明 GBK/GB18030 而 scraper 还盲解」的情形。
 *
 * 只依赖 node 内置(Buffer/TextDecoder),无 npm 依赖;.ts 源,nodenext 约定
 * import 带 .js 后缀,tsx 与 node --experimental-strip-types 均可加载。
 */

/** 从响应头 Content-Type 取声明 charset(无则 null) */
export function charsetFromHeader(contentType: string | null | undefined): string | null {
  if (!contentType) return null
  const m = contentType.match(/charset=["']?([\w-]+)/i)
  return m ? m[1]!.toLowerCase() : null
}

/** 从 HTML 前 4KB 取 <meta> 声明 charset(无则 null)。latin1 读避免提前解码破坏 */
export function charsetFromMeta(buf: Buffer): string | null {
  const head = buf.subarray(0, 4096).toString('latin1')
  const m =
    head.match(/<meta[^>]+charset=["']?([\w-]+)/i) ||
    head.match(/charset=["']?([\w-]+)/i)
  return m ? m[1]!.toLowerCase() : null
}

/** 归一化编码名到 TextDecoder 可用标签 */
export function normalizeCharset(cs: string | null | undefined): string | null {
  if (!cs) return null
  const c = cs.toLowerCase().replace(/[^a-z0-9]/g, '')
  if (!c) return null
  if (c === 'utf8' || c === 'utf-8'.replace('-', '')) return 'utf-8'
  if (c === 'gb2312' || c === 'gbk' || c === 'gb18030') return 'gbk' // TextDecoder 的 gbk 已涵盖 gb18030 超集
  if (c === 'big5') return 'big5'
  if (c === 'shift_jis' || c === 'sjis' || c === 'windows-31j') return 'shift_jis'
  if (c === 'euc_jp' || c === 'eucjp') return 'euc-jp'
  if (c === 'euc_kr' || c === 'euckr') return 'euc-kr'
  if (c === 'iso-8859-1' || c === 'latin1') return 'iso-8859-1'
  return c // 其余原样交给 TextDecoder(不识别会抛 RangeError,由调用方兜)
}

export interface DecodeOptions {
  /** 显式声明的 charset(响应头或 meta),优先于自动探测 */
  declared?: string | null
  /** lax=true:坏字节替换为 U+FFFD 不抛错(china-vision 类混合页豁免通道);默认 false */
  lax?: boolean
}

/**
 * 分层解码字节流为字符串。
 * 1. declared 指定且可识别 -> 直接按声明解(声明优先);
 * 2. 未声明/声明不可识别 -> UTF-8 fatal 试解;
 * 3. UTF-8 fatal 抛错:
 *    - lax=true(豁免通道,china-vision 类混合页):UTF-8 替换解码,坏字节成 U+FFFD,
 *      保留 99% 合法文本——混合页是「纯 UTF-8 页混入零星非法字节」,整页回退 GBK
 *      会把合法中文也解乱,替换解码才是对的;
 *    - lax=false:回退 GBK(gbk 涵盖 gb18030 超集);
 * 4. GBK 也抛错 -> lax 时 UTF-8 替换解码返回(带 U+FFFD),否则抛错。
 */
export function decodeBytes(buf: Buffer, opts: DecodeOptions = {}): string {
  const declared = normalizeCharset(opts.declared)
  const lax = opts.lax ?? false

  // 1) 声明优先
  if (declared) {
    try {
      return new TextDecoder(declared, { fatal: !lax }).decode(buf)
    } catch {
      // 声明不可识别/解失败 -> 落到自动探测
    }
  }

  // 2) UTF-8 fatal 试解
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch {
    // 非法 UTF-8 字节
  }

  // 3) lax 豁免通道:UTF-8 替换解码,保留合法部分(china-vision 类混合页)。
  //    混合页的本质是「纯 UTF-8 页混入零星非法字节」,整页回退 GBK 会把合法中文
  //    也解乱(GBK 双字节会吞掉 UTF-8 三字节序列),替换解码才对——坏字节成 U+FFFD,
  //    其余原样保留。lax 模式不落 GBK。
  if (lax) {
    return new TextDecoder('utf-8').decode(buf)
  }

  // 4) 回退 GBK(gbk 是 gb18030 超集,兼容老 gb2312)
  try {
    return new TextDecoder('gbk', { fatal: false }).decode(buf)
  } catch {
    throw new Error('decodeBytes: UTF-8 与 GBK 均无法解码(非 lax 模式)')
  }
}

/**
 * 便捷封装:从 fetch Response 解码。自动读响应头 + meta 声明,分层解码。
 * res.arrayBuffer() 消费 body,调用方不要再读。
 */
export async function decodeResponse(res: Response, opts: { lax?: boolean } = {}): Promise<string> {
  const headerCs = charsetFromHeader(res.headers.get('content-type'))
  const buf = Buffer.from(await res.arrayBuffer())
  const metaCs = charsetFromMeta(buf)
  // 响应头优先,缺失看 meta
  const declared = headerCs ?? metaCs
  return decodeBytes(buf, { declared, lax: opts.lax })
}
