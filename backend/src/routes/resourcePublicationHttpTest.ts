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
 * M2 工作台发布接口的 HTTP 验收（隔离 PostgreSQL 16）。
 *
 * 覆盖：
 * - 鉴权与无缓存响应头；
 * - 发布绑定的建立与只读视图；
 * - 人工下架保护：标记后普通发布意图被拒，解除必须携带当前锁代次；
 * - 请求体白名单：夹带未定义字段一律拒绝；
 * - 读模型不含分享链接、提取码与联系方式密文（总方案 §16.1）。
 */

const baseDatabaseUrl = process.env.DATABASE_URL;
if (!baseDatabaseUrl) throw new Error('DATABASE_URL must point to the disposable PostgreSQL 16 test service');
const parsedBaseDatabaseUrl = new URL(baseDatabaseUrl);
if (parsedBaseDatabaseUrl.hostname !== '127.0.0.1' || parsedBaseDatabaseUrl.port !== '65390' || parsedBaseDatabaseUrl.pathname !== '/postgres') {
    throw new Error('HTTP test database must be the isolated PostgreSQL service at 127.0.0.1:65390/postgres');
}

const adminPool = new pg.Pool({ connectionString: baseDatabaseUrl });
const testDatabaseName = `tgvault_publication_http_${randomBytes(10).toString('hex')}`;
const testDatabaseUrl = new URL(baseDatabaseUrl);
testDatabaseUrl.pathname = `/${testDatabaseName}`;
let applicationPool: pg.Pool | undefined;
let server: ReturnType<ReturnType<typeof express>['listen']> | undefined;
let secretDirectory = '';
let baseUrl = '';
let authorization = '';

function randomBytes(length: number): Buffer {
    return Buffer.from(randomUUID().replace(/-/g, '').slice(0, length), 'hex');
}

before(async () => {
    const version = Number((await adminPool.query('SHOW server_version_num')).rows[0].server_version_num);
    if (Math.floor(version / 10_000) !== 16) throw new Error('HTTP test service must run PostgreSQL 16');
    await adminPool.query(`CREATE DATABASE "${testDatabaseName}" TEMPLATE template0`);
    applicationPool = new pg.Pool({ connectionString: testDatabaseUrl.toString() });
    await migrateDatabase(applicationPool, { replay: true });
    await applicationPool.end();

    process.env.DATABASE_URL = testDatabaseUrl.toString();
    process.env.SESSION_SECRET = 'publication-http-test-session-secret';
    process.env.STORAGE_CREDENTIALS_SECRET = 'publication-http-test-credentials-secret';
    secretDirectory = await mkdtemp(path.join(os.tmpdir(), 'tgvault-publication-http-'));
    process.env.TG_VAULT_SECRET_DIR = secretDirectory;

    const [{ default: resourcePublicationRouter }, { pool }, { createInitialAdminCredentials }, { hashWebSessionToken }] = await Promise.all([
        import('./resourcePublication.js'),
        import('../db/index.js'),
        import('../utils/authSettings.js'),
        import('../services/webSessionStore.js'),
    ]);
    applicationPool = pool;
    await createInitialAdminCredentials('publication-http-test-password');
    const token = `publication-http-test-token-${randomUUID()}`;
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

async function createMaster(): Promise<string> {
    const result = await applicationPool!.query(`INSERT INTO resource_masters (master_key, title, normalized_title, resource_type)
        VALUES ($1, '三体', '三体', 'video') RETURNING id`, [`master-http-${randomUUID()}`]);
    return String(result.rows[0].id);
}

test('publication console HTTP：鉴权、绑定视图、人工下架保护与白名单', async () => {
    const unauthorized = await fetch(`${baseUrl}/api/resource-publication/bindings`);
    assert.equal(unauthorized.status, 401);
    assert.deepEqual(await unauthorized.json(), { error: '未授权访问' });

    const emptyList = await fetch(`${baseUrl}/api/resource-publication/bindings`, { headers: { Authorization: authorization } });
    assert.equal(emptyList.status, 200);
    assert.deepEqual(await emptyList.json(), { items: [] });
    assert.equal(emptyList.headers.get('cache-control'), 'no-store');

    const masterId = await createMaster();
    const created = await fetch(`${baseUrl}/api/resource-publication/bindings`, {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({ siteKey: 'default', masterId }),
    });
    assert.equal(created.status, 201);
    const createdBody = await created.json();
    assert.equal(createdBody.created, true);
    assert.equal(createdBody.binding.externalKey, `tg-vault:master:${masterId}`);
    const bindingId = createdBody.binding.id;

    // 同一 (站点, 主档) 再建只返回既有绑定。
    const repeated = await fetch(`${baseUrl}/api/resource-publication/bindings`, {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({ siteKey: 'default', masterId }),
    });
    assert.equal(repeated.status, 200);
    assert.equal((await repeated.json()).created, false);

    const detail = await fetch(`${baseUrl}/api/resource-publication/bindings/${bindingId}`, {
        headers: { Authorization: authorization },
    });
    assert.equal(detail.status, 200);
    const detailBody = await detail.json();
    assert.equal(detailBody.manualUnpublished, false);
    assert.deepEqual(detailBody.openReconciliationBlocks, []);
    assert.deepEqual(detailBody.pendingSteps, []);

    // 请求体白名单：夹带未定义字段一律拒绝。
    const unknownField = await fetch(`${baseUrl}/api/resource-publication/bindings`, {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({ siteKey: 'default', masterId, sneaky: 'value' }),
    });
    assert.equal(unknownField.status, 400);
    assert.equal((await unknownField.json()).code, 'INVALID_REQUEST');

    // 人工下架：标记后普通发布意图被拒绝。
    const unpublished = await fetch(`${baseUrl}/api/resource-publication/bindings/${bindingId}/manual-unpublish`, {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: '权利人投诉' }),
    });
    assert.equal(unpublished.status, 200);
    const unpublishedBody = await unpublished.json();
    assert.equal(unpublishedBody.changed, true);
    assert.ok(unpublishedBody.binding.manualUnpublishedAt, '人工下架必须留下标记');

    const blockedIntent = await fetch(`${baseUrl}/api/resource-publication/bindings/${bindingId}/intents`, {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({ operation: 'PUBLISH', publicationPermission: true, hasHealthyShare: true }),
    });
    assert.ok(blockedIntent.status >= 400 && blockedIntent.status < 500,
        `人工下架后的发布意图必须被拒绝，实际 ${blockedIntent.status}`);

    // 解除人工下架必须携带当前锁代次。
    const restoreWithoutVersion = await fetch(`${baseUrl}/api/resource-publication/bindings/${bindingId}/manual-restore`, {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
    });
    assert.equal(restoreWithoutVersion.status, 400);
    assert.equal((await restoreWithoutVersion.json()).code, 'MANUAL_LOCK_VERSION_REQUIRED');

    const restoreWithWrongVersion = await fetch(`${baseUrl}/api/resource-publication/bindings/${bindingId}/manual-restore`, {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({ manualLockVersion: '999' }),
    });
    assert.ok(restoreWithWrongVersion.status >= 400 && restoreWithWrongVersion.status < 500,
        `锁代次不匹配必须被拒绝，实际 ${restoreWithWrongVersion.status}`);

    const restoreWithCurrentVersion = await fetch(`${baseUrl}/api/resource-publication/bindings/${bindingId}/manual-restore`, {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({ manualLockVersion: unpublishedBody.binding.manualLockVersion }),
    });
    assert.equal(restoreWithCurrentVersion.status, 200);
    assert.equal((await restoreWithCurrentVersion.json()).binding.manualUnpublishedAt, null);

    // 读模型不得出现受限内容。
    const listText = await (await fetch(`${baseUrl}/api/resource-publication/bindings`, {
        headers: { Authorization: authorization },
    })).text();
    assert.equal(/pan\.(baidu|quark)\.com/.test(listText), false, '列表不得出现网盘链接');
    assert.equal(/contact_ciphertext/.test(listText), false, '列表不得出现联系方式密文');

    const missingOperation = await fetch(`${baseUrl}/api/resource-publication/operations/${randomUUID()}`, {
        headers: { Authorization: authorization },
    });
    assert.equal(missingOperation.status, 404);
    assert.equal((await missingOperation.json()).code, 'OPERATION_NOT_FOUND');

    const missingBlock = await fetch(`${baseUrl}/api/resource-publication/reconciliation-blocks/${randomUUID()}/resolve`, {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution: '人工核对完成' }),
    });
    assert.equal(missingBlock.status, 404);
    assert.equal((await missingBlock.json()).code, 'BLOCK_NOT_FOUND');
});

