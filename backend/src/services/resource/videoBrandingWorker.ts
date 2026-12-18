import { randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { Pool, PoolClient } from 'pg';
import { pool } from '../../db/index.js';
import { transaction } from '../../db/transaction.js';
import { VideoComposerError } from '../media/videoComposer.js';
import { invalidateStaleDistributionOutputs } from './distributionEligibility.js';
import { LocalAssetImportError } from './localAssetImportFile.js';
import { activeCompositions, lockVideoCandidate, VideoBrandingError, videoSnapshot, type VideoSnapshot } from './videoBranding.js';
import { renderVideo, type VideoOptions } from './videoBrandingFiles.js';
import { VIDEO_BRANDED_VALIDATION_FAILED, validateVideoBrandedOutput } from './videoBrandingValidation.js';

interface Job {
    id: string;
    transferId: string;
    snapshot: VideoSnapshot;
    attempts: number;
}

type Claim = Job & { token: string };
type Output = Awaited<ReturnType<typeof renderVideo>>;

const jobQuery = `FROM resource_processing_jobs job JOIN transfer_tasks task
    ON task.source_type = job.transfer_task_source_type AND task.id = job.transfer_task_id
    WHERE task.kind = 'video_branding' AND NOT task.cancel_requested`;

async function claimVideo(db: Pool): Promise<Claim | null> {
    return transaction(db, async client => {
        const { rows: [job] } = await client.query<Job>(`SELECT job.id, job.policy_snapshot AS snapshot,
            job.transfer_task_id AS "transferId", job.attempts ${jobQuery}
            AND ((job.state = 'QUEUED' AND task.status = 'pending')
                OR (job.state = 'RUNNING' AND task.lease_expires_at <= now()))
            ORDER BY job.updated_at, job.id LIMIT 1 FOR UPDATE OF job, task SKIP LOCKED`);
        if (!job) return null;
        const token = randomUUID();
        await client.query(`UPDATE resource_processing_jobs SET state = 'RUNNING', attempts = attempts + 1,
            updated_at = now() WHERE id = $1`, [job.id]);
        await client.query(`UPDATE transfer_tasks SET status = 'running', stage = 'encoding', started_at = now(),
            lease_token = $2, lease_expires_at = clock_timestamp() + interval '100 seconds',
            execution_generation = execution_generation + 1, snapshot_version = snapshot_version + 1
            WHERE source_type = 'resource_processing' AND id = $1`, [job.transferId, token]);
        return { ...job, token };
    });
}

async function lockClaim(client: PoolClient, claim: Claim) {
    const result = await client.query(`SELECT job.id ${jobQuery} AND job.id = $1 AND job.state = 'RUNNING'
        AND task.status = 'running' AND task.lease_token = $2 AND task.lease_expires_at > clock_timestamp()
        FOR UPDATE OF job, task`, [claim.id, claim.token]);
    if (!result.rowCount) throw new VideoBrandingError(409, 'LEASE_LOST');
}

async function validateInputs(client: PoolClient, claim: Claim) {
    const revision = await lockVideoCandidate(client, claim.snapshot.candidateId);
    await lockClaim(client, claim);
    const current = await videoSnapshot(client, claim.snapshot, revision);
    if (!isDeepStrictEqual(current, claim.snapshot)) throw new VideoBrandingError(409, 'VIDEO_INPUT_CHANGED');
}

async function publishOutput(client: PoolClient, claim: Claim, output: Output, signal: AbortSignal) {
    await validateInputs(client, claim);
    const { candidateId, assetSetId, source, adAssetId, insertAtSeconds } = claim.snapshot;
    const { rows: [indexed] } = await client.query<{ id: string }>(`INSERT INTO files
        (name, stored_name, type, mime_type, size, path, width, height, source)
        VALUES ($1, $2, 'video', 'video/mp4', $3, $4, $5, $6, 'resource_processing') RETURNING id`,
    [output.name, output.storedName, output.sizeBytes, output.path, output.probe.width, output.probe.height]);
    const { rows: [derived] } = await client.query<{ id: string }>(`INSERT INTO resource_asset_sets
        (candidate_id, parent_set_id, kind, version, manifest_version, content_fingerprint, content_kind)
        SELECT $1, $2, 'BRANDED', max(version) + 1, $3, $4, 'VIDEO' FROM resource_asset_sets WHERE candidate_id = $1 RETURNING id`,
    [candidateId, assetSetId, output.manifest.manifestVersion, output.manifest.contentFingerprint]);
    const { rows: [asset] } = await client.query<{ id: string }>(`INSERT INTO resource_assets
        (asset_set_id, file_id, relative_path, file_name, mime_type, size_bytes, sha256, source_ref)
        VALUES ($1, $2, $3, $4, 'video/mp4', $5, $6, $7) RETURNING id`, [derived.id, indexed.id, source.relativePath,
        output.name, output.sizeBytes, output.sha256, { inputAssetId: source.assetId, adAssetId, insertAtSeconds }]);
    // 台账先落：成品校验的期望指纹取自处理台账（成片指纹），且台账外键要求任务已登记输出资产集。
    await client.query(`UPDATE resource_processing_jobs SET output_set_id = $2, updated_at = now() WHERE id = $1`,
        [claim.id, derived.id]);
    await client.query(`INSERT INTO resource_processing_items (job_id, input_set_id, input_asset_id, output_set_id,
        output_asset_id, action, before_sha256, after_sha256, status) VALUES ($1, $2, $3, $4, $5, 'REENCODE', $6, $7, 'SUCCEEDED')`,
    [claim.id, assetSetId, source.assetId, derived.id, asset.id, source.sha256, output.sha256]);
    // 成品校验（总方案 §8.5）：未通过校验的 BRANDED 成品不得分发或发布。
    const validation = await validateVideoBrandedOutput(client, { assetSetId: derived.id, jobId: claim.id });
    if (validation.state !== 'PASSED') {
        // 明确失败：成品集标记 FAILED（校验结论与失败原因已写回资产集行），任务按稳定错误码失败。
        await client.query(`UPDATE resource_asset_sets SET status = 'FAILED', updated_at = now() WHERE id = $1`, [derived.id]);
        return { state: 'failed' as const, code: VIDEO_BRANDED_VALIDATION_FAILED };
    }
    await client.query(`UPDATE resource_asset_sets SET is_current = false, updated_at = now() WHERE id = $1`, [assetSetId]);
    await client.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true, updated_at = now() WHERE id = $1`, [derived.id]);
    await invalidateStaleDistributionOutputs(client, candidateId);
    await client.query(`UPDATE resource_processing_jobs SET state = 'READY', updated_at = now() WHERE id = $1`, [claim.id]);
    const settled = await client.query(`UPDATE transfer_tasks SET status = 'completed', stage = 'completed', progress = 100,
        completed_items = 1, total_bytes = $3, transferred_bytes = $3, lease_token = NULL, lease_expires_at = NULL,
        finished_at = now(), snapshot_version = snapshot_version + 1 WHERE source_type = 'resource_processing' AND id = $1
        AND lease_token = $2 AND lease_expires_at > clock_timestamp()`, [claim.transferId, claim.token, output.sizeBytes]);
    if (!settled.rowCount) throw new VideoBrandingError(409, 'LEASE_LOST');
    signal.throwIfAborted();
    return { state: 'ready' as const };
}

async function settleFailure(db: Pool, claim: Claim, code: string | null) {
    return transaction(db, async client => {
        await lockClaim(client, claim);
        await client.query(`UPDATE resource_processing_jobs SET state = $2, last_error_code = $3, updated_at = now()
            WHERE id = $1`, [claim.id, code ? 'FAILED' : 'QUEUED', code]);
        await client.query(`UPDATE transfer_tasks SET status = $2, stage = $3, error = $4, lease_token = NULL,
            lease_expires_at = NULL, finished_at = CASE WHEN $4::text IS NULL THEN NULL ELSE now() END,
            snapshot_version = snapshot_version + 1 WHERE source_type = 'resource_processing' AND id = $1`,
        [claim.transferId, code ? 'failed' : 'pending', code ? 'failed' : 'waiting', code]);
        return code ? 'failed' : 'requeued';
    });
}

export async function processOneVideoBranding(db: Pool = pool, options: VideoOptions = {}) {
    const claim = await claimVideo(db);
    if (!claim) return 'idle';
    const controller = new AbortController();
    const deadline = AbortSignal.timeout(80_000);
    const signal = AbortSignal.any([controller.signal, deadline, ...(options.signal ? [options.signal] : [])]);
    activeCompositions.set(claim.token, controller);
    let output: Output | undefined;
    try {
        signal.throwIfAborted();
        if (claim.attempts >= 3) throw new VideoBrandingError(409, 'VIDEO_ATTEMPTS_EXHAUSTED');
        await transaction(db, client => validateInputs(client, claim));
        output = await renderVideo(db, claim.snapshot, claim.token, signal, options);
        const rendered = output;
        const published = await transaction(db, client => publishOutput(client, claim, rendered, signal));
        if (published.state === 'failed') {
            // 成品校验未通过：结论与失败原因已落库，任务按稳定错误码明确失败（不静默放行）。
            return settleFailure(db, claim, published.code).catch(failure => {
                if (failure instanceof VideoBrandingError && failure.code === 'LEASE_LOST') return 'lease_lost';
                throw failure;
            });
        }
        return 'ready';
    } catch (error) {
        if (output) {
            const indexed = await db.query('SELECT id FROM files WHERE path = $1', [output.path]);
            if (indexed.rowCount) return 'ready';
            await unlink(output.path).catch(() => console.error('视频任务未登记成片清理失败'));
        }
        const code = error instanceof VideoBrandingError || error instanceof VideoComposerError || error instanceof LocalAssetImportError
            ? error.code : 'VIDEO_COMPOSITION_FAILED';
        return settleFailure(db, claim, options.signal?.aborted ? null : deadline.aborted ? 'COMMAND_TIMEOUT' : code)
            .catch(failure => {
                if (failure instanceof VideoBrandingError && failure.code === 'LEASE_LOST') return 'lease_lost';
                throw failure;
            });
    } finally {
        activeCompositions.delete(claim.token);
    }
}

export function startVideoBrandingWorker(db: Pool = pool) {
    const controller = new AbortController();
    const { signal } = controller;
    async function run() {
        while (!signal.aborted) {
            try {
                if (await processOneVideoBranding(db, { signal }) !== 'idle') continue;
            } catch {
                console.error('视频植入后台任务处理失败');
            }
            await delay(3000, undefined, { signal, ref: false }).catch(() => undefined);
        }
    }
    const running = run();
    return {
        async stop() {
            controller.abort();
            await Promise.race([running, delay(5000, undefined, { ref: false })]);
        },
    };
}
