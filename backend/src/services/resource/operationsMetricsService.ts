import type { Pool } from 'pg';
import { pool } from '../../db/index.js';
import { isUuid } from '../../utils/typeGuards.js';
import { COST_KINDS } from './costAccountingService.js';

/**
 * M3 业务指标看板与技术指标读模型。
 *
 * 依据总方案 §12.3（指标与告警：业务运营指标优先关注 + 技术指标清单）与
 * 工作台契约 §2.2（无法确认的数量显示「未知」，禁止填 0 或显示绿色正常）、
 * §7.1（每个模块返回 asOf/lastSuccessAt/dataStatus/reasonCode；部分失败只影响对应区块）。
 *
 * 口径约定：
 * - 「有效资源」= 候选审核通过（status ∈ approved/published）的候选数；
 * - 「已验证资源」= 有效资源中至少有一个 HEALTHY 且未隐藏下载入口的候选；
 * - 「可用入口」= 分享健康状态为 HEALTHY 的分享条目数；
 * - 任一指标计算失败只让**该指标**变成 unavailable，其余指标照常返回；
 * - 统计窗口固定由入参决定，概览与下钻共用同一 asOf。
 *
 * 下钻口径（M7-S3）：
 * - 下钻维度只取实际可关联的维度：来源（resource_candidates.source_id）、
 *   网盘账号（resource_share_health_states.account_id）、站点（resource_publication_bindings.site_key）；
 * - 无法按 scope 切分的指标（例如跨来源重复率）保持全站口径，并在 `scope.notAppliedTo` 中列出，
 *   避免把全站数字误读成该 scope 的数字；
 * - 指标计算只读数据库，不做任何网络或模型调用。
 */

type Db = Pick<Pool, 'query'>;

export type MetricUnit = 'count' | 'ratio' | 'hours' | 'minutes' | 'bytes' | 'cny';
export type MetricDataStatus = 'fresh' | 'stale' | 'unavailable' | 'disabled';

/** 下钻范围类别。 */
export type MetricScopeType = 'global' | 'source' | 'account' | 'site';

/** 已解析的下钻范围。 */
export interface MetricScope {
    scopeType: MetricScopeType;
    /** 规范化范围键：`global` / `source:<uuid>` / `account:<uuid>` / `site:<siteKey>`。 */
    scopeKey: string;
    sourceId: string | null;
    accountId: string | null;
    siteKey: string | null;
    /** 成本类别下钻（只影响成本类指标）。 */
    costKind: string | null;
}

/** 指标统计上下文。 */
export interface MetricContext {
    asOf: Date;
    siteKey: string;
    windowDays: number;
    scope: MetricScope;
}

export interface MetricValue {
    key: string;
    label: string;
    value: number | null;
    numerator: number | null;
    denominator: number | null;
    unit: MetricUnit;
    dataStatus: MetricDataStatus;
    reasonCode: string | null;
    detail: Record<string, unknown>;
}

export interface MetricSection {
    key: string;
    title: string;
    dataStatus: MetricDataStatus;
    lastSuccessAt: string | null;
    metrics: MetricValue[];
}

export interface OperationsOverview {
    asOf: string;
    siteKey: string;
    dataStatus: MetricDataStatus;
    /** 本次下钻范围；未下钻时为 global。 */
    scope: MetricScope & {
        /** 真正按 scope 切分的指标键。 */
        appliedTo: string[];
        /** 保持全站口径的指标键（无法按 scope 切分）。 */
        notAppliedTo: string[];
    };
    business: MetricValue[];
    technical: MetricValue[];
    sections: MetricSection[];
}

export class OperationsMetricsError extends Error {
    constructor(message: string, readonly statusCode = 400, readonly code = 'INVALID_REQUEST') {
        super(message);
        this.name = 'OperationsMetricsError';
    }
}

interface MetricDefinition {
    key: string;
    label: string;
    unit: MetricUnit;
    run: (db: Db, context: MetricContext) => Promise<{
        value: number | null;
        numerator?: number | null;
        denominator?: number | null;
        detail?: Record<string, unknown>;
    }>;
}

function ratio(numerator: number, denominator: number): number | null {
    if (!denominator) return null;
    return Number((numerator / denominator).toFixed(6));
}

function toNumber(value: unknown): number {
    if (value === null || value === undefined) return 0;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
}

/** 取非空字符串。 */
function readText(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
}

/**
 * 解析下钻范围。
 *
 * - `scopeKey` 优先（`source:<uuid>` / `account:<uuid>` / `site:<siteKey>` / `global`）；
 * - 其次 `scopeType` + 对应的 `sourceId` / `accountId`；
 * - 都没有时为全站口径（global）。
 */
