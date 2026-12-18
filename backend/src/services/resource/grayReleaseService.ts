import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { AutomationError } from './automationError.js';
import { AUTOMATION_ACTIONS, type AutomationAction } from './shadowEvaluator.js';
import { assertReplayGatePassed } from './evaluationReplayService.js';
import type { AiTask } from './aiConfigService.js';

/**
 * M7 动作级灰度分档服务。
 *
 * 灰度分档是既有闸门体系（resource_automation_gate_heads / _events）的扩展：
 * 作用域键沿用 global / site:{siteKey} / source:{uuid}，本表只保存「当前生效的分档配置」，
 * 不另建版本状态机——审批与版本仍由既有闸门事件链承担。
 *
 * 四档语义：off（关闭）→ shadow（只读建议）→ limited（按比例灰度）→ full（全量）。
 *
 * 回放门槛（§13.7）：limited / full 属于「允许真实执行」，必须先有对应 AI 任务的
 * 已通过回放评测；写入路径（upsertGrayRelease）直接拒绝，读取路径
 * （automationGates.resolveActionGate）降级为人工复核。
 */

export const GRAY_STAGES = ['off', 'shadow', 'limited', 'full'] as const;
export type GrayStage = typeof GRAY_STAGES[number];

export const GRAY_DECISIONS = ['allow', 'review', 'deny'] as const;
export type GrayDecision = typeof GRAY_DECISIONS[number];

export const GRAY_REASON_CODES = [
    'GRAY_STAGE_OFF', 'GRAY_STAGE_SHADOW', 'GRAY_STAGE_LIMITED', 'GRAY_STAGE_FULL',
    'GRAY_DENY_LIST', 'GRAY_ALLOW_LIST', 'GRAY_ROLLOUT_EXCLUDED', 'GRAY_TARGET_MISSING',
    'NEW_SOURCE_NOT_INHERITED', 'GATE_PAUSED',
    'EVALUATION_REPLAY_REQUIRED', 'EVALUATION_REPLAY_FAILED',
] as const;
export type GrayReasonCode = typeof GRAY_REASON_CODES[number];

/**
 * 灰度动作对应的 AI 任务（总方案 §13.7「模型或提示词变化先回放评测再灰度」）。
 *
 * - null ⇒ 该动作不依赖模型输出（本地解析），不需要回放门槛；
 * - 其余动作在推进到 limited / full（允许真实执行）之前，
 *   必须有该任务一条 verdict='passed' 的回放评测。
 */
export const GRAY_ACTION_AI_TASK: Record<AutomationAction, AiTask | null> = {
    analyzeLocal: null,
    sendToModel: 'enrich',
    copy: 'enrich',
    modify: 'enrich',
    insertAds: 'ad_detect',
    redistribute: 'image_analyze',
    commercialUse: 'qa',
};

export const GRAY_SCOPE_KINDS = ['global', 'site', 'source'] as const;
export type GrayScopeKind = typeof GRAY_SCOPE_KINDS[number];

export const DEFAULT_SITE_KEY = 'default';
export const SITE_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const SOURCE_SCOPE_PATTERN = /^source:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ACTOR = 'web-admin';

const STAGE_RANK: Record<GrayStage, number> = { off: 0, shadow: 1, limited: 2, full: 3 };

export interface ParsedGrayScope {
    kind: GrayScopeKind;
    scopeKey: string;
    siteKey?: string;
    sourceId?: string;
}

export interface GrayReleaseRecord {
    id: string;
    scopeKey: string;
    action: AutomationAction;
    stage: GrayStage;
    rolloutPercent: number;
    allowList: string[];
    denyList: string[];
    policyRevisionId: string | null;
    effectiveFrom: string;
    effectiveUntil: string | null;
    reason: string;
    createdBy: string;
    createdAt: string;
    updatedAt: string;
}

export interface GrayCandidate {
    scopeKey: string;
    stage: GrayStage;
    rolloutPercent: number;
    allowList: readonly string[];
    denyList: readonly string[];
}

