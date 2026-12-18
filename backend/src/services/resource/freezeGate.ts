import type { Pool, PoolClient } from 'pg';

/**
 * P0-02 冻结闸门（总方案 §11.3 冻结与投诉、§16.2 通用门禁）。
 *
 * 权威事实来自 `resource_freeze_records`：**只有 `state = 'frozen'` 的记录代表当前生效的冻结**，
 * `released` 不再生效（`resourceLifecycleService.ts` 的权威性约定）。
 *
 * 关键语义（P0-02 的验收要求）：
 * - 冻结不只阻断「新发起」的写入，**已排队但尚未发出的发布同样不得继续发送**；
 * - 因此闸门必须落在**真正发起远端写入之前**，而不只是入队之前；
 * - 冻结只阻断**新的对外写入**，不影响撤回、下架、清理与对账（总方案 §15.2）。
 *
 * 本模块只读台账，不做网络请求，不写凭据、分享链接与提取码。
 */

/** 冻结范围类型（与 `resource_freeze_records.scope_type` 的 CHECK 一致）。 */
export type FreezeScopeType =
    | 'candidate' | 'master' | 'edition' | 'image_usage' | 'image_blob'
    | 'share' | 'source' | 'asset_set' | 'publication';

/** 一个待判定的冻结范围。 */
export interface FreezeScope {
    scopeType: FreezeScopeType;
    scopeId: string;
}

/** 生效中的冻结事实。 */
export interface FreezeBlock {
    scopeType: FreezeScopeType;
    scopeId: string;
    reasonCode: string;
    reason: string | null;
    takedownRequestId: string | null;
    frozenAt: string | null;
}

/** 冻结阻断错误：稳定错误码 `FROZEN_BLOCKED`，附带全部命中的冻结事实。 */
export class FreezeBlockedError extends Error {
    readonly statusCode = 409;
    readonly code = 'FROZEN_BLOCKED';
    readonly blocks: FreezeBlock[];

    constructor(blocks: FreezeBlock[]) {
        const scopes = blocks.map(block => `${block.scopeType}:${block.scopeId}`).join(', ');
        super(`内容已被冻结，不得继续发布或分发（命中范围：${scopes}）`);
        this.name = 'FreezeBlockedError';
        this.blocks = blocks;
    }
}

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

const FREEZE_COLUMNS = 'scope_type, scope_id, reason_code, reason, takedown_request_id, frozen_at';

/**
 * 批量查找当前生效的冻结。
 *
 * 只认 `state = 'frozen'`；`released` 的历史记录不再阻断。
 * 读库失败直接抛出——没有证据不是好证据，不得回落成「没被冻结」。
 */
export async function findEffectiveFreezes(db: Queryable, scopes: readonly FreezeScope[]): Promise<FreezeBlock[]> {
    const unique = new Map<string, FreezeScope>();
    for (const scope of scopes) {
        if (!scope?.scopeId) continue;
        unique.set(`${scope.scopeType}\0${scope.scopeId}`, scope);
    }
    if (!unique.size) return [];
    const list = [...unique.values()];
    const result = await db.query<{
        scope_type: FreezeScopeType; scope_id: string; reason_code: string; reason: string | null;
        takedown_request_id: string | null; frozen_at: string | null;
    }>(
        `SELECT ${FREEZE_COLUMNS} FROM resource_freeze_records
         WHERE state = 'frozen'
           AND (scope_type, scope_id) IN (SELECT * FROM unnest($1::text[], $2::uuid[]))`,
    [list.map(scope => scope.scopeType), list.map(scope => scope.scopeId)]);
    return result.rows.map(row => ({
        scopeType: row.scope_type,
        scopeId: String(row.scope_id),
        reasonCode: row.reason_code,
        reason: row.reason,
        takedownRequestId: row.takedown_request_id ? String(row.takedown_request_id) : null,
        frozenAt: row.frozen_at ? new Date(row.frozen_at).toISOString() : null,
    }));
}

/**
 * 断言给定范围没有生效冻结。
 *
 * 命中冻结时抛 `FreezeBlockedError`（409 `FROZEN_BLOCKED`），绝不静默放行。
 */
export async function assertNotFrozen(db: Queryable, scopes: readonly FreezeScope[]): Promise<void> {
    const blocks = await findEffectiveFreezes(db, scopes);
    if (blocks.length) throw new FreezeBlockedError(blocks);
}

/**
 * 候选涉及的冻结范围：候选本身 + 它绑定的主档 + 发行版本。
 *
 * 一个候选可以同时绑定多个主档（重复聚类未裁决），因此全部范围都要查。
 */
export async function resolveCandidateFreezeScopes(db: Queryable, candidateId: string): Promise<FreezeScope[]> {
    const scopes: FreezeScope[] = [{ scopeType: 'candidate', scopeId: candidateId }];
    const result = await db.query<{ master_id: string; edition_id: string }>(
        `SELECT master_id, edition_id FROM resource_master_bindings WHERE candidate_id = $1`, [candidateId]);
    for (const row of result.rows) {
        scopes.push({ scopeType: 'master', scopeId: String(row.master_id) });
        scopes.push({ scopeType: 'edition', scopeId: String(row.edition_id) });
    }
    return scopes;
}

