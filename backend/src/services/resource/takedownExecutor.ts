import { randomUUID } from 'node:crypto';
import type { PanProvider, PanProviderName } from '../pan/panProvider.js';
import {
    BINDING_PAYLOAD_PROTOCOL_VERSION,
    type HaloPublicationOperation,
} from './haloPublicationBindingService.js';
import { HaloPublicationClientError, type HaloPublicationClient } from './haloPublicationClient.js';
import {
    freezeScope,
    redactText,
    type TakedownActionType,
    type TakedownDb,
    type TakedownExecutor,
} from './takedownClosureService.js';

/**
 * M2 下架真实执行器：把 `TakedownExecutor` 接口接到真实的 Halo 站点与网盘提供方。
 *
 * 分层约定：
 * - `takedownClosureService.ts` 是**服务层**：只记账与流转状态，不做任何网络请求；
 * - 本文件是**集成层**：负责调用外部客户端、解析库内 ID 到外部标识的映射、
 *   并把外部结果翻译成受限收据引用与可分类的失败。
 *
 * 安全约定（总方案 §16.1）：
 * - 收据只放受限引用（远端收据号、提供方名、库内对象 ID），不得出现完整分享链接、
 *   提取码或凭据；
 * - 错误消息一律经 `redactText` 处理后再抛出；
 * - **绝不把库内 ID 当作提供方 shareId 传出去**：映射不成立时明确失败，
 *   不做任何外部写入。
 *
 * 失败分类（与 `classifyExecutorFailure` 对齐）：
 * - 明确失败（提供方拒绝、映射不成立、能力缺失）→ `failed`；
 * - 结果不可信（超时、断线、Halo 受理但未确认）→ `unknown`，必须先回读核对，不得直接重发。
 */

/** 执行器错误：携带稳定错误码；`unknown=true` 表示结果不可信。 */
export class TakedownExecutorError extends Error {
    /** 结果不可信标记：交给 `classifyExecutorFailure` 落 `state='unknown'`。 */
    readonly unknown?: boolean;

    constructor(message: string, readonly code: string, options: { unknown?: boolean } = {}) {
        super(message);
        this.name = 'TakedownExecutorError';
        if (options.unknown === true) this.unknown = true;
    }
}

/** 下架动作 → Halo 命令动作映射（发布契约 §4 安全处置操作矩阵）。 */
const HALO_OPERATION_BY_ACTION: Partial<Record<TakedownActionType, HaloPublicationOperation>> = {
    HIDE_HALO_ARTICLE: 'UNPUBLISH',
    WITHDRAW_HALO_SOURCE: 'HIDE_SOURCE',
    DISABLE_DOWNLOAD: 'DISABLE_DOWNLOAD',
};

/** 单次外部调用默认超时（毫秒）。 */
const DEFAULT_TIMEOUT_MS = 15_000;

/** 执行器依赖：外部客户端一律由调用方注入，执行器自己不读配置。 */
export interface TakedownExecutorDeps {
    /** 数据库：执行器需要读发布绑定与分享映射，也要做本地状态变更。 */
    db: TakedownDb;
    /**
     * Halo 发布客户端提供者。
     *
     * 返回 null 表示当前没有可用站点：执行器据此明确失败，不会静默跳过下架。
     */
    resolveHaloClient?: (input: { bindingId: string; siteKey: string }) => Promise<HaloPublicationClient | null>;
    /**
     * 网盘提供方：按提供方名与账号引用返回实现。
     *
     * 返回 null 表示该提供方未接入：执行器据此明确失败，不会假装撤销成功。
     */
    resolvePanProvider?: (input: { provider: PanProviderName; accountRef: string }) => Promise<PanProvider | null>;
    /**
     * 自有分享（`resource_cloud_shares`）的账号引用解析。
     *
     * 自有分享记录的是网盘账号标签，与网盘提供方要求的 `accountRef`
     * （`storage_accounts.id`）不是同一命名空间；没有解析器时撤销自有分享会明确失败。
     */
    resolveCloudShareAccountRef?: (input: { provider: PanProviderName; accountLabel: string }) => Promise<string | null>;
    /** 单次外部调用超时（毫秒）。 */
    timeoutMs?: number;
}

/** 发布绑定行（执行 Halo 命令所需的最小字段集）。 */
interface BindingRow {
    id: string;
    site_key: string;
    external_key: string;
    publish_revision: string;
    manual_lock_version: string;
}

/** 分享目标映射结果：库内分享 → 提供方账号与分享标识。 */
interface ShareTargetMapping {
    provider: PanProviderName;
    accountRef: string;
    shareId: string;
}

