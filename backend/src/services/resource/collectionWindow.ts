import type { CollectedRawItem } from './adapters/collectorTypes.js';

/**
 * P1-04 历史批次的时间窗（总方案 §15.1「多来源历史批次」）。
 *
 * 语义：
 * - 时间窗是**采集口径**的一部分，不是只写在批次台账上的装饰字段：
 *   窗口外的条目不进入收件与入库；
 * - 条目的时间戳取自来源提供的发布时间（`payload.publishedAt` 等），
 *   取不到发布时间的条目**无法证明落在窗口内**，因此在带窗口的运行里被过滤掉，
 *   并计入 `windowUnresolved`（可观测，不静默丢弃）；
 * - 没有时间窗的普通定时运行不受影响（窗口为 null 时不做任何过滤）。
 *
 * 本模块是纯函数层：不查库、不做网络请求。
 */

/** 采集时间窗（左闭右开）。 */
export interface CollectionWindow {
    start: Date;
    end: Date;
}

/** 时间窗过滤结果。 */
export interface CollectionWindowFilterResult {
    /** 落在窗口内、允许入库的条目。 */
    kept: CollectedRawItem[];
    /** 明确落在窗口外、被过滤掉的条目数。 */
    filteredOut: number;
    /** 取不到发布时间、无法判定是否落在窗口内的条目数。 */
    unresolved: number;
}

/** payload 里可能承载发布时间的字段（按优先级）。 */
const PUBLISHED_AT_KEYS = [
    'publishedAt', 'published_at', 'pubDate', 'pub_date', 'published', 'datePublished', 'timestamp',
] as const;

/**
 * 解析条目的发布时间（毫秒时间戳）。
 *
 * 顺序：`payload.publishedAt` 等发布时间字段 → `sourceOrder`（来源提供的可比较顺序）。
 * `capturedAt` 是采集时刻而不是发布时间，**不得**用来判定时间窗。
 */
export function resolveItemPublishedAt(item: {
    payload?: Record<string, unknown> | null;
    sourceOrder?: string | number | null;
}): number | null {
    const payload = item?.payload && typeof item.payload === 'object' && !Array.isArray(item.payload)
        ? item.payload as Record<string, unknown>
        : {};
    for (const key of PUBLISHED_AT_KEYS) {
        const value = payload[key];
        const parsed = parseTimestamp(value);
        if (parsed !== null) return parsed;
    }
    return parseTimestamp(item?.sourceOrder ?? null);
}

function parseTimestamp(value: unknown): number | null {
    if (value === null || value === undefined) return null;
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) return null;
        // 兼容秒级时间戳。
        const millis = value < 1e12 ? value * 1000 : value;
        return millis > 0 ? millis : null;
    }
    if (typeof value !== 'string') return null;
    const text = value.trim();
    if (!text) return null;
    if (/^\d+$/.test(text)) return parseTimestamp(Number(text));
    const parsed = Date.parse(text);
    return Number.isNaN(parsed) ? null : parsed;
}

/** 条目是否落在时间窗内（左闭右开）。取不到发布时间时返回 null（无法判定）。 */
export function isWithinCollectionWindow(
    item: { payload?: Record<string, unknown> | null; sourceOrder?: string | number | null },
    window: CollectionWindow,
): boolean | null {
    const publishedAt = resolveItemPublishedAt(item);
    if (publishedAt === null) return null;
    return publishedAt >= window.start.getTime() && publishedAt < window.end.getTime();
}

/**
 * 按时间窗过滤采集条目。
 *
 * 取不到发布时间的条目在带窗口的运行里被排除（无法证明落在窗口内），
 * 但会单独计数，运营可以从任务统计里看到。
 */
export function filterItemsByCollectionWindow(
    items: readonly CollectedRawItem[],
    window: CollectionWindow | null,
): CollectionWindowFilterResult {
    if (!window) {
        return { kept: [...items], filteredOut: 0, unresolved: 0 };
    }
    const kept: CollectedRawItem[] = [];
    let filteredOut = 0;
    let unresolved = 0;
    for (const item of items) {
        const verdict = isWithinCollectionWindow(item, window);
        if (verdict === null) { unresolved += 1; continue; }
        if (!verdict) { filteredOut += 1; continue; }
        kept.push(item);
    }
    return { kept, filteredOut, unresolved };
}

/**
 * 把批次时间窗对齐到整点（UTC 小时）。
 *
 * 未显式指定时间窗时使用：保证同一小时内的重复请求命中**同一个批次**，
 * 从而「重复请求不重复采集」成立。
 */
export function alignCollectionWindowToHour(reference: Date): { start: Date; end: Date } {
    const end = new Date(reference.getTime());
    end.setUTCMinutes(0, 0, 0);
    const start = new Date(end.getTime() - 60 * 60 * 1000);
    return { start, end };
}
