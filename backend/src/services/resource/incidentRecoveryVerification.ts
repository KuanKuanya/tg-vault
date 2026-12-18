import type { Pool } from 'pg';

/**
 * M3 运维事件恢复核验（工作台契约 §4.2「修复后逐项复查」、总方案 §12.5「异常处置与恢复验证」）。
 *
 * 硬约束：**事件恢复必须依据真实业务核验**，不接受人工填写的说明代替核对。
 * 核验由服务端回读领域表得出结论；读不到真实状态时一律判定为「未恢复」，
 * 事件保持未恢复，不得靠一句说明放行。
 *
 * 事件本身是只读聚合台账，不是业务状态机：核验只读领域表，不写领域表。
 */

type Db = Pick<Pool, 'query'>;

/** 核验上下文：事件本身 + 它声明的受影响对象。 */
export interface IncidentRecoveryContext {
    incidentId: string;
    stage: string;
    category: string;
    members: Array<{ scopeType: string; scopeId: string | null; scopeRef: string }>;
}

/** 核验结论。 */
export interface IncidentRecoveryCheck {
    /** 是否真的已恢复。false 表示事件必须保持未恢复。 */
    verified: boolean;
    /** 稳定原因码，写入恢复证据。 */
    reasonCode: string;
    /** 脱敏后的核验依据。 */
    detail: Record<string, unknown>;
}

/** 核验器。 */
export type IncidentRecoveryVerifier = (
    context: IncidentRecoveryContext,
) => Promise<IncidentRecoveryCheck>;

const DONE_ACTION_STATES = ['succeeded', 'skipped'];

function check(verified: boolean, reasonCode: string, detail: Record<string, unknown> = {}): IncidentRecoveryCheck {
    return { verified, reasonCode, detail };
}

/**
 * 分享健康恢复核验：受影响分享必须回到 `HEALTHY` 且入口未被隐藏。
 *
 * 找不到健康台账行时判为未恢复：**没有事实不等于事实健康**。
 */
async function verifyShareHealthRecovery(db: Db, context: IncidentRecoveryContext): Promise<IncidentRecoveryCheck> {
    const shares = context.members.filter(member => member.scopeType === 'share');
    if (!shares.length) return check(false, 'NO_VERIFIABLE_SHARE_SCOPE');
    const detail: Record<string, unknown> = { shares: [] };
    let verified = true;
    for (const member of shares) {
        const row = await db.query<{ state: string; entry_hidden: boolean; rebuild_required: boolean }>(
            `SELECT state, entry_hidden, rebuild_required FROM resource_share_health_states WHERE share_key = $1`,
            [member.scopeRef],
        );
        const state = row.rows[0];
        const item = {
            shareKey: member.scopeRef,
            state: state?.state ?? null,
            entryHidden: state?.entry_hidden ?? null,
            rebuildRequired: state?.rebuild_required ?? null,
        };
        (detail.shares as unknown[]).push(item);
        if (!state) {
            verified = false;
            continue;
        }
        if (state.state !== 'HEALTHY' || state.entry_hidden || state.rebuild_required) verified = false;
    }
    return check(verified, verified ? 'SHARE_HEALTHY' : 'SHARE_NOT_RECOVERED', detail);
}

/**
 * 发布恢复核验：绑定的已应用水位必须追平发布版本，且没有未解除的对账阻塞。
 */
async function verifyPublicationRecovery(db: Db, context: IncidentRecoveryContext): Promise<IncidentRecoveryCheck> {
    const bindings = context.members.filter(member => member.scopeType === 'publication' || member.scopeType === 'binding');
    if (!bindings.length) return check(false, 'NO_VERIFIABLE_PUBLICATION_SCOPE');
    const detail: Record<string, unknown> = { bindings: [] };
    let verified = true;
    for (const member of bindings) {
        if (!member.scopeId) {
            verified = false;
            continue;
        }
        const row = await db.query<{
            publish_revision: string;
            applied_revision: string;
            open_blocks: string;
        }>(
            `SELECT b.publish_revision, b.applied_revision,
                    (SELECT count(*)::text FROM resource_halo_reconciliation_blocks block
                      WHERE block.binding_id = b.id AND block.state = 'open') AS open_blocks
             FROM resource_publication_bindings b WHERE b.id = $1`,
            [member.scopeId],
        );
        const binding = row.rows[0];
        const item = {
            bindingId: member.scopeId,
            publishRevision: binding?.publish_revision ?? null,
            appliedRevision: binding?.applied_revision ?? null,
            openBlocks: binding ? Number(binding.open_blocks) : null,
        };
        (detail.bindings as unknown[]).push(item);
        if (!binding) {
            verified = false;
            continue;
        }
        if (Number(binding.open_blocks) > 0) {
            verified = false;
            continue;
        }
        if (BigInt(binding.applied_revision || '0') < BigInt(binding.publish_revision || '0')) verified = false;
    }
    return check(verified, verified ? 'PUBLICATION_APPLIED' : 'PUBLICATION_NOT_RECOVERED', detail);
}

/**
 * 下架恢复核验：工单必须已是 `taken_down`，且逐项处置动作全部完成。
 */
