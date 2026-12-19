import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Pool } from 'pg';
import { pool } from '../../db/index.js';
import { transaction } from '../../db/transaction.js';
import {
    advanceAppliedRevision,
    compareVersions,
    computePayloadDigest,
    openReconciliationBlock,
    recordReadback,
    recordStepAttempt,
    type HaloPublicationOperation,
    type HaloPublicationStep,
} from './haloPublicationBindingService.js';
import {
    evaluateCapabilities,
    HaloPublicationClientError,
    mapRemoteStepStatus,
    OPERATION_PRIMARY_STEP,
    type HaloBindingView,
    type HaloCommandResponse,
    type HaloPublicationCapabilities,
    type HaloPublicationClient,
} from './haloPublicationClient.js';
import { bindingFrozenPredicate, findEffectiveFreezes, resolveBindingFreezeScopes } from './freezeGate.js';
import { readSourceWriteBlock } from './writeGate.js';

/**
 * M2 Halo 发布绑定协议 worker（发布契约 §2.1、§5.2、§6）。
 *
 * 与旧候选协议路径（`haloPublishOutbox.ts` + `haloPublishWorker.ts`）完全并存：
 * 旧路径只领取 `protocol_version = 1` 的事件，本 worker 只处理 `protocol_version >= 2` 的绑定事件。
 *
 * 关键不变式（发布契约）：
 * - §2.1.4/§2.2：按 `binding_id` 分组领取，同一绑定只允许一个在途事件，按 `publish_revision` 升序处理；
 * - §2.2：一次网络重试不分配新版本，幂等键固定为 `halo:<siteKey>:<bindingId>:<publishRevision>:<operation>`；
 * - §5.2：分步台账按步骤追加尝试记录，步骤状态与远端收据同步；
 * - §6：未知写入落持久化对账阻塞（阻止常规领取、过期回收、人工重试与重新入队），
 *   409 冲突保留原因并回读，4xx 终止当前意图，成功且核对一致才单调推进 `applied_revision`。
 *
 * 安全：凭据、分享链接与提取码不得进入摘要、日志、审计与返回对象；
 * 远端错误体只取稳定错误码，事件表上的错误文本固定为常量。
 */

/** 固定的失败文本：不得回显远端消息体或载荷内容。 */
const SAFE_ERROR_TEXT = 'Halo publication binding execution failed';

/** 本地步骤名白名单（发布契约 §5.2）。 */
const STEP_NAMES = new Set<string>([
    'ENSURE_ARTICLE',
    'IMPORT_RESOURCE',
    'SYNC_METADATA',
    'PUBLISH_ARTICLE',
    'HIDE_SOURCE',
    'DISABLE_DOWNLOAD',
    'UNPUBLISH',
    'RESTORE',
    'READBACK',
]);

/** worker 处理结果枚举。 */
export type HaloBindingPublishOutcome =
    /** 没有可领取的事件。 */
    | 'empty'
    /** 远端已应用且本地水位已推进。 */
    | 'succeeded'
    /** 远端已应用，但本地水位已不低于该版本（迟到回执或重复投递）。 */
    | 'applied_no_advance'
    /** 被更高版本取代。 */
    | 'superseded'
    /** 结果未知：已开对账阻塞，不得自动重发。 */
    | 'unknown'
    /** 409 冲突：已保留原因并回读。 */
    | 'conflict'
    /** 明确未受理：当前意图终止。 */
    | 'rejected'
    /** 明确未受理且临时失败：可退避重试同一请求。 */
    | 'retrying'
    /** 租约失效：由其它执行者接管。 */
    | 'lease_lost';

/** 领取到的事件。 */
export interface ClaimedHaloBindingPublish {
    id: string;
    bindingId: string;
    publishRevision: string;
    operation: HaloPublicationOperation;
    payload: unknown;
    payloadDigest: string;
    idempotencyKey: string;
    attempts: number;
    executionGeneration: number;
    leaseToken: string;
}

export interface HaloBindingPublishWorkerOptions {
    db?: Pool;
    /** 租约时长（毫秒），默认 60 秒。 */
    leaseDurationMs?: number;
    /** 退避基数（毫秒），默认 1 秒。 */
    retryBaseMs?: number;
    /** 最大尝试次数，超出后置为 `dead`。 */
    maxAttempts?: number;
    /** 审计操作者。 */
    actor?: string;
    /** 本次尝试的请求 ID（尝试级，不进入摘要）。 */
    requestId?: string;
    /** 注入的站点能力；缺省时按站点缓存拉取。 */
    capabilities?: HaloPublicationCapabilities | null;
    /** 能力缓存有效期（毫秒），默认 60 秒。 */
    capabilityTtlMs?: number;
    /** 能力缓存（可注入，便于测试）。 */
    capabilityCache?: Map<string, { at: number; capabilities: HaloPublicationCapabilities }>;
}

/* -------------------------------------------------------------------------- */
/* 领取                                                                        */
/* -------------------------------------------------------------------------- */

type BindingEventRow = {
    id: string;
    binding_id: string;
    publish_revision: string;
    operation: string;
    payload: unknown;
    payload_digest: string;
    idempotency_key: string;
    attempts: number;
    execution_generation: string;
};

const OPERATIONS = new Set<string>(['PUBLISH', 'UPDATE', 'HIDE_SOURCE', 'DISABLE_DOWNLOAD', 'UNPUBLISH', 'RESTORE']);

