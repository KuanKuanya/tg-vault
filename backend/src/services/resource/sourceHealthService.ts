import type { Pool, PoolClient } from 'pg';
import { CollectorError } from './adapters/collectorTypes.js';
import { recordIncident } from './operationIncidentService.js';

/**
 * M6 来源健康与熔断（总方案 §5.4「来源健康」、§15.4「来源隔离/熔断」）。
 *
 * - 单来源失败不阻塞其它来源；
 * - 连续失败达到阈值触发来源级熔断（`health_state='circuit_open'`），冷却期结束自动恢复；
 * - 同根因故障聚合为一个运维事件（`recordIncident` 按指纹归并）。
 */

export type SourceHealthDb = Pool | PoolClient;

/** 默认连续失败阈值。 */
export const DEFAULT_FAILURE_THRESHOLD = 3;

export interface SourceHealthView {
    sourceId: string;
    kind: string;
    name: string;
    enabled: boolean;
    healthState: string;
    consecutiveFailures: number;
    lastSuccessAt: string | null;
    lastErrorCode: string | null;
    lastError: string | null;
    lastLatencyMs: number | null;
    lastRateLimitedAt: string | null;
    circuitOpenUntil: string | null;
    nextRunAt: string | null;
    maxConcurrency: number;
    rateLimitPerMinute: number;
    maxBatchItems: number;
    maxItemBytes: number;
    maxRetries: number;
    backoffSeconds: number;
    aiEnabled: boolean;
    /** 当前是否处于熔断窗口内。 */
    circuitOpen: boolean;
}

type SourceHealthRow = {
    id: string;
    kind: string;
    name: string;
    enabled: boolean;
    health_state: string;
    consecutive_failures: number;
    last_success_at: Date | null;
    last_error_code: string | null;
    last_error: string | null;
    last_latency_ms: number | null;
    last_rate_limited_at: Date | null;
    circuit_open_until: Date | null;
    next_run_at: Date | null;
    max_concurrency: number;
    rate_limit_per_minute: number;
    max_batch_items: number;
    max_item_bytes: string | number;
    max_retries: number;
    backoff_seconds: number;
    ai_enabled: boolean;
};

const SOURCE_COLUMNS = `id, kind, name, enabled, health_state, consecutive_failures, last_success_at,
    last_error_code, last_error, last_latency_ms, last_rate_limited_at, circuit_open_until, next_run_at,
    max_concurrency, rate_limit_per_minute, max_batch_items, max_item_bytes, max_retries, backoff_seconds, ai_enabled`;

function toView(row: SourceHealthRow): SourceHealthView {
    const circuitOpenUntil = row.circuit_open_until ? row.circuit_open_until.toISOString() : null;
    return {
        sourceId: row.id,
        kind: row.kind,
        name: row.name,
        enabled: row.enabled,
        healthState: row.health_state,
        consecutiveFailures: Number(row.consecutive_failures),
        lastSuccessAt: row.last_success_at ? row.last_success_at.toISOString() : null,
        lastErrorCode: row.last_error_code,
        lastError: row.last_error,
        lastLatencyMs: row.last_latency_ms === null ? null : Number(row.last_latency_ms),
        lastRateLimitedAt: row.last_rate_limited_at ? row.last_rate_limited_at.toISOString() : null,
        circuitOpenUntil,
        nextRunAt: row.next_run_at ? row.next_run_at.toISOString() : null,
        maxConcurrency: Number(row.max_concurrency),
        rateLimitPerMinute: Number(row.rate_limit_per_minute),
        maxBatchItems: Number(row.max_batch_items),
        maxItemBytes: Number(row.max_item_bytes),
        maxRetries: Number(row.max_retries),
        backoffSeconds: Number(row.backoff_seconds),
        aiEnabled: row.ai_enabled,
        circuitOpen: row.health_state === 'circuit_open'
            && Boolean(circuitOpenUntil)
            && new Date(circuitOpenUntil as string).getTime() > Date.now(),
    };
}