export function resolveMetricScope(
    filters: { scopeType?: unknown; scopeKey?: unknown; sourceId?: unknown; accountId?: unknown; costKind?: unknown; siteKey?: unknown },
    siteKey: string,
): MetricScope {
    const costKind = readText(filters.costKind);
    if (costKind && !COST_KINDS.includes(costKind as (typeof COST_KINDS)[number])) {
        throw new OperationsMetricsError('成本类别无效', 400, 'INVALID_REQUEST');
    }
    let scopeType: MetricScopeType = 'global';
    let scopeKey = 'global';
    let sourceId: string | null = null;
    let accountId: string | null = null;

    const rawScopeType = readText(filters.scopeType);
    const rawScopeKey = readText(filters.scopeKey);
    const rawSourceId = readText(filters.sourceId);
    const rawAccountId = readText(filters.accountId);

    if (rawScopeType && rawScopeType !== 'global') {
        if (rawScopeType !== 'source' && rawScopeType !== 'account' && rawScopeType !== 'site') {
            throw new OperationsMetricsError('下钻范围无效', 400, 'INVALID_REQUEST');
        }
        scopeType = rawScopeType;
    }
    if (rawSourceId) {
        if (!isUuid(rawSourceId)) throw new OperationsMetricsError('来源标识无效', 400, 'INVALID_REQUEST');
        sourceId = rawSourceId;
        if (scopeType === 'global') scopeType = 'source';
    }
    if (rawAccountId) {
        if (!isUuid(rawAccountId)) throw new OperationsMetricsError('账号标识无效', 400, 'INVALID_REQUEST');
        accountId = rawAccountId;
        if (scopeType === 'global') scopeType = 'account';
    }
    if (rawScopeKey) {
        const separator = rawScopeKey.indexOf(':');
        const prefix = separator === -1 ? rawScopeKey : rawScopeKey.slice(0, separator);
        const suffix = separator === -1 ? '' : rawScopeKey.slice(separator + 1);
        if (prefix === 'global' && !suffix) {
            scopeType = 'global';
            scopeKey = 'global';
        } else if (prefix === 'source' || prefix === 'account' || prefix === 'site') {
            scopeType = prefix;
            scopeKey = rawScopeKey;
            if (prefix === 'source' && isUuid(suffix)) sourceId = suffix;
            if (prefix === 'account' && isUuid(suffix)) accountId = suffix;
        } else {
            throw new OperationsMetricsError('下钻范围键无效', 400, 'INVALID_REQUEST');
        }
    } else if (scopeType === 'source') {
        if (!sourceId) throw new OperationsMetricsError('来源下钻必须提供来源标识', 400, 'INVALID_REQUEST');
        scopeKey = `source:${sourceId}`;
    } else if (scopeType === 'account') {
        if (!accountId) throw new OperationsMetricsError('账号下钻必须提供账号标识', 400, 'INVALID_REQUEST');
        scopeKey = `account:${accountId}`;
    } else if (scopeType === 'site') {
        scopeKey = `site:${siteKey}`;
    }
    if (scopeType === 'global') {
        scopeKey = 'global';
        sourceId = null;
        accountId = null;
    }
    return { scopeType, scopeKey, sourceId, accountId, siteKey, costKind };
}

/** 候选集合的下钻条件（追加到已带 WHERE 的 SQL 末尾）。 */
function candidateScopeClause(scope: MetricScope, params: unknown[]): string {
    if (scope.scopeType === 'source' && scope.sourceId) {
        params.push(scope.sourceId);
        return `AND c.source_id = $${params.length}`;
    }
    if (scope.scopeType === 'account' && scope.accountId) {
        params.push(scope.accountId);
        return `AND EXISTS (SELECT 1 FROM resource_share_health_states cs
                           WHERE cs.candidate_id = c.id AND cs.account_id = $${params.length})`;
    }
    if (scope.scopeType === 'site' && scope.siteKey) {
        params.push(scope.siteKey);
        return `AND EXISTS (SELECT 1 FROM resource_publication_bindings cb
                           WHERE cb.candidate_id = c.id AND cb.site_key = $${params.length})`;
    }
    return '';
}

/** 分享健康表的下钻条件（按来源/账号/站点切分入口）。 */
function shareScopeClause(scope: MetricScope, params: unknown[]): string {
    if (scope.scopeType === 'source' && scope.sourceId) {
        params.push(scope.sourceId);
        return `AND EXISTS (SELECT 1 FROM resource_candidates sc
                           WHERE sc.id = s.candidate_id AND sc.source_id = $${params.length})`;
    }
    if (scope.scopeType === 'account' && scope.accountId) {
        params.push(scope.accountId);
        return `AND s.account_id = $${params.length}`;
    }
    if (scope.scopeType === 'site' && scope.siteKey) {
        params.push(scope.siteKey);
        return `AND EXISTS (SELECT 1 FROM resource_publication_bindings sb
                           WHERE sb.candidate_id = s.candidate_id AND sb.site_key = $${params.length})`;
    }
    return '';
}

/** 成本台账的下钻条件：scope 自身记账 + 归因到该 scope 资源的成本。 */
function costScopeClause(scope: MetricScope, params: unknown[]): string {
    if (scope.scopeType === 'source' && scope.sourceId) {
        params.push(scope.scopeKey);
        const scopeKeyIndex = params.length;
        params.push(scope.sourceId);
        const sourceIndex = params.length;
        return `((e.scope_type = 'source' AND e.scope_key = $${scopeKeyIndex})
             OR (e.resource_type = 'candidate' AND e.resource_id IN
                 (SELECT id FROM resource_candidates WHERE source_id = $${sourceIndex})))`;
    }
    if (scope.scopeType === 'account' && scope.accountId) {
        params.push(scope.scopeKey);
        const scopeKeyIndex = params.length;
        params.push(scope.accountId);
        const accountIndex = params.length;
        return `((e.scope_type = 'account' AND e.scope_key = $${scopeKeyIndex})
             OR (e.resource_type = 'candidate' AND e.resource_id IN
                 (SELECT DISTINCT candidate_id FROM resource_share_health_states
                   WHERE account_id = $${accountIndex} AND candidate_id IS NOT NULL)))`;
    }
    if (scope.scopeType === 'site' && scope.siteKey) {
        params.push(scope.scopeKey);
        const scopeKeyIndex = params.length;
        params.push(scope.siteKey);
        const siteIndex = params.length;
        return `((e.scope_type = 'site' AND e.scope_key = $${scopeKeyIndex})
             OR (e.resource_type = 'candidate' AND e.resource_id IN
                 (SELECT DISTINCT candidate_id FROM resource_publication_bindings
                   WHERE site_key = $${siteIndex} AND candidate_id IS NOT NULL)))`;
    }
    return '';
}