/**
 * 安全处置操作：只收缩曝光，必须优先于常规发布被领取（发布契约 §4）。
 *
 * 紧急撤回（UNPUBLISH）、来源隐藏（HIDE_SOURCE）与关闭下载（DISABLE_DOWNLOAD）
 * 不得排在同一绑定的常规发布之后，也不得被更低版本的待发事件挡住：
 * 常规发布按 `publish_revision` 升序推进，而安全处置必须立即生效。
 */
export const SAFETY_OPERATIONS = ['UNPUBLISH', 'HIDE_SOURCE', 'DISABLE_DOWNLOAD'] as const;

/** 领取时必须匹配的操作集合（新版事件的操作列受迁移约束，这里再做一次防御）。 */
export function isSupportedBindingOperation(operation: string): operation is HaloPublicationOperation {
    return OPERATIONS.has(operation);
}

/**
 * 基础可领取条件：新版事件、到期可取、同绑定无在途事件。
 *
 * 冻结与未决对账阻塞**不**写在这里：常规发布要挡它们，安全处置（只收缩曝光）不能挡。
 * 这正是 P0-05 的核心——「冻结、暂停、未决写入存在时仍可执行收缩曝光」。
 */
const CLAIMABLE_BASE_PREDICATE = `
    event.protocol_version >= 2
    AND event.binding_id IS NOT NULL
    AND ((event.state IN ('pending', 'failed') AND event.available_at <= now())
        OR (event.state = 'processing' AND event.lease_expires_at <= now()))
    AND NOT EXISTS (SELECT 1 FROM resource_halo_publish_outbox active
        WHERE active.binding_id = event.binding_id AND active.state = 'processing'
            AND active.lease_expires_at > now())
`;

/** 常规操作的可领取条件：冻结与未决对账阻塞都要挡住（新增外部写入为零）。 */
const CLAIMABLE_PREDICATE = `${CLAIMABLE_BASE_PREDICATE}
    AND NOT EXISTS (SELECT 1 FROM resource_halo_reconciliation_blocks block
        WHERE block.binding_id = event.binding_id AND block.state = 'open')
    AND NOT ${bindingFrozenPredicate('event')}
`;

/**
 * 安全处置操作的可领取条件。
 *
 * 安全处置只收缩曝光（紧急撤回 / 隐藏来源 / 关闭下载），**不得**被冻结或未决远端写入挡住：
 * 撤回优先于冻结与对账阻塞（总方案 §15.2、发布契约 §4）。
 * 入队侧（`haloPublicationBindingService`）已按同一口径放行，两侧必须一致，
 * 否则事件会永久滞留在 pending（入队允许、领取拒绝）。
 *
 * 但**本事件自己**产生的未决写入仍然挡住重发：结果未知的远端写入只能核对，不能重复提交
 * （否则会把一次「结果未知」变成两次写入）。其它事件留下的未决写入不挡安全处置。
 */
const SAFETY_CLAIMABLE_PREDICATE = `${CLAIMABLE_BASE_PREDICATE}
    AND NOT EXISTS (SELECT 1 FROM resource_halo_reconciliation_blocks own_block
        WHERE own_block.outbox_event_id = event.id AND own_block.state = 'open')
`;

/**
 * 领取一个绑定协议事件。
 *
 * - 按绑定分组：同一绑定同时只允许一个在途事件；
 * - 常规发布按 `publish_revision` 升序：绑定内最低的可领取版本优先；
 * - 安全处置（UNPUBLISH/HIDE_SOURCE/DISABLE_DOWNLOAD）优先领取，且**不受最低版本限制**：
 *   紧急撤回不得被同绑定的低版本待发事件挡住（发布契约 §4）；
 * - 未决对账阻塞的绑定不得领取（含租约过期回收）。
 */
