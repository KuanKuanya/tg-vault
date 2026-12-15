import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { pool } from '../../db/index.js';
import { transaction } from '../../db/transaction.js';

const uuid = z.uuid().toLowerCase();
const requestSchema = z.strictObject({
    candidateId: uuid,
    assetSetId: uuid,
    adAssetId: uuid,
    insertAtSeconds: z.number().positive().lt(120).multipleOf(0.001),
});

type Request = z.infer<typeof requestSchema>;
interface VideoAsset {
    assetId: string;
    fileId: string;
    revision: string;
    relativePath: string;
    sha256: string;
    sizeBytes: number;
    role: 'AD_INSERT' | 'FILE';
}

export interface VideoSnapshot extends Request {
    candidateRevision: string;
    source: VideoAsset;
    ad: VideoAsset;
}

interface Receipt {
    processingTaskId: string;
    state: 'QUEUED' | 'RUNNING' | 'READY' | 'FAILED' | 'CANCELLED';
    outputAssetSetId: string | null;
    lastErrorCode: string | null;
}

export class VideoBrandingError extends Error {
    constructor(readonly statusCode: number, readonly code: string) {
        super(code);
    }
}

export const maxVideoBytes = 64 * 1024 * 1024;
export const activeCompositions = new Map<string, AbortController>();

const selectReceipt = `SELECT job.id AS "processingTaskId", job.state, job.output_set_id AS "outputAssetSetId",
    job.last_error_code AS "lastErrorCode" FROM resource_processing_jobs job JOIN transfer_tasks task
    ON task.source_type = job.transfer_task_source_type AND task.id = job.transfer_task_id
    WHERE task.kind = 'video_branding'`;

export async function getVideoBranding(taskId: unknown, db: Pick<Pool, 'query'> = pool) {
    const parsed = uuid.safeParse(taskId);
    if (!parsed.success) throw new VideoBrandingError(400, 'INVALID_TASK_ID');
    const { rows: [receipt] } = await db.query<Receipt>(`${selectReceipt} AND job.id = $1`, [parsed.data]);
    if (!receipt) throw new VideoBrandingError(404, 'TASK_NOT_FOUND');
    return receipt;
}

export async function lockVideoCandidate(client: PoolClient, candidateId: string) {
    const { rows: [candidate] } = await client.query<{ revision: string }>(`SELECT xmin::text AS revision
        FROM resource_candidates WHERE id = $1 AND status = 'approved' FOR UPDATE`, [candidateId]);
    if (!candidate) throw new VideoBrandingError(409, 'CANDIDATE_NOT_APPROVED');
    return candidate.revision;
}

export async function videoSnapshot(client: PoolClient, request: Request, candidateRevision: string): Promise<VideoSnapshot> {
    const { candidateId, assetSetId, adAssetId, insertAtSeconds } = request;
    const { rows } = await client.query<VideoAsset>(`SELECT asset.id AS "assetId", asset.file_id AS "fileId",
        indexed.xmin::text AS revision, asset.relative_path AS "relativePath", asset.sha256,
        asset.size_bytes::float8 AS "sizeBytes", asset.role
        FROM resource_asset_sets aset JOIN resource_assets asset ON asset.asset_set_id = aset.id
        JOIN files indexed ON indexed.id = asset.file_id AND indexed.type = 'video' AND indexed.storage_account_id IS NULL
            AND indexed.size = asset.size_bytes AND asset.size_bytes > 0
        WHERE aset.candidate_id = $1 AND aset.status = 'READY' AND lower(asset.file_name) LIKE '%.mp4'
            AND ((aset.id = $2 AND aset.kind = 'CLEANED' AND aset.is_current AND asset.role = 'FILE'
                AND (SELECT count(*) FROM resource_assets WHERE asset_set_id = $2) = 1)
            OR (asset.id = $3 AND aset.kind = 'ORIGINAL' AND NOT aset.is_current AND asset.role = 'AD_INSERT'))
        ORDER BY indexed.id FOR SHARE OF aset, indexed`, [candidateId, assetSetId, adAssetId]);
    const source = rows.find(row => row.role === 'FILE');
    const ad = rows.find(row => row.role === 'AD_INSERT');
    if (!source || !ad || source.fileId === ad.fileId) throw new VideoBrandingError(409, 'INVALID_VIDEO_ASSETS');
    if (source.sizeBytes + ad.sizeBytes > maxVideoBytes) throw new VideoBrandingError(413, 'VIDEO_TOO_LARGE');
    return { candidateId, assetSetId, adAssetId, insertAtSeconds, candidateRevision, source, ad };
}