export interface GrayReleaseInput {
    scopeKey: string;
    action: AutomationAction;
    stage: GrayStage;
    rolloutPercent?: number;
    allowList?: string[];
    denyList?: string[];
    policyRevisionId?: string | null;
    effectiveFrom?: string | null;
    effectiveUntil?: string | null;
    reason: string;
    /**
     * 灰度所依据的模型摘要（可选）。
     * 给出时按该 (model, prompt) 组合校验回放；缺省时按任务级校验（该任务存在任意通过的回放）。
     */
    modelDigest?: string | null;
    /** 灰度所依据的提示词版本（可选）。 */
    promptVersion?: string | null;
}

interface GrayReleaseRow {
    id: string;
    scope_key: string;
    action: string;
    stage: string;
    rollout_percent: number;
    allow_list: string[];
    deny_list: string[];
    policy_revision_id: string | null;
    effective_from: Date | string;
    effective_until: Date | string | null;
    reason: string;
    created_by: string;
    created_at: Date | string;
    updated_at: Date | string;
}

function iso(value: Date | string): string {
    return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

/** 解析灰度作用域键；格式非法一律明确失败。 */
export function parseGrayScopeKey(value: unknown): ParsedGrayScope {
    if (typeof value !== 'string') throw new AutomationError('INVALID_INPUT');
    const scopeKey = value.trim();
    if (scopeKey === 'global') return { kind: 'global', scopeKey };
    if (scopeKey.startsWith('site:')) {
        const siteKey = scopeKey.slice('site:'.length);
        if (!SITE_KEY_PATTERN.test(siteKey)) throw new AutomationError('INVALID_INPUT');
        return { kind: 'site', scopeKey, siteKey };
    }
    if (SOURCE_SCOPE_PATTERN.test(scopeKey)) {
        return { kind: 'source', scopeKey: scopeKey.toLowerCase(), sourceId: scopeKey.slice('source:'.length).toLowerCase() };
    }
    throw new AutomationError('INVALID_INPUT');
}

/** 作用域继承链（由近及远）：来源 → 站点 → 全局。 */
export function grayScopeAncestors(scope: ParsedGrayScope, siteKey?: string | null): string[] {
    if (scope.kind === 'global') return [];
    if (scope.kind === 'site') return ['global'];
    return [`site:${siteKey || DEFAULT_SITE_KEY}`, 'global'];
}

/** 作用域闸门链（含自身），与既有闸门作用域键一致。 */
export function grayScopeChain(scope: ParsedGrayScope, siteKey?: string | null): string[] {
    return [...grayScopeAncestors(scope, siteKey), scope.scopeKey];
}

/** 取更严格的一档（off < shadow < limited < full）。 */
export function minGrayStage(left: GrayStage, right: GrayStage): GrayStage {
    return STAGE_RANK[left] <= STAGE_RANK[right] ? left : right;
}

/**
 * 确定性分桶：同一 (scopeKey, action, targetId) 永远落在同一侧。
 * 只使用稳定哈希，不使用随机数或时间。
 */
export function grayRolloutBucket(scopeKey: string, action: string, targetId: string): number {
    const digest = createHash('sha256').update(`${scopeKey}|${action}|${targetId}`).digest('hex');
    return parseInt(digest.slice(0, 8), 16) % 100;
}

export interface GrayStageSelection {
    record: GrayCandidate | null;
    stage: GrayStage;
    inherited: boolean;
    newSource: boolean;
    source: 'own' | 'inherited' | 'none';
}

/**
 * 选择生效分档。
 *
 * - 来源作用域没有自己的灰度记录时，不继承许可：继承到的档位上限压到 shadow（只读建议）。
 * - 全局档位不会让新来源自动获得 limited / full。
 * - cap 是闸门模式给出的档位上限（paused 在调用方提前判定为拒绝）。
 */
export function selectGrayStage(input: {
    scopeKind: GrayScopeKind;
    own: GrayCandidate | null;
    ancestors: readonly GrayCandidate[];
    cap: GrayStage;
}): GrayStageSelection {
    const own = input.own;
    const record = own || input.ancestors[0] || null;
    const inherited = !own;
    if (!record) {
        return { record: null, stage: 'off', inherited: true, newSource: input.scopeKind === 'source', source: 'none' };
    }
    let stage = record.stage;
    const newSource = input.scopeKind === 'source' && !own;
    if (newSource) stage = minGrayStage(stage, 'shadow');
    stage = minGrayStage(stage, input.cap);
    return { record, stage, inherited, newSource, source: own ? 'own' : 'inherited' };
}

export interface GrayStageDecision {
    decision: GrayDecision;
    reason: GrayReasonCode;
    bucket: number | null;
}

/**
 * 按档位判定动作结果。黑名单优先于白名单与百分比。
 */
export function decideGrayStage(input: {
    stage: GrayStage;
    rolloutPercent: number;
    allowList: readonly string[];
    denyList: readonly string[];
    targetId?: string | null;
    scopeKey: string;
    action: string;
    newSource: boolean;
}): GrayStageDecision {
    const targetId = input.targetId || null;
    if (input.stage === 'off') return { decision: 'deny', reason: 'GRAY_STAGE_OFF', bucket: null };
    if (targetId && input.denyList.includes(targetId)) return { decision: 'deny', reason: 'GRAY_DENY_LIST', bucket: null };
    if (input.stage === 'shadow') {
        return { decision: 'review', reason: input.newSource ? 'NEW_SOURCE_NOT_INHERITED' : 'GRAY_STAGE_SHADOW', bucket: null };
    }
    if (input.stage === 'limited') {
        if (!targetId) return { decision: 'review', reason: 'GRAY_TARGET_MISSING', bucket: null };
        if (input.allowList.includes(targetId)) return { decision: 'allow', reason: 'GRAY_ALLOW_LIST', bucket: null };
        const bucket = grayRolloutBucket(input.scopeKey, input.action, targetId);
        if (bucket < input.rolloutPercent) return { decision: 'allow', reason: 'GRAY_STAGE_LIMITED', bucket };
        return { decision: 'review', reason: 'GRAY_ROLLOUT_EXCLUDED', bucket };
    }
    if (targetId && input.allowList.includes(targetId)) {
        return { decision: 'allow', reason: 'GRAY_ALLOW_LIST', bucket: null };
    }
    return { decision: 'allow', reason: 'GRAY_STAGE_FULL', bucket: null };
}

function mapRow(row: GrayReleaseRow): GrayReleaseRecord {
    return {
        id: row.id,
        scopeKey: row.scope_key,
        action: row.action as AutomationAction,
        stage: row.stage as GrayStage,
        rolloutPercent: Number(row.rollout_percent),
        allowList: (row.allow_list || []).map(String),
        denyList: (row.deny_list || []).map(String),
        policyRevisionId: row.policy_revision_id ?? null,
        effectiveFrom: iso(row.effective_from),
        effectiveUntil: row.effective_until == null ? null : iso(row.effective_until),
        reason: row.reason,
        createdBy: row.created_by,
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
    };
}

const GRAY_COLUMNS = `id, scope_key, action, stage, rollout_percent, allow_list, deny_list,
    policy_revision_id, effective_from, effective_until, reason, created_by, created_at, updated_at`;

function toCandidate(record: GrayReleaseRecord): GrayCandidate {
    return {
        scopeKey: record.scopeKey,
        stage: record.stage,
        rolloutPercent: record.rolloutPercent,
        allowList: record.allowList,
        denyList: record.denyList,
    };
}

/** 读取 (scopeKey, action) 当前生效的灰度分档；不在生效窗口内视为不存在。 */
export async function findEffectiveGrayRelease(client: PoolClient, scopeKey: string, action: string, now: string): Promise<GrayReleaseRecord | null> {
    const result = await client.query<GrayReleaseRow>(`SELECT ${GRAY_COLUMNS}
        FROM resource_action_gray_releases
        WHERE scope_key = $1 AND action = $2
          AND effective_from <= $3::timestamptz
          AND (effective_until IS NULL OR effective_until > $3::timestamptz)`,
    [scopeKey, action, now]);
    return result.rows[0] ? mapRow(result.rows[0]) : null;
}

/** 列出灰度分档。 */
export async function listGrayReleases(client: PoolClient, filter: { scopeKey?: string | null; action?: string | null }, limit: number, offset: number) {
    const items = await client.query(`SELECT ${GRAY_COLUMNS}
        FROM resource_action_gray_releases
        WHERE ($1::text IS NULL OR scope_key = $1) AND ($2::text IS NULL OR action = $2)
        ORDER BY scope_key, action LIMIT $3 OFFSET $4`,
    [filter.scopeKey ?? null, filter.action ?? null, limit, offset]);
    const total = await client.query<{ count: number }>(
        `SELECT count(*)::integer AS count FROM resource_action_gray_releases
         WHERE ($1::text IS NULL OR scope_key = $1) AND ($2::text IS NULL OR action = $2)`,
    [filter.scopeKey ?? null, filter.action ?? null]);
    return {
        items: items.rows.map(mapRow),
        total: Number(total.rows[0].count),
        limit,
        offset,
    };
}

function validateInput(body: GrayReleaseInput) {
    parseGrayScopeKey(body.scopeKey);
    if (!(AUTOMATION_ACTIONS as readonly string[]).includes(body.action)) throw new AutomationError('INVALID_INPUT');
    if (!(GRAY_STAGES as readonly string[]).includes(body.stage)) throw new AutomationError('INVALID_INPUT');
    const percent = body.rolloutPercent ?? 0;
    if (!Number.isSafeInteger(percent) || percent < 0 || percent > 100) throw new AutomationError('INVALID_INPUT');
    if (body.stage === 'limited' && percent < 1) throw new AutomationError('INVALID_INPUT');
    if (body.stage !== 'limited' && percent !== 0) throw new AutomationError('INVALID_INPUT');
    const allowList = body.allowList ?? [];
    const denyList = body.denyList ?? [];
    for (const item of [...allowList, ...denyList]) {
        if (typeof item !== 'string' || !UUID_PATTERN.test(item)) throw new AutomationError('INVALID_INPUT');
    }
    if (new Set(allowList).size !== allowList.length || new Set(denyList).size !== denyList.length) throw new AutomationError('INVALID_INPUT');
    // 白名单与黑名单可以同时包含同一来源：判定时黑名单优先（GRAY_DENY_LIST）。
    const reason = (body.reason || '').trim();
    if (reason.length < 1 || reason.length > 200) throw new AutomationError('INVALID_INPUT');
    const effectiveFrom = body.effectiveFrom ? new Date(body.effectiveFrom) : null;
    const effectiveUntil = body.effectiveUntil ? new Date(body.effectiveUntil) : null;
    if (effectiveFrom && !Number.isFinite(effectiveFrom.getTime())) throw new AutomationError('INVALID_INPUT');
    if (effectiveUntil && !Number.isFinite(effectiveUntil.getTime())) throw new AutomationError('INVALID_INPUT');
    if (effectiveFrom && effectiveUntil && effectiveUntil.getTime() <= effectiveFrom.getTime()) throw new AutomationError('INVALID_INPUT');
    return {
        percent: body.stage === 'limited' ? percent : 0,
        allowList: allowList.map(item => item.toLowerCase()),
        denyList: denyList.map(item => item.toLowerCase()),
        reason,
        effectiveFrom: effectiveFrom ? effectiveFrom.toISOString() : null,
        effectiveUntil: effectiveUntil ? effectiveUntil.toISOString() : null,
    };
}

async function writeAudit(client: PoolClient, input: {
    id: string; action: string; actor: string; requestId: string;
    before: Record<string, unknown>; after: Record<string, unknown>; reason: string;
}) {
    await client.query(`INSERT INTO resource_audit_events
        (entity_type, entity_id, action, actor_type, actor_id, request_id, before_summary, after_summary, reason)
        VALUES ('resource_action_gray_release', $1, $2, 'operator', $3, $4, $5::jsonb, $6::jsonb, $7)`,
    [input.id, input.action, input.actor, input.requestId,
        JSON.stringify(input.before), JSON.stringify(input.after), input.reason]);
}

function summary(record: GrayReleaseRecord): Record<string, unknown> {
    return {
        scopeKey: record.scopeKey,
        action: record.action,
        stage: record.stage,
        rolloutPercent: record.rolloutPercent,
        allowList: record.allowList,
        denyList: record.denyList,
        policyRevisionId: record.policyRevisionId,
        effectiveFrom: record.effectiveFrom,
        effectiveUntil: record.effectiveUntil,
    };
}

/**
 * 新建或更新某一 (scopeKey, action) 的灰度分档。
 *
 * 回放门槛（总方案 §13.7）：推进到 limited / full（允许真实执行）之前，
 * 该动作对应的 AI 任务必须有一条 verdict='passed' 的回放评测，否则明确失败并抛稳定错误码。
 * off / shadow（只读建议）不要求回放。
 */
export async function upsertGrayRelease(client: PoolClient, body: GrayReleaseInput, requestId: string) {
    const parsed = validateInput(body);
    const scope = parseGrayScopeKey(body.scopeKey);
    if (body.policyRevisionId) {
        const revision = await client.query('SELECT id FROM resource_source_policy_revisions WHERE id = $1', [body.policyRevisionId]);
        if (!revision.rowCount) throw new AutomationError('NOT_FOUND');
    }
    if (scope.kind === 'source' && scope.sourceId) {
        const source = await client.query('SELECT id FROM resource_sources WHERE id = $1 FOR SHARE', [scope.sourceId]);
        if (!source.rowCount) throw new AutomationError('NOT_FOUND');
    }
    const replayTask = GRAY_ACTION_AI_TASK[body.action];
    if (replayTask && (body.stage === 'limited' || body.stage === 'full')) {
        await assertReplayGatePassed(client, {
            task: replayTask,
            modelDigest: body.modelDigest ?? null,
            promptVersion: body.promptVersion ?? null,
        });
    }
    const existing = await client.query<GrayReleaseRow>(`SELECT ${GRAY_COLUMNS}
        FROM resource_action_gray_releases WHERE scope_key = $1 AND action = $2 FOR UPDATE`,
    [scope.scopeKey, body.action]);
    const before = existing.rows[0] ? mapRow(existing.rows[0]) : null;
    const saved = await client.query<GrayReleaseRow>(`INSERT INTO resource_action_gray_releases
        (scope_key, action, stage, rollout_percent, allow_list, deny_list, policy_revision_id,
         effective_from, effective_until, reason, created_by, request_id, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5::uuid[], $6::uuid[], $7, COALESCE($8::timestamptz, now()), $9::timestamptz,
                $10, $11, $12, now(), now())
        ON CONFLICT (scope_key, action) DO UPDATE SET
            stage = EXCLUDED.stage,
            rollout_percent = EXCLUDED.rollout_percent,
            allow_list = EXCLUDED.allow_list,
            deny_list = EXCLUDED.deny_list,
            policy_revision_id = EXCLUDED.policy_revision_id,
            effective_from = EXCLUDED.effective_from,
            effective_until = EXCLUDED.effective_until,
            reason = EXCLUDED.reason,
            updated_at = now()
        RETURNING ${GRAY_COLUMNS}`,
    [scope.scopeKey, body.action, body.stage, parsed.percent, parsed.allowList, parsed.denyList,
        body.policyRevisionId ?? null, parsed.effectiveFrom, parsed.effectiveUntil, parsed.reason, ACTOR, requestId]);
    const record = mapRow(saved.rows[0]);
    await writeAudit(client, {
        id: record.id, action: before ? 'gray_release_updated' : 'gray_release_created', actor: ACTOR, requestId,
        before: before ? summary(before) : {}, after: summary(record), reason: record.reason,
    });
    return record;
}

/** 撤销某一灰度分档；撤销后该 (scopeKey, action) 不再生效。 */
export async function revokeGrayRelease(client: PoolClient, id: string, body: { reason: string }, requestId: string) {
    const reason = (body.reason || '').trim();
    if (reason.length < 1 || reason.length > 200) throw new AutomationError('INVALID_INPUT');
    const existing = await client.query<GrayReleaseRow>(`SELECT ${GRAY_COLUMNS}
        FROM resource_action_gray_releases WHERE id = $1 FOR UPDATE`, [id]);
    if (!existing.rowCount) throw new AutomationError('NOT_FOUND');
    const before = mapRow(existing.rows[0]);
    await client.query('DELETE FROM resource_action_gray_releases WHERE id = $1', [id]);
    await writeAudit(client, {
        id: before.id, action: 'gray_release_revoked', actor: ACTOR, requestId,
        before: summary(before), after: {}, reason,
    });
    return { id: before.id, scopeKey: before.scopeKey, action: before.action, stage: before.stage, revoked: true, reason };
}
