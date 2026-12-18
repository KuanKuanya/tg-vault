import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import test from 'node:test';
import type { HaloPublishPayload } from './haloPublishOutbox.js';
import { createHaloImportPublisher } from './haloImportPublisher.js';
import { publishedCoverUrl } from './haloPublishOutbox.js';
import { configuredHaloPublisher } from './haloPublishWorker.js';

const payload: HaloPublishPayload = {
    externalKey: 'fixture-中文', candidateVersion: 'candidate-v1', assetSetVersion: 2,
    resource: {
        title: '测试', description: 'Fixture', resourceType: 'software', category: null,
        tags: ['local'], releaseYear: null, version: null, platform: null, coverUrl: 'https://example.invalid/cover',
    },
    sources: ['baidu', 'quark', 'baidu'].map((provider, index) => ({
        provider, shareUrl: `https://pan.example.invalid/s/${index}`, extractionCode: index === 1 ? null : '1234',
        shareId: `share-${index}`, fileId: `file-${index}`, healthStatus: 'READY', revision: 'revision',
    })),
};
const name = `resource-import-external-${createHash('sha256').update(payload.externalKey).digest('hex')}`;
const key = 'fixture:revision:1';
const readToken = () => 'local-fixture-only';

test('relative resource covers resolve against the public media origin', () => {
    const cover = `/thumbnails/resource_${'a'.repeat(24)}.webp`;
    assert.equal(publishedCoverUrl(cover, { CORS_ORIGIN: 'http://127.0.0.1:47832/' } as NodeJS.ProcessEnv),
        `http://127.0.0.1:47832${cover}`);
    assert.equal(publishedCoverUrl(cover, { CORS_ORIGIN: 'https://cloud.example.com,https://other.example.com' } as NodeJS.ProcessEnv),
        `https://cloud.example.com${cover}`);
    assert.equal(publishedCoverUrl(cover, { PUBLIC_MEDIA_BASE_URL: 'https://media.example.com/base' } as NodeJS.ProcessEnv),
        `https://media.example.com${cover}`);
    assert.equal(publishedCoverUrl(cover, {} as NodeJS.ProcessEnv), null);
    assert.equal(publishedCoverUrl('https://cdn.example.com/a.webp', {} as NodeJS.ProcessEnv), 'https://cdn.example.com/a.webp');
    assert.equal(publishedCoverUrl('/thumbnails/other.webp', { CORS_ORIGIN: 'https://cloud.example.com' } as NodeJS.ProcessEnv), null);
});

test('automatic Halo delivery requires explicit configuration and refuses simulated shares', async () => {
    assert.equal(configuredHaloPublisher({}), null);
    const env = { HALO_PUBLISH_ENABLED: 'true', HALO_ORIGIN: 'https://halo.example.invalid', HALO_IMPORT_TOKEN: readToken() };
    assert.throws(() => configuredHaloPublisher(env), /HALO_INVALID_CONFIGURATION/);
    assert.throws(() => configuredHaloPublisher({ ...env, HALO_PLATFORM_TOKEN: readToken() }), /HALO_INVALID_CONFIGURATION/);
    const publisher = configuredHaloPublisher({ ...env, HALO_PLATFORM_TOKEN: 'platform-fixture' });
    assert.ok(publisher);
    await assert.rejects(publisher.publish(payload, key), { code: 'HALO_DEMO_SOURCE', retryable: false });
});

async function withServer(listener: RequestListener, run: (origin: string) => Promise<void>) {
    const server = createServer(listener);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
        const address = server.address();
        assert.ok(address && typeof address === 'object');
        await run(`http://127.0.0.1:${address.port}`);
    } finally {
        server.close();
        server.closeAllConnections();
        await once(server, 'close');
    }
}

