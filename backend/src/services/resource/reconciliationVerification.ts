import type { HaloPublicationClient } from './haloPublicationClient.js';

/**
 * 发布版本按整数比较（不做字典序比较，`"10"` 大于 `"9"`）。
 *
 * 本模块刻意不依赖绑定服务，避免与绑定服务形成循环依赖。
 */
function compareRevision(left: string, right: string): number {
    const a = BigInt(left.trim());
    const b = BigInt(right.trim());
    return a > b ? 1 : a < b ? -1 : 0;
}

/**
 * 对账核验上下文（发布契约 §6）。
 *
 * 由服务层从「阻塞行 + Outbox 事件 + 绑定行」读出后交给核验器；
 * 核验器只拿得到这些标识，不得自行猜测发布版本或凭据。
 */
export interface ReconciliationVerificationContext {
    /** 产生未知写入的 Outbox 事件 ID。 */
    outboxEventId: string;
    /** 发布绑定 ID；缺失时无法回读，必须判定为证据不足。 */
    bindingId: string | null;
    /** 站点标识。 */
    siteKey: string | null;
    /** 事件对应的发布版本。 */
    publishRevision: string | null;
    /** 事件操作类型（PUBLISH / UNPUBLISH / HIDE_SOURCE / DISABLE_DOWNLOAD / RESTORE 等）。 */
    operation: string | null;
    /** 事件载荷摘要；核验只用于比对，不得回显载荷原文。 */
    payloadDigest: string | null;
}

/**
 * 对账核验结论。
 *
 * - `conclusive=false`：证据不足（例如远端不可读、远端仍在处理中），必须保留阻塞；
 * - `conclusive=true` 且 `applied=true`：远端已应用该次写入，解除阻塞后可推进水位；
 * - `conclusive=true` 且 `applied=false`：远端确认未应用，解除阻塞后可重新提交。
 */
export interface ReconciliationVerification {
    /** 证据是否足以判定。 */
    conclusive: boolean;
    /** 远端是否已应用该次写入；证据不足时为 null。 */
    applied: boolean | null;
    /** 脱敏后的核验依据（远端版本、命令状态等），写入证据引用。 */
    detail: Record<string, unknown>;
    /** 证据不足或判定结论的原因码。 */
    reasonCode: string | null;
}

/** 核验器：由调用方注入真实核验实现（生产实现回读 Halo，测试实现注入假远端）。 */
export type ReconciliationVerifier = (
    context: ReconciliationVerificationContext,
) => Promise<ReconciliationVerification>;

/** 证据不足时的统一结论。 */
export function inconclusive(reasonCode: string, detail: Record<string, unknown> = {}): ReconciliationVerification {
    return { conclusive: false, applied: null, detail, reasonCode };
}

/**
 * 只收缩曝光的操作：紧急撤回 / 隐藏来源 / 关闭下载。
 *
 * 这些操作成功后的远端状态应当是「不可见或下载已关闭」；
 * 其余操作（发布 / 更新 / 恢复）成功后的远端状态应当是「可见」。
 */
const SHRINKING_OPERATIONS = new Set(['UNPUBLISH', 'HIDE_SOURCE', 'DISABLE_DOWNLOAD']);

/**
 * 判定远端曝光状态是否符合本次操作的预期。
 *
 * 缺证据不算符合：`visible` 为空时既不能算「已隐藏」也不能算「已可见」，
 * 必须有远端明确回报的状态才允许确认成功（P0-06）。
 */
function visibilitySatisfied(operation: string | null, view: { visible: string | null; downloadEnabled: boolean | null }): boolean {
    if (!operation) return false;
    const visible = view.visible ?? null;
    const downloadEnabled = view.downloadEnabled ?? null;
    if (SHRINKING_OPERATIONS.has(operation)) {
        // 收缩类：远端明确不可见，或下载入口已明确关闭，才算完成。
        const explicitlyHidden = typeof visible === 'string' && visible !== 'PUBLIC';
        const downloadClosed = downloadEnabled === false;
        return explicitlyHidden || downloadClosed;
    }
    // 常规发布：远端必须明确可见。
    return visible === 'PUBLIC';
}

/**
 * 判定远端已应用摘要是否与本次事件的载荷摘要一致。
 *
 * 远端不回报摘要时**不算通过**：没有证据不是好证据，
 * 只凭版本号就确认成功会把「摘要不同」的真实漂移掩盖掉（P0-06）。
 */
function digestSatisfied(context: ReconciliationVerificationContext, remoteDigest: string | null): boolean {
    if (!context.payloadDigest || !remoteDigest) return false;
    return context.payloadDigest === remoteDigest;
}

