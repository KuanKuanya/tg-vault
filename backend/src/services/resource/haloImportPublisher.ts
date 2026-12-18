import { createHash } from 'node:crypto';
import type { HaloPublisher, HaloPublishPayload } from './haloPublishOutbox.js';

interface HaloImportOptions {
    origin: string;
    readToken: () => string;
    readPlatformToken?: () => string;
    timeoutMs?: number;
    allowLoopbackHttp?: boolean;
    autoArticle?: boolean;
}

class HaloImportError extends Error {
    constructor(readonly code: string, readonly retryable = false) {
        super(code);
        this.name = 'HaloImportError';
    }
}

const LOCAL_HTTP_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost', 'host.docker.internal']);

function importEndpoint(options: HaloImportOptions): URL {
    const invalid = new HaloImportError('HALO_INVALID_CONFIGURATION');
    if (!URL.canParse(options.origin) || typeof options.readToken !== 'function'
        || (options.readPlatformToken !== undefined && typeof options.readPlatformToken !== 'function')) throw invalid;
    const url = new URL(options.origin);
    const localHttp = options.allowLoopbackHttp === true && url.protocol === 'http:'
        && LOCAL_HTTP_HOSTS.has(url.hostname);
    if ((!localHttp && url.protocol !== 'https:') || url.href !== `${url.origin}/`) throw invalid;
    return new URL('/apis/api.resource.halo.run/v1alpha1/resources/import', url);
}

function sha256(value: string) {
    return createHash('sha256').update(value).digest('hex');
}

function importBody(payload: HaloPublishPayload, localTest: boolean, postName?: string) {
    const invalid = new HaloImportError('HALO_INVALID_PAYLOAD');
    const { externalKey, resource } = payload;
    if (!externalKey.trim() || !resource.title.trim() || !payload.sources.length) throw invalid;
    const counts = new Map<string, number>();
    const sources = payload.sources.map(source => {
        const { provider, shareUrl, extractionCode } = source;
        if (!URL.canParse(shareUrl)) throw invalid;
        const url = new URL(shareUrl);
        if (source.healthStatus === 'MANUALLY_CONFIRMED') {
            const host = provider === 'baidu' ? 'pan.baidu.com' : 'pan.quark.cn';
            if (!(Date.parse(source.expiresAt) > Date.now()) || !source.revision
                || shareUrl !== `https://${host}${url.pathname}` || !/^\/s\/[A-Za-z0-9_-]{1,128}$/.test(url.pathname)
                || (extractionCode !== null && !/^[A-Za-z0-9]{4}$/.test(extractionCode))) throw invalid;
        } else if (source.healthStatus !== 'READY') throw invalid;
        if (url.protocol !== 'https:' || url.username || url.password) throw invalid;
        if (!localTest && /(?:^|\.)invalid\.?$/.test(url.hostname)) throw new HaloImportError('HALO_DEMO_SOURCE');
        const label = provider === 'baidu' ? '百度网盘' : provider === 'quark' ? '夸克网盘' : null;
        if (!label) throw invalid;
        const count = (counts.get(provider) ?? 0) + 1;
        counts.set(provider, count);
        return { name: count === 1 ? label : `${label} ${count}`, type: provider.toUpperCase(), url: shareUrl, extractionCode };
    });
    return JSON.stringify({
        externalKey,
        title: resource.title,
        description: resource.description,
        resourceType: resource.resourceType,
        category: resource.category,
        tags: resource.tags,
        cover: resource.coverUrl,
        ...(postName ? { postName } : {}),
        accessPolicy: 'LOGIN_REQUIRED',
        enabled: true,
        sources,
    });
}

function statusError(status: number, fallbackCode = 'HALO_IMPORT_REJECTED') {
    if (status === 401 || status === 403) return new HaloImportError('HALO_AUTH_FAILED');
    if (status === 409) return new HaloImportError('HALO_IDEMPOTENCY_CONFLICT');
    if (status === 429) return new HaloImportError('HALO_RATE_LIMITED', true);
    if (status === 408 || status >= 500) return new HaloImportError('HALO_UNAVAILABLE', true);
    if (status >= 300 && status < 400) return new HaloImportError('HALO_REDIRECT_REFUSED');
    return new HaloImportError(fallbackCode);
}

async function readBoundedJson(response: Response, limit = 65_536): Promise<unknown> {
    const invalid = new HaloImportError('HALO_INVALID_RESPONSE');
    if (!response.body || !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') ?? '')) throw invalid;
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            size += value.length;
            if (size > limit) throw invalid;
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw invalid; }
}

async function readImportResult(response: Response, resourceName: string) {
    const invalid = new HaloImportError('HALO_INVALID_RESPONSE');
    const result = await readBoundedJson(response, 16_384) as { name?: unknown; syncResult?: unknown; idempotent?: unknown } | null;
    if (result?.name !== resourceName || result.syncResult !== (response.status === 201 ? 'CREATED' : 'UPDATED')
        || typeof result.idempotent !== 'boolean') throw invalid;
    return { resourceName };
}

