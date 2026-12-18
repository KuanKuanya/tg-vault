import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { Pool } from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import {
    adoptImageAnalysis,
    registerImageBlob,
    registerImageUsage,
    reviewImageUsage,
    setCoverUsage,
} from './imageAssetService.js';
import { buildGalleryAssetSet, getGalleryManifest } from './galleryService.js';
import { issuePublicPreview, assertPreviewPublic } from './imagePublicPreviewService.js';
import { freezeScope } from './takedownClosureService.js';

/**
 * M6 图片资产数据库集成验收（隔离 PostgreSQL 16）。
 *
 * 覆盖：同 sha256 只存一份 blob、多来源各自一条 usage、跨图分析不得采纳、
 * 按 usage 下架不影响同一 blob 的其它来源（OPS-16 核心）、图集清单与封面约束。
 */

function sha256Of(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex');
}

async function createSource(database: Pool, name: string): Promise<string> {
    const result = await database.query<{ id: string }>(
        `INSERT INTO resource_sources (kind, name, enabled) VALUES ('manual', $1, true) RETURNING id`, [name]);
    return String(result.rows[0].id);
}

async function createCandidate(database: Pool, sourceId: string, externalKey: string): Promise<string> {
    const result = await database.query<{ id: string }>(
        `INSERT INTO resource_candidates (source_id, external_key, title)
         VALUES ($1::uuid, $2, $3) RETURNING id`,
        [sourceId, externalKey, `候选 ${externalKey}`]);
    return String(result.rows[0].id);
}

async function createEdition(database: Pool, title: string): Promise<string> {
    const master = await database.query<{ id: string }>(
        `INSERT INTO resource_masters (master_key, title, normalized_title, resource_type)
         VALUES ($1, $2, $2, 'image') RETURNING id`,
        [`master:${sha256Of(title).slice(0, 12)}`, title]);
    const edition = await database.query<{ id: string }>(
        `INSERT INTO resource_editions (master_id, edition_key, label, media_kind)
         VALUES ($1::uuid, 'default', $2, 'IMAGE_GALLERY') RETURNING id`,
        [master.rows[0].id, title]);
    return String(edition.rows[0].id);
}

