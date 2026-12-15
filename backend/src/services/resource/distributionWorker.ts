import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { transaction } from '../../db/transaction.js';
import { PanError, requireConfirmationId } from '../pan/panErrors.js';
import type { PanProvider, ResolvedShare, ShareReceipt, TransferMode } from '../pan/panProvider.js';
import { cancelPendingTargets, invalidateStaleDistributionOutputs, readDistributionFiles, type DistributionAssetSet } from './distributionEligibility.js';
import { transitionTarget, type DistributionTarget } from './distributionStateMachine.js';

export type DistributionProvider = Pick<PanProvider, 'name' | 'capabilities' | 'uploadFile' | 'getTransferStatus'
    | 'remoteTransfer' | 'verifyTarget' | 'checkShare' | 'createShare'>;
type ReadFile = (fileId: string, offset: number, signal: AbortSignal) => AsyncIterable<Uint8Array>;
type Stage = 'TRANSFERRING' | 'VERIFYING' | 'CREATING_SHARE';
interface Work {
    id: string;
    plan_id: string;
    storage_account_id: string;
    transfer_task_id: string;
    transfer_operation_id: string;
    share_operation_id: string;
    provider_item_id: string | null;
    provider_task_id: string | null;
    file_count: number | null;
    total_size_bytes: string | null;
    content_fingerprint: string | null;
    completed_items: number;
    transferred_bytes: string;
    target_folder: string;
    transfer_mode: TransferMode;
    source_ref: ResolvedShare & { fileId?: string };
    state: DistributionTarget['state'];
    stage: Stage | 'TRANSFERRED' | null;
    retry_count: number;
    recovering: boolean;
    cancelled: boolean;
    provider: DistributionProvider['name'];
}

interface Result {
    state: DistributionTarget['state'];
    itemId?: string;
    taskId?: string;
    verifiedAt?: string;
    receipt?: ShareReceipt;
    error?: PanError;
}

interface FileCheckpoint {
    assetId: string;
    fileId: string | null;
    relativePath: string;
    sizeBytes: number;
    sha256: string;
    operationId: string;
    itemId: string | null;
}

interface Checkpoint {
    fileCount: number;
    totalBytes: number;
    file?: FileCheckpoint;
    verifiedIds: string[];
}

async function lockEligibleAsset(client: PoolClient, targetId: string, provider: DistributionProvider['name']) {
    const { rows } = await client.query<DistributionAssetSet & { candidate_id: string; candidate_status: string }>(`
        SELECT aset.id, aset.kind, aset.status, aset.is_current, aset.manifest_version, aset.content_fingerprint,
            candidate.id AS candidate_id, candidate.status AS candidate_status
        FROM resource_distribution_targets target
        JOIN resource_distribution_plans plan ON plan.id = target.plan_id
        JOIN resource_candidates candidate ON candidate.id = plan.candidate_id
        JOIN resource_asset_sets aset ON aset.id = plan.asset_set_id
        WHERE target.id = $1 AND target.provider = $2 AND plan.state IN ('QUEUED','RUNNING','PARTIAL_READY')
        FOR SHARE OF candidate, aset`, [targetId, provider]);
    const asset = rows[0];
    if (!asset) return null;
    if (asset.candidate_status !== 'approved' || asset.status !== 'READY' || !asset.is_current) {
        await invalidateStaleDistributionOutputs(client, asset.candidate_id);
        return null;
    }
    return asset;
}

export async function updatePlanState(client: PoolClient, planId: string) {
    await client.query(`UPDATE resource_distribution_plans SET state = (
        SELECT CASE WHEN bool_and(state = 'READY') THEN 'READY_FOR_REVIEW'
            WHEN bool_or(state = 'READY') THEN 'PARTIAL_READY'
            WHEN bool_and(state IN ('FAILED_FINAL','BROKEN')) THEN 'FAILED' ELSE 'RUNNING' END
        FROM resource_distribution_targets WHERE plan_id = $1), updated_at = now()
        WHERE id = $1 AND state NOT IN ('CANCELLED','PAUSED')`, [planId]);
}

