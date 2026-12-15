import type { PoolClient } from 'pg';
import { buildManifest, type ManifestEntry } from './manifestService.js';

export interface DistributionAssetSet {
    id: string;
    kind: 'ORIGINAL' | 'CLEANED' | 'BRANDED';
    status: string;
    is_current: boolean;
    manifest_version: number;
    content_fingerprint: string;
}

interface FileRow extends Omit<ManifestEntry, 'sizeBytes'> {
    assetId: string;
    fileId: string | null;
    sizeBytes: string | null;
}

export const maxDistributionFiles = 2000;

export async function readDistributionFiles(client: PoolClient, assetSet: DistributionAssetSet, remoteCopy: boolean) {
    const { rows } = await client.query<FileRow>(`SELECT asset.id AS "assetId", indexed.id AS "fileId",
        asset.relative_path AS "relativePath", asset.size_bytes AS "sizeBytes", asset.sha256, asset.role
        FROM resource_assets asset LEFT JOIN files indexed ON indexed.id = asset.file_id
            AND indexed.storage_account_id IS NULL AND indexed.size = asset.size_bytes
        WHERE asset.asset_set_id = $1 LIMIT $2`, [assetSet.id, remoteCopy ? 2 : maxDistributionFiles + 1]);
    if (!rows.length || rows.length > maxDistributionFiles || (remoteCopy && (rows.length !== 1 || rows[0].relativePath.includes('/')))) {
        return { error: 'UNSUPPORTED_ASSET_LAYOUT' } as const;
    }
    const files = rows.map(row => ({ ...row, relativePath: row.relativePath.normalize('NFC'), sizeBytes: row.sizeBytes === null ? NaN : Number(row.sizeBytes) }));
    try {
        const manifest = buildManifest(files);
        if (manifest.manifestVersion === assetSet.manifest_version && manifest.contentFingerprint === assetSet.content_fingerprint) {
            return { files, totalSizeBytes: manifest.totalSizeBytes } as const;
        }
    } catch (error) {
        if (!(error instanceof TypeError || error instanceof RangeError)) throw error;
    }
    return { error: 'INVALID_ASSET_MANIFEST' } as const;
}

export type CancellationCode = 'ASSET_SET_NOT_CURRENT' | 'CANDIDATE_NOT_APPROVED' | 'TASK_CANCELLED';

export async function cancelPendingTargets(client: PoolClient, planId: string, code: CancellationCode, targetId?: string) {
    await client.query(`WITH stopped AS (
        UPDATE resource_distribution_targets SET state = 'FAILED_FINAL',
            stage = coalesce(stage, CASE WHEN state IN ('TRANSFERRED', 'VERIFYING') THEN 'VERIFYING'
                WHEN state = 'CREATING_SHARE' THEN 'CREATING_SHARE' ELSE 'TRANSFERRING' END),
            last_error_code = $2, last_error = NULL, updated_at = now()
        WHERE plan_id = $1 AND ($3::uuid IS NULL OR id = $3) AND state NOT IN ('READY', 'BROKEN', 'FAILED_FINAL')
        RETURNING transfer_task_source_type, transfer_task_id
    ) UPDATE transfer_tasks task SET status = 'cancelled', stage = 'cancelled', cancel_requested = true,
        error = $2, retryable = false, lease_token = NULL, lease_expires_at = NULL,
        snapshot_version = snapshot_version + 1, finished_at = now(), updated_at = now()
    FROM stopped WHERE (task.source_type, task.id) = (stopped.transfer_task_source_type, stopped.transfer_task_id)`,
    [planId, code, targetId]);
}

export async function invalidateStaleDistributionOutputs(client: PoolClient, candidateId: string) {
    const plans = await client.query<{ id: string; code: CancellationCode }>(`UPDATE resource_distribution_plans plan
        SET state = 'CANCELLED', updated_at = now()
        FROM resource_candidates candidate, resource_asset_sets aset
        WHERE plan.candidate_id = $1 AND candidate.id = plan.candidate_id AND aset.id = plan.asset_set_id
            AND plan.state IN ('QUEUED', 'RUNNING', 'PARTIAL_READY', 'PAUSED')
            AND (candidate.status <> 'approved' OR NOT aset.is_current OR aset.status <> 'READY')
        RETURNING plan.id, CASE WHEN candidate.status <> 'approved' THEN 'CANDIDATE_NOT_APPROVED'
            ELSE 'ASSET_SET_NOT_CURRENT' END AS code`, [candidateId]);
    for (const plan of plans.rows) await cancelPendingTargets(client, plan.id, plan.code);
    await client.query(`UPDATE resource_halo_publish_outbox event SET state = 'superseded', updated_at = now()
        FROM resource_candidates candidate, resource_asset_sets aset
        WHERE event.candidate_id = $1 AND candidate.id = event.candidate_id AND aset.id = event.asset_set_id
            AND event.state IN ('pending', 'failed')
            AND (candidate.status <> 'approved' OR NOT aset.is_current OR aset.status <> 'READY')`, [candidateId]);
}