export async function enqueueVideoBranding(input: unknown, db: Pool = pool) {
    const parsed = requestSchema.safeParse(input);
    if (!parsed.success) throw new VideoBrandingError(400, 'INVALID_VIDEO_REQUEST');
    const request = parsed.data;
    const transferId = `resource-video:${createHash('sha256').update(JSON.stringify(request)).digest('hex')}`;
    return transaction(db, async client => {
        const revision = await lockVideoCandidate(client, request.candidateId);
        const { rows: [existing] } = await client.query<Receipt>(`${selectReceipt} AND task.id = $1 FOR UPDATE OF job, task`, [transferId]);
        if (existing && !['FAILED', 'CANCELLED'].includes(existing.state)) return existing;
        const snapshot = await videoSnapshot(client, request, revision);
        const pending = await client.query(`${selectReceipt} AND job.input_set_id = $1 AND job.state IN ('QUEUED', 'RUNNING')`, [request.assetSetId]);
        if (pending.rowCount) throw new VideoBrandingError(409, 'VIDEO_ALREADY_QUEUED');
        const jobId = existing?.processingTaskId ?? randomUUID();
        if (existing) {
            await client.query(`UPDATE transfer_tasks SET status = 'pending', stage = 'waiting', error = NULL,
                cancel_requested = false, finished_at = NULL, started_at = NULL, snapshot_version = snapshot_version + 1
                WHERE source_type = 'resource_processing' AND id = $1`, [transferId]);
            await client.query(`UPDATE resource_processing_jobs SET state = 'QUEUED', attempts = 0, policy_snapshot = $2,
                last_error_code = NULL, updated_at = now() WHERE id = $1`, [jobId, snapshot]);
        } else {
            const { rows: [policy] } = await client.query<{ id: string }>(`INSERT INTO resource_processing_policies
                (candidate_id, insert_enabled, insert_rules) VALUES ($1, true, $2) RETURNING id`, [request.candidateId, request]);
            await client.query(`INSERT INTO transfer_tasks (source_type, id, kind, title, status, total_items)
                VALUES ('resource_processing', $1, 'video_branding', 'Video branding', 'pending', 1)`, [transferId]);
            await client.query(`INSERT INTO resource_processing_jobs
                (id, candidate_id, input_set_id, policy_id, policy_snapshot, transfer_task_id)
                VALUES ($1, $2, $3, $4, $5, $6)`, [jobId, request.candidateId, request.assetSetId, policy.id, snapshot, transferId]);
        }
        return getVideoBranding(jobId, client);
    });
}

export async function cancelVideoBranding(taskId: unknown, db: Pool = pool) {
    const { receipt, token } = await transaction(db, async client => {
        const { processingTaskId } = await getVideoBranding(taskId, client);
        const result = await client.query<{ transfer_task_id: string }>(`UPDATE resource_processing_jobs
            SET state = 'CANCELLED', updated_at = now() WHERE id = $1 AND state IN ('RUNNING', 'QUEUED') RETURNING transfer_task_id`,
        [processingTaskId]);
        if (!result.rowCount) throw new VideoBrandingError(409, 'TASK_NOT_RUNNING');
        const { rows: [task] } = await client.query<{ lease_token: string | null }>(`SELECT lease_token FROM transfer_tasks
            WHERE source_type = 'resource_processing' AND id = $1 FOR UPDATE`, [result.rows[0].transfer_task_id]);
        await client.query(`UPDATE transfer_tasks SET status = 'cancelled', stage = 'cancelled', cancel_requested = true,
            lease_token = NULL, lease_expires_at = NULL, finished_at = now(), snapshot_version = snapshot_version + 1
            WHERE source_type = 'resource_processing' AND id = $1`, [result.rows[0].transfer_task_id]);
        return { receipt: await getVideoBranding(processingTaskId, client), token: task.lease_token };
    });
    if (token) activeCompositions.get(token)?.abort();
    return receipt;
}
