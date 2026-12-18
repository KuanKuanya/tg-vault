import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { pool } from '../../db/index.js';
import { redactReadModel } from './publicationConsoleService.js';
import type { IncidentRecoveryCheck, IncidentRecoveryContext } from './incidentRecoveryVerification.js';

/**
 * M3 运维事件台账与操作收据。
 *
 * 依据工作台契约 §4.1（按根因聚合，不给每条消息制造独立红点）、§4.2（修复后逐项复查）、
 * §7.1（作业、工单和操作记录通过内部关联 ID 查询）、§7.2（重复点击返回原收据，断线先查原操作），
 * 以及总方案 §12.5（异常处置与恢复验证）。
 *
 * 设计要点：
 * - 事件是**只读聚合台账**：不替代任何领域状态机，业务状态仍由各领域表持有；
 * - 同一故障周期按 fingerprint 合并，恢复后再次发生开启新周期并关联上一周期；
 * - 收据按 receipt_key 幂等，重复提交返回原收据；
 * - 读模型统一脱敏，不下发凭据、完整分享链接或提取码。
 */

type Db = Pick<Pool, 'query'>;

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** 事件处置流程状态（不是业务状态机）。 */
export type IncidentState = 'open' | 'acknowledged' | 'handling' | 'verifying' | 'recovered' | 'closed';
export type IncidentSeverity = 'info' | 'warn' | 'critical';
export type ReceiptState = 'accepted' | 'running' | 'succeeded' | 'failed' | 'partial' | 'unknown' | 'cancelled';

/** 运维事件读模型错误。 */
export class OperationIncidentError extends Error {
    constructor(message: string, readonly statusCode = 400, readonly code = 'INVALID_REQUEST') {
        super(message);
        this.name = 'OperationIncidentError';
    }
}

export interface IncidentImpactSummary {
    affectedWorks?: number;
    delayedUpdates?: number;
    unavailableWorks?: number;
    blockedTasks?: number;
    [key: string]: unknown;
}

export interface IncidentListItem {
    id: string;
    fingerprint: string;
    siteKey: string;
    stage: string;
    category: string;
    severity: IncidentSeverity;
    state: IncidentState;
    title: string;
    reasonCode: string;
    reasonDetail: string | null;
    impactSummary: IncidentImpactSummary;
    firstSeenAt: string;
    lastSeenAt: string;
    occurrences: number;
    recoveryCycle: number;
    owner: string | null;
    nextCheckAt: string | null;
    deadlineAt: string | null;
    memberCount: number;
    updatedAt: string;
}

export interface IncidentDetail extends IncidentListItem {
    members: IncidentMemberItem[];
    previousIncidentId: string | null;
    acknowledgedBy: string | null;
    acknowledgedAt: string | null;
    recoveredBy: string | null;
    recoveredAt: string | null;
    recoveryEvidence: Record<string, unknown>;
    handoverNote: string | null;
}

export interface IncidentMemberItem {
    id: string;
    scopeType: string;
    scopeId: string | null;
    scopeRef: string;
    impactKind: string;
    detail: Record<string, unknown>;
    firstSeenAt: string;
    lastSeenAt: string;
    occurrences: number;
}

export interface ActionReceiptItem {
    id: string;
    receiptKey: string;
    incidentId: string | null;
    scopeType: string;
    scopeId: string | null;
    actionCode: string;
    state: ReceiptState;
    requestId: string | null;
    actor: string;
    requestSummary: Record<string, unknown>;
    resultSummary: Record<string, unknown>;
    affectedCount: number;
    succeededCount: number;
    failedCount: number;
    pendingCount: number;
    nextCheckAt: string | null;
    errorCode: string | null;
    createdAt: string;
    updatedAt: string;
}

function requireUuid(value: unknown, label: string): string {
    if (typeof value !== 'string' || !uuidPattern.test(value)) {
        throw new OperationIncidentError(`${label}无效`, 400, 'INVALID_REQUEST');
    }
    return value.toLowerCase();
}

function optionalText(value: unknown): string | null {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string') throw new OperationIncidentError('查询参数无效', 400, 'INVALID_REQUEST');
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
}

function requiredText(value: unknown, label: string): string {
    const text = optionalText(value);
    if (!text) throw new OperationIncidentError(`${label}不能为空`, 400, 'INVALID_REQUEST');
    return text;
}

