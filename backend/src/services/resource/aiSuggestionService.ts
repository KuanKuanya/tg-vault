import type { Pool, PoolClient } from 'pg';
import { pool } from '../../db/index.js';
import { transaction } from '../../db/transaction.js';
import type { AiTargetType } from './aiConfigService.js';
import { loadAiTargetRevision, type AiJobRecord } from './aiJobService.js';
import type { AiRejectedField } from './aiSchemas.js';

/**
 * M5 AI 辅助内容理解：建议与采纳（总方案 §13.6、§13.8）。
 *
 * 不变式：
 * 1. 建议只是「候选建议 + 证据 + 人工决策」，模型永不触发发布；
 * 2. 采纳**只允许阶段一**：`draft` / `reviewing` 候选；
 * 3. 人工锁定字段（locked_fields）永远不被覆盖；
 * 4. 采纳事务里写审计与版本检查（乐观并发）；
 * 5. 目标版本在模型返回后发生变化时，建议标记 `stale`，保留供查看但不允许采纳。
 */

/** 建议句柄。 */
export type AiSuggestionDb = Pick<Pool, 'query' | 'connect'> | PoolClient;

/** 建议记录。 */
export interface AiSuggestionRecord {
    id: string;
    jobId: string;
    targetType: AiTargetType;
    targetId: string;
    field: string;
    value: unknown;
    confidence: number | null;
    evidence: unknown[];
    flags: Record<string, unknown>;
    decision: 'proposed' | 'accepted' | 'rejected' | 'stale';
    decidedBy: string | null;
    decidedAt: string | null;
    reviewVersion: number | null;
    createdAt: string;
}

/** 候选字段与模型建议字段的映射。 */
const CANDIDATE_FIELD_MAP: Record<string, string> = {
    title: 'title',
    description: 'description',
    category: 'category',
    resourceType: 'resource_type',
    releaseYear: 'release_year',
    tags: 'tags',
};

const SELECT_COLUMNS = `id, job_id, target_type, target_id, field, value, confidence, evidence, flags,
    decision, decided_by, decided_at, review_version, created_at`;

function mapRow(row: Record<string, unknown>): AiSuggestionRecord {
    return {
        id: String(row.id),
        jobId: String(row.job_id),
        targetType: String(row.target_type) as AiTargetType,
        targetId: String(row.target_id),
        field: String(row.field),
        value: row.value,
        confidence: row.confidence === null || row.confidence === undefined ? null : Number(row.confidence),
        evidence: (row.evidence ?? []) as unknown[],
        flags: (row.flags ?? {}) as Record<string, unknown>,
        decision: String(row.decision) as AiSuggestionRecord['decision'],
        decidedBy: row.decided_by ? String(row.decided_by) : null,
        decidedAt: row.decided_at ? new Date(row.decided_at as string).toISOString() : null,
        reviewVersion: row.review_version === null || row.review_version === undefined
            ? null : Number(row.review_version),
        createdAt: new Date(row.created_at as string).toISOString(),
    };
}

