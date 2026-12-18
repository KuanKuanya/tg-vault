import type { Pool, PoolClient } from 'pg';
import { transaction } from '../../db/transaction.js';
import { canonicalJson, normalizeTitle, sha256Digest } from './dedupService.js';
import { recordEpisodeUpdate } from './editionTrackingService.js';

/**
 * M1 主档服务：主档、发行版本与归并。
 *
 * 对应[迁移契约](../../../../docs/resource-m1-migration-contract.md)：
 * - §2 必须保持的身份关系（主档 `master_key` 唯一且创建后不变、`version` 单调递增、绑定外键与活动 PRIMARY 唯一）；
 * - §3 三类版本分别选取（指针比较版本、审计含前值后值理由操作者请求 ID 与数据库时间）；
 * - §5 主档合并与拆分（预览摘要、预期版本、候选片段映射、资产与分享引用、每站保留页、冲突项）。
 *
 * 对应[总方案](../../../../docs/automated-resource-operations-platform-plan.md)：
 * - §4.3.2 主档、发行版本与归并；§6.3 作品主档、版本与归并规则；§6.6 归并流程与接口草案。
 *
 * 约束：
 * - 归并与拆分只改变绑定状态并记录前后映射，不物理删除候选、快照、资产或证据；
 * - 所有写接口校验预期版本，任一不符返回 409 `MERGE_PREVIEW_STALE` 或 `VERSION_CONFLICT`；
 * - 合并禁止自己指向自己，也禁止主档并入自己的后代（成环）。
 */

/** 审计表名（总方案 §4.3.5）。 */
const AUDIT_TABLE = 'resource_audit_events';

export type MasterDb = Pool | PoolClient;

export type MasterStatus = 'active' | 'merged' | 'hidden' | 'archived';
export type BindingKind = 'PRIMARY' | 'VARIANT' | 'EPISODE' | 'COLLECTION_MEMBER' | 'PARTIAL' | 'DUPLICATE_CANDIDATE';
export type BindingState = 'suggested' | 'active' | 'rejected' | 'superseded';

export class MasterServiceError extends Error {
    constructor(message: string, readonly statusCode = 400, readonly code = 'INVALID_REQUEST') {
        super(message);
        this.name = 'MasterServiceError';
    }
}

export interface CreateMasterInput {
    title: string;
    normalizedTitle?: string | null;
    resourceType: string;
    category?: string | null;
    releaseYear?: number | null;
    aliases?: readonly string[];
    /** 稳定键；缺省时按候选 ID 或规范化标题摘要推导。 */
    masterKey?: string | null;
    /** 存量候选 ID：用于推导 `legacy-candidate-<uuid>` 键。 */
    candidateId?: string | null;
    createdByType?: 'rule' | 'ai' | 'manual' | 'import';
    actor?: string | null;
    requestId?: string | null;
    reason?: string | null;
}

export interface MasterRecord {
    id: string;
    masterKey: string;
    title: string;
    normalizedTitle: string;
    resourceType: string;
    category: string | null;
    releaseYear: number | null;
    aliases: string[];
    status: MasterStatus;
    mergedIntoId: string | null;
    version: number;
    createdByType: string;
}

export interface EditionRecord {
    id: string;
    masterId: string;
    editionKey: string;
    label: string;
    mediaKind: string;
    quality: string | null;
    language: string | null;
    subtitle: string | null;
    cut: string | null;
    updateStatus: string;
    episodeCount: number | null;
    latestEpisode: number | null;
    episodes: unknown[];
    missingEpisodes: string[];
    lastEpisodeAt: string | null;
    version: number;
}

export interface BindingRecord {
    id: string;
    masterId: string;
    editionId: string;
    candidateId: string;
    bindingKind: BindingKind;
    scopeKey: string;
    confidence: number | null;
    reasonCode: string | null;
    evidence: Record<string, unknown>;
    state: BindingState;
    decidedBy: string | null;
    decidedAt: string | null;
}

export interface MasterBundle {
    master: MasterRecord;
    editions: EditionRecord[];
    bindings: BindingRecord[];
}

export interface BindCandidateInput {
    candidateId: string;
    editionId: string;
    masterId: string;
    bindingKind: BindingKind;
    scopeKey?: string;
    state?: 'suggested' | 'active';
    expectedMasterVersion: number;
    expectedEditionVersion: number;
    confidence?: number | null;
    reasonCode?: string | null;
    evidence?: Record<string, unknown>;
    actor?: string | null;
    requestId?: string | null;
    reason?: string | null;
}

export interface BindCandidateResult {
    binding: BindingRecord;
    masterVersion: number;
    editionVersion: number;
    /** 因活动 PRIMARY 唯一而被关闭的旧绑定。 */
    supersededPrimaryBindingIds: string[];
    /** 同一候选片段已存在其他未确认目标，需要人工复核。 */
    reviewRequired: boolean;
}

/** 预览与提交共用的预期版本集合。 */
export interface MasterVersionExpectation {
    id: string;
    version: number;
}

export interface EditionVersionExpectation {
    id: string;
    version: number;
}

export interface MergeExpectedVersions {
    /** 被合并（拆分时为待恢复）的主档。 */
    sourceMasterId: string;
    /** 合并目标（拆分时为原合并目标）。 */
    targetMasterId: string;
    masters: MasterVersionExpectation[];
    editions: EditionVersionExpectation[];
}

export interface MergePreview {
    previewDigest: string;
    generatedAt: string;
    sourceMaster: MasterRecord;
    targetMaster: MasterRecord;
    expectedVersions: MergeExpectedVersions;
    editionMappings: { sourceEditionId: string; sourceEditionKey: string; targetEditionId: string | null; targetEditionKey: string | null; matched: boolean }[];
    candidateFragments: {
        candidateId: string;
        candidateTitle: string | null;
        scopeKey: string;
        bindingKind: BindingKind;
        sourceBindingId: string;
        sourceEditionId: string;
        sourceEditionKey: string;
        targetEditionId: string | null;
        targetEditionKey: string | null;
        previousState: BindingState;
        newState: BindingState;
    }[];
    assetReferences: { assetSetId: string; candidateId: string; editionId: string | null; kind: string; version: number; status: string; contentFingerprint: string }[];
    shareReferences: { shareId: string; candidateId: string; provider: string; state: string }[];
    sitePages: {
        siteKey: string;
        retainedMasterId: string | null;
        retainedExternalKey: string | null;
        retainedCanonicalUrl: string | null;
        retainedFrom: 'source' | 'target' | null;
        otherPages: { masterId: string; externalKey: string | null; canonicalUrl: string | null; state: string }[];
        newPageExternalKey: string | null;
    }[];
    conflicts: { code: string; message: string; blocking: boolean; detail?: Record<string, unknown> }[];
    notes: string[];
}

export interface SplitPreview {
    previewDigest: string;
    generatedAt: string;
    sourceMaster: MasterRecord;
    targetMaster: MasterRecord;
    expectedVersions: MergeExpectedVersions;
    restoreBindings: {
        candidateId: string;
        scopeKey: string;
        bindingKind: BindingKind;
        sourceEditionId: string;
        sourceEditionKey: string;
        bindingId: string;
        restoreState: BindingState;
    }[];
    closeBindings: { bindingId: string; candidateId: string; scopeKey: string; editionId: string; bindingKind: BindingKind }[];
    conflicts: { code: string; message: string; blocking: boolean; detail?: Record<string, unknown> }[];
    notes: string[];
}

type MasterRow = {
    id: string;
    master_key: string;
    title: string;
    normalized_title: string;
    resource_type: string;
    category: string | null;
    release_year: number | null;
    aliases: unknown;
    status: MasterStatus;
    merged_into_id: string | null;
    version: string;
    created_by_type: string;
};

type EditionRow = {
    id: string;
    master_id: string;
    edition_key: string;
    label: string;
    media_kind: string;
    quality: string | null;
    language: string | null;
    subtitle: string | null;
    cut: string | null;
    update_status: string;
    episode_count: number | null;
    latest_episode: number | null;
    episodes: unknown;
    missing_episodes: unknown;
    last_episode_at: Date | null;
    version: string;
};

type BindingRow = {
    id: string;
    master_id: string;
    edition_id: string;
    candidate_id: string;
    binding_kind: BindingKind;
    scope_key: string;
    confidence: number | null;
    reason_code: string | null;
    evidence: unknown;
    state: BindingState;
    decided_by: string | null;
    decided_at: Date | null;
};

type CandidateRow = {
    id: string;
    source_id: string;
    external_key: string;
    title: string;
    resource_type: string;
    release_year: number | null;
    status: string;
};

type AssetRow = {
    id: string;
    candidate_id: string;
    edition_id: string | null;
    kind: string;
    version: number;
    status: string;
    content_fingerprint: string;
};

type ShareRow = {
    id: string;
    candidate_id: string;
    provider: string;
    state: string;
};

