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
 * M7 成本台账与预算接口的 HTTP 验收（隔离 PostgreSQL 16）。
 *
 * 覆盖：
 * - 未鉴权访问返回 401；
 * - 预算设置（同一 scope + 类别 + 周期为幂等更新）与预算状态列表；
 * - 成本条目列表（分页 + 过滤）；
 * - 成本总览按 scope / 成本类别聚合；
 * - 错误信封统一为 { error, code }；
 * - 读模型不含凭据、分享链接与提取码（总方案 §16.1）。
 */

const baseDatabaseUrl = process.env.DATABASE_URL;
if (!baseDatabaseUrl) throw new Error('DATABASE_URL must point to the disposable PostgreSQL 16 test service');
const parsedBaseDatabaseUrl = new URL(baseDatabaseUrl);
if (parsedBaseDatabaseUrl.hostname !== '127.0.0.1' || parsedBaseDatabaseUrl.port !== '65390' || parsedBaseDatabaseUrl.pathname !== '/postgres') {
    throw new Error('HTTP test database must be the isolated PostgreSQL service at 127.0.0.1:65390/postgres');
}

const adminPool = new pg.Pool({ connectionString: baseDatabaseUrl });
const testDatabaseName = `tgvault_costs_http_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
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
    process.env.SESSION_SECRET = 'costs-http-test-session-secret-0123456789abcdef';
    process.env.STORAGE_CREDENTIALS_SECRET = 'costs-http-test-credentials-secret-0123456789abcdef';
    secretDirectory = await mkdtemp(path.join(os.tmpdir(), 'tgvault-costs-http-'));
    process.env.TG_VAULT_SECRET_DIR = secretDirectory;

    const [{ default: resourceCostsRouter }, { pool }, { createInitialAdminCredentials }, { hashWebSessionToken }] = await Promise.all([
        import('./resourceCosts.js'),
        import('../db/index.js'),
        import('../utils/authSettings.js'),
        import('../services/webSessionStore.js'),
    ]);
    applicationPool = pool;
    await createInitialAdminCredentials('costs-http-test-password');
    const token = `costs-http-test-token-${randomUUID()}`;
    authorization = `Bearer ${token}`;
    await pool.query(`INSERT INTO web_sessions (token_hash, expires_at) VALUES ($1, NOW() + INTERVAL '1 hour')`,
        [hashWebSessionToken(token)]);

    const app = express();
    app.use(express.json());
    app.use('/api/resource-costs', resourceCostsRouter);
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

test('成本台账接口：鉴权、预算设置、台账列表与总览聚合', async () => {
    const unauthorized = await fetch(`${baseUrl}/api/resource-costs/entries`);
    assert.equal(unauthorized.status, 401);
    assert.deepEqual(await unauthorized.json(), { error: '未授权访问' });

    // 预算设置：同一 scope + 类别 + 周期为幂等更新。
    const created = await fetch(`${baseUrl}/api/resource-costs/budgets`, {
        method: 'PUT',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({
            scopeType: 'global',
            scopeKey: 'global',
            costKind: 'ai_inference',
            period: 'daily',
            limitAmount: 100,
            warnRatio: 0.8,
            reason: '每日推理预算',
        }),
    });
    assert.equal(created.status, 200);
    const createdBody = await created.json();
    assert.equal(createdBody.budget.limitAmount, 100);
    assert.equal(createdBody.budget.warnRatio, 0.8);
    assert.equal(createdBody.budget.scopeKey, 'global');

    const updated = await fetch(`${baseUrl}/api/resource-costs/budgets`, {
        method: 'PUT',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({
            scopeType: 'global',
            scopeKey: 'global',
            costKind: 'ai_inference',
            period: 'daily',
            limitAmount: 250,
            reason: '调整预算',
        }),
    });
    assert.equal(updated.status, 200);
    const updatedBody = await updated.json();
    assert.equal(updatedBody.budget.id, createdBody.budget.id, '同一 scope + 类别 + 周期只能有一条预算');
    assert.equal(updatedBody.budget.limitAmount, 250);

    // 非法预算参数：统一错误信封。
    const invalid = await fetch(`${baseUrl}/api/resource-costs/budgets`, {
        method: 'PUT',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({
            scopeType: 'global',
            scopeKey: 'global',
            costKind: 'ai_inference',
            period: 'daily',
            limitAmount: 100,
            warnRatio: 3,
        }),
    });
    assert.equal(invalid.status, 400);
    const invalidBody = await invalid.json();
    assert.equal(invalidBody.code, 'INVALID_REQUEST');
    assert.equal(typeof invalidBody.error, 'string');

    // 记一条成本事实（记账由服务层能力完成，接口只提供只读视图）。
    await applicationPool!.query(
        `INSERT INTO resource_cost_entries
            (scope_type, scope_key, cost_kind, quantity, unit, unit_price, amount, currency, recorded_by, request_id)
         VALUES ('global', 'global', 'ai_inference', 1000, 'requests', 0.05, 50, 'CNY', 'test:http', 'req-http-1')`,
    );

    const entries = await fetch(`${baseUrl}/api/resource-costs/entries?costKind=ai_inference`, {
        headers: { Authorization: authorization },
    });
    assert.equal(entries.status, 200);
    assert.equal(entries.headers.get('cache-control'), 'no-store');
    const entriesBody = await entries.json();
    assert.equal(entriesBody.total, 1);
    assert.equal(entriesBody.items.length, 1);
    assert.equal(entriesBody.items[0].amount, 50);
    assert.equal(entriesBody.items[0].scopeKey, 'global');
    assert.equal(entriesBody.items[0].costKind, 'ai_inference');

    const budgets = await fetch(`${baseUrl}/api/resource-costs/budgets`, {
        headers: { Authorization: authorization },
    });
    assert.equal(budgets.status, 200);
    const budgetsBody = await budgets.json();
    assert.equal(budgetsBody.total, 1);
    assert.equal(budgetsBody.items[0].limitAmount, 250);
    assert.equal(budgetsBody.items[0].consumedAmount, 50);
    assert.equal(budgetsBody.items[0].exhausted, false);

    const overview = await fetch(`${baseUrl}/api/resource-costs/overview`, {
        headers: { Authorization: authorization },
    });
    assert.equal(overview.status, 200);
    const overviewBody = await overview.json();
    assert.equal(overviewBody.items.length, 1);
    assert.equal(overviewBody.items[0].scopeKey, 'global');
    assert.equal(overviewBody.items[0].costKind, 'ai_inference');
    assert.equal(overviewBody.items[0].amount, 50);
    assert.equal(overviewBody.totals[0].amount, 50);
    assert.equal(overviewBody.totals[0].currency, 'CNY');

    // 写操作必须记审计。
    const audits = await applicationPool!.query(
        `SELECT action FROM resource_audit_events WHERE entity_type = 'scale_budget'`,
    );
    assert.equal(audits.rows.length, 2, '两次预算设置都要留审计');

    // 读模型不得出现受限内容。
    const listText = await (await fetch(`${baseUrl}/api/resource-costs/entries`, {
        headers: { Authorization: authorization },
    })).text();
    assert.equal(/pan\.(baidu|quark)\.com/.test(listText), false, '成本台账不得出现网盘链接');
    assert.equal(/extraction_code/i.test(listText), false, '成本台账不得出现提取码字段');
    assert.equal(/password|secret|cookie/i.test(listText), false, '成本台账不得出现凭据字段');
});
