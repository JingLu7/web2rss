// sites/greatbit/content.mjs
// 原文正文提取辅助模块: 给列表前 8 条(硬上限,绝不多)条目附 content 纯文本字段。
//
// 约定(与列表抓取同分支 B: 静态 HTML 直出):
// - 新闻页 news_view.aspx: 正文在 <span class="newscontent">…</span>(内含嵌套 span/p,
//   用 span 平衡扫描取内层);标题 <span class="contenttitle">…</span> 前置为第一行。
// - 产品页 products_view.aspx: 正文区 <div class="productsdetails">…</div>(div 平衡扫描),
//   多为产品图片 + 一行「产品标签:…」;纯文本常 <200 字符 → 该条留空 content(如实)。
// - 兜底(结构变化时): <article>/<main>/id,class 含 content|article|post|text|detail|entry
//   的容器取文本最长者;去 nav/header/footer/aside/script/style/form/noscript。
// - JSON API 分支: 若响应是 JSON 且直接带 full text 字段则直接取(本站当前不适用)。
// - 清洗: 块级标签→换行,行内标签拼接,合并空白,保留段落;绝不把整页 HTML 塞进 content。
// - 每条截断 6000 字符;清洗后 <200 字符视为提取失败,该条留空 content,不报错。
// - 抓取: 正常 UA,串行,单条超时 15s,请求间隔 ≥500ms,全站原文请求 ≤10 个;
//   单条失败(超时/非 2xx/为空)跳过该条 content,绝不让整站失败。

const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MIN_LEN = 200;
const MAX_LEN = 6000;
const TIMEOUT_MS = 15000;
const DELAY_MS = 500;
const MAX_ITEMS = 8;
const MAX_REQUESTS = 10;

const NAMED_ENTITIES = {
  nbsp: ' ', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘',
  ldquo: '“', rdquo: '”', quot: '"', reg: '®', trade: '™',
  copy: '©', hellip: '…', shy: '', laquo: '«', raquo: '»',
};

export function decodeEntities(s) {
  return String(s)
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, d) => String.fromCodePoint(parseInt(d, 16)))
    .replace(/&([a-zA-Z]+);/g, (m, name) => NAMED_ENTITIES[name.toLowerCase()] ?? m);
}

// 从 openRe 命中的开标签开始,按指定标签名做平衡扫描,返回容器内部 HTML。
function balancedInner(html, openRe, tagName) {
  const m = openRe.exec(html);
  if (!m) return null;
  const start = m.index + m[0].length;
  const tagRe = new RegExp(`<${tagName}\\b[^>]*>|</${tagName}\\s*>`, 'gi');
  tagRe.lastIndex = start;
  let depth = 1;
  for (let t = tagRe.exec(html); t; t = tagRe.exec(html)) {
    depth += t[0].startsWith('</') ? -1 : 1;
    if (depth === 0) return html.slice(start, t.index);
  }
  return null;
}

// HTML 片段 → 纯文本: 去噪容器/脚本样式, 块级→换行, 行内拼接, 合并空白, 保留段落
function htmlToText(html) {
  let s = String(html);
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<(nav|header|footer|aside|form|noscript|iframe|svg|canvas|select|button)\b[\s\S]*?<\/\1\s*>/gi, ' ');
  s = s.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ' ');
  s = s.replace(/<br\b[^>]*>/g, '\n');
  const blocks = 'p|div|section|article|h[1-6]|li|ul|ol|table|thead|tbody|tr|blockquote|pre|figure|figcaption|dl|dt|dd';
  s = s.replace(new RegExp(`<\\/(${blocks})\\s*>`, 'gi'), '\n');
  s = s.replace(new RegExp(`<(${blocks})\\b[^>]*>`, 'gi'), '\n');
  s = s.replace(/<[^>]+>/g, ' ');
  s = decodeEntities(s);
  s = s.replace(/[\u00a0\u2007\u202f\u3000]+/g, ' ');
  s = s.replace(/[ \t]+/g, ' ');
  s = s.split('\n').map((l) => l.trim()).filter(Boolean).join('\n');
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

