import {
    CollectorError,
    type CollectInput,
    type CollectResult,
    type CollectorAdapter,
    type CollectorContext,
    type CollectedRawItem,
    type ConfigValidation,
    type SourceHealth,
} from './collectorTypes.js';
import { fetchSourceUrl } from './httpFetchGuard.js';
import { decodeHtmlEntities, normalizeText, parseIsoDate, sha256Hex, truncate } from './adapterUtil.js';

/**
 * RSS / Atom 适配器（总方案 §5.3「RSS / Atom / RSSHub」）。
 *
 * - 外部键：`feed:{source_id}:{guid}`；
 * - 条件 GET：使用 `If-None-Match` / `If-Modified-Since`；命中 304 时返回零条目且不推进游标；
 * - 去重：同一批次内同 guid 只保留一条；跨批次由收件事务按观察摘要判定是否真的变化。
 */

/** 解析后的订阅条目。 */
export interface FeedItem {
    guid: string;
    link: string | null;
    title: string;
    summary: string;
    content: string | null;
    publishedAt: string | null;
}

const ITEM_BLOCK = /<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/gi;

function unwrapCdata(value: string): string {
    const match = /<!\[CDATA\[([\s\S]*?)\]\]>/.exec(value);
    return match ? match[1] : value;
}

function extractTag(block: string, tag: string): string | null {
    const pattern = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i');
    const match = pattern.exec(block);
    if (!match) return null;
    return unwrapCdata(match[1]).trim();
}

function extractAtomLink(block: string): string | null {
    const pattern = /<link\b([^>]*)\/?>/gi;
    let match = pattern.exec(block);
    while (match) {
        const attributes = match[1];
        const href = /href\s*=\s*"([^"]*)"/i.exec(attributes) ?? /href\s*=\s*'([^']*)'/i.exec(attributes);
        const rel = /rel\s*=\s*"([^"]*)"/i.exec(attributes);
        if (href && (!rel || rel[1].toLowerCase() === 'alternate')) return decodeHtmlEntities(href[1]);
        match = pattern.exec(block);
    }
    return null;
}

/**
 * 解析 RSS / Atom 文本（不引入额外依赖）。
 *
 * 解析失败（既没有 item 也没有 entry）返回空条目列表，由调用方按“空订阅”处理。
 */
export function parseFeedXml(xml: string): { feedTitle: string | null; items: FeedItem[] } {
    if (typeof xml !== 'string' || !xml.trim()) {
        throw new CollectorError('订阅内容为空', 502, 'SOURCE_FEED_EMPTY');
    }
    const feedTitleMatch = /<channel\b[^>]*>[\s\S]*?<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(xml)
        ?? /<feed\b[^>]*>[\s\S]*?<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(xml);
    const feedTitle = feedTitleMatch ? normalizeText(stripCdataText(feedTitleMatch[1]), 500) || null : null;

    const items: FeedItem[] = [];
    ITEM_BLOCK.lastIndex = 0;
    let match = ITEM_BLOCK.exec(xml);
    while (match) {
        const block = match[2];
        const rawGuid = extractTag(block, 'guid') ?? extractTag(block, 'id');
        const link = extractAtomLink(block) ?? extractTag(block, 'link');
        const title = stripCdataText(extractTag(block, 'title') ?? '');
        const summary = stripCdataText(extractTag(block, 'description') ?? extractTag(block, 'summary') ?? '');
        const content = extractTag(block, 'content:encoded') ?? extractTag(block, 'content');
        const publishedRaw = extractTag(block, 'pubDate')
            ?? extractTag(block, 'published')
            ?? extractTag(block, 'updated')
            ?? extractTag(block, 'date');
        const guid = normalizeText(rawGuid ?? link ?? '', 500);
        items.push({
            guid,
            link: link ? decodeHtmlEntities(link) : null,
            title: normalizeText(title, 2_000),
            summary: normalizeText(summary, 20_000),
            content: content ? normalizeText(stripCdataText(content), 200_000) : null,
            publishedAt: parseIsoDate(publishedRaw),
        });
        match = ITEM_BLOCK.exec(xml);
    }
    return { feedTitle, items };
}

function stripCdataText(value: string): string {
    return decodeHtmlEntities(unwrapCdata(value));
}

/** 订阅条目 → 采集原始条目。外部键固定为 `feed:{source_id}:{guid}`。 */
export function buildFeedExternalKey(sourceId: string, guid: string): string {
    return `feed:${sourceId}:${guid}`;
}

/** 批次内按 guid 去重：同 guid 只保留第一条。 */
export function dedupeFeedItems(items: FeedItem[]): FeedItem[] {
    const seen = new Set<string>();
    const result: FeedItem[] = [];
    for (const item of items) {
        const key = item.guid || item.link || sha256Hex(`${item.title}\n${item.publishedAt ?? ''}`);
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(item);
    }
    return result;
}

