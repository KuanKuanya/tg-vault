import type { Pool, PoolClient } from 'pg';
import { pool } from '../../db/index.js';
import { findEffectiveFreezes, resolveCandidateFreezeScopes, type FreezeScope } from './freezeGate.js';
import type { AiConfig, AiSourceSetting, AiTargetType, AiTask } from './aiConfigService.js';

/**
 * M5 AI 辅助内容理解：发送条件门禁（总方案 §13.6）。
 *
 * 发送条件（必须全部满足，缺一不可）：
 *   1. 全局 AI 开关开启；
 *   2. 来源级 AI 开关开启（来源级开关只能收紧，不能覆盖策略拒绝）；
 *   3. `sendToModel` 策略明确允许（allow），且在资源类型范围与有效期内，
 *      授权证据（rights_evidence）覆盖 sendToModel 且未过期；
 *   4. 目标未冻结、未拒绝；
 *   5. 对应模型能力开启且已配置；
 *   6. 本次预算充足。
 *
 * 入队时检查一次，**实际发送给模型前再检查一次**；排队期间授权被撤销、过期、
 * 来源暂停或目标冻结时，任务必须标记取消/superseded，不得发送，
 * 也不得把缓存结果当作当前授权继续应用。
 */

/** 门禁句柄。 */
export type AiGateDb = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

/** 目标域错误（带稳定错误码）。 */
export class AiTargetError extends Error {
    readonly statusCode: number;
    readonly code: string;

    constructor(code: string, message: string, statusCode = 409) {
        super(message);
        this.name = 'AiTargetError';
        this.code = code;
        this.statusCode = statusCode;
    }
}

/**
 * 分类白名单。
 *
 * Halo 的分类 displayName 存放在站点侧，本仓库没有权威副本；
 * 这里退而使用**候选表里已经在用的分类集合**（运营已经认可的分类）作为白名单，
 * 避免模型凭空造出站点上不存在的分类。返回空数组表示暂不校验分类。
 */
export async function loadAiCategoryWhitelist(database: AiGateDb = pool): Promise<string[]> {
    const result = await database.query(`SELECT DISTINCT category FROM resource_candidates
        WHERE category IS NOT NULL AND btrim(category) <> '' ORDER BY category LIMIT 200`);
    return result.rows.map(row => String(row.category));
}

/** 发送判定结果。 */
export interface AiSendDecision {
    allowed: boolean;
    code: string;
    reason: string;
}

/** 目标上下文（由数据库读出）。 */
export interface AiTargetContext {
    targetType: AiTargetType;
    targetId: string;
    sourceId: string | null;
    sourceEnabled: boolean;
    resourceType: string | null;
    targetStatus: string | null;
    frozen: boolean;
}

/** 来源策略快照（最新一条 policy revision）。 */
export interface AiPolicySnapshot {
    revision: number;
    scope: {
        siteKey?: string;
        resourceTypes?: string[];
        validFrom?: string;
        validUntil?: string;
    };
    actions: Record<string, string | undefined>;
    rightsEvidence: null | {
        ref?: string;
        actions?: string[];
        validFrom?: string;
        validUntil?: string;
    };
}

/** 读取来源的最新策略快照。 */
export async function loadAiPolicySnapshot(sourceId: string, database: AiGateDb = pool): Promise<AiPolicySnapshot | null> {
    const result = await database.query(`SELECT revision, scope, actions, rights_evidence
        FROM resource_source_policy_revisions
        WHERE source_id = $1
        ORDER BY revision DESC LIMIT 1`, [sourceId]);
    const row = result.rows[0];
    if (!row) return null;
    return {
        revision: Number(row.revision),
        scope: (row.scope ?? {}) as AiPolicySnapshot['scope'],
        actions: (row.actions ?? {}) as Record<string, string | undefined>,
        rightsEvidence: (row.rights_evidence ?? null) as AiPolicySnapshot['rightsEvidence'],
    };
}

