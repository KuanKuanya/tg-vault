import type { Pool, PoolClient } from 'pg';
import { pool } from '../../db/index.js';
import type { AiTargetType, AiTask } from './aiConfigService.js';

/**
 * M5 AI 辅助内容理解：业务任务编排（总方案 §13.6）。
 *
 * 不变式：
 * 1. 业务任务按 `(target_type, target_id, target_revision, task, cache_key)` 幂等（数据库唯一约束）；
 * 2. 领取使用 `FOR UPDATE SKIP LOCKED` + 租约；租约必须长于模型超时，
 *    崩溃遗留的任务由租约过期回收；
 * 3. **绝不在数据库事务里调用模型**：领取是单条语句，写结果是短事务；
 * 4. 失败区分可重试与不可重试：可重试按指数退避更新 attempts/available_at，达到上限置 dead；
 *    配置/模型/Schema 类错误不自动重试，直接置 dead；
 * 5. 任务、建议、审计长期保留，任务不做级联删除。
 */

/** 任务句柄。 */
export type AiJobDb = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

/** 任务状态。 */
export const AI_JOB_STATUSES = [
    'queued', 'running', 'succeeded', 'failed', 'dead', 'cancelled', 'superseded',
] as const;
export type AiJobStatus = typeof AI_JOB_STATUSES[number];

/** 退避基数与上限。 */
export const AI_RETRY_BASE_MS = 30_000;
export const AI_RETRY_MAX_MS = 1_800_000;

/** 任务记录（对外投影）。 */
export interface AiJobRecord {
    id: string;
    targetType: AiTargetType;
    targetId: string;
    targetRevision: string;
    task: AiTask;
    cacheKey: string;
    status: AiJobStatus;
    attempts: number;
    maxAttempts: number;
    availableAt: string;
    leaseExpiresAt: string | null;
    /** 租约令牌：领取时生成，写回时做栅栏比对（P1-01）。 */
    leaseToken: string | null;
    claimedAt: string | null;
    inputSnapshot: Record<string, unknown> | null;
    inputHash: string;
    modelDigest: string | null;
    promptVersion: string;
    schemaVersion: string;
    redactionVersion: string;
    taxonomyVersion: string;
    result: Record<string, unknown> | null;
    errorCode: string | null;
    errorDetail: string | null;
    durationMs: number | null;
    promptEvalCount: number | null;
    evalCount: number | null;
    createdAt: string;
    updatedAt: string;
    completedAt: string | null;
}

const SELECT_COLUMNS = `id, target_type, target_id, target_revision, task, cache_key, status, attempts, max_attempts,
    available_at, lease_expires_at, lease_token, claimed_at, input_snapshot, input_hash, model_digest, prompt_version,
    schema_version, redaction_version, taxonomy_version, result, error_code, error_detail, duration_ms,
    prompt_eval_count, eval_count, created_at, updated_at, completed_at`;

function mapRow(row: Record<string, unknown>): AiJobRecord {
    return {
        id: String(row.id),
        targetType: String(row.target_type) as AiTargetType,
        targetId: String(row.target_id),
        targetRevision: String(row.target_revision),
        task: String(row.task) as AiTask,
        cacheKey: String(row.cache_key),
        status: String(row.status) as AiJobStatus,
        attempts: Number(row.attempts),
        maxAttempts: Number(row.max_attempts),
        availableAt: new Date(row.available_at as string).toISOString(),
        leaseExpiresAt: row.lease_expires_at ? new Date(row.lease_expires_at as string).toISOString() : null,
        leaseToken: row.lease_token ? String(row.lease_token) : null,
        claimedAt: row.claimed_at ? new Date(row.claimed_at as string).toISOString() : null,
        inputSnapshot: (row.input_snapshot ?? null) as Record<string, unknown> | null,
        inputHash: String(row.input_hash),
        modelDigest: row.model_digest ? String(row.model_digest) : null,
        promptVersion: String(row.prompt_version),
        schemaVersion: String(row.schema_version),
        redactionVersion: String(row.redaction_version),
        taxonomyVersion: String(row.taxonomy_version),
        result: (row.result ?? null) as Record<string, unknown> | null,
        errorCode: row.error_code ? String(row.error_code) : null,
        errorDetail: row.error_detail ? String(row.error_detail) : null,
        durationMs: row.duration_ms === null || row.duration_ms === undefined ? null : Number(row.duration_ms),
        promptEvalCount: row.prompt_eval_count === null || row.prompt_eval_count === undefined
            ? null : Number(row.prompt_eval_count),
        evalCount: row.eval_count === null || row.eval_count === undefined ? null : Number(row.eval_count),
        createdAt: new Date(row.created_at as string).toISOString(),
        updatedAt: new Date(row.updated_at as string).toISOString(),
        completedAt: row.completed_at ? new Date(row.completed_at as string).toISOString() : null,
    };
}