function pageArgs(limit: unknown, offset: unknown): { limit: number; offset: number } {
    const parsedLimit = limit === undefined ? 50 : Number(limit);
    const parsedOffset = offset === undefined ? 0 : Number(offset);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
        throw new OperationIncidentError('分页参数无效', 400, 'INVALID_REQUEST');
    }
    if (!Number.isInteger(parsedOffset) || parsedOffset < 0 || parsedOffset > 1_000_000) {
        throw new OperationIncidentError('分页参数无效', 400, 'INVALID_REQUEST');
    }
    return { limit: parsedLimit, offset: parsedOffset };
}

function asJsonObject(value: unknown): Record<string, unknown> {
    if (value === null || value === undefined) return {};
    if (typeof value !== 'object' || Array.isArray(value)) {
        throw new OperationIncidentError('摘要字段必须是对象', 400, 'INVALID_REQUEST');
    }
    return value as Record<string, unknown>;
}

/**
 * 生成故障指纹：同一根因在同一周期内必须落到同一条事件。
 *
 * 组成：站点 + 环节 + 故障类型 + 稳定依赖标识（账号/来源/对象）。
 * 不使用随机请求号、Worker 名或候选 ID 作为隔离条件（网盘契约 §2 同一原则）。
 */
export function buildIncidentFingerprint(input: {
    siteKey: string;
    stage: string;
    category: string;
    dependency?: string | null;
    scopeRef?: string | null;
}): string {
    const parts = [
        input.siteKey.trim() || 'default',
        input.stage.trim(),
        input.category.trim(),
        (input.dependency ?? '').trim(),
        (input.scopeRef ?? '').trim(),
    ];
    return `sha256:${createHash('sha256').update(parts.join('|'), 'utf8').digest('hex')}`;
}

/** 事件严重度：按影响面与是否阻塞用户可见能力判定。 */
export function computeIncidentSeverity(input: {
    impact?: IncidentImpactSummary;
    explicit?: IncidentSeverity;
}): IncidentSeverity {
    if (input.explicit) return input.explicit;
    const impact = input.impact ?? {};
    const unavailable = Number(impact.unavailableWorks ?? 0);
    const affected = Number(impact.affectedWorks ?? 0);
    if (unavailable > 0) return 'critical';
    if (affected > 1) return 'warn';
    return 'info';
}

interface IncidentRow {
    id: string;
    fingerprint: string;
    site_key: string;
    stage: string;
    category: string;
    severity: IncidentSeverity;
    state: IncidentState;
    title: string;
    reason_code: string;
    reason_detail: string | null;
    impact_summary: IncidentImpactSummary;
    first_seen_at: Date;
    last_seen_at: Date;
    occurrences: number;
    recovery_cycle: number;
    previous_incident_id: string | null;
    owner: string | null;
    next_check_at: Date | null;
    deadline_at: Date | null;
    acknowledged_by: string | null;
    acknowledged_at: Date | null;
    recovered_by: string | null;
    recovered_at: Date | null;
    recovery_evidence: Record<string, unknown>;
    handover_note: string | null;
    updated_at: Date;
    member_count?: number;
}

function toIncidentItem(row: IncidentRow): IncidentListItem {
    return {
        id: row.id,
        fingerprint: row.fingerprint,
        siteKey: row.site_key,
        stage: row.stage,
        category: row.category,
        severity: row.severity,
        state: row.state,
        title: row.title,
        reasonCode: row.reason_code,
        reasonDetail: row.reason_detail,
        impactSummary: redactReadModel(row.impact_summary) as IncidentImpactSummary,
        firstSeenAt: row.first_seen_at.toISOString(),
        lastSeenAt: row.last_seen_at.toISOString(),
        occurrences: Number(row.occurrences),
        recoveryCycle: Number(row.recovery_cycle),
        owner: row.owner,
        nextCheckAt: row.next_check_at ? row.next_check_at.toISOString() : null,
        deadlineAt: row.deadline_at ? row.deadline_at.toISOString() : null,
        memberCount: Number(row.member_count ?? 0),
        updatedAt: row.updated_at.toISOString(),
    };
}

