import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { pool } from '../../db/index.js';
import { transaction } from '../../db/transaction.js';
import { isUuid } from '../../utils/typeGuards.js';

/**
 * M7 成本台账与规模预算服务（总方案 §10.6 成本统计、§12.3「预算与止损」、§15.2 门禁）。
 *
 * 职责边界：
 * - 本模块只做成本事实记账、预算聚合与止损判定，不做网络与模型调用，不执行任何外部副作用；
 * - 台账是 append-only 事实表：修正靠冲销条目表达，历史行不被覆盖；
 * - 金额一律由服务端按 quantity × unit_price 计算，客户端传入的金额不被信任；
 * - detail 只保存脱敏摘要与受限引用，凭据、完整分享链接与提取码不得进入台账或审计（总方案 §16.1）。
 *
 * 预算门禁的使用约定（总方案 §15.2）：
 * - `assertBudgetAvailable` 只允许挂在**可暂停的写入路径**（付费采集、模型推理、转码、大批量分发等）；
 * - 撤回、投诉下架、清理、对账与回读路径**不得**调用它：预算不足只暂停相关付费/模型任务，
 *   不降低授权、版本、校验、对账与撤回要求；
 * - `recordCostEntry` 本身不做预算判定：费用已经发生的事实必须无条件记账，
 *   否则超支本身会因「预算不足」而丢失记账，掩盖真实消耗。
 */

/** 只读句柄：连接池与事务客户端都提供 query。 */
export type CostReadDb = Pick<Pool, 'query'>;
/** 可写句柄：需要事务时必须提供可 connect 的连接池或事务客户端。 */
export type CostWriteDb = Pool | PoolClient;

/** 成本归属范围类别。 */
export const COST_SCOPE_TYPES = ['global', 'source', 'account', 'site'] as const;
export type CostScopeType = typeof COST_SCOPE_TYPES[number];

/** 成本类别。 */
export const COST_KINDS = [
    'storage', 'bandwidth', 'transcode', 'ai_inference', 'manual_time', 'transfer',
] as const;
export type CostKind = typeof COST_KINDS[number];

/** 预算周期。 */
export const BUDGET_PERIODS = ['daily', 'monthly'] as const;
export type BudgetPeriod = typeof BUDGET_PERIODS[number];

/** 预算状态：'paused' 为人工止损，'exhausted' 允许被固定或按消耗自动判定。 */
export type BudgetState = 'active' | 'exhausted' | 'paused';

/** 服务端错误：携带机器可读 `code` 与 HTTP `statusCode`。 */
export class CostAccountingError extends Error {
    readonly statusCode: number;
    readonly code: string;

    constructor(message: string, statusCode = 400, code = 'INVALID_REQUEST') {
        super(message);
        this.name = 'CostAccountingError';
        this.statusCode = statusCode;
        this.code = code;
    }
}

/** 成本台账条目。 */
export interface CostEntry {
    id: string;
    scopeType: string;
    scopeKey: string;
    costKind: string;
    quantity: number;
    unit: string;
    unitPrice: number;
    amount: number;
    currency: string;
    resourceType: string | null;
    resourceId: string | null;
    occurredAt: string;
    recordedBy: string;
    requestId: string | null;
    idempotencyKey: string | null;
    detail: Record<string, unknown>;
    createdAt: string;
}

/** 预算状态视图。 */
export interface BudgetStatus {
    scopeType: string;
    scopeKey: string;
    costKind: string;
    period: string;
    /** 未配置预算时为 null：上限未知不等于「无限」以外的任何具体值。 */
    limitAmount: number | null;
    consumedAmount: number;
    warnRatio: number | null;
    /** 'none' 表示该 scope + 成本类别没有配置预算行。 */
    state: BudgetState | 'none';
    /** consumed / limit；未配置预算或上限为 0 时为 null。 */
    ratio: number | null;
    exhausted: boolean;
    /** 已达告警线但尚未耗尽：只提示，不自动停写。 */
    warning: boolean;
    configured: boolean;
    entries: number;
    periodStart: string;
    periodEnd: string;
    asOf: string;
}

/* -------------------------------------------------------------------------- */
/* 纯函数：口径、金额与幂等键                                                   */
/* -------------------------------------------------------------------------- */

/**
 * 规范化 scope_key。
 *
 * `global` 固定为 'global'；其余 scope 统一带前缀（`source:<uuid>` / `account:<uuid>` / `site:<siteKey>`），
 * 保证同一个 scope 在台账、预算与指标快照里使用同一个稳定键。
 */
export function normalizeScopeKey(scopeType: string, scopeKey: string): string {
    const type = scopeType.trim();
    const key = scopeKey.trim();
    if (!key) {
        throw new CostAccountingError('成本归属键无效', 400, 'INVALID_REQUEST');
    }
    if (type === 'global') return 'global';
    if (key.startsWith(`${type}:`)) return key;
    return `${type}:${key}`;
}