/**
 * P0-02：候选的冻结范围按**单一真相源**（`freezeGate`）解析：
 * 候选 + 主档 + 发行版本 + 来源。
 *
 * 此前只查 `scope_type = 'candidate'`，主档 / 版本 / 来源被冻结时 AI 仍会继续发送，
 * 与分发、发布路径的冻结口径不一致。
 */
async function isCandidateFrozen(
    database: AiGateDb,
    candidateId: string,
    sourceId: string | null,
): Promise<boolean> {
    const scopes: FreezeScope[] = await resolveCandidateFreezeScopes(database, candidateId);
    if (sourceId) scopes.push({ scopeType: 'source', scopeId: String(sourceId) });
    const blocks = await findEffectiveFreezes(database, scopes);
    return blocks.length > 0;
}

/** 通用冻结判定（按给定范围查 `resource_freeze_records`）。 */
async function isFrozen(database: AiGateDb, scopes: FreezeScope[]): Promise<boolean> {
    const blocks = await findEffectiveFreezes(database, scopes);
    return blocks.length > 0;
}

/**
 * 读取目标上下文（来源、状态、冻结情况）。
 *
 * 目标不存在时返回 null，由调用方按「目标不存在」处理（不得当成可发送）。
 */
export async function loadAiTargetContext(
    targetType: AiTargetType,
    targetId: string,
    database: AiGateDb = pool,
): Promise<AiTargetContext | null> {
    if (targetType === 'candidate') {
        const result = await database.query(`SELECT c.id, c.source_id, c.resource_type, c.status,
                s.enabled AS source_enabled
            FROM resource_candidates c
            LEFT JOIN resource_sources s ON s.id = c.source_id
            WHERE c.id = $1`, [targetId]);
        const row = result.rows[0];
        if (!row) return null;
        const sourceId = row.source_id ? String(row.source_id) : null;
        return {
            targetType,
            targetId: String(row.id),
            sourceId,
            sourceEnabled: row.source_enabled === true,
            resourceType: row.resource_type ? String(row.resource_type) : null,
            targetStatus: row.status ? String(row.status) : null,
            frozen: await isCandidateFrozen(database, String(row.id), sourceId),
        };
    }
    // image_usage 属于 M6 图片域；该表尚未落地时明确判定为不可发送，而不是静默放行。
    const table = await database.query(`SELECT to_regclass('public.resource_image_usages') AS reg`);
    if (!table.rows[0]?.reg) {
        throw new AiTargetError('AI_IMAGE_USAGE_TABLE_MISSING',
            '图片 usage 域尚未落地，暂不支持对图片 usage 发起 AI 任务');
    }
    const result = await database.query(`SELECT u.id, u.source_id, u.review_state,
            s.enabled AS source_enabled
        FROM resource_image_usages u
        LEFT JOIN resource_sources s ON s.id = u.source_id
        WHERE u.id = $1`, [targetId]);
    const row = result.rows[0];
    if (!row) return null;
    const usageSourceId = row.source_id ? String(row.source_id) : null;
    const freezeScopes: FreezeScope[] = [{ scopeType: 'image_usage', scopeId: String(row.id) }];
    if (usageSourceId) freezeScopes.push({ scopeType: 'source', scopeId: usageSourceId });
    return {
        targetType,
        targetId: String(row.id),
        sourceId: usageSourceId,
        sourceEnabled: row.source_enabled === true,
        resourceType: null,
        targetStatus: row.review_state ? String(row.review_state) : null,
        frozen: await isFrozen(database, freezeScopes),
    };
}

/** 统计今日已创建的 AI 任务数（预算口径）。 */
export async function countAiJobsToday(database: AiGateDb = pool): Promise<number> {
    const result = await database.query(
        `SELECT count(*)::integer AS count FROM resource_ai_jobs WHERE created_at >= date_trunc('day', now())`,
    );
    return Number(result.rows[0]?.count ?? 0);
}