/**
 * 发布绑定涉及的冻结范围：绑定本身 + 主档 + 候选 + 主档下的发行版本。
 */
export async function resolveBindingFreezeScopes(db: Queryable, bindingId: string): Promise<FreezeScope[]> {
    const scopes: FreezeScope[] = [{ scopeType: 'publication', scopeId: bindingId }];
    const result = await db.query<{ master_id: string; candidate_id: string | null }>(
        `SELECT master_id, candidate_id FROM resource_publication_bindings WHERE id = $1`, [bindingId]);
    const row = result.rows[0];
    if (!row) return scopes;
    scopes.push({ scopeType: 'master', scopeId: String(row.master_id) });
    if (row.candidate_id) scopes.push({ scopeType: 'candidate', scopeId: String(row.candidate_id) });
    const editions = await db.query<{ id: string }>(
        `SELECT id FROM resource_editions WHERE master_id = $1`, [row.master_id]);
    for (const edition of editions.rows) scopes.push({ scopeType: 'edition', scopeId: String(edition.id) });
    return scopes;
}

/**
 * 分发计划涉及的冻结范围：候选 + 资产集 + 来源 + 主档 + 发行版本。
 *
 * 来源范围同样要查：来源被冻结（例如来源被投诉）时其派生内容不得继续分发。
 */
export async function resolveDistributionFreezeScopes(db: Queryable, planId: string): Promise<FreezeScope[]> {
    const scopes: FreezeScope[] = [];
    const result = await db.query<{
        candidate_id: string; asset_set_id: string; source_id: string | null;
    }>(
        `SELECT plan.candidate_id, plan.asset_set_id, candidate.source_id
         FROM resource_distribution_plans plan
         JOIN resource_candidates candidate ON candidate.id = plan.candidate_id
         WHERE plan.id = $1`, [planId]);
    const row = result.rows[0];
    if (!row) return scopes;
    scopes.push({ scopeType: 'candidate', scopeId: String(row.candidate_id) });
    scopes.push({ scopeType: 'asset_set', scopeId: String(row.asset_set_id) });
    if (row.source_id) scopes.push({ scopeType: 'source', scopeId: String(row.source_id) });
    scopes.push(...await resolveCandidateFreezeScopes(db, String(row.candidate_id)));
    return scopes;
}

/**
 * 按候选判定是否被冻结的 SQL 谓词。
 *
 * 直接嵌进 worker 的领取 SQL，保证「冻结之后已排队的发布也不会被领取」。
 * 判定范围与 `resolveCandidateFreezeScopes` 一致：候选 + 主档 + 发行版本 + 来源。
 */
export function candidateFrozenPredicate(eventAlias: string, candidateColumn: string): string {
    const candidate = `${eventAlias}.${candidateColumn}`;
    return `EXISTS (SELECT 1 FROM resource_freeze_records f WHERE f.state = 'frozen' AND (
        (f.scope_type = 'candidate' AND f.scope_id = ${candidate})
        OR (f.scope_type = 'master' AND f.scope_id IN (
            SELECT mb.master_id FROM resource_master_bindings mb WHERE mb.candidate_id = ${candidate}))
        OR (f.scope_type = 'edition' AND f.scope_id IN (
            SELECT mb.edition_id FROM resource_master_bindings mb WHERE mb.candidate_id = ${candidate}))
        OR (f.scope_type = 'source' AND f.scope_id IN (
            SELECT c.source_id FROM resource_candidates c WHERE c.id = ${candidate}))))`;
}

/**
 * 按发布绑定判定是否被冻结的 SQL 谓词。
 *
 * 判定范围与 `resolveBindingFreezeScopes` 一致：绑定 + 主档 + 候选 + 发行版本。
 */
export function bindingFrozenPredicate(eventAlias: string): string {
    const binding = `${eventAlias}.binding_id`;
    return `EXISTS (SELECT 1 FROM resource_freeze_records f WHERE f.state = 'frozen' AND (
        (f.scope_type = 'publication' AND f.scope_id = ${binding})
        OR (f.scope_type = 'master' AND f.scope_id IN (
            SELECT b.master_id FROM resource_publication_bindings b WHERE b.id = ${binding}))
        OR (f.scope_type = 'candidate' AND f.scope_id IN (
            SELECT b.candidate_id FROM resource_publication_bindings b WHERE b.id = ${binding}))
        OR (f.scope_type = 'edition' AND f.scope_id IN (
            SELECT e.id FROM resource_editions e
            JOIN resource_publication_bindings b ON b.master_id = e.master_id WHERE b.id = ${binding}))))`;
}

/**
 * 按候选解析冻结范围（供网盘分发与自有分享写入使用）。
 */
export async function assertCandidateNotFrozen(db: Queryable, candidateId: string): Promise<void> {
    await assertNotFrozen(db, await resolveCandidateFreezeScopes(db, candidateId));
}