export async function claimHaloBindingPublishEvent(
    db: Pool,
    leaseDurationMs = 60_000,
): Promise<ClaimedHaloBindingPublish | null> {
    if (!Number.isSafeInteger(leaseDurationMs) || leaseDurationMs < 1) {
        throw new Error('租约时长无效');
    }
    const leaseToken = randomUUID();
    return transaction(db, async client => {
        for (let attempt = 0; attempt < 5; attempt += 1) {
            const candidate = await client.query<{ id: string; binding_id: string }>(
                `SELECT event.id, event.binding_id
                 FROM resource_halo_publish_outbox event
                 WHERE (
                       ( ${CLAIMABLE_PREDICATE}
                         AND event.publish_revision = (
                            SELECT MIN(pending.publish_revision) FROM resource_halo_publish_outbox pending
                            WHERE pending.binding_id = event.binding_id AND pending.protocol_version >= 2
                                AND ((pending.state IN ('pending', 'failed') AND pending.available_at <= now())
                                    OR (pending.state = 'processing' AND pending.lease_expires_at <= now())))
                       )
                    OR ( ${SAFETY_CLAIMABLE_PREDICATE}
                         AND event.operation = ANY($1::text[])
                       )
                 )
                 ORDER BY (event.operation = ANY($1::text[])) DESC,
                          event.available_at, event.created_at, event.id
                 LIMIT 1`,
                [[...SAFETY_OPERATIONS]],
            );
            const picked = candidate.rows[0];
            if (!picked) return null;

            // 绑定行锁：同一绑定的领取互斥，避免并发领取同一绑定的两个事件。
            await client.query('SELECT id FROM resource_publication_bindings WHERE id = $1 FOR UPDATE', [picked.binding_id]);

            const locked = await client.query<BindingEventRow>(
                `SELECT event.id, event.binding_id, event.publish_revision, event.operation, event.payload,
                        event.payload_digest, event.idempotency_key, event.attempts, event.execution_generation
                 FROM resource_halo_publish_outbox event
                 WHERE event.id = $1 AND (
                       ( ${CLAIMABLE_PREDICATE}
                         AND event.publish_revision = (
                            SELECT MIN(pending.publish_revision) FROM resource_halo_publish_outbox pending
                            WHERE pending.binding_id = event.binding_id AND pending.protocol_version >= 2
                                AND ((pending.state IN ('pending', 'failed') AND pending.available_at <= now())
                                    OR (pending.state = 'processing' AND pending.lease_expires_at <= now())))
                       )
                    OR ( ${SAFETY_CLAIMABLE_PREDICATE}
                         AND event.operation = ANY($2::text[])
                       )
                 )
                 FOR UPDATE SKIP LOCKED`,
                [picked.id, [...SAFETY_OPERATIONS]],
            );
            const row = locked.rows[0];
            if (!row) continue;

            const claimed = await client.query<{ attempts: number; execution_generation: string }>(
                `UPDATE resource_halo_publish_outbox
                 SET state = 'processing', attempts = attempts + 1, execution_generation = execution_generation + 1,
                     lease_token = $2::uuid,
                     lease_expires_at = clock_timestamp() + ($3::bigint * interval '1 millisecond'),
                     updated_at = now()
                 WHERE id = $1
                 RETURNING attempts, execution_generation`,
                [row.id, leaseToken, leaseDurationMs],
            );
            if (!claimed.rows[0]) continue;
            return {
                id: row.id,
                bindingId: row.binding_id,
                publishRevision: row.publish_revision,
                operation: row.operation as HaloPublicationOperation,
                payload: row.payload,
                payloadDigest: row.payload_digest,
                idempotencyKey: row.idempotency_key,
                attempts: claimed.rows[0].attempts,
                executionGeneration: Number(claimed.rows[0].execution_generation),
                leaseToken,
            };
        }
        return null;
    });
}

/* -------------------------------------------------------------------------- */
/* 结算                                                                        */
/* -------------------------------------------------------------------------- */

type SettleState = 'succeeded' | 'failed' | 'dead' | 'superseded';

/** 结算事件状态；租约失效时返回 false（不改动事件）。 */
async function settleEvent(
    db: Pool,
    claimed: ClaimedHaloBindingPublish,
    state: SettleState,
    options: { errorCode?: string | null; backoffMs?: number; result?: unknown } = {},
): Promise<boolean> {
    const backoffMs = Math.max(0, Math.min(3_600_000, Math.round(options.backoffMs ?? 0)));
    const result = options.result === undefined ? null : JSON.stringify(options.result);
    const response = await db.query(
        `UPDATE resource_halo_publish_outbox
         SET state = $2, lease_token = NULL, lease_expires_at = NULL,
             available_at = now() + ($3::bigint * interval '1 millisecond'),
             last_error_code = $4, last_error = $5, result = $6::jsonb,
             finished_at = CASE WHEN $2 = 'succeeded' THEN now() ELSE NULL END,
             updated_at = now()
         WHERE id = $1 AND state = 'processing' AND lease_token = $7::uuid AND lease_expires_at > clock_timestamp()`,
        [claimed.id, state, backoffMs, options.errorCode ?? null, options.errorCode ? SAFE_ERROR_TEXT : null,
            result, claimed.leaseToken],
    );
    return response.rowCount === 1;
}

function backoffFor(baseMs: number, attempts: number): number {
    return Math.min(60 * 60_000, baseMs * (2 ** Math.max(0, attempts - 1)));
}

/* -------------------------------------------------------------------------- */
/* 能力                                                                        */
/* -------------------------------------------------------------------------- */

const defaultCapabilityCache = new Map<string, { at: number; capabilities: HaloPublicationCapabilities }>();

async function resolveCapabilities(
    client: HaloPublicationClient,
    siteKey: string,
    options: HaloBindingPublishWorkerOptions,
): Promise<HaloPublicationCapabilities | null> {
    if (options.capabilities !== undefined) return options.capabilities;
    const cache = options.capabilityCache ?? defaultCapabilityCache;
    const ttl = options.capabilityTtlMs ?? 60_000;
    const now = Date.now();
    const cached = cache.get(siteKey);
    if (cached && now - cached.at < ttl) return cached.capabilities;
    const capabilities = await client.getCapabilities({ siteKey });
    cache.set(siteKey, { at: now, capabilities });
    return capabilities;
}

/* -------------------------------------------------------------------------- */
/* 核对                                                                        */
/* -------------------------------------------------------------------------- */

/** 核对目标：变更后的完整入口集合与被移除的入口。 */
export interface RemoteOutcomeTarget {
    /** 变更后的完整入口集合；`undefined` 表示字段不变。 */
    sourceKeys?: readonly string[] | undefined;
    /** 被移除的入口。 */
    removeSourceKeys?: readonly string[] | undefined;
}

/**
 * 核对远端实际状态与目标是否一致（发布契约 §6「最终核对实际状态与目标一致」）。
 *
 * 远端未提供的字段一律跳过，不做推断；只在明确矛盾时给出原因码。
 */
