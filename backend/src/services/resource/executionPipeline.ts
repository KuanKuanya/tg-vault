import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { transaction } from '../../db/transaction.js';
import { PanError } from '../pan/panErrors.js';
import { sha256Digest } from './dedupService.js';
import {
    claimOperation,
    classifyUnknownOutcome,
    confirmOperation,
    computeEffectKey,
    DistributionExecutionError,
    EXECUTION_ACTIONS,
    hasBlockingOperation,
    mapLegacyTaskToOperation,
    markSending,
    markUnknown,
    recordAttemptResult,
    redactRestricted,
    renewOperationLease,
    reserveOperation,
    type EffectKeyKind,
    type ExecutionAction,
    type ExecutionContext,
    type ExecutionDb,
    type ExecutionPilotLimits,
    type ExecutionPolicyRevision,
    type OperationIntent,
    type OperationState,
} from './distributionExecutionService.js';
import type {
    CheckShareInput,
    ProviderFile,
    ShareHealth,
    TargetFileQuery,
    VerificationResult,
    VerifyTargetInput,
} from '../pan/panProvider.js';

/**
 * M2 网盘执行流水线：把共用执行台账编排成一次可复用的远端写入。
 *
 * 对应[网盘执行契约](../../../../docs/resource-m2-distribution-contract.md) §3
 * “一次写入的事务和故障窗口”的固定顺序：
 *
 * 1. **创建意图**：`reserveOperation`（锁路由/目标/交付选择 → 统一授权判定 → 按业务键查重 →
 *    建共用操作与待执行任务）。重放返回原收据；同键异载荷报 `409 OPERATION_CONFLICT`；
 *    `dryRun` 只给出影响、预算与阻断原因，不写任何数据。
 * 2. **领取**：`claimOperation`（分配执行代次与租约；同一效果键存在未决写入时拒绝领取）。
 * 3. **发送前复核**：`markSending`（核对代次、租约、路由、冻结与授权），并**先写入尝试行**，
 *    提交之后才允许发起远端请求。
 * 4. **远端写入**：由调用方注入的 `write` 回调执行；**流水线自身绝不发起网络请求**。
 * 5. **保存结果**：`recordAttemptResult`（按令牌、代次与期限条件保存；过期 Worker 只追加迟到证据）。
 * 6. **未知结果**：`markUnknown`；结果未知一律不得按失败重发。
 * 7. **独立核验 → 确认**：`verifyExternalWrite` 只读回读远端实际状态；只有核验通过才允许
 *    `confirmOperation`（缺核验证据报 `VERIFICATION_REQUIRED`）。
 *
 * 约束：
 * - 分享链接、提取码与凭据不进入返回值、日志与审计：写入回执与核验摘要一律先脱敏；
 * - 核验不复用写入响应的内存状态：`verifyExternalWrite` 重新发起只读查询；
 * - 账号与业务目标必须是稳定 UUID，账号标签一律不进入幂等键。
 */

/** 共用外部操作表（网盘契约 §2）。 */
const OPERATION_TABLE = 'resource_external_operations';
/** 尝试表（网盘契约 §2）。 */
const ATTEMPT_TABLE = 'resource_operation_attempts';
/** 分享受众缺省值：分发链路的分享面向公开受众。 */
export const DEFAULT_SHARE_AUDIENCE = 'public';
/** 分发链路的分享用途（进入分享效果键）。 */
export const DISTRIBUTION_SHARE_PURPOSE = 'distribution';
/** 允许按原键重发的失败原因码（提供方明确拒绝且已证明未写入）。 */
const RESENDABLE_ERROR_CODE = 'PROVIDER_REJECTED_RETRYABLE';

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

/** 流水线目标：一次远端写入的落点。 */
export interface PipelineTarget {
    /** 业务目标 ID（分发目标 ID）。 */
    targetId?: string | null;
    /** 真实存储账号 UUID。 */
    accountId: string;
    /** 提供方（baidu / quark）。 */
    provider: string;
    /** 效果键种类：复制写入或分享写入。 */
    effectKind?: EffectKeyKind;
    /** 复制写入的规范化目标路径。 */
    targetPath?: string | null;
    /** 分享写入的已核验对象引用。 */
    objectRef?: string | null;
    /** 分享用途。 */
    sharePurpose?: string | null;
}

/** 业务意图：进入业务幂等键的字段。 */
export interface PipelineIntent {
    manifestFingerprint?: string | null;
    targetContentVersion?: string | null;
    shareAudience?: string | null;
    shareExpiresAt?: string | null;
    authorizationScope?: string | null;
    /** 显式重建代次（分享重建时递增）。 */
    rebuildGeneration?: number | null;
    deliverySelection?: { siteKey: string; editionId: string; version: number } | null;
    budget?: { estimatedBytes?: number | null; maxBytes?: number | null } | null;
}

/** 远端写入回调的上下文：共用操作的身份与租约。 */
export interface PipelineWriteContext {
    /** 共用操作 ID（台账主键）。 */
    operationId: string;
    operationKey: string;
    effectKey: string;
    /** 执行代次。 */
    executionGeneration: number;
    /** 租约令牌。 */
    leaseToken: string;
    /** 本次尝试序号。 */
    attemptNo: number;
    /** 本次请求 ID。 */
    requestId: string;
    /** 提供方原生幂等键：同一个共用操作始终传同一个值。 */
    providerOperationId: string;
    target: PipelineTarget;
}

/** 写入结果的分类。 */
export type ProviderOutcome =
    | {
        kind: 'succeeded';
        /** 受限回执（分享链接会被脱敏）。 */
        receipt?: Record<string, unknown> | null;
        providerTaskId?: string | null;
        responseSummary?: Record<string, unknown> | null;
        remoteRef?: Record<string, unknown> | null;
    }
    | {
        kind: 'failed';
        errorCode: string;
        error?: string | null;
        /** 拒绝是否可重试。 */
        retryable?: boolean | null;
        /** 提供方是否明确拒绝。 */
        providerRejected?: boolean | null;
        /** 是否能证明没有写入远端。 */
        nonExecutionProven?: boolean | null;
        responseSummary?: Record<string, unknown> | null;
    }
    | {
        kind: 'unknown';
        reason: string;
        providerTaskId?: string | null;
        responseSummary?: Record<string, unknown> | null;
        evidenceRef?: Record<string, unknown> | null;
    }
    | {
        /** 提供方已受理但尚未给出对象：记录任务 ID，只读轮询，不得重新提交。 */
        kind: 'accepted';
        providerTaskId: string;
        receipt?: Record<string, unknown> | null;
        responseSummary?: Record<string, unknown> | null;
    };