/** 把已校验的模型输出拆成建议行。 */
export function buildSuggestionRows(input: {
    jobId: string;
    targetType: AiTargetType;
    targetId: string;
    output: Record<string, unknown>;
    rejected: AiRejectedField[];
}): Array<{ field: string; value: unknown; confidence: number | null; evidence: unknown[]; flags: Record<string, unknown> }> {
    const rows: Array<{ field: string; value: unknown; confidence: number | null; evidence: unknown[]; flags: Record<string, unknown> }> = [];
    const output = input.output ?? {};

    const textField = (name: string) => {
        const value = output[name] as { value?: unknown; confidence?: number; evidence?: unknown[] } | undefined;
        if (!value || value.value === null || value.value === undefined) return;
        rows.push({
            field: name,
            value: value.value,
            confidence: typeof value.confidence === 'number' ? value.confidence : null,
            evidence: Array.isArray(value.evidence) ? value.evidence : [],
            flags: {},
        });
    };
    textField('title');
    textField('description');
    textField('category');

    const resourceType = output.resourceType as { value?: unknown; confidence?: number; evidence?: unknown[] } | undefined;
    if (resourceType && resourceType.value !== null && resourceType.value !== undefined) {
        rows.push({
            field: 'resourceType',
            value: resourceType.value,
            confidence: typeof resourceType.confidence === 'number' ? resourceType.confidence : null,
            evidence: Array.isArray(resourceType.evidence) ? resourceType.evidence : [],
            flags: {},
        });
    }
    const releaseYear = output.releaseYear as { value?: unknown; confidence?: number; evidence?: unknown[] } | undefined;
    if (releaseYear && releaseYear.value !== null && releaseYear.value !== undefined) {
        rows.push({
            field: 'releaseYear',
            value: releaseYear.value,
            confidence: typeof releaseYear.confidence === 'number' ? releaseYear.confidence : null,
            evidence: Array.isArray(releaseYear.evidence) ? releaseYear.evidence : [],
            flags: {},
        });
    }
    const tags = output.tags as Array<{ value?: unknown; confidence?: number; evidence?: unknown[] }> | undefined;
    if (Array.isArray(tags) && tags.length) {
        rows.push({
            field: 'tags',
            value: tags.map(tag => tag.value),
            confidence: null,
            evidence: tags.flatMap(tag => (Array.isArray(tag.evidence) ? tag.evidence : [])),
            flags: {},
        });
    }
    const imageType = output.imageType as { value?: unknown; confidence?: number } | undefined;
    if (imageType && imageType.value !== undefined && imageType.value !== null) {
        rows.push({
            field: 'imageType',
            value: imageType.value,
            confidence: typeof imageType.confidence === 'number' ? imageType.confidence : null,
            evidence: [],
            flags: {},
        });
    }
    const contentCategory = output.contentCategory as { value?: unknown; confidence?: number } | undefined;
    if (contentCategory && contentCategory.value !== undefined && contentCategory.value !== null) {
        rows.push({
            field: 'contentCategory',
            value: contentCategory.value,
            confidence: typeof contentCategory.confidence === 'number' ? contentCategory.confidence : null,
            evidence: [],
            flags: {},
        });
    }
    const imageTags = output.tags as Array<{ value?: unknown; confidence?: number }> | undefined;
    if (Array.isArray(imageTags) && imageTags.length && rows.every(row => row.field !== 'tags')) {
        rows.push({
            field: 'tags',
            value: imageTags.map(tag => tag.value),
            confidence: null,
            evidence: [],
            flags: {},
        });
    }
    const flags = output.flags as Array<{ type?: unknown; detail?: unknown; evidence?: unknown[] }> | undefined;
    if (Array.isArray(flags) && flags.length) {
        rows.push({
            field: 'flags',
            value: flags.map(flag => ({ type: flag.type, detail: flag.detail })),
            confidence: null,
            evidence: flags.flatMap(flag => (Array.isArray(flag.evidence) ? flag.evidence : [])),
            flags: {},
        });
    }
    return rows;
}

/**
 * 写入建议行（调用方负责事务边界：应与「标记任务成功」在同一事务内提交）。
 *
 * 带 `leaseToken` 时做租约栅栏（P1-01）：租约过期被他人重领后，原 worker 不得再写建议，
 * 否则同一条建议会出现两份互相矛盾的结论。
 */