/** 事件列清单（带表别名，供 SELECT 使用）。 */
const INCIDENT_COLUMNS = `i.id, i.fingerprint, i.site_key, i.stage, i.category, i.severity, i.state,
    i.title, i.reason_code, i.reason_detail, i.impact_summary, i.first_seen_at, i.last_seen_at,
    i.occurrences, i.recovery_cycle, i.previous_incident_id, i.owner, i.next_check_at, i.deadline_at,
    i.acknowledged_by, i.acknowledged_at, i.recovered_by, i.recovered_at, i.recovery_evidence,
    i.handover_note, i.updated_at`;

/** 事件列清单（不带表别名，供 INSERT/UPDATE 的 RETURNING 使用）。 */
const INCIDENT_COLUMNS_PLAIN = INCIDENT_COLUMNS.replace(/\bi\./g, '');

/**
 * 记录或更新一条运维事件。
 *
 * - fingerprint 命中未关闭周期 → 更新原事件（last_seen_at / occurrences / 影响摘要），返回同一事件；
 * - 未命中 → 新建事件；若存在同 fingerprint 的历史已关闭事件 → 开启新周期并关联上一周期。
 */
export async function recordIncident(
    input: {
        siteKey?: string | null;
        stage: string;
        category: string;
        title: string;
        reasonCode: string;
        reasonDetail?: string | null;
        severity?: IncidentSeverity;
        impact?: IncidentImpactSummary;
        dependency?: string | null;
        scopeRef?: string | null;
        owner?: string | null;
        nextCheckAt?: Date | string | null;
        deadlineAt?: Date | string | null;
        members?: Array<{
            scopeType: string;
            scopeId?: string | null;
            scopeRef?: string | null;
            impactKind?: 'affected' | 'delayed' | 'unavailable' | 'blocked' | 'info';
            detail?: Record<string, unknown>;
        }>;
    },
    db: Db = pool,
): Promise<{ incident: IncidentListItem; created: boolean; reopened: boolean }> {
    const siteKey = (optionalText(input.siteKey) ?? 'default');
    const stage = requiredText(input.stage, '环节');
    const category = requiredText(input.category, '故障类型');
    const title = requiredText(input.title, '事件标题');
    const reasonCode = requiredText(input.reasonCode, '原因码');
    const fingerprint = buildIncidentFingerprint({
        siteKey,
        stage,
        category,
        dependency: input.dependency ?? null,
        scopeRef: input.scopeRef ?? null,
    });
    const severity = computeIncidentSeverity({ impact: input.impact, explicit: input.severity });
    const impact = input.impact ?? {};
    const now = new Date();

    const existing = await db.query(
        `SELECT ${INCIDENT_COLUMNS} FROM resource_operation_incidents i
         WHERE i.fingerprint = $1 AND i.state IN ('open','acknowledged','handling','verifying')
         LIMIT 1`,
        [fingerprint],
    );

    if (existing.rows.length) {
        const row = existing.rows[0] as IncidentRow;
        const updated = await db.query(
            `UPDATE resource_operation_incidents AS i
             SET last_seen_at = $2, occurrences = i.occurrences + 1,
                 impact_summary = $3,
                 severity = CASE WHEN $4 = 'critical' THEN 'critical' ELSE i.severity END,
                 next_check_at = COALESCE($5, i.next_check_at),
                 updated_at = now()
             WHERE i.id = $1
             RETURNING ${INCIDENT_COLUMNS_PLAIN}`,
            [row.id, now, JSON.stringify(impact), severity, input.nextCheckAt ?? null],
        );
        if (input.members?.length) await attachIncidentMembers(row.id, input.members, db);
        return {
            incident: { ...toIncidentItem(updated.rows[0] as IncidentRow), memberCount: await countIncidentMembers(row.id, db) },
            created: false,
            reopened: false,
        };
    }

    const previous = await db.query(
        `SELECT id, recovery_cycle FROM resource_operation_incidents
         WHERE fingerprint = $1 ORDER BY recovery_cycle DESC LIMIT 1`,
        [fingerprint],
    );
    const previousRow = previous.rows[0] as { id: string; recovery_cycle: number } | undefined;
    const recoveryCycle = previousRow ? Number(previousRow.recovery_cycle) + 1 : 1;

    const inserted = await db.query(
        `INSERT INTO resource_operation_incidents
            (fingerprint, incident_key, site_key, stage, category, severity, state, title, reason_code,
             reason_detail, impact_summary, first_seen_at, last_seen_at, occurrences, recovery_cycle,
             previous_incident_id, owner, next_check_at, deadline_at)
         VALUES ($1,$2,$3,$4,$5,$6,'open',$7,$8,$9,$10,$11,$11,1,$12,$13,$14,$15,$16)
         RETURNING ${INCIDENT_COLUMNS_PLAIN}`,
        [
            fingerprint,
            `${siteKey}:${stage}:${category}`,
            siteKey,
            stage,
            category,
            severity,
            title,
            reasonCode,
            optionalText(input.reasonDetail),
            JSON.stringify(impact),
            now,
            recoveryCycle,
            previousRow?.id ?? null,
            optionalText(input.owner),
            input.nextCheckAt ?? null,
            input.deadlineAt ?? null,
        ],
    );
    const row = inserted.rows[0] as IncidentRow;
    if (input.members?.length) await attachIncidentMembers(row.id, input.members, db);
    return {
        incident: { ...toIncidentItem(row), memberCount: await countIncidentMembers(row.id, db) },
        created: true,
        reopened: Boolean(previousRow),
    };
}

