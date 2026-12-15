import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import type { Pool } from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import { probeVideo, type VideoCommandRunner } from '../media/videoComposer.js';
import { confirmPersistedAdScan, createPersistedAdScan } from './adScanPersistenceService.js';
import { importLocalAssetBatch } from './localAssetImport.js';
import { cancelVideoBranding, enqueueVideoBranding, getVideoBranding } from './videoBranding.js';
import { processOneVideoBranding } from './videoBrandingWorker.js';

const execute = promisify(execFile);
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
        SELECT id, 'video-test', 'video test', 'approved' FROM source RETURNING id`);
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
    return { db, request, uploadDir, input, options: { uploadDir, commandRunner: real ? undefined : simulated } };
}

async function withVideo(operation: (data: Awaited<ReturnType<typeof fixture>>) => Promise<void>, real = false) {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'video-branding-test-')));
    try {
        await withScratchDatabase(async db => operation(await fixture(db, directory, real)), { lockTimeoutMs: 5000 });
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

async function verifyBranding(real: boolean) {
    await withVideo(async ({ db, request, options, input, uploadDir }) => {
        await assert.rejects(enqueueVideoBranding({ ...request, path: '/tmp/not-an-asset' }, db), { statusCode: 400 });
        await assert.rejects(enqueueVideoBranding({ ...request, assetSetId: input.assetSetId }, db), { code: 'INVALID_VIDEO_ASSETS' });
        const tasks = await Promise.all(Array.from({ length: 4 }, () => enqueueVideoBranding(request, db)));
        assert.equal(new Set(tasks.map(task => task.processingTaskId)).size, 1);
        await assert.rejects(enqueueVideoBranding({ ...request, insertAtSeconds: 0.5 }, db), { code: 'VIDEO_ALREADY_QUEUED' });
        const outcomes = await Promise.all([processOneVideoBranding(db, options), processOneVideoBranding(db, options)]);
        const receipt = await getVideoBranding(tasks[0].processingTaskId, db);
        assert.deepEqual(outcomes.sort(), ['idle', 'ready'], JSON.stringify(receipt));
        assert.equal(receipt.state, 'READY');
        assert.deepEqual(await enqueueVideoBranding(request, db), receipt);
        const result = await db.query(`SELECT aset.id, aset.kind, aset.version, aset.parent_set_id, asset.source_ref,
            item.after_sha256, indexed.path FROM resource_asset_sets aset JOIN resource_assets asset ON asset.asset_set_id = aset.id
            JOIN resource_processing_items item ON item.output_asset_id = asset.id JOIN files indexed ON indexed.id = asset.file_id
            WHERE aset.is_current AND aset.status = 'READY' AND item.action = 'REENCODE' AND item.status = 'SUCCEEDED'`);
        assert.equal(result.rowCount, 1);
        const output = result.rows[0];
        assert.equal(output.id, receipt.outputAssetSetId);
        assert.equal(output.kind, 'BRANDED');
        assert.equal(output.version, 4);
        assert.equal(output.parent_set_id, request.assetSetId);
        assert.equal(output.source_ref.adAssetId, request.adAssetId);
        assert.equal(output.after_sha256, createHash('sha256').update(await readFile(output.path)).digest('hex'));
        assert.equal((await readdir(uploadDir)).length, 3);
        assert.equal((await db.query(`SELECT id FROM resource_asset_sets WHERE status = 'READY' AND NOT is_current`)).rowCount, 3);
        if (real) {
            const probe = await probeVideo(output.path, { cwd: uploadDir });
            assert.ok(Math.abs(probe.durationSeconds - 3) < 0.15);
            assert.equal(probe.audioStreams, 1);
        }
    }, real);
}

test('video jobs deduplicate, register the branded file and keep the original asset chain', () => verifyBranding(false));
if (process.env.VIDEO_BRANDING_FFMPEG_TEST === 'true') {
    test('real FFmpeg worker ingests a two-second clip and registers a three-second branded MP4', () => verifyBranding(true));
}

test('cancellation and revoked approval fence out an in-flight video encoder and remove abandoned files', async () => {
    await withVideo(async ({ db, request, options, uploadDir }) => {
        const { processingTaskId } = await enqueueVideoBranding(request, db);
        const cancel: VideoCommandRunner = { async run(input) {
            if (input.executable === 'ffmpeg') await cancelVideoBranding(processingTaskId, db);
            return simulated.run(input);
        } };
        assert.equal(await processOneVideoBranding(db, { ...options, commandRunner: cancel }), 'lease_lost');
        assert.equal((await getVideoBranding(processingTaskId, db)).state, 'CANCELLED');
        assert.equal((await enqueueVideoBranding(request, db)).state, 'QUEUED');
        const revoke: VideoCommandRunner = { async run(input) {
            if (input.executable === 'ffmpeg') await db.query(`UPDATE resource_candidates SET status = 'reviewing'`);
            return simulated.run(input);
        } };
        assert.equal(await processOneVideoBranding(db, { ...options, commandRunner: revoke }), 'failed');
        assert.equal((await getVideoBranding(processingTaskId, db)).lastErrorCode, 'CANDIDATE_NOT_APPROVED');
        assert.deepEqual((await readdir(uploadDir)).sort(), ['clip.mp4', 'movie.mp4']);
        assert.equal((await db.query('SELECT id FROM files')).rowCount, 2);
    });
});

test('an expired video lease can be reclaimed; tampered input never reaches the encoder', async () => {
    await withVideo(async ({ db, request, options, uploadDir }) => {
        const { processingTaskId } = await enqueueVideoBranding(request, db);
        await db.query(`UPDATE resource_processing_jobs SET state = 'RUNNING' WHERE id = $1`, [processingTaskId]);
        await db.query(`UPDATE transfer_tasks SET status = 'running', lease_token = gen_random_uuid(),
            lease_expires_at = now() - interval '1 second' WHERE kind = 'video_branding'`);
        await writeFile(join(uploadDir, 'clip.mp4'), 'fake.mp4');
        assert.equal(await processOneVideoBranding(db, options), 'failed');
        assert.equal((await getVideoBranding(processingTaskId, db)).lastErrorCode, 'VIDEO_INPUT_CHANGED');
        await writeFile(join(uploadDir, 'clip.mp4'), 'clip.mp4');
        assert.equal((await enqueueVideoBranding(request, db)).state, 'QUEUED');
        assert.equal(await processOneVideoBranding(db, options), 'ready');
    });
});
