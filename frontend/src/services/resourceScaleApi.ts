import { apiJson } from './httpClient';
import { getApiHeaders } from './clients/clientHeaders';

/**
 * M7 规模化运营接口封装。
 *
 * 覆盖三类运营控制面：
 *   1. 动作级灰度分档（每类动作单独灰度，新来源不继承全局许可）；
 *   2. 成本台账与规模预算（按来源/账号/站点核算成本，超预算只暂停相关写入）；
 *   3. 存储账号配额（多账号挑选、容量与每日流量）。
 *
 * 契约对齐后端：
 *   - `resourceAutomation`（挂载 /api）的 `/resource-automation/gray-releases`；
 *   - `resourceCosts`（挂载 /api/resource-costs）的 `/entries` `/budgets` `/overview`。
 *
 * 安全约定：所有写操作都要求填写原因；页面不渲染任何凭据、分享链接或提取码。
 */

/** 灰度档位。`limited` 按百分比放量，`full` 才允许真实执行。 */
export const GRAY_STAGES = ['off', 'shadow', 'limited', 'full'] as const;
export type GrayStage = typeof GRAY_STAGES[number];

/** 可灰度的动作（与后端 AUTOMATION_ACTIONS 对齐）。 */
export const GRAY_ACTIONS = [
    'analyzeLocal', 'sendToModel', 'copy', 'modify', 'insertAds', 'redistribute', 'commercialUse',
] as const;
export type GrayAction = typeof GRAY_ACTIONS[number];

/** 成本类别。 */
export const COST_KINDS = [
    'storage', 'bandwidth', 'transcode', 'ai_inference', 'manual_time', 'transfer',
] as const;
export type CostKind = typeof COST_KINDS[number];

/** 预算作用域。 */
export const COST_SCOPE_TYPES = ['global', 'source', 'account', 'site'] as const;
export type CostScopeType = typeof COST_SCOPE_TYPES[number];

/** 预算周期。 */
export const BUDGET_PERIODS = ['daily', 'monthly'] as const;
export type BudgetPeriod = typeof BUDGET_PERIODS[number];

/** 灰度档记录。 */
export interface GrayRelease {
    id: string;
    scopeKey: string;
    action: GrayAction;
    stage: GrayStage;
    rolloutPercent: number;
    allowList: string[];
    denyList: string[];
    policyRevisionId: string | null;
    effectiveFrom: string;
    effectiveUntil: string | null;
    reason: string;
    createdBy: string;
    createdAt: string;
    updatedAt: string;
}

/** 灰度档写入入参。 */
export interface GrayReleaseInput {
    scopeKey: string;
    action: GrayAction;
    stage: GrayStage;
    rolloutPercent?: number;
    allowList?: string[];
    denyList?: string[];
    policyRevisionId?: string | null;
    effectiveFrom?: string | null;
    effectiveUntil?: string | null;
    reason: string;
}

/** 成本台账条目。 */
export interface CostEntry {
    id: string;
    scopeType: CostScopeType;
    scopeKey: string;
    costKind: CostKind;
    quantity: number;
    unit: string;
    unitPrice: number;
    amount: number;
    currency: string;
    resourceType?: string | null;
    resourceId?: string | null;
    occurredAt: string;
    recordedBy: string;
    requestId?: string | null;
    idempotencyKey?: string | null;
    detail?: Record<string, unknown> | null;
    createdAt: string;
}

/** 预算状态。`none` 表示该作用域尚未配置预算（不等于「无限」，也不等于「已耗尽」）。 */
export interface BudgetView {
    id?: string | null;
    scopeType: CostScopeType;
    scopeKey: string;
    costKind: CostKind;
    period: BudgetPeriod;
    limitAmount: number | null;
    consumedAmount: number;
    warnRatio: number;
    state: 'active' | 'exhausted' | 'paused' | 'none';
    ratio: number | null;
    exhausted: boolean;
    warning: boolean;
    configured: boolean;
    entries?: number | null;
    periodStart?: string | null;
    periodEnd?: string | null;
    asOf?: string | null;
}

/** 预算写入入参。 */
export interface BudgetInput {
    scopeType: CostScopeType;
    scopeKey: string;
    costKind: CostKind;
    period: BudgetPeriod;
    limitAmount: number;
    warnRatio?: number;
    effectiveFrom?: string | null;
    effectiveUntil?: string | null;
    state?: 'active' | 'exhausted' | 'paused';
    reason?: string;
}

/** 成本总览聚合行。 */
export interface CostOverviewItem {
    scopeType: CostScopeType;
    scopeKey: string;
    costKind: CostKind;
    currency: string;
    entries: number;
    quantity: number;
    amount: number;
}

/** 成本总览响应。 */
export interface CostOverview {
    asOf: string;
    windowStart: string;
    windowEnd: string;
    items: CostOverviewItem[];
    totals: Array<{ currency: string; entries: number; quantity: number; amount: number }>;
}

/** 批次状态：running → succeeded / partial / failed（cancelled 预留人工中止语义）。 */
export const SCALE_BATCH_STATES = ['running', 'succeeded', 'partial', 'failed', 'cancelled'] as const;
export type ScaleBatchState = typeof SCALE_BATCH_STATES[number];

/** 多来源历史批次台账行。 */
export interface ScaleBatch {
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
    taskIds: string[];
    sourceIds: string[];
    startedAt: string;
    finishedAt: string | null;
    createdBy: string;
    requestId: string | null;
    createdAt: string;
    updatedAt: string;
}

/** 触发批次的入参。 */
export interface ScaleBatchInput {
    scopeKey: string;
    windowStart?: string | null;
    windowEnd?: string | null;
    batchKey?: string | null;
    limit?: number | null;
    dryRun?: boolean;
}