async function verifyTakedownRecovery(db: Db, context: IncidentRecoveryContext): Promise<IncidentRecoveryCheck> {
    const requests = context.members.filter(member => member.scopeType === 'takedown_request');
    if (!requests.length) return check(false, 'NO_VERIFIABLE_TAKEDOWN_SCOPE');
    const detail: Record<string, unknown> = { requests: [] };
    let verified = true;
    for (const member of requests) {
        if (!member.scopeId) {
            verified = false;
            continue;
        }
        const request = await db.query<{ state: string }>(
            `SELECT state FROM resource_takedown_requests WHERE id = $1`, [member.scopeId]);
        const pending = await db.query<{ count: string }>(
            `SELECT count(*)::text AS count FROM resource_takedown_actions
             WHERE takedown_request_id = $1 AND state <> ALL($2::text[])`,
            [member.scopeId, DONE_ACTION_STATES]);
        const item = {
            requestId: member.scopeId,
            state: request.rows[0]?.state ?? null,
            incompleteActions: Number(pending.rows[0]?.count ?? 0),
        };
        (detail.requests as unknown[]).push(item);
        if (!request.rows[0] || request.rows[0].state !== 'taken_down') verified = false;
        if (item.incompleteActions > 0) verified = false;
    }
    return check(verified, verified ? 'TAKEDOWN_COMPLETED' : 'TAKEDOWN_NOT_RECOVERED', detail);
}

/**
 * 存储恢复核验：卷的写入闸门必须已关闭且占用率回落到安全线以下。
 */
async function verifyStorageRecovery(db: Db, context: IncidentRecoveryContext): Promise<IncidentRecoveryCheck> {
    const volumes = context.members.filter(member => member.scopeType === 'storage_volume');
    if (!volumes.length) return check(false, 'NO_VERIFIABLE_STORAGE_SCOPE');
    const detail: Record<string, unknown> = { volumes: [] };
    let verified = true;
    for (const member of volumes) {
        const key = member.scopeRef || member.scopeId || '';
        const row = await db.query<{
            usage_ratio: string;
            high_watermark: boolean;
            write_paused: boolean;
            safe_watermark_ratio: string | null;
        }>(
            `SELECT v.usage_ratio, v.high_watermark, v.write_paused, c.safe_watermark_ratio
             FROM resource_storage_volumes v
             LEFT JOIN resource_storage_config c ON c.volume_key = v.volume_key
             WHERE v.volume_key = $1`,
            [key],
        );
        const volume = row.rows[0];
        const item = {
            volumeKey: key,
            usageRatio: volume?.usage_ratio ?? null,
            highWatermark: volume?.high_watermark ?? null,
            writePaused: volume?.write_paused ?? null,
            safeWatermarkRatio: volume?.safe_watermark_ratio ?? null,
        };
        (detail.volumes as unknown[]).push(item);
        if (!volume) {
            verified = false;
            continue;
        }
        if (volume.write_paused || volume.high_watermark) verified = false;
        else if (volume.safe_watermark_ratio !== null
            && Number(volume.usage_ratio) > Number(volume.safe_watermark_ratio)) verified = false;
    }
    return check(verified, verified ? 'STORAGE_WRITES_RESUMED' : 'STORAGE_NOT_RECOVERED', detail);
}

/**
 * 断更恢复核验：发行版本不得仍处于 `stale`。
 */
async function verifyEditionTrackingRecovery(db: Db, context: IncidentRecoveryContext): Promise<IncidentRecoveryCheck> {
    const editions = context.members.filter(member => member.scopeType === 'edition');
    if (!editions.length) return check(false, 'NO_VERIFIABLE_EDITION_SCOPE');
    const detail: Record<string, unknown> = { editions: [] };
    let verified = true;
    for (const member of editions) {
        if (!member.scopeId) {
            verified = false;
            continue;
        }
        const row = await db.query<{ update_status: string }>(
            `SELECT update_status FROM resource_editions WHERE id = $1`, [member.scopeId]);
        const item = { editionId: member.scopeId, updateStatus: row.rows[0]?.update_status ?? null };
        (detail.editions as unknown[]).push(item);
        if (!row.rows[0] || row.rows[0].update_status === 'stale') verified = false;
    }
    return check(verified, verified ? 'EDITION_UPDATED' : 'EDITION_STILL_STALE', detail);
}

const VERIFIERS: Record<string, (db: Db, context: IncidentRecoveryContext) => Promise<IncidentRecoveryCheck>> = {
    SHARE_HEALTH: verifyShareHealthRecovery,
    PUBLICATION: verifyPublicationRecovery,
    TAKEDOWN: verifyTakedownRecovery,
    STORAGE: verifyStorageRecovery,
    EDITION_TRACKING: verifyEditionTrackingRecovery,
};

/**
 * 按事件环节解析核验器。
 *
 * 没有对应核验规则的环节一律返回 null：无法核验的事件**不允许**被标记为已恢复，
 * 因为那等于用人工说明代替真实核对。
 */
export function resolveIncidentRecoveryVerifier(
    db: Db,
    stage: string,
): ((context: IncidentRecoveryContext) => Promise<IncidentRecoveryCheck>) | null {
    const verifier = VERIFIERS[String(stage || '').trim().toUpperCase()];
    if (!verifier) return null;
    return context => verifier(db, context);
}

/** 支持真实核验的环节清单（供 API 与文档说明，避免运营填无效说明）。 */
export function listVerifiableIncidentStages(): string[] {
    return Object.keys(VERIFIERS);
}
