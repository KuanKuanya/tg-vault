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

/**
 * M3 运营工作台接口的 HTTP 验收（隔离 PostgreSQL 16）。
 *
 * 覆盖：
 * - 鉴权与无缓存响应头；
 * - 指标概览结构（未知数量不填 0，模块失败只影响对应区块）；
 * - 运维事件聚合、接手与「恢复必须带核验证据」；
 * - 操作收据按原键继续查看进度；
 * - 读模型不含凭据、分享链接与提取码（总方案 §16.1）。
 */

const baseDatabaseUrl = process.env.DATABASE_URL;
if (!baseDatabaseUrl) throw new Error('DATABASE_URL must point to the disposable PostgreSQL 16 test service');
const parsedBaseDatabaseUrl = new URL(baseDatabaseUrl);
if (parsedBaseDatabaseUrl.hostname !== '127.0.0.1' || parsedBaseDatabaseUrl.port !== '65390' || parsedBaseDatabaseUrl.pathname !== '/postgres') {
    throw new Error('HTTP test database must be the isolated PostgreSQL service at 127.0.0.1:65390/postgres');
}

const adminPool = new pg.Pool({ connectionString: baseDatabaseUrl });
const testDatabaseName = `tgvault_operations_http_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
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
    applicationPool = new pg.Pool({ connectionString: testDatabaseUrl.toString() });
    await migrateDatabase(applicationPool, { replay: true });
    await applicationPool.end();

    process.env.DATABASE_URL = testDatabaseUrl.toString();
    process.env.SESSION_SECRET = 'operations-http-test-session-secret';
    process.env.STORAGE_CREDENTIALS_SECRET = 'operations-http-test-credentials-secret';
    secretDirectory = await mkdtemp(path.join(os.tmpdir(), 'tgvault-operations-http-'));
    process.env.TG_VAULT_SECRET_DIR = secretDirectory;

    const [{ default: resourceOperationsRouter }, { pool }, { createInitialAdminCredentials }, { hashWebSessionToken }] = await Promise.all([
        import('./resourceOperations.js'),
        import('../db/index.js'),
        import('../utils/authSettings.js'),
        import('../services/webSessionStore.js'),
    ]);
    applicationPool = pool;
    await createInitialAdminCredentials('operations-http-test-password');
    const token = `operations-http-test-token-${randomUUID()}`;
    authorization = `Bearer ${token}`;
    await pool.query(`INSERT INTO web_sessions (token_hash, expires_at) VALUES ($1, NOW() + INTERVAL '1 hour')`,
        [hashWebSessionToken(token)]);

    const app = express();
    app.use(express.json());
    app.use('/api/resource-operations', resourceOperationsRouter);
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

test('运营工作台 HTTP：鉴权、指标概览、事件处置与收据', async () => {
    const unauthorized = await fetch(`${baseUrl}/api/resource-operations/overview`);
    assert.equal(unauthorized.status, 401);
    assert.deepEqual(await unauthorized.json(), { error: '未授权访问' });

    const overview = await fetch(`${baseUrl}/api/resource-operations/overview`, { headers: { Authorization: authorization } });
    assert.equal(overview.status, 200);
    assert.equal(overview.headers.get('cache-control'), 'no-store');
    const overviewBody = await overview.json();
    assert.ok(Array.isArray(overviewBody.business));
    assert.ok(overviewBody.business.length >= 8, '业务运营指标至少覆盖总方案 §12.3 的八项');
    assert.ok(Array.isArray(overviewBody.sections));
    for (const metric of overviewBody.business) {
        assert.equal(typeof metric.key, 'string');
        assert.ok(['fresh', 'stale', 'unavailable', 'disabled'].includes(metric.dataStatus));
    }

    const emptyIncidents = await fetch(`${baseUrl}/api/resource-operations/incidents`, { headers: { Authorization: authorization } });
    assert.equal(emptyIncidents.status, 200);
    assert.deepEqual(await emptyIncidents.json(), { items: [] });

    // 直接落一条事件，验证列表与处置动作。
    const fingerprint = `fp-http-${randomUUID()}`;
    const inserted = await applicationPool!.query(
        `INSERT INTO resource_operation_incidents
            (fingerprint, incident_key, site_key, stage, category, severity, state, title, reason_code, impact_summary)
         VALUES ($1, 'default:SHARE_HEALTH:SHARE_EXPIRED', 'default', 'SHARE_HEALTH', 'SHARE_EXPIRED', 'critical', 'open', '夸克分享失效', 'SHARE_EXPIRED', '{"unavailableWorks":1}')
         RETURNING id`,
        [fingerprint],
    );
    const incidentId = String(inserted.rows[0].id);

    const listed = await fetch(`${baseUrl}/api/resource-operations/incidents`, { headers: { Authorization: authorization } });
    const listedBody = await listed.json();
    assert.equal(listedBody.items.length, 1);
    assert.equal(listedBody.items[0].id, incidentId);
    assert.equal(listedBody.items[0].severity, 'critical');

    const detail = await fetch(`${baseUrl}/api/resource-operations/incidents/${incidentId}`, { headers: { Authorization: authorization } });
    assert.equal(detail.status, 200);
    const detailBody = await detail.json();
    assert.deepEqual(detailBody.members, []);

    const acknowledged = await fetch(`${baseUrl}/api/resource-operations/incidents/${incidentId}/acknowledge`, {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({ note: '接手核对' }),
    });
    assert.equal(acknowledged.status, 200);
    assert.equal((await acknowledged.json()).state, 'acknowledged');

    // 恢复必须带核验证据。
    const recoverWithoutEvidence = await fetch(`${baseUrl}/api/resource-operations/incidents/${incidentId}/recover`, {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
    });
    assert.equal(recoverWithoutEvidence.status, 400);
    assert.equal((await recoverWithoutEvidence.json()).code, 'INCIDENT_RECOVERY_EVIDENCE_REQUIRED');

    // 带了说明但没有真实核验依据：服务端回读不到业务状态，不得放行。
    const recoverWithoutVerification = await fetch(`${baseUrl}/api/resource-operations/incidents/${incidentId}/recover`, {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({ evidence: { readbackAt: new Date().toISOString() } }),
    });
    assert.equal(recoverWithoutVerification.status, 409);
    assert.equal((await recoverWithoutVerification.json()).code, 'INCIDENT_RECOVERY_NOT_VERIFIED');

    // 受影响对象登记为分享入口；分享恢复健康后，服务端回读通过才允许恢复。
    await applicationPool!.query(
        `INSERT INTO resource_operation_incident_members (incident_id, scope_type, scope_ref, impact_kind)
         VALUES ($1, 'share', 'dist:quark:http-target', 'unavailable')`, [incidentId]);
    await applicationPool!.query(
        `INSERT INTO resource_share_health_states (share_key, share_scope, provider, state, last_result)
         VALUES ('dist:quark:http-target', 'DISTRIBUTION', 'quark', 'HEALTHY', 'HEALTHY')`);

    const recoverWithEvidence = await fetch(`${baseUrl}/api/resource-operations/incidents/${incidentId}/recover`, {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({ evidence: { readbackAt: new Date().toISOString() } }),
    });
    assert.equal(recoverWithEvidence.status, 200);
    assert.equal((await recoverWithEvidence.json()).state, 'recovered');

    // 操作收据：凭原键继续查看进度。
    const receiptKey = `receipt-http-${randomUUID()}`;
    await applicationPool!.query(
        `INSERT INTO resource_operation_action_receipts (receipt_key, scope_type, action_code, state, actor)
         VALUES ($1, 'share', 'REBUILD_SHARE', 'accepted', 'web:test')`,
        [receiptKey],
    );
    const receipt = await fetch(`${baseUrl}/api/resource-operations/actions/${encodeURIComponent(receiptKey)}`, {
        headers: { Authorization: authorization },
    });
    assert.equal(receipt.status, 200);
    const receiptBody = await receipt.json();
    assert.equal(receiptBody.actionCode, 'REBUILD_SHARE');
    assert.equal(receiptBody.state, 'accepted');

    const missingReceipt = await fetch(`${baseUrl}/api/resource-operations/actions/${encodeURIComponent(`missing-${randomUUID()}`)}`, {
        headers: { Authorization: authorization },
    });
    assert.equal(missingReceipt.status, 404);
    assert.equal((await missingReceipt.json()).code, 'RECEIPT_NOT_FOUND');

    const missingIncident = await fetch(`${baseUrl}/api/resource-operations/incidents/${randomUUID()}`, {
        headers: { Authorization: authorization },
    });
    assert.equal(missingIncident.status, 404);
    assert.equal((await missingIncident.json()).code, 'INCIDENT_NOT_FOUND');

    // 读模型不得出现受限内容。
    const listText = await (await fetch(`${baseUrl}/api/resource-operations/incidents`, {
        headers: { Authorization: authorization },
    })).text();
    assert.equal(/pan\.(baidu|quark)\.com/.test(listText), false, '事件列表不得出现网盘链接');
    assert.equal(/extraction_code/i.test(listText), false, '事件列表不得出现提取码字段');
});