/** 有效资源数：审核通过或已发布的候选（可按 scope 下钻）。 */
async function countValidResources(db: Db, scope: MetricScope): Promise<number> {
    const params: unknown[] = [];
    const clause = candidateScopeClause(scope, params);
    const result = await db.query(
        `SELECT COUNT(*)::int AS count FROM resource_candidates c
         WHERE c.status IN ('approved','published') ${clause}`,
        params,
    );
    return toNumber(result.rows[0]?.count);
}

/**
 * 已验证资源数：有效资源中至少有一个 HEALTHY 且未隐藏下载入口的候选。
 *
 * 「已验证可下载」是 §12.3「预算与止损」的口径分母；没有健康入口的候选不计入，
 * 避免把不可下载的资源摊薄成本。
 */
async function countVerifiedResources(db: Db, scope: MetricScope): Promise<number> {
    const params: unknown[] = [];
    const clause = candidateScopeClause(scope, params);
    const result = await db.query(
        `SELECT COUNT(DISTINCT c.id)::int AS count
         FROM resource_candidates c
         WHERE c.status IN ('approved','published')
           AND EXISTS (SELECT 1 FROM resource_share_health_states vs
                       WHERE vs.candidate_id = c.id AND vs.state = 'HEALTHY' AND vs.entry_hidden = false)
           ${clause}`,
        params,
    );
    return toNumber(result.rows[0]?.count);
}

/** 成本台账聚合结果。 */
interface CostAggregate {
    amount: number;
    quantity: number;
    entries: number;
}

/** 成本台账聚合（窗口内、按 scope 与成本类别下钻）。 */
async function aggregateCost(
    db: Db,
    scope: MetricScope,
    options: { costKind?: string | null; unit?: string | null; windowStart: Date; windowEnd: Date },
): Promise<CostAggregate> {
    const params: unknown[] = [options.windowStart.toISOString(), options.windowEnd.toISOString()];
    const conditions = ['e.occurred_at >= $1::timestamptz', 'e.occurred_at < $2::timestamptz'];
    if (options.costKind) {
        params.push(options.costKind);
        conditions.push(`e.cost_kind = $${params.length}`);
    }
    if (options.unit) {
        params.push(options.unit);
        conditions.push(`e.unit = $${params.length}`);
    }
    const scopeClause = costScopeClause(scope, params);
    if (scopeClause) conditions.push(scopeClause);
    const result = await db.query(
        `SELECT COALESCE(SUM(e.amount), 0)::numeric AS amount,
                COALESCE(SUM(e.quantity), 0)::numeric AS quantity,
                COUNT(*)::int AS entries
         FROM resource_cost_entries e
         WHERE ${conditions.join(' AND ')}`,
        params,
    );
    const row = result.rows[0] ?? {};
    return {
        amount: toNumber(row.amount),
        quantity: toNumber(row.quantity),
        entries: toNumber(row.entries),
    };
}

/* -------------------------------------------------------------------------- */
/* 业务运营指标                                                                  */
/* -------------------------------------------------------------------------- */

