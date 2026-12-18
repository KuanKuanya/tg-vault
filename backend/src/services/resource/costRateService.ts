import type { Pool, PoolClient } from 'pg';
import { CostAccountingError, recordCostEntry } from './costAccountingService.js';

/**
 * P1-07 真实成本与配额（总方案 §16 成本与配额、§15.2「预算只暂停可暂停的写入」）。
 *
 * 本模块把**真实业务事件**变成成本流水，并在可暂停的写入路径上挂预算闸门：
 *   - `resource_cost_rates`（`system_settings`）保存内部核算单价：按成本类别给出
 *     计量单位与单价。单价是**内部核算口径**（本机 Ollama 没有外部账单），
 *     运营可以随时改；缺省值写在 `DEFAULT_COST_RATES` 里。
 *   - 记账走 `recordCostEntry`：幂等（同一事实只记一次）、无条件记账
 *     （费用已经发生就不能因为「预算不足」而丢账）。
 *   - 闸门走 `assertBudgetAvailable`：只挂在**可暂停**的写入路径
 *     （模型推理、图片入库等付费/占资源路径）；
 *     撤回、投诉下架、清理、对账路径一律不调用它。
 *
 * 不变式：
 * - 读不到单价配置时**明确失败**（不静默回落成 0 单价，避免把真实消耗记成 0）；
 * - 记账失败不阻断已经发生的业务（业务事实优先），但会留下明确错误码；
 * - 明细只写脱敏摘要，不写凭据、分享链接或提取码。
 */

/** 读取句柄。 */
export type CostRateDb = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

/** 成本单价设置键。 */
export const COST_RATES_SETTING_KEY = 'resource_cost_rates';

/** 成本类别（与 `resource_cost_entries.cost_kind` 的 CHECK 一致）。 */
export type PricedCostKind = 'storage' | 'bandwidth' | 'transcode' | 'ai_inference' | 'manual_time' | 'transfer';

/** 单价条目。 */
export interface CostRate {
    /** 计量单位（tokens / bytes / seconds …）。 */
    unit: string;
    /** 单位单价（同币种）。 */
    unitPrice: number;
}

/**
 * 默认内部核算单价。
 *
 * 说明：本机模型推理与存储没有外部账单，这里用的是**可配置的内部核算价**，
 * 用于让「真实业务产生流水、预算到限能够阻断」成立；运营可以在设置里改写。
 */
export const DEFAULT_COST_RATES: Record<PricedCostKind, CostRate> = {
    ai_inference: { unit: 'tokens', unitPrice: 0.000001 },
    storage: { unit: 'bytes', unitPrice: 0.00000001 },
    transfer: { unit: 'bytes', unitPrice: 0.00000002 },
    bandwidth: { unit: 'bytes', unitPrice: 0.00000002 },
    transcode: { unit: 'seconds', unitPrice: 0.0001 },
    manual_time: { unit: 'minutes', unitPrice: 0.01 },
};

/** 读取到的单价表。 */
export type CostRates = Partial<Record<PricedCostKind, CostRate>>;

function parseRates(raw: unknown): CostRates {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new CostAccountingError('成本单价配置无法读取，请重新保存', 500, 'COST_RATES_CORRUPTED');
    }
    const result: CostRates = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
            throw new CostAccountingError('成本单价配置无法读取，请重新保存', 500, 'COST_RATES_CORRUPTED');
        }
        const record = value as Record<string, unknown>;
        const unit = typeof record.unit === 'string' ? record.unit.trim() : '';
        const unitPrice = Number(record.unitPrice);
        if (!unit || !Number.isFinite(unitPrice) || unitPrice < 0) {
            throw new CostAccountingError('成本单价配置无法读取，请重新保存', 500, 'COST_RATES_CORRUPTED');
        }
        result[key as PricedCostKind] = { unit, unitPrice };
    }
    return result;
}

/**
 * 读取成本单价。
 *
 * 没有配置行时返回默认单价；配置损坏时明确失败（不静默回落成 0）。
 */