export function verifyRemoteOutcome(
    operation: HaloPublicationOperation,
    response: HaloCommandResponse,
    view: HaloBindingView | null,
    target: RemoteOutcomeTarget = {},
): { ok: boolean; reasonCodes: string[] } {
    const reasonCodes: string[] = [];
    if (view) {
        if (view.appliedRevision && compareVersions(view.appliedRevision, response.publishRevision) < 0) {
            reasonCodes.push('REMOTE_APPLIED_REVISION_BEHIND');
        }
        if (view.appliedDigest && response.payloadDigest && view.appliedDigest !== response.payloadDigest) {
            reasonCodes.push('REMOTE_APPLIED_DIGEST_MISMATCH');
        }
        if (view.manualUnpublished === true
            && (operation === 'PUBLISH' || operation === 'UPDATE' || operation === 'RESTORE')) {
            reasonCodes.push('MANUAL_UNPUBLISHED');
        }
        if (operation === 'UNPUBLISH') {
            if (view.visible === 'PUBLIC') reasonCodes.push('ARTICLE_STILL_PUBLIC');
            if (view.downloadEnabled === true) reasonCodes.push('DOWNLOAD_STILL_ENABLED');
        }
        if (operation === 'DISABLE_DOWNLOAD' && view.downloadEnabled === true) {
            reasonCodes.push('DOWNLOAD_STILL_ENABLED');
        }
        if (operation === 'HIDE_SOURCE') {
            const removed = new Set(target.removeSourceKeys ?? []);
            if (removed.size && view.sources.some(source => removed.has(source.sourceKey))) {
                reasonCodes.push('REMOVED_SOURCE_STILL_PRESENT');
            }
        }
        if ((operation === 'PUBLISH' || operation === 'UPDATE' || operation === 'RESTORE')) {
            const expected = target.sourceKeys;
            if (expected && expected.length > 0) {
                if (view.downloadEnabled === false) {
                    reasonCodes.push('DOWNLOAD_DISABLED_UNEXPECTEDLY');
                }
                // 入口完整性：期望挂载的每个下载入口都必须在远端存在。
                // 漏挂入口不会体现在 downloadEnabled 上，只有比对集合才能发现。
                const remote = new Set(view.sources.map(source => source.sourceKey));
                const missing = expected.filter(key => !remote.has(key));
                if (missing.length) {
                    reasonCodes.push('PUBLISHED_SOURCE_MISSING');
                }
            }
            if (view.visible === 'HIDDEN' || view.visible === 'UNPUBLISHED') {
                reasonCodes.push('ARTICLE_NOT_VISIBLE');
            }
        }
    }
    if (response.appliedRevision && compareVersions(response.appliedRevision, response.publishRevision) < 0) {
        reasonCodes.push('REMOTE_APPLIED_REVISION_BEHIND');
    }
    return { ok: reasonCodes.length === 0, reasonCodes };
}

/* -------------------------------------------------------------------------- */
/* 主处理                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * 处理一个绑定协议发布事件。
 *
 * 返回值是可判定的结果枚举，worker 循环据此决定等待间隔：
 * `empty` 退避、`succeeded`/`applied_no_advance`/`superseded` 立即继续、
 * `unknown`/`conflict`/`rejected`/`retrying` 退避、`lease_lost` 立即继续。
 */