export async function insertAiSuggestions(
    client: Pick<Pool, 'query'> | PoolClient,
    input: {
        jobId: string;
        targetType: AiTargetType;
        targetId: string;
        output: Record<string, unknown>;
        rejected: AiRejectedField[];
        reviewVersion?: number | null;
        leaseToken?: string | null;
    },
): Promise<AiSuggestionRecord[]> {
    if (input.leaseToken) {
        const held = await client.query(
            `SELECT 1 FROM resource_ai_jobs WHERE id = $1 AND lease_token = $2`, [input.jobId, input.leaseToken]);
        if (!held.rowCount) {
            throw new AiAdoptionError('AI_LEASE_LOST', 'AI 任务租约已失效，不能写入建议', 409);
        }
    }
    const rows = buildSuggestionRows(input);
    const created: AiSuggestionRecord[] = [];
    for (const row of rows) {
        const result = await client.query(`INSERT INTO resource_ai_suggestions
                (job_id, target_type, target_id, field, value, confidence, evidence, flags, review_version)
            VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7::jsonb, $8::jsonb, $9)
            RETURNING ${SELECT_COLUMNS}`,
        [input.jobId, input.targetType, input.targetId, row.field, JSON.stringify(row.value ?? null),
            row.confidence, JSON.stringify(row.evidence), JSON.stringify(row.flags), input.reviewVersion ?? null]);
        if (result.rowCount) created.push(mapRow(result.rows[0]));
    }
    if (input.rejected.length) {
        await client.query(`INSERT INTO resource_ai_suggestions
                (job_id, target_type, target_id, field, value, confidence, evidence, flags)
            VALUES ($1, $2, $3, 'rejected_fields', $4::jsonb, NULL, '[]'::jsonb, $5::jsonb)`,
        [input.jobId, input.targetType, input.targetId,
            JSON.stringify(input.rejected.map(item => item.field)),
            JSON.stringify({ rejected: input.rejected })]);
    }
    return created;
}

/** 建议列表过滤条件。 */
export interface AiSuggestionListFilter {
    targetType?: AiTargetType;
    targetId?: string;
    decision?: 'proposed' | 'accepted' | 'rejected' | 'stale';
    jobId?: string;
    limit?: number;
}

/** 列出建议。 */
export async function listAiSuggestions(
    filter: AiSuggestionListFilter = {},
    database: Pick<Pool, 'query'> = pool,
): Promise<AiSuggestionRecord[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (filter.targetType) { params.push(filter.targetType); conditions.push(`target_type = $${params.length}`); }
    if (filter.targetId) { params.push(filter.targetId); conditions.push(`target_id = $${params.length}`); }
    if (filter.decision) { params.push(filter.decision); conditions.push(`decision = $${params.length}`); }
    if (filter.jobId) { params.push(filter.jobId); conditions.push(`job_id = $${params.length}`); }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    params.push(Math.min(200, Math.max(1, Math.floor(filter.limit ?? 50))));
    const result = await database.query(
        `SELECT ${SELECT_COLUMNS} FROM resource_ai_suggestions ${where} ORDER BY created_at DESC LIMIT $${params.length}`,
        params);
    return result.rows.map(mapRow);
}

/** 读取任务下的建议。 */
export async function listAiJobSuggestions(
    jobId: string,
    database: Pick<Pool, 'query'> = pool,
): Promise<AiSuggestionRecord[]> {
    const result = await database.query(
        `SELECT ${SELECT_COLUMNS} FROM resource_ai_suggestions WHERE job_id = $1 ORDER BY created_at ASC`, [jobId]);
    return result.rows.map(mapRow);
}

/** 标记任务下的建议为 stale（目标版本已变化，保留查看但不可采纳）。 */
export async function markAiSuggestionsStale(
    jobId: string,
    database: Pick<Pool, 'query'> = pool,
): Promise<number> {
    const result = await database.query(
        `UPDATE resource_ai_suggestions SET decision = 'stale' WHERE job_id = $1 AND decision = 'proposed'`, [jobId]);
    return result.rowCount ?? 0;
}

/** 采纳结果。 */
export interface AiAcceptResult {
    accepted: string[];
    skipped: Array<{ id: string; reason: string }>;
    applied: Record<string, unknown>;
}

/** 采纳入参。 */
export interface AiAcceptInput {
    jobId: string;
    suggestionIds: string[];
    expectedReviewVersion?: number;
    actor: string;
    requestId?: string;
}

function mergeTags(existing: unknown, incoming: unknown): string[] {
    const current = Array.isArray(existing) ? existing.filter(item => typeof item === 'string') : [];
    const next = Array.isArray(incoming) ? incoming.filter(item => typeof item === 'string') : [];
    const merged: string[] = [];
    const seen = new Set<string>();
    for (const tag of [...current, ...next]) {
        const key = tag.trim().toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        merged.push(tag.trim());
        if (merged.length >= 20) break;
    }
    return merged;
}

