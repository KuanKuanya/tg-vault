import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { transaction } from '../../db/transaction.js';

/**
 * M7 多来源历史批次台账（总方案 §15.1「多来源历史批次」、§12.3「按来源统计采集产出与来源质量」、
 * §15.2「批次失败不阻塞新采集」）。
 *
 * 职责边界（不得重复建设状态机）：
 * - 批次是**汇总视图**：来源自身状态仍在 `resource_sources.health_state`，
 *   采集任务状态仍在 `resource_collection_tasks`；本模块只读回任务结果并汇总，
 *   绝不改写来源健康度、绝不改写任务状态机、绝不代替任务队列做领取决策；
 * - 批次失败只体现在批次台账里：某个来源失败 / 被限频 / 熔断时，原因码进入
 *   `failure_summary`，编排继续下一个来源；批次自身的失败也不得阻断新采集任务的入队与领取；
 * - 批次记账使用**短事务**（行锁 + 纯函数推导 + 单条 UPDATE），
 *   采集本身（可能调用外部网络）一律在事务之外执行。
 *
 * 计数口径：
 * - `source_count`  本批次记录过结论的来源数（去重）；
 * - `task_count`    本批次记录过结论的采集任务数（去重）；
 * - `success_count` 采集成功的来源结论数；
 * - `failure_count` 非成功的来源结论数（失败或被门禁跳过）；
 * - `skipped_count` 其中因门禁拦截而**未实际采集**的数量（限频、熔断、来源停用等）；
 * - `items_total`   采集到的条目总数；`items_ingested` 实际入库（新增修订）条目数；
 * - `failure_summary` 非成功结论的原因码聚合（如 {"SOURCE_RATE_LIMITED": 3}）。
 *
 * 幂等：
 * - `batch_key` 唯一：同键重复开启复用既有批次（不新建、不清零已有计数）；
 * - 同一 `taskId` 重复记账不重复累计；
 * - 同一 `sourceId` 的来源级结论重复记账不重复累计。
 */

/** 批次状态：running → succeeded / partial / failed（cancelled 预留人工中止语义）。 */
export type ScaleBatchState = 'running' | 'succeeded' | 'partial' | 'failed' | 'cancelled';

/** 结论类型：成功 / 失败 / 跳过。 */
export type ScaleBatchOutcomeStatus = 'succeeded' | 'failed' | 'skipped';

/** 可写句柄：连接池或事务客户端。 */
export type ScaleBatchDb = Pool | PoolClient;

/** 批次台账行（对外视图）。 */
export interface ScaleBatchRecord {
    id: string;
    batchKey: string;
    scopeKey: string;
    sourceKind: string | null;
    windowStart: string;
    windowEnd: string;
    state: ScaleBatchState;
    sourceCount: number;
    taskCount: number;
    successCount: number;
    failureCount: number;
    skippedCount: number;
    itemsTotal: number;
    itemsIngested: number;
    durationMs: number | null;
    /** 非成功结论的原因码聚合，例如 {"SOURCE_RATE_LIMITED": 3}。 */
    failureSummary: Record<string, number>;
    /** 本批次涉及的采集任务 id。 */
    taskIds: string[];
    /** 本批次记录过结论的来源 id。 */
    sourceIds: string[];
    startedAt: string;
    finishedAt: string | null;
    createdBy: string;
    requestId: string | null;
    createdAt: string;
    updatedAt: string;
}

/** 批次聚合量（纯函数推导的输入与输出）。 */
export interface ScaleBatchAggregate {
    taskIds: string[];
    sourceIds: string[];
    sourceCount: number;
    taskCount: number;
    successCount: number;
    failureCount: number;
    skippedCount: number;
    itemsTotal: number;
    itemsIngested: number;
    failureSummary: Record<string, number>;
}

/** 一条批次结论。 */
export interface ScaleBatchOutcome {
    /** 采集任务 id（来源级结论为空）。 */
    taskId?: string | null;
    /** 来源 id（用于来源维度统计与幂等判定）。 */
    sourceId?: string | null;
    /** 结论类型。 */
    status: ScaleBatchOutcomeStatus;
    itemsTotal?: number | null;
    itemsIngested?: number | null;
    /** 非成功结论的原因码（稳定错误码）。 */
    reasonCode?: string | null;
}