/**
 * 预算周期窗口（按 UTC 切分，保证跨机器口径一致）。
 *
 * - daily：[当日 00:00:00Z, 次日 00:00:00Z)
 * - monthly：[当月 1 日 00:00:00Z, 次月 1 日 00:00:00Z)
 */
export function periodWindow(period: string, asOf: Date): { start: Date; end: Date } {
    const time = asOf.getTime();
    if (!Number.isFinite(time)) {
        throw new CostAccountingError('统计时点无效', 400, 'INVALID_REQUEST');
    }
    if (period === 'daily') {
        const start = new Date(Date.UTC(asOf.getUTCFullYear(), asOf.getUTCMonth(), asOf.getUTCDate()));
        const end = new Date(Date.UTC(asOf.getUTCFullYear(), asOf.getUTCMonth(), asOf.getUTCDate() + 1));
        return { start, end };
    }
    if (period === 'monthly') {
        const start = new Date(Date.UTC(asOf.getUTCFullYear(), asOf.getUTCMonth(), 1));
        const end = new Date(Date.UTC(asOf.getUTCFullYear(), asOf.getUTCMonth() + 1, 1));
        return { start, end };
    }
    throw new CostAccountingError('预算周期无效', 400, 'INVALID_REQUEST');
}

/** 成本金额：服务端按数量 × 单价计算，保留 6 位小数（与 numeric(18,6) 对齐）。 */
export function computeCostAmount(quantity: number, unitPrice: number): number {
    const product = quantity * unitPrice;
    if (!Number.isFinite(product)) {
        throw new CostAccountingError('成本金额无效', 400, 'INVALID_REQUEST');
    }
    return Number(product.toFixed(6));
}

/** 幂等键输入（已规范化）。 */
export interface CostIdempotencyInput {
    scopeType: string;
    scopeKey: string;
    costKind: string;
    resourceType: string | null;
    resourceId: string | null;
    quantity: number;
    unit: string;
    unitPrice: number;
    currency: string;
    requestId: string | null;
    occurredAt: Date;
}

/**
 * 派生幂等键：同一 scope + 成本类别 + 资源 + 周期内完全相同的成本事实只记一次。
 *
 * - 显式传入 `idempotencyKey` 时以调用方键为准（推荐：把转存/推理请求号带进来，
 *   这样同一天内的多次同类费用不会被合并）；
 * - 未显式传入时，按 scope/类别/资源/UTC 日/数量/单位/单价/币种/请求号派生：
 *   同一天、同一请求号的重复记账会被折叠，不重复累加预算消耗。
 */
export function deriveCostIdempotencyKey(input: CostIdempotencyInput): string {
    const day = input.occurredAt.toISOString().slice(0, 10);
    const payload = [
        input.scopeType, input.scopeKey, input.costKind,
        input.resourceType ?? '', input.resourceId ?? '',
        day, String(input.quantity), input.unit, String(input.unitPrice),
        input.currency, input.requestId ?? '',
    ].join('|');
    return `auto:${createHash('sha256').update(payload).digest('hex')}`;
}

/* -------------------------------------------------------------------------- */
/* 入参校验                                                                    */
/* -------------------------------------------------------------------------- */

function requireScopeType(value: unknown): string {
    if (typeof value !== 'string' || !COST_SCOPE_TYPES.includes(value as CostScopeType)) {
        throw new CostAccountingError('成本归属范围无效', 400, 'INVALID_REQUEST');
    }
    return value;
}

function requireCostKind(value: unknown): string {
    if (typeof value !== 'string' || !COST_KINDS.includes(value as CostKind)) {
        throw new CostAccountingError('成本类别无效', 400, 'INVALID_REQUEST');
    }
    return value;
}

function requirePeriod(value: unknown): string {
    if (typeof value !== 'string' || !BUDGET_PERIODS.includes(value as BudgetPeriod)) {
        throw new CostAccountingError('预算周期无效', 400, 'INVALID_REQUEST');
    }
    return value;
}

function requireNonNegativeNumber(value: unknown, label: string): number {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) {
        throw new CostAccountingError(`${label}无效`, 400, 'INVALID_REQUEST');
    }
    return parsed;
}

function requireText(value: unknown, label: string, maxLength = 200): string {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
        throw new CostAccountingError(`${label}无效`, 400, 'INVALID_REQUEST');
    }
    return value.trim();
}

function optionalText(value: unknown, label: string, maxLength = 200): string | null {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string') {
        throw new CostAccountingError(`${label}无效`, 400, 'INVALID_REQUEST');
    }
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (trimmed.length > maxLength) {
        throw new CostAccountingError(`${label}无效`, 400, 'INVALID_REQUEST');
    }
    return trimmed;
}

function optionalUuid(value: unknown, label: string): string | null {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string' || !isUuid(value)) {
        throw new CostAccountingError(`${label}无效`, 400, 'INVALID_REQUEST');
    }
    return value;
}

/** 告警比例校验：必须落在 (0, 1]。 */
export function validateWarnRatio(value: unknown): number {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1) {
        throw new CostAccountingError('告警比例无效', 400, 'INVALID_REQUEST');
    }
    return Number(parsed.toFixed(4));
}

