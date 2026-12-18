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
 * M4 品牌资产库与通用植入计划的 HTTP 验收（隔离 PostgreSQL 16）。
 *
 * 覆盖：
 * - 鉴权与无缓存响应头；
 * - 品牌资产版本化读写、启用/停用、角色与素材形态约束；
 * - 免责声明模板预览与红线（占位符白名单、授权断言、注入形态）；
 * - 通用植入计划三态的入参一致性（PLAN_KIND_MISMATCH）。
 */

const baseDatabaseUrl = process.env.DATABASE_URL;
if (!baseDatabaseUrl) throw new Error('DATABASE_URL must point to the disposable PostgreSQL 16 test service');
const parsedBaseDatabaseUrl = new URL(baseDatabaseUrl);
if (parsedBaseDatabaseUrl.hostname !== '127.0.0.1' || parsedBaseDatabaseUrl.port !== '65390' || parsedBaseDatabaseUrl.pathname !== '/postgres') {
    throw new Error('HTTP test database must be the isolated PostgreSQL service at 127.0.0.1:65390/postgres');
}

const adminPool = new pg.Pool({ connectionString: baseDatabaseUrl });
const testDatabaseName = `tgvault_brand_http_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
const testDatabaseUrl = new URL(baseDatabaseUrl);
testDatabaseUrl.pathname = `/${testDatabaseName}`;
let applicationPool: pg.Pool | undefined;
let server: ReturnType<ReturnType<typeof express>['listen']> | undefined;
let secretDirectory = '';
let uploadDirectory = '';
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
    process.env.SESSION_SECRET = 'brand-http-test-session-secret-0123456789abcdef';
    process.env.STORAGE_CREDENTIALS_SECRET = 'brand-http-test-credentials-secret-0123456789';
    secretDirectory = await mkdtemp(path.join(os.tmpdir(), 'tgvault-brand-http-'));
    uploadDirectory = await mkdtemp(path.join(os.tmpdir(), 'tgvault-brand-http-upload-'));
    process.env.TG_VAULT_SECRET_DIR = secretDirectory;
    process.env.UPLOAD_DIR = uploadDirectory;

    const [{ default: resourceBrandAssetsRouter }, { default: resourceAdInsertionRouter }, { pool },
        { createInitialAdminCredentials }, { hashWebSessionToken }] = await Promise.all([
        import('./resourceBrandAssets.js'),
        import('./resourceAdInsertion.js'),
        import('../db/index.js'),
        import('../utils/authSettings.js'),
        import('../services/webSessionStore.js'),
    ]);
    applicationPool = pool;
    await createInitialAdminCredentials('brand-http-test-password');
    const token = `brand-http-test-token-${randomUUID()}`;
    authorization = `Bearer ${token}`;
    await pool.query(`INSERT INTO web_sessions (token_hash, expires_at) VALUES ($1, NOW() + INTERVAL '1 hour')`,
        [hashWebSessionToken(token)]);

    const app = express();
    app.use(express.json());
    app.use('/api/resource-brand-assets', resourceBrandAssetsRouter);
    app.use('/api/resource-processing', resourceAdInsertionRouter);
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
    if (uploadDirectory) await rm(uploadDirectory, { recursive: true, force: true });
    process.env.DATABASE_URL = baseDatabaseUrl;
});

function post(pathname: string, body: unknown, headers: Record<string, string> = {}) {
    return fetch(`${baseUrl}${pathname}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: authorization, ...headers },
        body: JSON.stringify(body),
    });
}