const businessMetrics: MetricDefinition[] = [
    {
        key: 'daily_valid_new_resources',
        label: '每日有效新增资源数',
        unit: 'count',
        run: async (db, { asOf, windowDays, scope }) => {
            const params: unknown[] = [asOf.toISOString(), String(windowDays)];
            const clause = candidateScopeClause(scope, params);
            const result = await db.query(
                `SELECT to_char(date_trunc('day', COALESCE(c.reviewed_at, c.created_at)), 'YYYY-MM-DD') AS day,
                        COUNT(*)::int AS count
                 FROM resource_candidates c
                 WHERE c.status IN ('approved','published')
                   AND COALESCE(c.reviewed_at, c.created_at) >= $1::timestamptz - ($2 || ' days')::interval
                   ${clause}
                 GROUP BY 1 ORDER BY 1`,
                params,
            );
            const daily = result.rows.map(row => ({ date: row.day, count: toNumber(row.count) }));
            const latest = daily.length ? daily[daily.length - 1] : null;
            return {
                value: latest ? latest.count : 0,
                detail: { windowDays, daily, scopeType: scope.scopeType, scopeKey: scope.scopeKey },
            };
        },
    },
    {
        key: 'cross_source_duplicate_rate',
        label: '跨来源重复率',
        unit: 'ratio',
        run: async db => {
            const result = await db.query(
                `SELECT
                    (SELECT COUNT(*)::int FROM resource_duplicate_clusters WHERE cluster_kind = 'CANDIDATE') AS clusters,
                    (SELECT COUNT(*)::int FROM resource_duplicate_clusters
                        WHERE cluster_kind = 'CANDIDATE' AND state = 'confirmed') AS confirmed,
                    (SELECT COUNT(*)::int FROM resource_candidates) AS candidates`,
            );
            const row = result.rows[0] ?? {};
            const clusters = toNumber(row.clusters);
            const candidates = toNumber(row.candidates);
            return {
                value: ratio(clusters, candidates),
                numerator: clusters,
                denominator: candidates,
                detail: { confirmedClusters: toNumber(row.confirmed) },
            };
        },
    },
    {
        key: 'auto_processing_success_rate',
        label: '自动处理成功率',
        unit: 'ratio',
        run: async db => {
            const result = await db.query(
                `SELECT COUNT(*)::int AS total,
                        COUNT(*) FILTER (WHERE state = 'READY')::int AS ready,
                        COUNT(*) FILTER (WHERE state = 'FAILED')::int AS failed
                 FROM resource_processing_jobs`,
            );
            const row = result.rows[0] ?? {};
            const total = toNumber(row.total);
            return {
                value: ratio(toNumber(row.ready), total),
                numerator: toNumber(row.ready),
                denominator: total,
                detail: { failed: toNumber(row.failed) },
            };
        },
    },
    {
        key: 'discovery_to_publish_hours',
        label: '首次发现到上线耗时',
        unit: 'hours',
        run: async db => {
            const result = await db.query(
                `SELECT COUNT(*)::int AS samples,
                        COALESCE(AVG(EXTRACT(EPOCH FROM (b.last_readback_at - c.created_at)) / 3600.0), 0)::float8 AS avg_hours,
                        COALESCE(PERCENTILE_CONT(0.5) WITHIN GROUP (
                            ORDER BY EXTRACT(EPOCH FROM (b.last_readback_at - c.created_at)) / 3600.0), 0)::float8 AS p50_hours
                 FROM resource_publication_bindings b
                 JOIN resource_candidates c ON c.id = b.candidate_id
                 WHERE b.last_readback_at IS NOT NULL AND c.created_at IS NOT NULL`,
            );
            const row = result.rows[0] ?? {};
            const samples = toNumber(row.samples);
            return {
                value: samples ? Number(toNumber(row.avg_hours).toFixed(3)) : null,
                numerator: samples,
                denominator: null,
                detail: { medianHours: Number(toNumber(row.p50_hours).toFixed(3)) },
            };
        },
    },
    {
        key: 'valid_entry_ratio',
        label: '有效下载入口占比',
        unit: 'ratio',
        run: async (db, { scope }) => {
            const params: unknown[] = [];
            const scopeClause = shareScopeClause(scope, params);
            const result = await db.query(
                `SELECT COUNT(*)::int AS total,
                        COUNT(*) FILTER (WHERE state = 'HEALTHY')::int AS healthy,
                        COUNT(*) FILTER (WHERE entry_hidden)::int AS hidden
                 FROM resource_share_health_states s
                 WHERE TRUE ${scopeClause}`,
                params,
            );
            const row = result.rows[0] ?? {};
            const total = toNumber(row.total);
            return {
                value: ratio(toNumber(row.healthy), total),
                numerator: toNumber(row.healthy),
                denominator: total,
                detail: { hidden: toNumber(row.hidden), scopeType: scope.scopeType, scopeKey: scope.scopeKey },
            };
        },
    },
    {
        key: 'broken_link_avg_repair_hours',
        label: '失效链接平均修复时间',
        unit: 'hours',
        run: async db => {
            const result = await db.query(
                `WITH broken AS (
                    SELECT share_key, MIN(checked_at) AS broken_at
                    FROM resource_share_health_checks
                    WHERE result IN ('LINK_EXPIRED','FILE_DELETED','CODE_INVALID','SESSION_EXPIRED')
                    GROUP BY share_key
                 ), repaired AS (
                    SELECT c.share_key, MIN(c.checked_at) AS repaired_at
                    FROM resource_share_health_checks c
                    JOIN broken b ON b.share_key = c.share_key
                    WHERE c.result = 'HEALTHY' AND c.checked_at > b.broken_at
                    GROUP BY c.share_key
                 )
                 SELECT COUNT(*)::int AS samples,
                        COALESCE(AVG(EXTRACT(EPOCH FROM (r.repaired_at - b.broken_at)) / 3600.0), 0)::float8 AS avg_hours
                 FROM broken b JOIN repaired r ON r.share_key = b.share_key`,
            );
            const row = result.rows[0] ?? {};
            const samples = toNumber(row.samples);
            return {
                value: samples ? Number(toNumber(row.avg_hours).toFixed(3)) : null,
                numerator: samples,
                denominator: null,
                detail: {},
            };
        },
    },
    {
        key: 'manual_minutes_per_valid_resource',
        label: '每个有效资源的人工处理时间',
        unit: 'minutes',
        run: async (db, { scope }) => {
            const result = await db.query(
                `SELECT COALESCE(SUM(minutes_to_takedown), 0)::bigint AS total_minutes,
                        COUNT(*) FILTER (WHERE minutes_to_takedown IS NOT NULL)::int AS tickets
                 FROM resource_takedown_metrics`,
            );
            const valid = await countValidResources(db, scope);
            const row = result.rows[0] ?? {};
            const totalMinutes = toNumber(row.total_minutes);
            return {
                value: valid ? Number((totalMinutes / valid).toFixed(3)) : null,
                numerator: totalMinutes,
                denominator: valid,
                detail: { tickets: toNumber(row.tickets), scopeType: scope.scopeType, scopeKey: scope.scopeKey },
            };
        },
    },
    {
        key: 'takedown_minutes_to_freeze',
        label: '投诉受理到冻结的平均时长',
        unit: 'minutes',
        run: async db => {
            const result = await db.query(
                `SELECT COALESCE(SUM(minutes_to_freeze), 0)::bigint AS total_minutes,
                        COUNT(*) FILTER (WHERE minutes_to_freeze IS NOT NULL)::int AS tickets,
                        COUNT(*)::int AS total_tickets
                 FROM resource_takedown_metrics`,
            );
            const row = result.rows[0] ?? {};
            const totalMinutes = toNumber(row.total_minutes);
            const tickets = toNumber(row.tickets);
            return {
                // 没有样本就没有时长：未知不得填 0（工作台契约 §2.2）。
                value: tickets ? Number((totalMinutes / tickets).toFixed(3)) : null,
                numerator: totalMinutes,
                denominator: tickets,
                detail: {
                    tickets,
                    totalTickets: toNumber(row.total_tickets),
                    pendingFreeze: Math.max(0, toNumber(row.total_tickets) - tickets),
                },
            };
        },
    },
    {
        key: 'storage_bytes_per_valid_resource',
        label: '每个有效资源的存储成本',
        unit: 'bytes',
        run: async (db, { scope }) => {
            const result = await db.query(
                `SELECT COALESCE(SUM(a.size_bytes), 0)::bigint AS total_bytes
                 FROM resource_assets a
                 JOIN resource_asset_sets s ON s.id = a.asset_set_id
                 WHERE s.kind = 'ORIGINAL'`,
            );
            const valid = await countValidResources(db, scope);
            const row = result.rows[0] ?? {};
            const totalBytes = toNumber(row.total_bytes);
            return {
                value: valid ? Number((totalBytes / valid).toFixed(3)) : null,
                numerator: totalBytes,
                denominator: valid,
                detail: { scopeType: scope.scopeType, scopeKey: scope.scopeKey },
            };
        },
    },
    {
        key: 'cost_per_verified_resource',
        label: '每个已验证资源的成本',
        unit: 'cny',
        run: async (db, { asOf, windowDays, scope }) => {
            const windowStart = new Date(asOf.getTime() - windowDays * 24 * 3600 * 1000);
            const cost = await aggregateCost(db, scope, {
                costKind: scope.costKind,
                unit: null,
                windowStart,
                windowEnd: asOf,
            });
            const verified = await countVerifiedResources(db, scope);
            // 没有成本记录时无法断言「每资源成本为 0」：按工作台契约 §2.2 记为未知（value = null）。
            const hasEvidence = cost.entries > 0;
            return {
                value: hasEvidence && verified > 0
                    ? Number((cost.amount / verified).toFixed(6))
                    : null,
                numerator: Number(cost.amount.toFixed(6)),
                denominator: verified,
                detail: {
                    scopeType: scope.scopeType,
                    scopeKey: scope.scopeKey,
                    costKind: scope.costKind,
                    windowDays,
                    windowStart: windowStart.toISOString(),
                    windowEnd: asOf.toISOString(),
                    costEntries: cost.entries,
                    currency: 'CNY',
                    exactNumerator: cost.amount,
                    exactDenominator: verified,
                },
            };
        },
    },
    {
        key: 'manual_minutes_per_verified_resource',
        label: '每个已验证资源的人工处理时间',
        unit: 'minutes',
        run: async (db, { asOf, windowDays, scope }) => {
            const windowStart = new Date(asOf.getTime() - windowDays * 24 * 3600 * 1000);
            // 人工时间固定按 manual_time 类别统计，不受成本类别下钻影响。
            const manual = await aggregateCost(db, scope, {
                costKind: 'manual_time',
                unit: 'minutes',
                windowStart,
                windowEnd: asOf,
            });
            const verified = await countVerifiedResources(db, scope);
            const hasEvidence = manual.entries > 0;
            return {
                value: hasEvidence && verified > 0
                    ? Number((manual.quantity / verified).toFixed(6))
                    : null,
                numerator: Number(manual.quantity.toFixed(6)),
                denominator: verified,
                detail: {
                    scopeType: scope.scopeType,
                    scopeKey: scope.scopeKey,
                    costKind: 'manual_time',
                    scopeCostKind: scope.costKind,
                    windowDays,
                    windowStart: windowStart.toISOString(),
                    windowEnd: asOf.toISOString(),
                    manualTimeEntries: manual.entries,
                    exactNumerator: manual.quantity,
                    exactDenominator: verified,
                },
            };
        },
    },
];

