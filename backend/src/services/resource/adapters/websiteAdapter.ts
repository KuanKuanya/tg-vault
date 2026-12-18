import {
    CollectorError,
    type CollectInput,
    type CollectResult,
    type CollectorAdapter,
    type CollectorContext,
    type CollectedFailure,
    type CollectedRawItem,
    type ConfigValidation,
    type SourceHealth,
} from './collectorTypes.js';
import { fetchSourceUrl } from './httpFetchGuard.js';
import { findLinks, selectAttribute, selectHtml, selectText, stripScripts } from './htmlUtil.js';
import { normalizeText, parseIsoDate, sha256Hex, truncate } from './adapterUtil.js';

/**
 * 资源网站适配器（总方案 §5.3「资源网站爬虫」）。
 *
 * 流程：列表页 → 详情页 → 字段抽取。外部键 `website:{site_id}:{item_id}`。
 * 必填字段缺失时必须显式报错（进死信），不得生成空条目。
 */

/** 网站适配器配置。 */
export interface WebsiteAdapterConfig {
    listingUrl: string;
    /** 条目链接匹配正则（对绝对地址匹配）。 */
    linkPattern?: string;
    /** 字段选择器（简单选择器：tag / #id / .class 后代链）。 */
    selectors?: {
        title?: string;
        body?: string;
        publishedAt?: string;
    };
    /** 发布时间属性名（默认 datetime，其次 content）。 */
    publishedAtAttribute?: string;
    /** 单次最多详情页数量。 */
    itemLimit?: number;
    /** 是否抓取详情页正文。 */
    includeBody?: boolean;
}

/** 从详情页抽取出的条目。 */
export interface WebsiteItem {
    externalKey: string;
    title: string;
    body: string;
    publishedAt: string | null;
    permalink: string;
}

function readConfig(config: unknown): WebsiteAdapterConfig {
    if (!config || typeof config !== 'object') {
        throw new CollectorError('网站来源配置无效', 400, 'SOURCE_CONFIG_INVALID');
    }
    const record = config as Record<string, unknown>;
    const listingUrl = typeof record.listingUrl === 'string' ? record.listingUrl.trim() : '';
    if (!listingUrl) throw new CollectorError('网站来源缺少 listingUrl', 400, 'SOURCE_CONFIG_INVALID');
    const selectors = (record.selectors && typeof record.selectors === 'object')
        ? record.selectors as WebsiteAdapterConfig['selectors']
        : undefined;
    return {
        listingUrl,
        linkPattern: typeof record.linkPattern === 'string' ? record.linkPattern : undefined,
        selectors,
        publishedAtAttribute: typeof record.publishedAtAttribute === 'string' ? record.publishedAtAttribute : undefined,
        itemLimit: typeof record.itemLimit === 'number' && record.itemLimit > 0 ? record.itemLimit : undefined,
        includeBody: record.includeBody !== false,
    };
}