type SitePageRow = {
    site_key: string;
    master_id: string;
    external_key: string;
    halo_name: string | null;
    canonical_url: string | null;
    state: string;
    publish_revision: string;
    frozen_at: Date | null;
    manual_unpublished_at: Date | null;
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BINDING_KINDS: readonly BindingKind[] = ['PRIMARY', 'VARIANT', 'EPISODE', 'COLLECTION_MEMBER', 'PARTIAL', 'DUPLICATE_CANDIDATE'];
const BINDING_STATES: readonly BindingState[] = ['suggested', 'active', 'rejected', 'superseded'];

function isPool(db: MasterDb): db is Pool {
    // pg 的 PoolClient 也有 connect()，只能用 release() 区分：事务客户端有 release()，连接池没有。
    const candidate = db as unknown as { connect?: unknown; release?: unknown };
    return typeof candidate.connect === 'function' && typeof candidate.release !== 'function';
}

/** 只读句柄：连接池与事务客户端都提供 query。 */
function reader(db: MasterDb): PoolClient {
    return db as PoolClient;
}

/** 传入连接池时由本函数开启事务；传入客户端时调用方持有事务，异常由调用方回滚。 */
async function withTransaction<Result>(db: MasterDb, operation: (client: PoolClient) => Promise<Result>): Promise<Result> {
    if (isPool(db)) return transaction(db, operation);
    return operation(db as PoolClient);
}

function requireUuid(value: unknown, field: string): string {
    if (typeof value !== 'string' || !UUID_PATTERN.test(value)) throw new MasterServiceError(`${field} 无效`, 400, 'INVALID_INPUT');
    return value.toLowerCase();
}

function requireText(value: unknown, field: string, maxLength = 500): string {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
        throw new MasterServiceError(`${field} 无效`, 400, 'INVALID_INPUT');
    }
    return value.trim();
}

function optionalText(value: unknown, field: string, maxLength = 500): string | null {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string' || value.length > maxLength) throw new MasterServiceError(`${field} 无效`, 400, 'INVALID_INPUT');
    return value.trim();
}

/** 请求 ID：审计表 `request_id` 为 uuid 列，入库前先校验。 */
function optionalUuid(value: unknown, field: string): string | null {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string' || !UUID_PATTERN.test(value)) throw new MasterServiceError(`${field} 无效`, 400, 'INVALID_INPUT');
    return value.toLowerCase();
}

function requireVersion(value: unknown, field: string): number {
    const parsed = typeof value === 'number' ? value : Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 1) throw new MasterServiceError(`${field} 无效`, 400, 'INVALID_INPUT');
    return parsed;
}

function ensureBindingKind(value: unknown): BindingKind {
    if (typeof value !== 'string' || !BINDING_KINDS.includes(value as BindingKind)) {
        throw new MasterServiceError('绑定种类无效', 400, 'INVALID_INPUT');
    }
    return value as BindingKind;
}

function ensureBindingState(value: unknown): BindingState {
    if (typeof value !== 'string' || !BINDING_STATES.includes(value as BindingState)) {
        throw new MasterServiceError('绑定状态无效', 400, 'INVALID_INPUT');
    }
    return value as BindingState;
}

function toNumber(value: unknown): number {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : 0;
}

function toAliases(raw: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    return raw.filter((value): value is string => typeof value === 'string').map(value => value.trim()).filter(Boolean);
}

function toMaster(row: MasterRow): MasterRecord {
    return {
        id: row.id,
        masterKey: row.master_key,
        title: row.title,
        normalizedTitle: row.normalized_title,
        resourceType: row.resource_type,
        category: row.category,
        releaseYear: row.release_year,
        aliases: toAliases(row.aliases),
        status: row.status,
        mergedIntoId: row.merged_into_id,
        version: toNumber(row.version),
        createdByType: row.created_by_type,
    };
}

function toEdition(row: EditionRow): EditionRecord {
    return {
        id: row.id,
        masterId: row.master_id,
        editionKey: row.edition_key,
        label: row.label,
        mediaKind: row.media_kind,
        quality: row.quality,
        language: row.language,
        subtitle: row.subtitle,
        cut: row.cut,
        updateStatus: row.update_status,
        episodeCount: row.episode_count,
        latestEpisode: row.latest_episode,
        episodes: Array.isArray(row.episodes) ? row.episodes : [],
        missingEpisodes: Array.isArray(row.missing_episodes) ? row.missing_episodes.map(String) : [],
        lastEpisodeAt: row.last_episode_at ? row.last_episode_at.toISOString() : null,
        version: toNumber(row.version),
    };
}

function toBinding(row: BindingRow): BindingRecord {
    return {
        id: row.id,
        masterId: row.master_id,
        editionId: row.edition_id,
        candidateId: row.candidate_id,
        bindingKind: row.binding_kind,
        scopeKey: row.scope_key,
        confidence: row.confidence === null ? null : Number(row.confidence),
        reasonCode: row.reason_code,
        evidence: row.evidence && typeof row.evidence === 'object' && !Array.isArray(row.evidence)
            ? (row.evidence as Record<string, unknown>)
            : {},
        state: row.state,
        decidedBy: row.decided_by,
        decidedAt: row.decided_at ? row.decided_at.toISOString() : null,
    };
}

/**
 * 推导稳定主档键：显式键优先，其次 `legacy-candidate-<uuid>`，最后规范化标题摘要。
 * 键创建后不再变化。
 */
export function deriveMasterKey(input: { masterKey?: string | null; candidateId?: string | null; normalizedTitle: string }): string {
    const explicit = optionalText(input.masterKey, '主档键', 200);
    if (explicit) return explicit;
    const candidateId = optionalText(input.candidateId, '候选 ID', 36);
    if (candidateId) return `legacy-candidate-${candidateId.toLowerCase()}`;
    const digest = sha256Digest(input.normalizedTitle).replace(/^sha256:/, '');
    return `title-${digest.slice(0, 32)}`;
}

async function appendAudit(
    client: PoolClient,
    entry: {
        entityType: string;
        entityId: string;
        action: string;
        actorType: 'operator' | 'rule' | 'ai' | 'system';
        actorId: string | null;
        requestId: string | null;
        before: unknown;
        after: unknown;
        reason: string | null;
    },
): Promise<void> {
    await client.query(
        `INSERT INTO ${AUDIT_TABLE} (entity_type, entity_id, action, actor_type, actor_id, request_id,
            before_summary, after_summary, reason, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, clock_timestamp())`,
        [entry.entityType, entry.entityId, entry.action, entry.actorType, entry.actorId, entry.requestId,
            JSON.stringify(entry.before ?? null), JSON.stringify(entry.after ?? null), entry.reason],
    );
}

function actorTypeOf(actor: string | null | undefined): 'operator' | 'rule' | 'ai' | 'system' {
    return actor ? 'operator' : 'system';
}

/** 读取主档及其发行版本、候选片段绑定。 */
export async function getMasterBundle(db: MasterDb, masterId: string): Promise<MasterBundle> {
    const client = reader(db);
    const id = requireUuid(masterId, '主档 ID');
    const masterResult = await client.query<MasterRow>(
        `SELECT id, master_key, title, normalized_title, resource_type, category, release_year, aliases, status,
                merged_into_id, version, created_by_type
         FROM resource_masters WHERE id = $1`, [id]);
    const master = masterResult.rows[0];
    if (!master) throw new MasterServiceError('主档不存在', 404, 'MASTER_NOT_FOUND');
    const [editionResult, bindingResult] = await Promise.all([
        client.query<EditionRow>(
            `SELECT id, master_id, edition_key, label, media_kind, quality, language, subtitle, cut, update_status,
                    episode_count, latest_episode, episodes, missing_episodes, last_episode_at, version
             FROM resource_editions WHERE master_id = $1 ORDER BY edition_key, id`, [id]),
        client.query<BindingRow>(
            `SELECT id, master_id, edition_id, candidate_id, binding_kind, scope_key, confidence, reason_code,
                    evidence, state, decided_by, decided_at
             FROM resource_master_bindings WHERE master_id = $1 AND state = 'active' ORDER BY scope_key, id`, [id]),
    ]);
    return {
        master: toMaster(master),
        editions: editionResult.rows.map(toEdition),
        bindings: bindingResult.rows.map(toBinding),
    };
}

/**
 * 创建主档与 `default` 发行版本（迁移契约 §2：新主档与 `default` 版同事务建立）。
 *
 * 主档键创建后不再变化，`version` 从 1 开始单调递增。
 */