/* -------------------------------------------------------------------------- */
/* 技术指标                                                                      */
/* -------------------------------------------------------------------------- */

const technicalSections: Array<{ key: string; title: string; metrics: MetricDefinition[] }> = [
    {
        key: 'collection',
        title: '采集与解析',
        metrics: [
            {
                key: 'collection_success_rate',
                label: '来源采集成功率',
                unit: 'ratio',
                run: async db => {
                    const result = await db.query(
                        `SELECT COUNT(*)::int AS total,
                                COUNT(*) FILTER (WHERE enabled AND last_error IS NULL AND last_run_at IS NOT NULL)::int AS healthy
                         FROM resource_sources`,
                    );
                    const row = result.rows[0] ?? {};
                    const total = toNumber(row.total);
                    return { value: ratio(toNumber(row.healthy), total), numerator: toNumber(row.healthy), denominator: total, detail: {} };
                },
            },
            {
                key: 'parse_backlog',
                label: '解析任务积压',
                unit: 'count',
                run: async db => {
                    const result = await db.query(
                        `SELECT COUNT(*)::int AS count FROM resource_parse_jobs WHERE state IN ('pending','processing')`,
                    );
                    return { value: toNumber(result.rows[0]?.count), detail: {} };
                },
            },
            {
                key: 'parse_oldest_pending_hours',
                label: '最老待解析等待时长',
                unit: 'hours',
                run: async db => {
                    const result = await db.query(
                        `SELECT COALESCE(MAX(EXTRACT(EPOCH FROM ($1::timestamptz - created_at)) / 3600.0), 0)::float8 AS hours
                         FROM resource_parse_jobs WHERE state IN ('pending','processing')`,
                        [new Date().toISOString()],
                    );
                    return { value: Number(toNumber(result.rows[0]?.hours).toFixed(3)), detail: {} };
                },
            },
        ],
    },
    {
        key: 'master_and_edition',
        title: '主档与连载',
        metrics: [
            {
                key: 'duplicate_cluster_confirm_rate',
                label: '重复聚类确认率',
                unit: 'ratio',
                run: async db => {
                    const result = await db.query(
                        `SELECT COUNT(*)::int AS total,
                                COUNT(*) FILTER (WHERE state = 'confirmed')::int AS confirmed
                         FROM resource_duplicate_clusters WHERE cluster_kind = 'CANDIDATE'`,
                    );
                    const row = result.rows[0] ?? {};
                    const total = toNumber(row.total);
                    return { value: ratio(toNumber(row.confirmed), total), numerator: toNumber(row.confirmed), denominator: total, detail: {} };
                },
            },
            {
                key: 'edition_missing_episode_count',
                label: '发行版本缺集数',
                unit: 'count',
                run: async db => {
                    const result = await db.query(
                        `SELECT COALESCE(SUM(jsonb_array_length(missing_episodes)), 0)::int AS count
                         FROM resource_editions`,
                    );
                    return { value: toNumber(result.rows[0]?.count), detail: {} };
                },
            },
            {
                key: 'stale_edition_count',
                label: '断更版本数',
                unit: 'count',
                run: async db => {
                    const result = await db.query(
                        `SELECT COUNT(*)::int AS count FROM resource_editions WHERE update_status = 'stale'`,
                    );
                    return { value: toNumber(result.rows[0]?.count), detail: {} };
                },
            },
            {
                key: 'ongoing_edition_count',
                label: '连载中版本数',
                unit: 'count',
                run: async db => {
                    const result = await db.query(
                        `SELECT COUNT(*)::int AS count FROM resource_editions WHERE update_status = 'ongoing'`,
                    );
                    return { value: toNumber(result.rows[0]?.count), detail: {} };
                },
            },
        ],
    },
    {
        key: 'distribution_and_share',
        title: '分发与分享',
        metrics: [
            {
                key: 'distribution_ready_rate',
                label: '目标就绪率',
                unit: 'ratio',
                run: async db => {
                    const result = await db.query(
                        `SELECT COUNT(*)::int AS total,
                                COUNT(*) FILTER (WHERE state = 'READY')::int AS ready,
                                COUNT(*) FILTER (WHERE state = 'UNKNOWN_REQUIRES_RECONCILIATION')::int AS unknown
                         FROM resource_distribution_targets`,
                    );
                    const row = result.rows[0] ?? {};
                    const total = toNumber(row.total);
                    return {
                        value: ratio(toNumber(row.ready), total),
                        numerator: toNumber(row.ready),
                        denominator: total,
                        detail: { unknown: toNumber(row.unknown) },
                    };
                },
            },
            {
                key: 'unknown_operation_count',
                label: '结果未知的写入数',
                unit: 'count',
                run: async db => {
                    const result = await db.query(
                        `SELECT COUNT(*)::int AS count FROM resource_external_operations WHERE state IN ('unknown','reconciling')`,
                    );
                    return { value: toNumber(result.rows[0]?.count), detail: {} };
                },
            },
            {
                key: 'share_health_rate',
                label: '分享健康率',
                unit: 'ratio',
                run: async db => {
                    const result = await db.query(
                        `SELECT COUNT(*)::int AS total,
                                COUNT(*) FILTER (WHERE state = 'HEALTHY')::int AS healthy
                         FROM resource_share_health_states`,
                    );
                    const row = result.rows[0] ?? {};
                    const total = toNumber(row.total);
                    return { value: ratio(toNumber(row.healthy), total), numerator: toNumber(row.healthy), denominator: total, detail: {} };
                },
            },
            {
                key: 'link_failure_rate',
                label: '链接失效率',
                unit: 'ratio',
                run: async db => {
                    const result = await db.query(
                        `SELECT COUNT(*)::int AS total,
                                COUNT(*) FILTER (WHERE result <> 'HEALTHY')::int AS failed
                         FROM resource_share_health_checks
                         WHERE checked_at >= now() - interval '30 days'`,
                    );
                    const row = result.rows[0] ?? {};
                    const total = toNumber(row.total);
                    return { value: ratio(toNumber(row.failed), total), numerator: toNumber(row.failed), denominator: total, detail: {} };
                },
            },
            {
                key: 'reconciliation_drift_count',
                label: '对账差异数',
                unit: 'count',
                run: async db => {
                    const result = await db.query(
                        `SELECT COUNT(*)::int AS count FROM resource_reconciliation_findings WHERE state = 'open'`,
                    );
                    return { value: toNumber(result.rows[0]?.count), detail: {} };
                },
            },
        ],
    },
    {
        key: 'halo_publication',
        title: 'Halo 发布',
        metrics: [
            {
                key: 'halo_publish_success_rate',
                label: '发布成功率',
                unit: 'ratio',
                run: async db => {
                    const result = await db.query(
                        `SELECT COUNT(*)::int AS total,
                                COUNT(*) FILTER (WHERE state = 'succeeded')::int AS succeeded
                         FROM resource_halo_publish_outbox WHERE protocol_version >= 2`,
                    );
                    const row = result.rows[0] ?? {};
                    const total = toNumber(row.total);
                    return { value: ratio(toNumber(row.succeeded), total), numerator: toNumber(row.succeeded), denominator: total, detail: {} };
                },
            },
            {
                key: 'halo_pending_step_count',
                label: '分步台账未完成数',
                unit: 'count',
                run: async db => {
                    const result = await db.query(
                        `SELECT COUNT(*)::int AS count FROM resource_halo_publish_steps WHERE state IN ('pending','running','unknown')`,
                    );
                    return { value: toNumber(result.rows[0]?.count), detail: {} };
                },
            },
            {
                key: 'open_reconciliation_block_count',
                label: '未解除对账阻塞数',
                unit: 'count',
                run: async db => {
                    const result = await db.query(
                        `SELECT COUNT(*)::int AS count FROM resource_halo_reconciliation_blocks WHERE state = 'open'`,
                    );
                    return { value: toNumber(result.rows[0]?.count), detail: {} };
                },
            },
        ],
    },
    {
        key: 'storage',
        title: '存储与容量',
        metrics: [
            {
                key: 'disk_usage_ratio',
                label: '磁盘使用率',
                unit: 'ratio',
                run: async db => {
                    const result = await db.query(
                        `SELECT COALESCE(AVG(usage_ratio), 0)::float8 AS ratio,
                                COUNT(*) FILTER (WHERE high_watermark)::int AS high_watermark_volumes
                         FROM resource_storage_volumes`,
                    );
                    const row = result.rows[0] ?? {};
                    return {
                        value: Number(toNumber(row.ratio).toFixed(6)),
                        detail: { highWatermarkVolumes: toNumber(row.high_watermark_volumes) },
                    };
                },
            },
            {
                key: 'high_watermark_pause_count',
                label: '高水位暂停次数',
                unit: 'count',
                run: async db => {
                    const result = await db.query(
                        `SELECT COUNT(*)::int AS count FROM resource_storage_volumes WHERE write_paused`,
                    );
                    return { value: toNumber(result.rows[0]?.count), detail: {} };
                },
            },
            {
                key: 'cleanup_reclaimed_bytes',
                label: '清理回收量',
                unit: 'bytes',
                run: async db => {
                    const result = await db.query(
                        `SELECT COALESCE(SUM(deleted_bytes), 0)::bigint AS bytes FROM resource_storage_cleanup_runs WHERE state = 'COMPLETED'`,
                    );
                    return { value: toNumber(result.rows[0]?.bytes), detail: {} };
                },
            },
            {
                key: 'orphan_file_count',
                label: '孤立文件数',
                unit: 'count',
                run: async db => {
                    const result = await db.query(
                        `SELECT COUNT(*)::int AS count FROM resource_storage_orphan_files WHERE decision = 'REPORTED'`,
                    );
                    return { value: toNumber(result.rows[0]?.count), detail: {} };
                },
            },
        ],
    },
    {
        key: 'takedown',
        title: '投诉下架',
        metrics: [
            {
                key: 'open_takedown_count',
                label: '未结投诉工单数',
                unit: 'count',
                run: async db => {
                    const result = await db.query(
                        `SELECT COUNT(*)::int AS count FROM resource_takedown_requests WHERE state NOT IN ('closed','rejected')`,
                    );
                    return { value: toNumber(result.rows[0]?.count), detail: {} };
                },
            },
            {
                key: 'takedown_failed_action_count',
                label: '下架失败动作数',
                unit: 'count',
                run: async db => {
                    const result = await db.query(
                        `SELECT COUNT(*)::int AS count FROM resource_takedown_actions WHERE state IN ('failed','unknown')`,
                    );
                    return { value: toNumber(result.rows[0]?.count), detail: {} };
                },
            },
            {
                key: 'frozen_scope_count',
                label: '生效冻结数',
                unit: 'count',
                run: async db => {
                    const result = await db.query(
                        `SELECT COUNT(*)::int AS count FROM resource_freeze_records WHERE state = 'frozen'`,
                    );
                    return { value: toNumber(result.rows[0]?.count), detail: {} };
                },
            },
        ],
    },
];

