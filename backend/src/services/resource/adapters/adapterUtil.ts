import crypto from 'node:crypto';

/** 采集适配器共用的小工具。 */

/** sha256 十六进制摘要。 */
export function sha256Hex(input: string | Buffer): string {
    return crypto.createHash('sha256').update(input).digest('hex');
}

/** 规范化文本：折叠空白、去首尾、限制长度。 */
export function normalizeText(input: unknown, maxLength = 200_000): string {
    if (typeof input !== 'string') return '';
    const collapsed = input.replace(/\s+/g, ' ').trim();
    return collapsed.length > maxLength ? collapsed.slice(0, maxLength) : collapsed;
}

/** 截断到指定长度。 */
export function truncate(input: string, maxLength: number): string {
    return input.length > maxLength ? input.slice(0, maxLength) : input;
}

/** 解析 ISO 时间；非法返回 null。 */
export function parseIsoDate(input: unknown): string | null {
    if (typeof input !== 'string' || !input.trim()) return null;
    const parsed = new Date(input.trim());
    if (Number.isNaN(parsed.getTime())) return null;
    return parsed.toISOString();
}

/** HTML 实体解码（覆盖常见实体与数字实体）。 */
export function decodeHtmlEntities(input: string): string {
    return input
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&apos;/gi, "'")
        .replace(/&#0*39;/g, "'")
        .replace(/&#x0*27;/gi, "'")
        .replace(/&nbsp;/gi, ' ')
        .replace(/&#(\d+);/g, (_match, code: string) => {
            const value = Number(code);
            return Number.isFinite(value) && value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : '';
        })
        .replace(/&#x([0-9a-f]+);/gi, (_match, code: string) => {
            const value = Number.parseInt(code, 16);
            return Number.isFinite(value) && value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : '';
        })
        .replace(/&amp;/gi, '&');
}

/** 去掉 CDATA 包装与内嵌标签，返回纯文本。 */
export function stripMarkup(input: string): string {
    const withoutCdata = input.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
    return decodeHtmlEntities(withoutCdata.replace(/<[^>]*>/g, ' '));
}
