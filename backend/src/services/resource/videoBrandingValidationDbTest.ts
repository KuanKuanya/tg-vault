import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import type { Pool } from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import type { VideoCommandRunner } from '../media/videoComposer.js';
import { confirmPersistedAdScan, createPersistedAdScan } from './adScanPersistenceService.js';
import { assertBrandedValidationPassed } from './brandedValidationGate.js';
import { createResourceDistributionPlan } from './distributionPlanService.js';
import { importLocalAssetBatch } from './localAssetImport.js';
import { buildManifest } from './manifestService.js';
import { enqueueVideoBranding, getVideoBranding } from './videoBranding.js';
import { processOneVideoBranding } from './videoBrandingWorker.js';

/**
 * P1-02 视频成品校验：视频加工完成后必须真的能建分发计划。
 *
 * 主用例全部走「模拟转码器」，**不依赖 ffmpeg**：断言的是落库事实（成品集状态、校验结论、
 * 清单一致性）与端到端结果（分发计划真的建出来），不是「加了校验函数」。
 * 真实 ffmpeg 用例由 `VIDEO_BRANDING_FFMPEG_TEST=true` 打开（与既有视频用例同一开关）。
 */

const execute = promisify(execFile);

/** 模拟转码器：不调用 ffmpeg，产出固定内容的成片。 */
const simulated: VideoCommandRunner = {
    async run({ executable, args }) {
        const path = args.at(-1)!;
        if (executable === 'ffmpeg') await writeFile(path, 'encoded');
        const duration = path.endsWith('source.mp4') ? 2 : path.endsWith('ad.mp4') ? 1 : 3;
        const stdout = JSON.stringify({ format: { duration }, streams: [
            { codec_type: 'video', width: 320, height: 180, avg_frame_rate: '24/1' }, { codec_type: 'audio' },
        ] });
        return { exitCode: 0, stdout, stderr: '' };
    },
};

async function fixture(db: Pool, uploadDir: string, real: boolean) {
    const { rows: [candidate] } = await db.query<{ id: string }>(`WITH source AS (
        INSERT INTO resource_sources (kind, name) VALUES ('test', 'video') RETURNING id
    ) INSERT INTO resource_candidates (source_id, external_key, title, status)
        SELECT id, 'video-validation-test', 'video validation test', 'approved' FROM source RETURNING id`);
    const candidateId = candidate.id;
    async function register(name: string, purpose: 'CONTENT' | 'AD_INSERT') {
        const path = join(uploadDir, name);
        if (real) {
            const color = purpose === 'CONTENT' ? 'blue:s=320x180:r=24:d=2' : 'red:s=320x180:r=24:d=1';
            await execute('ffmpeg', ['-nostdin', '-loglevel', 'error', '-n', '-f', 'lavfi', '-i', `color=c=${color}`,
                '-c:v', 'libx264', path], { windowsHide: true, timeout: 15_000 });
        } else await writeFile(path, name);
        const { rows: [file] } = await db.query<{ id: string }>(`INSERT INTO files (name, stored_name, type, mime_type, size, path)
            VALUES ($1, $1, 'video', 'video/mp4', $2, $3) RETURNING id`, [name, (await stat(path)).size, path]);
        return importLocalAssetBatch({ candidateId, purpose, files: [{ fileId: file.id }] }, db, { uploadDir });
    }
    const input = await register('movie.mp4', 'CONTENT');
    const ad = await register('clip.mp4', 'AD_INSERT');
    const scan = await createPersistedAdScan({ assetSetId: input.assetSetId, policySnapshot: {
        allowlist: [], rules: [{ id: 'unused', mode: 'exact', value: 'missing.txt' }], allowedExtensions: [], maxDepth: 1,
    } }, db);
    const cleaned = await confirmPersistedAdScan({ taskId: scan.processingTaskId, scanVersion: scan.scanVersion,
        selectedAssetIds: [], action: 'KEEP_ALL' }, db);
    const request = { candidateId, assetSetId: cleaned.outputAssetSetId, adAssetId: ad.files[0].assetId, insertAtSeconds: 1 };
    return { db, request, uploadDir, options: { uploadDir, commandRunner: real ? undefined : simulated } };
}

