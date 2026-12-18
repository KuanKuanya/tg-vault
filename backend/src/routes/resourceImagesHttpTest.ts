import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import pg from 'pg';
import test, { after, before } from 'node:test';
import { migrateDatabase } from '../db/migrations.js';
import sharp from 'sharp';

/**
 * M6 图片管理 HTTP 验收（隔离 PostgreSQL 16）。
 *
 * 覆盖：鉴权与无缓存响应头、按 usage 审核、公开预览签发/撤销、
 * 图集创建与清单读取、重复聚类列表与稳定错误码。
 */

const baseDatabaseUrl = process.env.DATABASE_URL;
if (!baseDatabaseUrl) throw new Error('DATABASE_URL must point to the disposable PostgreSQL 16 test service');
const parsedBaseDatabaseUrl = new URL(baseDatabaseUrl);
if (parsedBaseDatabaseUrl.hostname !== '127.0.0.1') {
    throw new Error('HTTP test database must be a local PostgreSQL 16 service');
}

const adminPool = new pg.Pool({ connectionString: baseDatabaseUrl });
const testDatabaseName = `tgvault_m6_images_http_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
const testDatabaseUrl = new URL(baseDatabaseUrl);
testDatabaseUrl.pathname = `/${testDatabaseName}`;
let applicationPool: pg.Pool | undefined;
let server: ReturnType<ReturnType<typeof express>['listen']> | undefined;
let secretDirectory = '';
let baseUrl = '';
let authorization = '';

let sourceId = '';
let candidateId = '';
let editionId = '';
let blobId = '';
let usageId = '';
let pendingUsageId = '';

function sha256Of(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex');
}

before(async () => {
    const version = Number((await adminPool.query('SHOW server_version_num')).rows[0].server_version_num);
    if (Math.floor(version / 10_000) !== 16) throw new Error('HTTP test service must run PostgreSQL 16');
    await adminPool.query(`CREATE DATABASE "${testDatabaseName}" TEMPLATE template0`);
    const bootstrapPool = new pg.Pool({ connectionString: testDatabaseUrl.toString() });
    await migrateDatabase(bootstrapPool, { replay: true });
    await bootstrapPool.end();

    process.env.DATABASE_URL = testDatabaseUrl.toString();
    process.env.SESSION_SECRET = 'm6-images-http-session-secret-0123456789ab';
    process.env.STORAGE_CREDENTIALS_SECRET = 'm6-images-http-credentials-secret-0123456789';
    secretDirectory = await mkdtemp(path.join(os.tmpdir(), 'tgvault-m6-images-http-'));
    process.env.TG_VAULT_SECRET_DIR = secretDirectory;

    const [{ default: resourceImagesRouter }, { pool }, { createInitialAdminCredentials },
        { hashWebSessionToken }] = await Promise.all([
        import('./resourceImages.js'),
        import('../db/index.js'),
        import('../utils/authSettings.js'),
        import('../services/webSessionStore.js'),
    ]);
    applicationPool = pool;
    await createInitialAdminCredentials('m6-images-http-password');
    const token = `m6-images-http-token-${randomUUID()}`;
    authorization = `Bearer ${token}`;
    await pool.query(`INSERT INTO web_sessions (token_hash, expires_at) VALUES ($1, NOW() + INTERVAL '1 hour')`,
        [hashWebSessionToken(token)]);

    // 夹具：来源 → 候选 → 发行版本 → 物理内容 → 使用关系。
    const source = await pool.query<{ id: string }>(
        `INSERT INTO resource_sources (kind, name, enabled) VALUES ('manual', '图片来源', true) RETURNING id`);
    sourceId = String(source.rows[0].id);
    const candidate = await pool.query<{ id: string }>(
        `INSERT INTO resource_candidates (source_id, external_key, title)
         VALUES ($1::uuid, 'cand-1', '图集候选') RETURNING id`, [sourceId]);
    candidateId = String(candidate.rows[0].id);
    const master = await pool.query<{ id: string }>(
        `INSERT INTO resource_masters (master_key, title, normalized_title, resource_type)
         VALUES ('m6-images-master', '图集作品', '图集作品', 'image') RETURNING id`);
    const edition = await pool.query<{ id: string }>(
        `INSERT INTO resource_editions (master_id, edition_key, label, media_kind)
         VALUES ($1::uuid, 'default', '图集作品', 'IMAGE_GALLERY') RETURNING id`, [master.rows[0].id]);
    editionId = String(edition.rows[0].id);
    const blob = await pool.query<{ id: string }>(
        `INSERT INTO resource_image_blobs
            (sha256, width, height, format, mime_type, size_bytes, phash, phash_version, preprocess_version)
         VALUES ($1, 800, 600, 'png', 'image/png', 2048, 'ffffffff00000000', 'phash-dct-v1', 'image-preprocess-v1')
         RETURNING id`, [sha256Of('m6-image')]);
    blobId = String(blob.rows[0].id);
    const usage = await pool.query<{ id: string }>(
        `INSERT INTO resource_image_usages
            (image_id, source_id, candidate_id, edition_id, origin, image_role, sort_order, authorization_scope)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'manual', 'GALLERY', 0, '{"publicDisplay": true}'::jsonb)
         RETURNING id`, [blobId, sourceId, candidateId, editionId]);
    usageId = String(usage.rows[0].id);
    const pending = await pool.query<{ id: string }>(
        `INSERT INTO resource_image_usages
            (image_id, source_id, candidate_id, origin, image_role, authorization_scope)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'manual', 'GALLERY', '{"publicDisplay": true}'::jsonb)
         RETURNING id`, [blobId, sourceId, candidateId]);
    pendingUsageId = String(pending.rows[0].id);

    const app = express();
    app.use(express.json());
    app.use('/api/resource-images', resourceImagesRouter);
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

function post(pathname: string, body: unknown) {
    return fetch(`${baseUrl}${pathname}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: authorization },
        body: JSON.stringify(body),
    });
}