function withinWindow(now: Date, from?: string, until?: string): boolean {
    if (from) {
        const start = new Date(from).getTime();
        if (!Number.isFinite(start) || now.getTime() < start) return false;
    }
    if (until) {
        const end = new Date(until).getTime();
        if (!Number.isFinite(end) || now.getTime() > end) return false;
    }
    return true;
}

function deny(code: string, reason: string): AiSendDecision {
    return { allowed: false, code, reason };
}

/** 门禁入参。 */
export interface AiSendConditionsInput {
    config: AiConfig;
    task: AiTask;
    target: AiTargetContext;
    sourceSettings: AiSourceSetting | undefined;
    policy: AiPolicySnapshot | null;
    dailyUsage: number;
    now?: Date;
}

/**
 * 评估发送条件。
 *
 * 返回第一条不满足的条件（顺序即优先级），便于运营看到「为什么没发」。
 */
export function evaluateAiSendConditions(input: AiSendConditionsInput): AiSendDecision {
    const now = input.now ?? new Date();
    const { config, task, target, sourceSettings, policy } = input;

    if (!config.enabled) return deny('AI_GLOBAL_DISABLED', 'AI 全局开关未开启，不产生任何外部请求');
    if (!sourceSettings?.enabled) return deny('AI_SOURCE_DISABLED', '来源级 AI 开关未开启');
    if (!target.sourceEnabled) return deny('AI_SOURCE_PAUSED', '来源已暂停');
    if (!policy) return deny('AI_POLICY_MISSING', '来源没有可用的策略修订');
    if (policy.actions.sendToModel !== 'allow') {
        return deny('AI_POLICY_DENIED', '来源策略未明确允许 sendToModel');
    }
    const scopeTypes = policy.scope.resourceTypes;
    if (Array.isArray(scopeTypes) && scopeTypes.length && target.resourceType
        && !scopeTypes.includes(target.resourceType)) {
        return deny('AI_POLICY_OUT_OF_SCOPE', '目标资源类型不在策略允许范围内');
    }
    if (!withinWindow(now, policy.scope.validFrom, policy.scope.validUntil)) {
        return deny('AI_POLICY_EXPIRED', '来源策略不在有效期内');
    }
    const evidence = policy.rightsEvidence;
    if (!evidence) return deny('AI_RIGHTS_EVIDENCE_MISSING', '来源缺少授权证据');
    if (Array.isArray(evidence.actions) && !evidence.actions.includes('sendToModel')) {
        return deny('AI_RIGHTS_EVIDENCE_MISSING', '授权证据未覆盖 sendToModel');
    }
    if (!withinWindow(now, evidence.validFrom, evidence.validUntil)) {
        return deny('AI_RIGHTS_EVIDENCE_EXPIRED', '授权证据已过期');
    }
    if (target.frozen) return deny('AI_TARGET_FROZEN', '目标已冻结');
    if (target.targetStatus === 'rejected') return deny('AI_TARGET_REJECTED', '目标已被拒绝');

    if (task === 'image_analyze') {
        if (!config.allowImageAnalysis) return deny('AI_CAPABILITY_DISABLED', '图片分析能力未开启');
        if (!config.visionModel.trim()) return deny('AI_MODEL_NOT_CONFIGURED', '未配置视觉模型');
    } else if (task === 'embedding') {
        if (!config.embeddingModel.trim()) return deny('AI_MODEL_NOT_CONFIGURED', '未配置 embedding 模型');
    } else if (!config.textModel.trim()) {
        return deny('AI_MODEL_NOT_CONFIGURED', '未配置文本模型');
    }

    if (input.dailyUsage >= config.dailyJobLimit) {
        return deny('AI_BUDGET_EXHAUSTED', '今日 AI 任务预算已用尽');
    }
    return { allowed: true, code: 'AI_SEND_ALLOWED', reason: '发送条件全部满足' };
}
