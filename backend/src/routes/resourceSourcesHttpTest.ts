import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import pg from 'pg';
import test, { after, before } from 'node:test';
import { migrateDatabase } from '../db/migrations.js';
import { registerCollectorAdapter } from '../services/resource/adapters/collectorRegistry.js';
import { rssAdapter } from '../services/resource/adapters/rssAdapter.js';

/**
 * M6 来源与采集任务 HTTP 验收（隔离 PostgreSQL 16）。
 *
 * 覆盖：鉴权与无缓存响应头、来源类型灰度门禁、脱敏配置视图、
 * 限量 + dry-run 采集、暂停/恢复、健康视图与死信列表、错误码信封。
 */

const baseDatabaseUrl = process.env.DATABASE_URL;
if (!baseDatabaseUrl) throw new Error('DATABASE_URL must point to the disposable PostgreSQL 16 test service');
const parsedBaseDatabaseUrl = new URL(baseDatabaseUrl);
if (parsedBaseDatabaseUrl.hostname !== '127.0.0.1') {
    throw new Error('HTTP test database must be a local PostgreSQL 16 service');
}

const adminPool = new pg.Pool({ connectionString: baseDatabaseUrl });
const testDatabaseName = `tgvault_m6_sources_http_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
const testDatabaseUrl = new URL(baseDatabaseUrl);
testDatabaseUrl.pathname = `/${testDatabaseName}`;
let applicationPool: pg.Pool | undefined;
let server: ReturnType<ReturnType<typeof express>['listen']> | undefined;
let secretDirectory = '';
let baseUrl = '';
let authorization = '';

before(async () => {
    const version = Number((await adminPool.query('SHOW server_version_num')).rows[0].server_version_num);
    if (Math.floor(version / 10_000) !== 16) throw new Error('HTTP test service must run PostgreSQL 16');
    await adminPool.query(`CREATE DATABASE "${testDatabaseName}" TEMPLATE template0`);
    const bootstrapPool = new pg.Pool({ connectionString: testDatabaseUrl.toString() });
    await migrateDatabase(bootstrapPool, { replay: true });
    await bootstrapPool.end();

    process.env.DATABASE_URL = testDatabaseUrl.toString();
    process.env.SESSION_SECRET = 'm6-sources-http-session-secret-0123456789ab';
    process.env.STORAGE_CREDENTIALS_SECRET = 'm6-sources-http-credentials-secret-0123456789';
    secretDirectory = await mkdtemp(path.join(os.tmpdir(), 'tgvault-m6-sources-http-'));
    process.env.TG_VAULT_SECRET_DIR = secretDirectory;

    const [{ default: resourceSourcesRouter }, { default: resourceCollectionRouter }, { pool },
        { createInitialAdminCredentials }, { hashWebSessionToken }] = await Promise.all([
        import('./resourceSources.js'),
        import('./resourceCollection.js'),
        import('../db/index.js'),
        import('../utils/authSettings.js'),
        import('../services/webSessionStore.js'),
    ]);
    applicationPool = pool;
    await createInitialAdminCredentials('m6-sources-http-password');
    const token = `m6-sources-http-token-${randomUUID()}`;
    authorization = `Bearer ${token}`;
    await pool.query(`INSERT INTO web_sessions (token_hash, expires_at) VALUES ($1, NOW() + INTERVAL '1 hour')`,
        [hashWebSessionToken(token)]);

    // 采集适配器打桩：返回固定条目，便于验证限量与 dry-run 语义。
    registerCollectorAdapter('rss', {
        kind: 'rss',
        validateConfig: () => ({ ok: true, errors: [] }),
        healthCheck: async () => ({ ok: true, latencyMs: 5 }),
        collect: async (_input, ctx) => ({
            items: [{
                externalKey: `feed:${ctx.sourceId}:item-1`,
                contentType: 'post',
                title: '采集条目',
                body: '正文',
                capturedAt: '2026-01-01T00:00:00.000Z',
                payload: {},
                media: [],
                rawHash: 'c'.repeat(64),
                sourceOrder: '2026-01-01T00:00:00.000Z',
            }],
        }),
    });

    const app = express();
    app.use(express.json());
    app.use('/api/resource-sources', resourceSourcesRouter);
    app.use('/api/resource-collection', resourceCollectionRouter);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('HTTP test server did not bind a TCP port');
    baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
    if (server) {
        server.close();
        await once(server, 'close');
    }
    await applicationPool?.end();
    await adminPool.query(`DROP DATABASE IF EXISTS "${testDatabaseName}" WITH (FORCE)`);
    await adminPool.end();
    if (secretDirectory) await rm(secretDirectory, { recursive: true, force: true });
    process.env.DATABASE_URL = baseDatabaseUrl;
    registerCollectorAdapter('rss', rssAdapter);
});

function post(pathname: string, body: unknown, headers: Record<string, string> = {}) {
    return fetch(`${baseUrl}${pathname}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: authorization, ...headers },
        body: JSON.stringify(body),
    });
}