/** 预算上限校验：不得为负；0 是显式止损值，表示该 scope 一律停写。 */
export function validateLimitAmount(value: unknown): number {
    return requireNonNegativeNumber(value, '预算上限');
}

/* -------------------------------------------------------------------------- */
/* 记账                                                                        */
/* -------------------------------------------------------------------------- */

/** 记账入参。 */
export interface RecordCostEntryInput {
    scopeType: string;
    scopeKey: string;
    costKind: string;
    quantity: number;
    unit: string;
    unitPrice?: number | null;
    currency?: string | null;
    resourceType?: string | null;
    resourceId?: string | null;
    occurredAt?: Date | string | null;
    recordedBy: string;
    requestId?: string | null;
    idempotencyKey?: string | null;
    detail?: Record<string, unknown> | null;
}

/**
 * 写入一条成本事实。
 *
 * - 金额由服务端计算；
 * - 幂等：同一条成本事实重复提交只保留一行，预算消耗不重复累加；
 * - 不做预算判定：费用已经发生，必须无条件记账（见文件头说明）。
 */
export async function recordCostEntry(
    db: CostReadDb,
    input: RecordCostEntryInput,
): Promise<CostEntry> {
    const scopeType = requireScopeType(input.scopeType);
    const scopeKey = normalizeScopeKey(scopeType, requireText(input.scopeKey, '成本归属键'));
    const costKind = requireCostKind(input.costKind);
    const quantity = requireNonNegativeNumber(input.quantity, '成本数量');
    const unit = requireText(input.unit, '计量单位', 64);
    const unitPrice = requireNonNegativeNumber(input.unitPrice ?? 0, '单位单价');
    const currency = optionalText(input.currency ?? 'CNY', '币种', 16) ?? 'CNY';
    const resourceType = optionalText(input.resourceType, '资源类型', 64);
    const resourceId = optionalUuid(input.resourceId, '资源标识');
    if ((resourceType === null) !== (resourceId === null)) {
        throw new CostAccountingError('资源归因必须同时提供资源类型与资源标识', 400, 'INVALID_REQUEST');
    }
    const recordedBy = requireText(input.recordedBy, '记账人', 200);
    const requestId = optionalText(input.requestId, '请求标识', 200);
    const detail = input.detail ?? {};
    if (!detail || typeof detail !== 'object' || Array.isArray(detail)) {
        throw new CostAccountingError('成本明细无效', 400, 'INVALID_REQUEST');
    }
    let occurredAt = new Date();
    if (input.occurredAt !== undefined && input.occurredAt !== null) {
        const parsed = input.occurredAt instanceof Date ? input.occurredAt : new Date(String(input.occurredAt));
        if (Number.isNaN(parsed.getTime())) {
            throw new CostAccountingError('发生时间无效', 400, 'INVALID_REQUEST');
        }
        occurredAt = parsed;
    }
    const amount = computeCostAmount(quantity, unitPrice);
    const idempotencyKey = optionalText(input.idempotencyKey, '幂等键', 200)
        ?? deriveCostIdempotencyKey({
            scopeType, scopeKey, costKind, resourceType, resourceId,
            quantity, unit, unitPrice, currency, requestId, occurredAt,
        });

    const inserted = await db.query(
        `INSERT INTO resource_cost_entries
            (scope_type, scope_key, cost_kind, quantity, unit, unit_price, amount, currency,
             resource_type, resource_id, occurred_at, recorded_by, request_id, idempotency_key, detail)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb)
         ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
         RETURNING id, scope_type, scope_key, cost_kind, quantity, unit, unit_price, amount, currency,
                   resource_type, resource_id, occurred_at, recorded_by, request_id, idempotency_key,
                   detail, created_at`,
        [
            scopeType, scopeKey, costKind, quantity, unit, unitPrice, amount, currency,
            resourceType, resourceId, occurredAt.toISOString(), recordedBy, requestId,
            idempotencyKey, JSON.stringify(detail),
        ],
    );
    if (inserted.rows[0]) return mapCostEntry(inserted.rows[0]);
    const existing = await db.query(
        `SELECT id, scope_type, scope_key, cost_kind, quantity, unit, unit_price, amount, currency,
                resource_type, resource_id, occurred_at, recorded_by, request_id, idempotency_key,
                detail, created_at
         FROM resource_cost_entries WHERE idempotency_key = $1`,
        [idempotencyKey],
    );
    if (!existing.rows[0]) {
        throw new CostAccountingError('成本记账结果无法确认', 500, 'COST_ENTRY_UNCONFIRMED');
    }
    return mapCostEntry(existing.rows[0]);
}

/** 条目列表过滤条件。 */
export interface ListCostEntriesFilters {
    scopeType?: unknown;
    scopeKey?: unknown;
    costKind?: unknown;
    resourceType?: unknown;
    resourceId?: unknown;
    from?: unknown;
    to?: unknown;
    limit?: unknown;
    offset?: unknown;
}