/** 读取来源健康视图。 */
export async function getSourceHealth(db: SourceHealthDb, sourceId: string): Promise<SourceHealthView | null> {
    const result = await db.query<SourceHealthRow>(
        `SELECT ${SOURCE_COLUMNS} FROM resource_sources WHERE id = $1::uuid`,
        [sourceId],
    );
    return result.rows[0] ? toView(result.rows[0]) : null;
}

/** 读取来源健康视图；来源不存在抛 `SOURCE_NOT_FOUND`（404）。 */
export async function requireSourceHealth(db: SourceHealthDb, sourceId: string): Promise<SourceHealthView> {
    const health = await getSourceHealth(db, sourceId);
    if (!health) throw new CollectorError('来源不存在', 404, 'SOURCE_NOT_FOUND');
    return health;
}

/** 记录一次成功：健康恢复、失败计数清零。 */
export async function recordSourceSuccess(
    db: SourceHealthDb,
    sourceId: string,
    options: { latencyMs?: number | null } = {},
): Promise<void> {
    await db.query(
        `UPDATE resource_sources
            SET health_state = CASE WHEN health_state IN ('paused','disabled') THEN health_state ELSE 'healthy' END,
                consecutive_failures = 0,
                last_success_at = now(),
                last_error_code = NULL,
                last_error = NULL,
                last_latency_ms = $2::integer,
                updated_at = now()
          WHERE id = $1::uuid`,
        [sourceId, options.latencyMs ?? null],
    );
}

/** 记录一次失败：失败计数累加；达到阈值触发熔断。 */
export async function recordSourceFailure(
    db: SourceHealthDb,
    sourceId: string,
    options: { errorCode: string; errorMessage?: string | null; latencyMs?: number | null; threshold?: number },
): Promise<{ consecutiveFailures: number; circuitOpened: boolean }> {
    const errorCode = options.errorCode || 'SOURCE_FAILED';
    const updated = await db.query<{ consecutive_failures: number; health_state: string; backoff_seconds: number }>(
        `UPDATE resource_sources
            SET consecutive_failures = consecutive_failures + 1,
                health_state = CASE
                    WHEN health_state IN ('paused','disabled') THEN health_state
                    WHEN consecutive_failures + 1 >= GREATEST($2::integer, 1) THEN 'circuit_open'
                    ELSE 'degraded' END,
                circuit_open_until = CASE
                    WHEN health_state IN ('paused','disabled') THEN circuit_open_until
                    WHEN consecutive_failures + 1 >= GREATEST($2::integer, 1)
                        THEN now() + (GREATEST(backoff_seconds, 1) * interval '1 second')
                    ELSE circuit_open_until END,
                last_error_code = $3,
                last_error = $4,
                last_latency_ms = $5::integer,
                updated_at = now()
          WHERE id = $1::uuid
          RETURNING consecutive_failures, health_state, backoff_seconds`,
        [
            sourceId,
            options.threshold ?? DEFAULT_FAILURE_THRESHOLD,
            errorCode,
            options.errorMessage ?? null,
            options.latencyMs ?? null,
        ],
    );
    const row = updated.rows[0];
    const consecutiveFailures = Number(row?.consecutive_failures ?? 0);
    const circuitOpened = row?.health_state === 'circuit_open';
    return { consecutiveFailures, circuitOpened };
}

/** 记录一次限流。 */
export async function recordSourceRateLimited(db: SourceHealthDb, sourceId: string): Promise<void> {
    await db.query(
        `UPDATE resource_sources
            SET health_state = CASE WHEN health_state IN ('paused','disabled','circuit_open') THEN health_state ELSE 'degraded' END,
                last_rate_limited_at = now(),
                last_error_code = 'SOURCE_RATE_LIMITED',
                updated_at = now()
          WHERE id = $1::uuid`,
        [sourceId],
    );
}