/**
 * 采纳建议。
 *
 * 规则：
 * - 只有 `draft` / `reviewing` 候选可采纳；其它状态整体跳过；
 * - 人工锁定字段跳过；
 * - **必须以 AI 任务记录的 `target_revision` 为准**（P1-01）：任务版本与目标当前版本不一致时
 *   整体冲突（409）。这条校验**不可省略**——不传 `expectedReviewVersion` 也会执行，
 *   过期建议永远不能覆盖目标；
 * - `expectedReviewVersion` 是调用方可选的额外断言：不一致时同样 409；
 * - 采纳事务里写候选更新、审计事件与建议决策。
 */
export async function acceptAiSuggestions(
    input: AiAcceptInput,
    database: Pick<Pool, 'query' | 'connect'> = pool,
): Promise<AiAcceptResult> {
    return await transaction(database, async (client) => {
        const jobResult = await client.query(
            `SELECT id, target_type, target_id, target_revision, status FROM resource_ai_jobs WHERE id = $1`,
            [input.jobId]);
        const job = jobResult.rows[0] as {
            id: string; target_type: AiTargetType; target_id: string; target_revision: string; status: string;
        } | undefined;
        if (!job) throw new AiAdoptionError('AI_JOB_NOT_FOUND', 'AI 任务不存在', 404);
        if (job.status !== 'succeeded') {
            throw new AiAdoptionError('AI_JOB_NOT_ADOPTABLE', '只有已完成的 AI 任务可以采纳建议', 409);
        }
        if (job.target_type !== 'candidate') {
            throw new AiAdoptionError('AI_TARGET_NOT_ADOPTABLE', '当前只支持候选采纳', 409);
        }
        const candidateResult = await client.query(`SELECT id, title, description, category, resource_type,
                release_year, tags, status, locked_fields, review_version
            FROM resource_candidates WHERE id = $1 FOR UPDATE`, [job.target_id]);
        const candidate = candidateResult.rows[0] as Record<string, unknown> | undefined;
        if (!candidate) throw new AiAdoptionError('AI_TARGET_NOT_FOUND', '候选不存在', 404);
        const status = String(candidate.status);
        if (status !== 'draft' && status !== 'reviewing') {
            throw new AiAdoptionError('AI_TARGET_NOT_ADOPTABLE', `候选当前状态为 ${status}，只有 draft/reviewing 可以采纳`, 409);
        }
        const currentReviewVersion = Number(candidate.review_version ?? 1);
        // P1-01：以任务记录的版本为准做过期判定（不可省略）。
        const currentTargetRevision = await loadAiTargetRevision(job.target_type, job.target_id, client);
        if (!currentTargetRevision) {
            throw new AiAdoptionError('AI_TARGET_REVISION_UNKNOWN',
                '无法读取目标当前修订号，不能确认建议是否仍然有效', 409);
        }
        if (currentTargetRevision !== job.target_revision) {
            throw new AiAdoptionError('AI_REVIEW_VERSION_CONFLICT',
                `目标修订已变化（任务基于 ${job.target_revision}，当前 ${currentTargetRevision}），过期建议不能覆盖`, 409);
        }
        if (input.expectedReviewVersion !== undefined && input.expectedReviewVersion !== currentReviewVersion) {
            throw new AiAdoptionError('AI_REVIEW_VERSION_CONFLICT',
                `候选复核版本已变化（当前 ${currentReviewVersion}）`, 409);
        }
        const locked = new Set((Array.isArray(candidate.locked_fields) ? candidate.locked_fields : [])
            .filter(item => typeof item === 'string'));

        const suggestions = await client.query(`SELECT id, field, value, decision FROM resource_ai_suggestions
            WHERE job_id = $1 AND id = ANY($2::uuid[]) ORDER BY created_at ASC`,
        [input.jobId, input.suggestionIds]);
        const accepted: string[] = [];
        const skipped: Array<{ id: string; reason: string }> = [];
        const applied: Record<string, unknown> = {};
        const updates: string[] = [];
        const values: unknown[] = [];

        for (const row of suggestions.rows as Array<{ id: string; field: string; value: unknown; decision: string }>) {
            // 只有待决策（proposed）的建议可以采纳；已过时（stale）、已采纳或已拒绝的建议必须跳过。
            if (row.decision !== 'proposed') {
                skipped.push({
                    id: row.id,
                    reason: row.decision === 'stale' ? 'AI_SUGGESTION_STALE' : 'AI_SUGGESTION_ALREADY_DECIDED',
                });
                continue;
            }
            const column = CANDIDATE_FIELD_MAP[row.field];
            if (!column) {
                skipped.push({ id: row.id, reason: 'field_not_adoptable' });
                continue;
            }
            if (locked.has(row.field) || locked.has(column)) {
                skipped.push({ id: row.id, reason: 'field_locked_by_operator' });
                continue;
            }
            if (column === 'tags') {
                const merged = mergeTags(candidate.tags, row.value);
                values.push(JSON.stringify(merged));
                updates.push(`tags = $${values.length + 1}::jsonb`);
                applied.tags = merged;
            } else if (column === 'release_year') {
                const year = Number(row.value);
                if (!Number.isInteger(year)) {
                    skipped.push({ id: row.id, reason: 'value_invalid' });
                    continue;
                }
                values.push(year);
                updates.push(`release_year = $${values.length + 1}`);
                applied.releaseYear = year;
            } else {
                const text = typeof row.value === 'string' ? row.value : String(row.value ?? '');
                if (!text.trim()) {
                    skipped.push({ id: row.id, reason: 'value_empty' });
                    continue;
                }
                values.push(text);
                updates.push(`${column} = $${values.length + 1}`);
                applied[row.field] = text;
            }
            accepted.push(row.id);
        }

        if (accepted.length) {
            values.push(currentReviewVersion + 1);
            const reviewVersionParam = `$${values.length + 1}`;
            await client.query(`UPDATE resource_candidates SET ${updates.join(', ')},
                    review_version = ${reviewVersionParam}, updated_at = now()
                WHERE id = $1`, [job.target_id, ...values]);
            await client.query(`INSERT INTO resource_audit_events
                    (entity_type, entity_id, action, actor_type, actor_id, request_id, before_summary, after_summary, reason)
                VALUES ('candidate', $1, 'ai_suggestion_accept', 'operator', $2, $3, $4::jsonb, $5::jsonb, '采纳 AI 建议')`,
            [job.target_id, input.actor, input.requestId ?? null,
                JSON.stringify({ reviewVersion: currentReviewVersion }),
                JSON.stringify({ reviewVersion: currentReviewVersion + 1, applied })]);
            await client.query(`UPDATE resource_ai_suggestions
                SET decision = 'accepted', decided_by = $2, decided_at = now(), review_version = $3
                WHERE id = ANY($1::uuid[])`, [accepted, input.actor, currentReviewVersion + 1]);
        }
        return { accepted, skipped, applied };
    });
}

/** 拒绝建议。 */
export async function rejectAiSuggestions(
    input: { jobId: string; suggestionIds: string[]; reason?: string; actor: string },
    database: Pick<Pool, 'query'> = pool,
): Promise<{ rejected: string[] }> {
    const result = await database.query(`UPDATE resource_ai_suggestions
        SET decision = 'rejected', decided_by = $3, decided_at = now()
        WHERE job_id = $1 AND id = ANY($2::uuid[]) AND decision IN ('proposed','stale')
        RETURNING id`,
    [input.jobId, input.suggestionIds, input.actor]);
    return { rejected: (result.rows as Array<{ id: string }>).map(row => row.id) };
}

/** 采纳相关错误（带稳定错误码）。 */
export class AiAdoptionError extends Error {
    readonly statusCode: number;
    readonly code: string;

    constructor(code: string, message: string, statusCode = 400) {
        super(message);
        this.name = 'AiAdoptionError';
        this.code = code;
        this.statusCode = statusCode;
    }
}