/** 分页结果。 */
export interface PagedResult<T> {
    items: T[];
    total: number;
    limit: number;
    offset: number;
}

/** 按 scope / 成本类别 / 时间窗口分页查询成本台账。 */
export async function listCostEntries(
    db: CostReadDb,
    filters: ListCostEntriesFilters = {},
): Promise<PagedResult<CostEntry>> {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (filters.scopeType !== undefined && filters.scopeType !== null && filters.scopeType !== '') {
        params.push(requireScopeType(filters.scopeType));
        conditions.push(`scope_type = $${params.length}`);
    }
    if (typeof filters.scopeKey === 'string' && filters.scopeKey.trim()) {
        params.push(filters.scopeKey.trim());
        conditions.push(`scope_key = $${params.length}`);
    }
    if (filters.costKind !== undefined && filters.costKind !== null && filters.costKind !== '') {
        params.push(requireCostKind(filters.costKind));
        conditions.push(`cost_kind = $${params.length}`);
    }
    if (typeof filters.resourceType === 'string' && filters.resourceType.trim()) {
        params.push(filters.resourceType.trim());
        conditions.push(`resource_type = $${params.length}`);
    }
    if (filters.resourceId !== undefined && filters.resourceId !== null && filters.resourceId !== '') {
        params.push(optionalUuid(filters.resourceId, '资源标识'));
        conditions.push(`resource_id = $${params.length}`);
    }
    if (typeof filters.from === 'string' && filters.from.trim()) {
        const from = new Date(filters.from.trim());
        if (Number.isNaN(from.getTime())) {
            throw new CostAccountingError('起始时间无效', 400, 'INVALID_REQUEST');
        }
        params.push(from.toISOString());
        conditions.push(`occurred_at >= $${params.length}::timestamptz`);
    }
    if (typeof filters.to === 'string' && filters.to.trim()) {
        const to = new Date(filters.to.trim());
        if (Number.isNaN(to.getTime())) {
            throw new CostAccountingError('结束时间无效', 400, 'INVALID_REQUEST');
        }
        params.push(to.toISOString());
        conditions.push(`occurred_at < $${params.length}::timestamptz`);
    }
    const limit = filters.limit === undefined ? 50 : Number(filters.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
        throw new CostAccountingError('分页参数无效', 400, 'INVALID_REQUEST');
    }
    const offset = filters.offset === undefined ? 0 : Number(filters.offset);
    if (!Number.isInteger(offset) || offset < 0) {
        throw new CostAccountingError('分页参数无效', 400, 'INVALID_REQUEST');
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const counted = await db.query(`SELECT COUNT(*)::int AS count FROM resource_cost_entries ${where}`, params);
    const rows = await db.query(
        `SELECT id, scope_type, scope_key, cost_kind, quantity, unit, unit_price, amount, currency,
                resource_type, resource_id, occurred_at, recorded_by, request_id, idempotency_key,
                detail, created_at
         FROM resource_cost_entries ${where}
         ORDER BY occurred_at DESC, id DESC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset],
    );
    return {
        items: rows.rows.map(mapCostEntry),
        total: toNumber(counted.rows[0]?.count),
        limit,
        offset,
    };
}

/* -------------------------------------------------------------------------- */
/* 预算                                                                        */
/* -------------------------------------------------------------------------- */

/** 预算查询条件。 */
export interface BudgetQuery {
    scopeType: string;
    scopeKey: string;
    costKind: string;
    period: string;
    asOf?: Date;
}

/**
 * 读取数据库当前时间。
 *
 * 预算的生效判断必须和预算行的 `effective_from`（数据库写入时用 `now()` 生成）使用**同一个时钟源**。
 * 若这里用应用进程时钟比较，两边只要存在几十毫秒的偏差（容器与宿主时钟不同步即会出现），
 * 就会出现「刚配置的预算对闸门不可见」——预算到限却仍然放行，属于危险的漏判。
 *
 * 返回 `null` 表示「这个句柄拿不到数据库时钟」（例如单元测试用的最小桩）；
 * 真实数据库查询失败会直接抛错，不会静默回退默认值。
 */
async function readDatabaseNow(db: CostReadDb): Promise<Date | null> {
    const result = await db.query('SELECT now() AS db_now');
    const value = result.rows[0]?.db_now;
    if (value === undefined || value === null) return null;
    const parsed = value instanceof Date ? value : new Date(String(value));
    return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * 读取预算状态。
 *
 * 消耗额来自 `resource_cost_entries` 按周期窗口重新聚合（不依赖增量计数，口径不会漂移）。
 */
export async function getBudgetStatus(db: CostReadDb, query: BudgetQuery): Promise<BudgetStatus> {
    const scopeType = requireScopeType(query.scopeType);
    const scopeKey = normalizeScopeKey(scopeType, requireText(query.scopeKey, '成本归属键'));
    const costKind = requireCostKind(query.costKind);
    const period = requirePeriod(query.period);
    // 未显式指定评估时刻时以数据库时钟为准（见 readDatabaseNow 的说明）。
    const explicitAsOf = query.asOf instanceof Date && !Number.isNaN(query.asOf.getTime());
    const dbNow = explicitAsOf ? null : await readDatabaseNow(db);
    const asOf = explicitAsOf ? (query.asOf as Date) : (dbNow ?? new Date());
    const { start, end } = periodWindow(period, asOf);

    const budget = await db.query(
        `SELECT id, limit_amount, warn_ratio, effective_from, effective_until, state
         FROM resource_scale_budgets
         WHERE scope_type = $1 AND scope_key = $2 AND cost_kind = $3 AND period = $4
           AND effective_from <= $5::timestamptz
           AND (effective_until IS NULL OR effective_until > $5::timestamptz)`,
        [scopeType, scopeKey, costKind, period, asOf.toISOString()],
    );
    const consumed = await db.query(
        `SELECT COALESCE(SUM(amount), 0)::numeric AS amount, COUNT(*)::int AS entries
         FROM resource_cost_entries
         WHERE scope_type = $1 AND scope_key = $2 AND cost_kind = $3
           AND occurred_at >= $4::timestamptz AND occurred_at < $5::timestamptz`,
        [scopeType, scopeKey, costKind, start.toISOString(), end.toISOString()],
    );
    const consumedRow = consumed.rows[0] ?? {};
    const consumedAmount = toNumber(consumedRow.amount);
    const entries = toNumber(consumedRow.entries);
    const row = budget.rows[0];

    if (!row) {
        return {
            scopeType, scopeKey, costKind, period,
            limitAmount: null,
            consumedAmount,
            warnRatio: null,
            state: 'none',
            ratio: null,
            exhausted: false,
            warning: false,
            configured: false,
            entries,
            periodStart: start.toISOString(),
            periodEnd: end.toISOString(),
            asOf: asOf.toISOString(),
        };
    }

    const limitAmount = toNumber(row.limit_amount);
    const warnRatio = toNumber(row.warn_ratio);
    const storedState = String(row.state) as BudgetState;
    const ratio = limitAmount > 0 ? Number((consumedAmount / limitAmount).toFixed(6)) : null;
    // 上限为 0 是显式止损（该 scope 一律停写），不是「没有上限」。
    const overLimit = consumedAmount >= limitAmount;
    const exhausted = overLimit;
    const state: BudgetState = storedState === 'paused'
        ? 'paused'
        : storedState === 'exhausted' || exhausted ? 'exhausted' : 'active';
    return {
        scopeType, scopeKey, costKind, period,
        limitAmount,
        consumedAmount,
        warnRatio,
        state,
        ratio,
        exhausted: state === 'exhausted',
        warning: !exhausted && state !== 'paused' && ratio !== null && warnRatio > 0 && ratio >= warnRatio,
        configured: true,
        entries,
        periodStart: start.toISOString(),
        periodEnd: end.toISOString(),
        asOf: asOf.toISOString(),
    };
}

/**
 * 预算闸门：超预算时明确失败，绝不静默通过。
 *
 * 只允许挂在可暂停的写入路径；撤回、投诉、清理与对账路径不得调用（总方案 §15.2）。
 */
export async function assertBudgetAvailable(
    db: CostReadDb,
    query: BudgetQuery & { amount?: number },
): Promise<BudgetStatus> {
    const status = await getBudgetStatus(db, query);
    if (status.state === 'paused') {
        throw new CostAccountingError(
            `预算已人工暂停（${status.scopeType}:${status.scopeKey} / ${status.costKind}），相关任务不得继续写入`,
            409,
            'BUDGET_PAUSED',
        );
    }
    const incoming = query.amount === undefined ? 0 : requireNonNegativeNumber(query.amount, '本次成本');
    if (status.limitAmount !== null) {
        if (status.consumedAmount >= status.limitAmount) {
            throw new CostAccountingError(
                `预算已耗尽（${status.scopeType}:${status.scopeKey} / ${status.costKind}），相关付费任务必须暂停`,
                409,
                'BUDGET_EXHAUSTED',
            );
        }
        if (status.consumedAmount + incoming > status.limitAmount) {
            throw new CostAccountingError(
                `本次写入将超出预算上限（${status.scopeType}:${status.scopeKey} / ${status.costKind}），相关付费任务必须暂停`,
                409,
                'BUDGET_EXHAUSTED',
            );
        }
    }
    return status;
}

/** 预算写入入参。 */
export interface SetBudgetInput {
    scopeType: string;
    scopeKey: string;
    costKind: string;
    period: string;
    limitAmount: number;
    warnRatio?: number | null;
    effectiveFrom?: Date | string | null;
    effectiveUntil?: Date | string | null;
    state?: string | null;
    actor?: string | null;
    reason?: string | null;
}

/** 预算行。 */
export interface ScaleBudget {
    id: string;
    scopeType: string;
    scopeKey: string;
    costKind: string;
    period: string;
    limitAmount: number;
    warnRatio: number;
    effectiveFrom: string;
    effectiveUntil: string | null;
    state: BudgetState;
    createdAt: string;
    updatedAt: string;
}

/**
 * 设置或更新预算（同一 scope + 类别 + 周期只有一行，重复设置即更新）。
 *
 * 写操作记审计：操作者、时间、前后摘要与原因（总方案 §12.2）。
 */
export async function setBudget(
    db: CostWriteDb,
    input: SetBudgetInput,
): Promise<ScaleBudget> {
    const scopeType = requireScopeType(input.scopeType);
    const scopeKey = normalizeScopeKey(scopeType, requireText(input.scopeKey, '成本归属键'));
    const costKind = requireCostKind(input.costKind);
    const period = requirePeriod(input.period);
    const limitAmount = validateLimitAmount(input.limitAmount);
    const warnRatio = input.warnRatio === undefined || input.warnRatio === null
        ? 0.8
        : validateWarnRatio(input.warnRatio);
    // effective_from 默认由**数据库时钟**决定：预算行写入与预算闸门判定必须用同一时钟源，
    // 否则应用进程与数据库时钟的偏差会让「刚设置的预算」在一小段时间内对闸门不可见。
    let effectiveFrom: Date | null = null;
    if (input.effectiveFrom !== undefined && input.effectiveFrom !== null) {
        const parsed = input.effectiveFrom instanceof Date ? input.effectiveFrom : new Date(String(input.effectiveFrom));
        if (Number.isNaN(parsed.getTime())) {
            throw new CostAccountingError('生效时间无效', 400, 'INVALID_REQUEST');
        }
        effectiveFrom = parsed;
    }
    let effectiveUntil: Date | null = null;
    if (input.effectiveUntil !== undefined && input.effectiveUntil !== null) {
        const parsed = input.effectiveUntil instanceof Date ? input.effectiveUntil : new Date(String(input.effectiveUntil));
        if (Number.isNaN(parsed.getTime())) {
            throw new CostAccountingError('失效时间无效', 400, 'INVALID_REQUEST');
        }
        effectiveUntil = parsed;
    }
    // 生效时间显式给出时，先在触达数据库之前校验窗口合法性。
    if (effectiveFrom && effectiveUntil && effectiveUntil.getTime() <= effectiveFrom.getTime()) {
        throw new CostAccountingError('失效时间必须晚于生效时间', 400, 'INVALID_REQUEST');
    }
    const state = input.state === undefined || input.state === null
        ? 'active'
        : requireBudgetState(input.state);
    const actor = optionalText(input.actor, '操作者', 200);
    const reason = optionalText(input.reason, '变更原因', 500);

    return withCostTransaction(db, async client => {
        const effectiveFromValue = effectiveFrom ?? (await readDatabaseNow(client)) ?? new Date();
        if (effectiveUntil && effectiveUntil.getTime() <= effectiveFromValue.getTime()) {
            throw new CostAccountingError('失效时间必须晚于生效时间', 400, 'INVALID_REQUEST');
        }
        const existing = await client.query(
            `SELECT id, limit_amount, warn_ratio, effective_from, effective_until, state
             FROM resource_scale_budgets
             WHERE scope_type = $1 AND scope_key = $2 AND cost_kind = $3 AND period = $4`,
            [scopeType, scopeKey, costKind, period],
        );
        const before = existing.rows[0] ?? null;
        const updated = await client.query(
            `INSERT INTO resource_scale_budgets
                (scope_type, scope_key, cost_kind, period, limit_amount, warn_ratio,
                 effective_from, effective_until, state)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
             ON CONFLICT (scope_type, scope_key, cost_kind, period) DO UPDATE SET
                limit_amount = EXCLUDED.limit_amount,
                warn_ratio = EXCLUDED.warn_ratio,
                effective_from = EXCLUDED.effective_from,
                effective_until = EXCLUDED.effective_until,
                state = EXCLUDED.state,
                updated_at = now()
             RETURNING id, scope_type, scope_key, cost_kind, period, limit_amount, warn_ratio,
                       effective_from, effective_until, state, created_at, updated_at`,
            [scopeType, scopeKey, costKind, period, limitAmount, warnRatio,
                effectiveFromValue.toISOString(), effectiveUntil ? effectiveUntil.toISOString() : null, state],
        );
        const next = mapBudget(updated.rows[0]);
        await client.query(
            `INSERT INTO resource_audit_events (entity_type, entity_id, action, actor_type, actor_id, request_id,
                before_summary, after_summary, reason, created_at)
             VALUES ('scale_budget', $1, 'set_scale_budget', 'operator', $2, NULL, $3::jsonb, $4::jsonb, $5, now())`,
            [next.id, actor,
                JSON.stringify(before ? budgetSummary(before) : {}),
                JSON.stringify(budgetSummary(updated.rows[0])),
                reason],
        );
        return next;
    });
}

/** 预算列表过滤条件。 */
export interface ListBudgetsFilters {
    scopeType?: unknown;
    scopeKey?: unknown;
    costKind?: unknown;
    period?: unknown;
    limit?: unknown;
    offset?: unknown;
}

/** 预算状态列表（含实时消耗额）。 */
export async function listBudgets(
    db: CostReadDb,
    filters: ListBudgetsFilters = {},
): Promise<PagedResult<BudgetStatus>> {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (filters.scopeType !== undefined && filters.scopeType !== null && filters.scopeType !== '') {
        params.push(requireScopeType(filters.scopeType));
        conditions.push(`scope_type = $${params.length}`);
    }
    if (typeof filters.scopeKey === 'string' && filters.scopeKey.trim()) {
        params.push(filters.scopeKey.trim());
        conditions.push(`scope_key = $${params.length}`);
    }
    if (filters.costKind !== undefined && filters.costKind !== null && filters.costKind !== '') {
        params.push(requireCostKind(filters.costKind));
        conditions.push(`cost_kind = $${params.length}`);
    }
    if (filters.period !== undefined && filters.period !== null && filters.period !== '') {
        params.push(requirePeriod(filters.period));
        conditions.push(`period = $${params.length}`);
    }
    const limit = filters.limit === undefined ? 50 : Number(filters.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
        throw new CostAccountingError('分页参数无效', 400, 'INVALID_REQUEST');
    }
    const offset = filters.offset === undefined ? 0 : Number(filters.offset);
    if (!Number.isInteger(offset) || offset < 0) {
        throw new CostAccountingError('分页参数无效', 400, 'INVALID_REQUEST');
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = await db.query(
        `SELECT scope_type, scope_key, cost_kind, period FROM resource_scale_budgets ${where}
         ORDER BY scope_type, scope_key, cost_kind, period
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset],
    );
    const counted = await db.query(
        `SELECT COUNT(*)::int AS count FROM resource_scale_budgets ${where}`, params,
    );
    // 列表里的所有预算使用同一个评估时刻，取数据库时钟保证与闸门口径一致。
    const asOf = (await readDatabaseNow(db)) ?? new Date();
    const items: BudgetStatus[] = [];
    for (const row of rows.rows) {
        items.push(await getBudgetStatus(db, {
            scopeType: String(row.scope_type),
            scopeKey: String(row.scope_key),
            costKind: String(row.cost_kind),
            period: String(row.period),
            asOf,
        }));
    }
    return { items, total: toNumber(counted.rows[0]?.count), limit, offset };
}

