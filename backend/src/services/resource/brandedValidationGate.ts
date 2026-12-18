import type { Pool, PoolClient } from 'pg';
import { pool } from '../../db/index.js';

/** 只读句柄：连接池与事务客户端都提供 query。 */
export type BrandedValidationReadDb = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

/**
 * BRANDED 成品校验闸门（总方案 §8.5）。
 *
 * 「未通过校验的 BRANDED 成品不得分发或发布」是硬约束：
 * 校验结果落在 `resource_asset_sets.validation_state`，
 * 分发计划创建与 Halo 发布入口集合写入都必须先过这道闸门。
 */

/** 闸门拒绝：带稳定错误码。 */
export class BrandedValidationGateError extends Error {
    constructor(readonly statusCode: number, readonly code: string, message: string) {
        super(message);
        this.name = 'BrandedValidationGateError';
    }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** 资产集校验结论投影。 */
export interface BrandedValidationProjection {
    assetSetId: string;
    kind: string;
    validationState: 'PENDING' | 'PASSED' | 'FAILED';
    validationSummary: Record<string, unknown>;
    validatedAt: string | null;
}

/**
 * 读取资产集的校验结论。
 *
 * 非 BRANDED 资产集返回 null（不参与成品校验闸门）。
 */
export async function readBrandedValidation(
    assetSetIdInput: unknown,
    database: BrandedValidationReadDb = pool,
): Promise<BrandedValidationProjection | null> {
    if (typeof assetSetIdInput !== 'string' || !UUID_PATTERN.test(assetSetIdInput)) {
        throw new BrandedValidationGateError(400, 'INVALID_REQUEST', '资产集 ID 无效');
    }
    const assetSetId = assetSetIdInput.toLowerCase();
    // 先只读类型：非 BRANDED 资产集不参与成品校验闸门，也不必触碰校验列。
    const kind = await database.query<{ kind: string }>('SELECT kind FROM resource_asset_sets WHERE id = $1', [assetSetId]);
    if (!kind.rows[0]) throw new BrandedValidationGateError(404, 'ASSET_SET_NOT_FOUND', '资产集不存在');
    if (kind.rows[0].kind !== 'BRANDED') return null;
    let validation: { validation_state: string; validation_summary: unknown; validated_at: Date | null };
    try {
        const result = await database.query<{ validation_state: string; validation_summary: unknown; validated_at: Date | null }>(
            `SELECT validation_state, validation_summary, validated_at FROM resource_asset_sets WHERE id = $1`, [assetSetId],
        );
        validation = result.rows[0];
    } catch (error) {
        // 校验列不可用（例如只应用了部分迁移的库）时按「没有证据」处理：阻断而不是放行。
        if ((error as { code?: string })?.code === '42703') {
            throw new BrandedValidationGateError(409, 'BRANDED_VALIDATION_FAILED', 'BRANDED 成品校验结论不可用，不得分发或发布');
        }
        throw error;
    }
    if (!validation) throw new BrandedValidationGateError(404, 'ASSET_SET_NOT_FOUND', '资产集不存在');
    return {
        assetSetId,
        kind: 'BRANDED',
        validationState: validation.validation_state as BrandedValidationProjection['validationState'],
        validationSummary: (validation.validation_summary ?? {}) as Record<string, unknown>,
        validatedAt: validation.validated_at ? new Date(validation.validated_at).toISOString() : null,
    };
}

/**
 * 闸门断言：BRANDED 成品必须已通过校验，否则明确失败（不静默放行）。
 *
 * @param action 触发闸门的动作（用于错误信息定位）。
 */
export async function assertBrandedValidationPassed(
    assetSetIdInput: unknown,
    database: BrandedValidationReadDb = pool,
    action = '分发或发布',
): Promise<BrandedValidationProjection | null> {
    const projection = await readBrandedValidation(assetSetIdInput, database);
    if (!projection) return null;
    if (projection.validationState !== 'PASSED') {
        const codes = Array.isArray(projection.validationSummary.failureCodes)
            ? (projection.validationSummary.failureCodes as string[]).join(', ')
            : '';
        throw new BrandedValidationGateError(
            409,
            'BRANDED_VALIDATION_FAILED',
            `BRANDED 成品未通过校验，不得${action}${codes ? `（${codes}）` : ''}`,
        );
    }
    return projection;
}
