import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import {
    createCollectionTask,
    runCollectionTask,
    type CollectionTaskRecord,
    type RunCollectionTaskResult,
} from './collectionScheduler.js';
import { CollectorError, type CollectorSourceKind } from './adapters/collectorTypes.js';
import { tryGetCollectorAdapter } from './adapters/collectorRegistry.js';
import { assertSourceEnabled, decryptSourceConfig, validateSourceKind } from './sourceRegistryService.js';
import {
    assertSourceRunnable,
    recordSourceFailure,
    recordSourceRateLimited,
    recordSourceSuccess,
    reportSourceIncident,
    requireSourceHealth,
    type SourceHealthView,
} from './sourceHealthService.js';
import {
    buildScaleBatchKey,
    finishScaleBatch,
    recordScaleBatchSourceOutcome,
    recordScaleBatchTask,
    startScaleBatch,
    type ScaleBatchRecord,
} from './scaleBatchService.js';
import { alignCollectionWindowToHour, type CollectionWindow } from './collectionWindow.js';

/**
 * M6 来源采集编排（总方案 §5.2、§15.2）。
 *
 * 一次来源运行的门禁顺序：
 *   来源类型受支持 → 来源类型已启用 → 来源已启用 → 熔断未打开 → 并发未超限 → 速率未超限 → 适配器存在。
 * 手动与回填运行一律受 `limit` + `dryRun` 约束并写审计，不允许无上限全库扫描。
 */

export type CollectorRunMode = 'manual' | 'scheduled' | 'backfill';

export interface RunSourceCollectionOptions {
    mode?: CollectorRunMode;
    /**
     * P1-04：历史补采的独立游标键。
     *
     * 给出时该次采集使用**独立**的游标行，历史批次既不读也不写正常采集游标
     * （`streamKey='default'`），正常定时采集的起点与水位完全不受历史补采影响。
     */
    historicalStreamKey?: string;
    /** 单批条数上限（手动/回填必填语义：始终有上限）。 */
    limit?: number;
    /** 只演练不落库。 */
    dryRun?: boolean;
    /** 操作者（审计用）。 */
    actor?: string | null;
    /** 请求 ID（审计用）。 */
    requestId?: string | null;
    /** 忽略条件请求缓存。 */
    force?: boolean;
    /** 采集时间窗起点（ISO 字符串，含）。 */
    windowStart?: string | null;
    /** 采集时间窗终点（ISO 字符串，不含）。 */
    windowEnd?: string | null;
}

export interface RunSourceCollectionResult {
    task: CollectionTaskRecord;
    dryRun: boolean;
    limit: number;
    ingest: RunCollectionTaskResult['ingest'];
}

/**
 * 解析采集时间窗（P1-04）。
 *
 * - 两端都不给 → 不设窗口（普通定时运行不受影响）；
 * - 只给一端 → 明确失败（`INVALID_INPUT`），不允许静默忽略半个窗口；
 * - 两端都给 → 左闭右开的时间窗，窗口外的条目不进入收件与入库。
 */
function parseCollectionWindow(
    start: string | null | undefined,
    end: string | null | undefined,
): CollectionWindow | null {
    const hasStart = typeof start === 'string' && start.trim().length > 0;
    const hasEnd = typeof end === 'string' && end.trim().length > 0;
    if (!hasStart && !hasEnd) return null;
    if (!hasStart || !hasEnd) {
        throw new CollectorError('采集时间窗必须同时提供起点与终点', 400, 'INVALID_INPUT');
    }
    const startDate = new Date(String(start).trim());
    const endDate = new Date(String(end).trim());
    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
        throw new CollectorError('采集时间窗无效', 400, 'INVALID_INPUT');
    }
    if (startDate.getTime() >= endDate.getTime()) {
        throw new CollectorError('采集时间窗无效', 400, 'INVALID_INPUT');
    }
    return { start: startDate, end: endDate };
}