function del(pathname: string, body: unknown) {
    return fetch(`${baseUrl}${pathname}`, {
        method: 'DELETE', headers: { 'Content-Type': 'application/json', Authorization: authorization },
        body: JSON.stringify(body),
    });
}

function get(pathname: string) {
    return fetch(`${baseUrl}${pathname}`, { headers: { Authorization: authorization } });
}

test('M6 图片 HTTP：鉴权、列表与错误码信封', async () => {
    const unauthorized = await fetch(`${baseUrl}/api/resource-images/usages`);
    assert.equal(unauthorized.status, 401);

    const blobs = await get('/api/resource-images/blobs');
    assert.equal(blobs.status, 200);
    assert.equal(blobs.headers.get('cache-control'), 'no-store');
    const blobItems = (await blobs.json()).items as Array<Record<string, unknown>>;
    assert.equal(blobItems.length, 1);
    assert.equal(blobItems[0].id, blobId);

    const blobDetail = await get(`/api/resource-images/blobs/${blobId}`);
    assert.equal(blobDetail.status, 200);
    const blobPayload = await blobDetail.json();
    assert.equal(blobPayload.blob.id, blobId);
    assert.equal((blobPayload.usages as unknown[]).length, 2);

    const missingBlob = await get(`/api/resource-images/blobs/${randomUUID()}`);
    assert.equal(missingBlob.status, 404);
    assert.equal((await missingBlob.json()).code, 'IMAGE_BLOB_NOT_FOUND');

    const usages = await get('/api/resource-images/usages');
    assert.equal(usages.status, 200);
    const usagePayload = await usages.json();
    assert.equal(usagePayload.total, 2);

    const usageDetail = await get(`/api/resource-images/usages/${usageId}`);
    assert.equal(usageDetail.status, 200);
    const usageView = (await usageDetail.json()).usage as Record<string, unknown>;
    assert.equal(usageView.blobId, blobId);
    assert.equal(usageView.sourceKind, 'manual');

    const missingUsage = await get(`/api/resource-images/usages/${randomUUID()}`);
    assert.equal(missingUsage.status, 404);
    assert.equal((await missingUsage.json()).code, 'IMAGE_USAGE_NOT_FOUND');
});