/* -------------------------------------------------------------------------- */
/* 总览                                                                        */
/* -------------------------------------------------------------------------- */

/** 成本总览过滤条件。 */
export interface CostOverviewFilters {
    scopeType?: unknown;
    scopeKey?: unknown;
    costKind?: unknown;
    from?: unknown;
    to?: unknown;
}

/** 成本总览分组。 */
export interface CostOverviewGroup {
    scopeType: string;
    scopeKey: string;
    costKind: string;
    currency: string;
    entries: number;
    quantity: number;
    amount: number;
}

/** 成本总览。 */
export interface CostOverview {
    asOf: string;
    windowStart: string;
    windowEnd: string;
    items: CostOverviewGroup[];
    totals: Array<{ currency: string; entries: number; quantity: number; amount: number }>;
}

/** 成本总览：按 scope / 成本类别聚合。 */
export async function getCostOverview(
    db: CostReadDb,
    filters: CostOverviewFilters = {},
): Promise<CostOverview> {
    // 窗口默认按数据库时钟计算：台账 occurred_at 由数据库写入，时钟源保持一致。
    const asOf = (await readDatabaseNow(db)) ?? new Date();
    const start = filters.from !== undefined && filters.from !== null
        ? parseDate(filters.from, '起始时间')
        : new Date(asOf.getTime() - 30 * 24 * 3600 * 1000);
    const end = filters.to !== undefined && filters.to !== null
        ? parseDate(filters.to, '结束时间')
        : asOf;
    const conditions = ['occurred_at >= $1::timestamptz', 'occurred_at <= $2::timestamptz'];
    const params: unknown[] = [start.toISOString(), end.toISOString()];
    if (filters.scopeType !== undefined && filters.scopeType !== null && filters.scopeType !== '') {
        params.push(requireScopeType(filters.scopeType));
        conditions.push(`scope_type = $${params.length}`);
    }
    if (typeof filters.scopeKey === 'string' && filters.scopeKey.trim()) {
        params.push(filters.scopeKey.trim());
        conditions.push(`scope_key = $${params.length}`);
    }
    if (filters.costKind !== undefined && filters.costKind !== null && filters.costKind !== '') {
        params.push(requireCostKind(filters.costKind));
        conditions.push(`cost_kind = $${params.length}`);
    }
    const rows = await db.query(
        `SELECT scope_type, scope_key, cost_kind, currency,
                COUNT(*)::int AS entries,
                COALESCE(SUM(quantity), 0)::numeric AS quantity,
                COALESCE(SUM(amount), 0)::numeric AS amount
         FROM resource_cost_entries
         WHERE ${conditions.join(' AND ')}
         GROUP BY scope_type, scope_key, cost_kind, currency
         ORDER BY COALESCE(SUM(amount), 0) DESC, scope_type, scope_key, cost_kind`,
        params,
    );
    const items: CostOverviewGroup[] = rows.rows.map(row => ({
        scopeType: String(row.scope_type),
        scopeKey: String(row.scope_key),
        costKind: String(row.cost_kind),
        currency: String(row.currency),
        entries: toNumber(row.entries),
        quantity: toNumber(row.quantity),
        amount: toNumber(row.amount),
    }));
    const totalsMap = new Map<string, { currency: string; entries: number; quantity: number; amount: number }>();
    for (const item of items) {
        const current = totalsMap.get(item.currency) ?? { currency: item.currency, entries: 0, quantity: 0, amount: 0 };
        current.entries += item.entries;
        current.quantity += item.quantity;
        current.amount = Number((current.amount + item.amount).toFixed(6));
        totalsMap.set(item.currency, current);
    }
    return {
        asOf: asOf.toISOString(),
        windowStart: start.toISOString(),
        windowEnd: end.toISOString(),
        items,
        totals: [...totalsMap.values()],
    };
}