/** 库内分享 → 提供方账号/分享标识的映射。 */
async function resolveShareTarget(
    targetType: string,
    targetId: string,
    deps: TakedownExecutorDeps,
): Promise<ShareTargetMapping> {
    if (targetType === 'share_link') {
        // 映射依据：resource_share_links.target_id → resource_distribution_targets.id
        // → storage_account_id（网盘提供方要求的 accountRef），分享标识取 share_links.share_id。
        const result = await deps.db.query<{ provider: string; share_id: string; account_ref: string }>(
            `SELECT link.provider, link.share_id, target.storage_account_id AS account_ref
             FROM resource_share_links link
             JOIN resource_distribution_targets target ON target.id = link.target_id
             WHERE link.id = $1`,
            [targetId]);
        const row = result.rows[0];
        if (!row) {
            throw new TakedownExecutorError('分享记录不存在，无法撤销分享', 'SHARE_LINK_NOT_FOUND');
        }
        if (row.provider !== 'baidu' && row.provider !== 'quark') {
            throw new TakedownExecutorError('分享所属网盘提供方不受支持', 'SHARE_PROVIDER_UNSUPPORTED');
        }
        if (!row.account_ref || !row.share_id) {
            throw new TakedownExecutorError('分享缺少账号或分享标识，无法建立提供方映射', 'SHARE_TARGET_MAPPING_UNAVAILABLE');
        }
        return { provider: row.provider, accountRef: row.account_ref, shareId: row.share_id };
    }

    if (targetType === 'cloud_share') {
        // 自有分享：provider 与 share_id 都在表里，但账号是网盘账号标签，
        // 必须由注入的解析器换算成提供方的 accountRef，否则不发起任何外部写入。
        const result = await deps.db.query<{ provider: string; share_id: string | null; account_label: string }>(
            `SELECT provider, share_id, account_label FROM resource_cloud_shares WHERE id = $1`,
            [targetId]);
        const row = result.rows[0];
        if (!row) {
            throw new TakedownExecutorError('自有分享记录不存在，无法撤销分享', 'CLOUD_SHARE_NOT_FOUND');
        }
        if (row.provider !== 'baidu' && row.provider !== 'quark') {
            throw new TakedownExecutorError('自有分享所属网盘提供方不受支持', 'SHARE_PROVIDER_UNSUPPORTED');
        }
        if (!row.share_id) {
            throw new TakedownExecutorError('自有分享还没有分享标识，无法撤销', 'SHARE_TARGET_MAPPING_UNAVAILABLE');
        }
        const resolver = deps.resolveCloudShareAccountRef;
        const accountRef = resolver
            ? await resolver({ provider: row.provider, accountLabel: row.account_label })
            : null;
        if (!accountRef) {
            throw new TakedownExecutorError(
                '自有分享的账号引用无法映射到网盘提供方账号，需要人工处置',
                'SHARE_TARGET_MAPPING_UNAVAILABLE');
        }
        return { provider: row.provider, accountRef, shareId: row.share_id };
    }

    throw new TakedownExecutorError('未知的分享目标类型，无法撤销分享', 'SHARE_TARGET_TYPE_UNSUPPORTED');
}

/** 读取发布绑定。 */
async function loadBinding(deps: TakedownExecutorDeps, bindingId: string): Promise<BindingRow> {
    const result = await deps.db.query<BindingRow>(
        `SELECT id, site_key, external_key, publish_revision, manual_lock_version
         FROM resource_publication_bindings WHERE id = $1`,
        [bindingId]);
    const row = result.rows[0];
    if (!row) {
        throw new TakedownExecutorError('发布绑定不存在，无法执行下架动作', 'PUBLICATION_BINDING_NOT_FOUND');
    }
    return row;
}

/** 从目标类型里取出来源键：`publication_source:<sourceKey>`。 */
function sourceKeyOf(targetType: string): string | null {
    const prefix = 'publication_source:';
    if (!targetType.startsWith(prefix)) return null;
    const key = targetType.slice(prefix.length).trim();
    return key ? key : null;
}

/**
 * 执行 Halo 安全处置命令。
 *
 * `HIDE_HALO_ARTICLE` → `UNPUBLISH`；`WITHDRAW_HALO_SOURCE` → `HIDE_SOURCE`（同时移除对应入口）；
 * `DISABLE_DOWNLOAD` → `DISABLE_DOWNLOAD`。
 */