/** 条目标识：取 URL 的 path+query，缺失时用内容哈希兜底。 */
export function websiteItemId(url: string): string {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return sha256Hex(url).slice(0, 32);
    }
    const candidate = `${parsed.pathname}${parsed.search}`.replace(/^\/+/, '').replace(/[^a-zA-Z0-9._~\-/?=&%#]/g, '_');
    return candidate ? truncate(candidate, 200) : sha256Hex(url).slice(0, 32);
}

/** 外部键：`website:{site_id}:{item_id}`。 */
export function buildWebsiteExternalKey(siteId: string, itemId: string): string {
    return `website:${siteId}:${itemId}`;
}

/**
 * 从详情页 HTML 抽取条目。
 *
 * 必填字段（标题）缺失时抛 `SOURCE_FIELD_MISSING`，不返回空条目。
 */
export function extractWebsiteItem(
    html: string,
    url: string,
    siteId: string,
    config: WebsiteAdapterConfig,
): WebsiteItem {
    const selectors = config.selectors ?? {};
    const title = normalizeText(selectText(html, selectors.title ?? 'h1') ?? '', 2_000);
    if (!title) {
        throw new CollectorError('网站条目缺少标题字段', 422, 'SOURCE_FIELD_MISSING');
    }
    const bodyHtml = selectors.body ? selectHtml(html, selectors.body) : null;
    const body = normalizeText(
        extractTextFromHtml(bodyHtml ?? stripScripts(html)),
        200_000,
    );
    const publishedRaw = selectors.publishedAt
        ? (selectAttribute(html, selectors.publishedAt, config.publishedAtAttribute ?? 'datetime')
            ?? selectText(html, selectors.publishedAt))
        : (selectAttribute(html, 'time', 'datetime') ?? selectText(html, 'time'));
    return {
        externalKey: buildWebsiteExternalKey(siteId, websiteItemId(url)),
        title,
        body,
        publishedAt: parseIsoDate(publishedRaw),
        permalink: url,
    };
}

function extractTextFromHtml(html: string): string {
    // 复用 htmlUtil 的文本抽取（已在 selectHtml 中剔除脚本节点，这里再做一次保险）。
    const stripped = stripScripts(html);
    return normalizeText(stripped.replace(/<[^>]*>/g, ' '), 200_000);
}

/** 列表页 → 条目链接（去重并按配置过滤）。 */
export function extractListingLinks(html: string, baseUrl: string, config: WebsiteAdapterConfig): string[] {
    const links = findLinks(html, baseUrl);
    const pattern = config.linkPattern ? new RegExp(config.linkPattern) : null;
    const seen = new Set<string>();
    const result: string[] = [];
    for (const link of links) {
        if (pattern && !pattern.test(link.href)) continue;
        if (seen.has(link.href)) continue;
        seen.add(link.href);
        result.push(link.href);
    }
    return result;
}

export const websiteAdapter: CollectorAdapter = {
    kind: 'website',

    validateConfig(config: unknown): ConfigValidation {
        const errors: string[] = [];
        if (!config || typeof config !== 'object') {
            return { ok: false, errors: ['配置必须是对象'] };
        }
        const record = config as Record<string, unknown>;
        if (typeof record.listingUrl !== 'string' || !record.listingUrl.trim()) {
            errors.push('缺少 listingUrl');
        } else if (!/^https?:\/\//i.test(record.listingUrl.trim())) {
            errors.push('listingUrl 必须是 http/https 地址');
        }
        if (record.linkPattern !== undefined) {
            if (typeof record.linkPattern !== 'string') {
                errors.push('linkPattern 必须是字符串');
            } else {
                try {
                    new RegExp(record.linkPattern);
                } catch {
                    errors.push('linkPattern 不是合法正则');
                }
            }
        }
        return { ok: errors.length === 0, errors };
    },

    async healthCheck(ctx: CollectorContext): Promise<SourceHealth> {
        const started = Date.now();
        try {
            const config = readConfig(ctx.config);
            const response = await fetchSourceUrl(config.listingUrl, { method: 'GET', maxBytes: 2 * 1024 * 1024, signal: ctx.signal });
            if (response.status >= 400) {
                return { ok: false, code: 'SOURCE_HTTP_ERROR', message: `列表页返回 ${response.status}`, latencyMs: Date.now() - started };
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
        const listing = await fetcher(config.listingUrl, {
            method: 'GET',
            maxBytes: 4 * 1024 * 1024,
            signal: ctx.signal,
        });
        if (listing.status >= 400) {
            throw new CollectorError(`列表页返回 ${listing.status}`, 502, 'SOURCE_HTTP_ERROR');
        }
        const links = extractListingLinks(listing.body.toString('utf8'), listing.finalUrl, config).slice(0, limit);

        const items: CollectedRawItem[] = [];
        const failures: CollectedFailure[] = [];
        for (const link of links) {
            let detail;
            try {
                const response = await fetcher(link, { method: 'GET', maxBytes: 8 * 1024 * 1024, signal: ctx.signal });
                if (response.status >= 400) {
                    throw new CollectorError(`详情页返回 ${response.status}`, 502, 'SOURCE_HTTP_ERROR');
                }
                detail = extractWebsiteItem(response.body.toString('utf8'), link, ctx.sourceId, config);
            } catch (error) {
                // 单条失败进死信，不阻塞整批。
                failures.push({
                    externalKey: buildWebsiteExternalKey(ctx.sourceId, websiteItemId(link)),
                    reasonCode: error instanceof CollectorError ? error.code : 'SOURCE_ITEM_FAILED',
                    message: error instanceof Error ? error.message : String(error),
                    context: { url: link },
                });
                continue;
            }
            items.push({
                externalKey: detail.externalKey,
                contentType: 'page',
                title: detail.title,
                body: config.includeBody ? detail.body : undefined,
                permalink: detail.permalink,
                capturedAt: detail.publishedAt ?? new Date().toISOString(),
                payload: { url: detail.permalink, publishedAt: detail.publishedAt },
                media: [],
                rawHash: sha256Hex(`${detail.title}\n${detail.body}\n${detail.permalink}`),
                sourceOrder: detail.publishedAt,
            });
        }

        return {
            items,
            failures,
            cursorAfter: {
                listingUrl: config.listingUrl,
                lastItemUrl: links.length ? links[links.length - 1] : null,
                collectedAt: new Date().toISOString(),
            },
        };
    },
};