type SourceRow = {
    id: string;
    kind: string;
    name: string;
    enabled: boolean;
    config: Record<string, unknown> | null;
    schedule: string | null;
    max_concurrency: number;
    rate_limit_per_minute: number;
    max_batch_items: number;
    max_item_bytes: string | number;
    max_retries: number;
    backoff_seconds: number;
    health_state: string;
    circuit_open_until: Date | null;
    next_run_at: Date | null;
};

/** 读取来源运行参数。 */
async function loadSource(db: Pool, sourceId: string): Promise<SourceRow> {
    const result = await db.query<SourceRow>(
        `SELECT id, kind, name, enabled, config, schedule, max_concurrency, rate_limit_per_minute,
                max_batch_items, max_item_bytes, max_retries, backoff_seconds, health_state,
                circuit_open_until, next_run_at
           FROM resource_sources WHERE id = $1::uuid`,
        [sourceId],
    );
    const row = result.rows[0];
    if (!row) throw new CollectorError('来源不存在', 404, 'SOURCE_NOT_FOUND');
    return row;
}

/** 并发门禁：同一来源同时至多 `max_concurrency` 个运行中任务。 */
async function assertConcurrencyAvailable(db: Pool, source: SourceRow): Promise<void> {
    const running = await db.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM resource_collection_tasks
          WHERE source_id = $1::uuid AND state = 'running'`,
        [source.id],
    );
    if (Number(running.rows[0]?.count ?? 0) >= Number(source.max_concurrency)) {
        throw new CollectorError('来源并发已达上限', 409, 'SOURCE_RATE_LIMITED');
    }
}

/** 速率门禁：同一来源每分钟最多 `rate_limit_per_minute` 次运行。 */
async function assertRateLimitAvailable(db: Pool, source: SourceRow): Promise<void> {
    const recent = await db.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM resource_collection_tasks
          WHERE source_id = $1::uuid AND created_at >= now() - interval '1 minute'`,
        [source.id],
    );
    if (Number(recent.rows[0]?.count ?? 0) >= Number(source.rate_limit_per_minute)) {
        await recordSourceRateLimited(db, source.id);
        throw new CollectorError('来源速率已达上限', 429, 'SOURCE_RATE_LIMITED');
    }
}

/** 写审计（手动/回填运行必须留痕）。 */
async function appendRunAudit(
    db: Pool,
    input: { sourceId: string; taskId: string; mode: CollectorRunMode; limit: number; dryRun: boolean; actor: string },
): Promise<void> {
    await db.query(
        `INSERT INTO resource_audit_events
            (entity_type, entity_id, action, actor_type, actor_id, request_id, before_summary, after_summary, reason)
         VALUES ('resource_source', $1::uuid, 'collection_run', $2, $3, $4, $5::jsonb, $6::jsonb, $7)`,
        [
            input.sourceId,
            input.actor.startsWith('web:') ? 'operator' : 'system',
            input.actor,
            null,
            JSON.stringify({ mode: input.mode }),
            JSON.stringify({ taskId: input.taskId, limit: input.limit, dryRun: input.dryRun }),
            `来源采集运行（${input.mode}）`,
        ],
    );
}

/**
 * 执行一次来源采集。
 *
 * 任一门禁不通过都抛带稳定错误码的错误，不静默成功。
 */
