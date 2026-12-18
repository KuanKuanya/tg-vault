import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { CollectorError } from './adapters/collectorTypes.js';

/**
 * M6 采集死信（总方案 §5.2「错误隔离」、§15.4「解析失败进入可重试/死信并保留原始快照」）。
 *
 * 单条采集/解析失败写死信，不阻塞整批；死信保留原始修订引用与上下文，
 * 可人工重试（生成新的采集任务）或丢弃。
 */

export type DeadLetterDb = Pool | PoolClient;

export interface DeadLetterRecord {
    id: string;
    taskId: string | null;
    sourceId: string;
    streamKey: string;
    externalKey: string | null;
    rawRevisionId: string | null;
    reasonCode: string;
    attempts: number;
    state: string;
    errorMessage: string | null;
    context: Record<string, unknown>;
    firstFailedAt: string;
    lastFailedAt: string;
    resolvedAt: string | null;
    resolvedBy: string | null;
    resolutionReason: string | null;
    createdAt: string;
    updatedAt: string;
}

type DeadLetterRow = {
    id: string;
    task_id: string | null;
    source_id: string;
    stream_key: string;
    external_key: string | null;
    raw_revision_id: string | null;
    reason_code: string;
    attempts: number;
    state: string;
    error_message: string | null;
    context: Record<string, unknown> | null;
    first_failed_at: Date;
    last_failed_at: Date;
    resolved_at: Date | null;
    resolved_by: string | null;
    resolution_reason: string | null;
    created_at: Date;
    updated_at: Date;
};

const DEAD_LETTER_COLUMNS = `id, task_id, source_id, stream_key, external_key, raw_revision_id, reason_code,
    attempts, state, error_message, context, first_failed_at, last_failed_at,
    resolved_at, resolved_by, resolution_reason, created_at, updated_at`;

function toRecord(row: DeadLetterRow): DeadLetterRecord {
    return {
        id: row.id,
        taskId: row.task_id,
        sourceId: row.source_id,
        streamKey: row.stream_key,
        externalKey: row.external_key,
        rawRevisionId: row.raw_revision_id,
        reasonCode: row.reason_code,
        attempts: Number(row.attempts),
        state: row.state,
        errorMessage: row.error_message,
        context: row.context ?? {},
        firstFailedAt: row.first_failed_at.toISOString(),
        lastFailedAt: row.last_failed_at.toISOString(),
        resolvedAt: row.resolved_at ? row.resolved_at.toISOString() : null,
        resolvedBy: row.resolved_by,
        resolutionReason: row.resolution_reason,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
    };
}

export interface RecordDeadLetterInput {
    taskId?: string | null;
    sourceId: string;
    streamKey?: string | null;
    externalKey?: string | null;
    rawRevisionId?: string | null;
    reasonCode: string;
    errorMessage?: string | null;
    context?: Record<string, unknown> | null;
}

/**
 * 记录一条死信。
 *
 * 同一 `(source_id, stream_key, external_key, reason_code)` 重复失败只累加次数，
 * 不产生重复行，便于运营按根因聚合。
 */
export async function recordDeadLetter(
    db: DeadLetterDb,
    input: RecordDeadLetterInput,
): Promise<DeadLetterRecord> {
    const reasonCode = typeof input.reasonCode === 'string' && input.reasonCode.trim()
        ? input.reasonCode.trim()
        : 'SOURCE_ITEM_FAILED';
    const result = await db.query<DeadLetterRow>(
        `INSERT INTO resource_collection_dead_letters
            (task_id, source_id, stream_key, external_key, raw_revision_id, reason_code,
                attempts, state, error_message, context)
         VALUES ($1::uuid, $2::uuid, $3, $4, $5::uuid, $6, 1, 'open', $7, $8::jsonb)
         ON CONFLICT (source_id, stream_key, external_key, reason_code) DO UPDATE
            SET attempts = resource_collection_dead_letters.attempts + 1,
                state = 'open',
                last_failed_at = now(),
                error_message = EXCLUDED.error_message,
                task_id = COALESCE(EXCLUDED.task_id, resource_collection_dead_letters.task_id),
                raw_revision_id = COALESCE(EXCLUDED.raw_revision_id, resource_collection_dead_letters.raw_revision_id),
                context = resource_collection_dead_letters.context || EXCLUDED.context,
                resolved_at = NULL,
                resolved_by = NULL,
                resolution_reason = NULL,
                updated_at = now()
         RETURNING ${DEAD_LETTER_COLUMNS}`,
        [
            input.taskId ?? null,
            input.sourceId,
            input.streamKey ?? 'default',
            input.externalKey ?? null,
            input.rawRevisionId ?? null,
            reasonCode,
            input.errorMessage ?? null,
            JSON.stringify(input.context ?? {}),
        ],
    );
    return toRecord(result.rows[0]);
}

