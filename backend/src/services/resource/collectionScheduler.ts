import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import type { Pool, PoolClient } from 'pg';
import { ingestRawBatch, readCursor, type IngestRawItem } from './rawRevisionService.js';
import { listCollectorAdapterKinds, tryGetCollectorAdapter } from './adapters/collectorRegistry.js';
import './adapters/index.js';
import {
    CollectorError,
    type CollectInput,
    type CollectResult,
    type CollectorAdapter,
    type CollectorContext,
    type CollectedFailure,
    type CollectedRawItem,
    type CollectorSourceKind,
} from './adapters/collectorTypes.js';
import { recordDeadLetter } from './collectionDeadLetterService.js';
import { ingestImages, resolveImageOrigin } from './imageIngestService.js';
import {
    filterItemsByCollectionWindow,
    type CollectionWindow,
} from './collectionWindow.js';

/**
 * M1/M6 采集任务调度器。
 *
 * 对应总方案 §5.2「统一采集管线」：
 *   调度/手工触发 → 创建 resource_collection_tasks（幂等键；流级单并发 + 执行代次）
 *   → 领取租约 → 适配器逐条 collect → 同一事务写快照/修订/解析任务并推进游标 → 解析 Worker 消费。
 *
 * 约束：
 * - 任务状态机与租约判定全部使用数据库时钟 now()；
 * - 同一来源同一流同时至多一个 running 任务（数据库部分唯一索引保证）；
 * - 适配器只负责读取与标准化原始条目，不决定资源类型、审核、发布与分发；
 * - 受限字段（提取码、访问码、分享地址）只参与摘要计算，不进入任务统计与日志。
 * - M6：适配器按**来源类型**（source kind）分发；task_kind 只表示触发方式
 *   （manual / scheduled / backfill）。逐条失败写死信，不阻塞整批；
 *   整批失败仍按既有语义标记任务失败。
 */

export class CollectionSchedulerError extends Error {
    constructor(message: string, readonly statusCode = 409, readonly code = 'INVALID_REQUEST') {
        super(message);
        this.name = 'CollectionSchedulerError';
    }
}

export type CollectionTaskKind = 'scheduled' | 'manual' | 'backfill';

export type CollectionTaskState = 'queued' | 'running' | 'paused' | 'succeeded' | 'failed' | 'cancelled';

export const COLLECTION_TASK_KINDS: readonly CollectionTaskKind[] = ['scheduled', 'manual', 'backfill'];

export interface CollectionTaskRecord {
    id: string;
    sourceId: string;
    /** 来源类型（决定用哪个采集适配器）。 */
    sourceKind: string | null;
    streamKey: string;
    taskKind: CollectionTaskKind;
    state: CollectionTaskState;
    executionGeneration: number;
    requestId: string;
    idempotencyKey: string;
    params: Record<string, unknown>;
    stats: Record<string, unknown>;
    errorCode: string | null;
    errorMessage: string | null;
    startedAt: string | null;
    finishedAt: string | null;
    createdAt: string;
    updatedAt: string;
}

export interface CollectionTaskClaim extends CollectionTaskRecord {
    leaseToken: string;
    leaseExpiresAt: string | null;
}

const DEFAULT_LEASE_MS = 120_000;
const DEFAULT_CLAIM_LIMIT = 5;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type TaskRow = {
    id: string;
    source_id: string;
    source_kind: string | null;
    stream_key: string;
    task_kind: string;
    state: string;
    execution_generation: string | number;
    request_id: string;
    idempotency_key: string;
    params: Record<string, unknown> | null;
    stats: Record<string, unknown> | null;
    error_code: string | null;
    error_message: string | null;
    started_at: Date | null;
    finished_at: Date | null;
    created_at: Date;
    updated_at: Date;
    lease_token: string | null;
    lease_expires_at: Date | null;
};

function requiredText(value: unknown, field: string, maxLength = 500): string {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
        throw new CollectionSchedulerError(`${field} 无效`, 400, 'INVALID_INPUT');
    }
    return value.trim();
}

function requiredUuid(value: unknown, field: string): string {
    const text = requiredText(value, field, 64);
    if (!UUID_PATTERN.test(text)) throw new CollectionSchedulerError(`${field} 无效`, 400, 'INVALID_INPUT');
    return text.toLowerCase();
}

function optionalText(value: unknown, field: string, maxLength = 500): string | null {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string' || value.length > maxLength) {
        throw new CollectionSchedulerError(`${field} 无效`, 400, 'INVALID_INPUT');
    }
    return value;
}

function ensureTaskKind(value: unknown): CollectionTaskKind {
    const text = requiredText(value, '任务类型', 50);
    if (!COLLECTION_TASK_KINDS.includes(text as CollectionTaskKind)) {
        throw new CollectionSchedulerError('任务类型无效', 400, 'INVALID_INPUT');
    }
    return text as CollectionTaskKind;
}