test('Halo import maps only the plugin DTO and reuses the same body and key on replay', async () => {
    const calls: string[] = [];
    await withServer(async (request, response) => {
        assert.equal(request.method, 'POST');
        assert.equal(request.url, '/apis/api.resource.halo.run/v1alpha1/resources/import');
        assert.equal(request.headers['content-type'], 'application/json');
        assert.equal(request.headers['idempotency-key'], key);
        assert.equal(request.headers['x-resource-download-import-token'], readToken());
        assert.equal(request.headers.authorization, undefined);
        let body = '';
        for await (const chunk of request.setEncoding('utf8')) body += chunk;
        calls.push(body);
        const replay = calls.length > 1;
        response.writeHead(replay ? 200 : 201, { 'Content-Type': 'application/json;charset=utf-8' });
        response.end(JSON.stringify({ name, syncResult: replay ? 'UPDATED' : 'CREATED', idempotent: replay, extra: 'discard' }));
    }, async origin => {
        const publisher = createHaloImportPublisher({ origin, allowLoopbackHttp: true, readToken });
        assert.deepEqual(await publisher.publish(payload, key), { resourceName: name });
        assert.deepEqual(await publisher.publish(payload, key), { resourceName: name });
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[0], calls[1]);
    assert.deepEqual(JSON.parse(calls[0]), {
        externalKey: payload.externalKey, title: '测试', description: 'Fixture',
        resourceType: payload.resource.resourceType, category: payload.resource.category, tags: payload.resource.tags,
        cover: payload.resource.coverUrl,
        accessPolicy: 'LOGIN_REQUIRED', enabled: true,
        sources: [
            { name: '百度网盘', type: 'BAIDU', url: payload.sources[0].shareUrl, extractionCode: '1234' },
            { name: '夸克网盘', type: 'QUARK', url: payload.sources[1].shareUrl, extractionCode: null },
            { name: '百度网盘 2', type: 'BAIDU', url: payload.sources[2].shareUrl, extractionCode: '1234' },
        ],
    });
});

test('Halo sends only the confirmed manual link and rejects expired or mismatched providers before sending', async () => {
    const manual = {
        provider: 'quark', shareUrl: 'https://pan.quark.cn/s/fixture', extractionCode: 'a123',
        healthStatus: 'MANUALLY_CONFIRMED' as const, revision: 'manual-v1', expiresAt: new Date(Date.now() + 60000).toISOString(),
    };
    let requests = 0;
    await withServer(async (request, response) => {
        requests++;
        let body = '';
        for await (const chunk of request.setEncoding('utf8')) body += chunk;
        assert.deepEqual(JSON.parse(body).sources, [{ name: '夸克网盘', type: 'QUARK', url: manual.shareUrl, extractionCode: 'a123' }]);
        response.writeHead(201, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ name, syncResult: 'CREATED', idempotent: false }));
    }, async origin => {
        const publisher = createHaloImportPublisher({ origin, allowLoopbackHttp: true, readToken });
        await publisher.publish({ ...payload, sources: [manual] }, key);
        for (const overrides of [{ expiresAt: new Date(0).toISOString() }, { provider: 'baidu' }, { shareUrl: `${manual.shareUrl}?tracking=1` }]) {
            await assert.rejects(publisher.publish({ ...payload, sources: [{ ...manual, ...overrides }] }, key), { code: 'HALO_INVALID_PAYLOAD' });
        }
    });
    assert.equal(requests, 1);
});

test('Halo platform credentials rotate independently of the plugin token and fail closed when configured', async () => {
    let requests = 0;
    await withServer((request, response) => {
        requests++;
        assert.equal(request.headers.authorization, `Bearer test-platform-${requests}`);
        assert.equal(request.headers['x-resource-download-import-token'], readToken());
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ name, syncResult: 'UPDATED', idempotent: true }));
    }, async origin => {
        const options = { origin, readToken, allowLoopbackHttp: true };
        const publisher = createHaloImportPublisher({ ...options, readPlatformToken: () => `test-platform-${requests + 1}` });
        await publisher.publish(payload, key);
        await publisher.publish(payload, key);
        for (const token of ['', readToken(), 'invalid\r\nheader']) {
            const invalid = createHaloImportPublisher({ ...options, readPlatformToken: () => token });
            await assert.rejects(invalid.publish(payload, key), { code: 'HALO_INVALID_CONFIGURATION' });
        }
        const unavailable = createHaloImportPublisher({ ...options, readPlatformToken() { throw new Error('private detail'); } });
        await assert.rejects(unavailable.publish(payload, key), { message: 'HALO_TOKEN_UNAVAILABLE', retryable: true });
    });
    assert.equal(requests, 2);
});