async function cancelTask(client: PoolClient, work: Work) {
    await cancelPendingTargets(client, work.plan_id, 'TASK_CANCELLED', work.id);
    await updatePlanState(client, work.plan_id);
}

const eligible = `FROM resource_distribution_targets target
    JOIN transfer_tasks task ON (task.source_type, task.id) = (target.transfer_task_source_type, target.transfer_task_id)
    JOIN resource_distribution_plans plan ON plan.id = target.plan_id
    JOIN storage_accounts account ON account.id = target.storage_account_id AND account.type = target.provider
    WHERE target.id = $1 AND plan.state IN ('QUEUED','RUNNING','PARTIAL_READY')
      AND task.status IN ('pending','running','failed','cancelled')`;

async function readCheckpoint(client: PoolClient, work: Work, asset: DistributionAssetSet, stage: Stage): Promise<Checkpoint | null> {
    const fileCount = work.file_count ?? 1;
    if (fileCount === 1) {
        const manifest = await readDistributionFiles(client, asset, work.transfer_mode === 'REMOTE_COPY');
        if (manifest.error || manifest.files.length !== 1) return null;
        return {
            fileCount, totalBytes: manifest.totalSizeBytes,
            file: { ...manifest.files[0], operationId: work.transfer_operation_id, itemId: work.provider_item_id },
            verifiedIds: work.provider_item_id ? [work.provider_item_id] : [],
        };
    }
    if (fileCount < 2 || work.transfer_mode !== 'STAGED_TRANSFER' || work.content_fingerprint !== asset.content_fingerprint
        || work.total_size_bytes === null) return null;
    const totalBytes = Number(work.total_size_bytes);
    if (stage === 'CREATING_SHARE') {
        const { rows } = await client.query<{ provider_item_id: string }>(`SELECT checkpoint.provider_item_id
            FROM resource_distribution_files checkpoint JOIN resource_assets asset ON asset.id = checkpoint.asset_id
            WHERE checkpoint.target_id = $1 AND asset.asset_set_id = $2 AND checkpoint.verified_at IS NOT NULL
            ORDER BY checkpoint.asset_id`, [work.id, asset.id]);
        if (rows.length !== fileCount) return null;
        return { fileCount, totalBytes, verifiedIds: rows.map(row => row.provider_item_id) };
    }
    const { rows: [file] } = await client.query<FileCheckpoint>(`SELECT checkpoint.asset_id AS "assetId",
        checkpoint.transfer_operation_id AS "operationId", checkpoint.provider_item_id AS "itemId",
        indexed.id AS "fileId", asset.relative_path AS "relativePath", asset.size_bytes::float8 AS "sizeBytes", asset.sha256
        FROM resource_distribution_files checkpoint JOIN resource_assets asset ON asset.id = checkpoint.asset_id
        LEFT JOIN files indexed ON indexed.id = asset.file_id AND indexed.storage_account_id IS NULL AND indexed.size = asset.size_bytes
        WHERE checkpoint.target_id = $1 AND asset.asset_set_id = $2 AND checkpoint.verified_at IS NULL
        ORDER BY checkpoint.asset_id LIMIT 1`, [work.id, asset.id]);
    if (!file || (stage === 'TRANSFERRING' && file.itemId)) return null;
    return { fileCount, totalBytes, file, verifiedIds: [] };
}