test('publication console HTTP：A→B→A 三个发布版本，同一意图重试不重复下发', async () => {
    const masterId = await createMaster();
    const created = await fetch(`${baseUrl}/api/resource-publication/bindings`, {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({ siteKey: 'default', masterId }),
    });
    assert.equal(created.status, 201);
    const bindingId = (await created.json()).binding.id;

    // 入口集合必须可追溯到发行版本。
    const edition = await applicationPool!.query(
        `INSERT INTO resource_editions (master_id, edition_key, label) VALUES ($1, $2, $3) RETURNING id`,
        [masterId, `edition-http-${randomUUID()}`, 'HTTP 验收发行版本']);
    const editionId = String(edition.rows[0].id);

    const intentBody = (shareRevision: string) => ({
        operation: 'PUBLISH',
        publicationPermission: true,
        hasHealthyShare: true,
        sources: [{
            sourceKey: 'entry-a',
            shareRevision,
            shareRef: `verified-share-entry-a-v${shareRevision}`,
            editionId,
        }],
    });

    const submit = async (body: unknown) => {
        const response = await fetch(`${baseUrl}/api/resource-publication/bindings/${bindingId}/intents`, {
            method: 'POST',
            headers: { Authorization: authorization, 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        assert.equal(response.status, 201, `发布意图提交失败：${response.status}`);
        return response.json();
    };

    const first = await submit(intentBody('1'));
    const second = await submit(intentBody('2'));
    const third = await submit(intentBody('1'));

    assert.equal(first.replayed, false);
    assert.equal(second.replayed, false);
    assert.equal(third.replayed, false, '内容回到 A 必须产生新发布版本，不得被意图指纹折叠');
    assert.deepEqual(
        [first.publishRevision, second.publishRevision, third.publishRevision],
        ['1', '2', '3'],
        'A→B→A 必须分配三个单调发布版本');

    // 同一意图重试：返回同一条事件，不得重复下发。
    const retry = await submit(intentBody('1'));
    assert.equal(retry.replayed, true);
    assert.equal(retry.receiptId, third.receiptId);
    assert.equal(retry.publishRevision, third.publishRevision);

    const events = await applicationPool!.query(
        `SELECT publish_revision FROM resource_halo_publish_outbox WHERE binding_id = $1 ORDER BY publish_revision`,
        [bindingId]);
    assert.equal(events.rows.length, 3, '重试不得重复下发发布事件');
    assert.deepEqual(events.rows.map(row => row.publish_revision), ['1', '2', '3']);
});
