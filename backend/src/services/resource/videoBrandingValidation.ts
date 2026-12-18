import type { PoolClient } from 'pg';
import {
    validateBrandedAssetSet,
    type BrandedValidationAsset,
    type BrandedValidationItem,
    type BrandedValidationPolicy,
    type BrandedValidationResult,
} from './brandedValidationService.js';
import { VideoBrandingError } from './videoBranding.js';

/**
 * 视频植入链路的 BRANDED 成品校验（总方案 §8.5）。
 *
 * 视频链路没有「文档植入计划」，它的计划条目就是**视频插入点**本身：
 * 广告素材被插入到源视频的指定秒数，产出的成片替换源视频的同一相对路径。
 * 因此这里的校验对象是：
 *
 * - 计划条目（items）：目标路径 = 源视频的相对路径；动作 = REPLACE（成品替换同路径的源视频）；
 *   插入角色 = AD（插入的是广告素材）；期望指纹 = 处理台账 `resource_processing_items.after_sha256`
 *   记录的成片指纹（不是现算的值，避免「自己和自己比」）。
 * - 成品清单（assets）：BRANDED 资产集里**真实落库**的 `resource_assets` 行。
 * - 校验策略（policy）：插入点固定 1 个广告、0 个免责声明；成品直接落在目标视频所在目录
 *   （目标目录内深度 0）；选取策略 ALL（整条视频重编码）。
 *
 * 校验实现复用 `validateBrandedAssetSet`（纯函数：不查库、不发网络请求），本模块只负责
 * 取出真实证据、调用它，并把结论写回 `resource_asset_sets`。
 */

/** 成品校验未通过时的稳定错误码（写入任务状态，不含任何凭据）。 */
export const VIDEO_BRANDED_VALIDATION_FAILED = 'VIDEO_BRANDED_VALIDATION_FAILED';

export interface VideoBrandedValidationParams {
    /** 产出成品的 BRANDED 资产集 id。 */
    assetSetId: string;
    /** 处理任务 id：期望指纹取自该任务的处理台账。 */
    jobId: string;
}

/** 目标路径所在目录（相对路径，空串表示根目录）。 */
function directoryOf(relativePath: string): string {
    const slash = relativePath.lastIndexOf('/');
    return slash < 0 ? '' : relativePath.slice(0, slash);
}

/** 清单角色映射：数据库约束保证四值之一，这里不做未校验的类型断言。 */
function manifestRole(role: string): BrandedValidationAsset['role'] {
    return role === 'COVER' || role === 'AD_INSERT' || role === 'DISCLAIMER' ? role : 'FILE';
}

/**
 * 跑一次视频成品校验，并把结论写回 BRANDED 资产集行。
 *
 * 写回内容：`validation_state`（PASSED/FAILED）、`validation_summary`（校验摘要 + 失败明细）、
 * `validated_at`。**不静默标 PASSED**：校验失败时结论就是 FAILED，由调用方按稳定错误码失败。
 *
 * 没有证据不是好证据：处理台账缺失（拿不到插入点或期望指纹）时直接明确失败，不回落默认值。
 */
export async function validateVideoBrandedOutput(
    client: PoolClient,
    params: VideoBrandedValidationParams,
): Promise<BrandedValidationResult> {
    const ledger = await client.query<{ destination_path: string; expected_sha256: string | null }>(
        `SELECT source.relative_path AS destination_path, item.after_sha256 AS expected_sha256
         FROM resource_processing_items item
         JOIN resource_assets source ON source.asset_set_id = item.input_set_id AND source.id = item.input_asset_id
         WHERE item.job_id = $1 AND item.output_set_id = $2 AND item.action = 'REENCODE' AND item.status = 'SUCCEEDED'
         ORDER BY item.created_at, item.id LIMIT 1`,
        [params.jobId, params.assetSetId]);
    const insertion = ledger.rows[0];
    if (!insertion?.expected_sha256) {
        // 台账缺失 → 无法确定插入点与期望指纹 → 明确失败（不得当作通过）。
        throw new VideoBrandingError(409, VIDEO_BRANDED_VALIDATION_FAILED);
    }

    const manifest = await client.query<{
        relative_path: string; sha256: string | null; size_bytes: string | null; role: string;
    }>(
        `SELECT relative_path, sha256, size_bytes, role FROM resource_assets WHERE asset_set_id = $1 ORDER BY relative_path`,
        [params.assetSetId]);
    const assets: BrandedValidationAsset[] = manifest.rows.map(row => ({
        relativePath: row.relative_path,
        sha256: row.sha256,
        sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes),
        role: manifestRole(row.role),
    }));

    const destinationPath = insertion.destination_path;
    const items: BrandedValidationItem[] = [{
        destinationPath,
        action: 'REPLACE',
        insertRole: 'AD',
        expectedSha256: insertion.expected_sha256,
    }];
    const policy: BrandedValidationPolicy = {
        targetDirectory: directoryOf(destinationPath),
        maxDepth: 0,
        selection: 'ALL',
        expectedAdItems: 1,
        expectedDisclaimerItems: 0,
    };

    const result = validateBrandedAssetSet({ planKind: 'AD_INSERT', items, assets, policy }, new Date());
    await client.query(
        `UPDATE resource_asset_sets SET validation_state = $2, validation_summary = $3::jsonb, validated_at = now() WHERE id = $1`,
        [params.assetSetId, result.state, JSON.stringify({ ...result.summary, failures: result.failures })],
    );
    return result;
}