async function claim(database: Pool, targetId: string, provider: DistributionProvider) {
    return transaction(database, async client => {
        const asset = await lockEligibleAsset(client, targetId, provider.name);
        if (!asset) return null;
        const { rows } = await client.query<Work>(`SELECT target.*, plan.source_ref, task.completed_items, task.transferred_bytes,
            task.lease_token IS NOT NULL AS recovering, task.cancel_requested OR task.status = 'cancelled' AS cancelled
            ${eligible} AND target.provider = $2 AND target.state NOT IN ('READY','BROKEN','FAILED_FINAL')
              AND (task.cancel_requested OR task.status = 'cancelled' OR task.lease_token IS NULL OR task.lease_expires_at <= clock_timestamp())
            FOR UPDATE OF plan, target, task`, [targetId, provider.name]);
        const work = rows[0];
        if (!work) return null;
        if (work.cancelled) {
            await cancelTask(client, work);
            return null;
        }
        const current = work.stage ?? work.state;
        const stage: Stage = current === 'TRANSFERRED' || current === 'VERIFYING' ? 'VERIFYING' :
            current === 'CREATING_SHARE' ? 'CREATING_SHARE' : 'TRANSFERRING';
        const checkpoint = await readCheckpoint(client, work, asset, stage);
        const lease = await client.query(`UPDATE transfer_tasks SET execution_generation = execution_generation + 1,
            lease_token = gen_random_uuid(), lease_expires_at = clock_timestamp() + interval '60 seconds',
            status = 'running', stage = $2, started_at = coalesce(started_at, now()), updated_at = now()
            WHERE source_type = 'resource_distribution' AND id = $1 RETURNING lease_token, execution_generation`,
        [work.transfer_task_id, stage.toLowerCase()]);
        await client.query(`UPDATE resource_distribution_targets SET state = $2, stage = $2, updated_at = now() WHERE id = $1`,
            [targetId, stage]);
        await client.query(`UPDATE resource_distribution_plans SET state = 'RUNNING', updated_at = now()
            WHERE id = $1 AND state = 'QUEUED'`, [work.plan_id]);
        return { ...work, stage, checkpoint, content_fingerprint: asset.content_fingerprint,
            token: String(lease.rows[0].lease_token), generation: String(lease.rows[0].execution_generation) };
    });
}

type Claim = NonNullable<Awaited<ReturnType<typeof claim>>>;