/** 核验上下文：在写入上下文之上补充写入回执。 */
export interface PipelineVerifyContext extends PipelineWriteContext {
    /** 写入回执（已脱敏）。 */
    receipt: Record<string, unknown> | null;
    /** 写入的远端对象引用。 */
    remoteRef: Record<string, unknown> | null;
}

/** 独立核验结论。 */
export interface VerificationOutcome {
    /** 核验结论：一致 / 不一致 / 无法证明。 */
    state: 'verified' | 'mismatch' | 'unavailable';
    /** 机器可读的原因码。 */
    reasonCode: string;
    /** 核验时间（数据库时钟或调用方提供）。 */
    verifiedAt: string;
    /** 有限摘要：只含计数与文件名，不含分享链接与提取码。 */
    summary: Record<string, unknown>;
}

/** 流水线结果。 */
export interface PipelineOutcome {
    /** 结果分类。 */
    kind: 'dry-run' | 'reused' | 'confirmed' | 'failed' | 'unknown' | 'verification-failed' | 'accepted';
    operationId: string | null;
    operationKey: string | null;
    effectKey: string | null;
    /** 共用操作的最终状态。 */
    state: OperationState | null;
    /** 机器可读的原因码。 */
    reasonCode: string;
    /** 受限回执（已脱敏）。 */
    receipt: Record<string, unknown> | null;
    /** 提供方受理的任务 ID（只读轮询用）。 */
    providerTaskId: string | null;
    /** 核验结论。 */
    verification: VerificationOutcome | null;
    /** 是否只是过期 Worker 追加的迟到证据。 */
    lateEvidence: boolean;
    /** 预演结果（仅 `dry-run`）。 */
    preview?: Record<string, unknown>;
}

/** 流水线输入。 */
export interface PipelineInput {
    /** 数据库句柄（连接池或事务客户端）。 */
    db: ExecutionDb;
    /** 执行路由归属：来源类型。 */
    sourceType: string;
    /** 执行路由归属：来源 ID。 */
    sourceId: string;
    /** 执行动作。 */
    action: ExecutionAction;
    /** 写入目标。 */
    target: PipelineTarget;
    /** 业务意图。 */
    intent: PipelineIntent;
    /** 授权判定输入（服务端事实）。 */
    context: ExecutionContext;
    /** 执行者（共用操作的所有者）。 */
    owner: string;
    requestId?: string | null;
    actor?: string | null;
    /** 租约时长（秒）。 */
    leaseSeconds?: number;
    /** 预演：只给出影响、预算与阻断原因，不写任何数据。 */
    dryRun?: boolean;
    /** 尝试来源类型（旧队列映射）。 */
    attemptSourceType?: string | null;
    /** 尝试来源任务 ID（旧队列映射）。 */
    attemptTaskId?: string | null;
    /** 远端写入回调：由调用方注入，流水线自身不发起网络请求。 */
    write: (context: PipelineWriteContext) => Promise<ProviderOutcome>;
    /** 独立核验回调：只读回读远端实际状态。 */
    verify?: ((context: PipelineVerifyContext) => Promise<VerificationOutcome>) | null;
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

function requireText(value: unknown, field: string, maxLength = 500): string {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
        throw new DistributionExecutionError(`${field} 无效`, 400, 'INVALID_INPUT');
    }
    return value.trim();
}

function safeRecord(value: unknown): Record<string, unknown> | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    return redactRestricted(value) as Record<string, unknown>;
}

/** 脱敏后的对象引用摘要：分享用途的对象引用不进入明文日志与审计。 */
export function digestObjectRefs(refs: readonly string[]): string {
    const normalized = [...refs].map(ref => String(ref).trim()).filter(Boolean).sort();
    return sha256Digest(normalized.join('\u001f'));
}

/** 目标目录拼接：与分发 worker 的落盘目录规则保持一致。 */
export function joinTargetFolder(base: string, relativePath: string): string {
    const segments = relativePath.normalize('NFC').split('/');
    segments.pop();
    return segments.length ? `${base === '/' ? '' : base}/${segments.join('/')}` : base;
}

/** 读取共用操作的状态与最后错误码（幂等分支需要区分“终态失败”与“可按原键重发”）。 */
async function readOperationState(db: ExecutionDb, operationId: string): Promise<{ state: OperationState; lastErrorCode: string | null }> {
    const client = db as PoolClient;
    const result = await client.query<{ state: string; last_error_code: string | null }>(
        `SELECT state, last_error_code FROM ${OPERATION_TABLE} WHERE id = $1`, [operationId]);
    const row = result.rows[0];
    if (!row) throw new DistributionExecutionError('共用操作不存在', 404, 'OPERATION_NOT_FOUND');
    return { state: String(row.state) as OperationState, lastErrorCode: row.last_error_code ?? null };
}

/**
 * 按原键重新开放一次已证明“未写入远端”的失败操作（网盘契约 §3 故障窗口表）。
 *
 * 只有提供方明确拒绝且已证明未写入（`PROVIDER_REJECTED_RETRYABLE`）才允许同键重发；
 * 其他终态失败保持终态，等待人工处置。
 */
async function reopenForResend(db: ExecutionDb, operationId: string): Promise<boolean> {
    const run = async (client: PoolClient): Promise<boolean> => {
        try {
            const updated = await client.query(
                `UPDATE ${OPERATION_TABLE} SET state = 'reserved', lease_token = NULL, lease_expires_at = NULL,
                    updated_at = now()
                 WHERE id = $1 AND state = 'failed' AND last_error_code = $2
                 RETURNING id`,
                [operationId, RESENDABLE_ERROR_CODE]);
            return updated.rowCount === 1;
        } catch (error) {
            if ((error as { code?: string })?.code === '23505') return false;
            throw error;
        }
    };
    // pg 的 PoolClient 也有 connect()，只能用 release() 区分：事务客户端有 release()，连接池没有。
    const candidate = db as unknown as { connect?: unknown; release?: unknown };
    if (typeof candidate.connect === 'function' && typeof candidate.release !== 'function') {
        return transaction(db as Pool, run);
    }
    return run(db as PoolClient);
}

