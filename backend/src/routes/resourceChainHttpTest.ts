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
 * M1 资源主链路接口的 HTTP 验收（隔离 PostgreSQL 16）。
 *
 * 覆盖浏览器端三类演示依赖的全部接口：
 * - 正常：创建采集任务 → 执行 → 解析 → 主档 → 绑定 → 交付选择 → 链路总览；
 * - 异常：非法条目、资产集不存在、非失败任务重试都要给出可展示的错误码；
 * - 恢复：租约回收、失败任务重试与存量转基线进度。
 */

const baseDatabaseUrl = process.env.DATABASE_URL;
if (!baseDatabaseUrl) throw new Error('DATABASE_URL must point to the disposable PostgreSQL 16 test service');
const parsedBaseDatabaseUrl = new URL(baseDatabaseUrl);
if (parsedBaseDatabaseUrl.hostname !== '127.0.0.1' || parsedBaseDatabaseUrl.port !== '65390' || parsedBaseDatabaseUrl.pathname !== '/postgres') {
    throw new Error('HTTP test database must be the isolated PostgreSQL service at 127.0.0.1:65390/postgres');
}

const adminPool = new pg.Pool({ connectionString: baseDatabaseUrl });
const testDatabaseName = `tgvault_chain_http_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
const testDatabaseUrl = new URL(baseDatabaseUrl);
testDatabaseUrl.pathname = `/${testDatabaseName}`;
let applicationPool: pg.Pool | undefined;
let server: ReturnType<ReturnType<typeof express>['listen']> | undefined;
let secretDirectory = '';
let baseUrl = '';
let authorization = '';
let sourceId = '';

before(async () => {
    const version = Number((await adminPool.query('SHOW server_version_num')).rows[0].server_version_num);
    if (Math.floor(version / 10_000) !== 16) throw new Error('HTTP test service must run PostgreSQL 16');
    await adminPool.query(`CREATE DATABASE "${testDatabaseName}" TEMPLATE template0`);
    applicationPool = new pg.Pool({ connectionString: testDatabaseUrl.toString() });
    await migrateDatabase(applicationPool, { replay: true });
    await applicationPool.end();

    process.env.DATABASE_URL = testDatabaseUrl.toString();
    process.env.SESSION_SECRET = 'chain-http-test-session-secret-0123456789abcdef';
    process.env.STORAGE_CREDENTIALS_SECRET = 'chain-http-test-credentials-secret-0123456789';
    secretDirectory = await mkdtemp(path.join(os.tmpdir(), 'tgvault-chain-http-'));
    process.env.TG_VAULT_SECRET_DIR = secretDirectory;

    const [{ default: resourceCollectionRouter }, { default: resourceMastersRouter },
        { default: resourceDeliveryRouter }, { default: resourceChainRouter },
        { pool }, { createInitialAdminCredentials }, { hashWebSessionToken }] = await Promise.all([
        import('./resourceCollection.js'),
        import('./resourceMasters.js'),
        import('./resourceDelivery.js'),
        import('./resourceChain.js'),
        import('../db/index.js'),
        import('../utils/authSettings.js'),
        import('../services/webSessionStore.js'),
    ]);
    applicationPool = pool;
    await createInitialAdminCredentials('chain-http-test-password');
    const token = `chain-http-test-token-${randomUUID()}`;
    authorization = `Bearer ${token}`;
    await pool.query(`INSERT INTO web_sessions (token_hash, expires_at) VALUES ($1, NOW() + INTERVAL '1 hour')`,
        [hashWebSessionToken(token)]);

    const source = await pool.query(`INSERT INTO resource_sources (kind, name) VALUES ('manual', 'HTTP 链路') RETURNING id`);
    sourceId = String(source.rows[0].id);

    const app = express();
    app.use(express.json());
    app.use('/api/resource-collection', resourceCollectionRouter);
    app.use('/api/resource-masters', resourceMastersRouter);
    app.use('/api/resource-delivery', resourceDeliveryRouter);
    app.use('/api/resource-chain', resourceChainRouter);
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

function authed(init: RequestInit = {}): RequestInit {
    return { ...init, headers: { ...(init.headers ?? {}), Authorization: authorization, 'Content-Type': 'application/json' } };
}

function manualItem(externalKey: string, title: string) {
    return {
        externalKey,
        contentType: 'manual',
        title,
        body: `${title} 正文`,
        payload: {
            resources: [{
                title, description: null, resourceType: '影视', category: '电影',
                tags: ['http'], releaseYear: 2024, sources: [], confidence: 0.9,
            }],
        },
        sourceOrder: { sequence: 1 },
    };
}

test('M1 主链路 HTTP：采集、解析、主档、交付选择与异常恢复', async () => {
    const unauthorized = await fetch(`${baseUrl}/api/resource-chain/overview`);
    assert.equal(unauthorized.status, 401);

    // ---------------------------------------------------------------- 正常场景
    const created = await fetch(`${baseUrl}/api/resource-collection/tasks`, authed({
        method: 'POST',
        body: JSON.stringify({
            sourceId,
            streamKey: 'default',
            taskKind: 'manual',
            idempotencyKey: `http-${randomUUID()}`,
            params: { items: [manualItem('manual:http-1', 'HTTP 链路示例')] },
        }),
    }));
    assert.equal(created.status, 201);
    assert.equal(created.headers.get('cache-control'), 'no-store');
    const createdBody = await created.json();
    const taskId = String(createdBody.task.id);
    assert.equal(createdBody.task.state, 'queued');

    const ran = await fetch(`${baseUrl}/api/resource-collection/tasks/${taskId}/run`, authed({ method: 'POST' }));
    assert.equal(ran.status, 200);
    const ranBody = await ran.json();
    assert.equal(ranBody.ingest.revisionsCreated, 1);
    assert.equal(ranBody.ingest.parseJobsEnqueued, 1);
    assert.equal(ranBody.task.state, 'succeeded');

    // 解析 Worker 消费（测试进程内直接驱动一次真实解析）。
    const { runParseOnce } = await import('../services/resource/parseWorker.js');
    const parseSummary = await runParseOnce(applicationPool!, { limit: 5 });
    assert.equal(parseSummary.succeeded, 1, JSON.stringify(parseSummary.errors));
    assert.equal(parseSummary.createdCandidates.length, 1);

    const overview = await fetch(`${baseUrl}/api/resource-chain/overview?sourceId=${sourceId}`, authed());
    assert.equal(overview.status, 200);
    const overviewBody = await overview.json();
    assert.equal(overviewBody.candidates.length, 1);
    assert.equal(overviewBody.candidates[0].externalKey, 'manual:http-1:0');
    assert.equal(overviewBody.candidates[0].status, 'reviewing');
    assert.equal(overviewBody.revisions.length, 1);
    assert.equal(overviewBody.parseJobs.length, 1);
    assert.equal(overviewBody.parseJobs[0].state, 'succeeded');
    assert.equal(overviewBody.tasks[0].state, 'succeeded');
    assert.equal(overviewBody.counters.revisionsPending, 0);

    const candidateId = String(overviewBody.candidates[0].id);

    const master = await fetch(`${baseUrl}/api/resource-masters`, authed({
        method: 'POST',
        body: JSON.stringify({ title: 'HTTP 链路示例', resourceType: '影视', candidateId, createdByType: 'manual' }),
    }));
    assert.equal(master.status, 201);
    const masterBody = await master.json();
    const masterId = String(masterBody.master.id);
    const editionId = String(masterBody.editions[0].id);

    const list = await fetch(`${baseUrl}/api/resource-masters?search=HTTP`, authed());
    assert.equal(list.status, 200);
    assert.equal((await list.json()).items.length, 1);

    const bound = await fetch(`${baseUrl}/api/resource-masters/${masterId}/bindings`, authed({
        method: 'POST',
        body: JSON.stringify({
            candidateId, editionId, masterId, bindingKind: 'PRIMARY', scopeKey: 'default', state: 'active',
            expectedMasterVersion: masterBody.master.version,
            expectedEditionVersion: masterBody.editions[0].version,
        }),
    }));
    assert.equal(bound.status, 201);
    const boundBody = await bound.json();
    assert.equal(boundBody.binding.candidateId, candidateId);
    assert.equal(boundBody.masterVersion, masterBody.master.version + 1);

    const stale = await fetch(`${baseUrl}/api/resource-masters/${masterId}/bindings`, authed({
        method: 'POST',
        body: JSON.stringify({
            candidateId, editionId, masterId, bindingKind: 'VARIANT', scopeKey: 'v2',
            expectedMasterVersion: masterBody.master.version,
            expectedEditionVersion: masterBody.editions[0].version,
        }),
    }));
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).code, 'VERSION_CONFLICT');

    const masterCandidates = await fetch(`${baseUrl}/api/resource-masters/${masterId}/candidates`, authed());
    assert.equal(masterCandidates.status, 200);
    const masterCandidatesBody = await masterCandidates.json();
    assert.equal(masterCandidatesBody.items.length, 1);
    assert.equal(masterCandidatesBody.items[0].editionId, editionId);

    const deliveryStatus = await fetch(`${baseUrl}/api/resource-delivery/editions/${editionId}`, authed());
    assert.equal(deliveryStatus.status, 200);
    const deliveryBody = await deliveryStatus.json();
    assert.equal(deliveryBody.ready, false);
    assert.ok(deliveryBody.blockers.includes('ASSET_SET_NOT_READY'));

    const selection = await fetch(`${baseUrl}/api/resource-delivery/selections`, authed({
        method: 'POST',
        body: JSON.stringify({ siteKey: 'default', editionId, assetSetId: randomUUID() }),
    }));
    assert.equal(selection.status, 404);
    assert.equal((await selection.json()).code, 'ASSET_SET_NOT_FOUND');

    const selections = await fetch(`${baseUrl}/api/resource-delivery/selections?siteKey=default`, authed());
    assert.equal(selections.status, 200);
    assert.deepEqual((await selections.json()).items, []);

    // ---------------------------------------------------------------- 异常场景
    const invalid = await fetch(`${baseUrl}/api/resource-collection/tasks`, authed({
        method: 'POST',
        body: JSON.stringify({
            sourceId, streamKey: 'default', taskKind: 'manual',
            idempotencyKey: `http-invalid-${randomUUID()}`,
            params: { items: [{ title: '缺少外部键' }] },
        }),
    }));
    assert.equal(invalid.status, 201);
    const invalidTaskId = String((await invalid.json()).task.id);
    const invalidRun = await fetch(`${baseUrl}/api/resource-collection/tasks/${invalidTaskId}/run`, authed({ method: 'POST' }));
    assert.equal(invalidRun.status, 400);
    assert.equal((await invalidRun.json()).code, 'INVALID_INPUT');

    const invalidTask = await fetch(`${baseUrl}/api/resource-collection/tasks/${invalidTaskId}`, authed());
    assert.equal(invalidTask.status, 200);
    assert.equal((await invalidTask.json()).state, 'failed', '失败的采集任务必须保留失败状态供复盘');

    const succeededJob = String(overviewBody.parseJobs[0].id);
    const retry = await fetch(`${baseUrl}/api/resource-collection/parse-jobs/${succeededJob}/retry`, authed({ method: 'POST' }));
    assert.equal(retry.status, 409);
    assert.equal((await retry.json()).code, 'JOB_NOT_RETRYABLE');

    // ---------------------------------------------------------------- 恢复场景
    const recovered = await fetch(`${baseUrl}/api/resource-collection/tasks/recover-leases`, authed({ method: 'POST' }));
    assert.equal(recovered.status, 200);
    assert.equal(typeof (await recovered.json()).recovered, 'number');

    const parseJobs = await fetch(`${baseUrl}/api/resource-collection/parse-jobs?sourceId=${sourceId}`, authed());
    assert.equal(parseJobs.status, 200);
    assert.equal((await parseJobs.json()).items.length, 1);

    const backfill = await fetch(`${baseUrl}/api/resource-collection/backfill`, authed());
    assert.equal(backfill.status, 200);
    const backfillBody = await backfill.json();
    assert.equal(typeof backfillBody.totalCandidates, 'number');
    assert.equal(typeof backfillBody.pending, 'number');

    const dryRun = await fetch(`${baseUrl}/api/resource-collection/backfill`, authed({ method: 'POST', body: JSON.stringify({}) }));
    assert.equal(dryRun.status, 200);
    assert.equal((await dryRun.json()).dryRun, true, '未确认时必须是预演模式');

    const sources = await fetch(`${baseUrl}/api/resource-collection/sources`, authed());
    assert.equal(sources.status, 200);
    assert.ok((await sources.json()).items.length >= 1);
});