/** 触发批次的响应。 */
export interface ScaleBatchRunResult {
    batch: ScaleBatch | null;
    created: boolean;
    dryRun: boolean;
    scopeKey: string;
    scanned: number;
    succeeded: number;
    failed: number;
    skipped: number;
    results: Array<{ sourceId: string; ok: boolean; taskId?: string | null; reasonCode?: string | null; error?: string }>;
}

const automationPath = '/api/resource-automation';
const costsPath = '/api/resource-costs';
const collectionPath = '/api/resource-collection';

/**
 * 生成幂等键。
 *
 * 后端 `/api/resource-automation` 的写入口走幂等闸门，要求 `Idempotency-Key` 头是 UUID
 * （否则直接 400 `INVALID_INPUT`）。`crypto.randomUUID` 只在安全上下文可用，
 * 自建部署常用局域网 HTTP 访问，这里保留等价回落实现。
 */
function newIdempotencyKey(): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, character => {
        const random = Math.floor(Math.random() * 16);
        const value = character === 'x' ? random : (random % 4) + 8;
        return value.toString(16);
    });
}

function post<Result>(path: string, body: unknown) {
    return apiJson<Result>(path, {
        method: 'POST', body: JSON.stringify(body),
        headers: getApiHeaders({ 'Content-Type': 'application/json' }),
    });
}

function put<Result>(path: string, body: unknown) {
    return apiJson<Result>(path, {
        method: 'PUT', body: JSON.stringify(body),
        headers: getApiHeaders({ 'Content-Type': 'application/json' }),
    });
}

/** 带幂等键的写操作：后端幂等闸门要求 `Idempotency-Key` 为 UUID。 */
function postIdempotent<Result>(path: string, body: unknown) {
    return apiJson<Result>(path, {
        method: 'POST', body: JSON.stringify(body),
        headers: getApiHeaders({
            'Content-Type': 'application/json',
            'Idempotency-Key': newIdempotencyKey(),
        }),
    });
}

/** 带幂等键的删除操作。 */
function removeIdempotent<Result>(path: string, body: unknown) {
    return apiJson<Result>(path, {
        method: 'DELETE', body: JSON.stringify(body),
        headers: getApiHeaders({
            'Content-Type': 'application/json',
            'Idempotency-Key': newIdempotencyKey(),
        }),
    });
}

function query(values: Record<string, string | number | boolean | undefined>): string {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(values)) {
        if (value === undefined || value === '') continue;
        params.set(key, String(value));
    }
    const search = params.toString();
    return search ? `?${search}` : '';
}

export const resourceScaleApi = {
    /** 列出灰度档。 */
    listGrayReleases(options: { scopeKey?: string; action?: string; limit?: number; offset?: number } = {}, signal?: AbortSignal) {
        return apiJson<{ items: GrayRelease[]; total: number }>(`${automationPath}/gray-releases${query(options)}`, {
            signal, headers: getApiHeaders(), cache: 'no-store',
        });
    },
    /** 新建或更新某一 (scope, action) 的灰度档。 */
    upsertGrayRelease(body: GrayReleaseInput) {
        return postIdempotent<{ release: GrayRelease }>(`${automationPath}/gray-releases`, body);
    },
    /** 撤销灰度档。 */
    revokeGrayRelease(releaseId: string, reason: string) {
        return removeIdempotent<{ release: GrayRelease }>(
            `${automationPath}/gray-releases/${encodeURIComponent(releaseId)}`, { reason });
    },
    /** 成本台账列表。 */
    listCostEntries(options: {
        scopeType?: string; scopeKey?: string; costKind?: string;
        resourceType?: string; resourceId?: string;
        from?: string; to?: string; limit?: number; offset?: number;
    } = {}, signal?: AbortSignal) {
        return apiJson<{ items: CostEntry[]; total: number; limit: number; offset: number }>(
            `${costsPath}/entries${query(options)}`, { signal, headers: getApiHeaders(), cache: 'no-store' });
    },
    /** 预算状态列表。 */
    listBudgets(options: {
        scopeType?: string; scopeKey?: string; costKind?: string; period?: string; limit?: number; offset?: number;
    } = {}, signal?: AbortSignal) {
        return apiJson<{ items: BudgetView[]; total: number; limit: number; offset: number }>(
            `${costsPath}/budgets${query(options)}`, { signal, headers: getApiHeaders(), cache: 'no-store' });
    },
    /** 设置或更新预算。 */
    setBudget(body: BudgetInput) {
        return put<{ budget: BudgetView }>(`${costsPath}/budgets`, body);
    },
    /** 成本总览。 */
    getCostOverview(options: { scopeType?: string; scopeKey?: string; costKind?: string; from?: string; to?: string } = {}, signal?: AbortSignal) {
        return apiJson<CostOverview>(`${costsPath}/overview${query(options)}`, {
            signal, headers: getApiHeaders(), cache: 'no-store',
        });
    },
    /** 多来源历史批次列表。 */
    listScaleBatches(options: {
        scopeKey?: string; state?: string; sourceKind?: string; from?: string; to?: string; limit?: number; offset?: number;
    } = {}, signal?: AbortSignal) {
        return apiJson<{ items: ScaleBatch[]; total: number; limit: number; offset: number }>(
            `${collectionPath}/scale-batches${query(options)}`, { signal, headers: getApiHeaders(), cache: 'no-store' });
    },
    /** 触发一次多来源历史批次。 */
    runScaleBatch(body: ScaleBatchInput) {
        return post<ScaleBatchRunResult>(`${collectionPath}/scale-batches`, body);
    },
};

export default resourceScaleApi;