export async function runSourceCollection(
    db: Pool,
    sourceId: string,
    options: RunSourceCollectionOptions = {},
): Promise<RunSourceCollectionResult> {
    const mode: CollectorRunMode = options.mode ?? 'manual';
    const source = await loadSource(db, sourceId);

    // 1) 来源类型受支持且已启用（新来源默认关闭，逐项灰度）。
    await validateSourceKind(db, source.kind);
    await assertSourceEnabled(db, source.kind);

    // 2) 来源自身状态。
    const health = await requireSourceHealth(db, sourceId);
    assertSourceRunnable(health);

    // 3) 并发与速率。
    await assertConcurrencyAvailable(db, source);
    await assertRateLimitAvailable(db, source);

    // 4) 适配器存在。
    const sourceKind = source.kind as CollectorSourceKind;
    if (!tryGetCollectorAdapter(sourceKind)) {
        throw new CollectorError(`没有可用于 ${source.kind} 的采集适配器`, 409, 'NO_ADAPTER');
    }

    // 5) 批次上限：手动与回填始终有上限。
    const limit = Math.max(1, Math.min(
        Number(options.limit ?? source.max_batch_items),
        Number(source.max_batch_items),
    ));
    const dryRun = options.dryRun === true;
    // P1-04：时间窗在创建任务前解析，非法窗口明确失败（不静默忽略）。
    const window = parseCollectionWindow(options.windowStart, options.windowEnd);

    const historicalStreamKey = options.historicalStreamKey?.trim() || null;
    const created = await createCollectionTask(db, {
        sourceId,
        // P1-04：历史补采走独立游标键，正常采集游标（'default'）不被读写。
        streamKey: historicalStreamKey ?? 'default',
        taskKind: mode,
        requestId: options.requestId ?? undefined,
        idempotencyKey: `source-run:${sourceId}:${mode}:${randomUUID()}`,
        params: {
            limit,
            dryRun,
            force: options.force === true,
            maxItemBytes: Number(source.max_item_bytes),
            config: decryptSourceConfig(source.config ?? {}),
            actor: options.actor ?? 'system',
            windowStart: window ? window.start.toISOString() : null,
            windowEnd: window ? window.end.toISOString() : null,
            // P1-04：历史批次只留历史观察，不提升消息头、不排实时解析任务。
            historical: historicalStreamKey !== null,
        },
    });

    try {
        const result = await runCollectionTask(db, created.task.id, { dryRun, window });
        await recordSourceSuccess(db, sourceId, { latencyMs: null });
        await db.query(
            `UPDATE resource_sources SET last_run_at = now(), updated_at = now() WHERE id = $1::uuid`,
            [sourceId],
        );
        if (mode !== 'scheduled') {
            await appendRunAudit(db, {
                sourceId,
                taskId: created.task.id,
                mode,
                limit,
                dryRun,
                actor: options.actor ?? 'system',
            });
        }
        return { task: result.task, dryRun, limit, ingest: result.ingest };
    } catch (error) {
        const code = error instanceof CollectorError ? error.code
            : (error as { code?: string })?.code ?? 'COLLECTION_FAILED';
        await recordSourceFailure(db, sourceId, {
            errorCode: code,
            errorMessage: error instanceof Error ? error.message : String(error),
            threshold: Number(source.max_retries) || 3,
        }).catch(() => undefined);
        await reportSourceIncident(db, sourceId, {
            reasonCode: code,
            reasonDetail: error instanceof Error ? error.message : String(error),
        }).catch(() => undefined);
        await db.query(
            `UPDATE resource_sources SET last_run_at = now(), last_error = $2, updated_at = now() WHERE id = $1::uuid`,
            [sourceId, error instanceof Error ? error.message : String(error)],
        );
        // 任务已存在（收口为 failed）：把任务 ID 挂到错误上，供批次台账按任务幂等记账。
        throw attachTaskId(error, created.task.id);
    }
}

/** 采集失败时把已创建的任务 ID 挂到错误对象上（批次台账按任务幂等记账需要）。 */
function attachTaskId(error: unknown, taskId: string): unknown {
    if (error && typeof error === 'object') {
        try { (error as { taskId?: string }).taskId = taskId; } catch { /* 冻结对象忽略 */ }
    }
    return error;
}

/** 扫描到期来源（`next_run_at` 到点且未禁用/未暂停/未熔断）。 */
export async function listDueSources(db: Pool, limit = 20): Promise<SourceRow[]> {
    const result = await db.query<SourceRow>(
        `SELECT id, kind, name, enabled, config, schedule, max_concurrency, rate_limit_per_minute,
                max_batch_items, max_item_bytes, max_retries, backoff_seconds, health_state,
                circuit_open_until, next_run_at
           FROM resource_sources
          WHERE enabled
            AND next_run_at IS NOT NULL
            AND next_run_at <= now()
            AND health_state NOT IN ('paused','disabled','circuit_open')
          ORDER BY next_run_at
          LIMIT $1`,
        [limit],
    );
    return result.rows;
}

/**
 * 调度到期来源。
 *
 * 单个来源失败不阻塞其它来源（错误隔离）。
 */
