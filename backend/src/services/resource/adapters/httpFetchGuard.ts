import { Agent, fetch as undiciFetch } from 'undici';
import { resolvePublicHttpUrl } from '../../../utils/networkSecurity.js';
import {
    CollectorError,
    type SourceFetch,
    type SourceFetchOptions,
    type SourceFetchResult,
} from './collectorTypes.js';

/**
 * M6 来源抓取防护（总方案 §5.4「网络抓取安全」）。
 *
 * 复用 `utils/networkSecurity.ts` 的公共地址判定（私网/回环/链路本地/保留地址），
 * 在此之上补齐：协议白名单、逐跳 DNS 校验、重定向上限、超时与响应体上限。
 *
 * 任何不满足的请求都必须以 `SOURCE_URL_BLOCKED` 明确失败，不得静默降级为直连。
 */

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_REDIRECTS = 3;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const MAX_TIMEOUT_CEILING_MS = 120_000;
const MAX_REDIRECT_CEILING = 10;
const MAX_BYTE_CEILING = 32 * 1024 * 1024;

/** 解析后的公共地址。 */
export interface ResolvedSourceUrl {
    url: URL;
    addresses: Array<{ address: string; family: 4 | 6 }>;
}

/** 与全局 Response 兼容的最小响应结构（便于测试注入）。 */
export interface SourceUrlResponseLike {
    status: number;
    headers: { get(name: string): string | null };
    body: ReadableStream<Uint8Array> | null;
}

/** 测试注入点：URL 解析。 */
export type SourceUrlResolver = (rawUrl: string) => Promise<ResolvedSourceUrl>;

/** 测试注入点：请求执行。 */
export type SourceUrlFetchImpl = (
    url: string,
    init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal },
) => Promise<SourceUrlResponseLike>;

export interface FetchSourceUrlOptions extends SourceFetchOptions {
    /** 测试注入：替换 URL 解析（默认走公共地址校验）。 */
    resolveUrl?: SourceUrlResolver;
    /** 测试注入：替换请求执行。 */
    fetchImpl?: SourceUrlFetchImpl;
}

export interface FetchSourceUrlResult extends SourceFetchResult {}

function clamp(value: number, min: number, max: number): number {
    if (!Number.isFinite(value)) return min;
    return Math.min(Math.max(Math.trunc(value), min), max);
}

/**
 * 校验来源地址是否允许抓取。
 *
 * 只允许 http/https；拒绝回环、私网、链路本地、云元数据与保留地址。
 */
export async function assertSourceUrl(rawUrl: string): Promise<URL> {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
        throw new CollectorError('来源地址无效', 400, 'SOURCE_URL_BLOCKED');
    }
    let parsed: URL;
    try {
        parsed = new URL(rawUrl);
    } catch {
        throw new CollectorError('来源地址格式无效', 400, 'SOURCE_URL_BLOCKED');
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
        throw new CollectorError('来源地址只允许 http/https', 400, 'SOURCE_URL_BLOCKED');
    }
    try {
        await resolvePublicHttpUrl(parsed.toString());
    } catch {
        throw new CollectorError('来源地址指向不允许的网络位置', 400, 'SOURCE_URL_BLOCKED');
    }
    return parsed;
}

/** 默认解析：复用网络安全的公共地址校验。 */
const defaultResolve: SourceUrlResolver = async rawUrl => {
    const resolved = await resolvePublicHttpUrl(rawUrl);
    return { url: resolved.url, addresses: resolved.addresses };
};

/**
 * 固定 DNS 解析结果的连接器，避免「校验时是公网、连接时变内网」的 DNS 重绑定。
 */
function pinnedLookup(addresses: Array<{ address: string; family: 4 | 6 }>) {
    let cursor = 0;
    return (_hostname: string, options: { all?: boolean }, callback: (...args: any[]) => void) => {
        if (options?.all) {
            callback(null, addresses.map(item => ({ ...item })));
            return;
        }
        const selected = addresses[cursor++ % addresses.length];
        callback(null, selected.address, selected.family);
    };
}

interface FetchOutcome {
    response: SourceUrlResponseLike;
    /** 连接池释放（响应体读完后调用）。 */
    cleanup?: () => Promise<void>;
}

async function defaultFetch(
    url: string,
    init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal },
    resolved: ResolvedSourceUrl,
): Promise<FetchOutcome> {
    const dispatcher = new Agent({ connect: { lookup: pinnedLookup(resolved.addresses) } });
    const cleanup = () => dispatcher.close().catch(() => undefined);
    try {
        const response = await undiciFetch(url, {
            method: init.method,
            headers: init.headers,
            body: init.body,
            redirect: 'manual',
            signal: init.signal,
            dispatcher,
        } as never);
        return { response: response as unknown as SourceUrlResponseLike, cleanup };
    } catch (error) {
        await cleanup();
        throw error;
    }
}