/* -------------------------------------------------------------------------- */
/* 内部工具                                                                    */
/* -------------------------------------------------------------------------- */

function requireBudgetState(value: unknown): BudgetState {
    if (typeof value !== 'string' || !['active', 'exhausted', 'paused'].includes(value)) {
        throw new CostAccountingError('预算状态无效', 400, 'INVALID_REQUEST');
    }
    return value as BudgetState;
}

function parseDate(value: unknown, label: string): Date {
    const parsed = value instanceof Date ? value : new Date(String(value));
    if (Number.isNaN(parsed.getTime())) {
        throw new CostAccountingError(`${label}无效`, 400, 'INVALID_REQUEST');
    }
    return parsed;
}

function toNumber(value: unknown): number {
    if (value === null || value === undefined) return 0;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
}

function mapCostEntry(row: Record<string, unknown>): CostEntry {
    return {
        id: String(row.id),
        scopeType: String(row.scope_type),
        scopeKey: String(row.scope_key),
        costKind: String(row.cost_kind),
        quantity: toNumber(row.quantity),
        unit: String(row.unit),
        unitPrice: toNumber(row.unit_price),
        amount: toNumber(row.amount),
        currency: String(row.currency),
        resourceType: row.resource_type === null || row.resource_type === undefined ? null : String(row.resource_type),
        resourceId: row.resource_id === null || row.resource_id === undefined ? null : String(row.resource_id),
        occurredAt: new Date(row.occurred_at as string).toISOString(),
        recordedBy: String(row.recorded_by),
        requestId: row.request_id === null || row.request_id === undefined ? null : String(row.request_id),
        idempotencyKey: row.idempotency_key === null || row.idempotency_key === undefined ? null : String(row.idempotency_key),
        detail: (row.detail ?? {}) as Record<string, unknown>,
        createdAt: new Date(row.created_at as string).toISOString(),
    };
}

