import { createHash } from 'node:crypto';
import type { HaloPublisher, HaloPublishPayload } from './haloPublishOutbox.js';

interface HaloImportOptions {
    origin: string;
    readToken: () => string;
    readPlatformToken?: () => string;
    timeoutMs?: number;
    allowLoopbackHttp?: boolean;
}

class HaloImportError extends Error {
    constructor(readonly code: string, readonly retryable = false) {
        super(code);
        this.name = 'HaloImportError';
    }
}

function importEndpoint(options: HaloImportOptions): URL {
    const invalid = new HaloImportError('HALO_INVALID_CONFIGURATION');
    if (!URL.canParse(options.origin) || typeof options.readToken !== 'function'
        || (options.readPlatformToken !== undefined && typeof options.readPlatformToken !== 'function')) throw invalid;
    const url = new URL(options.origin);
    const localHttp = options.allowLoopbackHttp === true && url.protocol === 'http:'
        && ['127.0.0.1', '[::1]'].includes(url.hostname);
    if ((!localHttp && url.protocol !== 'https:') || url.href !== `${url.origin}/`) throw invalid;
    return new URL('/apis/api.resource.halo.run/v1alpha1/resources/import', url);
}

function importBody(payload: HaloPublishPayload, localTest: boolean) {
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
        cover: resource.coverUrl,
        accessPolicy: 'LOGIN_REQUIRED',
        enabled: true,
        sources,
    });
}

function statusError(status: number) {
    if (status === 401 || status === 403) return new HaloImportError('HALO_AUTH_FAILED');
    if (status === 409) return new HaloImportError('HALO_IDEMPOTENCY_CONFLICT');
    if (status === 429) return new HaloImportError('HALO_RATE_LIMITED', true);
    if (status === 408 || status >= 500) return new HaloImportError('HALO_UNAVAILABLE', true);
    if (status >= 300 && status < 400) return new HaloImportError('HALO_REDIRECT_REFUSED');
    return new HaloImportError('HALO_IMPORT_REJECTED');
}

async function readImportResult(response: Response, externalKey: string) {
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
            if (size > 16_384) throw invalid;
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }
    let result;
    try { result = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw invalid; }
    const resourceName = `resource-import-external-${createHash('sha256').update(externalKey).digest('hex')}`;
    if (result?.name !== resourceName || result.syncResult !== (response.status === 201 ? 'CREATED' : 'UPDATED')
        || typeof result.idempotent !== 'boolean') throw invalid;
    return { resourceName };
}

export function createHaloImportPublisher(options: HaloImportOptions): HaloPublisher {
    const endpoint = importEndpoint(options);
    const { readToken, readPlatformToken, timeoutMs = 10_000 } = options;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
        throw new HaloImportError('HALO_INVALID_CONFIGURATION');
    }
    return {
        async publish(payload, idempotencyKey) {
            if (!/^[\x21-\x7e]{1,500}$/.test(idempotencyKey)) throw new HaloImportError('HALO_INVALID_KEY');
            const body = importBody(payload, endpoint.protocol === 'http:');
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
                return await readImportResult(response, payload.externalKey);
            } catch (error) {
                if (error instanceof HaloImportError) throw error;
                throw new HaloImportError(signal.aborted ? 'HALO_TIMEOUT' : 'HALO_TRANSPORT_ERROR', true);
            } finally {
                await response?.body?.cancel().catch(() => undefined);
            }
        },
    };
}