async function runMetric(
    definition: MetricDefinition,
    db: Db,
    context: MetricContext,
): Promise<MetricValue> {
    try {
        const outcome = await definition.run(db, context);
        return {
            key: definition.key,
            label: definition.label,
            value: outcome.value ?? null,
            numerator: outcome.numerator ?? null,
            denominator: outcome.denominator ?? null,
            unit: definition.unit,
            dataStatus: 'fresh',
            reasonCode: null,
            detail: outcome.detail ?? {},
        };
    } catch (error) {
        return {
            key: definition.key,
            label: definition.label,
            value: null,
            numerator: null,
            denominator: null,
            unit: definition.unit,
            dataStatus: 'unavailable',
            reasonCode: 'METRIC_SOURCE_UNAVAILABLE',
            detail: { message: error instanceof Error ? error.message : String(error) },
        };
    }
}

/**
 * 支持下钻的指标键：这些指标能按 scope（来源/账号/站点）切分。
 *
 * 不在此列表中的指标保持全站口径（例如跨来源重复率本身就没有单一来源视角），
 * 由 `scope.notAppliedTo` 显式列出，避免把全站数字误读成该 scope 的数字。
 */
const SCOPE_AWARE_METRIC_KEYS = new Set<string>([
    'daily_valid_new_resources',
    'valid_entry_ratio',
    'manual_minutes_per_valid_resource',
    'storage_bytes_per_valid_resource',
    'cost_per_verified_resource',
    'manual_minutes_per_verified_resource',
]);