test('M6 图片 HTTP：按 usage 审核、公开预览签发与撤销', async () => {
    const invalidReview = await post(`/api/resource-images/usages/${usageId}/review`, {
        reviewState: 'unknown-state', reason: '非法状态',
    });
    assert.equal(invalidReview.status, 400);
    assert.equal((await invalidReview.json()).code, 'IMAGE_REVIEW_STATE_INVALID');

    const earlyPreview = await post(`/api/resource-images/usages/${pendingUsageId}/preview`, {
        variant: 'thumbnail', maxEdge: 512,
    });
    assert.equal(earlyPreview.status, 409);
    assert.equal((await earlyPreview.json()).code, 'IMAGE_USAGE_NOT_APPROVED');

    const approved = await post(`/api/resource-images/usages/${usageId}/review`, {
        reviewState: 'approved', reason: '审核通过',
    });
    assert.equal(approved.status, 200);
    assert.equal((await approved.json()).usage.reviewState, 'approved');

    const preview = await post(`/api/resource-images/usages/${usageId}/preview`, {
        variant: 'thumbnail', maxEdge: 512,
    });
    assert.equal(preview.status, 201);
    const previewView = (await preview.json()).preview as Record<string, unknown>;
    assert.match(String(previewView.publicToken), /^resource_[0-9a-f]{24}$/);
    assert.equal(previewView.url, `/thumbnails/${previewView.publicToken}`);
    assert.equal(previewView.state, 'active');

    const revoked = await del(`/api/resource-images/previews/${previewView.id}`, { reason: '投诉下架' });
    assert.equal(revoked.status, 200);
    assert.equal((await revoked.json()).preview.state, 'revoked');

    const missingPreview = await del(`/api/resource-images/previews/${randomUUID()}`, { reason: 'x' });
    assert.equal(missingPreview.status, 404);
    assert.equal((await missingPreview.json()).code, 'IMAGE_PREVIEW_NOT_FOUND');
});