/**
 * 指数退避时长。
 *
 * `attempts` 是已发生的尝试次数（1 起始）：第 1 次失败等 base，第 2 次等 2×base，以此类推并封顶。
 */
export function computeAiBackoffMs(attempts: number, baseMs = AI_RETRY_BASE_MS, maxMs = AI_RETRY_MAX_MS): number {
    const used = Math.max(1, Math.floor(attempts));
    const exponent = Math.min(used - 1, 20);
    return Math.min(maxMs, baseMs * (2 ** exponent));
}

/** 失败后的状态与退避（纯函数，便于单测）。 */
export function resolveAiJobFailure(input: {
    attempts: number;
    maxAttempts: number;
    retryable: boolean;
    baseMs?: number;
    maxMs?: number;
}): { status: AiJobStatus; backoffMs: number } {
    if (!input.retryable) return { status: 'dead', backoffMs: 0 };
    if (input.attempts >= input.maxAttempts) return { status: 'dead', backoffMs: 0 };
    return {
        status: 'failed',
        backoffMs: computeAiBackoffMs(input.attempts, input.baseMs, input.maxMs),
    };
}

/**
 * 计算目标修订号。
 *
 * 修订号同时包含「影响采纳的业务版本」（人工复核版本）与「目标输入修订」，
 * 因此 A→B→A 可以复用获准的推理结果，但每次目标修订都会独立生成建议并重新校验。
 *
 * `appliedRawRevisionId` 是「目标所依据的原始修订 ID」这一语义槽位，按目标域取不同列：
 * - candidate → `resource_candidates.applied_raw_revision_id`；
 * - image_usage → `resource_image_usages.source_revision_id`（同一张图换了源修订 → 旧建议变 stale）。
 */
export function computeAiTargetRevision(row: {
    reviewVersion: number | string | bigint;
    appliedRawRevisionId?: string | null;
}): string {
    const version = Number(row.reviewVersion);
    const raw = row.appliedRawRevisionId ?? 'none';
    return `v${Number.isFinite(version) ? version : 0}:raw:${raw}`;
}

/** 入队参数。 */
export interface AiJobEnqueueInput {    targetType: AiTargetType;
    targetId: string;
    targetRevision: string;
    task: AiTask;
    cacheKey: string;
    inputHash: string;
    inputSnapshot: Record<string, unknown> | null;
    modelDigest: string | null;
    promptVersion: string;
    schemaVersion: string;
    redactionVersion: string;
    taxonomyVersion: string;
    maxAttempts: number;
    availableAt?: Date;
}

/** 入队结果：created=false 表示命中幂等键，复用了既有任务。 */
export interface AiJobEnqueueResult {
    job: AiJobRecord;
    created: boolean;
}

/**
 * 幂等入队。
 *
 * 命中唯一键时返回既有任务（不产生第二条任务），调用方据此跳过重复入队。
 */