/** 统计事件的受影响对象数量（工作台契约 §4.1「影响几部作品」）。 */
async function countIncidentMembers(incidentId: string, db: Db): Promise<number> {
    const result = await db.query(
        `SELECT COUNT(*)::int AS count FROM resource_operation_incident_members WHERE incident_id = $1`,
        [incidentId],
    );
    return Number(result.rows[0]?.count ?? 0);
}

/** 把受影响对象挂到事件上（同一对象重复出现只更新计数，不重复建行）。 */
export async function attachIncidentMembers(
    incidentId: string,
    members: Array<{
        scopeType: string;
        scopeId?: string | null;
        scopeRef?: string | null;
        impactKind?: 'affected' | 'delayed' | 'unavailable' | 'blocked' | 'info';
        detail?: Record<string, unknown>;
    }>,
    db: Db = pool,
): Promise<number> {
    const id = requireUuid(incidentId, '事件 ID');
    let attached = 0;
    for (const member of members) {
        const scopeType = requiredText(member.scopeType, '成员类型');
        const scopeRef = optionalText(member.scopeRef) ?? '';
        await db.query(
            `INSERT INTO resource_operation_incident_members
                (incident_id, scope_type, scope_id, scope_ref, impact_kind, detail)
             VALUES ($1,$2,$3,$4,$5,$6)
             ON CONFLICT (incident_id, scope_type, scope_ref) DO UPDATE
                SET last_seen_at = now(), occurrences = resource_operation_incident_members.occurrences + 1,
                    detail = EXCLUDED.detail`,
            [
                id,
                scopeType,
                optionalText(member.scopeId),
                scopeRef,
                member.impactKind ?? 'affected',
                JSON.stringify(member.detail ?? {}),
            ],
        );
        attached += 1;
    }
    return attached;
}

