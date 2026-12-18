import type { PoolClient } from 'pg';
import type { AutomationAction, AutomationPolicy } from './shadowEvaluator.js';
import { AutomationError } from './automationError.js';
import {
    decideGrayStage, findEffectiveGrayRelease, grayScopeAncestors, grayScopeChain, GRAY_ACTION_AI_TASK,
    parseGrayScopeKey, selectGrayStage, type GrayCandidate, type GrayDecision, type GrayReasonCode,
    type GrayStage,
} from './grayReleaseService.js';
import { checkReplayGate, EVALUATION_CODES } from './evaluationReplayService.js';

const SITE_KEY = 'site:default';
const ACTOR = 'web-admin';

/** 闸门模式：paused（关闭）→ shadow（只读建议）→ limited（按比例）→ full（全量）。 */
export const GATE_MODES = ['paused', 'shadow', 'limited', 'full'] as const;
export type GateMode = typeof GATE_MODES[number];

export interface GateInput {
    scopeKey: string;
    expectedGateVersion: number;
    mode: GateMode;
    policyRevisionId?: string | null;
    afterMessageId?: number;
    reason: string;
}

interface GateRow {
    scope_key: string;
    gate_version: number;
    mode: GateMode;
    policy_revision_id: string | null;
    after_message_id: string | number | null;
    created_at: Date | string;
}

function sourceScope(sourceId: string): string {
    return `source:${sourceId.toLowerCase()}`;
}

/** 闸门模式档位：paused 最严格，full 最宽松。 */
function gateModeRank(mode: GateMode): number {
    return mode === 'paused' ? 0 : mode === 'shadow' ? 1 : mode === 'limited' ? 2 : 3;
}

function stricterGateMode(left: GateMode, right: GateMode): GateMode {
    return gateModeRank(left) <= gateModeRank(right) ? left : right;
}

function gateView(scopeKey: string, row?: GateRow | null) {
    return {
        scopeKey,
        gateVersion: row ? Number(row.gate_version) : 0,
        mode: row?.mode ?? 'paused',
        policyRevisionId: row?.policy_revision_id ?? null,
        afterMessageId: row?.after_message_id == null ? null : Number(row.after_message_id),
        updatedAt: row?.created_at ?? null,
    };
}

async function latestGate(client: PoolClient, scopeKey: string): Promise<GateRow | null> {
    const result = await client.query<GateRow>(`SELECT event.scope_key, event.gate_version, event.mode,
            event.policy_revision_id, event.after_message_id, event.created_at
        FROM resource_automation_gate_heads head
        JOIN resource_automation_gate_events event
          ON event.scope_key = head.scope_key AND event.gate_version = head.gate_version
        WHERE head.scope_key = $1`, [scopeKey]);
    return result.rows[0] || null;
}

export async function savePolicy(
    client: PoolClient,
    sourceId: string,
    body: { expectedRevision: number; policy: AutomationPolicy; reason: string },
    requestId: string,
) {
    const source = await client.query('SELECT id FROM resource_sources WHERE id = $1 FOR UPDATE', [sourceId]);
    if (!source.rowCount) throw new AutomationError('NOT_FOUND');
    const latest = await client.query<{ revision: number }>(
        'SELECT COALESCE(max(revision), 0)::integer AS revision FROM resource_source_policy_revisions WHERE source_id = $1', [sourceId]);
    const currentRevision = Number(latest.rows[0].revision);
    if (currentRevision !== body.expectedRevision) throw new AutomationError('REVISION_CONFLICT', currentRevision);
    const result = await client.query<{ id: string; revision: number; scope: AutomationPolicy['scope']; actions: AutomationPolicy['actions']; rights_evidence: AutomationPolicy['rightsEvidence'] | null; created_at: Date }>(
        `INSERT INTO resource_source_policy_revisions
            (source_id, revision, scope, actions, rights_evidence, created_by, reason, request_id)
         VALUES ($1, $2, $3::jsonb, $4::jsonb, $5::jsonb, $6, $7, $8)
         RETURNING id, revision, scope, actions, rights_evidence, created_at`,
        [sourceId, currentRevision + 1, JSON.stringify(body.policy.scope), JSON.stringify(body.policy.actions),
            body.policy.rightsEvidence == null ? null : JSON.stringify(body.policy.rightsEvidence), ACTOR, body.reason, requestId]);
    const row = result.rows[0];
    return {
        policyRevisionId: row.id,
        revision: Number(row.revision),
        policy: { scope: row.scope, actions: row.actions, rightsEvidence: row.rights_evidence },
        createdAt: row.created_at,
    };
}