export async function processOneHaloBindingPublishEvent(
    client: HaloPublicationClient,
    options: HaloBindingPublishWorkerOptions = {},
): Promise<HaloBindingPublishOutcome> {
    const db = options.db ?? pool;
    const leaseDurationMs = options.leaseDurationMs ?? 60_000;
    const retryBaseMs = options.retryBaseMs ?? 1_000;
    const maxAttempts = options.maxAttempts ?? 8;
    const actor = options.actor ?? 'service:halo-binding-publish-worker';
    const requestId = options.requestId ?? randomUUID();

    const claimed = await claimHaloBindingPublishEvent(db, leaseDurationMs);
    if (!claimed) return 'empty';

    const operation = claimed.operation;
    if (!isSupportedBindingOperation(operation)) {
        await settleEvent(db, claimed, 'dead', { errorCode: 'OPERATION_UNSUPPORTED' });
        return 'rejected';
    }
    const primaryStep = OPERATION_PRIMARY_STEP[operation] ?? 'SYNC_METADATA';
    const binding = await readBindingRow(db, claimed.bindingId);
    if (!binding) {
        await settleEvent(db, claimed, 'dead', { errorCode: 'BINDING_NOT_FOUND' });
        return 'rejected';
    }

    // 能力判定：缺必要能力时对已接管资源停止自动写入（发布契约 §3、§5.1）。
    let capabilities: HaloPublicationCapabilities | null;
    try {
        capabilities = await resolveCapabilities(client, binding.site_key, options);
    } catch (error) {
        const code = error instanceof HaloPublicationClientError ? error.code : 'CAPABILITIES_UNAVAILABLE';
        await recordStepFailure(db, claimed, primaryStep, requestId, code, 'failed');
        await settleEvent(db, claimed, 'failed', { errorCode: code, backoffMs: backoffFor(retryBaseMs, claimed.attempts) });
        return 'retrying';
    }
    const capability = evaluateCapabilities(capabilities, operation);
    if (!capability.allowed) {
        const code = capability.reasonCodes[0] ?? 'CAPABILITIES_UNAVAILABLE';
        await recordStepFailure(db, claimed, primaryStep, requestId, code, 'failed', {
            reasonCodes: capability.reasonCodes,
        });
        await settleEvent(db, claimed, 'failed', { errorCode: code, backoffMs: backoffFor(retryBaseMs, claimed.attempts) });
        return 'rejected';
    }

    // 摘要自检：快照摘要与载荷不一致时终止当前意图，不得下发。
    let recomputedDigest: string;
    try {
        recomputedDigest = computePayloadDigest(claimed.payload);
    } catch {
        recomputedDigest = '';
    }
    if (recomputedDigest !== claimed.payloadDigest) {
        await recordStepFailure(db, claimed, primaryStep, requestId, 'PAYLOAD_DIGEST_MISMATCH', 'failed');
        await settleEvent(db, claimed, 'dead', { errorCode: 'PAYLOAD_DIGEST_MISMATCH' });
        return 'rejected';
    }

    const localSteps = await readStepLedger(db, claimed.id);
    const target = targetOf(claimed.payload);
    /** 本轮已记录失败的步骤：同一轮内不重复写入失败尝试。 */
    const failedSteps = new Set<string>();

    // P0-02：发送前再核一次冻结台账——冻结可能发生在事件排队之后，
    // 已排队但尚未下发的发布同样不得继续发送。
    // 安全处置操作（紧急撤回 / 隐藏来源 / 关闭下载）不受冻结限制：撤回优先于冻结（总方案 §15.2）。
    if (!SAFETY_OPERATIONS.includes(claimed.operation as typeof SAFETY_OPERATIONS[number])) {
        const blocks = await findEffectiveFreezes(db, await resolveBindingFreezeScopes(db, claimed.bindingId));
        if (blocks.length) {
            await recordStepFailure(db, claimed, primaryStep, requestId, 'FROZEN_BLOCKED', 'failed', {
                scopes: blocks.map(block => block.scopeType),
            });
            await settleEvent(db, claimed, 'dead', { errorCode: 'FROZEN_BLOCKED' });
            return 'rejected';
        }
        // P0-02：来源暂停（来源停用 / automation gate 暂停）时不得下发。
        // 暂停是临时状态：事件退回等待态，来源恢复后可继续，不做终态失败。
        const sourceBlock = await readBindingSourceWriteBlock(db, claimed.bindingId);
        if (sourceBlock) {
            await recordStepFailure(db, claimed, primaryStep, requestId, sourceBlock, 'failed');
            await settleEvent(db, claimed, 'failed', { errorCode: sourceBlock, backoffMs: backoffFor(retryBaseMs, claimed.attempts) });
            return 'retrying';
        }
    }

    let response: HaloCommandResponse;
    try {
        response = await client.submitCommand({
            payload: claimed.payload,
            payloadDigest: claimed.payloadDigest,
            requestId,
            idempotencyKey: claimed.idempotencyKey,
        });
    } catch (error) {
        return handleCommandFailure(client, db, claimed, primaryStep, requestId, error, { retryBaseMs, maxAttempts });
    }

    // 身份核对：回执必须与本次请求逐项匹配，否则结果不可信。
    if (response.bindingId !== claimed.bindingId
        || compareVersions(response.publishRevision, claimed.publishRevision) !== 0
        || response.payloadDigest !== claimed.payloadDigest) {
        await recordStepFailure(db, claimed, primaryStep, requestId, 'RECEIPT_IDENTITY_MISMATCH', 'unknown');
        const blocked = await openBlock(db, claimed, 'RECEIPT_IDENTITY_MISMATCH', {
            requestId, httpStatus: response.httpStatus,
        });
        await settleEvent(db, claimed, blocked ? 'failed' : 'dead', { errorCode: 'RECEIPT_IDENTITY_MISMATCH' });
        return 'unknown';
    }

    // 202 / accepted / applying：结果未知，按未知写入处理（发布契约 §6）。
    if (response.httpStatus === 202 || response.status === 'accepted' || response.status === 'applying') {
        await recordStepFailure(db, claimed, primaryStep, requestId, 'COMMAND_PENDING', 'unknown', {
            receiptId: response.receiptId,
            status: response.status,
        });
        const blocked = await openBlock(db, claimed, 'COMMAND_PENDING', {
            requestId,
            httpStatus: response.httpStatus,
            receiptId: response.receiptId,
            status: response.status,
        });
        await settleEvent(db, claimed, blocked ? 'failed' : 'dead', { errorCode: 'COMMAND_PENDING' });
        return 'unknown';
    }

    // 远端明确阻断：终止当前意图并告警，不自动重发。
    if (response.status === 'blocked') {
        await recordStepFailure(db, claimed, primaryStep, requestId, response.errorCode ?? 'COMMAND_BLOCKED', 'failed', {
            receiptId: response.receiptId,
            status: response.status,
        });
        await settleEvent(db, claimed, 'dead', { errorCode: response.errorCode ?? 'COMMAND_BLOCKED' });
        return 'rejected';
    }

    // 远端步骤同步（发布契约 §5.2）。
    const recorded = await recordRemoteSteps(db, claimed, response, requestId);

    if (response.status === 'failed') {
        const code = response.errorCode ?? 'COMMAND_FAILED';
        await recordStepFailure(db, claimed, primaryStep, requestId, code, 'failed', {
            receiptId: response.receiptId,
            status: response.status,
        }, failedSteps);
        const dead = claimed.attempts >= maxAttempts;
        await settleEvent(db, claimed, dead ? 'dead' : 'failed', {
            errorCode: code,
            backoffMs: dead ? 0 : backoffFor(retryBaseMs, claimed.attempts),
        });
        return dead ? 'rejected' : 'retrying';
    }

    if (response.status !== 'applied') {
        await recordStepFailure(db, claimed, primaryStep, requestId, 'COMMAND_STATUS_UNEXPECTED', 'unknown', {
            receiptId: response.receiptId,
            status: response.status,
        }, failedSteps);
        const blocked = await openBlock(db, claimed, 'COMMAND_STATUS_UNEXPECTED', { requestId, status: response.status });
        await settleEvent(db, claimed, blocked ? 'failed' : 'dead', { errorCode: 'COMMAND_STATUS_UNEXPECTED' });
        return 'unknown';
    }

    // 远端已应用：补齐本地未上报的步骤，再做只读回读。
    await completeUnreportedSteps(db, claimed, response, requestId, recorded, localSteps);

    let view: HaloBindingView | null = null;
    try {
        view = await client.getBinding(claimed.bindingId);
    } catch (error) {
        // 回读失败：远端可能已应用，结果不可信（发布契约 §6）。
        // 必须记 unknown 并落持久化对账阻塞，不得按普通失败退避重发，
        // 否则同一远端命令会被重复应用。
        const code = error instanceof HaloPublicationClientError ? error.code : 'READBACK_FAILED';
        await recordStepFailure(db, claimed, 'READBACK', requestId, code, 'unknown', {
            receiptId: response.receiptId,
        }, failedSteps);
        const blocked = await openBlock(db, claimed, 'READBACK_FAILED', {
            requestId,
            receiptId: response.receiptId,
            httpStatus: response.httpStatus,
            errorCode: code,
        });
        // 阻塞未落库时必须置终态 dead，否则事件会重新进入可领取队列，把未知写入当普通失败重发。
        await settleEvent(db, claimed, blocked ? 'failed' : 'dead', { errorCode: code });
        return 'unknown';
    }

    const verification = verifyRemoteOutcome(operation, response, view, target);
    if (!verification.ok) {
        // 回读结果不符：远端已应用但实际状态与目标不一致，结果不可信。
        // 同样按 unknown 处理并落对账阻塞，不得退避重发（会重复应用远端命令）。
        const code = verification.reasonCodes[0] ?? 'READBACK_MISMATCH';
        await recordStepFailure(db, claimed, 'READBACK', requestId, code, 'unknown', {
            receiptId: response.receiptId,
            reasonCodes: verification.reasonCodes,
        }, failedSteps);
        const blocked = await openBlock(db, claimed, 'READBACK_MISMATCH', {
            requestId,
            receiptId: response.receiptId,
            httpStatus: response.httpStatus,
            reasonCodes: verification.reasonCodes,
        });
        await settleEvent(db, claimed, blocked ? 'failed' : 'dead', { errorCode: code });
        return 'unknown';
    }

    // 管理回读与用户路径结果分开记录（发布契约 §5.2 READBACK）。
    try {
        await recordReadback(db, {
            bindingId: claimed.bindingId,
            requestId,
            result: readbackProjection(view, claimed),
        });
        await recordStepAttempt(db, {
            outboxEventId: claimed.id,
            bindingId: claimed.bindingId,
            step: 'READBACK',
            state: 'succeeded',
            executionGeneration: claimed.executionGeneration,
            attempt: claimed.attempts,
            requestId,
            requestDigest: claimed.payloadDigest,
            receiptRef: { receiptId: response.receiptId },
            responseSummary: { verified: true, reasonCodes: verification.reasonCodes },
        });
    } catch {
        // 投影与台账写入失败不影响远端已应用的事实，水位仍按核对结果推进。
    }

    // 单调推进已应用水位（发布契约 §6）：只有远端核对一致才推进。
    const advanced = await advanceAppliedRevision(db, {
        bindingId: claimed.bindingId,
        publishRevision: claimed.publishRevision,
        appliedDigest: claimed.payloadDigest,
        leaseToken: claimed.leaseToken,
        requestId,
        actor,
    });
    if (!advanced.advanced) {
        if (advanced.reason === 'STALE_REVISION') {
            // 迟到回执：水位已不低于本版本。
            const superseded = compareVersions(advanced.appliedRevision, claimed.publishRevision) > 0;
            await settleEvent(db, claimed, superseded ? 'superseded' : 'succeeded', {
                result: summaryOf(response, advanced.appliedRevision),
            });
            return superseded ? 'superseded' : 'applied_no_advance';
        }
        return 'lease_lost';
    }
    await settleEvent(db, claimed, 'succeeded', { result: summaryOf(response, advanced.appliedRevision) });
    return 'succeeded';
}

