// sites/humanplus/content.mjs
// 人加智能详情页(NeWSHow.aspx?id=N → /NewsShow?id=N)原文正文提取。
// 约束: 全站原文请求 ≤10、串行、单条 15s 超时、请求间隔 ≥500ms;
// 单条失败(超时/非 2xx/为空/过短)返回 undefined,绝不让整站失败。
// 输出纯文本: 块级换行、行内拼接、合并空白、保留段落;截断 6000 字符;
// <200 字符视为提取失败(返回 undefined)。

const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const MAX_REQUESTS = 10; // 全站原文请求上限
const PER_TIMEOUT_MS = 15_000;
const GAP_MS = 500;
const MAX_CHARS = 6000;
const MIN_CHARS = 200;

const ENTITY_MAP = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
  nbsp: ' ',ensp: ' ', emsp: ' ',
  mdash: '—', ndash: '–', hellip: '…', middot: '·',
  ldquo: '\u201c', rdquo: '\u201d', lsquo: '\u2018', rsquo: '\u2019',
  trade: '™', reg: '®', copy: '©',
};

const decodeEntities = (s) =>
  s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => {
      const n = parseInt(h, 16);
      return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ' ';
    })
    .replace(/&#(\d+);/g, (_, d) => {
      const n = +d;
      return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ' ';
    })
    .replace(/&([a-zA-Z]+);/g, (m, name) => ENTITY_MAP[name.toLowerCase()] ?? m);

/** 从 start 起找到 tag 的配对闭合标签位置(处理嵌套);失败返回 -1(取到文末由调用方兜底) */
function sliceToClosing(html, start, tag) {
  const re = new RegExp(`<${tag}\\b(?:\\s[^>]*)?/?>|</${tag}\\s*>`, 'gi');
  re.lastIndex = start;
  let depth = 1;
  let m;
  while ((m = re.exec(html))) {
    if (m[0][1] === '/') {
      depth--;
      if (depth === 0) return m.index;
    } else if (!/\/\s*>$/.test(m[0])) {
      depth++;
    }
  }
  return html.length;
}

/** 定位正文容器: 优先 #nav_body_html_info(xhRich_text),回退 article/main/常见正文容器,最后 body */
function locateContent(html) {
  const byId = html.match(/<div[^>]*id="nav_body_html_info"[^>]*>/i);
  if (byId) {
    const start = byId.index + byId[0].length;
    return html.slice(start, sliceToClosing(html, start, 'div'));
  }
  for (const tag of ['article', 'main']) {
    const m = html.match(new RegExp('<' + tag + '\\b[^>]*>', 'i'));
    if (m) {
      const start = m.index + m[0].length;
      return html.slice(start, sliceToClosing(html, start, tag));
    }
  }
  const m = html.match(
    /<(div|section|article|main)\b[^>]*(?:id|class)="[^"]*(?:content|article|post|text|detail|entry)[^"]*"[^>]*>/i,
  );
  if (m) {
    const tag = m[1].toLowerCase();
    const start = m.index + m[0].length;
    return html.slice(start, sliceToClosing(html, start, tag));
  }
  const b = html.match(/<body[^>]*>([\s\S]*)<\/body>/i);
  return b ? b[1] : html;
}

/** HTML 正文片段 → 纯文本: 去脚本/样式/导航等,块级换行、行内拼接、合并空白 */
export function htmlToText(frag) {
  let s = String(frag);
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  // 去 script/style/form 及 nav/header/footer/aside(连同内容)
  s = s.replace(/<(script|style|form|nav|aside|header|footer)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
  // br / 块级闭合 → 换行(保留段落),hr 单独标记
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<hr\s*\/?>/gi, '\n');
  s = s.replace(/<\/(?:p|div|section|h[1-6]|li|tr|table|blockquote|pre|figure|figcaption|ul|ol)>/gi, '\n');
  // 图片不保留(纯文本);其余标签全剥离
  s = s.replace(/<img\b[^>]*\/?>/gi, ' ');
  s = s.replace(/<[^>]+>/g, ' ');
  const lines = s
    .split('\n')
    .map((l) => decodeEntities(l).replace(/\s+/g, ' ').trim())
    .filter((l) => l.length > 0);
  return lines.join('\n');
}

async function fetchHtml(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), PER_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'text/html' },
      redirect: 'follow',
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null; // 超时/网络错误: 单条跳过
  } finally {
    clearTimeout(t);
  }
}

/**
 * 批量抓原文(仅前 urls.length 个,内部再按 MAX_REQUESTS 截断)。
 * 串行、间隔 ≥GAP_MS;返回与 urls 等长的数组,失败/过短为 undefined。永不抛错。
 */
export async function fetchContents(urls) {
  const out = new Array(urls.length).fill(undefined);
  const targets = urls.slice(0, MAX_REQUESTS);
  for (let i = 0; i < targets.length; i++) {
    try {
      const html = await fetchHtml(targets[i]);
      if (html) {
        const text = htmlToText(locateContent(html)).slice(0, MAX_CHARS);
        out[i] = text.length >= MIN_CHARS ? text : undefined;
      }
    } catch {
      /* 单条失败: 留空 content,不报错 */
    }
    if (i < targets.length - 1) await new Promise((r) => setTimeout(r, GAP_MS));
  }
  return out;
}