/** 列出运维事件（工作台「任务与异常」首屏）。 */
export async function listIncidents(
    filters: { state?: unknown; stage?: unknown; category?: unknown; severity?: unknown; siteKey?: unknown; limit?: unknown; offset?: unknown },
    db: Db = pool,
): Promise<IncidentListItem[]> {
    const { limit, offset } = pageArgs(filters.limit, filters.offset);
    const conditions: string[] = [];
    const params: unknown[] = [];
    const add = (column: string, value: unknown) => {
        if (value === undefined || value === null || value === '') return;
        params.push(value);
        conditions.push(`${column} = $${params.length}`);
    };
    add('i.state', optionalText(filters.state));
    add('i.stage', optionalText(filters.stage));
    add('i.category', optionalText(filters.category));
    add('i.severity', optionalText(filters.severity));
    add('i.site_key', optionalText(filters.siteKey));
    params.push(limit, offset);
    const result = await db.query(
        `SELECT ${INCIDENT_COLUMNS},
            (SELECT COUNT(*)::int FROM resource_operation_incident_members m WHERE m.incident_id = i.id) AS member_count
         FROM resource_operation_incidents i
         ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
         ORDER BY i.last_seen_at DESC, i.id DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
    );
    return result.rows.map(row => toIncidentItem(row as IncidentRow));
}

/** 事件详情：含受影响对象清单。 */
export async function getIncident(incidentId: string, db: Db = pool): Promise<IncidentDetail | null> {
    const id = requireUuid(incidentId, '事件 ID');
    const result = await db.query(
        `SELECT ${INCIDENT_COLUMNS},
            (SELECT COUNT(*)::int FROM resource_operation_incident_members m WHERE m.incident_id = i.id) AS member_count
         FROM resource_operation_incidents i WHERE i.id = $1`,
        [id],
    );
    if (!result.rows.length) return null;
    const row = result.rows[0] as IncidentRow;
    const members = await db.query(
        `SELECT id, scope_type, scope_id, scope_ref, impact_kind, detail, first_seen_at, last_seen_at, occurrences
         FROM resource_operation_incident_members WHERE incident_id = $1 ORDER BY scope_type, scope_ref`,
        [id],
    );
    return {
        ...toIncidentItem(row),
        previousIncidentId: row.previous_incident_id,
        acknowledgedBy: row.acknowledged_by,
        acknowledgedAt: row.acknowledged_at ? row.acknowledged_at.toISOString() : null,
        recoveredBy: row.recovered_by,
        recoveredAt: row.recovered_at ? row.recovered_at.toISOString() : null,
        recoveryEvidence: redactReadModel(row.recovery_evidence) as Record<string, unknown>,
        handoverNote: row.handover_note,
        members: members.rows.map(member => ({
            id: member.id,
            scopeType: member.scope_type,
            scopeId: member.scope_id,
            scopeRef: member.scope_ref,
            impactKind: member.impact_kind,
            detail: redactReadModel(member.detail) as Record<string, unknown>,
            firstSeenAt: member.first_seen_at.toISOString(),
            lastSeenAt: member.last_seen_at.toISOString(),
            occurrences: Number(member.occurrences),
        })),
    };
}

/** 接手事件（已读、已接手都不改变业务状态，只推进处置流程）。 */
export async function acknowledgeIncident(
    incidentId: string,
    db: Db = pool,
    input: { actor: string; note?: string | null; owner?: string | null } = { actor: 'system' },
): Promise<IncidentListItem> {
    const id = requireUuid(incidentId, '事件 ID');
    const result = await db.query(
        `UPDATE resource_operation_incidents AS i
         SET state = CASE WHEN i.state = 'open' THEN 'acknowledged' ELSE i.state END,
             acknowledged_by = COALESCE(i.acknowledged_by, $2),
             acknowledged_at = COALESCE(i.acknowledged_at, now()),
             owner = COALESCE($3, i.owner),
             handover_note = COALESCE($4, i.handover_note),
             updated_at = now()
         WHERE i.id = $1 AND i.state <> 'recovered' AND i.state <> 'closed'
         RETURNING ${INCIDENT_COLUMNS_PLAIN}`,
        [id, input.actor, optionalText(input.owner), optionalText(input.note)],
    );
    if (!result.rows.length) {
        const existing = await db.query(`SELECT ${INCIDENT_COLUMNS} FROM resource_operation_incidents i WHERE i.id = $1`, [id]);
        if (!existing.rows.length) throw new OperationIncidentError('事件不存在', 404, 'INCIDENT_NOT_FOUND');
        return toIncidentItem(existing.rows[0] as IncidentRow);
    }
    return toIncidentItem(result.rows[0] as IncidentRow);
}

/**
 * 确认事件恢复。
 *
 * **必须依据真实业务核验**：核验由服务端回读领域表得出（见 `incidentRecoveryVerification.ts`），
 * 人工填写的说明只作为备注记录，不能作为恢复依据；核验未通过或无法核验时事件保持未恢复
 * （工作台契约 §4.2、总方案 §12.5）。
 *
 * 状态守卫：只允许从 `open`/`acknowledged`/`handling`/`verifying` 进入 `recovered`，
 * 避免跳过处置流程直接关闭。
 */
export async function markIncidentRecovered(
    incidentId: string,
    db: Db = pool,
    input: { actor: string; evidence: Record<string, unknown>; verified?: boolean },
    options: {
        /** 真实核验器；缺省时拒绝恢复，不允许以人工说明代替核对。 */
        verifier?: (context: IncidentRecoveryContext) => Promise<IncidentRecoveryCheck>;
    } = {},
): Promise<IncidentListItem> {
    const id = requireUuid(incidentId, '事件 ID');
    const evidence = asJsonObject(input.evidence);
    if (input.verified === false) {
        throw new OperationIncidentError('恢复必须经过实际核验', 409, 'INCIDENT_RECOVERY_NOT_VERIFIED');
    }
    if (!Object.keys(evidence).length) {
        throw new OperationIncidentError('恢复必须提供核验依据', 400, 'INCIDENT_RECOVERY_EVIDENCE_REQUIRED');
    }
    const verifier = options.verifier;
    if (!verifier) {
        throw new OperationIncidentError(
            '事件恢复必须依据真实业务核验，不能以人工说明代替核对',
            409,
            'INCIDENT_RECOVERY_VERIFICATION_REQUIRED',
        );
    }

    const current = await db.query<{ stage: string; category: string }>(
        `SELECT stage, category FROM resource_operation_incidents WHERE id = $1`, [id]);
    if (!current.rows.length) throw new OperationIncidentError('事件不存在', 404, 'INCIDENT_NOT_FOUND');
    const members = await db.query<{ scope_type: string; scope_id: string | null; scope_ref: string }>(
        `SELECT scope_type, scope_id, scope_ref FROM resource_operation_incident_members WHERE incident_id = $1`, [id]);
    const check = await verifier({
        incidentId: id,
        stage: current.rows[0].stage,
        category: current.rows[0].category,
        members: members.rows.map(row => ({
            scopeType: row.scope_type,
            scopeId: row.scope_id,
            scopeRef: row.scope_ref,
        })),
    });
    if (!check?.verified) {
        throw new OperationIncidentError(
            `恢复核验未通过，事件必须保持未恢复${check?.reasonCode ? `（${check.reasonCode}）` : ''}`,
            409,
            'INCIDENT_RECOVERY_NOT_VERIFIED',
        );
    }

    const recoveryEvidence = {
        ...evidence,
        verification: {
            verified: true,
            reasonCode: check.reasonCode,
            detail: check.detail,
            verifiedAt: new Date().toISOString(),
        },
    };
    const result = await db.query(
        `UPDATE resource_operation_incidents AS i
         SET state = 'recovered', recovered_by = $2, recovered_at = now(),
             recovery_evidence = $3, next_check_at = NULL, updated_at = now()
         WHERE i.id = $1 AND i.state IN ('open', 'acknowledged', 'handling', 'verifying')
         RETURNING ${INCIDENT_COLUMNS_PLAIN}`,
        [id, input.actor, JSON.stringify(recoveryEvidence)],
    );
    if (!result.rows.length) {
        const existing = await db.query(`SELECT ${INCIDENT_COLUMNS} FROM resource_operation_incidents i WHERE i.id = $1`, [id]);
        if (!existing.rows.length) throw new OperationIncidentError('事件不存在', 404, 'INCIDENT_NOT_FOUND');
        if (existing.rows[0].state === 'recovered') return toIncidentItem(existing.rows[0] as IncidentRow);
        throw new OperationIncidentError('事件当前状态不允许标记为已恢复', 409, 'INCIDENT_NOT_RECOVERABLE');
    }
    return toIncidentItem(result.rows[0] as IncidentRow);
}

function toReceiptItem(row: Record<string, any>): ActionReceiptItem {
    return {
        id: row.id,
        receiptKey: row.receipt_key,
        incidentId: row.incident_id,
        scopeType: row.scope_type,
        scopeId: row.scope_id,
        actionCode: row.action_code,
        state: row.state,
        requestId: row.request_id,
        actor: row.actor,
        requestSummary: redactReadModel(row.request_summary) as Record<string, unknown>,
        resultSummary: redactReadModel(row.result_summary) as Record<string, unknown>,
        affectedCount: Number(row.affected_count),
        succeededCount: Number(row.succeeded_count),
        failedCount: Number(row.failed_count),
        pendingCount: Number(row.pending_count),
        nextCheckAt: row.next_check_at ? new Date(row.next_check_at).toISOString() : null,
        errorCode: row.error_code,
        createdAt: new Date(row.created_at).toISOString(),
        updatedAt: new Date(row.updated_at).toISOString(),
    };
}

/**
 * 创建（或复用）一条操作收据。
 *
 * receipt_key 幂等：重复点击返回原收据，不重复发起外部写入（工作台契约 §7.2）。
 */
export async function createActionReceipt(
    input: {
        receiptKey: string;
        actionCode: string;
        actor: string;
        scopeType: string;
        scopeId?: string | null;
        incidentId?: string | null;
        requestId?: string | null;
        idempotencyKey?: string | null;
        requestSummary?: Record<string, unknown>;
        affectedCount?: number;
        nextCheckAt?: Date | string | null;
    },
    db: Db = pool,
): Promise<{ receipt: ActionReceiptItem; created: boolean }> {
    const receiptKey = requiredText(input.receiptKey, '收据键');
    const actionCode = requiredText(input.actionCode, '动作码');
    const actor = requiredText(input.actor, '操作者');
    const scopeType = requiredText(input.scopeType, '对象类型');
    const existing = await db.query(
        `SELECT * FROM resource_operation_action_receipts WHERE receipt_key = $1`,
        [receiptKey],
    );
    if (existing.rows.length) {
        return { receipt: toReceiptItem(existing.rows[0]), created: false };
    }
    const inserted = await db.query(
        `INSERT INTO resource_operation_action_receipts
            (receipt_key, incident_id, scope_type, scope_id, action_code, state, request_id,
             idempotency_key, actor, request_summary, affected_count, next_check_at)
         VALUES ($1,$2,$3,$4,$5,'accepted',$6,$7,$8,$9,$10,$11)
         RETURNING *`,
        [
            receiptKey,
            optionalText(input.incidentId),
            scopeType,
            optionalText(input.scopeId),
            actionCode,
            optionalText(input.requestId),
            optionalText(input.idempotencyKey),
            actor,
            JSON.stringify(input.requestSummary ?? {}),
            Math.max(0, Number(input.affectedCount ?? 0)),
            input.nextCheckAt ?? null,
        ],
    );
    return { receipt: toReceiptItem(inserted.rows[0]), created: true };
}

/** 更新收据进度。 */
export async function updateActionReceipt(
    receiptKey: string,
    patch: {
        state?: ReceiptState;
        resultSummary?: Record<string, unknown>;
        succeededCount?: number;
        failedCount?: number;
        pendingCount?: number;
        nextCheckAt?: Date | string | null;
        errorCode?: string | null;
    },
    db: Db = pool,
): Promise<ActionReceiptItem> {
    const key = requiredText(receiptKey, '收据键');
    const result = await db.query(
        `UPDATE resource_operation_action_receipts
         SET state = COALESCE($2, state),
             result_summary = COALESCE($3, result_summary),
             succeeded_count = COALESCE($4, succeeded_count),
             failed_count = COALESCE($5, failed_count),
             pending_count = COALESCE($6, pending_count),
             next_check_at = $7,
             error_code = COALESCE($8, error_code),
             updated_at = now()
         WHERE receipt_key = $1
         RETURNING *`,
        [
            key,
            patch.state ?? null,
            patch.resultSummary ? JSON.stringify(patch.resultSummary) : null,
            patch.succeededCount ?? null,
            patch.failedCount ?? null,
            patch.pendingCount ?? null,
            patch.nextCheckAt ?? null,
            patch.errorCode ?? null,
        ],
    );
    if (!result.rows.length) throw new OperationIncidentError('收据不存在', 404, 'RECEIPT_NOT_FOUND');
    return toReceiptItem(result.rows[0]);
}

/** 按收据键查询（离开后凭原收据继续查看进度）。 */
export async function getActionReceipt(receiptKey: string, db: Db = pool): Promise<ActionReceiptItem | null> {
    const key = requiredText(receiptKey, '收据键');
    const result = await db.query(`SELECT * FROM resource_operation_action_receipts WHERE receipt_key = $1`, [key]);
    return result.rows.length ? toReceiptItem(result.rows[0]) : null;
}

/** 列出收据。 */
export async function listActionReceipts(
    filters: { state?: unknown; incidentId?: unknown; scopeType?: unknown; scopeId?: unknown; limit?: unknown; offset?: unknown },
    db: Db = pool,
): Promise<ActionReceiptItem[]> {
    const { limit, offset } = pageArgs(filters.limit, filters.offset);
    const conditions: string[] = [];
    const params: unknown[] = [];
    const add = (column: string, value: unknown) => {
        if (value === undefined || value === null || value === '') return;
        params.push(value);
        conditions.push(`${column} = $${params.length}`);
    };
    add('state', optionalText(filters.state));
    add('incident_id', optionalText(filters.incidentId));
    add('scope_type', optionalText(filters.scopeType));
    add('scope_id', optionalText(filters.scopeId));
    params.push(limit, offset);
    const result = await db.query(
        `SELECT * FROM resource_operation_action_receipts
         ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
         ORDER BY updated_at DESC, id DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
    );
    return result.rows.map(row => toReceiptItem(row));
}
