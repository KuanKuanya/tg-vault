import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Pool } from 'pg';
import sharp from 'sharp';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import { adoptImageAnalysis, listImageAnalyses, listImageUsages } from './imageAssetService.js';
import { ingestImages } from './imageIngestService.js';
import { createCollectionTask, runCollectionTaskWithItems } from './collectionScheduler.js';

/**
 * M6 图片入库数据库集成验收（隔离 PostgreSQL 16）。
 *
 * 覆盖：受控文件入库 → 物理内容按 sha256 只存一份 → 两个来源各有一条 usage 且授权/审核互不影响
 * → 视觉分析登记 pending 且可被 M6 既有读取接口看到 → 重复入库幂等 → 唯一约束真实生效。
 */

function sha256Of(buffer: Buffer): string {
    return createHash('sha256').update(buffer).digest('hex');
}

async function createSource(database: Pool, name: string): Promise<string> {
    const result = await database.query<{ id: string }>(
        `INSERT INTO resource_sources (kind, name, enabled) VALUES ('manual', $1, true) RETURNING id`, [name]);
    return String(result.rows[0].id);
}

/** 把字节写进上传目录并在 files 表登记（受控副本）。 */
async function registerControlledFile(
    database: Pool,
    uploadDir: string,
    name: string,
    bytes: Buffer,
    mimeType = 'image/png',
): Promise<string> {
    const storedName = `${randomUUID()}-${name}`;
    const absolutePath = path.join(uploadDir, storedName);
    await writeFile(absolutePath, bytes);
    const result = await database.query<{ id: string }>(
        `INSERT INTO files (name, stored_name, type, mime_type, size, path)
         VALUES ($1, $2, 'image', $3, $4, $5) RETURNING id`,
        [name, storedName, mimeType, bytes.length, absolutePath]);
    return String(result.rows[0].id);
}