/** 服务端错误：带稳定错误码与 HTTP 状态。 */
export class ScaleBatchError extends Error {
    constructor(message: string, readonly statusCode = 400, readonly code = 'INVALID_REQUEST') {
        super(message);
        this.name = 'ScaleBatchError';
    }
}

type BatchRow = {
    id: string;
    batch_key: string;
    scope_key: string;
    source_kind: string | null;
    window_start: Date;
    window_end: Date;
    state: string;
    source_count: number;
    task_count: number;
    success_count: number;
    failure_count: number;
    skipped_count: number;
    items_total: number;
    items_ingested: number;
    duration_ms: string | number | null;
    failure_summary: Record<string, unknown> | null;
    task_ids: unknown;
    source_ids: unknown;
    started_at: Date;
    finished_at: Date | null;
    created_by: string;
    request_id: string | null;
    created_at: Date;
    updated_at: Date;
};

const BATCH_COLUMNS = `id, batch_key, scope_key, source_kind, window_start, window_end, state,
    source_count, task_count, success_count, failure_count, skipped_count,
    items_total, items_ingested, duration_ms, failure_summary, task_ids, source_ids,
    started_at, finished_at, created_by, request_id, created_at, updated_at`;

/* -------------------------------------------------------------------------- */
/* 纯函数：状态推导、原因码聚合、幂等判定                                       */
/* -------------------------------------------------------------------------- */

/**
 * 按结果推导批次状态。
 *
 * - 没有任何结论（sourceCount = 0）→ `failed`：没有采集证据就不谎报成功；
 * - 全部成功 → `succeeded`；
 * - 有成功也有失败或跳过 → `partial`；
 * - 没有成功且存在失败或跳过 → `failed`。
 */
export function deriveScaleBatchState(counts: {
    sourceCount: number;
    successCount: number;
    failureCount: number;
    skippedCount: number;
}): ScaleBatchState {
    if (counts.sourceCount <= 0) return 'failed';
    const problems = counts.failureCount + counts.skippedCount;
    if (problems === 0 && counts.successCount > 0) return 'succeeded';
    if (counts.successCount > 0) return 'partial';
    return 'failed';
}

/** 空批次的原因码（没有任何采集结论时写入失败摘要，避免无解释的失败状态）。 */
export const EMPTY_BATCH_REASON_CODE = 'BATCH_NO_SOURCE';

/** 失败原因码聚合：同码计数加一。 */
export function nextFailureSummary(
    current: Record<string, number>,
    reasonCode: string,
): Record<string, number> {
    const key = reasonCode.trim() || 'SOURCE_FAILED';
    const previous = Number(current[key] ?? 0);
    return { ...current, [key]: (Number.isFinite(previous) ? previous : 0) + 1 };
}

/** 任务幂等判定：同一 taskId 不得重复记账。 */
export function hasTaskOutcome(taskIds: readonly string[], taskId: string): boolean {
    return taskIds.includes(taskId);
}

/** 来源幂等判定：同一 sourceId 只记一条来源级结论。 */
export function hasSourceOutcome(sourceIds: readonly string[], sourceId: string): boolean {
    return sourceIds.includes(sourceId);
}

/**
 * 把一条结论应用到批次聚合量上（纯函数，SQL 层与本函数保持同一语义）。
 *
 * 幂等规则：
 * - 结论带 taskId 且该任务已记账 → 不重复累计；
 * - 来源级结论（无 taskId）的 sourceId 已记账 → 不重复累计。
 */