export interface ListDeadLetterFilters {
    sourceId?: string | null;
    state?: string | null;
    reasonCode?: string | null;
    limit?: number;
    offset?: number;
}

/** 列出死信。 */
export async function listDeadLetters(
    db: DeadLetterDb,
    filters: ListDeadLetterFilters = {},
): Promise<{ items: DeadLetterRecord[]; total: number; limit: number; offset: number }> {
    const limit = Math.min(Math.max(Number(filters.limit ?? 50), 1), 200);
    const offset = Math.max(Number(filters.offset ?? 0), 0);
    const params = [filters.sourceId ?? null, filters.state ?? null, filters.reasonCode ?? null];
    const [items, total] = await Promise.all([
        db.query<DeadLetterRow>(
            `SELECT ${DEAD_LETTER_COLUMNS} FROM resource_collection_dead_letters
              WHERE ($1::uuid IS NULL OR source_id = $1)
                AND ($2::text IS NULL OR state = $2)
                AND ($3::text IS NULL OR reason_code = $3)
              ORDER BY last_failed_at DESC, id DESC
              LIMIT $4 OFFSET $5`,
            [...params, limit, offset]),
        db.query<{ count: number }>(
            `SELECT count(*)::int AS count FROM resource_collection_dead_letters
              WHERE ($1::uuid IS NULL OR source_id = $1)
                AND ($2::text IS NULL OR state = $2)
                AND ($3::text IS NULL OR reason_code = $3)`,
            params),
    ]);
    return {
        items: items.rows.map(toRecord),
        total: Number(total.rows[0]?.count ?? 0),
        limit,
        offset,
    };
}

/** 读取单条死信。 */
export async function getDeadLetter(db: DeadLetterDb, id: string): Promise<DeadLetterRecord | null> {
    const result = await db.query<DeadLetterRow>(
        `SELECT ${DEAD_LETTER_COLUMNS} FROM resource_collection_dead_letters WHERE id = $1::uuid`,
        [id],
    );
    return result.rows[0] ? toRecord(result.rows[0]) : null;
}

/** 标记死信已处理（resolved / discarded）。 */
export async function resolveDeadLetter(
    db: DeadLetterDb,
    id: string,
    options: { resolution: 'resolved' | 'discarded'; actor?: string | null; reason?: string | null },
): Promise<DeadLetterRecord> {
    const state = options.resolution === 'discarded' ? 'discarded' : 'resolved';
    const updated = await db.query<DeadLetterRow>(
        `UPDATE resource_collection_dead_letters
            SET state = $2, resolved_at = now(), resolved_by = $3, resolution_reason = $4, updated_at = now()
          WHERE id = $1::uuid
          RETURNING ${DEAD_LETTER_COLUMNS}`,
        [id, state, options.actor ?? null, options.reason ?? null],
    );
    const row = updated.rows[0];
    if (!row) throw new CollectorError('死信不存在', 404, 'DEAD_LETTER_NOT_FOUND');
    return toRecord(row);
}

/**
 * 重试一条死信：生成新的采集任务并把死信标记为 retrying。
 *
 * 新任务走同一套收件事务；内容未变化时不会新增修订（由观察摘要判定）。
 */
export async function retryDeadLetter(
    db: DeadLetterDb,
    id: string,
    options: { actor?: string | null; requestId?: string | null } = {},
): Promise<{ deadLetter: DeadLetterRecord; task: { id: string; state: string; idempotencyKey: string } }> {
    const current = await getDeadLetter(db, id);
    if (!current) throw new CollectorError('死信不存在', 404, 'DEAD_LETTER_NOT_FOUND');
    if (current.state === 'resolved' || current.state === 'discarded') {
        throw new CollectorError('死信已处理，不能重试', 409, 'DEAD_LETTER_RESOLVED');
    }
    // 动态导入避免与采集调度器形成静态循环依赖。
    const { createCollectionTask } = await import('./collectionScheduler.js');
    const created = await createCollectionTask(db, {
        sourceId: current.sourceId,
        streamKey: current.streamKey,
        taskKind: 'manual',
        requestId: options.requestId ?? undefined,
        idempotencyKey: `dead-letter-retry:${current.id}:${current.attempts}:${randomUUID()}`,
        params: {
            deadLetterId: current.id,
            externalKey: current.externalKey,
            reasonCode: current.reasonCode,
            actor: options.actor ?? 'system',
        },
    });
    const updated = await db.query<DeadLetterRow>(
        `UPDATE resource_collection_dead_letters
            SET state = 'retrying', task_id = $2::uuid, updated_at = now()
          WHERE id = $1::uuid
          RETURNING ${DEAD_LETTER_COLUMNS}`,
        [id, created.task.id],
    );
    return {
        deadLetter: toRecord(updated.rows[0]),
        task: {
            id: created.task.id,
            state: created.task.state,
            idempotencyKey: created.task.idempotencyKey,
        },
    };
}