export async function createMasterWithDefaultEdition(client: MasterDb, input: CreateMasterInput): Promise<MasterBundle> {
    const title = requireText(input?.title, '主档标题', 500);
    const resourceType = requireText(input?.resourceType, '资源类型', 100);
    const normalizedTitle = input?.normalizedTitle?.trim() || normalizeTitle(title).normalized;
    const category = optionalText(input?.category, '分类', 200);
    const releaseYear = typeof input?.releaseYear === 'number' ? input.releaseYear : null;
    const aliases = (input?.aliases ?? []).filter(alias => typeof alias === 'string').map(alias => alias.trim()).filter(Boolean);
    const masterKey = deriveMasterKey({ masterKey: input?.masterKey, candidateId: input?.candidateId, normalizedTitle });
    const createdByType = input?.createdByType ?? 'rule';
    const actor = optionalText(input?.actor, '操作者', 200);
    const requestId = optionalUuid(input?.requestId, '请求 ID');
    return withTransaction(client, async tx => {
        const inserted = await tx.query<MasterRow>(
            `INSERT INTO resource_masters (master_key, title, normalized_title, resource_type, category, release_year,
                aliases, status, version, created_by_type)
             VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 'active', 1, $8)
             ON CONFLICT (master_key) DO NOTHING
             RETURNING id, master_key, title, normalized_title, resource_type, category, release_year, aliases, status,
                merged_into_id, version, created_by_type`,
            [masterKey, title, normalizedTitle, resourceType, category, releaseYear, JSON.stringify(aliases), createdByType]);
        const master = inserted.rows[0];
        if (!master) throw new MasterServiceError('主档键已存在', 409, 'MASTER_KEY_CONFLICT');
        const edition = await tx.query<EditionRow>(
            `INSERT INTO resource_editions (master_id, edition_key, label, media_kind, update_status, version)
             VALUES ($1, 'default', $2, 'GENERIC', 'unknown', 1)
             RETURNING id, master_id, edition_key, label, media_kind, quality, language, subtitle, cut, update_status,
                episode_count, latest_episode, episodes, missing_episodes, last_episode_at, version`,
            [master.id, `${title} 默认版本`]);
        await appendAudit(tx, {
            entityType: 'master',
            entityId: master.id,
            action: 'master_create',
            actorType: actorTypeOf(actor),
            actorId: actor,
            requestId,
            before: null,
            after: { version: 1, masterKey, normalizedTitle, resourceType },
            reason: input?.reason ?? '创建主档与默认发行版本',
        });
        await appendAudit(tx, {
            entityType: 'edition',
            entityId: edition.rows[0].id,
            action: 'edition_create',
            actorType: actorTypeOf(actor),
            actorId: actor,
            requestId,
            before: null,
            after: { version: 1, masterId: master.id, editionKey: 'default' },
            reason: input?.reason ?? '创建默认发行版本',
        });
        return {
            master: toMaster(master),
            editions: [toEdition(edition.rows[0])],
            bindings: [],
        };
    });
}

/**
 * 把候选片段绑定到发行版本（迁移契约 §2、§3）。
 *
 * - 乐观并发：主档与发行版本版本都要匹配预期值，否则返回 409；
 * - 绑定必须指向同一主档的发行版本；
 * - 同一候选片段出现第二个未确认目标时进人工复核，不静默覆盖；
 * - 活动 PRIMARY 按 `(edition_id, scope_key)` 唯一，旧的主绑定关闭为 `superseded`。
 * - 绑定成功后作为上游触发点，把候选声明的集数写进追更事实链（见 `recordBoundCandidateEpisodes`）。
 */
export async function bindCandidateToEdition(client: MasterDb, input: BindCandidateInput): Promise<BindCandidateResult> {
    const candidateId = requireUuid(input?.candidateId, '候选 ID');
    const editionId = requireUuid(input?.editionId, '发行版本 ID');
    const masterId = requireUuid(input?.masterId, '主档 ID');
    const bindingKind = ensureBindingKind(input?.bindingKind);
    const scopeKey = optionalText(input?.scopeKey, '范围键', 200) ?? 'default';
    const state = ensureBindingState(input?.state ?? 'active');
    const expectedMasterVersion = requireVersion(input?.expectedMasterVersion, '主档预期版本');
    const expectedEditionVersion = requireVersion(input?.expectedEditionVersion, '发行版本预期版本');
    const actor = optionalText(input?.actor, '操作者', 200);
    const requestId = optionalUuid(input?.requestId, '请求 ID');
    const reason = optionalText(input?.reason, '原因', 200);
    const result = await withTransaction(client, async tx => {
        const masters = await tx.query<MasterRow>(
            `SELECT id, master_key, title, normalized_title, resource_type, category, release_year, aliases, status,
                    merged_into_id, version, created_by_type
             FROM resource_masters WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [[masterId]]);
        const master = masters.rows.find(row => row.id === masterId);
        if (!master) throw new MasterServiceError('主档不存在', 404, 'MASTER_NOT_FOUND');
        const editions = await tx.query<EditionRow>(
            `SELECT id, master_id, edition_key, label, media_kind, quality, language, subtitle, cut, update_status,
                    episode_count, latest_episode, episodes, missing_episodes, last_episode_at, version
             FROM resource_editions WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [[editionId]]);
        const edition = editions.rows.find(row => row.id === editionId);
        if (!edition) throw new MasterServiceError('发行版本不存在', 404, 'EDITION_NOT_FOUND');
        if (edition.master_id !== masterId) {
            throw new MasterServiceError('发行版本不属于该主档', 409, 'MASTER_EDITION_MISMATCH');
        }
        if (toNumber(master.version) !== expectedMasterVersion) {
            throw new MasterServiceError('主档已变化，请刷新后重试', 409, 'VERSION_CONFLICT');
        }
        if (toNumber(edition.version) !== expectedEditionVersion) {
            throw new MasterServiceError('发行版本已变化，请刷新后重试', 409, 'VERSION_CONFLICT');
        }
        if (master.status !== 'active') {
            throw new MasterServiceError('主档当前不可绑定', 409, 'MASTER_NOT_ACTIVE');
        }
        const candidate = await tx.query<CandidateRow>(
            'SELECT id, source_id, external_key, title, resource_type, release_year, status FROM resource_candidates WHERE id = $1',
            [candidateId]);
        if (!candidate.rows[0]) throw new MasterServiceError('候选不存在', 404, 'CANDIDATE_NOT_FOUND');
        const scopeBindings = await tx.query<BindingRow>(
            `SELECT id, master_id, edition_id, candidate_id, binding_kind, scope_key, confidence, reason_code, evidence,
                    state, decided_by, decided_at
             FROM resource_master_bindings WHERE candidate_id = $1 AND scope_key = $2 ORDER BY id FOR UPDATE`,
            [candidateId, scopeKey]);
        const otherTargets = scopeBindings.rows.filter(row => row.edition_id !== editionId && row.state === 'suggested');
        const reviewRequired = otherTargets.length > 0;
        if (reviewRequired) {
            throw new MasterServiceError('同一候选片段存在其他未确认目标，需要人工复核', 409, 'FRAGMENT_REVIEW_REQUIRED');
        }
        const supersededPrimaryBindingIds: string[] = [];
        if (bindingKind === 'PRIMARY' && state === 'active') {
            const primaries = await tx.query<BindingRow>(
                `SELECT id, master_id, edition_id, candidate_id, binding_kind, scope_key, confidence, reason_code, evidence,
                        state, decided_by, decided_at
                 FROM resource_master_bindings WHERE edition_id = $1 AND scope_key = $2 AND binding_kind = 'PRIMARY'
                    AND state = 'active' ORDER BY id FOR UPDATE`,
                [editionId, scopeKey]);
            for (const row of primaries.rows) {
                if (row.candidate_id === candidateId) continue;
                supersededPrimaryBindingIds.push(row.id);
            }
            if (supersededPrimaryBindingIds.length) {
                await tx.query(
                    `UPDATE resource_master_bindings SET state = 'superseded', decided_by = $2, decided_at = now(), updated_at = now()
                     WHERE id = ANY($1::uuid[]) AND state = 'active'`, [supersededPrimaryBindingIds, actor]);
            }
        }
        const evidence = input?.evidence ?? {};
        const existing = scopeBindings.rows.find(row => row.edition_id === editionId && row.binding_kind === bindingKind);
        const saved = await tx.query<BindingRow>(
            `INSERT INTO resource_master_bindings (master_id, edition_id, candidate_id, binding_kind, scope_key,
                confidence, reason_code, evidence, state, decided_by, decided_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, CASE WHEN $9 = 'active' THEN now() ELSE NULL END)
             ON CONFLICT (candidate_id, edition_id, binding_kind, scope_key) DO UPDATE SET
                master_id = EXCLUDED.master_id,
                confidence = EXCLUDED.confidence,
                reason_code = EXCLUDED.reason_code,
                evidence = EXCLUDED.evidence,
                state = EXCLUDED.state,
                decided_by = EXCLUDED.decided_by,
                decided_at = CASE WHEN EXCLUDED.state = 'active' THEN now() ELSE resource_master_bindings.decided_at END,
                updated_at = now()
             RETURNING id, master_id, edition_id, candidate_id, binding_kind, scope_key, confidence, reason_code,
                evidence, state, decided_by, decided_at`,
            [masterId, editionId, candidateId, bindingKind, scopeKey, input?.confidence ?? null,
                input?.reasonCode ?? null, JSON.stringify(evidence), state, actor]);
        const binding = saved.rows[0];
        const masterVersion = toNumber(master.version) + 1;
        const editionVersion = toNumber(edition.version) + 1;
        await tx.query('UPDATE resource_masters SET version = version + 1, updated_at = now() WHERE id = $1', [masterId]);
        await tx.query('UPDATE resource_editions SET version = version + 1, updated_at = now() WHERE id = $1', [editionId]);
        await appendAudit(tx, {
            entityType: 'master',
            entityId: masterId,
            action: 'master_bind',
            actorType: actorTypeOf(actor),
            actorId: actor,
            requestId,
            before: { version: toNumber(master.version) },
            after: { version: masterVersion },
            reason: reason ?? `绑定候选片段 ${candidateId}`,
        });
        await appendAudit(tx, {
            entityType: 'edition',
            entityId: editionId,
            action: 'edition_bind',
            actorType: actorTypeOf(actor),
            actorId: actor,
            requestId,
            before: { version: toNumber(edition.version) },
            after: { version: editionVersion },
            reason: reason ?? `绑定候选片段 ${candidateId}`,
        });
        await appendAudit(tx, {
            entityType: 'binding',
            entityId: binding.id,
            action: existing ? 'binding_update' : 'binding_create',
            actorType: actorTypeOf(actor),
            actorId: actor,
            requestId,
            before: existing ? { state: existing.state, masterId: existing.master_id, editionId: existing.edition_id } : null,
            after: { state: binding.state, masterId: binding.master_id, editionId: binding.edition_id,
                supersededPrimaryBindingIds },
            reason: reason ?? `绑定候选片段 ${candidateId}`,
        });
        return {
            binding: toBinding(binding),
            masterVersion,
            editionVersion,
            supersededPrimaryBindingIds,
            reviewRequired,
        };
    });
    // 上游触发点：绑定成功后把候选声明的集数写进追更事实链。
    const editionVersion = await recordBoundCandidateEpisodes(client, result, actor);
    return { ...result, editionVersion };
}

