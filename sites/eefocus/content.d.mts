// sites/eefocus/content.mjs 的类型声明(供 scraper.ts 引用)
export declare function htmlToText(raw: string): string
export declare function extractArticleText(html: string): string
export declare function fetchContents(
  items: Array<{ url: string; [k: string]: unknown }>,
  log?: (msg: string) => void,
): Promise<Map<string, string>>