/** 打开熔断。 */
export async function openCircuit(
    db: SourceHealthDb,
    sourceId: string,
    options: { reasonCode?: string; backoffSeconds?: number } = {},
): Promise<void> {
    await db.query(
        `UPDATE resource_sources
            SET health_state = 'circuit_open',
                circuit_open_until = now() + (GREATEST($2::integer, 1) * interval '1 second'),
                last_error_code = COALESCE($3, 'CIRCUIT_OPEN'),
                updated_at = now()
          WHERE id = $1::uuid`,
        [sourceId, options.backoffSeconds ?? 60, options.reasonCode ?? 'CIRCUIT_OPEN'],
    );
}

/** 关闭熔断（冷却期结束后或人工恢复）。 */
export async function closeCircuit(db: SourceHealthDb, sourceId: string): Promise<void> {
    await db.query(
        `UPDATE resource_sources
            SET health_state = CASE WHEN health_state = 'circuit_open' THEN 'unknown' ELSE health_state END,
                circuit_open_until = NULL,
                updated_at = now()
          WHERE id = $1::uuid`,
        [sourceId],
    );
}

/** 暂停来源（人工处置，不删除历史证据）。 */
export async function pauseSource(
    db: SourceHealthDb,
    sourceId: string,
    options: { reason?: string | null } = {},
): Promise<void> {
    await db.query(
        `UPDATE resource_sources
            SET health_state = 'paused', last_error_code = COALESCE($2, 'SOURCE_PAUSED'), updated_at = now()
          WHERE id = $1::uuid`,
        [sourceId, options.reason ?? null],
    );
}

/** 恢复来源。 */
export async function resumeSource(db: SourceHealthDb, sourceId: string): Promise<void> {
    await db.query(
        `UPDATE resource_sources
            SET health_state = CASE WHEN health_state IN ('paused','circuit_open') THEN 'unknown' ELSE health_state END,
                circuit_open_until = NULL,
                last_error_code = NULL,
                updated_at = now()
          WHERE id = $1::uuid`,
        [sourceId],
    );
}

/**
 * 采集门禁：来源是否允许发起一次采集。
 *
 * 禁用 / 暂停 / 熔断窗口内一律拒绝，并给出稳定错误码。
 */
export function assertSourceRunnable(health: SourceHealthView): void {
    if (!health.enabled) {
        throw new CollectorError('来源已禁用', 409, 'SOURCE_DISABLED');
    }
    if (health.healthState === 'paused') {
        throw new CollectorError('来源已暂停', 409, 'SOURCE_DISABLED');
    }
    if (health.healthState === 'disabled') {
        throw new CollectorError('来源已禁用', 409, 'SOURCE_DISABLED');
    }
    if (health.circuitOpen) {
        throw new CollectorError(
            `来源熔断中，恢复时间：${health.circuitOpenUntil}`,
            409,
            'CIRCUIT_OPEN',
        );
    }
}

/**
 * 记录来源级故障的运维事件（同根因聚为一个事件）。
 *
 * 事件写入在健康状态更新之后单独执行，避免把运维事件与来源状态耦合进同一事务。
 */
export async function reportSourceIncident(
    db: SourceHealthDb,
    sourceId: string,
    options: { reasonCode: string; reasonDetail?: string | null; category?: string },
): Promise<void> {
    const detail = options.reasonDetail ? options.reasonDetail.slice(0, 500) : null;
    await recordIncident({
        siteKey: 'default',
        stage: 'collection',
        category: options.category ?? 'source_failure',
        title: `来源 ${sourceId} 采集异常`,
        reasonCode: options.reasonCode,
        reasonDetail: detail,
        scopeRef: `source:${sourceId}`,
        members: [{ scopeType: 'source', scopeId: sourceId, impactKind: 'blocked' }],
    }, db as Pool);
}