async function runHaloAction(
    action: { actionType: string; targetType: string; targetId: string | null },
    deps: TakedownExecutorDeps,
): Promise<{ receiptRef: string }> {
    const actionType = action.actionType as TakedownActionType;
    const operation = HALO_OPERATION_BY_ACTION[actionType];
    if (!operation) {
        throw new TakedownExecutorError('该下架动作没有对应的 Halo 操作', 'HALO_OPERATION_UNMAPPED');
    }
    if (!action.targetId) {
        throw new TakedownExecutorError('下架动作缺少目标绑定', 'TAKEDOWN_TARGET_MISSING');
    }
    const resolver = deps.resolveHaloClient;
    if (!resolver) {
        throw new TakedownExecutorError('Halo 站点客户端未接入，无法执行下架动作', 'HALO_CLIENT_UNAVAILABLE');
    }
    const binding = await loadBinding(deps, action.targetId);
    const client = await resolver({ bindingId: binding.id, siteKey: binding.site_key });
    if (!client) {
        throw new TakedownExecutorError('Halo 站点未配置，无法执行下架动作', 'HALO_CLIENT_UNAVAILABLE');
    }

    const sourceKey = sourceKeyOf(action.targetType);
    const payload = {
        protocolVersion: BINDING_PAYLOAD_PROTOCOL_VERSION,
        siteKey: binding.site_key,
        bindingId: binding.id,
        externalKey: binding.external_key,
        publishRevision: binding.publish_revision,
        operation,
        manualLockVersion: binding.manual_lock_version,
        ...(sourceKey ? { removeSourceKeys: [sourceKey] } : {}),
    };

    let response;
    try {
        response = await client.submitCommand({ payload, requestId: randomUUID() });
    } catch (error) {
        throw translateHaloError(error);
    }

    // 202 / accepted / applying：远端已登记但结果未确认——必须回读核对，不得按成功计数。
    if (response.httpStatus === 202 || response.status === 'accepted' || response.status === 'applying') {
        throw new TakedownExecutorError(
            'Halo 已受理下架命令但结果未确认，必须先回读核对', 'HALO_RESULT_UNKNOWN', { unknown: true });
    }
    if (response.status === 'blocked') {
        throw new TakedownExecutorError(
            `Halo 拒绝执行下架命令：${response.errorCode ?? 'BLOCKED'}`, 'HALO_COMMAND_BLOCKED');
    }
    if (response.status === 'failed') {
        throw new TakedownExecutorError(
            `Halo 执行下架命令失败：${response.errorCode ?? 'FAILED'}`, 'HALO_COMMAND_FAILED');
    }
    const receipt = response.receiptId?.trim()
        ? `halo:${response.receiptId}`
        : `halo:${binding.id}:${operation}:${binding.publish_revision}`;
    return { receiptRef: redactText(receipt, 300) };
}

/** Halo 客户端错误 → 执行器错误：保留错误码，「结果不可信」必须保留 unknown 标记。 */
function translateHaloError(error: unknown): TakedownExecutorError {
    if (error instanceof TakedownExecutorError) return error;
    if (error instanceof HaloPublicationClientError) {
        const message = redactText(error, 300);
        if (error.kind === 'unknown') {
            return new TakedownExecutorError(message, 'HALO_RESULT_UNKNOWN', { unknown: true });
        }
        return new TakedownExecutorError(message, error.code || 'HALO_COMMAND_FAILED');
    }
    return new TakedownExecutorError(redactText(error, 300), 'HALO_COMMAND_FAILED');
}

/** 撤销网盘分享：库内分享 → 提供方账号与 shareId 的映射必须先成立。 */
async function revokeShare(
    action: { targetType: string; targetId: string | null },
    deps: TakedownExecutorDeps,
): Promise<{ receiptRef: string }> {
    if (!action.targetId) {
        throw new TakedownExecutorError('下架动作缺少分享目标', 'TAKEDOWN_TARGET_MISSING');
    }
    const mapping = await resolveShareTarget(action.targetType, action.targetId, deps);
    const resolver = deps.resolvePanProvider;
    if (!resolver) {
        throw new TakedownExecutorError(
            '网盘提供方未接入，无法撤销分享，需要人工处置', 'PAN_PROVIDER_UNAVAILABLE');
    }
    const provider = await resolver({ provider: mapping.provider, accountRef: mapping.accountRef });
    if (!provider) {
        throw new TakedownExecutorError(
            '网盘提供方未接入，无法撤销分享，需要人工处置', 'PAN_PROVIDER_UNAVAILABLE');
    }
    const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    try {
        await provider.revokeShare({
            accountRef: mapping.accountRef,
            shareId: mapping.shareId,
            requestId: randomUUID(),
            timeoutMs,
            signal: AbortSignal.timeout(timeoutMs),
        });
    } catch (error) {
        throw translateProviderError(error);
    }
    return { receiptRef: redactText(`share-revoked:${mapping.provider}:${mapping.shareId}`, 300) };
}

/** 网盘提供方错误 → 执行器错误：保留错误码与「结果不可信」语义。 */
function translateProviderError(error: unknown): TakedownExecutorError {
    if (error instanceof TakedownExecutorError) return error;
    const source = (error && typeof error === 'object' ? error : {}) as Record<string, unknown>;
    const code = typeof source.code === 'string' && source.code.trim() ? source.code.trim() : 'PAN_PROVIDER_ERROR';
    const message = redactText(error, 300);
    const unknown = source.unknown === true
        || /timeout|timed\s*out|超时|连接中断|连接重置|网络中断/i.test(message)
        || /TIMEOUT|CONNECTION|CONNECT|RESET|UNREACH|ABORT/i.test(code);
    return new TakedownExecutorError(message, code, { unknown });
}