/**
 * 基于 Halo 绑定视图与命令视图的真实核验（发布契约 §6）。
 *
 * 判定顺序：
 * 1. 绑定视图的 `appliedRevision` 已不低于事件发布版本 → 远端版本达标；
 * 2. 摘要必须由远端回报且与事件载荷摘要一致 → 摘要达标；
 * 3. 远端实际曝光状态必须符合本次操作的预期 → 曝光状态达标；
 * 4. **版本、摘要、曝光状态三者全部符合**才允许判定「已应用」；
 *    任一要素缺失或不符一律证据不足（保留阻塞），不得只凭其中一项确认成功；
 * 5. 版本未达标时回读命令视图：
 *    - `applied` → 仍需三要素全部符合才确认成功；
 *    - `accepted` / `applying` → 远端仍在处理中，证据不足，保留阻塞；
 *    - `failed` / `blocked` → 远端确认未应用，可重新提交；
 *    - 远端明确没有该版本收据（404）→ 远端从未受理，判定未应用，可重新提交；
 * 6. 任何一次回读失败 → 证据不足，保留阻塞。
 *
 * 核验器绝不接受人工说明作为依据：无法回读就一定不解除。
 */
export async function verifyHaloReconciliationBlock(
    client: HaloPublicationClient,
    context: ReconciliationVerificationContext,
): Promise<ReconciliationVerification> {
    if (!context.bindingId) {
        return inconclusive('BINDING_UNKNOWN', { outboxEventId: context.outboxEventId });
    }
    if (!context.publishRevision) {
        return inconclusive('PUBLISH_REVISION_UNKNOWN', { outboxEventId: context.outboxEventId });
    }

    let view;
    try {
        view = await client.getBinding(context.bindingId);
    } catch {
        return inconclusive('READBACK_UNAVAILABLE', { outboxEventId: context.outboxEventId });
    }

    const remoteApplied = view.appliedRevision ?? null;
    const detail: Record<string, unknown> = {
        outboxEventId: context.outboxEventId,
        operation: context.operation,
        remoteAppliedRevision: remoteApplied,
        remotePublishRevision: view.publishRevision ?? null,
        remoteVersion: view.remoteVersion ?? null,
        remoteVisible: view.visible ?? null,
        remoteDownloadEnabled: view.downloadEnabled ?? null,
    };

    // 三要素：版本、摘要、实际曝光状态。缺任何一项都不允许确认成功。
    const versionSatisfied = remoteApplied !== null && compareRevision(remoteApplied, context.publishRevision) >= 0;
    const digestOk = digestSatisfied(context, view.appliedDigest ?? null);
    const visibilityOk = visibilitySatisfied(context.operation, view);
    detail.versionSatisfied = versionSatisfied;
    detail.digestSatisfied = digestOk;
    detail.visibilitySatisfied = visibilityOk;

    if (versionSatisfied) {
        if (!digestOk) {
            return inconclusive('REMOTE_DIGEST_UNVERIFIED', detail);
        }
        if (!visibilityOk) {
            return inconclusive('REMOTE_VISIBILITY_UNVERIFIED', detail);
        }
        return { conclusive: true, applied: true, detail, reasonCode: 'REMOTE_APPLIED' };
    }

    let commandStatus: string | null = null;
    try {
        const command = await client.getCommand(context.bindingId, context.publishRevision);
        commandStatus = command.status ?? null;
        detail.commandStatus = commandStatus;
        detail.commandReceiptId = command.receiptId ?? null;
        detail.commandHighestAcceptedRevision = command.highestAcceptedRevision ?? null;
    } catch (error) {
        // 远端明确没有该版本的命令收据（404）：这是「远端从未受理这条命令」的确定证据，
        // 可以判定未应用并允许重新提交。若把 404 也当成「读不出来」，
        // 一次从未被受理的命令会把自己的阻塞永远挡住，人工也无法解除 —— 绑定就此死锁。
        const status = (error as { statusCode?: unknown } | null)?.statusCode;
        if (status === 404) {
            detail.commandReceiptMissing = true;
            return { conclusive: true, applied: false, detail, reasonCode: 'REMOTE_COMMAND_NOT_ACCEPTED' };
        }
        return inconclusive('COMMAND_VIEW_UNAVAILABLE', detail);
    }

    if (commandStatus === 'applied') {
        // 命令已应用，但结论仍要求三要素全部符合。
        if (!versionSatisfied) {
            return inconclusive('REMOTE_VERSION_UNVERIFIED', detail);
        }
        if (!digestOk) {
            return inconclusive('REMOTE_DIGEST_UNVERIFIED', detail);
        }
        if (!visibilityOk) {
            return inconclusive('REMOTE_VISIBILITY_UNVERIFIED', detail);
        }
        return { conclusive: true, applied: true, detail, reasonCode: 'REMOTE_COMMAND_APPLIED' };
    }
    if (commandStatus === 'accepted' || commandStatus === 'applying') {
        return inconclusive('REMOTE_STILL_PENDING', detail);
    }
    if (commandStatus === 'failed' || commandStatus === 'blocked') {
        return { conclusive: true, applied: false, detail, reasonCode: 'REMOTE_NOT_APPLIED' };
    }
    return inconclusive('COMMAND_STATUS_UNKNOWN', detail);
}