test('M6 图片入库：受控副本入库 → 三层登记 → 幂等 → 多来源独立', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabase(async database => {
        const uploadDir = await mkdtemp(path.join(os.tmpdir(), 'tgvault-m6-image-ingest-'));
        try {
            const sourceA = await createSource(database, '图片入库来源 A');
            const sourceB = await createSource(database, '图片入库来源 B');

            const bytes = await sharp({
                create: { width: 48, height: 36, channels: 3, background: { r: 200, g: 40, b: 90 } },
            }).png().toBuffer();
            const fileId = await registerControlledFile(database, uploadDir, 'cover.png', bytes);
            const sha = sha256Of(bytes);

            // --- 1) 首次入库：三层都要有记录 ---------------------------------
            const first = await ingestImages({
                db: database,
                sourceId: sourceA,
                uploadDir,
                media: [{ ref: fileId, role: 'cover', kind: 'image' }],
            });
            assert.equal(first.failures.length, 0, JSON.stringify(first.failures));
            assert.equal(first.items.length, 1);
            assert.equal(first.summary.registered, 1);
            assert.equal(first.summary.usagesCreated, 1);
            assert.equal(first.summary.analysesCreated, 1);
            assert.equal(first.items[0].sha256, sha);
            assert.equal(first.items[0].imageRole, 'COVER');
            assert.equal(first.items[0].reviewState, 'pending');
            assert.ok(first.items[0].analysisId);

            const blobs = await database.query<{ count: number; file_id: string | null; relative_path: string | null }>(
                `SELECT (SELECT count(*)::int FROM resource_image_blobs) AS count,
                        (SELECT file_id::text FROM resource_image_blobs LIMIT 1) AS file_id,
                        (SELECT relative_path FROM resource_image_blobs LIMIT 1) AS relative_path`);
            assert.equal(Number(blobs.rows[0].count), 1);
            assert.equal(blobs.rows[0].file_id, fileId, '物理内容必须绑定受控文件');
            assert.ok(blobs.rows[0].relative_path);

            const usageA = await database.query<{
                id: string; review_state: string; authorization_scope: Record<string, unknown>;
                media_ref: string | null; image_role: string; origin: string;
            }>('SELECT id, review_state, authorization_scope, media_ref, image_role, origin FROM resource_image_usages');
            assert.equal(usageA.rows.length, 1);
            assert.equal(usageA.rows[0].review_state, 'pending');
            assert.deepEqual(usageA.rows[0].authorization_scope, {});
            assert.equal(usageA.rows[0].media_ref, fileId);
            assert.equal(usageA.rows[0].image_role, 'COVER');
            assert.equal(usageA.rows[0].origin, 'manual', 'origin 必须取来源类型语义');

            // --- 2) 视觉分析：pending，且能被 M6 既有读取接口看到 --------------
            const analyses = await listImageAnalyses(database, { imageId: first.items[0].imageId });
            assert.equal(analyses.length, 1);
            assert.equal(analyses[0].state, 'pending');
            assert.match(analyses[0].inputHash, /^[0-9a-f]{64}$/);
            assert.match(analyses[0].reuseScopeHash, /^[0-9a-f]{64}$/);
            assert.equal(analyses[0].model, 'qwen2.5-vl:7b');
            assert.equal(analyses[0].promptVersion, 'ai-prompt-v1');
            assert.equal(analyses[0].schemaVersion, 'ai-schema-v1');
            assert.equal(analyses[0].taxonomyVersion, 'image-taxonomy-v1');

            // --- 3) 重复入库：幂等 ------------------------------------------
            const second = await ingestImages({
                db: database,
                sourceId: sourceA,
                uploadDir,
                media: [{ ref: fileId, role: 'cover', kind: 'image' }],
            });
            assert.equal(second.failures.length, 0);
            assert.equal(second.summary.usagesCreated, 0);
            assert.equal(second.summary.usagesReused, 1);
            assert.equal(second.items[0].reused, true);
            const usageCount = await database.query<{ count: number }>(
                'SELECT count(*)::int AS count FROM resource_image_usages');
            assert.equal(Number(usageCount.rows[0].count), 1, '重复入库不得产生第二条 usage');
            const analysisCount = await database.query<{ count: number }>(
                'SELECT count(*)::int AS count FROM resource_image_analyses');
            assert.equal(Number(analysisCount.rows[0].count), 1, '重复入库不得产生第二条分析');

            // --- 4) 另一个来源：各自一条 usage，授权与审核互不影响 ----------
            const third = await ingestImages({
                db: database,
                sourceId: sourceB,
                uploadDir,
                authorizationScope: { publicDisplay: true },
                media: [{ ref: fileId, role: 'gallery', kind: 'image' }],
            });
            assert.equal(third.failures.length, 0);
            assert.equal(third.summary.usagesCreated, 1);
            assert.equal(third.summary.registered, 1);

            const blobCount = await database.query<{ count: number }>(
                'SELECT count(*)::int AS count FROM resource_image_blobs');
            assert.equal(Number(blobCount.rows[0].count), 1, '相同内容跨来源只存一份物理内容');

            const usages = await listImageUsages(database, { imageId: first.items[0].imageId, limit: 10 });
            assert.equal(usages.total, 2);
            const usageForA = usages.items.find(item => item.sourceId === sourceA);
            const usageForB = usages.items.find(item => item.sourceId === sourceB);
            assert.ok(usageForA && usageForB);
            assert.equal(usageForA.imageId, usageForB.imageId);
            assert.equal(usageForA.reviewState, 'pending');
            assert.equal(usageForB.reviewState, 'pending');
            assert.deepEqual(usageForA.authorizationScope, {});
            assert.deepEqual(usageForB.authorizationScope, { publicDisplay: true });

            // 授权范围不同 → 复用范围摘要不同 → 各自一条分析记录
            const analysesAfter = await listImageAnalyses(database, { imageId: first.items[0].imageId });
            assert.equal(analysesAfter.length, 2);
            assert.equal(new Set(analysesAfter.map(item => item.reuseScopeHash)).size, 2);

            // --- 5) 审核一个来源不影响另一个来源 -------------------------------
            await database.query(
                `UPDATE resource_image_usages SET review_state = 'approved', updated_at = now() WHERE id = $1::uuid`,
                [usageForA.id]);
            const afterReview = await listImageUsages(database, { imageId: first.items[0].imageId, limit: 10 });
            assert.equal(afterReview.items.find(item => item.sourceId === sourceA)?.reviewState, 'approved');
            assert.equal(afterReview.items.find(item => item.sourceId === sourceB)?.reviewState, 'pending');

            // --- 6) 只有成功结果可以被既有 adopt 接口采纳 ----------------------
            // 入库登记的分析处于 pending（还没有推理结论），此时不允许采纳（P1-03）。
            const pendingAnalysisId = usageForA.approvedAnalysisId ?? analyses[0].id;
            await assert.rejects(
                () => adoptImageAnalysis(database, pendingAnalysisId, usageForA.id),
                (error: unknown) => (error as { code?: string }).code === 'IMAGE_ANALYSIS_NOT_ADOPTABLE',
            );
            await database.query(
                `UPDATE resource_image_analyses SET state = 'succeeded' WHERE id = $1::uuid`,
                [pendingAnalysisId],
            );
            const adopted = await adoptImageAnalysis(database, pendingAnalysisId, usageForA.id);
            assert.equal(adopted.id, usageForA.id);
            assert.equal(adopted.approvedAnalysisId, pendingAnalysisId);

            // --- 7) 唯一约束真实生效（并发兜底的数据库依据） -------------------
            await assert.rejects(
                () => database.query(
                    `INSERT INTO resource_image_usages (image_id, source_id, origin, image_role, media_ref)
                     VALUES ($1::uuid, $2::uuid, 'manual', 'GALLERY', $3)`,
                    [first.items[0].imageId, sourceA, fileId]),
                (error: unknown) => (error as { code?: string }).code === '23505',
            );

            // --- 8) 坏图隔离：非图片魔数与伪造扩展名都不入库 ------------------
            const zipBytes = Buffer.from('PK not-an-image', 'latin1');
            const badFileId = await registerControlledFile(database, uploadDir, 'fake.png', zipBytes, 'image/png');
            const bad = await ingestImages({
                db: database,
                sourceId: sourceA,
                uploadDir,
                media: [{ ref: badFileId, role: 'cover', kind: 'image' }],
            });
            assert.equal(bad.items.length, 0);
            assert.equal(bad.failures.length, 1);
            assert.equal(bad.failures[0].code, 'IMAGE_FORMAT_UNSUPPORTED');
            const badUsage = await database.query<{ count: number }>(
                'SELECT count(*)::int AS count FROM resource_image_usages WHERE media_ref = $1', [badFileId]);
            assert.equal(Number(badUsage.rows[0].count), 0, '失败图片不得被登记成使用关系');

            // 上传目录内的相对路径同样受控；扩展名声明为 png 但真实内容是 zip → 伪造扩展名被拒。
            await writeFile(path.join(uploadDir, 'fake-name.png'), zipBytes);
            const fakeExtension = await ingestImages({
                db: database,
                sourceId: sourceA,
                uploadDir,
                media: [{ ref: 'fake-name.png', role: 'cover', kind: 'image' }],
            });
            assert.equal(fakeExtension.items.length, 0);
            assert.equal(fakeExtension.failures.length, 1);
            assert.equal(fakeExtension.failures[0].code, 'IMAGE_FORMAT_MISMATCH');
        } finally {
            await rm(uploadDir, { recursive: true, force: true });
        }
    });
});