test('Halo import rejects invalid configuration, headers and sources before connecting', async () => {
    for (const origin of ['invalid', 'http://example.invalid', 'https://user@example.invalid',
        'https://example.invalid/path', 'https://example.invalid/?query', 'https://example.invalid/#fragment']) {
        assert.throws(() => createHaloImportPublisher({ origin, readToken, allowLoopbackHttp: true }), { code: 'HALO_INVALID_CONFIGURATION' });
    }
    assert.throws(() => createHaloImportPublisher({ origin: 'http://127.0.0.1', readToken }), { code: 'HALO_INVALID_CONFIGURATION' });
    await withServer(() => assert.fail('unexpected request'), async origin => {
        const options = { origin, readToken, allowLoopbackHttp: true };
        const publisher = createHaloImportPublisher(options);
        assert.throws(() => createHaloImportPublisher({ ...options, timeoutMs: 0 }), { code: 'HALO_INVALID_CONFIGURATION' });
        await assert.rejects(publisher.publish(payload, 'key\r\n'), { code: 'HALO_INVALID_KEY', retryable: false });
        await assert.rejects(publisher.publish({ ...payload, sources: [] }, key), { code: 'HALO_INVALID_PAYLOAD' });
        for (const shareUrl of ['javascript:void(0)', 'https://user@example.invalid', 'http://example.invalid']) {
            const sources = [{ ...payload.sources[0], shareUrl }];
            await assert.rejects(publisher.publish({ ...payload, sources }, key), { code: 'HALO_INVALID_PAYLOAD' });
        }
        const unavailable = createHaloImportPublisher({ ...options, readToken() { throw new Error('private detail'); } });
        await assert.rejects(unavailable.publish(payload, key), { message: 'HALO_TOKEN_UNAVAILABLE', retryable: true });
    });
});

test('Halo import classifies HTTP failures without forwarding redirects or exposing provider messages', async () => {
    const cases = [
        [307, 'HALO_REDIRECT_REFUSED', false], [400, 'HALO_IMPORT_REJECTED', false],
        [401, 'HALO_AUTH_FAILED', false], [403, 'HALO_AUTH_FAILED', false],
        [409, 'HALO_IDEMPOTENCY_CONFLICT', false], [429, 'HALO_RATE_LIMITED', true],
        [503, 'HALO_UNAVAILABLE', true],
    ] as const;
    let requests = 0;
    await withServer((_request, response) => {
        response.writeHead(cases[requests++][0], { Location: '/unexpected' });
        response.end('private detail');
    }, async origin => {
        const publisher = createHaloImportPublisher({ origin, allowLoopbackHttp: true, readToken });
        for (const [, code, retryable] of cases) {
            await assert.rejects(publisher.publish(payload, key), { code, message: code, retryable });
        }
    });
    assert.equal(requests, cases.length);
});

test('Halo import rejects malformed, oversized and mismatched success receipts', async () => {
    const bodies = ['not json', 'x'.repeat(20_000), JSON.stringify({ name: 'wrong', syncResult: 'UPDATED', idempotent: true })];
    let requests = 0;
    await withServer((_request, response) => {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(bodies[requests++]);
    }, async origin => {
        const publisher = createHaloImportPublisher({ origin, allowLoopbackHttp: true, readToken });
        for (let index = 0; index < bodies.length; index++) {
            await assert.rejects(publisher.publish(payload, key), { code: 'HALO_INVALID_RESPONSE', retryable: false });
        }
    });
});

test('Halo import timeout also covers a stalled response body', async () => {
    await withServer((_request, response) => {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.write('{');
    }, async origin => {
        const publisher = createHaloImportPublisher({ origin, allowLoopbackHttp: true, readToken, timeoutMs: 100 });
        await assert.rejects(publisher.publish(payload, key), { code: 'HALO_TIMEOUT', retryable: true });
    });
});

const articleName = `resource-article-${createHash('sha256').update(payload.externalKey).digest('hex')}`;
const resourceName = `resource-import-external-${createHash('sha256').update(payload.externalKey).digest('hex')}`;
const articleMarker = `<resource-download resource="${resourceName}"></resource-download>`;