/**
 * 看板概览：业务指标优先，技术指标在后。
 *
 * 统计时点固定为一次 asOf，概览与下钻共用同一口径（工作台契约 §7.1）。
 */
export async function getOperationsOverview(
    filters: {
        siteKey?: unknown;
        windowDays?: unknown;
        scopeType?: unknown;
        scopeKey?: unknown;
        sourceId?: unknown;
        accountId?: unknown;
        costKind?: unknown;
    } = {},
    db: Db = pool,
): Promise<OperationsOverview> {
    const siteKey = typeof filters.siteKey === 'string' && filters.siteKey.trim() ? filters.siteKey.trim() : 'default';
    const parsedWindow = filters.windowDays === undefined ? 30 : Number(filters.windowDays);
    if (!Number.isInteger(parsedWindow) || parsedWindow < 1 || parsedWindow > 365) {
        throw new OperationsMetricsError('统计窗口无效', 400, 'INVALID_REQUEST');
    }
    const scope = resolveMetricScope(filters, siteKey);
    const asOf = new Date();
    const context: MetricContext = { asOf, siteKey, windowDays: parsedWindow, scope };

    const business = await Promise.all(businessMetrics.map(definition => runMetric(definition, db, context)));
    const sections: MetricSection[] = [];
    for (const section of technicalSections) {
        const metrics = await Promise.all(section.metrics.map(definition => runMetric(definition, db, context)));
        const unavailable = metrics.filter(metric => metric.dataStatus === 'unavailable').length;
        sections.push({
            key: section.key,
            title: section.title,
            dataStatus: unavailable === metrics.length ? 'unavailable' : unavailable ? 'stale' : 'fresh',
            lastSuccessAt: unavailable === metrics.length ? null : asOf.toISOString(),
            metrics,
        });
    }
    const technical = sections.flatMap(section => section.metrics);
    const all = [...business, ...technical];
    const overall: MetricDataStatus = all.every(metric => metric.dataStatus === 'unavailable')
        ? 'unavailable'
        : all.some(metric => metric.dataStatus === 'unavailable')
            ? 'stale'
            : 'fresh';
    const allKeys = all.map(metric => metric.key);

    return {
        asOf: asOf.toISOString(),
        siteKey,
        dataStatus: overall,
        scope: {
            ...scope,
            appliedTo: allKeys.filter(key => SCOPE_AWARE_METRIC_KEYS.has(key)),
            notAppliedTo: allKeys.filter(key => !SCOPE_AWARE_METRIC_KEYS.has(key)),
        },
        business,
        technical,
        sections,
    };
}