test('M6 图片 HTTP：封面选择与图集清单', async () => {
    const pendingCover = await post(`/api/resource-images/usages/${pendingUsageId}/cover`, { editionId });
    assert.equal(pendingCover.status, 409);
    assert.equal((await pendingCover.json()).code, 'IMAGE_USAGE_NOT_APPROVED');

    const cover = await post(`/api/resource-images/usages/${usageId}/cover`, { editionId });
    assert.equal(cover.status, 200);
    assert.equal((await cover.json()).usage.imageRole, 'COVER');

    const gallery = await post('/api/resource-images/galleries', {
        editionId, groupKey: 'gallery', usageIds: [usageId],
    });
    assert.equal(gallery.status, 201);
    const galleryPayload = await gallery.json();
    const assetSetId = String(galleryPayload.assetSetId);
    const manifest = galleryPayload.manifest as Record<string, unknown>;
    assert.equal(manifest.contentKind, 'IMAGE_GALLERY');
    assert.match(String(manifest.contentFingerprint), /^sha256:[0-9a-f]{64}$/);
    const entries = manifest.entries as Array<Record<string, unknown>>;
    assert.equal(entries.length, 1);
    assert.equal(entries[0].usageId, usageId);
    assert.match(String(entries[0].relativePath), /^images\/gallery\//);

    const manifestResponse = await get(`/api/resource-images/galleries/${assetSetId}/manifest`);
    assert.equal(manifestResponse.status, 200);
    const manifestPayload = (await manifestResponse.json()).manifest as Record<string, unknown>;
    assert.equal(manifestPayload.assetSetId, assetSetId);

    const missingManifest = await get(`/api/resource-images/galleries/${randomUUID()}/manifest`);
    assert.equal(missingManifest.status, 404);
    assert.equal((await missingManifest.json()).code, 'ASSET_SET_NOT_FOUND');

    const invalidGallery = await post('/api/resource-images/galleries', { editionId, groupKey: 'x', usageIds: [] });
    assert.equal(invalidGallery.status, 400);
    assert.equal((await invalidGallery.json()).code, 'INVALID_INPUT');
});

test('M6 图片 HTTP：识别结果与重复聚类列表', async () => {
    const analyses = await get('/api/resource-images/analyses');
    assert.equal(analyses.status, 200);
    assert.deepEqual((await analyses.json()).items, []);

    const duplicates = await get('/api/resource-images/duplicates');
    assert.equal(duplicates.status, 200);
    assert.deepEqual((await duplicates.json()).items, []);
});

test('M6 图片 HTTP：图片入库入口登记三层并保持幂等', async () => {
    const uploadDirectory = await mkdtemp(path.join(os.tmpdir(), 'tgvault-m6-images-http-upload-'));
    const previousUploadDirectory = process.env.UPLOAD_DIR;
    process.env.UPLOAD_DIR = uploadDirectory;
    try {
        const bytes = await sharp({
            create: { width: 32, height: 32, channels: 3, background: { r: 10, g: 20, b: 30 } },
        }).png().toBuffer();
        const storedName = `${randomUUID()}-ingest.png`;
        const absolutePath = path.join(uploadDirectory, storedName);
        await writeFile(absolutePath, bytes);
        const file = await applicationPool!.query<{ id: string }>(
            `INSERT INTO files (name, stored_name, type, mime_type, size, path)
             VALUES ('ingest.png', $1, 'image', 'image/png', $2, $3) RETURNING id`,
            [storedName, bytes.length, absolutePath]);
        const fileId = String(file.rows[0].id);

        // 缺少媒体引用 → 明确失败，不静默成功。
        const emptyMedia = await post('/api/resource-images/ingest', { sourceId, mediaRefs: [] });
        assert.equal(emptyMedia.status, 400);
        assert.equal((await emptyMedia.json()).code, 'INVALID_INPUT');

        // 非法来源 ID → 明确失败。
        const invalidSource = await post('/api/resource-images/ingest', {
            sourceId: 'not-a-uuid', mediaRefs: [fileId],
        });
        assert.equal(invalidSource.status, 400);
        assert.equal((await invalidSource.json()).code, 'INVALID_INPUT');

        // 正常入库：物理内容 + 使用关系 + 待处理视觉分析。
        const ingested = await post('/api/resource-images/ingest', {
            sourceId, mediaRefs: [{ ref: fileId, role: 'cover', kind: 'image' }],
        });
        assert.equal(ingested.status, 200);
        const payload = await ingested.json() as {
            summary: Record<string, number>;
            items: Array<Record<string, unknown>>;
            failures: unknown[];
        };
        assert.equal(payload.failures.length, 0);
        assert.equal(payload.summary.registered, 1);
        assert.equal(payload.summary.usagesCreated, 1);
        assert.equal(payload.summary.analysesCreated, 1);
        assert.equal(payload.items.length, 1);
        assert.equal(payload.items[0].imageRole, 'COVER');
        assert.equal(payload.items[0].reviewState, 'pending');
        assert.ok(payload.items[0].analysisId);
        const usageId = String(payload.items[0].usageId);
        const imageId = String(payload.items[0].imageId);

        // 幂等：重复入库复用同一条使用关系。
        const again = await post('/api/resource-images/ingest', {
            sourceId, mediaRefs: [{ ref: fileId, role: 'cover', kind: 'image' }],
        });
        assert.equal(again.status, 200);
        const againPayload = await again.json() as { summary: Record<string, number>; items: Array<Record<string, unknown>> };
        assert.equal(againPayload.summary.usagesCreated, 0);
        assert.equal(againPayload.summary.usagesReused, 1);
        assert.equal(againPayload.items[0].usageId, usageId);

        // 入库结果可以被既有接口读出。
        const usageDetail = await get(`/api/resource-images/usages/${usageId}`);
        assert.equal(usageDetail.status, 200);
        assert.equal((await usageDetail.json()).usage.imageId, imageId);

        const analysisList = await get(`/api/resource-images/analyses?imageId=${imageId}`);
        assert.equal(analysisList.status, 200);
        const analysisItems = (await analysisList.json()).items as Array<Record<string, unknown>>;
        assert.equal(analysisItems.length, 1);
        assert.equal(analysisItems[0].state, 'pending');
    } finally {
        if (previousUploadDirectory === undefined) delete process.env.UPLOAD_DIR;
        else process.env.UPLOAD_DIR = previousUploadDirectory;
        await rm(uploadDirectory, { recursive: true, force: true });
    }
});