async function perform(work: Claim, provider: DistributionProvider, readFile: ReadFile): Promise<Result> {
    const requestId = randomUUID();
    const signal = AbortSignal.timeout(50_000);
    const request = { accountRef: work.storage_account_id, requestId, signal, timeoutMs: 50_000 };
    const reconcile = work.recovering || work.state === 'UNKNOWN_REQUIRES_RECONCILIATION';
    const checkpoint = work.checkpoint;
    if (!checkpoint) return { state: 'FAILED_FINAL', error: new PanError('CONFLICT', requestId) };
    const confirmed = (ids: string[]): Result => {
        if (ids.length !== 1) throw new PanError('MISSING_CONFIRMATION_ID', requestId);
        return { state: 'TRANSFERRED', itemId: requireConfirmationId(ids[0], requestId) };
    };
    try {
        if (work.stage === 'CREATING_SHARE') {
            const shareRequest = { ...request, operationId: work.share_operation_id };
            if (checkpoint.verifiedIds.length !== checkpoint.fileCount) throw new PanError('CONFLICT', requestId);
            const created = reconcile ? null : await provider.createShare({ ...shareRequest, itemIds: checkpoint.verifiedIds });
            const health = await provider.checkShare(created ? { ...request, shareId: requireConfirmationId(created.shareId, requestId) } : shareRequest);
            if (health.state !== 'HEALTHY' || !health.receipt.shareUrl.trim() || !health.receipt.shareId.trim()
                || (created && created.shareId !== health.receipt.shareId)) throw new PanError('SHARE_INVALID', requestId);
            return { state: 'READY', receipt: health.receipt };
        }
        const file = checkpoint.file;
        if (!file) throw new PanError('CONFLICT', requestId);
        const operationId = file.operationId;
        const segments = file.relativePath.normalize('NFC').split('/');
        const name = segments.pop()!;
        const targetFolder = segments.length ? `${work.target_folder === '/' ? '' : work.target_folder}/${segments.join('/')}` : work.target_folder;
        const metadata = { name, sizeBytes: file.sizeBytes, sha256: file.sha256, targetFolder };
        if (work.stage === 'TRANSFERRING') {
            if (reconcile || work.provider_task_id) {
                const result = await provider.getTransferStatus({ ...request, operationId, providerTaskId: work.provider_task_id ?? undefined });
                return result.state === 'COMPLETED' ? confirmed(result.itemIds) :
                    { state: 'TRANSFERRING', taskId: requireConfirmationId(result.providerTaskId, requestId) };
            }
            if (work.transfer_mode === 'REMOTE_COPY') {
                if (!provider.capabilities.remoteCopy || work.source_ref.provider !== provider.name || !work.source_ref.fileId) {
                    throw new PanError('PROVIDER_REJECTED', requestId);
                }
                const result = await provider.remoteTransfer({ ...request, operationId, share: work.source_ref,
                    itemIds: [work.source_ref.fileId], targetFolder });
                if (result.operationId !== operationId) throw new PanError('UNKNOWN_REMOTE_STATE', requestId);
                return result.itemIds.length ? confirmed(result.itemIds) :
                    { state: 'TRANSFERRING', taskId: requireConfirmationId(result.providerTaskId, requestId) };
            }
            const fileId = file.fileId;
            if (!fileId) throw new PanError('SOURCE_NOT_FOUND', requestId);
            const upload = await provider.uploadFile({ ...request, ...metadata, operationId,
                readFrom: offset => readFile(fileId, offset, signal) });
            if (upload.operationId !== operationId) throw new PanError('UNKNOWN_REMOTE_STATE', requestId);
            return confirmed([upload.itemId]);
        }
        const itemId = requireConfirmationId(file.itemId, requestId);
        const verified = await provider.verifyTarget({ ...request, ...metadata, itemId });
        if (verified.file.itemId !== itemId || verified.file.isDirectory || verified.file.sizeBytes !== file.sizeBytes
            || verified.file.name !== name || !Number.isFinite(Date.parse(verified.verifiedAt))) throw new PanError('HASH_MISMATCH', requestId);
        const state = work.completed_items + 1 < checkpoint.fileCount ? 'WAITING' : 'CREATING_SHARE';
        return { state, verifiedAt: verified.verifiedAt };
    } catch (cause) {
        const error = cause instanceof PanError ? cause : new PanError('UNKNOWN_REMOTE_STATE', requestId);
        const active: DistributionTarget = work.stage === 'TRANSFERRING'
            ? { state: work.stage, providerTaskId: work.provider_task_id ?? undefined }
            : { state: work.stage, itemIds: [work.provider_item_id!] };
        const failure = transitionTarget(active, { type: 'FAILED', error });
        if ((reconcile && work.stage !== 'VERIFYING') || (work.stage === 'CREATING_SHARE' && error.retryable)) {
            return { state: 'UNKNOWN_REQUIRES_RECONCILIATION', error };
        }
        return { state: failure.state === 'FAILED_RETRYABLE' && work.retry_count >= 4 ? 'FAILED_FINAL' : failure.state, error };
    }
}

function nextAttemptDelay(result: Result, retryCount: number) {
    if (result.state === 'FAILED_RETRYABLE') return Math.max(result.error?.retryAfterMs ?? 0, 2 ** retryCount * 2000);
    if (result.state === 'UNKNOWN_REQUIRES_RECONCILIATION') return 30_000;
    if (result.state === 'TRANSFERRING') return 3000;
    return 0;
}

async function recordBatchFile(client: PoolClient, work: Claim, result: Result): Promise<Result> {
    const checkpoint = work.checkpoint;
    if (!checkpoint?.file || checkpoint.fileCount === 1 || (!result.itemId && !result.verifiedAt)) return result;
    const updated = await client.query(`UPDATE resource_distribution_files file
        SET provider_item_id = coalesce(file.provider_item_id, $3), verified_at = $4
        WHERE file.target_id = $1 AND file.asset_id = $2 AND file.verified_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM resource_distribution_files previous
                WHERE previous.target_id = $1 AND previous.provider_item_id = $3 AND previous.asset_id <> $2)`,
    [work.id, checkpoint.file.assetId, result.itemId, result.verifiedAt]);
    if (updated.rowCount === 1) return result;
    return { state: 'FAILED_FINAL', error: new PanError('CONFLICT', randomUUID()) };
}