export async function enqueueAiJob(input: AiJobEnqueueInput, database: AiJobDb = pool): Promise<AiJobEnqueueResult> {
    // available_at 交给数据库默认值 now()：JS 时钟与数据库时钟可能相差几毫秒，
    // 用 JS 时间戳入队会让任务在领取比较（available_at <= now()）时出现毫秒级抖动。
    const columns = ['target_type', 'target_id', 'target_revision', 'task', 'cache_key', 'status', 'max_attempts',
        'input_snapshot', 'input_hash', 'model_digest', 'prompt_version', 'schema_version',
        'redaction_version', 'taxonomy_version'];
    const values: unknown[] = [input.targetType, input.targetId, input.targetRevision, input.task, input.cacheKey,
        'queued', input.maxAttempts,
        input.inputSnapshot ? JSON.stringify(input.inputSnapshot) : null,
        input.inputHash, input.modelDigest, input.promptVersion, input.schemaVersion,
        input.redactionVersion, input.taxonomyVersion];
    if (input.availableAt) {
        columns.push('available_at');
        values.push(input.availableAt.toISOString());
    }
    const placeholders = columns.map((_column, index) => `$${index + 1}`).join(', ');
    const inserted = await database.query(`INSERT INTO resource_ai_jobs (${columns.join(', ')})
        VALUES (${placeholders})
        ON CONFLICT (target_type, target_id, target_revision, task, cache_key) DO NOTHING
        RETURNING ${SELECT_COLUMNS}`,
    values);
    if (inserted.rowCount) {
        return { job: mapRow(inserted.rows[0]), created: true };
    }
    const existing = await database.query(`SELECT ${SELECT_COLUMNS} FROM resource_ai_jobs
        WHERE target_type = $1 AND target_id = $2 AND target_revision = $3 AND task = $4 AND cache_key = $5`,
    [input.targetType, input.targetId, input.targetRevision, input.task, input.cacheKey]);
    return { job: mapRow(existing.rows[0]), created: false };
}

/**
 * 租约时长。
 *
 * 租约必须长于模型超时（timeoutMs），否则模型还在跑任务就被别的 worker 抢走，
 * 造成同一任务被重复发送。
 */
export function computeAiLeaseMs(timeoutMs: number, leaseGraceMs = 30_000): number {
    return Math.floor(timeoutMs) + Math.max(1000, leaseGraceMs);
}

/**
 * 领取下一个可执行任务。
 *
 * - 先回收「租约过期且已达最大尝试次数」的 running 任务（置 dead）；
 * - 再用 `FOR UPDATE SKIP LOCKED` 领取一条 queued/failed 任务，或回收租约过期的 running 任务；
 * - 租约时长必须大于模型超时（timeoutMs），否则模型还在跑就被别人抢走；
 * - **领取时生成租约令牌**（P1-01）：写回结果与建议必须带同一个令牌做栅栏比对，
 *   租约过期被他人重领后，原 worker 的写回会被拒绝。
 *
 * 调用方随后在**事务外**调用模型。
 */
export async function claimNextAiJob(
    options: { timeoutMs: number; leaseGraceMs?: number },
    database: AiJobDb = pool,
): Promise<AiJobRecord | null> {
    const leaseMs = computeAiLeaseMs(options.timeoutMs, options.leaseGraceMs);
    await database.query(`UPDATE resource_ai_jobs
        SET status = 'dead', error_code = 'AI_MAX_ATTEMPTS_EXCEEDED',
            error_detail = '租约过期且已达最大尝试次数', completed_at = now(), updated_at = now()
        WHERE status = 'running' AND lease_expires_at < now() AND attempts >= max_attempts`);
    const result = await database.query(`WITH picked AS (
            SELECT id FROM resource_ai_jobs
            WHERE (status IN ('queued','failed') AND available_at <= now())
               OR (status = 'running' AND lease_expires_at < now())
            ORDER BY available_at, created_at
            FOR UPDATE SKIP LOCKED
            LIMIT 1
        )
        UPDATE resource_ai_jobs j
        SET status = 'running', attempts = j.attempts + 1, claimed_at = now(),
            lease_token = gen_random_uuid(),
            lease_expires_at = now() + ($1::bigint * interval '1 millisecond'), updated_at = now()
        FROM picked WHERE j.id = picked.id
        RETURNING ${SELECT_COLUMNS.split(', ').map(column => `j.${column}`).join(', ')}`,
    [leaseMs]);
    if (!result.rowCount) return null;
    return mapRow(result.rows[0]);
}

/**
 * 租约栅栏片段：带令牌时只允许当前持有者写入。
 *
 * 语义：
 * - 传了 `leaseToken` → 只有「任务当前持有的令牌与之一致」才写入；
 *   租约过期被他人重领后，原 worker 的写回命中 0 行，**不会覆盖**新持有者的结论；
 * - 没传令牌 → 不做栅栏（供运营/看护进程按任务 ID 直接改状态）。
 */