export async function scheduleDueSources(
    db: Pool,
    options: { limit?: number } = {},
): Promise<{ scanned: number; started: number; failed: number; results: Array<{ sourceId: string; ok: boolean; error?: string }> }> {
    const due = await listDueSources(db, options.limit ?? 20);
    const results: Array<{ sourceId: string; ok: boolean; error?: string }> = [];
    let started = 0;
    let failed = 0;
    for (const source of due) {
        try {
            await runSourceCollection(db, source.id, { mode: 'scheduled', limit: Number(source.max_batch_items) });
            started += 1;
            results.push({ sourceId: source.id, ok: true });
        } catch (error) {
            failed += 1;
            results.push({
                sourceId: source.id,
                ok: false,
                error: error instanceof Error ? error.message : String(error),
            });
            console.error('来源调度失败:', error instanceof Error ? error.message : String(error));
        }
    }
    return { scanned: due.length, started, failed, results };
}

/* -------------------------------------------------------------------------- */
/* M7 多来源历史批次编排                                                       */
/* -------------------------------------------------------------------------- */

/** 批次范围键：`global` / `source:{uuid}` / `kind:{kind}`。 */
export type ScaleBatchScopeKey = string;

export interface ScaleBatchRunOptions {
    /** 批次范围：`global`（默认）/ `source:{uuid}` / `kind:{kind}`。 */
    scopeKey?: ScaleBatchScopeKey | null;
    /** 批次覆盖窗口起点（默认：最近一小时）。 */
    windowStart?: Date | string | null;
    /** 批次覆盖窗口终点（默认：当前时刻）。 */
    windowEnd?: Date | string | null;
    /** 显式批次键：相同键复用既有批次（幂等）；缺省时每次运行生成新的批次。 */
    batchKey?: string | null;
    /** 单来源单批条数上限（缺省用来源自身的 max_batch_items）。 */
    limit?: number;
    /** 只演练不落库（不写批次台账，也不写采集产物）。 */
    dryRun?: boolean;
    /** 操作者（审计用）。 */
    actor?: string | null;
    /** 请求 ID（审计用）。 */
    requestId?: string | null;
    /** 本批次最多覆盖的来源数。 */
    maxSources?: number;
    /** 既有批次仍处于 running 时，多久之后允许接管（默认 30 分钟；过期批次视为上次运行崩溃）。 */
    batchStaleAfterMs?: number;
}

export interface ScaleBatchSourceResult {
    sourceId: string;
    ok: boolean;
    /** 采集任务 id（被门禁拦截、未产生任务时为空）。 */
    taskId?: string;
    /** 稳定原因码（失败或跳过时给出）。 */
    reasonCode?: string;
    error?: string;
}

export interface ScaleBatchRunResult {
    /** 批次台账记录；演练模式（dryRun）下为 null。 */
    batch: ScaleBatchRecord | null;
    /** 是否新建了批次（false 表示复用了既有批次）。 */
    created: boolean;
    dryRun: boolean;
    scopeKey: string;
    scanned: number;
    succeeded: number;
    failed: number;
    skipped: number;
    results: ScaleBatchSourceResult[];
}

/** 批次范围内的来源（`global` 取到期来源，`kind:{kind}` 取该类型的启用来源，`source:{uuid}` 取指定来源）。 */
async function listScopeSources(
    db: Pool,
    scopeKey: string,
    limit: number,
): Promise<Array<{ id: string; kind: string; max_batch_items: number }>> {
    const scope = scopeKey.trim();
    if (scope.startsWith('source:')) {
        const sourceId = scope.slice('source:'.length).trim();
        const result = await db.query<{ id: string; kind: string; max_batch_items: number }>(
            `SELECT id, kind, max_batch_items FROM resource_sources WHERE id = $1::uuid`,
            [sourceId],
        );
        return result.rows;
    }
    if (scope.startsWith('kind:')) {
        const kind = scope.slice('kind:'.length).trim();
        const result = await db.query<{ id: string; kind: string; max_batch_items: number }>(
            `SELECT id, kind, max_batch_items FROM resource_sources
              WHERE kind = $1 AND enabled
              ORDER BY next_run_at NULLS LAST, created_at
              LIMIT $2`,
            [kind, limit],
        );
        return result.rows;
    }
    const due = await listDueSources(db, limit);
    return due.map(source => ({
        id: source.id,
        kind: source.kind,
        max_batch_items: Number(source.max_batch_items),
    }));
}