function headersToObject(headers: { get(name: string): string | null }): Record<string, string> {
    const result: Record<string, string> = {};
    const anyHeaders = headers as unknown as { forEach?: (cb: (value: string, key: string) => void) => void };
    if (typeof anyHeaders.forEach === 'function') {
        anyHeaders.forEach((value, key) => { result[key.toLowerCase()] = value; });
        return result;
    }
    const etag = headers.get('etag');
    if (etag) result.etag = etag;
    const lastModified = headers.get('last-modified');
    if (lastModified) result['last-modified'] = lastModified;
    const contentType = headers.get('content-type');
    if (contentType) result['content-type'] = contentType;
    return result;
}

/** 读取响应体，超过上限立即失败（防止超大响应打满内存）。 */
async function readCapped(response: SourceUrlResponseLike, maxBytes: number): Promise<Buffer> {
    if (response.status === 304 || response.status === 204) return Buffer.alloc(0);
    if (!response.body) return Buffer.alloc(0);
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new CollectorError('来源响应体超过大小上限', 502, 'SOURCE_URL_TOO_LARGE');
        }
        chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, total);
}

/**
 * 按安全策略抓取来源地址。
 *
 * - 每跳都重新校验 DNS（重定向到内网同样被拒）；
 * - 重定向次数、超时与响应体大小均有上限；
 * - 条件请求命中 304 时返回 `notModified`，调用方不得推进游标。
 */
export async function fetchSourceUrl(
    rawUrl: string,
    options: FetchSourceUrlOptions = {},
): Promise<FetchSourceUrlResult> {
    const method = (options.method ?? 'GET').toUpperCase();
    const timeoutMs = clamp(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1_000, MAX_TIMEOUT_CEILING_MS);
    const maxRedirects = clamp(options.maxRedirects ?? DEFAULT_MAX_REDIRECTS, 0, MAX_REDIRECT_CEILING);
    const maxBytes = clamp(options.maxBytes ?? DEFAULT_MAX_BYTES, 1_024, MAX_BYTE_CEILING);
    const resolve = options.resolveUrl ?? defaultResolve;
    const fetchImpl = options.fetchImpl;

    let currentUrl = rawUrl;
    let redirectCount = 0;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const abortListener = () => controller.abort();
    options.signal?.addEventListener('abort', abortListener);

    try {
        for (;;) {
            const resolved = await resolve(currentUrl);
            if (!['http:', 'https:'].includes(resolved.url.protocol)) {
                throw new CollectorError('来源地址只允许 http/https', 400, 'SOURCE_URL_BLOCKED');
            }
            const headers: Record<string, string> = { ...(options.headers ?? {}) };
            if (options.accept && !headers.accept) headers.accept = options.accept;
            if (options.etag && !headers['if-none-match']) headers['if-none-match'] = options.etag;
            if (options.lastModified && !headers['if-modified-since']) {
                headers['if-modified-since'] = options.lastModified;
            }

            const init = {
                method,
                headers,
                body: options.body,
                signal: controller.signal,
            };
            const outcome: FetchOutcome = fetchImpl
                ? { response: await fetchImpl(resolved.url.toString(), init) }
                : await defaultFetch(resolved.url.toString(), init, resolved);
            const response = outcome.response;

            if ([301, 302, 303, 307, 308].includes(response.status)) {
                const location = response.headers.get('location');
                await response.body?.cancel().catch(() => undefined);
                await outcome.cleanup?.();
                if (!location) {
                    throw new CollectorError('来源重定向缺少 Location', 502, 'SOURCE_URL_REDIRECT_INVALID');
                }
                if (!['GET', 'HEAD'].includes(method)) {
                    throw new CollectorError('来源请求不允许重定向', 502, 'SOURCE_URL_REDIRECT_INVALID');
                }
                redirectCount += 1;
                if (redirectCount > maxRedirects) {
                    throw new CollectorError('来源重定向次数过多', 502, 'SOURCE_URL_REDIRECT_LIMIT');
                }
                currentUrl = new URL(location, resolved.url).toString();
                continue;
            }

            try {
                const body = await readCapped(response, maxBytes);
                return {
                    status: response.status,
                    headers: headersToObject(response.headers),
                    body,
                    finalUrl: resolved.url.toString(),
                    notModified: response.status === 304,
                };
            } finally {
                await outcome.cleanup?.();
            }
        }
    } catch (error) {
        if (error instanceof CollectorError) throw error;
        if (controller.signal.aborted) {
            throw new CollectorError('来源抓取超时', 504, 'SOURCE_URL_TIMEOUT');
        }
        throw new CollectorError(
            `来源抓取失败：${error instanceof Error ? error.message : String(error)}`,
            502,
            'SOURCE_URL_FETCH_FAILED',
        );
    } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', abortListener);
    }
}
