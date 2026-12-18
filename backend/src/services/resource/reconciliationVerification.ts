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
 * 基于 Halo 绑定视图与命令视图的真实核验（发布契约 §6）。
 *
 * 判定顺序：
 * 1. 绑定视图的 `appliedRevision` 已不低于事件发布版本 → 远端已应用；
 * 2. 否则回读该版本的命令视图：
 *    - `applied` → 远端已应用（远端水位滞后但结果已落地）；
 *    - `accepted` / `applying` → 远端仍在处理中，证据不足，保留阻塞；
 *    - `failed` / `blocked` → 远端确认未应用，可重新提交；
 * 3. 任何一次回读失败 → 证据不足，保留阻塞。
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

    if (remoteApplied !== null && compareRevision(remoteApplied, context.publishRevision) >= 0) {
        return { conclusive: true, applied: true, detail, reasonCode: 'REMOTE_APPLIED' };
    }

    let commandStatus: string | null = null;
    try {
        const command = await client.getCommand(context.bindingId, context.publishRevision);
        commandStatus = command.status ?? null;
        detail.commandStatus = commandStatus;
        detail.commandReceiptId = command.receiptId ?? null;
        detail.commandHighestAcceptedRevision = command.highestAcceptedRevision ?? null;
    } catch {
        return inconclusive('COMMAND_VIEW_UNAVAILABLE', detail);
    }

    if (commandStatus === 'applied') {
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
