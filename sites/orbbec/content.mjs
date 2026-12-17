// 正文提取辅助模块(orbbec)。
// 站点是 WordPress + Elementor,文章正文在
//   <div class="... content-post ... elementor-widget-theme-post-content"> 容器内,
// 服务端渲染在初始 HTML 中,fetch 直取即可(无需浏览器)。
// 输出:纯文本(块级标签换行、行内拼接、连续空白合并、保留段落结构)。

const decodeEntities = (s) =>
  s
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&ldquo;|&rdquo;|&bdquo;/g, '"')
    .replace(/&lsquo;|&rsquo;/g, "'")
    .replace(/&mdash;/g, '\u2014')
    .replace(/&ndash;/g, '\u2013')
    .replace(/&hellip;/g, '\u2026')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, n) => {
      try { return String.fromCodePoint(+n) } catch { return ' ' }
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => {
      try { return String.fromCodePoint(parseInt(n, 16)) } catch { return ' ' }
    });

/**
 * 从文章页 HTML 提取正文纯文本。
 * 只处理 content-post / theme-post-content 容器;找不到容器返回 ''。
 */
export function extractArticleText(html) {
  if (!html) return '';

  // 1) 定位正文容器开标签(带 class 的 <div,可能嵌套多层,最外层即容器)
  const open = html.match(
    /<div\b[^>]*class="[^"]*(?:content-post|theme-post-content)[^"]*"[^>]*>/i,
  );
  if (!open) return '';
  const bodyStart = open.index + open[0].length;

  // 2) 按 <div/</div> 深度配平找到容器结束位置
  const re = /<\/?div\b[^>]*>/gi;
  re.lastIndex = bodyStart;
  let depth = 1;
  let end = -1;
  let m;
  while ((m = re.exec(html)) !== null) {
    if (m[0][1] === '/') depth--;
    else depth++;
    if (depth === 0) { end = m.index; break; }
  }
  if (end < 0) return '';
  let frag = html.slice(bodyStart, end);

  // 3) 去噪音:script/style/nav/header/footer/aside/form/button/svg,图片留空
  frag = frag
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style\s*>/gi, ' ')
    .replace(/<(nav|header|footer|aside|form|button|svg)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<img\b[^>]*>/gi, ' ');

  // 4) 块级标签 → 换行;行内标签直接去掉
  frag = frag
    .replace(/<\/(p|div|h[1-6]|li|ul|ol|tr|blockquote|section|article|figure|table|pre)\s*>/gi, '\n')
    .replace(/<(p|div|h[1-6]|li|ul|ol|tr|blockquote|section|article|figure)\b[^>]*>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  // 5) 实体解码 + 文本化
  frag = decodeEntities(frag);

  // 6) 行内空白(含不换行空格)合并、去空行,保留段落结构
  const lines = frag
    .split('\n')
    .map((l) => l.replace(/[\s\u00a0]+/g, ' ').trim())
    .filter((l) => l.length > 0);
  return lines.join('\n');
}