/* -------------------------------------------------------------------------- */
/* 辅助                                                                        */
/* -------------------------------------------------------------------------- */

async function readBindingRow(db: Pool, bindingId: string) {
    const result = await db.query<{ id: string; site_key: string; publish_revision: string; applied_revision: string }>(
        'SELECT id, site_key, publish_revision, applied_revision FROM resource_publication_bindings WHERE id = $1',
        [bindingId],
    );
    return result.rows[0] ?? null;
}

/**
 * P0-02 来源暂停闸门：绑定对应的候选所属来源被停用或 automation gate 暂停时阻断下发。
 *
 * 绑定没有候选（candidate_id 为空）时不阻断：没有候选就没有可暂停的来源。
 */
async function readBindingSourceWriteBlock(db: Pool, bindingId: string): Promise<string | null> {
    const result = await db.query<{ source_id: string | null }>(
        `SELECT candidate.source_id
           FROM resource_publication_bindings binding
           LEFT JOIN resource_candidates candidate ON candidate.id = binding.candidate_id
          WHERE binding.id = $1`, [bindingId]);
    const sourceId = result.rows[0]?.source_id ? String(result.rows[0].source_id) : null;
    if (!sourceId) return null;
    return readSourceWriteBlock(db, sourceId);
}

async function readStepLedger(db: Pool, outboxEventId: string) {
    const result = await db.query<{ step: string; state: string }>(
        'SELECT step, state FROM resource_halo_publish_steps WHERE outbox_event_id = $1 ORDER BY id',
        [outboxEventId],
    );
    return result.rows;
}

