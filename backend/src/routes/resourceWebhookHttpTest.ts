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
import { computeWebhookSignature } from '../services/resource/adapters/webhookAdapter.js';

/**
 * M6 Webhook 采集 HTTP 验收（隔离 PostgreSQL 16）。
 *
 * 该路由不使用 `requireAuth`，用 HMAC 签名鉴权；因此必须挂在全局 `express.json()` **之前**，
 * 保证签名校验拿到的原始报文逐字节一致。
 *
 * 覆盖：缺少签名、签名错误、时间戳超窗（重放）、幂等重放不新增修订、受理成功。
 */

const baseDatabaseUrl = process.env.DATABASE_URL;
if (!baseDatabaseUrl) throw new Error('DATABASE_URL must point to the disposable PostgreSQL 16 test service');
const parsedBaseDatabaseUrl = new URL(baseDatabaseUrl);
if (parsedBaseDatabaseUrl.hostname !== '127.0.0.1') {
    throw new Error('HTTP test database must be a local PostgreSQL 16 service');
}

const adminPool = new pg.Pool({ connectionString: baseDatabaseUrl });
const testDatabaseName = `tgvault_m6_webhook_http_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
const testDatabaseUrl = new URL(baseDatabaseUrl);
testDatabaseUrl.pathname = `/${testDatabaseName}`;
let applicationPool: pg.Pool | undefined;
let server: ReturnType<ReturnType<typeof express>['listen']> | undefined;
let secretDirectory = '';
let baseUrl = '';
let sourceId = '';

const SECRET = 'webhook-secret-value';

before(async () => {
    const version = Number((await adminPool.query('SHOW server_version_num')).rows[0].server_version_num);
    if (Math.floor(version / 10_000) !== 16) throw new Error('HTTP test service must run PostgreSQL 16');
    await adminPool.query(`CREATE DATABASE "${testDatabaseName}" TEMPLATE template0`);
    const bootstrapPool = new pg.Pool({ connectionString: testDatabaseUrl.toString() });
    await migrateDatabase(bootstrapPool, { replay: true });
    await bootstrapPool.end();

    process.env.DATABASE_URL = testDatabaseUrl.toString();
    process.env.SESSION_SECRET = 'm6-webhook-http-session-secret-0123456789';
    process.env.STORAGE_CREDENTIALS_SECRET = 'm6-webhook-http-credentials-secret-0123456789';
    secretDirectory = await mkdtemp(path.join(os.tmpdir(), 'tgvault-m6-webhook-http-'));
    process.env.TG_VAULT_SECRET_DIR = secretDirectory;

    const [{ default: resourceCollectorWebhooksRouter }, { pool }, { encryptSourceConfig }] = await Promise.all([
        import('./resourceCollectorWebhooks.js'),
        import('../db/index.js'),
        import('../services/resource/sourceRegistryService.js'),
    ]);
    applicationPool = pool;
    await pool.query(
        `UPDATE resource_collector_source_kinds SET enabled = true WHERE kind = 'webhook'`);
    const source = await pool.query<{ id: string }>(
        `INSERT INTO resource_sources (kind, name, enabled, config)
         VALUES ('webhook', 'Webhook 来源', true, $1::jsonb) RETURNING id`,
        [JSON.stringify(encryptSourceConfig({ webhookKey: 'hook-key-1', webhookSecret: SECRET }))]);
    sourceId = String(source.rows[0].id);

    const app = express();
    // 必须先挂载 Webhook 路由：签名校验需要原始报文。
    app.use('/api/resource-webhooks', resourceCollectorWebhooksRouter);
    app.use(express.json());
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
});

function post(pathname: string, body: string, headers: Record<string, string> = {}) {
    return fetch(`${baseUrl}${pathname}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body,
    });
}

test('M6 Webhook HTTP：签名校验、受理与幂等重放', async () => {
    const body = JSON.stringify({ title: '推送标题', body: '推送正文' });

    // 缺少签名头。
    const missing = await post('/api/resource-webhooks/hook-key-1', body);
    assert.equal(missing.status, 401);
    assert.equal((await missing.json()).code, 'WEBHOOK_SIGNATURE_INVALID');

    // 签名错误。
    const timestamp = String(Math.floor(Date.now() / 1000));
    const wrong = await post('/api/resource-webhooks/hook-key-1', body, {
        'X-Webhook-Signature': 'sha256=' + '0'.repeat(64),
        'X-Webhook-Timestamp': timestamp,
        'X-Idempotency-Key': 'payload-1',
    });
    assert.equal(wrong.status, 401);
    assert.equal((await wrong.json()).code, 'WEBHOOK_SIGNATURE_INVALID');

    // 时间戳超窗（重放）。
    const stale = String(Math.floor(Date.now() / 1000) - 3_600);
    const staleSignature = computeWebhookSignature(SECRET, stale, body);
    const replayed = await post('/api/resource-webhooks/hook-key-1', body, {
        'X-Webhook-Signature': `sha256=${staleSignature}`,
        'X-Webhook-Timestamp': stale,
        'X-Idempotency-Key': 'payload-1',
    });
    assert.equal(replayed.status, 401);
    assert.equal((await replayed.json()).code, 'WEBHOOK_REPLAYED');

    // 正常受理。
    const signature = computeWebhookSignature(SECRET, timestamp, body);
    const accepted = await post('/api/resource-webhooks/hook-key-1', body, {
        'X-Webhook-Signature': `sha256=${signature}`,
        'X-Webhook-Timestamp': timestamp,
        'X-Idempotency-Key': 'payload-1',
    });
    assert.equal(accepted.status, 202);
    const acceptedPayload = await accepted.json();
    assert.equal(acceptedPayload.accepted, true);
    assert.ok(acceptedPayload.revisionId);

    // 幂等重放：不新增修订。
    const replay = await post('/api/resource-webhooks/hook-key-1', body, {
        'X-Webhook-Signature': `sha256=${signature}`,
        'X-Webhook-Timestamp': timestamp,
        'X-Idempotency-Key': 'payload-1',
    });
    assert.equal(replay.status, 202);
    const replayPayload = await replay.json();
    assert.equal(replayPayload.accepted, false);
    assert.equal(replayPayload.duplicate, true);
    assert.equal(replayPayload.revisionId, acceptedPayload.revisionId);

    const revisions = await applicationPool?.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM resource_raw_revisions WHERE source_id = $1::uuid', [sourceId]);
    assert.equal(Number(revisions?.rows[0].count), 1);

    // 未知来源。
    const unknown = await post('/api/resource-webhooks/unknown-key', body, {
        'X-Webhook-Signature': `sha256=${signature}`,
        'X-Webhook-Timestamp': timestamp,
    });
    assert.equal(unknown.status, 404);
    assert.equal((await unknown.json()).code, 'SOURCE_NOT_FOUND');
});