export function applyScaleBatchOutcome(
    aggregate: ScaleBatchAggregate,
    outcome: ScaleBatchOutcome,
): { changed: boolean; next: ScaleBatchAggregate } {
    const taskId = outcome.taskId ?? null;
    const sourceId = outcome.sourceId ?? null;
    // 成功结论必须来自真实采集任务（没有证据不是好证据）。
    if (outcome.status === 'succeeded' && !taskId) {
        throw new ScaleBatchError('成功结论必须绑定采集任务', 400, 'INVALID_REQUEST');
    }
    if (taskId && hasTaskOutcome(aggregate.taskIds, taskId)) return { changed: false, next: aggregate };
    if (!taskId && sourceId && hasSourceOutcome(aggregate.sourceIds, sourceId)) {
        return { changed: false, next: aggregate };
    }

    const itemsTotal = Number(outcome.itemsTotal ?? 0);
    const itemsIngested = Number(outcome.itemsIngested ?? 0);
    const taskIds = taskId ? [...aggregate.taskIds, taskId] : [...aggregate.taskIds];
    const sourceIds = sourceId && !hasSourceOutcome(aggregate.sourceIds, sourceId)
        ? [...aggregate.sourceIds, sourceId]
        : [...aggregate.sourceIds];
    const next: ScaleBatchAggregate = {
        taskIds,
        sourceIds,
        sourceCount: sourceIds.length,
        taskCount: taskIds.length,
        successCount: aggregate.successCount + (outcome.status === 'succeeded' ? 1 : 0),
        failureCount: aggregate.failureCount + (outcome.status === 'failed' ? 1 : 0),
        skippedCount: aggregate.skippedCount + (outcome.status === 'skipped' ? 1 : 0),
        itemsTotal: aggregate.itemsTotal + (Number.isFinite(itemsTotal) ? Math.max(0, itemsTotal) : 0),
        itemsIngested: aggregate.itemsIngested + (Number.isFinite(itemsIngested) ? Math.max(0, itemsIngested) : 0),
        failureSummary: { ...aggregate.failureSummary },
    };
    if (outcome.status !== 'succeeded') {
        const reason = outcome.reasonCode?.trim()
            || (outcome.status === 'skipped' ? 'SOURCE_SKIPPED' : 'SOURCE_FAILED');
        next.failureSummary = nextFailureSummary(next.failureSummary, reason);
    }
    return { changed: true, next };
}

/** 批次键：同一 scope + 同一时间窗得到同一批次键（重复触发复用既有批次）。 */
export function buildScaleBatchKey(
    scopeKey: string,
    windowStart: Date | string,
    windowEnd: Date | string,
    discriminator = '',
): string {
    const start = toIso(windowStart);
    const end = toIso(windowEnd);
    const hash = createHash('sha256')
        .update(`${scopeKey}|${start}|${end}|${discriminator}`)
        .digest('hex')
        .slice(0, 16);
    return `batch:${scopeKey}:${start}:${end}:${hash}`;
}

/* -------------------------------------------------------------------------- */
/* 记录与查询                                                                  */
/* -------------------------------------------------------------------------- */

function toIso(value: Date | string): string {
    const date = value instanceof Date ? value : new Date(String(value));
    if (Number.isNaN(date.getTime())) throw new ScaleBatchError('时间无效', 400, 'INVALID_REQUEST');
    return date.toISOString();
}

function toNumber(value: unknown): number {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
}

function toStringArray(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    return value.map(item => String(item));
}

function toSummary(value: unknown): Record<string, number> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const result: Record<string, number> = {};
    for (const [key, count] of Object.entries(value as Record<string, unknown>)) {
        const parsed = Number(count);
        if (Number.isFinite(parsed)) result[key] = parsed;
    }
    return result;
}

function toRecord(row: BatchRow): ScaleBatchRecord {
    return {
        id: row.id,
        batchKey: row.batch_key,
        scopeKey: row.scope_key,
        sourceKind: row.source_kind,
        windowStart: row.window_start.toISOString(),
        windowEnd: row.window_end.toISOString(),
        state: row.state as ScaleBatchState,
        sourceCount: Number(row.source_count),
        taskCount: Number(row.task_count),
        successCount: Number(row.success_count),
        failureCount: Number(row.failure_count),
        skippedCount: Number(row.skipped_count),
        itemsTotal: Number(row.items_total),
        itemsIngested: Number(row.items_ingested),
        durationMs: row.duration_ms === null || row.duration_ms === undefined
            ? null
            : Number(row.duration_ms),
        failureSummary: toSummary(row.failure_summary),
        taskIds: toStringArray(row.task_ids),
        sourceIds: toStringArray(row.source_ids),
        startedAt: row.started_at.toISOString(),
        finishedAt: row.finished_at ? row.finished_at.toISOString() : null,
        createdBy: row.created_by,
        requestId: row.request_id,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
    };
}

function toAggregate(row: BatchRow): ScaleBatchAggregate {
    return {
        taskIds: toStringArray(row.task_ids),
        sourceIds: toStringArray(row.source_ids),
        sourceCount: Number(row.source_count),
        taskCount: Number(row.task_count),
        successCount: Number(row.success_count),
        failureCount: Number(row.failure_count),
        skippedCount: Number(row.skipped_count),
        itemsTotal: Number(row.items_total),
        itemsIngested: Number(row.items_ingested),
        failureSummary: toSummary(row.failure_summary),
    };
}

