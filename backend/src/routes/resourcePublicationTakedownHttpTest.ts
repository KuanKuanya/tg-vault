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
 * M2 下架工单接口与读出口的 HTTP 验收（隔离 PostgreSQL 16）。
 *
 * 覆盖：
 * - 鉴权与无缓存响应头；
 * - 工单创建：201 / 重复投诉幂等返回 200；
 * - 非法 scopeType / origin 与请求体白名单一律 400；
 * - 核实 → 执行 → 闭环 → 关闭的完整流转；
 * - 拒绝路径；
 * - 未知工单 404；
 * - 键空间、分步台账与步骤尝试读端点。
 */

const baseDatabaseUrl = process.env.DATABASE_URL;
if (!baseDatabaseUrl) throw new Error('DATABASE_URL must point to the disposable PostgreSQL 16 test service');
const parsedBaseDatabaseUrl = new URL(baseDatabaseUrl);
if (parsedBaseDatabaseUrl.hostname !== '127.0.0.1' || parsedBaseDatabaseUrl.port !== '65390' || parsedBaseDatabaseUrl.pathname !== '/postgres') {
    throw new Error('HTTP test database must be the isolated PostgreSQL service at 127.0.0.1:65390/postgres');
}

const adminPool = new pg.Pool({ connectionString: baseDatabaseUrl });
const testDatabaseName = `tgvault_takedown_http_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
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
    process.env.SESSION_SECRET = 'takedown-http-test-session-secret';
    process.env.STORAGE_CREDENTIALS_SECRET = 'takedown-http-test-credentials-secret';
    secretDirectory = await mkdtemp(path.join(os.tmpdir(), 'tgvault-takedown-http-'));
    process.env.TG_VAULT_SECRET_DIR = secretDirectory;

    const [{ default: resourcePublicationRouter }, { pool }, { createInitialAdminCredentials }, { hashWebSessionToken }] = await Promise.all([
        import('./resourcePublication.js'),
        import('../db/index.js'),
        import('../utils/authSettings.js'),
        import('../services/webSessionStore.js'),
    ]);
    applicationPool = pool;
    await createInitialAdminCredentials('takedown-http-test-password');
    const token = `takedown-http-test-token-${randomUUID()}`;
    authorization = `Bearer ${token}`;
    await pool.query(`INSERT INTO web_sessions (token_hash, expires_at) VALUES ($1, NOW() + INTERVAL '1 hour')`,
        [hashWebSessionToken(token)]);

    const app = express();
    app.use(express.json());
    app.use('/api/resource-publication', resourcePublicationRouter);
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

function headers(extra: Record<string, string> = {}): Record<string, string> {
    return { Authorization: authorization, 'Content-Type': 'application/json', ...extra };
}

async function createRequest(body: Record<string, unknown>): Promise<Response> {
    return fetch(`${baseUrl}/api/resource-publication/takedown-requests`, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify(body),
    });
}

test('takedown console HTTP：工单创建、核实、执行、闭环与读出口', async () => {
    const unauthorized = await fetch(`${baseUrl}/api/resource-publication/takedown-requests`);
    assert.equal(unauthorized.status, 401);

    const scopeId = randomUUID();
    const created = await createRequest({
        scopeType: 'master',
        scopeId,
        origin: 'rights_holder',
        reasonCode: 'DMCA',
        evidence: { note: '权利证据', shareUrl: 'https://pan.baidu.com/s/secret' },
    });
    assert.equal(created.status, 201);
    assert.equal(created.headers.get('cache-control'), 'no-store');
    const createdBody = await created.json();
    assert.equal(createdBody.created, true);
    assert.match(createdBody.request.requestNo, /^TD-\d{8}-[0-9A-F]{8}$/);
    assert.equal(createdBody.request.state, 'open');
    assert.equal(createdBody.request.evidenceSummary.shareUrl, '[restricted]');
    const requestId = createdBody.request.id as string;

    // 同一范围 + 同一原因重复投诉：幂等返回既有工单。
    const repeated = await createRequest({
        scopeType: 'master', scopeId, origin: 'operator', reasonCode: 'DMCA',
    });
    assert.equal(repeated.status, 200);
    const repeatedBody = await repeated.json();
    assert.equal(repeatedBody.created, false);
    assert.equal(repeatedBody.request.id, requestId);

    // 非法范围类型与来源：400 且服务层错误码原样返回。
    const invalidScope = await createRequest({
        scopeType: 'unknown_scope', scopeId: randomUUID(), origin: 'rights_holder', reasonCode: 'DMCA',
    });
    assert.equal(invalidScope.status, 400);
    assert.equal((await invalidScope.json()).code, 'INVALID_INPUT');

    const invalidOrigin = await createRequest({
        scopeType: 'master', scopeId: randomUUID(), origin: 'unknown_origin', reasonCode: 'DMCA',
    });
    assert.equal(invalidOrigin.status, 400);
    assert.equal((await invalidOrigin.json()).code, 'INVALID_INPUT');

    // 请求体白名单：夹带未定义字段一律拒绝。
    const unknownField = await createRequest({
        scopeType: 'master', scopeId: randomUUID(), origin: 'operator', reasonCode: 'DMCA', sneaky: 'value',
    });
    assert.equal(unknownField.status, 400);
    assert.equal((await unknownField.json()).code, 'INVALID_REQUEST');

    // 工单出现在读模型里。
    const list = await fetch(`${baseUrl}/api/resource-publication/takedown-requests`, { headers: headers() });
    assert.equal(list.status, 200);
    const listBody = await list.json();
    assert.ok(listBody.items.some((item: { id: string }) => item.id === requestId));
    assert.equal(JSON.stringify(listBody).includes('contact_ciphertext'), false, '读模型不得出现联系方式密文');

    // 核实：冻结优先。
    const verified = await fetch(`${baseUrl}/api/resource-publication/takedown-requests/${requestId}/verify`, {
        method: 'POST', headers: headers(), body: JSON.stringify({ note: '已核对权利证据' }),
    });
    assert.equal(verified.status, 200);
    assert.equal((await verified.json()).request.state, 'frozen');

    // 执行：本地动作（冻结）成功即闭环；没有外部动作时不会假装执行远端写入。
    const executed = await fetch(`${baseUrl}/api/resource-publication/takedown-requests/${requestId}/execute`, {
        method: 'POST', headers: headers(), body: JSON.stringify({}),
    });
    assert.equal(executed.status, 200);
    const executedBody = await executed.json();
    assert.equal(executedBody.completed, true);
    assert.equal(executedBody.request.state, 'taken_down');
    assert.ok(executedBody.actions.every((action: { state: string }) => action.state === 'succeeded'));

    // 关闭：归档，不代表资源已恢复曝光。
    const closed = await fetch(`${baseUrl}/api/resource-publication/takedown-requests/${requestId}/close`, {
        method: 'POST', headers: headers(), body: JSON.stringify({ note: '归档' }),
    });
    assert.equal(closed.status, 200);
    assert.equal((await closed.json()).request.state, 'closed');

    // 拒绝路径：必须有原因。
    const rejectTarget = await createRequest({
        scopeType: 'master', scopeId: randomUUID(), origin: 'operator', reasonCode: 'DMCA',
    });
    const rejectId = (await rejectTarget.json()).request.id as string;
    const rejectWithoutNote = await fetch(`${baseUrl}/api/resource-publication/takedown-requests/${rejectId}/reject`, {
        method: 'POST', headers: headers(), body: JSON.stringify({}),
    });
    assert.equal(rejectWithoutNote.status, 400);
    assert.equal((await rejectWithoutNote.json()).code, 'INVALID_REQUEST');

    const rejected = await fetch(`${baseUrl}/api/resource-publication/takedown-requests/${rejectId}/reject`, {
        method: 'POST', headers: headers(), body: JSON.stringify({ note: '证据不成立' }),
    });
    assert.equal(rejected.status, 200);
    assert.equal((await rejected.json()).request.state, 'rejected');

    // 未知工单：404 且错误码原样返回。
    const missing = await fetch(`${baseUrl}/api/resource-publication/takedown-requests/${randomUUID()}/verify`, {
        method: 'POST', headers: headers(), body: JSON.stringify({}),
    });
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).code, 'TAKEDOWN_NOT_FOUND');

    // 键空间、分步台账与步骤尝试读出口。
    for (const endpoint of ['publication-keys', 'publish-steps', 'publish-step-attempts']) {
        const response = await fetch(`${baseUrl}/api/resource-publication/${endpoint}`, { headers: headers() });
        assert.equal(response.status, 200);
        assert.ok(Array.isArray((await response.json()).items));
    }
});