/**
 * 上游触发点：候选绑定成功后登记追更事件（总方案 §7.5）。
 *
 * 规则：
 * - 只有确认绑定（state='active'）才产出事件；
 * - 候选没有声明集数信息时不产生事件（不得伪造集数）；
 * - 幂等：同一候选 + 同一集数集合重复绑定不产生重复事件
 *   （发行版本已知集没有新增且状态不变就跳过）；
 * - 只做并集，不静默删掉发行版本已知的集。
 *
 * 返回绑定后发行版本的真实版本号（事件本身也会递增发行版本版本号）。
 */
async function recordBoundCandidateEpisodes(
    db: MasterDb,
    result: BindCandidateResult,
    actor: string | null,
): Promise<number> {
    const client = reader(db);
    const binding = result.binding;
    if (binding.state !== 'active') return result.editionVersion;
    try {
        const candidate = await client.query<{ source_id: string; normalized_data: unknown }>(
            'SELECT source_id, normalized_data FROM resource_candidates WHERE id = $1', [binding.candidateId]);
        const row = candidate.rows[0];
        if (!row) return result.editionVersion;
        const data = row.normalized_data && typeof row.normalized_data === 'object' && !Array.isArray(row.normalized_data)
            ? row.normalized_data as Record<string, unknown>
            : null;
        const declared = toEpisodeNumbers(data?.episodes);
        // 候选没有声明集数信息：不产生事件（不得伪造集数）。
        if (!declared.length) return result.editionVersion;
        const edition = await client.query<{ episodes: unknown; update_status: string; latest_episode: number | null }>(
            'SELECT episodes, update_status, latest_episode FROM resource_editions WHERE id = $1', [binding.editionId]);
        const editionRow = edition.rows[0];
        const current = toEpisodeNumbers(editionRow?.episodes);
        const known = new Set(current);
        const added = declared.filter(number => !known.has(number));
        const resumes = editionRow?.update_status === 'stale' || editionRow?.update_status === 'unknown';
        // 幂等：没有新增集且状态不变就跳过，不重复产生事件。
        if (!added.length && !resumes) return result.editionVersion;
        const merged = [...new Set([...current, ...declared])].sort((left, right) => left - right);
        const latest = merged[merged.length - 1] ?? null;
        const latestEpisode = latest !== null
            && (editionRow?.latest_episode === null || editionRow?.latest_episode === undefined
                || latest > editionRow.latest_episode)
            ? latest
            : null;
        const episodeCount = toPositiveInt(data?.episodeCount ?? data?.totalEpisodes ?? data?.episodesCount);
        await recordEpisodeUpdate({
            editionId: binding.editionId,
            candidateId: binding.candidateId,
            sourceId: row.source_id,
            updateKind: 'EPISODE_ADDED',
            evidenceType: 'SOURCE_RECORD',
            evidenceRef: { source: 'candidate-binding' },
            episodeCount,
            latestEpisode,
            episodes: merged,
            actor,
            reason: '候选绑定到发行版本后登记来源集数',
        }, db);
        const refreshed = await client.query<{ version: string }>(
            'SELECT version FROM resource_editions WHERE id = $1', [binding.editionId]);
        return Number(refreshed.rows[0]?.version ?? result.editionVersion);
    } catch (error) {
        // 追更事件写失败不得让绑定失败：绑定已提交，事实链缺口只记日志。
        console.error('绑定后追更事件写入失败:', binding.id, error instanceof Error ? error.message : String(error));
        return result.editionVersion;
    }
}

/** 解析集号列表：兼容数字数组与 {key,index} 结构；无法解析的条目直接丢弃（不臆造集号）。 */
function toEpisodeNumbers(value: unknown): number[] {
    if (!Array.isArray(value)) return [];
    const numbers: number[] = [];
    for (const item of value) {
        const raw = typeof item === 'object' && item !== null && !Array.isArray(item)
            ? ((item as Record<string, unknown>).key ?? (item as Record<string, unknown>).index
                ?? (item as Record<string, unknown>).number ?? (item as Record<string, unknown>).episode)
            : item;
        const parsed = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
        if (Number.isSafeInteger(parsed) && parsed >= 1) numbers.push(parsed);
    }
    return [...new Set(numbers)].sort((left, right) => left - right);
}

/** 读取正整数（集数等），无法解析时返回 null。 */
function toPositiveInt(value: unknown): number | null {
    const parsed = typeof value === 'number' ? value : Number(String(value ?? '').trim());
    return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
}

/** 主档、发行版本与绑定的只读快照。 */
interface MasterGraph {
    master: MasterRecord;
    editions: EditionRecord[];
    bindings: BindingRecord[];
    candidates: Map<string, CandidateRow>;
    assets: AssetRow[];
    shares: ShareRow[];
    sitePages: SitePageRow[];
}

async function readMasterGraph(db: MasterDb, masterIds: readonly string[]): Promise<Map<string, MasterGraph>> {
    const client = reader(db);
    const ids = [...new Set(masterIds)];
    const graphs = new Map<string, MasterGraph>();
    if (!ids.length) return graphs;
    const masterResult = await client.query<MasterRow>(
        `SELECT id, master_key, title, normalized_title, resource_type, category, release_year, aliases, status,
                merged_into_id, version, created_by_type
         FROM resource_masters WHERE id = ANY($1::uuid[]) ORDER BY id`, [ids]);
    const editionResult = await client.query<EditionRow>(
        `SELECT id, master_id, edition_key, label, media_kind, quality, language, subtitle, cut, update_status,
                episode_count, latest_episode, episodes, missing_episodes, last_episode_at, version
         FROM resource_editions WHERE master_id = ANY($1::uuid[]) ORDER BY id`, [ids]);
    const bindingResult = await client.query<BindingRow>(
        `SELECT id, master_id, edition_id, candidate_id, binding_kind, scope_key, confidence, reason_code, evidence,
                state, decided_by, decided_at
         FROM resource_master_bindings WHERE master_id = ANY($1::uuid[]) ORDER BY id`, [ids]);
    const candidateIds = [...new Set(bindingResult.rows.map(row => row.candidate_id))];
    const candidateResult = candidateIds.length
        ? await client.query<CandidateRow>(
            `SELECT id, source_id, external_key, title, resource_type, release_year, status
             FROM resource_candidates WHERE id = ANY($1::uuid[]) ORDER BY id`, [candidateIds])
        : { rows: [] as CandidateRow[] };
    const assetResult = candidateIds.length
        ? await client.query<AssetRow>(
            `SELECT id, candidate_id, edition_id, kind, version, status, content_fingerprint
             FROM resource_asset_sets WHERE candidate_id = ANY($1::uuid[]) ORDER BY id`, [candidateIds])
        : { rows: [] as AssetRow[] };
    const shareResult = candidateIds.length
        ? await client.query<ShareRow>(
            `SELECT id, candidate_id, provider, state FROM resource_cloud_shares
             WHERE candidate_id = ANY($1::uuid[]) ORDER BY id`, [candidateIds])
        : { rows: [] as ShareRow[] };
    const sitePages = await readSitePages(client, ids);
    const candidates = new Map(candidateResult.rows.map(row => [row.id, row]));
    for (const masterRow of masterResult.rows) {
        graphs.set(masterRow.id, {
            master: toMaster(masterRow),
            editions: editionResult.rows.filter(row => row.master_id === masterRow.id).map(toEdition),
            bindings: bindingResult.rows.filter(row => row.master_id === masterRow.id).map(toBinding),
            candidates,
            assets: assetResult.rows,
            shares: shareResult.rows,
            sitePages,
        });
    }
    return graphs;
}