function put(pathname: string, body: unknown) {
    return fetch(`${baseUrl}${pathname}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: authorization },
        body: JSON.stringify(body),
    });
}

function get(pathname: string) {
    return fetch(`${baseUrl}${pathname}`, { headers: { Authorization: authorization } });
}

test('M4 品牌资产库 HTTP：鉴权、版本化读写与角色形态约束', async () => {
    const unauthorized = await fetch(`${baseUrl}/api/resource-brand-assets`);
    assert.equal(unauthorized.status, 401);

    const listed = await get('/api/resource-brand-assets');
    assert.equal(listed.status, 200);
    assert.equal(listed.headers.get('cache-control'), 'no-store');
    assert.deepEqual((await listed.json()).assets, []);

    const created = await post('/api/resource-brand-assets', {
        assetKey: 'site.disclaimer', role: 'DISCLAIMER', language: 'zh-CN',
        contentTemplate: '本站（{site_name}）仅收录公开可访问的资源。联系渠道 {contact_channel}。',
        enabled: true,
    });
    assert.equal(created.status, 201);
    const asset = (await created.json()).asset;
    assert.equal(asset.version, 1);
    assert.equal(asset.enabled, true);

    // 文本类角色不得带文件引用。
    const invalid = await post('/api/resource-brand-assets', {
        assetKey: 'site.disclaimer', role: 'DISCLAIMER', contentTemplate: 'x', fileId: randomUUID(),
    });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).code, 'BRAND_ASSET_FILE_NOT_ALLOWED');

    // 二进制类角色必须带文件引用。
    const missingFile = await post('/api/resource-brand-assets', { assetKey: 'site.logo', role: 'LOGO' });
    assert.equal(missingFile.status, 400);
    assert.equal((await missingFile.json()).code, 'BRAND_ASSET_FILE_REQUIRED');

    // 停用与启用：同键启用版本唯一。
    const disabled = await post(`/api/resource-brand-assets/${asset.id}/disable`, {});
    assert.equal(disabled.status, 200);
    assert.equal((await disabled.json()).asset.enabled, false);
    const enabled = await post(`/api/resource-brand-assets/${asset.id}/enable`, {});
    assert.equal((await enabled.json()).asset.enabled, true);

    const filtered = await get('/api/resource-brand-assets?role=DISCLAIMER&enabledOnly=true');
    const assets = (await filtered.json()).assets as Array<{ id: string }>;
    assert.equal(assets.length, 1);
    assert.equal(assets[0].id, asset.id);

    const detail = await get(`/api/resource-brand-assets/${asset.id}`);
    assert.equal(detail.status, 200);
    assert.equal((await detail.json()).asset.assetKey, 'site.disclaimer');

    const missing = await get(`/api/resource-brand-assets/${randomUUID()}`);
    assert.equal(missing.status, 404);
});

test('M4 免责声明 HTTP：站点配置、模板预览与红线', async () => {
    const emptyConfig = await get('/api/resource-brand-assets/disclaimer-config');
    assert.equal(emptyConfig.status, 200);
    assert.equal((await emptyConfig.json()).config, null);

    const saved = await put('/api/resource-brand-assets/disclaimer-config', {
        siteName: '示例站点', contactChannel: 'contact@example.com', siteKey: 'default',
    });
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).config.siteName, '示例站点');

    // 联系渠道不得是提取码或口令。
    const secretChannel = await put('/api/resource-brand-assets/disclaimer-config', {
        siteName: '示例站点', contactChannel: '提取码: abcd',
    });
    assert.equal(secretChannel.status, 400);

    const template = '本站（{site_name}）仅收录公开可访问的资源，来源 {source_kinds}。联系渠道 {contact_channel}。模板版本 {template_version}。';
    const created = await post('/api/resource-brand-assets', {
        assetKey: 'preview.disclaimer', role: 'DISCLAIMER', contentTemplate: template, enabled: true,
    });
    assert.equal(created.status, 201);
    const brandAssetId = (await created.json()).asset.id;

    const preview = await post('/api/resource-brand-assets/preview', { brandAssetId, sourceKinds: ['telegram'] });
    assert.equal(preview.status, 200);
    const rendered = await preview.json();
    assert.match(rendered.content, /示例站点/);
    assert.match(rendered.content, /telegram/);
    assert.match(rendered.sha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(rendered.placeholders, ['contact_channel', 'site_name', 'source_kinds', 'template_version']);

    // 红线：未知占位符、授权断言、注入形态都必须明确失败。
    const cases: Array<{ template: string; code: string }> = [
        { template: '{unknown}', code: 'DISCLAIMER_PLACEHOLDER_NOT_ALLOWED' },
        { template: '本站内容已获授权分发。', code: 'DISCLAIMER_CLAIMS_AUTHORIZATION' },
        { template: '<script>x</script>', code: 'DISCLAIMER_INJECTION_PATTERN' },
    ];
    for (const item of cases) {
        const bad = await post('/api/resource-brand-assets', {
            assetKey: `redline.${item.code.toLowerCase()}`, role: 'DISCLAIMER', contentTemplate: item.template, enabled: true,
        });
        assert.equal(bad.status, 201);
        const badId = (await bad.json()).asset.id;
        const failed = await post('/api/resource-brand-assets/preview', { brandAssetId: badId });
        assert.equal(failed.status, 400);
        assert.equal((await failed.json()).code, item.code);
    }
});

test('M4 通用植入计划 HTTP：计划种类与素材引用必须一致', async () => {
    const mismatch = await post('/api/resource-processing/ad-insertion', {
        candidateId: randomUUID(), assetSetId: randomUUID(), planKind: 'DISCLAIMER_INSERT',
        targetDirectory: '', maxDepth: 1, selection: 'ALL', conflictPolicy: 'SKIP',
    }, { 'Idempotency-Key': `mismatch-${randomUUID()}` });
    assert.equal(mismatch.status, 400);
    assert.equal((await mismatch.json()).code, 'PLAN_KIND_MISMATCH');

    const unknownKind = await post('/api/resource-processing/ad-insertion', {
        candidateId: randomUUID(), assetSetId: randomUUID(), planKind: 'UNKNOWN',
        targetDirectory: '', maxDepth: 1, selection: 'ALL', conflictPolicy: 'SKIP',
    }, { 'Idempotency-Key': `unknown-${randomUUID()}` });
    assert.equal(unknownKind.status, 400);
    assert.equal((await unknownKind.json()).code, 'PLAN_KIND_INVALID');
});
