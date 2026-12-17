#!/usr/bin/env tsx
/**
 * 正文提取模块
 * 从前 8 条中提取纯文本正文
 * 
 * 处理两种 URL 来源：
 * 1. 微信公众号外链 (mp.weixin.qq.com) - 需通过特殊方式获取
 * 2. 站内页面 (inovance.com/portal/...) - 直接 fetch 或渲染获取
 * 
 * 策略：
 * - 微信公众号：由于直接 fetch 可能获取不到，尝试通过 RSS description 或空值处理
 * - 站内页面：尝试 fetch JSON 或 HTML，提取正文容器
 */

import { parseString } from 'xml2js';
import { chromium } from 'playwright';

const WS_TIMEOUT_MS = 15_000; // 单条 15s 超时
const REQUEST_INTERVAL_MS = 500; // 请求间隔 ≥500ms
const MAX_CONTENT_LEN = 6000; // 截断长度
const MIN_CONTENT_LEN = 200; // 最短有效内容

// 微信公众号文章提取（通过 API 或 fetch）
async function extractWeixinContent(url: string): Promise<string | null> {
  // 尝试直接获取（可能需要特殊处理）
  // 公众号链接通常通过 fetch 拿不到完整 HTML
  // 这里尝试一个策略：如果 URL 是 mp.weixin.qq.com，返回空（因为不可直接抓取）
  return null;
}

// 站内页面正文提取
async function extractInnerPageContent(url: string): Promise<string | null> {
  let html = '';
  let isSuccess = false;
  
  // 尝试 fetch HTML
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
        'Referer': 'https://www.inovance.com/',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
      signal: AbortSignal.timeout(WS_TIMEOUT_MS),
    });
    isSuccess = res.ok;
    html = await res.text();
  } catch (e) {
    console.log(`  fetch 失败：${(e as Error).message}`);
  }
  
  if (!isSuccess) {
    console.log('  fetch 失败，尝试 Playwright 渲染...');
    try {
      const browser = await chromium.launch({ headless: true });
      const page = await browser.newPage();
      await page.goto(url, { waitUntil: 'networkidle', timeout: WS_TIMEOUT_MS });
      html = await page.content();
      await browser.close();
    } catch (e) {
      console.log('  Playwright 也失败:', (e as Error).message);
      return null;
    }
  }
  
  // 解析 HTML 提取正文
  let text = '';
  
  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, 'text/html');
    
    // 尝试多种正文容器选择器
    const selectors = [
      'article:not(.navbar):not(.nav):not(.footer):not(.aside)',
      'main:not(.navbar):not(.nav):not(.footer):not(.aside)',
      '[id*="content"][id*="article"][id*="post"][id*="text"][id*="detail"]',
      '[class*="content"][class*="article"][class*="post"][class*="text"][class*="detail"]',
      'div[id*="content"][id*="article"][id*="post"]',
      'div[class*="content"][class*="article"][class*="post"]',
      '.article-content, .post-content, .entry-content, .article-body, .post-body, .entry-body',
      '#content, #article-content, #post-content, #main-content',
      '.content, .article, .post, .entry, .main-content',
    ];
    
    for (const sel of selectors) {
      const el = doc.querySelector(sel);
      if (el && el.textContent && el.textContent.trim().length > 50) {
        text = extractTextFromElement(el);
        break;
      }
    }
    
    // 如果没找到专用容器，尝试正文区域
    if (!text || text.length < 1000) {
      const blocks = doc.querySelectorAll('article > * > p, article > * > div > p, main > * > p');
      for (const block of blocks) {
        const p = block.textContent || '';
        if (p.trim().length > 10) {
          text += p;
        }
      }
    }
  } catch (e) {
    console.log('  HTML 解析失败:', (e as Error).message);
  }
  
  // 清理与截断
  if (text) {
    // 移除多余空白
    text = text.replace(/\s+/g, ' ').trim();
    text = text.substring(0, MAX_CONTENT_LEN);
    
    // 检查是否太短
    if (text.length < MIN_CONTENT_LEN) {
      return null;
    }
    
    // 移除开头的 URL、标题重复等噪声
    text = text.replace(/^https?:\/\/\S+\s*/gm, '').trim();
    text = text.replace(/^(\s*标题 [^:]*:)?\s*[^:]+:/gm, '').trim();
    text = text.replace(/^([0-9,/.–—]+\s+)?汇川技术 [^:]*:/gm, '').trim();
  }
  
  return text ? text.trim() : null;
}

// 从 DOM 节点提取纯文本
function extractTextFromElement(el: Element): string {
  let text = '';
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentNode;
      if (!parent || !(parent instanceof Element)) return NodeFilter.FILTER_ACCEPT;
      const className = parent.className || '';
      if (/^nav$|^navbar$|^menu$|^header$|^footer$|^aside$|^sidebar$|^comment$|^advertisement/i.test(className)) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  
  let node = walker.nextNode();
  while (node) {
    const txt = (node as Text).textContent || '';
    if (txt.trim().length > 0) {
      text += txt;
    }
    node = walker.nextNode();
  }
  
  return text;
}

// 智能选择正文提取方式
async function getArticleContent(entry: { url: string; title: string; source?: string }): Promise<string | null> {
  const url = entry.url;
  const title = entry.title;
  const source = entry.source;
  
  console.log(`  获取正文: ${title}`);
  
  // 区分两种处理策略
  if (url.includes('mp.weixin.qq.com')) {
    // 微信公众号链接
    console.log('    微信公众号外链 - 尝试直接解析（可能获取不到）...');
    
    // 尝试直接 fetch 检查
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64)' },
        signal: AbortSignal.timeout(WS_TIMEOUT_MS),
      });
      if (res.ok) {
        html = await res.text();
        return '微信公众号文章需通过浏览器渲染获取完整内容';
      }
    } catch {}
    
    // 微信公众号直接抓取困难，返回摘要作为备用
    // 尝试从 description 或其他方式
    return '（微信公众号文章需通过移动端查看）';
  } else if (source?.includes('新品发布')) {
    // 新品发布页
    console.log('    新品发布页...');
    return await extractInnerPageContent(url);
  } else {
    // 默认通用处理
    return await extractInnerPageContent(url);
  }
}

// 主函数
export async function grabContents(
  items: Array<{ url: string; title: string; pubDate?: string; summary?: string; source?: string }>,
  count: number = 8
): Promise<Record<string, string | null>> {
  const results: Record<string, string | null> = {};
  const limit = Math.min(count, items.length);
  
  for (let i = 0; i < limit; i++) {
    if (!items[i]) break;
    
    const entry = items[i];
    const url = entry.url;
    const title = entry.title;
    
    // 生成唯一 key
    const key = (title || '').substring(0, 100);
    results[key] = null; // 初始化
    
    try {
      const content = await getArticleContent(entry);
      if (content) {
        results[key] = content;
      }
      console.log(`  第${i + 1}条完成`);
    } catch (e) {
      console.log(`  第${i + 1}条错误：${(e as Error).message}`);
      results[key] = null; // 失败留空
    }
    
    // 请求间隔
    if (i < limit - 1) {
      await new Promise(r => setTimeout(r, REQUEST_INTERVAL_MS));
    }
  }
  
  return results;
}