/** 本次尝试的序号：同一执行代次内递增。 */
async function nextAttemptNo(db: ExecutionDb, operationId: string, executionGeneration: number): Promise<number> {
    const client = db as PoolClient;
    const result = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM ${ATTEMPT_TABLE}
         WHERE operation_id = $1 AND execution_generation = $2`, [operationId, executionGeneration]);
    return Number(result.rows[0]?.count ?? 0) + 1;
}

// ---------------------------------------------------------------------------
// 流水线
// ---------------------------------------------------------------------------

/**
 * 执行一次受控远端写入（网盘契约 §3）。
 *
 * 事务顺序固定：创建意图 → 领取 → 发送前复核 → 远端写入 → 保存结果 →（未知则标记未知）
 * → 独立核验 → 确认。
 *
 * - 重放（相同业务键与摘要）返回原收据，不产生第二次远端写入；
 * - 相同业务键但载荷不同抛 `409 OPERATION_CONFLICT`；
 * - 同一效果键存在未决写入时拒绝领取与写入；
 * - 缺少独立核验回调时不允许确认（`VERIFICATION_REQUIRED`）；
 * - 核验不通过时不确认，按未知结果分类并阻塞。
 */
export async function runExecutionPipeline(input: PipelineInput): Promise<PipelineOutcome> {
    const db = input.db;
    const owner = requireText(input?.owner, '执行者', 200);
    const sourceType = requireText(input?.sourceType, '来源类型', 64);
    const sourceId = requireText(input?.sourceId, '来源 ID', 64);
    const target = input?.target;
    if (!target) throw new DistributionExecutionError('写入目标无效', 400, 'INVALID_INPUT');
    const action = input.action;
    if (!EXECUTION_ACTIONS.includes(action)) throw new DistributionExecutionError('执行动作无效', 400, 'INVALID_INPUT');
    const effectKind: EffectKeyKind = target.effectKind ?? (target.objectRef ? 'share' : 'copy');
    const effect = computeEffectKey({
        kind: effectKind,
        provider: target.provider,
        accountId: target.accountId,
        targetPath: target.targetPath ?? null,
        objectRef: target.objectRef ?? null,
        sharePurpose: target.sharePurpose ?? null,
    });

    const intent: OperationIntent = {
        effectKind,
        provider: target.provider,
        accountId: target.accountId,
        targetPath: target.targetPath ?? null,
        objectRef: target.objectRef ?? null,
        sharePurpose: target.sharePurpose ?? null,
        manifestFingerprint: input.intent?.manifestFingerprint ?? null,
        targetContentVersion: input.intent?.targetContentVersion ?? null,
        shareAudience: input.intent?.shareAudience ?? null,
        shareExpiresAt: input.intent?.shareExpiresAt ?? null,
        authorizationScope: input.intent?.authorizationScope ?? null,
        rebuildGeneration: input.intent?.rebuildGeneration ?? null,
        targetId: target.targetId ?? null,
        deliverySelection: input.intent?.deliverySelection ?? null,
        budget: input.intent?.budget ?? null,
    };

    // 1) 创建意图。
    const reserved = await reserveOperation(db, {
        sourceType,
        sourceId,
        action,
        context: input.context,
        intent,
        owner,
        requestId: input.requestId ?? null,
        actor: input.actor ?? null,
        dryRun: input.dryRun === true,
    });
    if (reserved.dryRun) {
        return {
            kind: 'dry-run',
            operationId: null,
            operationKey: reserved.impact.operationKey,
            effectKey: reserved.impact.effectKey,
            state: null,
            reasonCode: reserved.decision.decision === 'allow' ? 'DRY_RUN_ALLOWED' : `DRY_RUN_${reserved.decision.decision.toUpperCase()}`,
            receipt: null,
            providerTaskId: null,
            verification: null,
            lateEvidence: false,
            preview: {
                decision: reserved.decision,
                impact: reserved.impact,
                budget: reserved.budget,
                blockingReasons: reserved.blockingReasons,
                routeState: reserved.routeState,
                routeGeneration: reserved.routeGeneration,
            },
        };
    }

    // 1b) 幂等命中：重放不得产生第二次远端写入。
    if (reserved.idempotent) {
        if (reserved.state === 'confirmed') {
            return {
                kind: 'reused', operationId: reserved.operationId, operationKey: reserved.operationKey,
                effectKey: reserved.effectKey, state: reserved.state, reasonCode: 'OPERATION_ALREADY_CONFIRMED',
                receipt: null, providerTaskId: null, verification: null, lateEvidence: false,
            };
        }
        if (reserved.state === 'reserved') {
            // 预约已存在但尚未领取：继续走领取与发送前复核。
        } else if (reserved.state === 'failed' || reserved.state === 'cancelled') {
            const existing = await readOperationState(db, reserved.operationId);
            if (existing.state === 'failed' && existing.lastErrorCode === RESENDABLE_ERROR_CODE
                && await reopenForResend(db, reserved.operationId)) {
                // 已证明未写入远端：允许按原键重发。
            } else {
                return {
                    kind: 'reused', operationId: reserved.operationId, operationKey: reserved.operationKey,
                    effectKey: reserved.effectKey, state: existing.state, reasonCode: 'OPERATION_TERMINAL',
                    receipt: null, providerTaskId: null, verification: null, lateEvidence: false,
                };
            }
        } else {
            throw new DistributionExecutionError('同一远端写入存在未完成操作', 409, 'OPERATION_CONFLICT', {
                reason: 'EFFECT_KEY_BLOCKED',
                operationId: reserved.operationId,
                state: reserved.state,
            });
        }
    }

    // 2) 阻塞检查：同一效果键上存在其他未决写入时不得发起新的远端写入。
    //    （同一效果键在未决状态下最多一条，这是数据库部分唯一约束保证的。）
    const blocking = await hasBlockingOperation(db, { effectKey: reserved.effectKey });
    if (blocking && blocking.operationId !== reserved.operationId) {
        throw new DistributionExecutionError('同一远端写入存在未完成操作', 409, 'OPERATION_CONFLICT', {
            reason: 'EFFECT_KEY_BLOCKED',
            operationId: blocking.operationId,
            state: blocking.state,
        });
    }

    // 3) 领取：分配执行代次与租约。
    const leaseSeconds = Math.max(5, Math.min(3600, input.leaseSeconds ?? 120));
    const claimed = await claimOperation(db, {
        operationId: reserved.operationId,
        owner,
        leaseSeconds,
    });
    const executionGeneration = claimed.executionGeneration;
    const leaseToken = claimed.leaseToken;
    if (!leaseToken) throw new DistributionExecutionError('领取未返回租约令牌', 500, 'LEASE_TOKEN_MISSING');

    // 4) 发送前复核：写入尝试行后才能发起远端请求。
    const attemptNo = await nextAttemptNo(db, reserved.operationId, executionGeneration);
    const requestDigest = sha256Digest([
        reserved.operationKey, action, effect.parts.targetPath ?? '', effect.parts.objectRef ?? '',
        String(attemptNo), String(executionGeneration),
    ].join('\u001f'));
    await markSending(db, {
        operationId: reserved.operationId,
        executionGeneration,
        leaseToken,
        attemptNo,
        requestDigest,
        decision: reserved.decision,
        route: { sourceType, sourceId, action },
        attemptSourceType: input.attemptSourceType ?? 'resource_distribution',
        attemptTaskId: input.attemptTaskId ?? null,
    });

    const writeContext: PipelineWriteContext = {
        operationId: reserved.operationId,
        operationKey: reserved.operationKey,
        effectKey: reserved.effectKey,
        executionGeneration,
        leaseToken,
        attemptNo,
        requestId: requireText(input.requestId ?? randomUUID(), '请求 ID', 64),
        providerOperationId: reserved.operationId,
        target,
    };

    // 5) 远端写入：由调用方注入的回调执行，流水线自身不发起网络请求。
    //    写入可能超过租约时长，因此写入期间周期性续租；
    //    续租失败（租约丢失或过期）一律按「结果不可信」处理，不得当成远端失败重发。
    let leaseLost = false;
    const renewTimer = setInterval(() => {
        void renewOperationLease(db, {
            operationId: reserved.operationId,
            leaseToken,
            executionGeneration,
            leaseSeconds,
        }).catch(error => {
            const code = error instanceof DistributionExecutionError ? error.code : 'LEASE_RENEW_FAILED';
            if (code === 'LEASE_LOST' || code === 'LEASE_EXPIRED') {
                leaseLost = true;
                console.warn('执行租约续租失败，远端写入结果按不可信处理:', code);
            } else {
                console.warn('执行租约续租失败:', code);
            }
        });
    }, Math.max(1_000, Math.floor((leaseSeconds * 1000) / 3)));
    renewTimer.unref?.();
    let outcome: ProviderOutcome;
    try {
        outcome = await input.write(writeContext);
    } catch (error) {
        outcome = {
            kind: 'unknown',
            reason: error instanceof Error ? error.message : String(error),
        };
    } finally {
        clearInterval(renewTimer);
    }
    if (leaseLost) {
        // 租约已丢失：远端可能已经写入，但本执行者已不再持有租约，
        // 结果一律记为未知并交给对账，绝不按失败重发。
        outcome = { kind: 'unknown', reason: '执行租约已丢失，远端写入结果不可信，必须先对账' };
    }

    // 6) 保存结果：按令牌、代次与期限条件保存；过期 Worker 只追加迟到证据。
    if (outcome.kind === 'failed') {
        const classification = classifyUnknownOutcome({
            recordedState: 'sending',
            markedSending: true,
            providerRejected: outcome.providerRejected === true,
            nonExecutionProven: outcome.nonExecutionProven === true,
            retryable: outcome.retryable === true,
        });
        const saved = await recordAttemptResult(db, {
            operationId: reserved.operationId,
            executionGeneration,
            leaseToken,
            attemptNo,
            outcome: classification.state === 'failed' ? 'failed' : 'unknown',
            errorCode: classification.reasonCode,
            error: outcome.error ?? classification.detail,
            // 尝试表的摘要列为非空对象：始终给出去敏后的空对象，避免写入 NULL。
            responseSummary: safeRecord(outcome.responseSummary) ?? {},
            remoteRef: {},
            verification: {},
        });
        if (classification.state === 'failed') {
            return {
                kind: 'failed', operationId: reserved.operationId, operationKey: reserved.operationKey,
                effectKey: reserved.effectKey, state: saved.operation.state, reasonCode: classification.reasonCode,
                receipt: null, providerTaskId: null, verification: null, lateEvidence: saved.lateEvidence,
            };
        }
        const unknown = await markUnknown(db, {
            operationId: reserved.operationId,
            reason: outcome.error ?? classification.detail,
            evidenceRef: safeRecord(outcome.responseSummary),
            requestId: input.requestId ?? null,
        });
        return {
            kind: 'unknown', operationId: reserved.operationId, operationKey: reserved.operationKey,
            effectKey: reserved.effectKey, state: unknown.state, reasonCode: classification.reasonCode,
            receipt: null, providerTaskId: null, verification: null, lateEvidence: saved.lateEvidence,
        };
    }

    if (outcome.kind === 'unknown') {
        const saved = await recordAttemptResult(db, {
            operationId: reserved.operationId,
            executionGeneration,
            leaseToken,
            attemptNo,
            outcome: 'unknown',
            providerTaskId: outcome.providerTaskId ?? null,
            errorCode: 'UNKNOWN_REMOTE_STATE',
            error: outcome.reason,
            responseSummary: safeRecord(outcome.responseSummary) ?? {},
            remoteRef: {},
            verification: {},
        });
        const unknown = await markUnknown(db, {
            operationId: reserved.operationId,
            reason: outcome.reason,
            evidenceRef: safeRecord(outcome.evidenceRef ?? outcome.responseSummary),
            requestId: input.requestId ?? null,
        });
        return {
            kind: 'unknown', operationId: reserved.operationId, operationKey: reserved.operationKey,
            effectKey: reserved.effectKey, state: unknown.state, reasonCode: 'UNKNOWN_REMOTE_STATE',
            receipt: null, providerTaskId: outcome.providerTaskId ?? null, verification: null, lateEvidence: saved.lateEvidence,
        };
    }

    if (outcome.kind === 'accepted') {
        // 提供方已受理：记录任务 ID 并保持 sending，只允许只读轮询（网盘契约 §3.4）。
        await recordAttemptResult(db, {
            operationId: reserved.operationId,
            executionGeneration,
            leaseToken,
            attemptNo,
            outcome: null,
            receiptRef: safeRecord(outcome.receipt),
            providerTaskId: outcome.providerTaskId,
            responseSummary: safeRecord(outcome.responseSummary) ?? {},
            remoteRef: {},
            verification: {},
        });
        return {
            kind: 'accepted', operationId: reserved.operationId, operationKey: reserved.operationKey,
            effectKey: reserved.effectKey, state: 'sending', reasonCode: 'PROVIDER_ACCEPTED',
            receipt: safeRecord(outcome.receipt), providerTaskId: outcome.providerTaskId,
            verification: null, lateEvidence: false,
        };
    }

    const receipt = safeRecord(outcome.receipt);
    const remoteRef = safeRecord(outcome.remoteRef);
    const saved = await recordAttemptResult(db, {
        operationId: reserved.operationId,
        executionGeneration,
        leaseToken,
        attemptNo,
        outcome: null,
        receiptRef: receipt,
        providerTaskId: outcome.providerTaskId ?? null,
        responseSummary: safeRecord(outcome.responseSummary) ?? {},
        remoteRef: remoteRef ?? {},
        verification: {},
    });

    // 7) 独立核验：缺核验证据不得确认。
    if (!input.verify) {
        throw new DistributionExecutionError('确认操作必须提供独立核验记录', 400, 'VERIFICATION_REQUIRED');
    }
    const verification = await input.verify({ ...writeContext, receipt, remoteRef });
    const verifySaved = await recordAttemptResult(db, {
        operationId: reserved.operationId,
        executionGeneration,
        leaseToken,
        attemptNo,
        outcome: null,
        receiptRef: receipt,
        providerTaskId: outcome.providerTaskId ?? null,
        responseSummary: safeRecord(outcome.responseSummary) ?? {},
        remoteRef: remoteRef ?? {},
        verification: safeRecord(verification.summary) ?? {},
    });
    if (verifySaved.lateEvidence) {
        // 过期 Worker：只追加迟到证据，不推进目标，也不确认（网盘契约 §3.4）。
        return {
            kind: 'unknown', operationId: reserved.operationId, operationKey: reserved.operationKey,
            effectKey: reserved.effectKey, state: verifySaved.operation.state, reasonCode: 'LATE_EVIDENCE_ONLY',
            receipt, providerTaskId: outcome.providerTaskId ?? null, verification, lateEvidence: true,
        };
    }

    if (verification.state !== 'verified') {
        const classification = classifyUnknownOutcome({ recordedState: 'sending', markedSending: true });
        const unknown = await markUnknown(db, {
            operationId: reserved.operationId,
            reason: verification.reasonCode,
            evidenceRef: safeRecord(verification.summary),
            requestId: input.requestId ?? null,
        });
        return {
            kind: 'verification-failed', operationId: reserved.operationId, operationKey: reserved.operationKey,
            effectKey: reserved.effectKey, state: unknown.state,
            reasonCode: verification.reasonCode === 'VERIFICATION_UNAVAILABLE' ? verification.reasonCode : classification.reasonCode,
            receipt, providerTaskId: outcome.providerTaskId ?? null, verification, lateEvidence: saved.lateEvidence,
        };
    }

    const confirmed = await confirmOperation(db, {
        operationId: reserved.operationId,
        receiptRef: receipt,
        verifiedAt: verification.verifiedAt,
        verification: safeRecord(verification.summary),
        requestId: input.requestId ?? null,
    });
    return {
        kind: 'confirmed', operationId: confirmed.id, operationKey: confirmed.operationKey,
        effectKey: confirmed.effectKey, state: confirmed.state, reasonCode: 'VERIFIED',
        receipt, providerTaskId: outcome.providerTaskId ?? null, verification, lateEvidence: saved.lateEvidence,
    };
}

// ---------------------------------------------------------------------------
// 服务端判定输入装配
// ---------------------------------------------------------------------------

/** 分发链路的判定输入参数。 */
export interface DistributionExecutionContextInput {
    /** 数据库句柄。 */
    db: ExecutionDb;
    /** 分发目标 ID。 */
    targetId: string;
    /** 存储账号 UUID。 */
    accountId: string;
    /** 提供方。 */
    provider: string;
    /** 规范化目标路径。 */
    targetPath: string;
    /** 执行身份（服务端事实，客户端声明一律不参与）。 */
    actor?: { identity: string; role: string } | null;
    /** 覆盖允许的目标根目录（缺省从策略范围推导）。 */
    allowedTargetRoots?: readonly string[] | null;
    /** 覆盖试点限制（缺省从来源配置推导）。 */
    pilot?: ExecutionPilotLimits | null;
}

interface DistributionFacts {
    candidate_id: string;
    source_id: string;
    candidate_status: string;
    resource_type: string;
    review_version: string;
    asset_set_id: string;
    content_fingerprint: string;
    edition_id: string;
    master_id: string;
    file_count: string;
    total_bytes: string;
}

/**
 * 装配分发链路的授权判定输入（网盘契约 §1.1）。
 *
 * 只读取服务端事实：候选、来源修订、交付选择、资产集与主档、策略修订、门禁与下架请求。
 * 客户端提交的账号归属、权限布尔值与路径永不参与放行（此处也不接受这些字段）。
 */
export async function buildDistributionExecutionContext(
    input: DistributionExecutionContextInput,
): Promise<ExecutionContext> {
    const client = input.db as PoolClient;
    const facts = await client.query<DistributionFacts>(
        `SELECT candidate.id AS candidate_id, candidate.source_id, candidate.status AS candidate_status,
            candidate.resource_type, candidate.review_version,
            aset.id AS asset_set_id, aset.content_fingerprint, aset.edition_id, edition.master_id,
            (SELECT count(*)::text FROM resource_assets asset WHERE asset.asset_set_id = aset.id) AS file_count,
            (SELECT coalesce(sum(asset.size_bytes), 0)::text FROM resource_assets asset WHERE asset.asset_set_id = aset.id) AS total_bytes
         FROM resource_distribution_targets target
         JOIN resource_distribution_plans plan ON plan.id = target.plan_id
         JOIN resource_candidates candidate ON candidate.id = plan.candidate_id
         JOIN resource_asset_sets aset ON aset.id = plan.asset_set_id
         JOIN resource_editions edition ON edition.id = aset.edition_id
         WHERE target.id = $1`, [input.targetId]);
    const row = facts.rows[0];
    if (!row) throw new DistributionExecutionError('业务目标不存在', 404, 'TARGET_NOT_FOUND', { targetId: input.targetId });

    const sourceRevision = await client.query<{ id: string }>(
        `SELECT id FROM resource_source_revisions WHERE candidate_id = $1 ORDER BY revision DESC LIMIT 1`,
        [row.candidate_id]);
    const selection = await client.query<{ site_key: string; version: string; manifest_digest: string }>(
        `SELECT site_key, version, manifest_digest FROM resource_delivery_selections
         WHERE asset_set_id = $1 ORDER BY version DESC LIMIT 1`, [row.asset_set_id]);
    const policies = await client.query<{
        id: string; revision: number; scope: Record<string, unknown>; actions: Record<string, string>;
        rights_evidence: Record<string, unknown> | null;
    }>(
        `SELECT id, revision, scope, actions, rights_evidence FROM resource_source_policy_revisions
         WHERE source_id = $1 ORDER BY revision DESC`, [row.source_id]);
    const gates = await client.query<{ scope_key: string; mode: string }>(
        `SELECT head.scope_key, event.mode FROM resource_automation_gate_heads head
         JOIN resource_automation_gate_events event
           ON event.scope_key = head.scope_key AND event.gate_version = head.gate_version
         WHERE head.scope_key = ANY($1::text[])`,
        [['global', 'site:default', `source:${row.source_id}`]]);
    const takedowns = await client.query<{ state: string }>(
        `SELECT state FROM resource_takedown_requests
         WHERE scope_type = 'candidate' AND scope_id = $1 AND state NOT IN ('rejected', 'closed')`,
        [row.candidate_id]);
    // P0-02：冻结的权威事实来自 `resource_freeze_records`（只有 state='frozen' 生效）。
    const freezes = await client.query<{ scope_type: string; scope_id: string }>(
        `SELECT scope_type, scope_id FROM resource_freeze_records
         WHERE state = 'frozen'
           AND ((scope_type = 'candidate' AND scope_id = $1)
             OR (scope_type = 'master' AND scope_id = $2)
             OR (scope_type = 'edition' AND scope_id = $3)
             OR (scope_type = 'source' AND scope_id = $4)
             OR (scope_type = 'asset_set' AND scope_id = $5))`,
        [row.candidate_id, row.master_id, row.edition_id, row.source_id, row.asset_set_id]);
    const source = await client.query<{ config: Record<string, unknown> }>(
        'SELECT config FROM resource_sources WHERE id = $1', [row.source_id]);

    const policyRevisions: ExecutionPolicyRevision[] = policies.rows.map(policy => ({
        id: policy.id,
        revision: policy.revision,
        scope: policy.scope ?? {},
        actions: policy.actions ?? {},
        rightsEvidence: policy.rights_evidence ?? null,
    }));
    const scope = policyRevisions[0]?.scope ?? {};
    const configuredRoots = scope.allowedTargetRoots ?? scope.targetRoots;
    const roots = input.allowedTargetRoots?.length
        ? [...input.allowedTargetRoots]
        : Array.isArray(configuredRoots) && configuredRoots.length
            ? configuredRoots.map(String)
            : [input.targetPath];
    const pilot = input.pilot ?? readPilot(source.rows[0]?.config ?? {});
    const selectionRow = selection.rows[0] ?? null;

    return {
        now: new Date().toISOString(),
        actor: input.actor ?? { identity: 'service:distribution-worker', role: 'operator' },
        sourceId: row.source_id,
        siteKey: selectionRow?.site_key ?? 'default',
        provider: input.provider,
        accountId: input.accountId,
        allowedTargetRoots: roots,
        pilot,
        policyRevisions,
        evidence: {
            candidateId: row.candidate_id,
            candidateApproved: row.candidate_status === 'approved',
            candidateResourceType: row.resource_type,
            reviewVersion: Number(row.review_version),
            sourceRevision: sourceRevision.rows[0]?.id ?? null,
            latestParseState: sourceRevision.rows[0] ? 'parsed' : null,
            masterId: row.master_id,
            editionId: row.edition_id,
            assetSetId: row.asset_set_id,
            manifestFingerprint: row.content_fingerprint,
            deliverySelectionVersion: selectionRow ? Number(selectionRow.version) : null,
            routeGeneration: null,
            targetId: input.targetId,
            targetPath: input.targetPath,
            estimatedFileCount: Number(row.file_count),
            estimatedBytes: Number(row.total_bytes),
        },
        blocking: {
            paused: gates.rows.some(gate => gate.mode === 'paused'),
            complaint: takedowns.rows.some(item => item.state === 'open'),
            frozen: freezes.rows.length > 0,
            manualTakedown: takedowns.rows.some(item => item.state === 'taken_down'),
        },
    };
}

/** 试点限制：缺省取来源配置 `pilot`，未配置时不额外限制。 */
function readPilot(config: Record<string, unknown>): ExecutionPilotLimits | null {
    const pilot = config?.pilot;
    if (!pilot || typeof pilot !== 'object') return null;
    const source = pilot as Record<string, unknown>;
    return {
        enabled: source.enabled === true,
        maxFiles: typeof source.maxFiles === 'number' ? source.maxFiles : null,
        maxBytes: typeof source.maxBytes === 'number' ? source.maxBytes : null,
    };
}

// ---------------------------------------------------------------------------
// 存量任务接管
// ---------------------------------------------------------------------------

/** 存量任务接管结果。 */
export interface LegacyAdoptionReport {
    taskId: string;
    mapped: boolean;
    operationId: string | null;
    operationKey: string | null;
    effectKey: string | null;
    state: OperationState | null;
    reasonCodes: string[];
    legacyTaskState: string | null;
}

/** 存量接管参数。 */
export interface LegacyAdoptionOptions {
    /** 单次扫描上限。 */
    limit?: number;
    actor?: string | null;
    requestId?: string | null;
}

/**
 * 存量任务接管（网盘契约 §4）。
 *
 * 用 `mapLegacyTaskToOperation` 为已有 `transfer_tasks` 建立共用操作映射；映射写入与旧任务
 * 失去执行资格在同一事务完成，旧行保留。缺少清单或账号映射时记录阻塞原因，**不得猜测成功**。
 *
 * 仍在排队或持有有效租约的旧任务不参与接管：它们的归属必须由人工决定，接管会取消旧任务。
 */
export async function adoptLegacyDistributionTasks(
    db: ExecutionDb,
    options: LegacyAdoptionOptions = {},
): Promise<LegacyAdoptionReport[]> {
    const client = db as PoolClient;
    const limit = options.limit ?? 100;
    const tasks = await client.query<{ id: string; status: string; lease_expires_at: Date | string | null }>(
        `SELECT task.id, task.status, task.lease_expires_at FROM transfer_tasks task
         WHERE task.source_type = 'resource_distribution'
           AND task.id NOT LIKE 'resource-operation:%'
           AND NOT EXISTS (SELECT 1 FROM resource_operation_attempts attempt
                            WHERE attempt.source_type = 'resource_distribution' AND attempt.task_id = task.id)
         ORDER BY task.created_at LIMIT $1`, [limit]);
    const reports: LegacyAdoptionReport[] = [];
    for (const task of tasks.rows) {
        const lease = task.lease_expires_at ? new Date(task.lease_expires_at).getTime() : 0;
        const inFlight = task.status === 'running' && lease > Date.now();
        if (inFlight || task.status === 'pending') {
            reports.push({
                taskId: task.id, mapped: false, operationId: null, operationKey: null, effectKey: null, state: null,
                reasonCodes: [inFlight ? 'LEGACY_TASK_IN_FLIGHT' : 'LEGACY_TASK_PENDING_REVIEW'],
                legacyTaskState: task.status,
            });
            continue;
        }
        const mapping = await mapLegacyTaskToOperation(db, {
            sourceType: 'resource_distribution',
            taskId: task.id,
            actor: options.actor ?? null,
            requestId: options.requestId ?? null,
        }).catch((error: unknown) => {
            // 映射被数据库约束拒绝时不得猜测成功：记录阻塞原因，交人工处置。
            const code = (error as { code?: string })?.code ?? 'LEGACY_MAPPING_FAILED';
            const constraint = (error as { constraint?: string })?.constraint ?? null;
            return {
                mapped: false,
                operationId: null,
                operationKey: null,
                effectKey: null,
                state: null,
                reasonCodes: [constraint ? `LEGACY_MAPPING_REJECTED:${constraint}` : `LEGACY_MAPPING_REJECTED:${code}`],
                blockedScope: null,
                legacyTaskState: task.status,
            };
        });
        reports.push({
            taskId: task.id,
            mapped: mapping.mapped,
            operationId: mapping.operationId,
            operationKey: mapping.operationKey,
            effectKey: mapping.effectKey,
            state: mapping.state,
            reasonCodes: mapping.reasonCodes,
            legacyTaskState: mapping.legacyTaskState,
        });
    }
    return reports;
}

// ---------------------------------------------------------------------------
// 独立核验
// ---------------------------------------------------------------------------

/** 只读核验所需的提供方能力（全部为只读查询）。 */
export interface ReadOnlyPanProvider {
    listTargetFiles(input: TargetFileQuery): Promise<ProviderFile[]>;
    verifyTarget(input: VerifyTargetInput): Promise<VerificationResult>;
    checkShare?(input: CheckShareInput): Promise<ShareHealth>;
}

/** 期望的远端文件。 */
export interface VerificationExpectation {
    /** 远端文件名（目标目录下的名字）。 */
    name: string;
    /** 期望大小（字节）。 */
    sizeBytes: number;
    /** 可取得的哈希（提供方支持时比对）。 */
    sha256?: string | null;
    /** 已核验的远端对象 ID（可选；提供时会逐项回读）。 */
    itemId?: string | null;
    /** 该文件所在的目标目录（缺省用输入目录）。 */
    targetFolder?: string | null;
}

/** 独立核验输入。 */
export interface VerifyExternalWriteInput {
    /** 提供方的只读能力。 */
    provider: ReadOnlyPanProvider;
    /** 只读请求参数（账号引用、请求 ID、超时与信号）。 */
    request: { accountRef: string; requestId: string; signal: AbortSignal; timeoutMs: number };
    /** 目标根目录。 */
    targetFolder: string;
    /** 期望清单。 */
    expected: readonly VerificationExpectation[];
    /** 分享核验（可选）：分享必须可用且指向期望对象。 */
    share?: { shareId?: string | null; operationId?: string | null } | null;
}

interface FileComparison {
    matched: number;
    missing: string[];
    sizeMismatch: string[];
    hashMismatch: string[];
    unexpected: string[];
}

/**
 * 回读失败的可判定性。
 *
 * - 对象不存在或内容不符 → 目标与清单不一致（`mismatch`）；
 * - 其余（限流、超时、不可用、无权限）→ 无法证明（`unavailable`），不得当作成功。
 */
function verificationErrorState(error: unknown): 'mismatch' | 'unavailable' {
    if (error instanceof PanError) {
        if (['TARGET_NOT_FOUND', 'SOURCE_NOT_FOUND', 'HASH_MISMATCH', 'SHARE_INVALID'].includes(error.code)) return 'mismatch';
        return 'unavailable';
    }
    return 'unavailable';
}

/**
 * 独立核验（网盘契约 §3 第 5 步）。
 *
 * 只用提供方的**只读**能力重新回读远端实际状态：目标路径是否存在、文件数与名称是否匹配、
 * 逐项大小与可取得的哈希是否一致、分享是否可用。核验不复用写入响应的内存状态。
 *
 * - 一致 → `verified`；
 * - 不一致 → `mismatch`（不得确认，调用方按未知结果处理）；
 * - 无法证明 → `unavailable`（转人工，不得当作成功）。
 */
export async function verifyExternalWrite(input: VerifyExternalWriteInput): Promise<VerificationOutcome> {
    const request = input.request;
    const expected = input.expected ?? [];
    const verifiedAt = new Date().toISOString();
    const comparison: FileComparison = { matched: 0, missing: [], sizeMismatch: [], hashMismatch: [], unexpected: [] };

    // 按目标目录分组回读：不同目录下的文件不能互相顶替。
    const folders = new Map<string, VerificationExpectation[]>();
    for (const item of expected) {
        const folder = item.targetFolder ?? input.targetFolder;
        const list = folders.get(folder) ?? [];
        list.push(item);
        folders.set(folder, list);
    }

    for (const [folder, items] of folders) {
        let listing: ProviderFile[];
        try {
            listing = await input.provider.listTargetFiles({ ...request, targetFolder: folder });
        } catch (error) {
            return {
                state: 'unavailable',
                reasonCode: 'VERIFICATION_UNAVAILABLE',
                verifiedAt,
                summary: {
                    targetFolder: folder,
                    errorCode: error instanceof Error ? error.name : 'PROVIDER_UNAVAILABLE',
                    expectedFiles: items.length,
                },
            };
        }
        const byName = new Map(listing.map(file => [file.name, file]));
        for (const item of items) {
            const found = byName.get(item.name);
            if (!found) {
                comparison.missing.push(item.name);
                continue;
            }
            if (found.sizeBytes !== item.sizeBytes) {
                comparison.sizeMismatch.push(item.name);
                continue;
            }
            if (item.sha256 && found.providerHash && found.providerHash !== item.sha256) {
                comparison.hashMismatch.push(item.name);
                continue;
            }
            comparison.matched += 1;
        }
        const expectedNames = new Set(items.map(item => item.name));
        for (const file of listing) {
            if (!expectedNames.has(file.name)) comparison.unexpected.push(file.name);
        }
    }

    // 逐项回读：提供方支持按对象回读时，核对对象本身而不只是目录列表。
    for (const item of expected) {
        if (!item.itemId) continue;
        const folder = item.targetFolder ?? input.targetFolder;
        try {
            const verified = await input.provider.verifyTarget({
                ...request,
                targetFolder: folder,
                itemId: item.itemId,
                name: item.name,
                sizeBytes: item.sizeBytes,
                sha256: item.sha256 ?? undefined,
            });
            if (verified.file.itemId !== item.itemId || verified.file.isDirectory
                || verified.file.sizeBytes !== item.sizeBytes || verified.file.name !== item.name) {
                if (!comparison.sizeMismatch.includes(item.name)) comparison.sizeMismatch.push(item.name);
                comparison.matched = Math.max(0, comparison.matched - 1);
            }
        } catch (error) {
            if (verificationErrorState(error) === 'mismatch') {
                if (!comparison.missing.includes(item.name)) comparison.missing.push(item.name);
                comparison.matched = Math.max(0, comparison.matched - 1);
                continue;
            }
            return {
                state: 'unavailable',
                reasonCode: 'VERIFICATION_UNAVAILABLE',
                verifiedAt,
                summary: {
                    targetFolder: folder,
                    errorCode: error instanceof Error ? error.name : 'PROVIDER_UNAVAILABLE',
                    expectedFiles: expected.length,
                },
            };
        }
    }

    // 分享可用性：分享必须仍然健康且指向期望对象。
    let shareState: string | null = null;
    if (input.share && input.provider.checkShare) {
        const lookup = input.share.shareId
            ? { ...request, shareId: input.share.shareId }
            : { ...request, operationId: requireText(input.share.operationId, '分享操作 ID', 128) };
        try {
            const health = await input.provider.checkShare(lookup);
            shareState = health.state;
            if (health.state !== 'HEALTHY') {
                return {
                    state: 'mismatch',
                    reasonCode: 'SHARE_NOT_HEALTHY',
                    verifiedAt,
                    summary: { shareState: health.state, matchedFiles: comparison.matched, expectedFiles: expected.length },
                };
            }
            if (input.share.shareId && health.receipt.shareId !== input.share.shareId) {
                return {
                    state: 'mismatch',
                    reasonCode: 'SHARE_RECEIPT_MISMATCH',
                    verifiedAt,
                    summary: { shareState: health.state, matchedFiles: comparison.matched, expectedFiles: expected.length },
                };
            }
        } catch (error) {
            return {
                state: 'unavailable',
                reasonCode: 'VERIFICATION_UNAVAILABLE',
                verifiedAt,
                summary: {
                    shareState: null,
                    errorCode: error instanceof Error ? error.name : 'PROVIDER_UNAVAILABLE',
                    expectedFiles: expected.length,
                },
            };
        }
    }

    const summary = {
        targetFolder: input.targetFolder,
        expectedFiles: expected.length,
        matchedFiles: comparison.matched,
        missingFiles: comparison.missing,
        sizeMismatches: comparison.sizeMismatch,
        hashMismatches: comparison.hashMismatch,
        unexpectedFiles: comparison.unexpected,
        shareState,
    };

    if (comparison.missing.length || comparison.sizeMismatch.length || comparison.hashMismatch.length
        || comparison.unexpected.length) {
        return { state: 'mismatch', reasonCode: 'VERIFICATION_MISMATCH', verifiedAt, summary };
    }
    if (comparison.matched !== expected.length) {
        return { state: 'mismatch', reasonCode: 'VERIFICATION_MISMATCH', verifiedAt, summary };
    }
    return { state: 'verified', reasonCode: 'VERIFIED', verifiedAt, summary };
}
