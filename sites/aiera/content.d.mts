// sites/aiera/content.mjs 的类型声明(供 scraper.ts 引用)
export declare function decodeEntities(s: string): string
export declare function htmlToPlainText(html: string, maxChars?: number): string
export declare function extractFromHtmlPage(html: string, maxChars?: number): string
export declare function postIdFromUrl(url: string): string | null