export async function readCostRates(db: CostRateDb): Promise<CostRates> {
    const result = await db.query('SELECT value FROM system_settings WHERE key = $1', [COST_RATES_SETTING_KEY]);
    if (!result.rowCount) return { ...DEFAULT_COST_RATES };
    let parsed: unknown;
    try {
        parsed = JSON.parse(String(result.rows[0].value));
    } catch {
        throw new CostAccountingError('成本单价配置无法读取，请重新保存', 500, 'COST_RATES_CORRUPTED');
    }
    return parseRates(parsed);
}

/** 写入成本单价（只接受已知成本类别）。 */
export async function writeCostRates(db: CostRateDb, rates: CostRates): Promise<CostRates> {
    const merged: CostRates = { ...DEFAULT_COST_RATES, ...rates };
    parseRates(merged as unknown as Record<string, unknown>);
    await db.query(
        `INSERT INTO system_settings (key, value) VALUES ($1, $2::jsonb)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
        [COST_RATES_SETTING_KEY, JSON.stringify(merged)],
    );
    return merged;
}

/** 取某个成本类别的单价（缺省用默认单价）。 */
export function rateOf(rates: CostRates, kind: PricedCostKind): CostRate {
    return rates[kind] ?? DEFAULT_COST_RATES[kind];
}

/**
 * 记一条模型推理成本。
 *
 * 幂等键固定为 `ai-inference:{jobId}`：同一任务重复记账只保留一行，
 * 预算消耗不会因为重试而重复累加。
 */
export async function recordAiInferenceCost(
    db: CostRateDb,
    input: { jobId: string; tokens: number; model?: string | null; requestId?: string | null },
): Promise<void> {
    const quantity = Number(input.tokens);
    if (!Number.isFinite(quantity) || quantity <= 0) return;
    const rates = await readCostRates(db);
    const rate = rateOf(rates, 'ai_inference');
    await recordCostEntry(db, {
        scopeType: 'global',
        scopeKey: 'global',
        costKind: 'ai_inference',
        quantity,
        unit: rate.unit,
        unitPrice: rate.unitPrice,
        currency: 'CNY',
        recordedBy: 'ai-worker',
        requestId: input.requestId ?? null,
        idempotencyKey: `ai-inference:${input.jobId}`,
        detail: { model: input.model ?? null },
    });
}

/**
 * 记一条存储成本（图片物理内容入库）。
 *
 * 幂等键固定为 `storage:{imageId}`：同一张图重复入库不重复计费。
 */
export async function recordStorageCost(
    db: CostRateDb,
    input: { imageId: string; bytes: number; sourceId?: string | null; requestId?: string | null },
): Promise<void> {
    const quantity = Number(input.bytes);
    if (!Number.isFinite(quantity) || quantity <= 0) return;
    const rates = await readCostRates(db);
    const rate = rateOf(rates, 'storage');
    await recordCostEntry(db, {
        scopeType: 'global',
        scopeKey: 'global',
        costKind: 'storage',
        quantity,
        unit: rate.unit,
        unitPrice: rate.unitPrice,
        currency: 'CNY',
        recordedBy: 'image-ingest',
        requestId: input.requestId ?? null,
        idempotencyKey: `storage:${input.imageId}`,
        detail: { sourceId: input.sourceId ?? null },
    });
}

/**
 * 记一条分发传输成本（远端副本写入成功）。
 *
 * 幂等键固定为 `transfer:{targetId}`：同一个目标的重复成功不重复计费。
 */
export async function recordTransferCost(
    db: CostRateDb,
    input: {
        targetId: string;
        bytes: number;
        accountId?: string | null;
        resourceId?: string | null;
        requestId?: string | null;
    },
): Promise<void> {
    const quantity = Number(input.bytes);
    if (!Number.isFinite(quantity) || quantity <= 0) return;
    const rates = await readCostRates(db);
    const rate = rateOf(rates, 'transfer');
    await recordCostEntry(db, {
        scopeType: input.accountId ? 'account' : 'global',
        scopeKey: input.accountId ?? 'global',
        costKind: 'transfer',
        quantity,
        unit: rate.unit,
        unitPrice: rate.unitPrice,
        currency: 'CNY',
        resourceType: input.resourceId ? 'candidate' : null,
        resourceId: input.resourceId ?? null,
        recordedBy: 'distribution-worker',
        requestId: input.requestId ?? null,
        idempotencyKey: `transfer:${input.targetId}`,
        detail: { accountId: input.accountId ?? null },
    });
}