/** 读取站点发布绑定；表不存在时按无站点页面处理。 */
async function readSitePages(db: MasterDb, masterIds: readonly string[]): Promise<SitePageRow[]> {
    const client = reader(db);
    const exists = await client.query<{ present: boolean }>(
        "SELECT to_regclass('public.resource_publication_bindings') IS NOT NULL AS present");
    if (!exists.rows[0]?.present) return [];
    const result = await client.query<SitePageRow>(
        `SELECT site_key, master_id, external_key, halo_name, canonical_url, state, publish_revision, frozen_at,
                manual_unpublished_at
         FROM resource_publication_bindings WHERE master_id = ANY($1::uuid[]) ORDER BY site_key, master_id`, [masterIds]);
    return result.rows;
}

/** 归并预览正文（不含摘要与生成时间，保证摘要可复现）。 */
interface MergePreviewBody {
    sourceMaster: MasterRecord;
    targetMaster: MasterRecord;
    expectedVersions: MergeExpectedVersions;
    editionMappings: MergePreview['editionMappings'];
    candidateFragments: MergePreview['candidateFragments'];
    assetReferences: MergePreview['assetReferences'];
    shareReferences: MergePreview['shareReferences'];
    sitePages: MergePreview['sitePages'];
    conflicts: MergePreview['conflicts'];
    notes: string[];
}

async function buildMergePreviewBody(db: MasterDb, sourceMasterId: string, targetMasterId: string): Promise<MergePreviewBody> {
    const client = reader(db);
    const graphs = await readMasterGraph(client, [sourceMasterId, targetMasterId]);
    const sourceGraph = graphs.get(sourceMasterId);
    const targetGraph = graphs.get(targetMasterId);
    if (!sourceGraph) throw new MasterServiceError('待合并主档不存在', 404, 'MASTER_NOT_FOUND');
    if (!targetGraph) throw new MasterServiceError('合并目标主档不存在', 404, 'MASTER_NOT_FOUND');
    const conflicts: MergePreview['conflicts'] = [];
    const notes: string[] = [];
    if (sourceMasterId === targetMasterId) {
        conflicts.push({ code: 'SELF_MERGE', message: '主档不能并入自身', blocking: true });
    }
    if (sourceGraph.master.status === 'merged') {
        conflicts.push({ code: 'SOURCE_ALREADY_MERGED', message: '待合并主档已被合并', blocking: true,
            detail: { mergedIntoId: sourceGraph.master.mergedIntoId } });
    }
    if (targetGraph.master.status === 'merged') {
        conflicts.push({ code: 'TARGET_ALREADY_MERGED', message: '合并目标已被合并', blocking: true,
            detail: { mergedIntoId: targetGraph.master.mergedIntoId } });
    }
    const targetAncestors = await collectAncestorIds(reader(db), targetMasterId);
    if (targetAncestors.has(sourceMasterId)) {
        conflicts.push({ code: 'MERGE_CYCLE', message: '主档不能并入自己的后代', blocking: true });
    }
    const targetEditionsByKey = new Map(targetGraph.editions.map(edition => [edition.editionKey, edition]));
    const editionMappings = sourceGraph.editions.map(edition => {
        const matched = targetEditionsByKey.get(edition.editionKey) ?? null;
        return {
            sourceEditionId: edition.id,
            sourceEditionKey: edition.editionKey,
            targetEditionId: matched?.id ?? null,
            targetEditionKey: matched?.editionKey ?? null,
            matched: Boolean(matched),
        };
    });
    const defaultEdition = targetGraph.editions.find(edition => edition.editionKey === 'default') ?? null;
    if (!defaultEdition) {
        conflicts.push({ code: 'TARGET_DEFAULT_EDITION_MISSING', message: '合并目标缺少 default 发行版本', blocking: true });
    }
    for (const mapping of editionMappings) {
        if (!mapping.matched && !defaultEdition) {
            conflicts.push({ code: 'EDITION_TARGET_MISSING', message: `发行版本 ${mapping.sourceEditionKey} 没有对应目标版本`,
                blocking: true, detail: { sourceEditionKey: mapping.sourceEditionKey } });
        }
    }
    const candidateFragments: MergePreview['candidateFragments'] = [];
    for (const binding of sourceGraph.bindings) {
        if (binding.state !== 'active' && binding.state !== 'suggested') continue;
        const sourceEdition = sourceGraph.editions.find(edition => edition.id === binding.editionId);
        const mapping = editionMappings.find(entry => entry.sourceEditionId === binding.editionId);
        const targetEdition = mapping?.targetEditionId
            ? targetGraph.editions.find(edition => edition.id === mapping.targetEditionId) ?? null
            : defaultEdition;
        const targetEditionId = targetEdition?.id ?? null;
        if (!targetEditionId) {
            conflicts.push({ code: 'FRAGMENT_TARGET_MISSING', message: '候选片段缺少目标发行版本', blocking: true,
                detail: { candidateId: binding.candidateId, scopeKey: binding.scopeKey } });
        }
        const existingOnTarget = targetGraph.bindings.find(row => row.candidateId === binding.candidateId
            && row.scopeKey === binding.scopeKey && row.editionId === targetEditionId && row.state !== 'superseded');
        if (existingOnTarget && existingOnTarget.bindingKind !== binding.bindingKind) {
            conflicts.push({ code: 'TARGET_BINDING_CONFLICT', message: '合并目标已存在同片段不同种类的绑定', blocking: true,
                detail: { candidateId: binding.candidateId, scopeKey: binding.scopeKey } });
        }
        candidateFragments.push({
            candidateId: binding.candidateId,
            candidateTitle: sourceGraph.candidates.get(binding.candidateId)?.title ?? null,
            scopeKey: binding.scopeKey,
            bindingKind: binding.bindingKind,
            sourceBindingId: binding.id,
            sourceEditionId: binding.editionId,
            sourceEditionKey: sourceEdition?.editionKey ?? '',
            targetEditionId,
            targetEditionKey: targetEdition?.editionKey ?? null,
            previousState: binding.state,
            newState: 'active',
        });
    }
    const activePrimaryByScope = new Map<string, number>();
    for (const binding of sourceGraph.bindings) {
        if (binding.state !== 'active' || binding.bindingKind !== 'PRIMARY') continue;
        const key = `${binding.candidateId}|${binding.scopeKey}`;
        activePrimaryByScope.set(key, (activePrimaryByScope.get(key) ?? 0) + 1);
    }
    for (const [key, count] of activePrimaryByScope) {
        if (count > 1) {
            conflicts.push({ code: 'MULTIPLE_ACTIVE_PRIMARY', message: '同一候选片段存在多个活动主绑定', blocking: false,
                detail: { candidateAndScope: key, count } });
        }
    }
    const movedCandidateIds = new Set(candidateFragments.map(fragment => fragment.candidateId));
    const assetReferences = sourceGraph.assets
        .filter(asset => movedCandidateIds.has(asset.candidate_id))
        .map(asset => ({
            assetSetId: asset.id,
            candidateId: asset.candidate_id,
            editionId: asset.edition_id,
            kind: asset.kind,
            version: asset.version,
            status: asset.status,
            contentFingerprint: asset.content_fingerprint,
        }));
    const shareReferences = sourceGraph.shares
        .filter(share => movedCandidateIds.has(share.candidate_id))
        .map(share => ({ shareId: share.id, candidateId: share.candidate_id, provider: share.provider, state: share.state }));
    if (assetReferences.length) {
        notes.push('已交付资产归属不原地迁移：跨主档交付需为目标发行版本新建可追溯清单并重新验证');
    }
    const sitePages = buildSitePagePlan(sourceGraph, targetGraph);
    for (const page of sitePages) {
        if (page.otherPages.length && page.retainedFrom === 'target') {
            conflicts.push({ code: 'SITE_PAGE_AMBIGUOUS', message: `站点 ${page.siteKey} 双方都有页面，需人工确认保留页`,
                blocking: true, detail: { siteKey: page.siteKey } });
        }
        for (const other of page.otherPages) {
            const frozen = sourceGraph.sitePages.find(row => row.master_id === other.masterId && row.site_key === page.siteKey && row.frozen_at);
            if (frozen) {
                conflicts.push({ code: 'SITE_PAGE_FROZEN', message: `站点 ${page.siteKey} 的页面处于冻结状态`, blocking: true,
                    detail: { siteKey: page.siteKey, masterId: other.masterId } });
            }
        }
    }
    const expectedVersions: MergeExpectedVersions = {
        sourceMasterId,
        targetMasterId,
        masters: [
            { id: sourceGraph.master.id, version: sourceGraph.master.version },
            { id: targetGraph.master.id, version: targetGraph.master.version },
        ].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)),
        editions: [...sourceGraph.editions, ...targetGraph.editions]
            .map(edition => ({ id: edition.id, version: edition.version }))
            .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)),
    };
    return {
        sourceMaster: sourceGraph.master,
        targetMaster: targetGraph.master,
        expectedVersions,
        editionMappings,
        candidateFragments,
        assetReferences,
        shareReferences,
        sitePages,
        conflicts,
        notes,
    };
}

