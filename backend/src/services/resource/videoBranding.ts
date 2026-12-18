import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { pool } from '../../db/index.js';
import { transaction } from '../../db/transaction.js';
import {
    DEFAULT_VIDEO_BRANDING_LIMITS,
    resolveVideoBrandingLimitsFromDatabase,
    VideoBrandingLimitsError,
    type VideoBrandingLimitDb,
    type VideoBrandingLimitScope,
    type VideoBrandingLimits,
} from './videoBrandingLimits.js';

const uuid = z.uuid().toLowerCase();
const requestSchema = z.strictObject({
    candidateId: uuid,
    assetSetId: uuid,
    adAssetId: uuid,
    // 插入点上限不再写死：实际上限取生效配额（默认 120 秒，与原硬编码一致）。
    insertAtSeconds: z.number().positive().multipleOf(0.001),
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

/**
 * 默认视频字节上限（64 MiB）。
 *
 * 保留这个导出是为了兼容既有调用方；**运行时实际生效的上限取自生效配额**
 * （库内配额 > 环境变量 > 该默认值），见 `resolveVideoLimits`。
 */
export const maxVideoBytes = DEFAULT_VIDEO_BRANDING_LIMITS.maxVideoBytes;
export const activeCompositions = new Map<string, AbortController>();

/**
 * 解析生效中的视频处理配额（库内配额 → 环境变量 → 内置默认）。
 *
 * 读库失败**明确失败**（500 `VIDEO_QUOTA_LOOKUP_FAILED`），绝不静默回落默认值：
 * 配额读不出来就不能假装「按默认放行」。
 */
export async function resolveVideoLimits(
    db: Pick<Pool, 'query'> | PoolClient,
    scope: VideoBrandingLimitScope = {},
): Promise<VideoBrandingLimits> {
    try {
        return await resolveVideoBrandingLimitsFromDatabase(db as VideoBrandingLimitDb, scope);
    } catch (error) {
        if (error instanceof VideoBrandingLimitsError) throw new VideoBrandingError(500, error.code);
        throw error;
    }
}

/** 读取候选来源 id：配额作用域链需要它（来源级配额）。 */
export async function resolveVideoCandidateSourceId(
    db: Pick<Pool, 'query'> | PoolClient,
    candidateId: string,
): Promise<string | null> {
    const { rows } = await db.query<{ sourceId: string | null }>(
        `SELECT source_id AS "sourceId" FROM resource_candidates WHERE id = $1::uuid`,
        [candidateId],
    );
    return rows[0]?.sourceId ?? null;
}

/** 按候选来源推导配额作用域链（来源级 → 全局）。 */
export async function resolveVideoScopeForCandidate(
    db: Pick<Pool, 'query'> | PoolClient,
    candidateId: string,
): Promise<VideoBrandingLimitScope> {
    const sourceId = await resolveVideoCandidateSourceId(db, candidateId);
    return { scopeType: 'source', scopeKey: sourceId ?? undefined };
}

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

export async function videoSnapshot(
    client: PoolClient,
    request: Request,
    candidateRevision: string,
    limits?: VideoBrandingLimits,
): Promise<VideoSnapshot> {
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
    // 字节上限取生效配额（库内 > 环境变量 > 默认 64 MiB），不再写死。
    const effective = limits ?? await resolveVideoLimits(client, await resolveVideoScopeForCandidate(client, candidateId));
    if (source.sizeBytes + ad.sizeBytes > effective.maxVideoBytes) throw new VideoBrandingError(413, 'VIDEO_TOO_LARGE');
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
        // 生效配额决定插入点与字节上限（默认值与原硬编码一致）。
        const limits = await resolveVideoLimits(client, await resolveVideoScopeForCandidate(client, request.candidateId));
        if (request.insertAtSeconds > limits.maxSourceDurationSeconds) {
            throw new VideoBrandingError(400, 'VIDEO_INSERT_POINT_OUT_OF_RANGE');
        }
        const snapshot = await videoSnapshot(client, request, revision, limits);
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