async function settle(client: PoolClient, work: Claim, outcome: Result) {
    if (!await lockEligibleAsset(client, work.id, work.provider)) return 'lease_lost' as const;
    const valid = await client.query<{ cancelled: boolean }>(`SELECT task.cancel_requested OR task.status = 'cancelled' AS cancelled
        ${eligible} AND task.lease_token = $2 AND task.execution_generation = $3
        AND task.lease_expires_at > clock_timestamp() AND target.state = $4 FOR UPDATE OF plan, target, task`,
    [work.id, work.token, work.generation, work.stage]);
    if (!valid.rowCount) return 'lease_lost' as const;
    if (valid.rows[0].cancelled) {
        await cancelTask(client, work);
        return 'lease_lost' as const;
    }
    const result = await recordBatchFile(client, work, outcome);
    const { receipt, state, error } = result;
    if (receipt) {
        await client.query(`INSERT INTO resource_share_links
            (target_id, provider, share_id, share_url, extraction_code, share_revision, state, last_checked_at)
            SELECT id, provider, $2, $3, $4, $5, 'READY', now() FROM resource_distribution_targets WHERE id = $1`,
        [work.id, receipt.shareId, receipt.shareUrl, receipt.extractionCode, receipt.revision]);
    }
    const count = work.checkpoint?.fileCount ?? work.file_count ?? 0;
    const totalBytes = work.checkpoint?.totalBytes ?? Number(work.total_size_bytes);
    const completed = receipt ? count : work.completed_items + (result.verifiedAt ? 1 : 0);
    const transferred = receipt ? totalBytes : Number(work.transferred_bytes) + (result.itemId ? work.checkpoint!.file!.sizeBytes : 0);
    const progress = receipt ? 100 : Math.floor((completed * 85 + (result.itemId ? 65 : 0)) / Math.max(1, count));
    await client.query(`UPDATE resource_distribution_targets SET state = $2, stage = $3,
        provider_task_id = CASE WHEN $2 = 'WAITING' THEN NULL ELSE coalesce($4, provider_task_id) END,
        provider_item_id = coalesce(provider_item_id, $5),
        verified_at = coalesce($6, verified_at), last_error_code = $7, last_error = $8,
        retry_count = retry_count + CASE WHEN $2 = 'FAILED_RETRYABLE' THEN 1 ELSE 0 END,
        file_count = $9, total_size_bytes = $10, content_fingerprint = $11, updated_at = now(),
        next_attempt_at = clock_timestamp() + $12::bigint * interval '1 millisecond' WHERE id = $1`,
    [work.id, state, error ? work.stage : null, result.taskId, result.itemId, state === 'CREATING_SHARE' ? result.verifiedAt : null,
        error?.code, error?.message, count, totalBytes, work.content_fingerprint, nextAttemptDelay(result, work.retry_count)]);
    const status = state === 'READY' ? 'completed' : error ? 'failed' : 'pending';
    await client.query(`UPDATE transfer_tasks SET status = $2, stage = $3, error = $4, retryable = $5,
        progress = greatest(progress, $6), lease_token = NULL, lease_expires_at = NULL, snapshot_version = snapshot_version + 1,
        total_items = $8, total_bytes = $9, completed_items = $10, transferred_bytes = $11,
        finished_at = CASE WHEN $7 THEN now() ELSE NULL END, updated_at = now()
        WHERE source_type = 'resource_distribution' AND id = $1`,
    [work.transfer_task_id, status, state.toLowerCase(), error?.code, state === 'FAILED_RETRYABLE',
        progress, state === 'READY' || state === 'FAILED_FINAL', count, totalBytes, completed, transferred]);
    await updatePlanState(client, work.plan_id);
    return state;
}

export async function processDistributionStep(database: Pool, targetId: string, provider: DistributionProvider, readFile: ReadFile) {
    const work = await claim(database, targetId, provider);
    if (!work) return 'idle' as const;
    const result = await perform(work, provider, readFile);
    return transaction(database, client => settle(client, work, result));
}