test('M6 图片入库：采集任务收件后自动写入图片三层（生产触发点）', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabase(async database => {
        const uploadDir = await mkdtemp(path.join(os.tmpdir(), 'tgvault-m6-image-hook-'));
        const previousUploadDirectory = process.env.UPLOAD_DIR;
        process.env.UPLOAD_DIR = uploadDir;
        try {
            const sourceId = await createSource(database, '采集图片来源');
            const bytes = await sharp({
                create: { width: 24, height: 24, channels: 3, background: { r: 5, g: 90, b: 160 } },
            }).png().toBuffer();
            const fileId = await registerControlledFile(database, uploadDir, 'hook.png', bytes);

            const { task } = await createCollectionTask(database, {
                sourceId,
                taskKind: 'manual',
                idempotencyKey: `m6-image-hook-${randomUUID()}`,
            });
            const result = await runCollectionTaskWithItems(database, task.id, [{
                externalKey: `manual:image-hook-${randomUUID()}`,
                contentType: 'post',
                title: '带图片的采集条目',
                payload: {},
                mediaRefs: [{ ref: fileId, role: 'cover', kind: 'image' }],
                capturedAt: new Date().toISOString(),
            }], null);

            assert.equal(result.task.state, 'succeeded');
            assert.equal(result.ingest.imagesIngested, 1);
            assert.equal(result.ingest.imagesFailed, 0);

            const blobs = await database.query<{ count: number }>(
                'SELECT count(*)::int AS count FROM resource_image_blobs');
            assert.equal(Number(blobs.rows[0].count), 1, '采集后处理必须写入物理内容');
            const usages = await database.query<{ count: number; origin: string; review_state: string }>(
                'SELECT count(*)::int AS count, min(origin) AS origin, min(review_state) AS review_state FROM resource_image_usages');
            assert.equal(Number(usages.rows[0].count), 1, '采集后处理必须写入使用关系');
            assert.equal(usages.rows[0].origin, 'manual');
            assert.equal(usages.rows[0].review_state, 'pending');
            const analyses = await database.query<{ count: number; state: string }>(
                'SELECT count(*)::int AS count, min(state) AS state FROM resource_image_analyses');
            assert.equal(Number(analyses.rows[0].count), 1, '采集后处理必须登记视觉分析');
            assert.equal(analyses.rows[0].state, 'pending');

            // 原始修订必须被使用关系引用，保证可追溯。
            const traced = await database.query<{ count: number }>(
                `SELECT count(*)::int AS count FROM resource_image_usages u
                   JOIN resource_raw_revisions r ON r.id = u.source_revision_id`);
            assert.equal(Number(traced.rows[0].count), 1);
        } finally {
            if (previousUploadDirectory === undefined) delete process.env.UPLOAD_DIR;
            else process.env.UPLOAD_DIR = previousUploadDirectory;
            await rm(uploadDir, { recursive: true, force: true });
        }
    });
});