/** 计算每站保留页（迁移契约 §5：保留原页面 URL，绝不静默新建第三页）。 */
function buildSitePagePlan(sourceGraph: MasterGraph, targetGraph: MasterGraph): MergePreview['sitePages'] {
    const siteKeys = [...new Set([...sourceGraph.sitePages, ...targetGraph.sitePages].map(row => row.site_key))].sort();
    return siteKeys.map(siteKey => {
        const sourcePages = sourceGraph.sitePages.filter(row => row.site_key === siteKey);
        const targetPages = targetGraph.sitePages.filter(row => row.site_key === siteKey);
        const retainedPage = targetPages[0] ?? sourcePages[0] ?? null;
        const retainedFrom = targetPages[0] ? 'target' : sourcePages[0] ? 'source' : null;
        const otherPages = [...sourcePages, ...targetPages]
            .filter(row => row !== retainedPage)
            .map(row => ({ masterId: row.master_id, externalKey: row.external_key, canonicalUrl: row.canonical_url, state: row.state }));
        return {
            siteKey,
            retainedMasterId: retainedPage?.master_id ?? null,
            retainedExternalKey: retainedPage?.external_key ?? null,
            retainedCanonicalUrl: retainedPage?.canonical_url ?? null,
            retainedFrom,
            otherPages,
            newPageExternalKey: `tg-vault:master:${targetGraph.master.id}`,
        };
    });
}

/**
 * 收集主档的祖先链（沿 `merged_into_id` 向上）。
 *
 * 主档 X 的后代 Y 满足：X 出现在 Y 的祖先链中。若再把 X 并入 Y 就形成环，
 * 因此归并前必须确认目标主档不在来源主档的后代集合里。
 */
async function collectAncestorIds(db: MasterDb, masterId: string): Promise<Set<string>> {
    const client = reader(db);
    const result = await client.query<{ id: string }>(
        `WITH RECURSIVE chain(id, merged_into_id) AS (
            SELECT id, merged_into_id FROM resource_masters WHERE id = $1
            UNION
            SELECT parent.id, parent.merged_into_id FROM resource_masters parent
              JOIN chain ON parent.id = chain.merged_into_id
         )
         SELECT id FROM chain`, [masterId]);
    return new Set(result.rows.map(row => row.id));
}

/** 校验预览预期版本与当前数据库版本是否一致。 */
function verifyExpectedVersions(expected: MergeExpectedVersions, current: MergeExpectedVersions): void {
    const currentMasters = new Map(current.masters.map(entry => [entry.id, entry.version]));
    for (const entry of expected.masters) {
        if (currentMasters.get(entry.id) !== entry.version) {
            throw new MasterServiceError('主档版本已变化，请重新预览', 409, 'MERGE_PREVIEW_STALE');
        }
    }
    const currentEditions = new Map(current.editions.map(entry => [entry.id, entry.version]));
    for (const entry of expected.editions) {
        if (currentEditions.get(entry.id) !== entry.version) {
            throw new MasterServiceError('发行版本版本已变化，请重新预览', 409, 'MERGE_PREVIEW_STALE');
        }
    }
}

/**
 * 主档归并预览（迁移契约 §5、总方案 §6.6）。
 *
 * 只读，不写任何数据：返回预览摘要、受影响主档与发行版本的预期版本、候选片段映射、
 * 资产与分享引用、每站保留页与冲突项。
 */
export async function mergeMastersPreview(db: MasterDb, input: { sourceMasterId: string; targetMasterId: string }): Promise<MergePreview> {
    const sourceMasterId = requireUuid(input?.sourceMasterId, '待合并主档 ID');
    const targetMasterId = requireUuid(input?.targetMasterId, '合并目标主档 ID');
    const body = await buildMergePreviewBody(reader(db), sourceMasterId, targetMasterId);
    const previewDigest = sha256Digest(canonicalJson(body));
    return { ...body, previewDigest, generatedAt: new Date().toISOString() };
}

/**
 * 执行主档归并（迁移契约 §5）。
 *
 * 先按摘要与预期版本重新校验预览，任一不符返回 409 `MERGE_PREVIEW_STALE` 且不改动任何数据；
 * 通过后在一个短事务内关闭旧绑定、建立新绑定、把来源主档置为 `merged`、递增版本并追加审计。
 */