/** 订阅条目 → 标准化原始条目。 */
export function mapFeedItemsToCollected(
    items: FeedItem[],
    sourceId: string,
    options: { includeContent?: boolean } = {},
): CollectedRawItem[] {
    return items.map(item => {
        const guid = item.guid || item.link || sha256Hex(`${item.title}\n${item.publishedAt ?? ''}`);
        const body = options.includeContent ? (item.content ?? item.summary) : item.summary;
        const payload: Record<string, unknown> = {
            guid,
            feedTitle: null,
            link: item.link,
            publishedAt: item.publishedAt,
        };
        const rawHash = sha256Hex(`${item.title}\n${body}\n${item.link ?? ''}`);
        return {
            externalKey: buildFeedExternalKey(sourceId, guid),
            contentType: 'post',
            title: truncate(item.title, 2_000) || undefined,
            body: truncate(body, 200_000) || undefined,
            permalink: item.link ?? undefined,
            capturedAt: item.publishedAt ?? new Date().toISOString(),
            payload,
            media: [],
            rawHash,
            sourceOrder: item.publishedAt,
        };
    });
}

/** RSS 适配器配置。 */
export interface RssAdapterConfig {
    feedUrl: string;
    /** 是否抓取条目正文（默认否，只用摘要）。 */
    includeContent?: boolean;
    /** 单次最多条目数。 */
    itemLimit?: number;
}

function readConfig(config: unknown): RssAdapterConfig {
    if (!config || typeof config !== 'object') {
        throw new CollectorError('订阅来源配置无效', 400, 'SOURCE_CONFIG_INVALID');
    }
    const record = config as Record<string, unknown>;
    const feedUrl = typeof record.feedUrl === 'string' ? record.feedUrl.trim() : '';
    if (!feedUrl) throw new CollectorError('订阅来源缺少 feedUrl', 400, 'SOURCE_CONFIG_INVALID');
    return {
        feedUrl,
        includeContent: record.includeContent === true,
        itemLimit: typeof record.itemLimit === 'number' && record.itemLimit > 0 ? record.itemLimit : undefined,
    };
}

export const rssAdapter: CollectorAdapter = {
    kind: 'rss',

    validateConfig(config: unknown): ConfigValidation {
        const errors: string[] = [];
        if (!config || typeof config !== 'object') {
            return { ok: false, errors: ['配置必须是对象'] };
        }
        const record = config as Record<string, unknown>;
        if (typeof record.feedUrl !== 'string' || !record.feedUrl.trim()) {
            errors.push('缺少 feedUrl');
        } else if (!/^https?:\/\//i.test(record.feedUrl.trim())) {
            errors.push('feedUrl 必须是 http/https 地址');
        }
        return { ok: errors.length === 0, errors };
    },

    async healthCheck(ctx: CollectorContext): Promise<SourceHealth> {
        const started = Date.now();
        try {
            const config = readConfig(ctx.config);
            const response = await fetchSourceUrl(config.feedUrl, {
                method: 'GET',
                maxBytes: 2 * 1024 * 1024,
                signal: ctx.signal,
            });
            if (response.status >= 400) {
                return { ok: false, code: 'SOURCE_HTTP_ERROR', message: `订阅返回 ${response.status}`, latencyMs: Date.now() - started };
            }
            return { ok: true, latencyMs: Date.now() - started, detail: { status: response.status } };
        } catch (error) {
            return {
                ok: false,
                code: error instanceof CollectorError ? error.code : 'SOURCE_HEALTH_FAILED',
                message: error instanceof Error ? error.message : String(error),
                latencyMs: Date.now() - started,
            };
        }
    },

    async collect(input: CollectInput, ctx: CollectorContext): Promise<CollectResult> {
        const config = readConfig(ctx.config);
        const limit = Math.max(1, Math.min(input.limit ?? config.itemLimit ?? ctx.maxItems, ctx.maxItems));
        const fetcher = ctx.fetchImpl ?? fetchSourceUrl;
        const response = await fetcher(config.feedUrl, {
            method: 'GET',
            etag: input.etag ?? null,
            lastModified: input.lastModified ?? null,
            maxBytes: 5 * 1024 * 1024,
            signal: ctx.signal,
        });

        if (response.notModified) {
            // 304：条目为空且游标不推进（游标保持原值，由调用方原样写回）。
            return {
                items: [],
                cursorAfter: input.cursor ?? null,
                etag: input.etag ?? null,
                lastModified: input.lastModified ?? null,
                notModified: true,
            };
        }
        if (response.status >= 400) {
            throw new CollectorError(`订阅返回 ${response.status}`, 502, 'SOURCE_HTTP_ERROR');
        }

        const parsed = parseFeedXml(response.body.toString('utf8'));
        const deduped = dedupeFeedItems(parsed.items);
        const limited = deduped.slice(0, limit);
        const items = mapFeedItemsToCollected(limited, ctx.sourceId, { includeContent: config.includeContent });
        const latest = limited
            .map(item => item.publishedAt)
            .filter((value): value is string => Boolean(value))
            .sort()
            .pop() ?? null;

        return {
            items,
            cursorAfter: {
                latestPublishedAt: latest,
                latestGuid: limited.length ? limited[limited.length - 1].guid : null,
                feedTitle: parsed.feedTitle,
            },
            etag: response.headers.etag ?? null,
            lastModified: response.headers['last-modified'] ?? null,
        };
    },
};