function targetOf(payload: unknown): RemoteOutcomeTarget {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
    const record = payload as Record<string, unknown>;
    const sources = Array.isArray(record.sources)
        ? record.sources
            .map(source => (source && typeof source === 'object' ? (source as Record<string, unknown>).sourceKey : null))
            .filter((key): key is string => typeof key === 'string')
        : undefined;
    const removeSourceKeys = Array.isArray(record.removeSourceKeys)
        ? record.removeSourceKeys.filter((key): key is string => typeof key === 'string')
        : undefined;
    return { sourceKeys: sources, removeSourceKeys };
}

function summaryOf(response: HaloCommandResponse, appliedRevision: string) {
    return {
        bindingId: response.bindingId,
        operation: response.operation,
        publishRevision: response.publishRevision,
        payloadDigest: response.payloadDigest,
        receiptId: response.receiptId,
        status: response.status,
        appliedRevision,
        remoteVersion: response.remoteVersion,
    };
}

/** 管理回读投影：与用户路径结果分开记录（`userPath` 恒为 null）。 */
function readbackProjection(view: HaloBindingView, claimed: ClaimedHaloBindingPublish) {
    return {
        scope: 'admin',
        source: 'halo.publication-binding',
        bindingId: view.bindingId || claimed.bindingId,
        checkedAt: new Date().toISOString(),
        siteKey: view.siteKey,
        externalKey: view.externalKey,
        publishRevision: view.publishRevision,
        appliedRevision: view.appliedRevision,
        appliedDigest: view.appliedDigest,
        remoteVersion: view.remoteVersion,
        manualLockVersion: view.manualLockVersion,
        manualUnpublished: view.manualUnpublished,
        lockedFields: view.lockedFields,
        articleName: view.articleName,
        resourceName: view.resourceName,
        slug: view.slug,
        canonicalUrl: view.canonicalUrl,
        visible: view.visible,
        downloadEnabled: view.downloadEnabled,
        sourceKeys: view.sources.map(source => source.sourceKey),
        sourceDigest: view.sourceDigest,
        userPath: null,
    };
}

async function recordStepFailure(
    db: Pool,
    claimed: ClaimedHaloBindingPublish,
    step: HaloPublicationStep,
    requestId: string,
    errorCode: string,
    state: 'failed' | 'unknown',
    detail: Record<string, unknown> = {},
    failedSteps?: Set<string>,
): Promise<void> {
    if (failedSteps?.has(step)) return;
    failedSteps?.add(step);
    try {
        await recordStepAttempt(db, {
            outboxEventId: claimed.id,
            bindingId: claimed.bindingId,
            step,
            state,
            executionGeneration: claimed.executionGeneration,
            attempt: claimed.attempts,
            requestId,
            requestDigest: claimed.payloadDigest,
            receiptRef: {},
            responseSummary: detail,
            errorCode,
            errorMessage: SAFE_ERROR_TEXT,
        });
    } catch {
        // 台账写入失败不得掩盖原始结果；事件状态仍会按结果结算。
    }
}

/** 远端步骤同步（发布契约 §5.2）。 */
async function recordRemoteSteps(
    db: Pool,
    claimed: ClaimedHaloBindingPublish,
    response: HaloCommandResponse,
    requestId: string,
): Promise<Set<string>> {
    const recorded = new Set<string>();
    for (const remote of response.steps) {
        if (!STEP_NAMES.has(remote.step)) continue;
        const state = mapRemoteStepStatus(remote.status);
        if (!state) continue;
        const step = remote.step as HaloPublicationStep;
        recorded.add(step);
        try {
            await recordStepAttempt(db, {
                outboxEventId: claimed.id,
                bindingId: claimed.bindingId,
                step,
                state,
                executionGeneration: claimed.executionGeneration,
                attempt: claimed.attempts,
                requestId,
                requestDigest: claimed.payloadDigest,
                receiptRef: { receiptId: response.receiptId, receiptRef: remote.receiptRef },
                responseSummary: { remoteStatus: remote.status, lastAttemptAt: remote.lastAttemptAt },
                errorCode: state === 'failed' ? (response.errorCode ?? 'STEP_FAILED') : null,
                errorMessage: state === 'failed' ? SAFE_ERROR_TEXT : null,
            });
        } catch {
            // 单步台账写入失败不阻断其余步骤同步。
        }
    }
    return recorded;
}