/** 连接池没有 release()，事务客户端才有：据此区分两者。 */
function isPool(db: ScaleBatchDb): db is Pool {
    const candidate = db as unknown as { connect?: unknown; release?: unknown };
    return typeof candidate.connect === 'function' && typeof candidate.release !== 'function';
}

/** 传入连接池时开启短事务；传入事务客户端时由调用方持有事务。 */
async function withBatchTransaction<Result>(
    db: ScaleBatchDb,
    operation: (client: PoolClient) => Promise<Result>,
): Promise<Result> {
    if (isPool(db)) return transaction(db, operation);
    return operation(db);
}

function requireText(value: unknown, label: string, maxLength = 500): string {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
        throw new ScaleBatchError(`${label}无效`, 400, 'INVALID_REQUEST');
    }
    return value.trim();
}

/** 开启批次的入参。 */
export interface StartScaleBatchInput {
    batchKey: string;
    scopeKey: string;
    sourceKind?: string | null;
    windowStart: Date | string;
    windowEnd: Date | string;
    createdBy?: string | null;
    requestId?: string | null;
}

/**
 * 开启一个批次。
 *
 * 幂等：`batch_key` 已存在时复用既有批次（不新建、不清零已有计数）。
 */
export async function startScaleBatch(
    db: ScaleBatchDb,
    input: StartScaleBatchInput,
): Promise<{ batch: ScaleBatchRecord; created: boolean }> {
    const batchKey = requireText(input.batchKey, '批次键');
    const scopeKey = requireText(input.scopeKey, '批次范围键');
    const windowStart = toIso(input.windowStart);
    const windowEnd = toIso(input.windowEnd);
    if (new Date(windowStart).getTime() >= new Date(windowEnd).getTime()) {
        throw new ScaleBatchError('批次时间窗无效', 400, 'INVALID_REQUEST');
    }
    const createdBy = input.createdBy?.trim() || 'system';
    const requestId = input.requestId?.trim() || null;

    const inserted = await db.query<BatchRow>(
        `INSERT INTO resource_scale_batches
            (batch_key, scope_key, source_kind, window_start, window_end, state,
             created_by, request_id, started_at, created_at, updated_at)
         VALUES ($1, $2, $3, $4::timestamptz, $5::timestamptz, 'running', $6, $7, now(), now(), now())
         ON CONFLICT (batch_key) DO NOTHING
         RETURNING ${BATCH_COLUMNS}`,
        [batchKey, scopeKey, input.sourceKind ?? null, windowStart, windowEnd, createdBy, requestId],
    );
    if (inserted.rows[0]) return { batch: toRecord(inserted.rows[0]), created: true };

    const existing = await db.query<BatchRow>(
        `SELECT ${BATCH_COLUMNS} FROM resource_scale_batches WHERE batch_key = $1`,
        [batchKey],
    );
    if (!existing.rows[0]) {
        throw new ScaleBatchError('批次开启结果无法确认', 500, 'SCALE_BATCH_UNCONFIRMED');
    }
    return { batch: toRecord(existing.rows[0]), created: false };
}

/**
 * 把一个采集任务的结果记入批次（累计计数 + 失败原因码聚合 + 任务 id 列表）。
 *
 * 幂等：同一 `taskId` 重复记账不重复累计。
 */
export async function recordScaleBatchTask(
    db: ScaleBatchDb,
    batchId: string,
    outcome: {
        taskId: string;
        ok: boolean;
        sourceId?: string | null;
        itemsTotal?: number | null;
        itemsIngested?: number | null;
        reasonCode?: string | null;
    },
): Promise<ScaleBatchRecord> {
    const taskId = requireText(outcome.taskId, '任务 ID');
    return recordOutcome(db, batchId, {
        taskId,
        sourceId: outcome.sourceId ?? null,
        status: outcome.ok ? 'succeeded' : 'failed',
        itemsTotal: outcome.itemsTotal ?? null,
        itemsIngested: outcome.itemsIngested ?? null,
        reasonCode: outcome.reasonCode ?? null,
    });
}

/**
 * 记录一条来源级结论（来源未实际采集：门禁拦截、来源类型未启用、来源已停用等）。
 *
 * 幂等：同一 `sourceId` 只记一条来源级结论。
 */