test('Halo automatic articles create a draft with the download marker, import with postName, then publish once', async () => {
    const requests: string[] = [];
    let created = false;
    let published = false;
    await withServer(async (request, response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const body = Buffer.concat(chunks).toString('utf8');
        requests.push(`${request.method} ${request.url}`);
        assert.equal(request.headers.authorization, 'Bearer platform-fixture');
        if (request.method === 'GET' && request.url === `/apis/content.halo.run/v1alpha1/posts/${articleName}`) {
            if (!created) return response.writeHead(404).end();
            response.writeHead(200, { 'Content-Type': 'application/json' });
            response.end(JSON.stringify({ metadata: { name: articleName, labels: published ? { 'content.halo.run/published': 'true' } : {} } }));
            return;
        }
        if (request.method === 'POST' && request.url === '/apis/api.console.halo.run/v1alpha1/posts') {
            const requestBody = JSON.parse(body);
            assert.equal(requestBody.post.metadata.name, articleName);
            assert.equal(requestBody.content.rawType, 'HTML');
            assert.ok(requestBody.content.content.includes(articleMarker));
            created = true;
            response.writeHead(201, { 'Content-Type': 'application/json' });
            response.end(JSON.stringify({ metadata: { name: articleName } }));
            return;
        }
        if (request.method === 'POST' && request.url === '/apis/api.resource.halo.run/v1alpha1/resources/import') {
            const requestBody = JSON.parse(body);
            assert.equal(requestBody.postName, articleName);
            response.writeHead(201, { 'Content-Type': 'application/json' });
            response.end(JSON.stringify({ name: resourceName, syncResult: 'CREATED', idempotent: false }));
            return;
        }
        if (request.method === 'PUT' && request.url === `/apis/api.console.halo.run/v1alpha1/posts/${articleName}/publish`) {
            assert.equal(published, false);
            published = true;
            response.writeHead(200).end();
            return;
        }
        response.writeHead(500).end();
    }, async origin => {
        const publisher = createHaloImportPublisher({
            origin, allowLoopbackHttp: true, autoArticle: true, readToken, readPlatformToken: () => 'platform-fixture',
        });
        assert.deepEqual(await publisher.publish(payload, key), { resourceName, articleName });
        assert.deepEqual(await publisher.publish(payload, key), { resourceName, articleName });
    });
    assert.deepEqual(requests, [
        `GET /apis/content.halo.run/v1alpha1/posts/${articleName}`,
        'POST /apis/api.console.halo.run/v1alpha1/posts',
        'POST /apis/api.resource.halo.run/v1alpha1/resources/import',
        `PUT /apis/api.console.halo.run/v1alpha1/posts/${articleName}/publish`,
        `GET /apis/content.halo.run/v1alpha1/posts/${articleName}`,
        'POST /apis/api.resource.halo.run/v1alpha1/resources/import',
    ]);
});

test('Halo automatic articles reuse existing published or draft posts without overwriting their content', async () => {
    for (const published of [true, false]) {
        const requests: string[] = [];
        await withServer(async (request, response) => {
            const chunks: Buffer[] = [];
            for await (const chunk of request) chunks.push(Buffer.from(chunk));
            const body = Buffer.concat(chunks).toString('utf8');
            requests.push(`${request.method} ${request.url}`);
            if (request.method === 'GET') {
                response.writeHead(200, { 'Content-Type': 'application/json' });
                response.end(JSON.stringify({ metadata: { name: articleName, labels: published ? { 'content.halo.run/published': 'true' } : {} } }));
                return;
            }
            if (request.method === 'POST' && request.url === '/apis/api.resource.halo.run/v1alpha1/resources/import') {
                assert.equal(JSON.parse(body).postName, articleName);
                response.writeHead(200, { 'Content-Type': 'application/json' });
                response.end(JSON.stringify({ name: resourceName, syncResult: 'UPDATED', idempotent: true }));
                return;
            }
            if (request.method === 'PUT' && (request.url ?? '').endsWith('/publish')) {
                assert.equal(published, false);
                response.writeHead(200).end();
                return;
            }
            response.writeHead(500).end();
        }, async origin => {
            const publisher = createHaloImportPublisher({
                origin, allowLoopbackHttp: true, autoArticle: true, readToken, readPlatformToken: () => 'platform-fixture',
            });
            assert.deepEqual(await publisher.publish(payload, key), { resourceName, articleName });
        });
        assert.deepEqual(requests, published ? [
            `GET /apis/content.halo.run/v1alpha1/posts/${articleName}`,
            'POST /apis/api.resource.halo.run/v1alpha1/resources/import',
        ] : [
            `GET /apis/content.halo.run/v1alpha1/posts/${articleName}`,
            'POST /apis/api.resource.halo.run/v1alpha1/resources/import',
            `PUT /apis/api.console.halo.run/v1alpha1/posts/${articleName}/publish`,
        ]);
    }
});

test('Halo configuration accepts the Docker host gateway over local HTTP only when explicitly allowed', () => {
    assert.doesNotThrow(() => createHaloImportPublisher({ origin: 'http://host.docker.internal:8090', allowLoopbackHttp: true, readToken }));
    assert.throws(() => createHaloImportPublisher({ origin: 'http://host.docker.internal:8090', readToken }), { code: 'HALO_INVALID_CONFIGURATION' });
    assert.throws(() => createHaloImportPublisher({
        origin: 'http://host.docker.internal:8090', allowLoopbackHttp: true, autoArticle: true, readToken,
    }), { code: 'HALO_INVALID_CONFIGURATION' });
});