function leaseFence(leaseToken: string | null | undefined, startIndex: number): { sql: string; params: unknown[] } {
    if (!leaseToken) return { sql: '', params: [] };
    return { sql: ` AND lease_token = $${startIndex}`, params: [leaseToken] };
}

/** 任务是否仍持有指定租约（true 表示写回被允许）。 */
export async function holdsAiJobLease(
    jobId: string,
    leaseToken: string | null | undefined,
    database: AiJobDb = pool,
): Promise<boolean> {
    if (!leaseToken) return true;
    const result = await database.query(
        `SELECT 1 FROM resource_ai_jobs WHERE id = $1 AND lease_token = $2`, [jobId, leaseToken]);
    return Boolean(result.rowCount);
}

/**
 * 标记任务成功。
 *
 * 带 `leaseToken` 时做租约栅栏：租约过期被他人重领后，原 worker 的写回命中 0 行，
 * 不会覆盖新持有者的结论（P1-01）。
 */
export async function markAiJobSucceeded(
    input: {
        jobId: string;
        result: Record<string, unknown>;
        durationMs?: number | null;
        promptEvalCount?: number | null;
        evalCount?: number | null;
        modelDigest?: string | null;
        leaseToken?: string | null;
    },
    database: AiJobDb = pool,
): Promise<boolean> {
    const fence = leaseFence(input.leaseToken, 7);
    const result = await database.query(`UPDATE resource_ai_jobs
        SET status = 'succeeded', result = $2::jsonb, error_code = NULL, error_detail = NULL,
            duration_ms = $3, prompt_eval_count = $4, eval_count = $5,
            model_digest = COALESCE($6, model_digest),
            completed_at = now(), updated_at = now()
        WHERE id = $1${fence.sql}`,
    [input.jobId, JSON.stringify(input.result), input.durationMs ?? null,
        input.promptEvalCount ?? null, input.evalCount ?? null, input.modelDigest ?? null,
        ...fence.params]);
    return Boolean(result.rowCount);
}

/** 标记任务失败（可重试则退避重排，不可重试或达到上限则 dead）。 */
export async function markAiJobFailed(
    input: {
        jobId: string;
        attempts: number;
        maxAttempts: number;
        retryable: boolean;
        errorCode: string;
        errorDetail: string;
        baseMs?: number;
        maxMs?: number;
        leaseToken?: string | null;
    },
    database: AiJobDb = pool,
): Promise<{ status: AiJobStatus; backoffMs: number }> {
    const resolution = resolveAiJobFailure({
        attempts: input.attempts,
        maxAttempts: input.maxAttempts,
        retryable: input.retryable,
        baseMs: input.baseMs,
        maxMs: input.maxMs,
    });
    if (resolution.status === 'dead') {
        // dead 分支没有退避参数，租约令牌从 $4 开始（原实现写成 $5，参数个数对不上，
        // 任务达到最大尝试次数时会直接 SQL 报错、永远进不了 dead 状态）。
        const deadFence = leaseFence(input.leaseToken, 4);
        await database.query(`UPDATE resource_ai_jobs
            SET status = 'dead', error_code = $2, error_detail = $3, completed_at = now(), updated_at = now()
            WHERE id = $1${deadFence.sql}`, [input.jobId, input.errorCode, input.errorDetail, ...deadFence.params]);
    } else {
        const fence = leaseFence(input.leaseToken, 5);
        await database.query(`UPDATE resource_ai_jobs
            SET status = 'failed', error_code = $2, error_detail = $3,
                available_at = now() + ($4::bigint * interval '1 millisecond'), updated_at = now()
            WHERE id = $1${fence.sql}`, [input.jobId, input.errorCode, input.errorDetail, resolution.backoffMs, ...fence.params]);
    }
    return resolution;
}

/** 标记任务取消（授权被撤销、来源暂停等）。 */
export async function markAiJobCancelled(
    input: { jobId: string; errorCode: string; errorDetail: string; leaseToken?: string | null },
    database: AiJobDb = pool,
): Promise<void> {
    const fence = leaseFence(input.leaseToken, 4);
    await database.query(`UPDATE resource_ai_jobs
        SET status = 'cancelled', error_code = $2, error_detail = $3, completed_at = now(), updated_at = now()
        WHERE id = $1 AND status IN ('queued','failed','running')${fence.sql}`,
    [input.jobId, input.errorCode, input.errorDetail, ...fence.params]);
}

