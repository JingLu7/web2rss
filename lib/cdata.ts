/**
 * web2rss CDATA 无损编解码(2026-12-18 issue #7:CDATA 截断修复 + 原子发布)。
 *
 * XML 语义里 `]]>` 是 CDATA 段的结束符,不能原样出现在段内;此前 gen-rss
 * 用 lastIndexOf(']]>') 把正文截断到最后一个非法位置之前——正文里有 `]]>`
 * 时后面的内容全部丢失,多处出现时截断点前面的结束符还会破坏 XML。
 *
 * 标准做法(无损分段):把正文按每个 `]]>` 切开,相邻片段用
 * `]]]]><![CDATA[>` 缝起来。XML 解析器对相邻 CDATA 段做文本拼接,
 * `]]]]><![CDATA[>` 里的 `]]]]>` 恰好编码一个 `]]` 字符,于是往返无损
 * (linkedom 真解析验证过:`a]]>b` → `<![CDATA[a]]]]><![CDATA[>b]]>` → `a]]>b`)。
 *
 * 本模块同时服务两端:
 *   - 写端 gen-rss:wrapCdata 包装 content:encoded;
 *   - 读端(gen-rss 的旧全文合并 / server items 路由 / verify 系列脚本):
 *     extractCdataSegments 拼接一个元素里的全部段(旧版单段、新版多段都认);
 *   - 发布校验 checkRssXml:良构 + RSS 2.0 根 + 至少一个 item。
 *
 * 全部纯函数、零外部依赖、不访问网络(测试红线)。
 */

/** CDATA 段开始/结束标记(正则用需转义,这里给拼接用字面量) */
const CDATA_OPEN = '<![CDATA['
const CDATA_CLOSE = ']]>'

/**
 * 把任意正文包成无损的 content:encoded CDATA 串。
 * 正文里的每个 `]]>` 都变成一段边界:切片后用 `]]]]><![CDATA[>` 缝合,
 * 解析器拼接段文本即还原原文(逐字符无损,含中文/换行/引号/尖括号)。
 * 空串返回空串(调用方决定是否输出该元素)。
 */
export function wrapCdata(text: string): string {
  if (!text) return ''
  return CDATA_OPEN + text.split(CDATA_CLOSE).join(']]]]><![CDATA[>') + CDATA_CLOSE
}

/** 单个 CDATA 元素内容(不含外层标签):拼接其中全部 `<![CDATA[...]]>` 段。
 *  无 CDATA 包裹时返回原文(宽容:元素体是纯文本也能读)。 */
export function joinCdataSegments(body: string): string {
  const re = /<!\[CDATA\[([\s\S]*?)\]\]>/g
  let out = ''
  let last = 0
  let found = false
  let m: RegExpExecArray | null
  while ((m = re.exec(body))) {
    out += body.slice(last, m.index) + m[1]
    last = m.index + m[0].length
    found = true
  }
  return found ? out + body.slice(last) : body
}

/** 从整段 XML 提取 `<content:encoded>` 元素的内文(多段 CDATA 拼接为一段文本)。
 *  未找到返回 null。旧版单段与新版多段通吃。 */
export function extractContentEncoded(xml: string): string | null {
  const m = xml.match(/<content:encoded>([\s\S]*?)<\/content:encoded>/)
  return m ? joinCdataSegments(m[1]) : null
}

// ---------- 发布前校验(与 scripts/validate-feed.ts 同款检查,语义一致) ----------

/** 轻量 XML 良构检查:标签配对(忽略自闭合与注释/CDATA),返回 null 或错误信息 */
export function checkWellFormed(xml: string): string | null {
  const clean = xml.replace(/<!--[\s\S]*?-->/g, '').replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, 'CDATA')
  const stack: string[] = []
  const re = /<\/?([a-zA-Z][\w:.-]*)([^>]*?)(\/?)>/g
  let m
  while ((m = re.exec(clean))) {
    const [whole, name, , selfClose] = m
    if (selfClose) continue
    if (whole.startsWith('</')) {
      const top = stack.pop()
      if (top !== name) return `标签不配对: 期望 </${top}> 实际 </${name}> @${m.index}`
    } else {
      stack.push(name)
    }
  }
  if (stack.length) return `未闭合标签: ${stack.join(',')}`
  return null
}

/** RSS 2.0 检查:声明区或全文含 <rss version="2.0"> 即通过 */
export function checkXml(xml: string): string | null {
  const decl = xml.slice(0, 200)
  if (/<rss[^>]*version="2\.0"/.test(decl) || /<rss[^>]*version="2\.0"/.test(xml)) return null
  return '不是 RSS 2.0(缺少 <rss version="2.0">)'
}

/** 发布前整份校验:XML 良构 + RSS 2.0 根 + 至少一个有效 item。
 *  返回首个错误;全过返回 null。 */
export function checkRssXml(xml: string): string | null {
  const wf = checkWellFormed(xml)
  if (wf) return wf
  const xs = checkXml(xml)
  if (xs) return xs
  if (!/<item>[\s\S]*?<\/item>/.test(xml)) return '无有效 item(<item>...</item>)'
  return null
}