function patch(pathname: string, body: unknown) {
    return fetch(`${baseUrl}${pathname}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: authorization },
        body: JSON.stringify(body),
    });
}

function get(pathname: string) {
    return fetch(`${baseUrl}${pathname}`, { headers: { Authorization: authorization } });
}

test('M6 来源 HTTP：鉴权、无缓存响应头与来源类型灰度门禁', async () => {
    const unauthorized = await fetch(`${baseUrl}/api/resource-sources`);
    assert.equal(unauthorized.status, 401);

    const listed = await get('/api/resource-sources');
    assert.equal(listed.status, 200);
    assert.equal(listed.headers.get('cache-control'), 'no-store');
    assert.deepEqual((await listed.json()).items, []);

    // 未登记的来源类型。
    const unknownKind = await post('/api/resource-sources', { kind: 'unknown_kind', name: '未知来源' });
    assert.equal(unknownKind.status, 400);
    assert.equal((await unknownKind.json()).code, 'SOURCE_KIND_UNSUPPORTED');

    // 已登记但默认关闭（新来源逐项灰度）。
    const disabledKind = await post('/api/resource-sources', {
        kind: 'rss', name: '灰度未开启', config: { feedUrl: 'https://example.com/feed.xml' },
    });
    assert.equal(disabledKind.status, 409);
    assert.equal((await disabledKind.json()).code, 'SOURCE_KIND_DISABLED');

    // 开启灰度后可以登记。
    await applicationPool?.query(
        `UPDATE resource_collector_source_kinds SET enabled = true WHERE kind = 'rss'`);
    const created = await post('/api/resource-sources', {
        kind: 'rss',
        name: 'RSS 来源',
        config: { feedUrl: 'https://example.com/feed.xml', webhookSecret: 'super-secret' },
        maxConcurrency: 2,
        rateLimitPerMinute: 10,
        maxBatchItems: 20,
    });
    assert.equal(created.status, 201);
    const payload = await created.json();
    const source = payload.source as Record<string, unknown>;
    assert.equal(source.kind, 'rss');
    assert.equal(source.enabled, true);
    const config = source.config as Record<string, unknown>;
    assert.equal(config.webhookSecret, '***', '密钥必须脱敏');
    assert.equal(config.feedUrl, 'https://example.com/feed.xml');
    const health = source.health as Record<string, unknown>;
    assert.equal(health.state, 'unknown');
    const limits = source.limits as Record<string, unknown>;
    assert.equal(limits.maxConcurrency, 2);
    assert.equal(limits.maxBatchItems, 20);

    const sourceId = String(source.id);
    const detail = await get(`/api/resource-sources/${sourceId}`);
    assert.equal(detail.status, 200);
    assert.equal((await detail.json()).source.id, sourceId);

    const updated = await patch(`/api/resource-sources/${sourceId}`, { name: 'RSS 来源（改名）' });
    assert.equal(updated.status, 200);
    assert.equal((await updated.json()).source.name, 'RSS 来源（改名）');

    const missing = await get(`/api/resource-sources/${randomUUID()}`);
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).code, 'SOURCE_NOT_FOUND');
});

test('M6 来源 HTTP：限量 + dry-run 采集、健康视图、暂停与恢复', async () => {
    const created = await post('/api/resource-sources', {
        kind: 'rss', name: '采集来源', config: { feedUrl: 'https://example.com/feed.xml' },
    });
    assert.equal(created.status, 201);
    const sourceId = String((await created.json()).source.id);

    // dry-run 默认开启：不写修订，只回报统计。
    const dryRun = await post(`/api/resource-sources/${sourceId}/run`, { mode: 'manual', limit: 5 });
    assert.equal(dryRun.status, 202);
    const dryTask = (await dryRun.json()).task as Record<string, unknown>;
    assert.equal(dryTask.mode, 'manual');
    assert.equal(dryTask.dryRun, true);
    assert.equal(dryTask.considered, 1);

    const dryRevisions = await applicationPool?.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM resource_raw_revisions WHERE source_id = $1::uuid', [sourceId]);
    assert.equal(Number(dryRevisions?.rows[0].count), 0);

    // 真实采集（限量）。
    const realRun = await post(`/api/resource-sources/${sourceId}/run`, { mode: 'manual', limit: 5, dryRun: false });
    assert.equal(realRun.status, 202);
    const realTask = (await realRun.json()).task as Record<string, unknown>;
    assert.equal(realTask.dryRun, false);
    assert.equal(realTask.considered, 1);
    assert.equal(realTask.enqueued, 1);

    const health = await get(`/api/resource-sources/${sourceId}/health`);
    assert.equal(health.status, 200);
    const healthPayload = (await health.json()).health as Record<string, unknown>;
    assert.equal(healthPayload.state, 'healthy');

    const paused = await post(`/api/resource-sources/${sourceId}/pause`, { reason: '运营暂停' });
    assert.equal(paused.status, 200);
    assert.equal((await paused.json()).source.enabled, false);

    const blocked = await post(`/api/resource-sources/${sourceId}/run`, { mode: 'manual', limit: 5 });
    assert.equal(blocked.status, 409);
    assert.equal((await blocked.json()).code, 'SOURCE_DISABLED');

    const resumed = await post(`/api/resource-sources/${sourceId}/resume`, {});
    assert.equal(resumed.status, 200);
    assert.equal((await resumed.json()).source.enabled, true);

    const deadLetters = await get(`/api/resource-sources/${sourceId}/dead-letters`);
    assert.equal(deadLetters.status, 200);
    const deadPayload = await deadLetters.json();
    assert.deepEqual(deadPayload.items, []);
    assert.equal(deadPayload.total, 0);
});

test('M6 来源 HTTP：连接测试与来源类型清单', async () => {
    const kinds = await get('/api/resource-sources/kinds');
    assert.equal(kinds.status, 200);
    const kindItems = (await kinds.json()).items as Array<Record<string, unknown>>;
    assert.ok(kindItems.some(item => item.kind === 'rss'));
    assert.ok(kindItems.some(item => item.kind === 'website'));

    const created = await post('/api/resource-sources', {
        kind: 'rss', name: '测试连接来源', config: { feedUrl: 'https://example.com/feed.xml' },
    });
    const sourceId = String((await created.json()).source.id);
    const tested = await post(`/api/resource-sources/${sourceId}/test`, {});
    assert.equal(tested.status, 200);
    assert.equal((await tested.json()).health.ok, true);
});
