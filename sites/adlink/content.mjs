// sites/adlink/content.mjs
// 正文(全文)提取辅助模块: 给列表前 N 条(硬上限 8)条目附 content 纯文本字段。
//
// 约定:
// - JSON API 分支: 本站列表端点是 HTML 片段(无 full text 字段), 不适用;
//   若站点改为 JSON, 在 extractBodyText 之前由调用方直接取字段即可。
// - HTML 分支(本站实际形态, ASP.NET):
//     优先取 <div class="contentText"> (正文主体, 不含 Summary 块/分页器/页脚);
//     兜底 <article>/<main>/id,class 含 content|article|post|text|detail|entry
//     的容器中选文本最长者。
// - 清洗: 去 nav/header/footer/aside/script/style/form/noscript/iframe/svg 与
//   HTML 注释; 块级标签->换行, 行内标签直接拼接, 合并空白, 保留段落。
//   绝不把整页 HTML 塞进 content。
// - 每条截断 6000 字符; 清洗后 <200 字符视为提取失败, 该条留空 content。
// - 抓取: 正常 UA, 串行, 单条超时 15s, 请求间隔 >=500ms, 全站原文请求 <=10 个,
//   内容阶段整体 120s 截止(超过则带已有结果收尾); 单条失败(超时/非 2xx/为空)
//   跳过该条 content, 绝不让整站失败。

const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const LIST_PAGE = 'https://www.adlinktech.com/en/news-press-releases';
const MIN_LEN = 200;
const MAX_LEN = 6000;

const NAMED_ENTITIES = {
  nbsp: ' ', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘',
  ldquo: '“', rdquo: '”', quot: '"', reg: '®', trade: '™',
  copy: '©', hellip: '…', shy: '', laquo: '«', raquo: '»',
};

export function decodeEntities(s) {
  return s
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&#x([0-9a-f]+);/gi, (_, d) => String.fromCodePoint(parseInt(d, 16)))
    .replace(/&([a-z]+);/gi, (m, name) => NAMED_ENTITIES[name.toLowerCase()] ?? m)
    .replace(/&amp;/g, '&');
}

// <div class="contentText"> 这类带开标签的容器: 返回其内部 HTML(平衡 div 扫描)
function balancedInner(html, openRe) {
  const m = openRe.exec(html);
  if (!m) return null;
  const start = m.index + m[0].length;
  const tagRe = /<div\b[^>]*>|<\/div\s*>/g;
  tagRe.lastIndex = start;
  let depth = 1;
  for (let t = tagRe.exec(html); t; t = tagRe.exec(html)) {
    depth += t[0].startsWith('</') ? -1 : 1;
    if (depth === 0) return html.slice(start, t.index);
  }
  return null;
}

// 通用标签 -> 纯文本
function htmlToText(html) {
  let s = html;
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<(nav|header|footer|aside|form|noscript|iframe|svg|canvas|select|button)\b[\s\S]*?<\/\1\s*>/gi, ' ');
  s = s.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ' ');
  s = s.replace(/<br\b[^>]*>/g, '\n');
  const blockOpen = /<(p|div|section|article|h[1-6]|li|ul|ol|table|thead|tbody|tr|blockquote|pre|figure|figcaption|dl|dt|dd)\b[^>]*>/gi;
  const blockClose = /<\/(p|div|section|article|h[1-6]|li|ul|ol|table|thead|tbody|tr|blockquote|pre|figure|figcaption|dl|dt|dd)\s*>/gi;
  s = s.replace(blockOpen, '\n').replace(blockClose, '\n');
  s = s.replace(/<t[dh]\b[^>]*>/gi, ' ').replace(/<\/t[dh]\s*>/gi, ' ');
  s = s.replace(/<[^>]+>/g, ' ');
  s = decodeEntities(s);
  s = s.replace(/[\u00a0\u2007\u202f]+/g, ' ');
  s = s.replace(/[ \t]+/g, ' ');
  s = s.replace(/ ?\n ?/g, '\n');
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

// 兜底: <article>/<main>/常见正文容器, 取清洗后文本最长者
function pickBestContainer(html) {
  const candidates = [];
  const article = balancedInner(html, /<article\b[^>]*>/i);
  if (article) candidates.push(article);
  const mainM = /<main\b[^>]*>/.exec(html);
  if (mainM) {
    // main 内通常无嵌套 div 计数问题也要平衡, 复用 div 扫描近似即可
    const start = mainM.index + mainM[0].length;
    const end = /<\/main\s*>/i.exec(html.slice(start));
    if (end) candidates.push(html.slice(start, start + end.index));
  }
  const divRe = /<div\b[^>]*>/gi;
  let m;
  while ((m = divRe.exec(html))) {
    const tag = m[0];
    const attr = tag.match(/(?:id|class)\s*=\s*["']?([^"'\s>]+)/i);
    if (!attr) continue;
    const sel = decodeEntities(attr[1]);
    if (!/(content|article|post|text|detail|entry)/i.test(sel)) continue;
    if (/contentText/i.test(sel)) continue; // 已由主分支处理
    const inner = balancedInner(html.slice(m.index), /^<div\b[^>]*>/);
    if (inner && inner.length > 50) candidates.push(inner);
    divRe.lastIndex = m.index + tag.length;
  }
  let best = '';
  for (const c of candidates) {
    const t = htmlToText(c);
    if (t.length > best.length) best = t;
  }
  return best;
}

export function extractBodyText(html) {
  if (!html) return '';
  // 主分支: 本站正文容器
  const primary = balancedInner(html, /<div\b[^>]*class\s*=\s*["'][^"']*contentText[^"']*["'][^>]*>/i);
  if (primary) {
    const t = htmlToText(primary);
    if (t.length >= MIN_LEN) return t;
  }
  return pickBestContainer(html);
}

async function fetchWithTimeout(url, timeoutMs, headers) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Accept: 'text/html, application/xhtml+xml, */*; q=0.01',
        Referer: LIST_PAGE,
        ...headers,
      },
      redirect: 'follow',
      signal: ac.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 给 entries 的前 maxItems 条(硬上限, 绝不碰第 9 条及以后)附 content 字段。
 * 就地修改 entries; 单条失败留空(不设 content), 抛出错误由调用方兜住。
 */
export async function attachContent(entries, opts = {}) {
  const maxItems = Math.min(opts.maxItems ?? 8, 8);
  const maxRequests = Math.min(opts.maxRequests ?? 10, 10);
  const timeoutMs = opts.timeoutMs ?? 15000;
  const intervalMs = Math.max(opts.intervalMs ?? 500, 500);
  const deadline = opts.deadline ?? Date.now() + 120000;

  const targets = entries.slice(0, Math.min(maxItems, entries.length));
  let reqs = 0;
  for (let i = 0; i < targets.length; i++) {
    const e = targets[i];
    if (reqs >= maxRequests) break;
    if (Date.now() > deadline) break;
    reqs += 1;
    try {
      const html = await fetchWithTimeout(e.url, timeoutMs);
      const text = extractBodyText(html).trim();
      if (text.length >= MIN_LEN) {
        e.content = text.slice(0, MAX_LEN);
      }
      // 过短/为空: 视为提取失败, 该条留空 content, 不报错
    } catch {
      // 单条失败(超时/非 2xx/解析异常): 跳过该条 content
    }
    if (i < targets.length - 1 && reqs < maxRequests) {
      await sleep(intervalMs);
    }
  }
  return { requested: reqs, withContent: entries.filter((e) => e.content && e.content.length >= MIN_LEN).length };
}