export async function applyMasterMerge(
    client: MasterDb,
    input: { previewDigest: string; expectedVersions: MergeExpectedVersions; actor?: string | null; requestId?: string | null; reason?: string | null },
): Promise<MergePreview> {
    const previewDigest = requireText(input?.previewDigest, '预览摘要', 200);
    const expected = input?.expectedVersions;
    if (!expected || typeof expected !== 'object') throw new MasterServiceError('缺少预期版本集合', 400, 'INVALID_INPUT');
    const sourceMasterId = requireUuid(expected.sourceMasterId, '待合并主档 ID');
    const targetMasterId = requireUuid(expected.targetMasterId, '合并目标主档 ID');
    const actor = optionalText(input?.actor, '操作者', 200);
    const requestId = optionalUuid(input?.requestId, '请求 ID');
    const reason = optionalText(input?.reason, '原因', 200);
    return withTransaction(client, async tx => {
        const body = await buildMergePreviewBody(tx, sourceMasterId, targetMasterId);
        const digest = sha256Digest(canonicalJson(body));
        if (digest !== previewDigest) {
            throw new MasterServiceError('归并预览已失效，请重新预览', 409, 'MERGE_PREVIEW_STALE');
        }
        verifyExpectedVersions(expected, body.expectedVersions);
        const blocking = body.conflicts.filter(conflict => conflict.blocking);
        if (blocking.length) {
            throw new MasterServiceError('归并预览存在未解决的冲突，仅可保存预览', 409, 'MERGE_BLOCKED');
        }
        const masters = await tx.query<MasterRow>(
            `SELECT id, master_key, title, normalized_title, resource_type, category, release_year, aliases, status,
                    merged_into_id, version, created_by_type
             FROM resource_masters WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
            [[sourceMasterId, targetMasterId]]);
        const sourceRow = masters.rows.find(row => row.id === sourceMasterId);
        const targetRow = masters.rows.find(row => row.id === targetMasterId);
        if (!sourceRow || !targetRow) throw new MasterServiceError('主档不存在', 404, 'MASTER_NOT_FOUND');
        if (sourceRow.status !== 'active' || targetRow.status !== 'active') {
            throw new MasterServiceError('主档状态不允许归并', 409, 'MERGE_BLOCKED');
        }
        const sourceBindingIds = body.candidateFragments.map(fragment => fragment.sourceBindingId);
        const sourceBindings = sourceBindingIds.length
            ? await tx.query<BindingRow>(
                `SELECT id, master_id, edition_id, candidate_id, binding_kind, scope_key, confidence, reason_code, evidence,
                        state, decided_by, decided_at
                 FROM resource_master_bindings WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [sourceBindingIds])
            : { rows: [] as BindingRow[] };
        await tx.query(
            `UPDATE resource_master_bindings SET state = 'superseded', decided_by = $2, decided_at = now(), updated_at = now()
             WHERE master_id = $1 AND state IN ('active', 'suggested')`,
            [sourceMasterId, actor]);
        const created: MergePreview['candidateFragments'] = [];
        for (const fragment of body.candidateFragments) {
            if (!fragment.targetEditionId) continue;
            const conflictingPrimary = await tx.query<{ id: string }>(
                `SELECT id FROM resource_master_bindings
                 WHERE edition_id = $1 AND scope_key = $2 AND binding_kind = 'PRIMARY' AND state = 'active'
                    AND candidate_id <> $3 FOR UPDATE`,
                [fragment.targetEditionId, fragment.scopeKey, fragment.candidateId]);
            if (conflictingPrimary.rows.length) {
                await tx.query(
                    `UPDATE resource_master_bindings SET state = 'superseded', decided_by = $2, decided_at = now(), updated_at = now()
                     WHERE id = ANY($1::uuid[]) AND state = 'active'`, [conflictingPrimary.rows.map(row => row.id), actor]);
            }
            const sourceBinding = sourceBindings.rows.find(row => row.id === fragment.sourceBindingId);
            const inserted = await tx.query<BindingRow>(
                `INSERT INTO resource_master_bindings (master_id, edition_id, candidate_id, binding_kind, scope_key,
                    confidence, reason_code, evidence, state, decided_by, decided_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'active', $9, now())
                 ON CONFLICT (candidate_id, edition_id, binding_kind, scope_key) DO UPDATE SET
                    master_id = EXCLUDED.master_id,
                    confidence = EXCLUDED.confidence,
                    reason_code = EXCLUDED.reason_code,
                    evidence = EXCLUDED.evidence,
                    state = 'active',
                    decided_by = EXCLUDED.decided_by,
                    decided_at = now(),
                    updated_at = now()
                 RETURNING id, master_id, edition_id, candidate_id, binding_kind, scope_key, confidence, reason_code,
                    evidence, state, decided_by, decided_at`,
                [targetMasterId, fragment.targetEditionId, fragment.candidateId, fragment.bindingKind, fragment.scopeKey,
                    sourceBinding?.confidence ?? null, sourceBinding?.reason_code ?? 'master_merge',
                    JSON.stringify({ ...(sourceBinding?.evidence ?? {}), mergedFromMasterId: sourceMasterId,
                        mergedFromEditionId: fragment.sourceEditionId }),
                    actor]);
            created.push({ ...fragment, newState: 'active' });
            await appendAudit(tx, {
                entityType: 'binding',
                entityId: inserted.rows[0].id,
                action: 'binding_merge',
                actorType: actorTypeOf(actor),
                actorId: actor,
                requestId,
                before: { state: sourceBinding?.state ?? null, masterId: sourceMasterId, editionId: fragment.sourceEditionId },
                after: { state: 'active', masterId: targetMasterId, editionId: fragment.targetEditionId },
                reason: reason ?? '主档归并建立新绑定',
            });
        }
        const sourceMasterVersion = toNumber(sourceRow.version) + 1;
        const targetMasterVersion = toNumber(targetRow.version) + 1;
        await tx.query(
            `UPDATE resource_masters SET status = 'merged', merged_into_id = $2, version = version + 1, updated_at = now()
             WHERE id = $1`, [sourceMasterId, targetMasterId]);
        await tx.query('UPDATE resource_masters SET version = version + 1, updated_at = now() WHERE id = $1', [targetMasterId]);
        const touchedEditionIds = [...new Set([
            ...body.candidateFragments.map(fragment => fragment.sourceEditionId),
            ...body.candidateFragments.map(fragment => fragment.targetEditionId).filter((id): id is string => id !== null),
        ])];
        if (touchedEditionIds.length) {
            await tx.query(
                'UPDATE resource_editions SET version = version + 1, updated_at = now() WHERE id = ANY($1::uuid[])',
                [touchedEditionIds]);
        }
        const mapping = {
            operation: 'merge',
            sourceMasterId,
            targetMasterId,
            entries: body.candidateFragments.map(fragment => ({
                candidateId: fragment.candidateId,
                scopeKey: fragment.scopeKey,
                bindingKind: fragment.bindingKind,
                sourceEditionId: fragment.sourceEditionId,
                sourceEditionKey: fragment.sourceEditionKey,
                targetEditionId: fragment.targetEditionId,
                targetEditionKey: fragment.targetEditionKey,
                previousState: fragment.previousState,
            })),
        };
        await appendAudit(tx, {
            entityType: 'master',
            entityId: sourceMasterId,
            action: 'master_merge',
            actorType: actorTypeOf(actor),
            actorId: actor,
            requestId,
            before: { version: toNumber(sourceRow.version), status: sourceRow.status, mergedIntoId: sourceRow.merged_into_id },
            after: { version: sourceMasterVersion, status: 'merged', mergedIntoId: targetMasterId, mapping },
            reason: reason ?? '主档归并',
        });
        await appendAudit(tx, {
            entityType: 'master',
            entityId: targetMasterId,
            action: 'master_merge',
            actorType: actorTypeOf(actor),
            actorId: actor,
            requestId,
            before: { version: toNumber(targetRow.version) },
            after: { version: targetMasterVersion, bindingCount: created.length },
            reason: reason ?? '主档归并接收片段',
        });
        for (const editionId of touchedEditionIds) {
            await appendAudit(tx, {
                entityType: 'edition',
                entityId: editionId,
                action: 'master_merge',
                actorType: actorTypeOf(actor),
                actorId: actor,
                requestId,
                before: null,
                after: { changedBy: 'master_merge' },
                reason: reason ?? '主档归并改变发行版本绑定',
            });
        }
        const after = await buildMergePreviewBody(tx, sourceMasterId, targetMasterId);
        return { ...after, previewDigest: sha256Digest(canonicalJson(after)), generatedAt: new Date().toISOString() };
    });
}

/** 归并记录中的映射项。 */
interface MergeMappingEntry {
    candidateId: string;
    scopeKey: string;
    bindingKind: BindingKind;
    sourceEditionId: string;
    sourceEditionKey: string;
    targetEditionId: string | null;
    targetEditionKey: string | null;
    previousState: BindingState;
}

/** 读取最近一次归并审计，拿到前后映射（拆分据此反向）。 */
async function readLastMergeMapping(db: MasterDb, masterId: string): Promise<{ targetMasterId: string; entries: MergeMappingEntry[] } | null> {
    const client = reader(db);
    const exists = await client.query<{ present: boolean }>(
        "SELECT to_regclass('public.resource_audit_events') IS NOT NULL AS present");
    if (!exists.rows[0]?.present) return null;
    const result = await client.query<{ after_summary: unknown }>(
        `SELECT after_summary FROM ${AUDIT_TABLE}
         WHERE entity_type = 'master' AND entity_id = $1 AND action = 'master_merge'
         ORDER BY created_at DESC, id DESC LIMIT 1`, [masterId]);
    const summary = result.rows[0]?.after_summary;
    if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return null;
    const outer = summary as Record<string, unknown>;
    const mapping = outer.mapping && typeof outer.mapping === 'object' && !Array.isArray(outer.mapping)
        ? (outer.mapping as Record<string, unknown>)
        : null;
    if (!mapping) return null;
    const entries = Array.isArray(mapping.entries) ? (mapping.entries as MergeMappingEntry[]) : [];
    const targetMasterId = typeof mapping.targetMasterId === 'string' ? mapping.targetMasterId : '';
    if (!targetMasterId) return null;
    return { targetMasterId, entries };
}

/** 拆分预览正文。 */
interface SplitPreviewBody {
    sourceMaster: MasterRecord;
    targetMaster: MasterRecord;
    expectedVersions: MergeExpectedVersions;
    restoreBindings: SplitPreview['restoreBindings'];
    closeBindings: SplitPreview['closeBindings'];
    conflicts: SplitPreview['conflicts'];
    notes: string[];
}

/**
 * 主档拆分预览（迁移契约 §5：按保存的映射做反向预览）。
 *
 * 只读：显示需要恢复的绑定、需要关闭的绑定、预期版本与冲突项。
 */
export async function splitMasterPreview(db: MasterDb, input: { masterId: string }): Promise<SplitPreview> {
    const masterId = requireUuid(input?.masterId, '主档 ID');
    const body = await buildSplitPreviewBody(reader(db), masterId);
    const previewDigest = sha256Digest(canonicalJson(body));
    return { ...body, previewDigest, generatedAt: new Date().toISOString() };
}