test('M6 图片：同内容只存一份 blob、多来源各自一条 usage、按 usage 下架互不影响', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabase(async database => {
        const sourceA = await createSource(database, '图片来源 A');
        const sourceB = await createSource(database, '图片来源 B');
        const candidateA = await createCandidate(database, sourceA, 'cand-a');
        const candidateB = await createCandidate(database, sourceB, 'cand-b');
        const editionId = await createEdition(database, '图集作品');

        // --- 1) 同一 sha256 两次登记 → 一个 blob、两条 usage -------------------
        const sha = sha256Of('shared-image-bytes');
        const blobA = await registerImageBlob(database, {
            sha256: sha,
            width: 800,
            height: 600,
            format: 'png',
            mimeType: 'image/png',
            sizeBytes: 2048,
            phash: 'ffffffff00000000',
            phashVersion: 'phash-dct-v1',
            preprocessVersion: 'image-preprocess-v1',
        });
        const blobB = await registerImageBlob(database, {
            sha256: sha,
            width: 800,
            height: 600,
            format: 'png',
            mimeType: 'image/png',
            sizeBytes: 2048,
        });
        assert.equal(blobA.id, blobB.id, '相同 sha256 必须复用同一物理内容');
        const blobCount = await database.query<{ count: number }>(
            'SELECT count(*)::int AS count FROM resource_image_blobs WHERE sha256 = $1', [sha]);
        assert.equal(Number(blobCount.rows[0].count), 1);

        const usageA = await registerImageUsage(database, {
            imageId: blobA.id,
            sourceId: sourceA,
            candidateId: candidateA,
            editionId,
            origin: 'manual',
            imageRole: 'COVER',
            authorizationScope: { publicDisplay: true },
        });
        const usageB = await registerImageUsage(database, {
            imageId: blobA.id,
            sourceId: sourceB,
            candidateId: candidateB,
            editionId,
            origin: 'manual',
            imageRole: 'GALLERY',
            sortOrder: 1,
            authorizationScope: { publicDisplay: true },
        });
        assert.notEqual(usageA.id, usageB.id);
        const usageCount = await database.query<{ count: number }>(
            'SELECT count(*)::int AS count FROM resource_image_usages WHERE image_id = $1::uuid', [blobA.id]);
        assert.equal(Number(usageCount.rows[0].count), 2);

        // --- 2) 跨图分析不得采纳 ---------------------------------------------
        const otherBlob = await registerImageBlob(database, {
            sha256: sha256Of('other-image-bytes'),
            width: 100,
            height: 100,
            format: 'png',
            mimeType: 'image/png',
            sizeBytes: 512,
        });
        const otherAnalysis = await database.query<{ id: string }>(
            `INSERT INTO resource_image_analyses
                (image_id, model, model_version, input_hash, reuse_scope_hash, prompt_version,
                    schema_version, taxonomy_version, state)
             VALUES ($1::uuid, 'test-model', 'v1', $2, $3, 'p1', 's1', 't1', 'succeeded') RETURNING id`,
            [otherBlob.id, sha256Of('input'), sha256Of('scope')]);
        await assert.rejects(
            () => adoptImageAnalysis(database, String(otherAnalysis.rows[0].id), usageA.id),
            (error: unknown) => (error as { code?: string }).code === 'IMAGE_ANALYSIS_MISMATCH',
        );
        await assert.rejects(
            () => reviewImageUsage(database, usageA.id, {
                reviewState: 'approved',
                analysisId: String(otherAnalysis.rows[0].id),
            }),
            (error: unknown) => (error as { code?: string }).code === 'IMAGE_ANALYSIS_MISMATCH',
        );

        const ownAnalysis = await database.query<{ id: string }>(
            `INSERT INTO resource_image_analyses
                (image_id, model, model_version, input_hash, reuse_scope_hash, prompt_version,
                    schema_version, taxonomy_version, state, quality_score)
             VALUES ($1::uuid, 'test-model', 'v1', $2, $3, 'p1', 's1', 't1', 'succeeded', 0.9) RETURNING id`,
            [blobA.id, sha256Of('input'), sha256Of('scope')]);
        await reviewImageUsage(database, usageA.id, {
            reviewState: 'approved',
            analysisId: String(ownAnalysis.rows[0].id),
        });
        await reviewImageUsage(database, usageB.id, { reviewState: 'approved' });

        // --- 3) 图集：清单、指纹与顺序 ---------------------------------------
        const gallery = await buildGalleryAssetSet(database, {
            editionId,
            groupKey: 'cover',
            usageIds: [usageA.id, usageB.id],
        });
        assert.ok(gallery.assetSetId);
        assert.equal(gallery.manifest.contentKind, 'IMAGE_GALLERY');
        assert.match(gallery.manifest.contentFingerprint, /^sha256:[0-9a-f]{64}$/);
        assert.equal(gallery.manifest.entries.length, 2);
        const paths = gallery.manifest.entries.map(entry => entry.relativePath);
        assert.deepEqual([...paths].sort(), paths, '清单必须按相对路径有序');
        assert.ok(paths.every(path => path.startsWith('images/cover/')));

        const assetSet = await database.query<{ content_kind: string; status: string; is_current: boolean }>(
            'SELECT content_kind, status, is_current FROM resource_asset_sets WHERE id = $1::uuid', [gallery.assetSetId]);
        assert.equal(assetSet.rows[0].content_kind, 'IMAGE_GALLERY');
        assert.equal(assetSet.rows[0].status, 'READY');
        assert.equal(assetSet.rows[0].is_current, true);

        const manifest = await getGalleryManifest(database, gallery.assetSetId);
        assert.equal(manifest.entries.length, 2);
        assert.ok(manifest.entries.every(entry => entry.usageId));

        // --- 4) 封面必须来自已审核通过的 usage --------------------------------
        const pendingUsage = await registerImageUsage(database, {
            imageId: otherBlob.id,
            sourceId: sourceA,
            candidateId: candidateA,
            origin: 'manual',
        });
        await assert.rejects(
            () => setCoverUsage(database, pendingUsage.id, { editionId }),
            (error: unknown) => (error as { code?: string }).code === 'IMAGE_USAGE_NOT_APPROVED',
        );
        const cover = await setCoverUsage(database, usageA.id, { editionId });
        assert.equal(cover.imageRole, 'COVER');

        // --- 5) OPS-16：下架来源 A 的 usage，来源 B 的预览仍然有效 ------------
        const previewA = await issuePublicPreview(database, { usageId: usageA.id, variant: 'thumbnail' });
        const previewB = await issuePublicPreview(database, { usageId: usageB.id, variant: 'thumbnail' });
        assert.match(previewA.publicToken, /^resource_[0-9a-f]{24}$/);
        assert.ok(await assertPreviewPublic(database, previewB.publicToken));

        await freezeScope({
            scopeType: 'image_usage',
            scopeId: usageA.id,
            reasonCode: 'COPYRIGHT_COMPLAINT',
            reason: '来源 A 收到投诉',
        }, database, { actor: 'test' });

        const usageAAfter = await database.query<{ review_state: string }>(
            'SELECT review_state FROM resource_image_usages WHERE id = $1::uuid', [usageA.id]);
        assert.equal(usageAAfter.rows[0].review_state, 'revoked');

        const previewAAfter = await database.query<{ state: string; authorized: boolean }>(
            'SELECT state, authorized FROM resource_image_public_previews WHERE id = $1::uuid', [previewA.id]);
        assert.equal(previewAAfter.rows[0].state, 'revoked');
        assert.equal(previewAAfter.rows[0].authorized, false);

        // 同一 blob 的另一来源 usage 必须原样保留（授权与审核互不覆盖）。
        const usageBAfter = await database.query<{ review_state: string }>(
            'SELECT review_state FROM resource_image_usages WHERE id = $1::uuid', [usageB.id]);
        assert.equal(usageBAfter.rows[0].review_state, 'approved');
        const previewBAfter = await database.query<{ state: string; authorized: boolean }>(
            'SELECT state, authorized FROM resource_image_public_previews WHERE id = $1::uuid', [previewB.id]);
        assert.equal(previewBAfter.rows[0].state, 'active');
        assert.equal(previewBAfter.rows[0].authorized, true);
        assert.ok(await assertPreviewPublic(database, previewB.publicToken));
        await assert.rejects(
            () => assertPreviewPublic(database, previewA.publicToken),
            (error: unknown) => (error as { code?: string }).code === 'IMAGE_PREVIEW_REVOKED',
        );

        // 物理内容本身不被删除（仍有其它来源引用）。
        const blobAfter = await database.query<{ count: number }>(
            'SELECT count(*)::int AS count FROM resource_image_blobs WHERE id = $1::uuid', [blobA.id]);
        assert.equal(Number(blobAfter.rows[0].count), 1);
    });
});