/** 标记任务被取代（目标版本已变化）。 */
export async function markAiJobSuperseded(
    input: { jobId: string; errorCode: string; errorDetail: string; leaseToken?: string | null },
    database: AiJobDb = pool,
): Promise<void> {
    const fence = leaseFence(input.leaseToken, 4);
    await database.query(`UPDATE resource_ai_jobs
        SET status = 'superseded', error_code = $2, error_detail = $3, completed_at = now(), updated_at = now()
        WHERE id = $1 AND status IN ('queued','failed','running')${fence.sql}`,
    [input.jobId, input.errorCode, input.errorDetail, ...fence.params]);
}

/**
 * 读取目标当前修订号。
 *
 * 目标不存在或目标域尚未落地时返回 null（调用方据此判定为不可处理，而不是放行）。
 *
 * 图片目标域（image_usage）依赖迁移 2026121620_m6_image_usage_revision.sql 提供的
 * `review_version` 列：表或列尚未落地时同样返回 null，**不得**回落到伪造的版本号 1
 * （否则旧建议会被误判为仍然有效）。
 */
export async function loadAiTargetRevision(
    targetType: AiTargetType,
    targetId: string,
    database: AiJobDb = pool,
): Promise<string | null> {
    if (targetType === 'candidate') {
        const result = await database.query(
            'SELECT review_version, applied_raw_revision_id FROM resource_candidates WHERE id = $1', [targetId]);
        const row = result.rows[0];
        if (!row) return null;
        return computeAiTargetRevision({
            reviewVersion: Number(row.review_version ?? 1),
            appliedRawRevisionId: row.applied_raw_revision_id ? String(row.applied_raw_revision_id) : null,
        });
    }
    if (targetType !== 'image_usage') return null;
    // 目标域可能尚未落地：表不存在（to_regclass 为空）或缺少 review_version 列（迁移未应用），
    // 两种情况都判定为不可处理，而不是让查询抛 42703 或伪造版本号。
    const table = await database.query(
        `SELECT to_regclass('public.resource_image_usages') AS reg,
                EXISTS (
                    SELECT 1 FROM information_schema.columns
                     WHERE table_schema = 'public'
                       AND table_name = 'resource_image_usages'
                       AND column_name = 'review_version'
                ) AS has_review_version`);
    if (!table.rows[0]?.reg || !table.rows[0]?.has_review_version) return null;
    const result = await database.query(
        'SELECT review_version, source_revision_id FROM resource_image_usages WHERE id = $1', [targetId]);
    const row = result.rows[0];
    if (!row) return null;
    return computeAiTargetRevision({
        reviewVersion: Number(row.review_version ?? 1),
        appliedRawRevisionId: row.source_revision_id ? String(row.source_revision_id) : null,
    });
}

/** 读取单个任务。 */
export async function getAiJob(jobId: string, database: AiJobDb = pool): Promise<AiJobRecord | null> {    const result = await database.query(`SELECT ${SELECT_COLUMNS} FROM resource_ai_jobs WHERE id = $1`, [jobId]);
    if (!result.rowCount) return null;
    return mapRow(result.rows[0]);
}

/** 任务列表过滤条件。 */
export interface AiJobListFilter {
    targetType?: AiTargetType;
    targetId?: string;
    status?: AiJobStatus;
    task?: AiTask;
    limit?: number;
}

/** 列出任务（按创建时间倒序）。 */
export async function listAiJobs(filter: AiJobListFilter = {}, database: AiJobDb = pool): Promise<AiJobRecord[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (filter.targetType) { params.push(filter.targetType); conditions.push(`target_type = $${params.length}`); }
    if (filter.targetId) { params.push(filter.targetId); conditions.push(`target_id = $${params.length}`); }
    if (filter.status) { params.push(filter.status); conditions.push(`status = $${params.length}`); }
    if (filter.task) { params.push(filter.task); conditions.push(`task = $${params.length}`); }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(Math.min(200, Math.max(1, Math.floor(filter.limit ?? 50))));
    const result = await database.query(
        `SELECT ${SELECT_COLUMNS} FROM resource_ai_jobs ${where} ORDER BY created_at DESC LIMIT $${params.length}`,
        params);
    return result.rows.map(mapRow);
}
