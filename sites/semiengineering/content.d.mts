// sites/semiengineering/content.mjs 的类型声明(供 scraper.ts 引用)
export declare function decodeEntities(s: string): string
export declare function htmlToArticleText(html: string): Promise<string>
export declare function fetchArticleContent(url: string, timeoutMs?: number): Promise<string | null>