export function createHaloImportPublisher(options: HaloImportOptions): HaloPublisher {
    const endpoint = importEndpoint(options);
    const { readToken, readPlatformToken, timeoutMs = 10_000, autoArticle = false } = options;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
        throw new HaloImportError('HALO_INVALID_CONFIGURATION');
    }
    if (autoArticle && typeof readPlatformToken !== 'function') throw new HaloImportError('HALO_INVALID_CONFIGURATION');

    async function haloFetch(path: string, init: RequestInit): Promise<Response> {
        const signal = AbortSignal.timeout(timeoutMs);
        try {
            return await fetch(new URL(path, endpoint), { ...init, redirect: 'manual', signal });
        } catch {
            throw new HaloImportError(signal.aborted ? 'HALO_TIMEOUT' : 'HALO_TRANSPORT_ERROR', true);
        }
    }

    async function ensureArticle(platformToken: string, payload: HaloPublishPayload, resourceName: string) {
        const articleName = `resource-article-${sha256(payload.externalKey)}`;
        const auth = { Accept: 'application/json', Authorization: `Bearer ${platformToken}` };
        const existing = await haloFetch(`/apis/content.halo.run/v1alpha1/posts/${articleName}`, { method: 'GET', headers: auth });
        if (existing.status === 200) {
            const post = await readBoundedJson(existing) as { metadata?: { labels?: Record<string, unknown> } } | null;
            const labels = post?.metadata?.labels ?? {};
            const published = labels['content.halo.run/published'] === 'true'
                || labels['content.halo.run/scheduling-publish'] === 'true';
            return { articleName, needsPublish: !published };
        }
        await existing.body?.cancel().catch(() => undefined);
        if (existing.status !== 404) throw statusError(existing.status, 'HALO_ARTICLE_FAILED');
        const content = `<resource-download resource="${resourceName}"></resource-download>`;
        const post = {
            apiVersion: 'content.halo.run/v1alpha1',
            kind: 'Post',
            metadata: { name: articleName },
            spec: {
                allowComment: true,
                categories: [],
                cover: payload.resource.coverUrl ?? '',
                deleted: false,
                excerpt: { autoGenerate: true, raw: '' },
                htmlMetas: [],
                pinned: false,
                priority: 0,
                publish: false,
                slug: `resource-${sha256(payload.externalKey).slice(0, 24)}`,
                tags: [],
                template: '',
                title: payload.resource.title,
                visible: 'PUBLIC',
            },
        };
        const created = await haloFetch('/apis/api.console.halo.run/v1alpha1/posts', {
            method: 'POST',
            headers: { ...auth, 'Content-Type': 'application/json' },
            body: JSON.stringify({ post, content: { raw: content, content, rawType: 'HTML' } }),
        });
        if (created.status !== 200 && created.status !== 201) {
            await created.body?.cancel().catch(() => undefined);
            throw statusError(created.status, 'HALO_ARTICLE_REJECTED');
        }
        const createdPost = await readBoundedJson(created) as { metadata?: { name?: unknown } } | null;
        if (createdPost?.metadata?.name !== articleName) throw new HaloImportError('HALO_INVALID_RESPONSE');
        return { articleName, needsPublish: true };
    }

    async function publishArticle(platformToken: string, articleName: string) {
        const response = await haloFetch(`/apis/api.console.halo.run/v1alpha1/posts/${articleName}/publish`, {
            method: 'PUT',
            headers: { Accept: 'application/json', Authorization: `Bearer ${platformToken}` },
        });
        if (response.status < 200 || response.status >= 300) {
            await response.body?.cancel().catch(() => undefined);
            throw statusError(response.status, 'HALO_ARTICLE_FAILED');
        }
        await response.body?.cancel().catch(() => undefined);
    }

    return {
        async publish(payload, idempotencyKey) {
            if (!/^[\x21-\x7e]{1,500}$/.test(idempotencyKey)) throw new HaloImportError('HALO_INVALID_KEY');
            const localTest = endpoint.protocol === 'http:';
            importBody(payload, localTest);
            let token: string;
            let platformToken: string | undefined;
            try {
                token = readToken();
                platformToken = readPlatformToken?.();
            }
            catch { throw new HaloImportError('HALO_TOKEN_UNAVAILABLE', true); }
            if (typeof token !== 'string' || !/^[\x21-\x7e]+$/.test(token)) throw new HaloImportError('HALO_INVALID_CONFIGURATION');
            if (readPlatformToken && (typeof platformToken !== 'string' || !/^[\x21-\x7e]+$/.test(platformToken) || platformToken === token)) {
                throw new HaloImportError('HALO_INVALID_CONFIGURATION');
            }
            const resourceName = `resource-import-external-${sha256(payload.externalKey)}`;
            let article: { articleName: string; needsPublish: boolean } | null = null;
            if (autoArticle) {
                if (!platformToken) throw new HaloImportError('HALO_INVALID_CONFIGURATION');
                article = await ensureArticle(platformToken, payload, resourceName);
            }
            const body = importBody(payload, localTest, article?.articleName);
            const signal = AbortSignal.timeout(timeoutMs);
            let response: Response | undefined;
            try {
                response = await fetch(endpoint, {
                    method: 'POST', redirect: 'manual', signal, body,
                    headers: {
                        'Content-Type': 'application/json', Accept: 'application/json',
                        'X-Resource-Download-Import-Token': token, 'Idempotency-Key': idempotencyKey,
                        ...(platformToken ? { Authorization: `Bearer ${platformToken}` } : {}),
                    },
                });
                if (response.status !== 200 && response.status !== 201) throw statusError(response.status);
                const result = await readImportResult(response, resourceName);
                if (article?.needsPublish && platformToken) await publishArticle(platformToken, article.articleName);
                return article ? { resourceName: result.resourceName, articleName: article.articleName } : result;
            } catch (error) {
                if (error instanceof HaloImportError) throw error;
                throw new HaloImportError(signal.aborted ? 'HALO_TIMEOUT' : 'HALO_TRANSPORT_ERROR', true);
            } finally {
                await response?.body?.cancel().catch(() => undefined);
            }
        },
    };
}