function mapBudget(row: Record<string, unknown>): ScaleBudget {
    return {
        id: String(row.id),
        scopeType: String(row.scope_type),
        scopeKey: String(row.scope_key),
        costKind: String(row.cost_kind),
        period: String(row.period),
        limitAmount: toNumber(row.limit_amount),
        warnRatio: toNumber(row.warn_ratio),
        effectiveFrom: new Date(row.effective_from as string).toISOString(),
        effectiveUntil: row.effective_until === null || row.effective_until === undefined
            ? null
            : new Date(row.effective_until as string).toISOString(),
        state: String(row.state) as BudgetState,
        createdAt: new Date(row.created_at as string).toISOString(),
        updatedAt: new Date(row.updated_at as string).toISOString(),
    };
}

function budgetSummary(row: Record<string, unknown>): Record<string, unknown> {
    return {
        scopeType: String(row.scope_type),
        scopeKey: String(row.scope_key),
        costKind: String(row.cost_kind),
        period: String(row.period),
        limitAmount: toNumber(row.limit_amount),
        warnRatio: toNumber(row.warn_ratio),
        state: String(row.state),
        effectiveFrom: row.effective_from ? new Date(row.effective_from as string).toISOString() : null,
        effectiveUntil: row.effective_until ? new Date(row.effective_until as string).toISOString() : null,
    };
}

/** 连接池没有 release()，事务客户端才有：据此区分两者。 */
function isPool(db: CostWriteDb): db is Pool {
    const candidate = db as unknown as { connect?: unknown; release?: unknown };
    return typeof candidate.connect === 'function' && typeof candidate.release !== 'function';
}

/** 传入连接池时开启事务；传入事务客户端时由调用方持有事务。 */
async function withCostTransaction<Result>(
    db: CostWriteDb,
    operation: (client: PoolClient) => Promise<Result>,
): Promise<Result> {
    if (isPool(db)) return transaction(db, operation);
    return operation(db);
}