export async function recordScaleBatchSourceOutcome(
    db: ScaleBatchDb,
    batchId: string,
    outcome: {
        sourceId: string;
        status: Extract<ScaleBatchOutcomeStatus, 'failed' | 'skipped'>;
        reasonCode?: string | null;
    },
): Promise<ScaleBatchRecord> {
    const sourceId = requireText(outcome.sourceId, '来源 ID');
    return recordOutcome(db, batchId, {
        taskId: null,
        sourceId,
        status: outcome.status,
        reasonCode: outcome.reasonCode ?? null,
    });
}

async function recordOutcome(
    db: ScaleBatchDb,
    batchId: string,
    outcome: ScaleBatchOutcome,
): Promise<ScaleBatchRecord> {
    const id = requireText(batchId, '批次 ID');
    return withBatchTransaction(db, async client => {
        const locked = await client.query<BatchRow>(
            `SELECT ${BATCH_COLUMNS} FROM resource_scale_batches WHERE id = $1::uuid FOR UPDATE`,
            [id],
        );
        const row = locked.rows[0];
        if (!row) throw new ScaleBatchError('批次不存在', 404, 'SCALE_BATCH_NOT_FOUND');

        const aggregate = toAggregate(row);
        const { changed, next } = applyScaleBatchOutcome(aggregate, outcome);
        // 幂等命中：重复记账不重复累计，直接返回当前批次（已收口的批次同样如此）。
        if (!changed) return toRecord(row);
        if (row.state !== 'running') {
            throw new ScaleBatchError('批次已收口，不能继续记账', 409, 'SCALE_BATCH_CLOSED');
        }
        const updated = await client.query<BatchRow>(
            `UPDATE resource_scale_batches
                SET source_count = $2, task_count = $3, success_count = $4, failure_count = $5,
                    skipped_count = $6, items_total = $7, items_ingested = $8,
                    failure_summary = $9::jsonb, task_ids = $10::jsonb, source_ids = $11::jsonb,
                    updated_at = now()
              WHERE id = $1::uuid
              RETURNING ${BATCH_COLUMNS}`,
            [
                id,
                next.sourceCount,
                next.taskCount,
                next.successCount,
                next.failureCount,
                next.skippedCount,
                next.itemsTotal,
                next.itemsIngested,
                JSON.stringify(next.failureSummary),
                JSON.stringify(next.taskIds),
                JSON.stringify(next.sourceIds),
            ],
        );
        if (!updated.rows[0]) throw new ScaleBatchError('批次记账结果无法确认', 500, 'SCALE_BATCH_UNCONFIRMED');
        return toRecord(updated.rows[0]);
    });
}

/**
 * 收口批次：按结果算 `succeeded` / `partial` / `failed`，写 `finished_at` 与 `duration_ms`。
 *
 * 幂等：已收口的批次再次收口直接返回原样，不改写结束时间。
 */
export async function finishScaleBatch(
    db: ScaleBatchDb,
    batchId: string,
): Promise<ScaleBatchRecord> {
    const id = requireText(batchId, '批次 ID');
    return withBatchTransaction(db, async client => {
        const locked = await client.query<BatchRow>(
            `SELECT ${BATCH_COLUMNS} FROM resource_scale_batches WHERE id = $1::uuid FOR UPDATE`,
            [id],
        );
        const row = locked.rows[0];
        if (!row) throw new ScaleBatchError('批次不存在', 404, 'SCALE_BATCH_NOT_FOUND');
        if (row.state !== 'running') return toRecord(row);

        const aggregate = toAggregate(row);
        const state = deriveScaleBatchState(aggregate);
        // 空批次（没有任何采集结论）必须给出原因码，避免出现无解释的失败状态。
        const failureSummary = aggregate.sourceCount === 0
            ? nextFailureSummary(aggregate.failureSummary, EMPTY_BATCH_REASON_CODE)
            : aggregate.failureSummary;
        const updated = await client.query<BatchRow>(
            `UPDATE resource_scale_batches
                SET state = $2,
                    failure_summary = $3::jsonb,
                    finished_at = now(),
                    duration_ms = GREATEST(0, (EXTRACT(EPOCH FROM (now() - started_at)) * 1000)::bigint),
                    updated_at = now()
              WHERE id = $1::uuid
              RETURNING ${BATCH_COLUMNS}`,
            [id, state, JSON.stringify(failureSummary)],
        );
        if (!updated.rows[0]) throw new ScaleBatchError('批次收口结果无法确认', 500, 'SCALE_BATCH_UNCONFIRMED');
        return toRecord(updated.rows[0]);
    });
}