// 兜底: <article>/<main>/id,class 含 content|article|post|text|detail|entry 的容器,
// 取清洗后文本最长者(排除整页包裹层: class 恰为 "content"/"cnt1200" 的布局容器不算正文)。
function pickBestContainer(html) {
  const candidates = [];
  const article = balancedInner(html, /<article\b[^>]*>/i, 'article');
  if (article) candidates.push(article);
  const main = balancedInner(html, /<main\b[^>]*>/i, 'main');
  if (main) candidates.push(main);
  const divRe = /<div\b[^>]*>/gi;
  let m;
  while ((m = divRe.exec(html))) {
    const attr = m[0].match(/(?:id|class)\s*=\s*["']?([^"'\s>]+)/i);
    if (!attr) continue;
    const sel = attr[1].split(/\s+/).join(' ')
      .toLowerCase();
    if (!/(content|article|post|text|detail|entry)/.test(sel)) continue;
    if (/^(content|cnt\d+|top|bot|nav|menu|left|right)$/.test(sel)) continue; // 布局外壳
    const inner = balancedInner(html.slice(m.index), /^<div\b[^>]*>/, 'div');
    if (inner) candidates.push(inner);
  }
  let best = '';
  for (const c of candidates) {
    const t = htmlToText(c);
    if (t.length > best.length) best = t;
  }
  return best;
}

/** 从详情页 HTML 提取正文纯文本(标题+正文)。结构不匹配时走兜底容器。 */
export function extractArticleText(html) {
  if (!html) return '';
  const parts = [];

  // 新闻页: contenttitle + newscontent(span 平衡)
  const title = html.match(/<span[^>]*class="contenttitle"[^>]*>([\s\S]*?)<\/span>/);
  if (title) {
    const t = htmlToText(title[1]);
    if (t) parts.push(t);
  }
  const newsBody = balancedInner(html, /<span\b[^>]*class="newscontent"[^>]*>/i, 'span');
  if (newsBody) {
    const t = htmlToText(newsBody);
    if (t.length >= MIN_LEN) {
      parts.push(t);
      return cleanText(parts.join('\n\n')).slice(0, MAX_LEN);
    }
    if (t) parts.push(t);
  }

  // 产品页: productsdetails(div 平衡, 含 详情介绍 + productscontent + 产品标签)
  const prodBody = balancedInner(html, /<div\b[^>]*class="productsdetails"[^>]*>/i, 'div');
  if (prodBody) {
    const t = htmlToText(prodBody);
    if (t) parts.push(t);
    const joined = cleanText(parts.join('\n\n'));
    if (joined.length >= MIN_LEN) return joined.slice(0, MAX_LEN);
  }

  // 兜底: 通用正文容器
  const fb = pickBestContainer(html);
  if (fb) {
    const joined = cleanText([parts.join('\n\n'), fb].filter(Boolean).join('\n\n'));
    if (joined.length >= MIN_LEN) return joined;
  }

  return parts.length ? cleanText(parts.join('\n\n')) : '';
}

function cleanText(t) {
  return String(t)
    .replace(/^[ \t\r]+/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function fetchWithTimeout(url, timeoutMs) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Accept: 'text/html, application/xhtml+xml, */*; q=0.01',
        'Accept-Language': 'zh-CN,zh;q=0.9',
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
 * 给 entries 的前 8 条(硬上限,绝不碰第 9 条)附 content 纯文本字段(就地修改)。
 * 单条失败(超时/非 2xx/为空/过短)留空 content,不报错。
 * @returns {{requested:number, withContent:number}}
 */
export async function attachContent(entries, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
  const intervalMs = Math.max(opts.intervalMs ?? DELAY_MS, DELAY_MS);
  const maxDeadline = Date.now() + (opts.deadlineMs ?? 100000); // 整体 100s 截止

  const targets = entries.slice(0, Math.min(MAX_ITEMS, entries.length));
  let reqs = 0;
  for (let i = 0; i < targets.length; i++) {
    const e = targets[i];
    if (reqs >= MAX_REQUESTS) break;
    if (Date.now() > maxDeadline) break;
    reqs += 1;
    try {
      const raw = await fetchWithTimeout(e.url, timeoutMs);
      // JSON API 分支: 若响应直接是 JSON 且带 full text 字段则直接取
      if (/^\s*[{\[]/.test(raw)) {
        try {
          const j = JSON.parse(raw);
          const s =
            j?.fullText ?? j?.full_text ?? j?.body ?? j?.content ?? j?.text ??
            j?.data?.fullText ?? j?.data?.content ?? j?.data?.body;
          if (typeof s === 'string' && s.length >= MIN_LEN) {
            e.content = s.slice(0, MAX_LEN);
            console.error(`greatbit[content] ok(api-json) ${e.url}`);
            continue;
          }
        } catch {
          /* 非 JSON, 继续按 HTML 处理 */
        }
      }
      const t = extractArticleText(raw);
      if (t.length >= MIN_LEN) {
        e.content = t.slice(0, MAX_LEN);
        console.error(`greatbit[content] ok(len=${t.length}) ${e.url}`);
      } else {
        console.error(`greatbit[content] 过短/提取失败(len=${t.length}) ${e.url}`);
      }
    } catch (err) {
      console.error(`greatbit[content] 抓取跳过 ${e.url} (${err?.name || err?.message || err})`);
    }
    if (i < targets.length - 1 && reqs < MAX_REQUESTS) await sleep(intervalMs);
  }
  const withContent = entries.filter((e) => e.content && e.content.length >= MIN_LEN).length;
  console.error(`greatbit[content] ${withContent}/${targets.length} 条抓到正文(requests=${reqs})`);
  return { requested: reqs, withContent };
}