async function withVideo(operation: (data: Awaited<ReturnType<typeof fixture>>) => Promise<void>, real = false) {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'video-branding-validation-test-')));
    try {
        await withScratchDatabase(async db => operation(await fixture(db, directory, real)), { lockTimeoutMs: 5000 });
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

async function storageAccount(db: Pool) {
    return String((await db.query<{ id: string }>(`INSERT INTO storage_accounts (type, name, config, is_active)
        VALUES ('baidu', $1, '{}'::jsonb, true) RETURNING id`, [`video-target-${randomBytes(6).toString('hex')}`])).rows[0].id);
}

async function verifyDistributionPlan(real: boolean) {
    await withVideo(async ({ db, request, options }) => {
        const { processingTaskId } = await enqueueVideoBranding(request, db);
        assert.equal(await processOneVideoBranding(db, options), 'ready');
        const receipt = await getVideoBranding(processingTaskId, db);
        assert.equal(receipt.state, 'READY');
        const brandedId = String(receipt.outputAssetSetId);

        // 成品资产集：BRANDED / READY / 当前版本 / VIDEO / 校验通过。
        const sets = await db.query<{
            kind: string; status: string; is_current: boolean; content_kind: string; validation_state: string;
            validation_summary: { failureCodes?: string[]; totalItems?: number; adItems?: number };
            validated_at: Date | null; manifest_version: number; content_fingerprint: string;
        }>(`SELECT kind, status, is_current, content_kind, validation_state, validation_summary, validated_at,
            manifest_version, content_fingerprint FROM resource_asset_sets WHERE id = $1`, [brandedId]);
        const set = sets.rows[0];
        assert.equal(set.kind, 'BRANDED');
        assert.equal(set.status, 'READY');
        assert.equal(set.is_current, true);
        assert.equal(set.content_kind, 'VIDEO');
        assert.equal(set.validation_state, 'PASSED');
        assert.ok(set.validated_at, '成品校验必须留下校验时间');
        assert.deepEqual(set.validation_summary.failureCodes, []);
        assert.equal(set.validation_summary.totalItems, 1);
        assert.equal(set.validation_summary.adItems, 1);

        // 落库清单必须与 buildManifest 一致（建计划时 readDistributionFiles 按同样口径核对）。
        const assets = await db.query<{
            relative_path: string; size_bytes: string; sha256: string; role: 'FILE' | 'COVER' | 'AD_INSERT' | 'DISCLAIMER';
        }>(
            `SELECT relative_path, size_bytes, sha256, role FROM resource_assets WHERE asset_set_id = $1 ORDER BY relative_path`,
            [brandedId]);
        assert.equal(assets.rows.length, 1);
        assert.equal(assets.rows[0].relative_path, 'movie.mp4');
        const manifest = buildManifest(assets.rows.map(asset => ({
            relativePath: asset.relative_path, sizeBytes: Number(asset.size_bytes), sha256: asset.sha256, role: asset.role,
        })));
        assert.equal(manifest.manifestVersion, set.manifest_version);
        assert.equal(manifest.contentFingerprint, set.content_fingerprint);

        await assert.doesNotReject(assertBrandedValidationPassed(brandedId, db));

        // 端到端：真的建出分发计划。
        const accountId = await storageAccount(db);
        const plan = await createResourceDistributionPlan({
            candidateId: request.candidateId, assetSetId: brandedId,
            idempotencyKey: `video-distribution-${randomBytes(6).toString('hex')}`,
            sourceRef: { provider: 'baidu', shareId: 'source-share' },
            targets: [{ provider: 'baidu', storageAccountId: accountId, targetFolder: '/video', transferMode: 'STAGED_TRANSFER' }],
        }, db);
        assert.equal(plan.state, 'QUEUED');
        assert.equal(plan.targets.length, 1);
        const stored = await db.query<{ count: number }>(
            `SELECT count(*)::int AS count FROM resource_distribution_plans WHERE id = $1`, [plan.planId]);
        assert.equal(stored.rows[0].count, 1);
        const tasks = await db.query<{ count: number }>(
            `SELECT count(*)::int AS count FROM transfer_tasks WHERE source_type = 'resource_distribution'`);
        assert.equal(tasks.rows[0].count, 1);
    }, real);
}

test('视频加工完成后成品校验通过并且真的能创建分发计划', () => verifyDistributionPlan(false));
if (process.env.VIDEO_BRANDING_FFMPEG_TEST === 'true') {
    test('真实转码后的视频成品同样通过校验并且能创建分发计划', () => verifyDistributionPlan(true));
}

test('视频成品校验未通过时任务明确失败、结论落库且不得进入分发', async () => {
    await withVideo(async ({ db, request, options }) => {
        // 故障注入：落库的成品清单指纹被改坏（清单与成片指纹不一致），成品校验必须不通过。
        await db.query(`CREATE OR REPLACE FUNCTION tamper_branded_asset() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
                UPDATE resource_assets SET sha256 = repeat('a', 64) WHERE id = NEW.id;
                RETURN NEW;
            END $$`);
        await db.query(`CREATE TRIGGER tamper_branded_asset_trg AFTER INSERT ON resource_assets
            FOR EACH ROW EXECUTE FUNCTION tamper_branded_asset()`);

        const { processingTaskId } = await enqueueVideoBranding(request, db);
        assert.equal(await processOneVideoBranding(db, options), 'failed');
        const receipt = await getVideoBranding(processingTaskId, db);
        assert.equal(receipt.state, 'FAILED');
        assert.equal(receipt.lastErrorCode, 'VIDEO_BRANDED_VALIDATION_FAILED');
        const brandedId = String(receipt.outputAssetSetId);
        assert.ok(brandedId, '失败的成品集必须留痕');

        // 失败结论与失败原因写回成品资产集行，成品不得标记为可用。
        const sets = await db.query<{
            status: string; is_current: boolean; validation_state: string;
            validation_summary: { failureCodes?: string[]; failures?: { code: string; path?: string }[] };
        }>(`SELECT status, is_current, validation_state, validation_summary FROM resource_asset_sets WHERE id = $1`, [brandedId]);
        assert.equal(sets.rows[0].status, 'FAILED');
        assert.equal(sets.rows[0].is_current, false);
        assert.equal(sets.rows[0].validation_state, 'FAILED');
        assert.ok(sets.rows[0].validation_summary.failureCodes?.includes('BRANDED_SHA256_MISMATCH'));
        assert.equal(sets.rows[0].validation_summary.failures?.[0]?.code, 'BRANDED_SHA256_MISMATCH');

        // 任务按稳定错误码失败（不吞掉失败）。
        const tasks = await db.query<{ status: string; error: string | null }>(
            `SELECT status, error FROM transfer_tasks WHERE source_type = 'resource_processing' AND kind = 'video_branding'`);
        assert.equal(tasks.rows[0].status, 'failed');
        assert.equal(tasks.rows[0].error, 'VIDEO_BRANDED_VALIDATION_FAILED');

        // 未通过的成品不得进入分发。
        await assert.rejects(assertBrandedValidationPassed(brandedId, db),
            (error: unknown) => (error as { code?: string }).code === 'BRANDED_VALIDATION_FAILED');
        const accountId = await storageAccount(db);
        await assert.rejects(createResourceDistributionPlan({
            candidateId: request.candidateId, assetSetId: brandedId,
            idempotencyKey: `video-blocked-${randomBytes(6).toString('hex')}`,
            sourceRef: { provider: 'baidu', shareId: 'source-share' },
            targets: [{ provider: 'baidu', storageAccountId: accountId, targetFolder: '/video', transferMode: 'STAGED_TRANSFER' }],
        }, db), (error: unknown) => (error as { code?: string }).code === 'ASSET_SET_NOT_READY');
        const plans = await db.query<{ count: number }>(`SELECT count(*)::int AS count FROM resource_distribution_plans`);
        assert.equal(plans.rows[0].count, 0);
    });
});