export async function setGate(client: PoolClient, body: GateInput, requestId: string) {
    const scope = parseGrayScopeKey(body.scopeKey);
    const scopeKey = scope.scopeKey;
    const isSource = scope.kind === 'source';
    const sourceId = scope.sourceId ?? null;
    if (isSource && !sourceId) throw new AutomationError('INVALID_INPUT');
    if (isSource) {
        const source = await client.query('SELECT id FROM resource_sources WHERE id = $1 FOR SHARE', [sourceId]);
        if (!source.rowCount) throw new AutomationError('NOT_FOUND');
    }

    const insertedHead = await client.query(`INSERT INTO resource_automation_gate_heads (scope_key, gate_version)
        VALUES ($1, 1) ON CONFLICT (scope_key) DO NOTHING RETURNING scope_key`, [scopeKey]);
    const head = await client.query<{ gate_version: number }>(
        'SELECT gate_version FROM resource_automation_gate_heads WHERE scope_key = $1 FOR UPDATE', [scopeKey]);
    const currentVersion = insertedHead.rowCount ? 0 : Number(head.rows[0].gate_version);
    const current = await latestGate(client, scopeKey);
    if (currentVersion !== body.expectedGateVersion) throw new AutomationError('GATE_VERSION_CONFLICT', currentVersion);

    let policyRevisionId: string | null = null;
    let afterMessageId: number | null = null;
    if (isSource) {
        if (body.mode !== 'paused') {
            if (body.afterMessageId === undefined || !Number.isSafeInteger(body.afterMessageId) || body.afterMessageId < 0
                || body.policyRevisionId === undefined) throw new AutomationError('INVALID_INPUT');
            policyRevisionId = body.policyRevisionId;
            afterMessageId = body.afterMessageId;
            if (policyRevisionId) {
                const policy = await client.query<{ scope: AutomationPolicy['scope'] }>(
                    `SELECT scope FROM resource_source_policy_revisions
                     WHERE source_id = $1 AND id = $2 FOR SHARE`, [sourceId, policyRevisionId]);
                if (!policy.rowCount) throw new AutomationError('NOT_FOUND');
                const siteKey = policy.rows[0].scope?.siteKey;
                if (typeof siteKey !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(siteKey)) {
                    throw new AutomationError('INVALID_INPUT');
                }
            }
            const priorWatermark = Number(current?.after_message_id ?? 0);
            const sourceWatermark = await client.query<{ cursor: string }>(
                `SELECT COALESCE(max(resource_last_message_id), 0)::text AS cursor
                   FROM telegram_channel_subscriptions WHERE resource_source_id = $1`, [sourceId]);
            const minimumWatermark = Math.max(priorWatermark, Number(sourceWatermark.rows[0].cursor));
            if (afterMessageId < minimumWatermark) throw new AutomationError('WATERMARK_REGRESSION', minimumWatermark);
        } else {
            policyRevisionId = current?.policy_revision_id ?? null;
            afterMessageId = current?.after_message_id == null ? null : Number(current.after_message_id);
        }
    } else if (body.policyRevisionId !== undefined || body.afterMessageId !== undefined) {
        throw new AutomationError('INVALID_INPUT');
    }

    const nextVersion = currentVersion + 1;
    await client.query(`INSERT INTO resource_automation_gate_events
        (scope_key, gate_version, previous_version, mode, policy_revision_id, after_message_id, actor, reason, request_id)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [scopeKey, nextVersion, currentVersion, body.mode, policyRevisionId, afterMessageId, ACTOR, body.reason, requestId]);
    await client.query('UPDATE resource_automation_gate_heads SET gate_version = $2 WHERE scope_key = $1', [scopeKey, nextVersion]);
    return {
        scopeKey,
        gateVersion: nextVersion,
        mode: body.mode,
        policyRevisionId,
        afterMessageId,
    };
}

export async function getPolicies(client: PoolClient, sourceId: string, limit: number, offset: number) {
    const source = await client.query('SELECT 1 FROM resource_sources WHERE id = $1', [sourceId]);
    if (!source.rowCount) throw new AutomationError('NOT_FOUND');
    const items = await client.query(`SELECT id AS "policyRevisionId", revision, scope, actions,
            rights_evidence AS "rightsEvidence", reason, created_by AS "createdBy", created_at AS "createdAt"
        FROM resource_source_policy_revisions WHERE source_id = $1
        ORDER BY revision DESC LIMIT $2 OFFSET $3`, [sourceId, limit, offset]);
    const total = await client.query<{ count: number }>(
        'SELECT count(*)::integer AS count FROM resource_source_policy_revisions WHERE source_id = $1', [sourceId]);
    const latest = await client.query<{ revision: number }>(
        'SELECT COALESCE(max(revision), 0)::integer AS revision FROM resource_source_policy_revisions WHERE source_id = $1', [sourceId]);
    const bound = await latestGate(client, sourceScope(sourceId));
    const gateKeys = ['global', SITE_KEY, sourceScope(sourceId)];
    const gates: Array<GateRow | null> = [];
    for (const scopeKey of gateKeys) gates.push(await latestGate(client, scopeKey));
    return {
        items: items.rows,
        total: Number(total.rows[0].count),
        limit,
        offset,
        latestRevision: Number(latest.rows[0].revision),
        boundPolicyRevisionId: bound?.policy_revision_id ?? null,
        gates: gates.map((gate, index) => gateView(gateKeys[index], gate)),
    };
}

export async function getGates(client: PoolClient, scopeKey: string, limit: number, offset: number) {
    if (scopeKey.startsWith('source:')) {
        const sourceId = scopeKey.slice('source:'.length);
        const source = await client.query('SELECT 1 FROM resource_sources WHERE id = $1', [sourceId]);
        if (!source.rowCount) throw new AutomationError('NOT_FOUND');
    }
    const current = await latestGate(client, scopeKey);
    const events = await client.query(`SELECT scope_key AS "scopeKey", gate_version AS "gateVersion", previous_version AS "previousVersion",
            mode, policy_revision_id AS "policyRevisionId", after_message_id AS "afterMessageId",
            actor, reason, request_id AS "requestId", created_at AS "createdAt"
        FROM resource_automation_gate_events WHERE scope_key = $1
        ORDER BY gate_version DESC LIMIT $2 OFFSET $3`, [scopeKey, limit, offset]);
    const total = await client.query<{ count: number }>(
        'SELECT count(*)::integer AS count FROM resource_automation_gate_events WHERE scope_key = $1', [scopeKey]);
    return {
        current: gateView(scopeKey, current),
        latestGateVersion: current ? Number(current.gate_version) : 0,
        items: events.rows,
        total: Number(total.rows[0].count),
        limit,
        offset,
    };
}

export async function lockShadowGates(client: PoolClient, sourceId: string): Promise<null | {
    globalVersion: number;
    siteVersion: number;
    sourceVersion: number;
    policyRevisionId: string | null;
    policy: AutomationPolicy | null;
    afterMessageId: number;
    now: string;
}> {
    const source = await client.query<{ enabled: boolean }>('SELECT enabled FROM resource_sources WHERE id = $1 FOR SHARE', [sourceId]);
    if (!source.rows[0]?.enabled) return null;
    const scopes = ['global', SITE_KEY, sourceScope(sourceId)];
    const locked: Array<GateRow | null> = [];
    for (const scopeKey of scopes) {
        const gate = await client.query<GateRow>(`SELECT event.scope_key, event.gate_version, event.mode,
                event.policy_revision_id, event.after_message_id, event.created_at
            FROM resource_automation_gate_heads head
            JOIN resource_automation_gate_events event
              ON event.scope_key = head.scope_key AND event.gate_version = head.gate_version
            WHERE head.scope_key = $1 FOR SHARE OF head`, [scopeKey]);
        locked.push(gate.rows[0] || null);
    }
    if (locked.some(gate => gate?.mode !== 'shadow')) return null;
    const sourceGate = locked[2];
    if (!sourceGate || sourceGate.after_message_id == null) return null;
    let policy: AutomationPolicy | null = null;
    if (sourceGate.policy_revision_id) {
        const result = await client.query<{
            scope: AutomationPolicy['scope'];
            actions: AutomationPolicy['actions'];
            rights_evidence: AutomationPolicy['rightsEvidence'] | null;
        }>(`SELECT scope, actions, rights_evidence FROM resource_source_policy_revisions
            WHERE source_id = $1 AND id = $2 FOR SHARE`, [sourceId, sourceGate.policy_revision_id]);
        if (!result.rowCount) return null;
        policy = {
            scope: result.rows[0].scope,
            actions: result.rows[0].actions,
            rightsEvidence: result.rows[0].rights_evidence,
        };
    }
    const time = await client.query<{ now: string }>('SELECT clock_timestamp()::text AS now');
    return {
        globalVersion: locked[0]!.gate_version,
        siteVersion: locked[1]!.gate_version,
        sourceVersion: sourceGate.gate_version,
        policyRevisionId: sourceGate.policy_revision_id,
        policy,
        afterMessageId: Number(sourceGate.after_message_id),
        now: time.rows[0].now,
    };
}

export interface ActionGateInput {
    scopeKey: string;
    action: AutomationAction;
    /** 受评目标（来源 ID）；limited 档的确定性分桶依赖它。 */
    targetId?: string | null;
    /** 来源所属站点键；来源作用域继承站点档位时使用，默认 default。 */
    siteKey?: string | null;
    now?: string;
}

export interface ActionGateDecision {
    decision: GrayDecision;
    reason: GrayReasonCode;
    scopeKey: string;
    action: AutomationAction;
    stage: GrayStage;
    rolloutPercent: number;
    bucket: number | null;
    inherited: boolean;
    newSource: boolean;
    gateMode: GateMode;
}

/**
 * 按 (作用域 × 动作) 判定闸门。
 *
 * 判定顺序：
 * 1. 闸门模式上限：作用域链（global → site:{siteKey} → source:{uuid}）上的闸门模式取最严一档，
 *    缺失记录按 paused 处理（失败关闭，与 lockShadowGates 一致）。
 * 2. 灰度分档：来源作用域必须有自己的灰度记录，否则不继承许可（继承到的档位上限压到 shadow）。
 * 3. 档位语义：off → 拒绝；shadow → 只读建议（人工复核）；limited → 确定性百分比灰度；
 *    full → 放行。黑名单优先于白名单与百分比。
 * 4. 回放门槛（§13.7）：允许真实执行（allow）之前，该动作对应的 AI 任务必须有一条
 *    verdict='passed' 的回放评测；否则降级为人工复核并带原因码（不静默放行）。
 */
export async function resolveActionGate(client: PoolClient, input: ActionGateInput): Promise<ActionGateDecision> {
    const scope = parseGrayScopeKey(input.scopeKey);
    const now = input.now ?? (await client.query<{ now: string }>('SELECT clock_timestamp()::text AS now')).rows[0].now;

    let gateMode: GateMode = 'full';
    for (const scopeKey of grayScopeChain(scope, input.siteKey)) {
        const gate = await latestGate(client, scopeKey);
        gateMode = stricterGateMode(gateMode, (gate?.mode ?? 'paused') as GateMode);
    }
    if (gateMode === 'paused') {
        return {
            decision: 'deny', reason: 'GATE_PAUSED', scopeKey: scope.scopeKey, action: input.action,
            stage: 'off', rolloutPercent: 0, bucket: null, inherited: false,
            newSource: scope.kind === 'source', gateMode,
        };
    }

    const own = await findEffectiveGrayRelease(client, scope.scopeKey, input.action, now);
    const ancestors: GrayCandidate[] = [];
    for (const ancestor of grayScopeAncestors(scope, input.siteKey)) {
        const record = await findEffectiveGrayRelease(client, ancestor, input.action, now);
        if (record) {
            ancestors.push({
                scopeKey: record.scopeKey, stage: record.stage, rolloutPercent: record.rolloutPercent,
                allowList: record.allowList, denyList: record.denyList,
            });
        }
    }
    const selection = selectGrayStage({
        scopeKind: scope.kind,
        own: own ? {
            scopeKey: own.scopeKey, stage: own.stage, rolloutPercent: own.rolloutPercent,
            allowList: own.allowList, denyList: own.denyList,
        } : null,
        ancestors,
        cap: gateMode,
    });
    const outcome = decideGrayStage({
        stage: selection.stage,
        rolloutPercent: selection.record?.rolloutPercent ?? 0,
        allowList: selection.record?.allowList ?? [],
        denyList: selection.record?.denyList ?? [],
        targetId: input.targetId ?? null,
        scopeKey: scope.scopeKey,
        action: input.action,
        newSource: selection.newSource,
    });
    // 回放门槛：模型或提示词变化先回放评测再灰度。没有通过的回放评测时降级为人工复核。
    const replayTask = GRAY_ACTION_AI_TASK[input.action];
    let reason: GrayReasonCode = outcome.reason;
    let decision: GrayDecision = outcome.decision;
    if (decision === 'allow' && replayTask) {
        const status = await checkReplayGate(client, { task: replayTask, modelDigest: null, promptVersion: null });
        if (!status.passed) {
            decision = 'review';
            reason = (status.code ?? EVALUATION_CODES.required) as GrayReasonCode;
        }
    }
    return {
        ...outcome,
        decision,
        reason,
        scopeKey: scope.scopeKey,
        action: input.action,
        stage: selection.stage,
        rolloutPercent: selection.record?.rolloutPercent ?? 0,
        inherited: selection.inherited,
        newSource: selection.newSource,
        gateMode,
    };
}