/** 规范化 JSON：对象键按 UTF-16 码元升序排列，jsonb 重排键后仍可逐字节比较。 */
function canonicalJson(value: unknown): string {
    if (value === null || value === undefined) return 'null';
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
    if (typeof value === 'object') {
        const source = value as Record<string, unknown>;
        return `{${Object.keys(source).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(source[key])}`).join(',')}}`;
    }
    return JSON.stringify(value) ?? 'null';
}

function toRecord(row: TaskRow): CollectionTaskRecord {
    return {
        id: row.id,
        sourceId: row.source_id,
        sourceKind: row.source_kind ?? null,
        streamKey: row.stream_key,
        taskKind: row.task_kind as CollectionTaskKind,
        state: row.state as CollectionTaskState,
        executionGeneration: Number(row.execution_generation),
        requestId: row.request_id,
        idempotencyKey: row.idempotency_key,
        params: row.params ?? {},
        stats: row.stats ?? {},
        errorCode: row.error_code,
        errorMessage: row.error_message,
        startedAt: row.started_at ? row.started_at.toISOString() : null,
        finishedAt: row.finished_at ? row.finished_at.toISOString() : null,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
    };
}

const TASK_COLUMNS = `id, source_id, source_kind, stream_key, task_kind, state, execution_generation, request_id,
    idempotency_key, params, stats, error_code, error_message, started_at, finished_at, created_at, updated_at,
    lease_token, lease_expires_at`;

// ---------------------------------------------------------------------------
// 任务生命周期
// ---------------------------------------------------------------------------

export interface CreateCollectionTaskInput {
    sourceId: string;
    streamKey?: string | null;
    taskKind: CollectionTaskKind;
    requestId?: string | null;
    idempotencyKey: string;
    params?: Record<string, unknown> | null;
    actor?: string | null;
}

/**
 * 创建采集任务。同幂等键同参数返回原任务；同幂等键异参数返回 409。
 */
export async function createCollectionTask(
    db: Pool | PoolClient,
    input: CreateCollectionTaskInput,
): Promise<{ task: CollectionTaskRecord; idempotent: boolean }> {
    const sourceId = requiredUuid(input.sourceId, '来源 ID');
    const streamKey = optionalText(input.streamKey, '流键', 500) ?? 'default';
    const taskKind = ensureTaskKind(input.taskKind);
    const requestId = input.requestId ? requiredUuid(input.requestId, '请求 ID') : randomUUID();
    const idempotencyKey = requiredText(input.idempotencyKey, '幂等键', 500);
    const params = input.params ?? {};
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
        throw new CollectionSchedulerError('任务参数无效', 400, 'INVALID_INPUT');
    }
    const inserted = await db.query<TaskRow>(
        `INSERT INTO resource_collection_tasks
            (source_id, source_kind, stream_key, task_kind, request_id, idempotency_key, params, state, created_at, updated_at)
         VALUES ($1::uuid,
            (SELECT k.kind FROM resource_collector_source_kinds k
               JOIN resource_sources s ON s.kind = k.kind
              WHERE s.id = $1::uuid LIMIT 1),
            $2, $3, $4::uuid, $5, $6::jsonb, 'queued', now(), now())
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING ${TASK_COLUMNS}`,
        [sourceId, streamKey, taskKind, requestId, idempotencyKey, JSON.stringify(params)],
    );
    const row = inserted.rows[0];
    if (row) return { task: toRecord(row), idempotent: false };

    const existing = await db.query<TaskRow>(
        `SELECT ${TASK_COLUMNS} FROM resource_collection_tasks WHERE idempotency_key = $1`, [idempotencyKey]);
    const found = existing.rows[0];
    if (!found) throw new CollectionSchedulerError('采集任务创建失败', 500, 'TASK_CREATE_FAILED');
    if (found.source_id !== sourceId || found.stream_key !== streamKey || found.task_kind !== taskKind) {
        throw new CollectionSchedulerError('相同幂等键对应了不同的采集参数', 409, 'IDEMPOTENCY_CONFLICT');
    }
    if (canonicalJson(found.params ?? {}) !== canonicalJson(params)) {
        throw new CollectionSchedulerError('相同幂等键对应了不同的采集参数', 409, 'IDEMPOTENCY_CONFLICT');
    }
    return { task: toRecord(found), idempotent: true };
}

export async function getCollectionTask(db: Pool, taskId: string): Promise<CollectionTaskRecord | null> {
    const id = requiredUuid(taskId, '采集任务 ID');
    const result = await db.query<TaskRow>(
        `SELECT ${TASK_COLUMNS} FROM resource_collection_tasks WHERE id = $1::uuid`, [id]);
    return result.rows[0] ? toRecord(result.rows[0]) : null;
}

export interface ListCollectionTaskFilters {
    sourceId?: string | null;
    streamKey?: string | null;
    state?: string | null;
    limit?: number;
    offset?: number;
}

export async function listCollectionTasks(
    db: Pool,
    filters: ListCollectionTaskFilters = {},
): Promise<{ items: CollectionTaskRecord[]; total: number; limit: number; offset: number }> {
    const limit = Math.min(Math.max(Number(filters.limit ?? 50), 1), 200);
    const offset = Math.max(Number(filters.offset ?? 0), 0);
    const sourceId = filters.sourceId ? requiredUuid(filters.sourceId, '来源 ID') : null;
    const streamKey = optionalText(filters.streamKey, '流键', 500);
    const state = optionalText(filters.state, '任务状态', 50);
    const params = [sourceId, streamKey, state];
    const [items, total] = await Promise.all([
        db.query<TaskRow>(
            `SELECT ${TASK_COLUMNS} FROM resource_collection_tasks
              WHERE ($1::uuid IS NULL OR source_id = $1)
                AND ($2::text IS NULL OR stream_key = $2)
                AND ($3::text IS NULL OR state = $3)
              ORDER BY created_at DESC, id DESC LIMIT $4 OFFSET $5`,
            [...params, limit, offset]),
        db.query<{ count: number }>(
            `SELECT count(*)::int AS count FROM resource_collection_tasks
              WHERE ($1::uuid IS NULL OR source_id = $1)
                AND ($2::text IS NULL OR stream_key = $2)
                AND ($3::text IS NULL OR state = $3)`,
            params),
    ]);
    return {
        items: items.rows.map(toRecord),
        total: Number(total.rows[0]?.count ?? 0),
        limit,
        offset,
    };
}

/**
 * 领取采集任务：queued → running，写入租约令牌与截止时间并递增执行代次。
 * 已处于 running 或终态的任务不可重复领取。
 */
export async function claimCollectionTask(
    db: Pool,
    taskId: string,
    options: { leaseMs?: number } = {},
): Promise<CollectionTaskClaim | null> {
    const id = requiredUuid(taskId, '采集任务 ID');
    const leaseMs = options.leaseMs === undefined ? DEFAULT_LEASE_MS : options.leaseMs;
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1_000) {
        throw new CollectionSchedulerError('租约时长无效', 400, 'INVALID_INPUT');
    }
    const leaseToken = randomUUID();
    const updated = await db.query<TaskRow>(
        `UPDATE resource_collection_tasks
            SET state = 'running',
                lease_token = $2::uuid,
                lease_expires_at = now() + ($3::bigint * interval '1 millisecond'),
                execution_generation = execution_generation + 1,
                started_at = COALESCE(started_at, now()),
                error_code = NULL,
                error_message = NULL,
                updated_at = now()
          WHERE id = $1::uuid AND state = 'queued'
          RETURNING ${TASK_COLUMNS}`,
        [id, leaseToken, leaseMs],
    );
    const row = updated.rows[0];
    if (!row) return null;
    return {
        ...toRecord(row),
        leaseToken,
        leaseExpiresAt: row.lease_expires_at ? row.lease_expires_at.toISOString() : null,
    };
}

/** 采集任务成功收口：释放租约并写入统计。 */
export async function completeCollectionTask(
    db: Pool,
    params: { taskId: string; leaseToken: string; stats?: Record<string, unknown> },
): Promise<CollectionTaskRecord> {
    const taskId = requiredUuid(params.taskId, '采集任务 ID');
    const leaseToken = requiredUuid(params.leaseToken, '租约令牌');
    const updated = await db.query<TaskRow>(
        `UPDATE resource_collection_tasks
            SET state = 'succeeded',
                stats = ($3::jsonb || jsonb_build_object('completedAt', now())),
                lease_token = NULL,
                lease_expires_at = NULL,
                error_code = NULL,
                error_message = NULL,
                finished_at = now(),
                updated_at = now()
          WHERE id = $1::uuid AND lease_token = $2::uuid AND state = 'running'
          RETURNING ${TASK_COLUMNS}`,
        [taskId, leaseToken, JSON.stringify(params.stats ?? {})],
    );
    const row = updated.rows[0];
    if (!row) throw new CollectionSchedulerError('采集任务租约已失效', 409, 'LEASE_LOST');
    return toRecord(row);
}

/** 采集任务失败收口：释放租约并记录失败原因。 */
export async function failCollectionTask(
    db: Pool,
    params: { taskId: string; leaseToken: string; errorCode: string; errorMessage?: string | null },
): Promise<CollectionTaskRecord> {
    const taskId = requiredUuid(params.taskId, '采集任务 ID');
    const leaseToken = requiredUuid(params.leaseToken, '租约令牌');
    const errorCode = requiredText(params.errorCode, '失败码', 100);
    const errorMessage = optionalText(params.errorMessage, '失败原因', 2_000);
    const updated = await db.query<TaskRow>(
        `UPDATE resource_collection_tasks
            SET state = 'failed',
                error_code = $3,
                error_message = $4,
                lease_token = NULL,
                lease_expires_at = NULL,
                finished_at = now(),
                updated_at = now()
          WHERE id = $1::uuid AND lease_token = $2::uuid AND state = 'running'
          RETURNING ${TASK_COLUMNS}`,
        [taskId, leaseToken, errorCode, errorMessage],
    );
    const row = updated.rows[0];
    if (!row) throw new CollectionSchedulerError('采集任务租约已失效', 409, 'LEASE_LOST');
    return toRecord(row);
}

/** 取消尚未开始的采集任务。运行中的任务必须由持有租约的一方收口。 */
export async function cancelCollectionTask(db: Pool, taskId: string): Promise<CollectionTaskRecord> {
    const id = requiredUuid(taskId, '采集任务 ID');
    const updated = await db.query<TaskRow>(
        `UPDATE resource_collection_tasks
            SET state = 'cancelled', lease_token = NULL, lease_expires_at = NULL,
                finished_at = now(), updated_at = now()
          WHERE id = $1::uuid AND state IN ('queued', 'paused')
          RETURNING ${TASK_COLUMNS}`,
        [id],
    );
    const row = updated.rows[0];
    if (!row) throw new CollectionSchedulerError('采集任务不可取消', 409, 'TASK_NOT_CANCELLABLE');
    return toRecord(row);
}

/**
 * 回收过期租约：running 且租约已过期的任务重新排队，交由下一次领取接手。
 * 旧执行代次不得覆盖新结果（ingestRawBatch 会校验执行代次）。
 */
export async function recoverExpiredCollectionTasks(db: Pool): Promise<number> {
    const result = await db.query(
        `UPDATE resource_collection_tasks
            SET state = 'queued',
                lease_token = NULL,
                lease_expires_at = NULL,
                error_code = 'LEASE_EXPIRED',
                error_message = '采集租约过期，任务已重新排队',
                updated_at = now()
          WHERE state = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= now()`,
    );
    return result.rowCount ?? 0;
}

// ---------------------------------------------------------------------------
// 适配器与调度
// ---------------------------------------------------------------------------

export interface CollectionFetchResult {
    items: IngestRawItem[];
    cursorAfter: unknown;
}

export interface CollectionAdapterContext {
    task: CollectionTaskClaim;
    db: Pool;
}

export type CollectionAdapter = (context: CollectionAdapterContext) => Promise<CollectionFetchResult>;

const adapters = new Map<CollectionTaskKind, CollectionAdapter>();

/** 注册采集适配器。适配器只读取与标准化原始条目，不做业务判定。 */
export function registerCollectionAdapter(kind: CollectionTaskKind, adapter: CollectionAdapter): void {
    adapters.set(kind, adapter);
}

export function listCollectionAdapterKinds(): CollectionTaskKind[] {
    return Array.from(adapters.keys());
}

/** 已注册的**来源类型**采集适配器（M6 注册表，见 `adapters/collectorRegistry.ts`）。 */
export function listCollectorSourceKinds(): CollectorSourceKind[] {
    return listCollectorAdapterKinds();
}

/**
 * 手动采集适配器：原始条目来自任务参数，供浏览器端手工投喂与回填使用。
 * 与总方案 §5.3「手动导入 / 批量」一致：外部键形如 `manual:{uuid}`。
 */
registerCollectionAdapter('manual', async ({ task }) => {
    const raw = task.params?.items;
    if (!Array.isArray(raw)) {
        throw new CollectionSchedulerError('手动采集任务缺少原始条目', 400, 'INVALID_INPUT');
    }
    const items: IngestRawItem[] = [];
    for (const entry of raw) {
        if (!entry || typeof entry !== 'object') {
            throw new CollectionSchedulerError('原始条目无效', 400, 'INVALID_INPUT');
        }
        const record = entry as Record<string, unknown>;
        items.push({
            externalKey: requiredText(record.externalKey, '外部键', 500),
            contentType: optionalText(record.contentType, '内容类型', 100),
            title: optionalText(record.title, '标题', 2_000),
            body: optionalText(record.body, '正文', 200_000),
            payload: record.payload && typeof record.payload === 'object' ? record.payload : {},
            mediaRefs: Array.isArray(record.mediaRefs) ? record.mediaRefs : [],
            sourceOrder: record.sourceOrder ?? null,
            attachmentIdentity: record.attachmentIdentity ?? null,
            capturedAt: optionalText(record.capturedAt, '采集时间', 100),
            parserVersion: optionalText(record.parserVersion, '解析器版本', 200),
            origin: record.origin === 'legacy_baseline' || record.origin === 'confirmed_correction'
                ? record.origin : 'live',
        });
    }
    return { items, cursorAfter: task.params?.cursorAfter ?? null };
});

/** 采集条目 → 收件条目（统一映射，适配器不直接写库）。 */
function toIngestItem(item: CollectedRawItem): IngestRawItem {
    return {
        externalKey: item.externalKey,
        contentType: item.contentType ?? null,
        title: item.title ?? null,
        body: item.body ?? null,
        payload: item.payload ?? {},
        mediaRefs: item.media ?? [],
        sourceOrder: item.sourceOrder ?? null,
        attachmentIdentity: null,
        capturedAt: item.capturedAt ?? null,
        parserVersion: null,
        origin: 'live',
    };
}

/** 任务的适配器解析结果。 */
type TaskAdapterResolution =
    | { mode: 'legacy'; adapter: CollectionAdapter }
    | { mode: 'collector'; adapter: CollectorAdapter };

/**
 * 按来源类型解析采集适配器。
 *
 * - 触发方式为 manual 且任务直接投喂原始条目时，走既有手动适配器（行为不变）；
 * - 触发方式为 manual 但没有投喂条目、且来源类型有适配器时，按来源类型执行（受限批次）；
 * - 其余情况一律按来源类型分发；来源类型没有适配器时回落到手动适配器，保持既有报错语义。
 */
export function resolveTaskAdapter(
    task: CollectionTaskClaim,
    override?: CollectionAdapter | CollectorAdapter,
): TaskAdapterResolution | null {
    if (override) {
        return typeof (override as CollectorAdapter).collect === 'function'
            ? { mode: 'collector', adapter: override as CollectorAdapter }
            : { mode: 'legacy', adapter: override as CollectionAdapter };
    }
    const sourceKind = task.sourceKind as CollectorSourceKind | null;
    const sourceAdapter = sourceKind ? tryGetCollectorAdapter(sourceKind) : null;
    const legacyAdapter = adapters.get(task.taskKind) ?? null;
    if (task.taskKind === 'manual' && Array.isArray(task.params?.items)) {
        return legacyAdapter ? { mode: 'legacy', adapter: legacyAdapter } : null;
    }
    if (sourceAdapter) return { mode: 'collector', adapter: sourceAdapter };
    if (legacyAdapter) return { mode: 'legacy', adapter: legacyAdapter };
    return null;
}

/** 采集上下文（来源级配额与参数）。 */
export function buildCollectorContext(
    task: CollectionTaskClaim,
    db: Pool,
    window?: CollectionWindow | null,
): CollectorContext {
    const params = task.params ?? {};
    const config = (params.config && typeof params.config === 'object' && !Array.isArray(params.config))
        ? params.config as Record<string, unknown>
        : {};
    const maxItems = typeof params.limit === 'number' && params.limit > 0 ? params.limit : 100;
    const maxItemBytes = typeof params.maxItemBytes === 'number' && params.maxItemBytes > 0
        ? params.maxItemBytes
        : 10 * 1024 * 1024;
    return {
        sourceId: task.sourceId,
        sourceKind: (task.sourceKind ?? task.taskKind) as CollectorSourceKind,
        config,
        params,
        maxItems,
        maxItemBytes,
        window: window
            ? { from: window.start.toISOString(), to: window.end.toISOString() }
            : undefined,
    };
}

/** 采集输入（游标与条件请求令牌）。 */
export async function buildCollectInput(
    db: Pool,
    task: CollectionTaskClaim,
    window?: CollectionWindow | null,
): Promise<CollectInput> {
    const cursor = await readCursor(db, task.sourceId, task.streamKey);
    const cursorPayload = (cursor?.cursor && typeof cursor.cursor === 'object') ? cursor.cursor as Record<string, unknown> : {};
    const params = task.params ?? {};
    return {
        cursor: cursor?.cursor ?? null,
        etag: (cursor?.etag ?? (typeof cursorPayload.etag === 'string' ? cursorPayload.etag : null)) as string | null,
        lastModified: (cursor?.lastModified ?? (typeof cursorPayload.lastModified === 'string' ? cursorPayload.lastModified : null)) as string | null,
        limit: typeof params.limit === 'number' && params.limit > 0 ? params.limit : undefined,
        dryRun: params.dryRun === true,
        force: params.force === true,
        windowStart: window ? window.start.toISOString() : null,
        windowEnd: window ? window.end.toISOString() : null,
    };
}

/** 逐条失败写死信（不阻塞整批）。原始修订引用必须保留，便于追溯。 */
async function recordItemFailures(
    db: Pool,
    task: CollectionTaskClaim,
    failures: CollectedFailure[],
): Promise<number> {
    let recorded = 0;
    for (const failure of failures) {
        try {
            // 保留该外部键已有的原始修订引用（失败条目本身可能没有新修订）。
            let rawRevisionId: string | null = null;
            if (failure.externalKey) {
                const revision = await db.query<{ id: string }>(
                    `SELECT id FROM resource_raw_revisions
                      WHERE source_id = $1::uuid AND external_key = $2
                      ORDER BY revision DESC LIMIT 1`,
                    [task.sourceId, failure.externalKey],
                );
                rawRevisionId = revision.rows[0]?.id ?? null;
            }
            await recordDeadLetter(db, {
                taskId: task.id,
                sourceId: task.sourceId,
                streamKey: task.streamKey,
                externalKey: failure.externalKey,
                rawRevisionId,
                reasonCode: failure.reasonCode,
                errorMessage: failure.message,
                context: failure.context ?? {},
            });
            recorded += 1;
        } catch (error) {
            console.error('采集死信写入失败:', error instanceof Error ? error.message : String(error));
        }
    }
    return recorded;
}

export interface RunCollectionTaskResult {
    task: CollectionTaskRecord;
    ingest: {
        itemCount: number;
        revisionsCreated: number;
        parseJobsEnqueued: number;
        unchanged: number;
        historicalOnly: number;
        cursorVersionAfter: number;
        /** 采集后处理写入的图片物理内容数。 */
        imagesIngested?: number;
        /** 采集后处理失败的图片数（不影响采集任务收口）。 */
        imagesFailed?: number;
    };
}

/**
 * 执行一次采集任务：领取 → 适配器读取 → 事务化收件（快照/修订/解析任务/游标）→ 收口。
 * 收件失败时任务标记 failed 并释放租约，游标不推进，已提交批次保留。
 *
 * M6：适配器按来源类型分发；逐条失败写死信（整批仍可成功）；
 * 整批失败按既有语义标记任务失败，并额外记录一条死信便于运营定位。
 */
export async function runCollectionTask(
    db: Pool,
    taskId: string,
    options: {
        leaseMs?: number;
        adapter?: CollectionAdapter | CollectorAdapter;
        dryRun?: boolean;
        /** 采集时间窗（P1-04）：窗口外的条目不进入收件与入库。 */
        window?: CollectionWindow | null;
    } = {},
): Promise<RunCollectionTaskResult> {
    const claimed = await claimCollectionTask(db, taskId, { leaseMs: options.leaseMs });
    if (!claimed) throw new CollectionSchedulerError('采集任务不可领取', 409, 'TASK_NOT_CLAIMABLE');
    const resolution = resolveTaskAdapter(claimed, options.adapter);
    if (!resolution) {
        await failCollectionTask(db, {
            taskId: claimed.id,
            leaseToken: claimed.leaseToken,
            errorCode: 'NO_ADAPTER',
            errorMessage: `没有可用于 ${claimed.sourceKind ?? claimed.taskKind} 的采集适配器`,
        });
        throw new CollectionSchedulerError('没有可用的采集适配器', 409, 'NO_ADAPTER');
    }

    if (resolution.mode === 'legacy') {
        let fetched: CollectionFetchResult;
        try {
            fetched = await resolution.adapter({ task: claimed, db });
        } catch (error) {
            await failCollectionTask(db, {
                taskId: claimed.id,
                leaseToken: claimed.leaseToken,
                errorCode: error instanceof CollectionSchedulerError ? error.code : 'ADAPTER_FAILED',
                errorMessage: error instanceof Error ? error.message : String(error),
            }).catch(() => undefined);
            throw error;
        }
        return executeClaimedTask(db, claimed, fetched.items, fetched.cursorAfter);
    }

    const adapter = resolution.adapter;
    let fetched: CollectResult;
    try {
        const input = await buildCollectInput(db, claimed, options.window);
        fetched = await adapter.collect(input, buildCollectorContext(claimed, db, options.window));
    } catch (error) {
        const code = error instanceof CollectorError ? error.code
            : error instanceof CollectionSchedulerError ? error.code
                : 'ADAPTER_FAILED';
        // 整批失败：先落一条死信保留根因，再按既有语义标记任务失败。
        await recordItemFailures(db, claimed, [{
            externalKey: '',
            reasonCode: code,
            message: error instanceof Error ? error.message : String(error),
            context: { stage: 'collect', sourceKind: claimed.sourceKind },
        }]).catch(() => undefined);
        await failCollectionTask(db, {
            taskId: claimed.id,
            leaseToken: claimed.leaseToken,
            errorCode: code,
            errorMessage: error instanceof Error ? error.message : String(error),
        }).catch(() => undefined);
        throw error;
    }

    // P1-04：时间窗是采集口径。窗口外的条目不进入收件与入库；
    // 取不到发布时间的条目无法证明落在窗口内，同样排除但单独计数。
    const windowFilter = filterItemsByCollectionWindow(fetched.items, options.window ?? null);
    const windowStats = {
        windowStart: options.window ? options.window.start.toISOString() : null,
        windowEnd: options.window ? options.window.end.toISOString() : null,
        windowFilteredOut: windowFilter.filteredOut,
        windowUnresolved: windowFilter.unresolved,
    };

    const deadLetterCount = await recordItemFailures(db, claimed, fetched.failures ?? []);

    if (options.dryRun) {
        // 演练：只统计条目，不写快照/修订/解析任务，游标不推进。
        const task = await completeCollectionTask(db, {
            taskId: claimed.id,
            leaseToken: claimed.leaseToken,
            stats: {
                itemCount: windowFilter.kept.length,
                dryRun: true,
                deadLetterCount,
                failures: fetched.failures?.length ?? 0,
                ...windowStats,
            },
        });
        return {
            task,
            ingest: {
                itemCount: windowFilter.kept.length,
                revisionsCreated: 0,
                parseJobsEnqueued: 0,
                unchanged: 0,
                historicalOnly: 0,
                cursorVersionAfter: 0,
            },
        };
    }

    if (fetched.notModified) {
        // 条件请求命中：条目为空且游标不推进（连游标版本都不变）。
        const cursor = await readCursor(db, claimed.sourceId, claimed.streamKey);
        const task = await completeCollectionTask(db, {
            taskId: claimed.id,
            leaseToken: claimed.leaseToken,
            stats: {
                itemCount: 0,
                notModified: true,
                deadLetterCount,
                cursorVersionAfter: cursor?.cursorVersion ?? 0,
                ...windowStats,
            },
        });
        return {
            task,
            ingest: {
                itemCount: 0,
                revisionsCreated: 0,
                parseJobsEnqueued: 0,
                unchanged: 0,
                historicalOnly: 0,
                cursorVersionAfter: cursor?.cursorVersion ?? 0,
            },
        };
    }

    const items = windowFilter.kept.map(toIngestItem);
    const result = await executeClaimedTask(
        db,
        claimed,
        items,
        fetched.cursorAfter,
        `collector:${adapter.kind}:v1`,
        windowStats,
    );
    const task = await db.query<{ stats: Record<string, unknown> | null }>(
        'SELECT stats FROM resource_collection_tasks WHERE id = $1::uuid', [claimed.id]);
    const stats = task.rows[0]?.stats ?? {};
    return {
        task: { ...result.task, stats: { ...stats, deadLetterCount } },
        ingest: result.ingest,
    };
}

/**
 * 用已经取得的原始条目执行采集任务。
 * 供已在外部完成抓取的适配器（如 Telegram 订阅扫描）复用同一套任务与收件事务。
 */
export async function runCollectionTaskWithItems(
    db: Pool,
    taskId: string,
    items: IngestRawItem[],
    cursorAfter: unknown,
    options: { leaseMs?: number; parserVersion?: string } = {},
): Promise<RunCollectionTaskResult> {
    const claimed = await claimCollectionTask(db, taskId, { leaseMs: options.leaseMs });
    if (!claimed) throw new CollectionSchedulerError('采集任务不可领取', 409, 'TASK_NOT_CLAIMABLE');
    return executeClaimedTask(db, claimed, items, cursorAfter, options.parserVersion);
}

/**
 * 采集落库后的图片入库（图片三层的生产写入入口）。
 *
 * - **绝不在数据库事务内调用**：`ingestRawBatch` 已自行提交事务，这里在提交之后执行；
 * - 单条失败只记日志与计数，不影响采集任务收口；
 * - 没有媒体的条目不产生任何额外写入。
 */
async function ingestCollectedImages(
    db: Pool,
    claimed: CollectionTaskClaim,
    items: IngestRawItem[],
): Promise<{ ingested: number; failed: number }> {
    let ingested = 0;
    let failed = 0;
    const withMedia = items.filter(item => Array.isArray(item.mediaRefs) && item.mediaRefs.length > 0);
    if (!withMedia.length) return { ingested, failed };

    let origin: string | null = null;
    try {
        origin = await resolveImageOrigin(db, claimed.sourceId);
    } catch (error) {
        console.error('图片来源语义解析失败:', error instanceof Error ? error.message : String(error));
    }

    for (const item of withMedia) {
        try {
            const revision = await findLatestRawRevisionId(db, claimed.sourceId, item.externalKey);
            const result = await ingestImages({
                db,
                sourceId: claimed.sourceId,
                sourceRevisionId: revision,
                origin,
                media: item.mediaRefs as unknown[],
            });
            ingested += result.items.length;
            failed += result.failures.length;
            if (result.failures.length > 0) {
                console.error('图片入库部分失败:', JSON.stringify({
                    sourceId: claimed.sourceId,
                    externalKey: item.externalKey,
                    failed: result.failures.length,
                    codes: result.failures.map(failure => failure.code),
                }));
            }
        } catch (error) {
            failed += 1;
            console.error('图片入库失败:', JSON.stringify({
                sourceId: claimed.sourceId,
                externalKey: item.externalKey,
                code: error instanceof CollectorError ? error.code : 'IMAGE_INGEST_FAILED',
            }));
        }
    }
    return { ingested, failed };
}

/** 取某个来源下外部键对应的最新原始修订（用于把使用关系追溯到具体修订）。 */
async function findLatestRawRevisionId(db: Pool, sourceId: string, externalKey: string): Promise<string | null> {
    const result = await db.query<{ id: string }>(
        `SELECT id FROM resource_raw_revisions
          WHERE source_id = $1::uuid AND external_key = $2
          ORDER BY revision DESC LIMIT 1`,
        [sourceId, externalKey]);
    return result.rows[0]?.id ?? null;
}

async function executeClaimedTask(
    db: Pool,
    claimed: CollectionTaskClaim,
    items: IngestRawItem[],
    cursorAfter: unknown,
    parserVersionOverride?: string,
    extraStats?: Record<string, unknown>,
): Promise<RunCollectionTaskResult> {
    try {
        const cursor = await readCursor(db, claimed.sourceId, claimed.streamKey);
        const parserVersion = parserVersionOverride
            ?? requiredText(
                typeof claimed.params?.parserVersion === 'string' ? claimed.params.parserVersion : 'collection-parser-v1',
                '解析器版本', 200);
        const ingest = await ingestRawBatch(db, {
            sourceId: claimed.sourceId,
            streamKey: claimed.streamKey,
            taskId: claimed.id,
            leaseToken: claimed.leaseToken,
            executionGeneration: claimed.executionGeneration,
            expectedCursorVersion: cursor?.cursorVersion ?? 0,
            cursorAfter: cursorAfter ?? cursor?.cursor ?? null,
            items,
            parserVersion,
            requestId: claimed.requestId,
            requestedBy: 'collection-scheduler',
            reason: '采集任务收件',
            // P1-04：历史补采（独立流键）只留历史观察，不提升消息头、不排实时解析任务。
            requireComparableOrder: claimed.params?.historical === true,
        });
        // 收件事务已提交，此处再做图片入库（事务外）。
        const images = await ingestCollectedImages(db, claimed, items);
        const task = await completeCollectionTask(db, {
            taskId: claimed.id,
            leaseToken: claimed.leaseToken,
            stats: {
                itemCount: ingest.itemCount,
                revisionsCreated: ingest.revisionsCreated,
                parseJobsEnqueued: ingest.parseJobsEnqueued,
                unchanged: ingest.unchanged,
                historicalOnly: ingest.historicalOnly,
                cursorVersionAfter: ingest.cursorVersionAfter,
                imagesIngested: images.ingested,
                imagesFailed: images.failed,
                ...(extraStats ?? {}),
            },
        });
        return {
            task,
            ingest: {
                itemCount: ingest.itemCount,
                revisionsCreated: ingest.revisionsCreated,
                parseJobsEnqueued: ingest.parseJobsEnqueued,
                unchanged: ingest.unchanged,
                historicalOnly: ingest.historicalOnly,
                cursorVersionAfter: ingest.cursorVersionAfter,
                imagesIngested: images.ingested,
                imagesFailed: images.failed,
            },
        };
    } catch (error) {
        const code = error instanceof CollectionSchedulerError ? error.code : 'COLLECTION_FAILED';
        await failCollectionTask(db, {
            taskId: claimed.id,
            leaseToken: claimed.leaseToken,
            errorCode: code,
            errorMessage: error instanceof Error ? error.message : String(error),
        }).catch(() => undefined);
        throw error;
    }
}

export interface CollectionSchedulerOptions {
    /** 调度轮询间隔，默认 5 秒。 */
    intervalMs?: number;
    /** 单轮最多领取的任务数。 */
    limit?: number;
    /** 租约时长，默认 2 分钟。 */
    leaseMs?: number;
    /** 是否在启动时立即执行一轮。 */
    runOnStart?: boolean;
}

/**
 * 启动采集调度器：回收过期租约 → 领取排队任务 → 适配器收件。
 * 单个任务失败不影响其他任务；失败原因落在任务行上，浏览器端可直接查看。
 */
export function startCollectionScheduler(db: Pool, options: CollectionSchedulerOptions = {}) {
    const controller = new AbortController();
    const { signal } = controller;
    const intervalMs = options.intervalMs ?? 5_000;
    const limit = options.limit ?? DEFAULT_CLAIM_LIMIT;
    let running: Promise<void> | undefined;

    async function tick(): Promise<void> {
        await recoverExpiredCollectionTasks(db).catch(() => undefined);
        const due = await db.query<{ id: string }>(
            `SELECT id FROM resource_collection_tasks
              WHERE state = 'queued'
                AND (source_kind = ANY($1::text[]) OR task_kind = ANY($2::text[]))
              ORDER BY created_at, id
              LIMIT $3`,
            [listCollectorAdapterKinds(), [...adapters.keys()], limit],
        );
        for (const row of due.rows) {
            if (signal.aborted) return;
            await runCollectionTask(db, row.id, { leaseMs: options.leaseMs }).catch(error => {
                console.error('采集任务执行失败:', error instanceof Error ? error.message : String(error));
            });
        }
    }

    async function loop(): Promise<void> {
        while (!signal.aborted) {
            try {
                await tick();
            } catch (error) {
                console.error('采集调度暂时失败，将继续重试:', error instanceof Error ? error.message : String(error));
            }
            if (!signal.aborted) await wait(intervalMs, undefined, { signal, ref: false }).catch(() => undefined);
        }
    }

    const worker = loop();
    if (options.runOnStart === false) {
        // 仍需在后台维持循环；runOnStart 只影响首轮延迟。
    }
    return {
        async stop() {
            controller.abort();
            await worker;
            await running?.catch(() => undefined);
        },
    };
}