async function buildSplitPreviewBody(db: MasterDb, masterId: string): Promise<SplitPreviewBody> {
    const client = reader(db);
    const masterResult = await client.query<MasterRow>(
        `SELECT id, master_key, title, normalized_title, resource_type, category, release_year, aliases, status,
                merged_into_id, version, created_by_type
         FROM resource_masters WHERE id = $1`, [masterId]);
    const masterRow = masterResult.rows[0];
    if (!masterRow) throw new MasterServiceError('主档不存在', 404, 'MASTER_NOT_FOUND');
    const conflicts: SplitPreview['conflicts'] = [];
    const notes: string[] = [];
    if (masterRow.status !== 'merged' || !masterRow.merged_into_id) {
        conflicts.push({ code: 'MASTER_NOT_MERGED', message: '主档当前不是已合并状态', blocking: true });
    }
    const mapping = await readLastMergeMapping(client, masterId);
    if (!mapping) {
        conflicts.push({ code: 'MERGE_MAPPING_MISSING', message: '找不到可反向的归并映射', blocking: true });
    }
    const targetMasterId = mapping?.targetMasterId ?? masterRow.merged_into_id ?? masterId;
    const graphs = await readMasterGraph(client, [masterId, targetMasterId]);
    const sourceGraph = graphs.get(masterId);
    const targetGraph = graphs.get(targetMasterId);
    if (!sourceGraph || !targetGraph) throw new MasterServiceError('主档不存在', 404, 'MASTER_NOT_FOUND');
    const restoreBindings: SplitPreview['restoreBindings'] = [];
    const closeBindings: SplitPreview['closeBindings'] = [];
    const sourceEditionsById = new Map(sourceGraph.editions.map(edition => [edition.id, edition]));
    for (const entry of mapping?.entries ?? []) {
        const sourceEdition = sourceEditionsById.get(entry.sourceEditionId);
        // 归并前的绑定行仍在（只改了状态），按唯一键定位待恢复的绑定。
        const restoreBinding = sourceGraph.bindings.find(binding => binding.candidateId === entry.candidateId
            && binding.scopeKey === entry.scopeKey && binding.editionId === entry.sourceEditionId
            && binding.bindingKind === entry.bindingKind);
        if (!restoreBinding) {
            conflicts.push({ code: 'RESTORE_BINDING_MISSING', message: '找不到归并前保存的绑定', blocking: true,
                detail: { candidateId: entry.candidateId, scopeKey: entry.scopeKey } });
            continue;
        }
        if (entry.targetEditionId) {
            const targetBinding = targetGraph.bindings.find(binding => binding.candidateId === entry.candidateId
                && binding.scopeKey === entry.scopeKey && binding.editionId === entry.targetEditionId
                && binding.bindingKind === entry.bindingKind);
            if (targetBinding && targetBinding.state === 'active' && targetBinding.candidateId !== entry.candidateId) {
                conflicts.push({ code: 'PRIMARY_SLOT_OCCUPIED', message: '目标发行版本的主绑定位置已被占用', blocking: true,
                    detail: { editionId: entry.targetEditionId, scopeKey: entry.scopeKey } });
            } else if (targetBinding && targetBinding.state === 'active') {
                closeBindings.push({
                    bindingId: targetBinding.id,
                    candidateId: targetBinding.candidateId,
                    scopeKey: targetBinding.scopeKey,
                    editionId: targetBinding.editionId,
                    bindingKind: targetBinding.bindingKind,
                });
            }
        }
        restoreBindings.push({
            candidateId: entry.candidateId,
            scopeKey: entry.scopeKey,
            bindingKind: entry.bindingKind,
            sourceEditionId: entry.sourceEditionId,
            sourceEditionKey: sourceEdition?.editionKey ?? entry.sourceEditionKey,
            bindingId: restoreBinding.id,
            restoreState: entry.previousState === 'suggested' ? 'suggested' : 'active',
        });
    }
    notes.push('拆分只写新绑定状态，不删除候选、原始内容、资产或证据');
    const expectedVersions: MergeExpectedVersions = {
        sourceMasterId: masterId,
        targetMasterId,
        masters: [
            { id: sourceGraph.master.id, version: sourceGraph.master.version },
            { id: targetGraph.master.id, version: targetGraph.master.version },
        ].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)),
        editions: [...sourceGraph.editions, ...targetGraph.editions]
            .map(edition => ({ id: edition.id, version: edition.version }))
            .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)),
    };
    return {
        sourceMaster: sourceGraph.master,
        targetMaster: targetGraph.master,
        expectedVersions,
        restoreBindings,
        closeBindings,
        conflicts,
        notes,
    };
}

/**
 * 执行主档拆分（迁移契约 §5：按保存的映射做反向操作）。
 *
 * 校验摘要与预期版本后，在一个短事务内恢复来源主档的绑定、关闭目标侧新建绑定、
 * 把主档状态恢复为 `active` 并清除 `merged_into_id`，递增版本并追加审计。
 */
export async function applyMasterSplit(
    client: MasterDb,
    input: { previewDigest: string; expectedVersions: MergeExpectedVersions; actor?: string | null; requestId?: string | null; reason?: string | null },
): Promise<SplitPreview> {
    const previewDigest = requireText(input?.previewDigest, '预览摘要', 200);
    const expected = input?.expectedVersions;
    if (!expected || typeof expected !== 'object') throw new MasterServiceError('缺少预期版本集合', 400, 'INVALID_INPUT');
    const sourceMasterId = requireUuid(expected.sourceMasterId, '主档 ID');
    const targetMasterId = requireUuid(expected.targetMasterId, '合并目标主档 ID');
    const actor = optionalText(input?.actor, '操作者', 200);
    const requestId = optionalUuid(input?.requestId, '请求 ID');
    const reason = optionalText(input?.reason, '原因', 200);
    return withTransaction(client, async tx => {
        const body = await buildSplitPreviewBody(tx, sourceMasterId);
        const digest = sha256Digest(canonicalJson(body));
        if (digest !== previewDigest) {
            throw new MasterServiceError('拆分预览已失效，请重新预览', 409, 'MERGE_PREVIEW_STALE');
        }
        verifyExpectedVersions(expected, body.expectedVersions);
        const blocking = body.conflicts.filter(conflict => conflict.blocking);
        if (blocking.length) {
            throw new MasterServiceError('拆分预览存在未解决的冲突', 409, 'MERGE_BLOCKED');
        }
        const masters = await tx.query<MasterRow>(
            `SELECT id, master_key, title, normalized_title, resource_type, category, release_year, aliases, status,
                    merged_into_id, version, created_by_type
             FROM resource_masters WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
            [[sourceMasterId, targetMasterId]]);
        const sourceRow = masters.rows.find(row => row.id === sourceMasterId);
        if (!sourceRow) throw new MasterServiceError('主档不存在', 404, 'MASTER_NOT_FOUND');
        if (sourceRow.status !== 'merged') {
            throw new MasterServiceError('主档当前不是已合并状态', 409, 'MERGE_BLOCKED');
        }
        const restoreIds = body.restoreBindings.map(entry => entry.bindingId);
        if (restoreIds.length) {
            await tx.query(
                `UPDATE resource_master_bindings SET state = 'active', decided_by = $2, decided_at = now(), updated_at = now()
                 WHERE id = ANY($1::uuid[]) AND state = 'superseded'`, [restoreIds, actor]);
        }
        const closeIds = body.closeBindings.map(entry => entry.bindingId);
        if (closeIds.length) {
            await tx.query(
                `UPDATE resource_master_bindings SET state = 'superseded', decided_by = $2, decided_at = now(), updated_at = now()
                 WHERE id = ANY($1::uuid[]) AND state = 'active'`, [closeIds, actor]);
        }
        const restored = body.restoreBindings.filter(entry => entry.restoreState === 'active');
        if (restored.length) {
            const restoredByScope = new Map<string, number>();
            for (const entry of restored) {
                const key = `${entry.candidateId}|${entry.scopeKey}`;
                restoredByScope.set(key, (restoredByScope.get(key) ?? 0) + 1);
            }
            for (const [key, count] of restoredByScope) {
                if (count > 1) {
                    throw new MasterServiceError('同一候选片段存在多个待恢复主绑定，需要人工复核', 409, 'FRAGMENT_REVIEW_REQUIRED');
                }
            }
        }
        const sourceMasterVersion = toNumber(sourceRow.version) + 1;
        await tx.query(
            `UPDATE resource_masters SET status = 'active', merged_into_id = NULL, version = version + 1, updated_at = now()
             WHERE id = $1`, [sourceMasterId]);
        await tx.query('UPDATE resource_masters SET version = version + 1, updated_at = now() WHERE id = $1', [targetMasterId]);
        const touchedEditionIds = [...new Set([
            ...body.restoreBindings.map(entry => entry.sourceEditionId),
            ...body.closeBindings.map(entry => entry.editionId),
        ])];
        if (touchedEditionIds.length) {
            await tx.query(
                'UPDATE resource_editions SET version = version + 1, updated_at = now() WHERE id = ANY($1::uuid[])',
                [touchedEditionIds]);
        }
        await appendAudit(tx, {
            entityType: 'master',
            entityId: sourceMasterId,
            action: 'master_split',
            actorType: actorTypeOf(actor),
            actorId: actor,
            requestId,
            before: { version: toNumber(sourceRow.version), status: sourceRow.status, mergedIntoId: sourceRow.merged_into_id },
            after: { version: sourceMasterVersion, status: 'active', mergedIntoId: null,
                restoredBindings: body.restoreBindings.length, closedBindings: body.closeBindings.length },
            reason: reason ?? '主档拆分恢复绑定',
        });
        await appendAudit(tx, {
            entityType: 'master',
            entityId: targetMasterId,
            action: 'master_split',
            actorType: actorTypeOf(actor),
            actorId: actor,
            requestId,
            before: null,
            after: { changedBy: 'master_split' },
            reason: reason ?? '主档拆分关闭目标侧绑定',
        });
        for (const bindingId of [...restoreIds, ...closeIds]) {
            await appendAudit(tx, {
                entityType: 'binding',
                entityId: bindingId,
                action: 'binding_split',
                actorType: actorTypeOf(actor),
                actorId: actor,
                requestId,
                before: null,
                after: { changedBy: 'master_split' },
                reason: reason ?? '主档拆分调整绑定状态',
            });
        }
        const after = await buildSplitPreviewBody(tx, sourceMasterId);
        return { ...after, previewDigest: sha256Digest(canonicalJson(after)), generatedAt: new Date().toISOString() };
    });
}