/** 采集失败时的稳定原因码。 */
function failureReasonCode(error: unknown): string {
    if (error instanceof CollectorError) return error.code;
    const code = (error as { code?: string })?.code;
    return typeof code === 'string' && code.trim() ? code.trim() : 'COLLECTION_FAILED';
}

/**
 * 运行一次多来源历史批次（总方案 §15.1「多来源历史批次」、§15.2「批次失败不阻塞新采集」）。
 *
 * 硬性语义：
 * - 某个来源失败 / 被限频 / 熔断 → 原因码进入批次 `failure_summary`，**继续下一个来源**；
 * - 批次本身失败（`failed` / `partial`）**不阻断**后续新采集任务的入队与领取：
 *   批次台账只是汇总视图，采集任务状态机仍在 `resource_collection_tasks`，
 *   本函数不写任务队列、不改来源健康度以外的任何既有状态机；
 * - 采集在事务之外执行（可能调用外部网络），批次记账只用短事务。
 */
export async function runScheduledScaleBatch(
    db: Pool,
    options: ScaleBatchRunOptions = {},
): Promise<ScaleBatchRunResult> {
    const scopeKey = options.scopeKey?.trim() || 'global';
    // P1-04：缺省窗口按 UTC 整点对齐 → 同一小时内的重复请求命中同一批次键。
    const aligned = alignCollectionWindowToHour(new Date());
    const windowEnd = options.windowEnd ? new Date(String(options.windowEnd)) : aligned.end;
    const windowStart = options.windowStart ? new Date(String(options.windowStart)) : aligned.start;
    if (Number.isNaN(windowStart.getTime()) || Number.isNaN(windowEnd.getTime())) {
        throw new CollectorError('批次时间窗无效', 400, 'INVALID_INPUT');
    }
    if (windowStart.getTime() >= windowEnd.getTime()) {
        throw new CollectorError('批次时间窗无效', 400, 'INVALID_INPUT');
    }
    const dryRun = options.dryRun === true;
    const sources = await listScopeSources(db, scopeKey, Math.max(1, options.maxSources ?? 50));

    // P1-04：批次键由 scope + 时间窗决定（不再带随机判别符），
    // 同一时间窗的重复请求命中同一批次 → 重复请求不重复采集。
    const batchKey = options.batchKey?.trim()
        || buildScaleBatchKey(scopeKey, windowStart, windowEnd);
    // P1-04：历史补采使用独立游标键，正常采集游标（'default'）既不被读也不被写。
    const historicalStreamKey = `historical:${batchKey}`;

    if (dryRun) {
        // 演练：只跑来源，不写批次台账、不写采集产物。
        const results: ScaleBatchSourceResult[] = [];
        for (const source of sources) {
            try {
                const run = await runSourceCollection(db, source.id, {
                    mode: 'backfill',
                    limit: options.limit ?? Number(source.max_batch_items),
                    dryRun: true,
                    actor: options.actor ?? 'system',
                    requestId: options.requestId ?? undefined,
                    windowStart: windowStart.toISOString(),
                    windowEnd: windowEnd.toISOString(),
                    historicalStreamKey,
                });
                results.push({ sourceId: source.id, ok: true, taskId: run.task.id });
            } catch (error) {
                results.push({
                    sourceId: source.id,
                    ok: false,
                    reasonCode: failureReasonCode(error),
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        }
        return {
            batch: null,
            created: false,
            dryRun: true,
            scopeKey,
            scanned: sources.length,
            succeeded: results.filter(item => item.ok).length,
            failed: results.filter(item => !item.ok).length,
            skipped: 0,
            results,
        };
    }

    // P1-04：批次键已在演练分支之前计算（同一时间窗的演练与正式运行共用同一个批次键）。
    const started = await startScaleBatch(db, {
        batchKey,
        scopeKey,
        windowStart,
        windowEnd,
        createdBy: options.actor ?? 'system',
        requestId: options.requestId ?? null,
    });
    const batchId = started.batch.id;

    if (!started.created) {
        // 既有批次已收口：重复请求直接返回既有批次，不再采集（不产生新的采集任务）。
        if (started.batch.state !== 'running') {
            return {
                batch: started.batch,
                created: false,
                dryRun: false,
                scopeKey,
                scanned: started.batch.sourceCount,
                succeeded: started.batch.successCount,
                failed: started.batch.failureCount,
                skipped: started.batch.skippedCount,
                results: [],
            };
        }
        // 既有批次仍在运行中：并发重复请求不重复采集。
        const runningForMs = Date.now() - new Date(started.batch.startedAt).getTime();
        const staleAfterMs = Math.max(60_000, options.batchStaleAfterMs ?? 30 * 60 * 1000);
        if (runningForMs < staleAfterMs) {
            throw new CollectorError('该时间窗批次正在运行中，重复请求不重复采集', 409, 'SCALE_BATCH_RUNNING');
        }
    }

    const results: ScaleBatchSourceResult[] = [];
    for (const source of sources) {
        try {
            const run = await runSourceCollection(db, source.id, {
                mode: 'backfill',
                limit: options.limit ?? Number(source.max_batch_items),
                actor: options.actor ?? 'system',
                requestId: options.requestId ?? undefined,
                windowStart: windowStart.toISOString(),
                windowEnd: windowEnd.toISOString(),
                historicalStreamKey,
            });
            const stats = run.task.stats ?? {};
            await recordScaleBatchTask(db, batchId, {
                taskId: run.task.id,
                ok: run.task.state === 'succeeded',
                sourceId: source.id,
                itemsTotal: typeof stats.itemCount === 'number' ? stats.itemCount : 0,
                itemsIngested: typeof stats.revisionsCreated === 'number' ? stats.revisionsCreated : 0,
                reasonCode: run.task.state === 'succeeded' ? null : (run.task.errorCode ?? 'COLLECTION_FAILED'),
            });
            results.push({ sourceId: source.id, ok: run.task.state === 'succeeded', taskId: run.task.id });
        } catch (error) {
            // 单个来源失败/被限频/熔断：记录原因码并继续下一个来源（批次失败不阻塞其它来源）。
            const reasonCode = failureReasonCode(error);
            const taskId = (error as { taskId?: string })?.taskId;
            try {
                if (taskId) {
                    await recordScaleBatchTask(db, batchId, {
                        taskId,
                        ok: false,
                        sourceId: source.id,
                        reasonCode,
                    });
                } else {
                    // 门禁拦截（限频 / 熔断 / 来源停用 / 无适配器）：未产生任务，记为跳过。
                    await recordScaleBatchSourceOutcome(db, batchId, {
                        sourceId: source.id,
                        status: 'skipped',
                        reasonCode,
                    });
                }
            } catch (recordError) {
                console.error('批次记账失败:', recordError instanceof Error ? recordError.message : String(recordError));
            }
            results.push({
                sourceId: source.id,
                ok: false,
                taskId,
                reasonCode,
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }

    const finished = await finishScaleBatch(db, batchId);
    return {
        batch: finished,
        created: started.created,
        dryRun: false,
        scopeKey,
        scanned: sources.length,
        succeeded: results.filter(item => item.ok).length,
        failed: results.filter(item => !item.ok).length,
        skipped: finished.skippedCount,
        results,
    };
}

/** 设置来源下次运行时间。 */
export async function setSourceNextRun(db: Pool, sourceId: string, nextRunAt: Date | null): Promise<void> {
    await db.query(
        'UPDATE resource_sources SET next_run_at = $2::timestamptz, updated_at = now() WHERE id = $1::uuid',
        [sourceId, nextRunAt],
    );
}

/** 来源健康快照（对外只读视图）。 */
export async function getSourceHealthView(db: Pool, sourceId: string): Promise<SourceHealthView> {
    return requireSourceHealth(db, sourceId);
}