/** 远端已应用但未逐项上报的步骤按已完成记账。 */
async function completeUnreportedSteps(
    db: Pool,
    claimed: ClaimedHaloBindingPublish,
    response: HaloCommandResponse,
    requestId: string,
    recorded: Set<string>,
    localSteps: { step: string; state: string }[],
): Promise<void> {
    for (const local of localSteps) {
        if (recorded.has(local.step)) continue;
        if (local.step === 'READBACK') continue;
        if (local.state === 'succeeded' || local.state === 'skipped') continue;
        recorded.add(local.step);
        try {
            await recordStepAttempt(db, {
                outboxEventId: claimed.id,
                bindingId: claimed.bindingId,
                step: local.step as HaloPublicationStep,
                state: 'succeeded',
                executionGeneration: claimed.executionGeneration,
                attempt: claimed.attempts,
                requestId,
                requestDigest: claimed.payloadDigest,
                receiptRef: { receiptId: response.receiptId },
                responseSummary: { remoteStatus: 'applied' },
            });
        } catch {
            // 记账失败不影响远端已应用的事实。
        }
    }
}

/**
 * 打开对账阻塞（发布契约 §6）：未知写入必须持久化阻塞绑定。
 *
 * 返回 false 表示阻塞未能落库：此时事件必须置为终态（`dead`），
 * 否则它会重新进入可领取队列，把未知写入当成普通失败重发。
 */
async function openBlock(
    db: Pool,
    claimed: ClaimedHaloBindingPublish,
    reason: string,
    evidence: Record<string, unknown>,
): Promise<boolean> {
    try {
        await openReconciliationBlock(db, {
            outboxEventId: claimed.id,
            bindingId: claimed.bindingId,
            reason,
            nextCheckAt: new Date(Date.now() + 15 * 60_000).toISOString(),
            evidenceRef: { ...evidence, publishRevision: claimed.publishRevision, operation: claimed.operation },
        });
        return true;
    } catch {
        return false;
    }
}

/** 命令失败分类处理（发布契约 §6）。 */
async function handleCommandFailure(
    client: HaloPublicationClient,
    db: Pool,
    claimed: ClaimedHaloBindingPublish,
    primaryStep: HaloPublicationStep,
    requestId: string,
    error: unknown,
    options: { retryBaseMs: number; maxAttempts: number },
): Promise<HaloBindingPublishOutcome> {
    const typed = error instanceof HaloPublicationClientError
        ? error
        : new HaloPublicationClientError('HALO_PUBLICATION_REQUEST_FAILED', 'UNKNOWN', 0, 'unknown');
    const code = typed.code || 'UNKNOWN';

    if (typed.kind === 'conflict') {
        // 409：保留原因并回读；不得单纯加一再发。
        await recordStepFailure(db, claimed, primaryStep, requestId, code, 'failed', { statusCode: typed.statusCode });
        await readbackAfterConflict(client, db, claimed, requestId);
        await settleEvent(db, claimed, 'failed', {
            errorCode: code,
            backoffMs: backoffFor(options.retryBaseMs, claimed.attempts),
        });
        return 'conflict';
    }
    if (typed.kind === 'temporary') {
        await recordStepFailure(db, claimed, primaryStep, requestId, code, 'failed', { statusCode: typed.statusCode });
        await settleEvent(db, claimed, 'failed', {
            errorCode: code,
            backoffMs: typed.retryAfterMs ?? backoffFor(options.retryBaseMs, claimed.attempts),
        });
        return 'retrying';
    }
    if (typed.kind === 'unknown') {
        // 未知：记 unknown 并落持久化对账阻塞，不得按普通失败重发。
        await recordStepFailure(db, claimed, primaryStep, requestId, code, 'unknown', { statusCode: typed.statusCode });
        const blocked = await openBlock(db, claimed, code, { requestId, statusCode: typed.statusCode });
        await settleEvent(db, claimed, blocked ? 'failed' : 'dead', { errorCode: code });
        return 'unknown';
    }
    // 明确未受理：终止当前意图。
    await recordStepFailure(db, claimed, primaryStep, requestId, code, 'failed', { statusCode: typed.statusCode });
    await settleEvent(db, claimed, 'dead', { errorCode: code });
    return 'rejected';
}

/** 冲突后的只读回读：保留远端事实，不做任何写入。 */
async function readbackAfterConflict(
    client: HaloPublicationClient,
    db: Pool,
    claimed: ClaimedHaloBindingPublish,
    requestId: string,
): Promise<void> {
    try {
        const view = await client.getBinding(claimed.bindingId);
        await recordReadback(db, {
            bindingId: claimed.bindingId,
            requestId,
            result: readbackProjection(view, claimed),
        });
    } catch {
        // 回读失败不改变冲突结论：原因已记录，等待人工核对。
    }
}

/* -------------------------------------------------------------------------- */
/* worker 循环                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * 启动绑定协议 worker 循环。
 *
 * 与旧 worker 循环互不干扰：旧循环只处理 `protocol_version = 1`，本循环只处理 `protocol_version >= 2`。
 */
export function startHaloBindingPublishWorker(
    client: HaloPublicationClient,
    db: Pool = pool,
    options: HaloBindingPublishWorkerOptions = {},
) {
    const controller = new AbortController();
    const { signal } = controller;
    async function run() {
        let failureDelay = 1000;
        while (!signal.aborted) {
            let waitMs: number;
            try {
                const outcome = await processOneHaloBindingPublishEvent(client, { ...options, db });
                waitMs = outcome === 'empty' ? 2000 : 100;
                failureDelay = 1000;
            } catch {
                console.error('Halo 发布绑定队列处理失败，稍后重试');
                waitMs = failureDelay;
                failureDelay = Math.min(30_000, failureDelay * 2);
            }
            if (!signal.aborted) await delay(waitMs, undefined, { signal, ref: false }).catch(() => undefined);
        }
    }
    const running = run();
    return {
        stop() {
            controller.abort();
            return running;
        },
    };
}