/** 资产集隔离：退役当前资产集并取消「当前版本」标记，使其不再参与分发。 */
async function quarantineAsset(
    targetId: string | null,
    deps: TakedownExecutorDeps,
): Promise<{ receiptRef: string }> {
    if (!targetId) {
        throw new TakedownExecutorError('下架动作缺少资产集目标', 'TAKEDOWN_TARGET_MISSING');
    }
    const updated = await deps.db.query<{ id: string }>(
        `UPDATE resource_asset_sets SET status = 'RETIRED', is_current = false, updated_at = now()
         WHERE id = $1 AND status <> 'RETIRED' RETURNING id`,
        [targetId]);
    if (!updated.rows[0]) {
        const existing = await deps.db.query<{ id: string; status: string }>(
            `SELECT id, status FROM resource_asset_sets WHERE id = $1`, [targetId]);
        if (!existing.rows[0]) {
            throw new TakedownExecutorError('资产集不存在，无法隔离', 'ASSET_SET_NOT_FOUND');
        }
    }
    return { receiptRef: redactText(`asset-quarantined:${targetId}`, 300) };
}

/** 清理公开预览：清除候选的封面地址。 */
async function clearPublicPreview(
    targetId: string | null,
    deps: TakedownExecutorDeps,
): Promise<{ receiptRef: string }> {
    if (!targetId) {
        throw new TakedownExecutorError('下架动作缺少预览目标', 'TAKEDOWN_TARGET_MISSING');
    }
    const existing = await deps.db.query<{ id: string; cover_url: string | null }>(
        `SELECT id, cover_url FROM resource_candidates WHERE id = $1`, [targetId]);
    if (!existing.rows[0]) {
        throw new TakedownExecutorError('候选不存在，无法清理公开预览', 'CANDIDATE_NOT_FOUND');
    }
    await deps.db.query(
        `UPDATE resource_candidates SET cover_url = NULL, updated_at = now()
         WHERE id = $1 AND cover_url IS NOT NULL`,
        [targetId]);
    return { receiptRef: redactText(`preview-cleared:${targetId}`, 300) };
}

/** 冻结范围内的对象：复用服务层已有的冻结入口（冻结优先于任何自动发布与重新分享）。 */
async function runFreeze(
    action: { targetType: string; targetId: string | null },
    deps: TakedownExecutorDeps,
): Promise<{ receiptRef: string }> {
    if (!action.targetId) {
        throw new TakedownExecutorError('下架动作缺少冻结目标', 'TAKEDOWN_TARGET_MISSING');
    }
    const record = await freezeScope({
        scopeType: action.targetType,
        scopeId: action.targetId,
        reasonCode: 'TAKEDOWN_FREEZE',
    }, deps.db, { actor: 'takedown-executor' });
    return { receiptRef: redactText(`freeze:${record.id}`, 300) };
}

/**
 * 创建下架执行器。
 *
 * 返回值满足 `TakedownExecutor` 接口：只抛错表示失败，
 * 抛出的错误带 `unknown: true` 时表示结果不可信（服务层会落 `state='unknown'`）。
 */
export function createTakedownExecutor(deps: TakedownExecutorDeps): TakedownExecutor {
    if (!deps?.db) {
        throw new TakedownExecutorError('下架执行器缺少数据库依赖', 'TAKEDOWN_EXECUTOR_MISCONFIGURED');
    }
    return {
        async execute(action) {
            switch (action.actionType) {
                case 'FREEZE':
                    return runFreeze(action, deps);
                case 'HIDE_HALO_ARTICLE':
                case 'WITHDRAW_HALO_SOURCE':
                case 'DISABLE_DOWNLOAD':
                    return runHaloAction(action, deps);
                case 'REVOKE_SHARE':
                    return revokeShare(action, deps);
                case 'DELETE_PAN_COPY':
                    // 提供方没有删除自有副本的能力：必须让人看见，不得静默返回成功。
                    throw new TakedownExecutorError(
                        '当前网盘提供方不支持删除自有副本，需要人工处置', 'PAN_COPY_DELETE_UNSUPPORTED');
                case 'QUARANTINE_ASSET':
                    return quarantineAsset(action.targetId, deps);
                case 'CLEAR_PUBLIC_PREVIEW':
                    return clearPublicPreview(action.targetId, deps);
                default:
                    throw new TakedownExecutorError('下架动作类型无效', 'TAKEDOWN_ACTION_TYPE_UNSUPPORTED');
            }
        },
    };
}