/**
 * 固化一天的指标快照，保证看板口径可回溯（总方案 §12.3）。
 *
 * scope_key 反映实际口径：未下钻时为 'global'，下钻时为 `source:<uuid>` / `account:<uuid>` / `site:<siteKey>`。
 * 历史遗留的 'global' 快照不做数据迁移，读取时仍然可见（见 listMetricSnapshots）。
 */
export async function snapshotOperationsMetrics(
    snapshotDate: string,
    db: Db = pool,
    options: {
        siteKey?: string;
        scopeType?: string;
        scopeKey?: string;
        sourceId?: string;
        accountId?: string;
        costKind?: string;
    } = {},
): Promise<number> {
    const siteKey = options.siteKey ?? 'default';
    const overview = await getOperationsOverview({
        siteKey,
        scopeType: options.scopeType,
        scopeKey: options.scopeKey,
        sourceId: options.sourceId,
        accountId: options.accountId,
        costKind: options.costKind,
    }, db);
    const day = /^\d{4}-\d{2}-\d{2}$/.test(snapshotDate) ? snapshotDate : overview.asOf.slice(0, 10);
    const scopeKey = overview.scope.scopeKey;
    let written = 0;
    for (const metric of [...overview.business, ...overview.technical]) {
        await db.query(
            `INSERT INTO resource_operational_metric_snapshots
                (snapshot_date, metric_key, scope_key, value, numerator, denominator, unit, data_status, detail, computed_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now())
             ON CONFLICT (snapshot_date, metric_key, scope_key) DO UPDATE SET
                value = EXCLUDED.value, numerator = EXCLUDED.numerator, denominator = EXCLUDED.denominator,
                unit = EXCLUDED.unit, data_status = EXCLUDED.data_status, detail = EXCLUDED.detail,
                computed_at = now()`,
            [
                day,
                metric.key,
                scopeKey,
                metric.value,
                toSnapshotInteger(metric.numerator),
                toSnapshotInteger(metric.denominator),
                metric.unit,
                metric.dataStatus,
                JSON.stringify(metric.detail ?? {}),
            ],
        );
        written += 1;
    }
    return written;
}

/**
 * 快照列 numerator/denominator 是 bigint：非整数分子（如金额）只能取整，
 * 精确值保留在 detail.exactNumerator / detail.exactDenominator 中。
 */
function toSnapshotInteger(value: number | null): number | null {
    if (value === null || value === undefined) return null;
    if (!Number.isFinite(value)) return null;
    return Math.round(value);
}

/** 读取已固化的指标快照。 */
export async function listMetricSnapshots(
    filters: { date?: unknown; metricKey?: unknown; scopeKey?: unknown; limit?: unknown } = {},
    db: Db = pool,
): Promise<Array<{
    snapshotDate: string;
    metricKey: string;
    scopeKey: string;
    value: number | null;
    numerator: number | null;
    denominator: number | null;
    unit: string;
    dataStatus: string;
    /** 历史遗留的全站口径快照（scope_key='global'）。 */
    legacyGlobal: boolean;
    computedAt: string;
}>> {
    const limit = filters.limit === undefined ? 100 : Number(filters.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
        throw new OperationsMetricsError('分页参数无效', 400, 'INVALID_REQUEST');
    }
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (typeof filters.date === 'string' && filters.date.trim()) {
        params.push(filters.date.trim());
        conditions.push(`snapshot_date = $${params.length}::date`);
    }
    if (typeof filters.metricKey === 'string' && filters.metricKey.trim()) {
        params.push(filters.metricKey.trim());
        conditions.push(`metric_key = $${params.length}`);
    }
    if (typeof filters.scopeKey === 'string' && filters.scopeKey.trim()) {
        params.push(filters.scopeKey.trim());
        // 历史 'global' 快照必须仍然可读：按 scope 过滤时一并返回，并标记 legacyGlobal。
        conditions.push(`(scope_key = $${params.length} OR scope_key = 'global')`);
    }
    params.push(limit);
    const result = await db.query(
        `SELECT snapshot_date::text AS snapshot_date, metric_key, scope_key, value, numerator, denominator, unit, data_status, computed_at
         FROM resource_operational_metric_snapshots
         ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
         ORDER BY snapshot_date DESC, metric_key ASC
         LIMIT $${params.length}`,
        params,
    );
    return result.rows.map(row => ({
        snapshotDate: String(row.snapshot_date),
        metricKey: row.metric_key,
        scopeKey: row.scope_key,
        value: row.value === null ? null : Number(row.value),
        numerator: row.numerator === null ? null : Number(row.numerator),
        denominator: row.denominator === null ? null : Number(row.denominator),
        unit: row.unit,
        dataStatus: row.data_status,
        legacyGlobal: String(row.scope_key) === 'global',
        computedAt: new Date(row.computed_at).toISOString(),
    }));
}