/** 批次列表过滤条件。 */
export interface ListScaleBatchesFilters {
    scopeKey?: string | null;
    state?: string | null;
    sourceKind?: string | null;
    /** 按 `started_at` 下界过滤（ISO 时间）。 */
    from?: string | null;
    /** 按 `started_at` 上界过滤（ISO 时间）。 */
    to?: string | null;
    limit?: number | null;
    offset?: number | null;
}

/** 按 scope / 状态 / 来源类型 / 时间窗口分页查询批次。 */
export async function listScaleBatches(
    db: ScaleBatchDb,
    filters: ListScaleBatchesFilters = {},
): Promise<{ items: ScaleBatchRecord[]; total: number; limit: number; offset: number }> {
    const limit = Math.min(Math.max(Number(filters.limit ?? 50), 1), 200);
    const offset = Math.max(Number(filters.offset ?? 0), 0);
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (filters.scopeKey) {
        params.push(filters.scopeKey.trim());
        conditions.push(`scope_key = $${params.length}`);
    }
    if (filters.state) {
        params.push(filters.state.trim());
        conditions.push(`state = $${params.length}`);
    }
    if (filters.sourceKind) {
        params.push(filters.sourceKind.trim());
        conditions.push(`source_kind = $${params.length}`);
    }
    if (filters.from) {
        params.push(toIso(filters.from));
        conditions.push(`started_at >= $${params.length}::timestamptz`);
    }
    if (filters.to) {
        params.push(toIso(filters.to));
        conditions.push(`started_at <= $${params.length}::timestamptz`);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const [rows, counted] = await Promise.all([
        db.query<BatchRow>(
            `SELECT ${BATCH_COLUMNS} FROM resource_scale_batches ${where}
              ORDER BY started_at DESC, id DESC
              LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
            [...params, limit, offset],
        ),
        db.query<{ count: number }>(
            `SELECT count(*)::int AS count FROM resource_scale_batches ${where}`,
            params,
        ),
    ]);
    return {
        items: rows.rows.map(toRecord),
        total: Number(counted.rows[0]?.count ?? 0),
        limit,
        offset,
    };
}

/** 批次任务明细（回读既有采集任务表，批次自身不改写任务状态）。 */
export interface ScaleBatchTaskDetail {
    id: string;
    sourceId: string;
    sourceKind: string | null;
    state: string;
    errorCode: string | null;
    itemsTotal: number | null;
    itemsIngested: number | null;
    finishedAt: string | null;
}

/** 批次详情视图。 */
export interface ScaleBatchDetail {
    batch: ScaleBatchRecord;
    tasks: ScaleBatchTaskDetail[];
}

/** 读取批次详情（含任务明细）。 */
export async function getScaleBatch(
    db: ScaleBatchDb,
    batchId: string,
): Promise<ScaleBatchDetail | null> {
    const id = requireText(batchId, '批次 ID');
    const result = await db.query<BatchRow>(
        `SELECT ${BATCH_COLUMNS} FROM resource_scale_batches WHERE id = $1::uuid`,
        [id],
    );
    const row = result.rows[0];
    if (!row) return null;
    const batch = toRecord(row);
    const tasks: ScaleBatchTaskDetail[] = [];
    if (batch.taskIds.length) {
        const taskRows = await db.query<{
            id: string;
            source_id: string;
            source_kind: string | null;
            state: string;
            error_code: string | null;
            stats: Record<string, unknown> | null;
            finished_at: Date | null;
        }>(
            `SELECT id, source_id, source_kind, state, error_code, stats, finished_at
               FROM resource_collection_tasks
              WHERE id::text = ANY($1::text[])`,
            [batch.taskIds],
        );
        const byId = new Map(taskRows.rows.map(task => [task.id, task]));
        for (const taskId of batch.taskIds) {
            const task = byId.get(taskId);
            if (!task) continue;
            const stats = task.stats ?? {};
            tasks.push({
                id: task.id,
                sourceId: task.source_id,
                sourceKind: task.source_kind,
                state: task.state,
                errorCode: task.error_code,
                itemsTotal: typeof stats.itemCount === 'number' ? stats.itemCount : null,
                itemsIngested: typeof stats.revisionsCreated === 'number' ? stats.revisionsCreated : null,
                finishedAt: task.finished_at ? task.finished_at.toISOString() : null,
            });
        }
    }
    return { batch, tasks };
}
