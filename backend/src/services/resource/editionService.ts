import type { Pool, PoolClient } from 'pg';
import {
    EditionTrackingError,
    recordEpisodeUpdate,
    type EpisodeEvidenceType,
    type EpisodeUpdateKind,
} from './editionTrackingService.js';

/**
 * M1 发行版本服务。
 *
 * 对应[迁移契约](../../../../docs/resource-m1-migration-contract.md) §3 三类版本分别选取、
 * [总方案](../../../../docs/automated-resource-operations-platform-plan.md) §6.3 发行版本模型
 * （清晰度、语言、字幕、剪辑、连载/完结、集数进度、缺失集）。
 *
 * 约束：
 * - 发行版本身份（`edition_key`、`master_id`）不可重建，只更新进度与状态；
 * - 所有写入都带乐观并发（`expectedVersion`），版本变化都追加审计；
 * - 指针只引用已确认的证据集合，不删除任何候选、原始内容或证据。
 *
 * 事实链：进度与状态变更统一走 `recordEpisodeUpdate`
 * （`resource_edition_episode_updates` 是发行版本进度变更的唯一事实链），
 * 本服务只负责语义映射、主档版本与审计，以及保持既有返回契约。
 */

export class EditionServiceError extends Error {
    constructor(message: string, readonly statusCode = 400, readonly code = 'INVALID_INPUT') {
        super(message);
        this.name = 'EditionServiceError';
    }
}

/** 可传入的数据库句柄：连接池（内部自开事务）或事务客户端（调用方持有事务）。 */
export type EditionDb = Pool | PoolClient;

export type EditionUpdateStatus = 'ongoing' | 'completed' | 'paused' | 'stale' | 'unknown';

/** 单集标识：规范化键 + 可选序号与展示名。 */
export interface EpisodeRef {
    key: string;
    index: number | null;
    label: string | null;
}

/** 缺集比对结果。 */
export interface MissingEpisodeSet {
    /** 候选声称存在、发行版本尚未收录的集（待补集）。 */
    missing: string[];
    /** 发行版本已收录、候选未提供的集。 */
    extra: string[];
    /** 双方都有的集。 */
    matched: string[];
}

export interface UpdateEditionProgressInput {
    editionId: string;
    expectedVersion: number;
    updateStatus?: EditionUpdateStatus;
    episodeCount?: number | null;
    latestEpisode?: number | null;
    episodes?: readonly unknown[];
    missingEpisodes?: readonly unknown[];
    lastEpisodeAt?: string | null;
    actor?: string;
    requestId?: string;
    reason?: string;
    /** 状态变更的证据类型；缺省时按操作者推断（人工确认 / 来源声明）。 */
    evidenceType?: EpisodeEvidenceType;
}

export interface EditionProgress {
    editionId: string;
    masterId: string;
    editionKey: string;
    version: number;
    updateStatus: EditionUpdateStatus;
    episodeCount: number | null;
    latestEpisode: number | null;
    episodes: EpisodeRef[];
    missingEpisodes: string[];
    lastEpisodeAt: string | null;
    masterVersion: number;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UPDATE_STATUSES: readonly EditionUpdateStatus[] = ['ongoing', 'completed', 'paused', 'stale', 'unknown'];

type EditionRow = {
    id: string;
    master_id: string;
    edition_key: string;
    label: string;
    version: string;
    update_status: EditionUpdateStatus;
    episode_count: number | null;
    latest_episode: number | null;
    episodes: unknown;
    missing_episodes: unknown;
    last_episode_at: Date | null;
};

type MasterRow = { id: string; version: string };

function isPool(db: EditionDb): db is Pool {
    // pg 的 PoolClient 也有 connect()，只能用 release() 区分：事务客户端有 release()，连接池没有。
    const candidate = db as unknown as { connect?: unknown; release?: unknown };
    return typeof candidate.connect === 'function' && typeof candidate.release !== 'function';
}

/** 传入连接池时由本函数开启事务；传入客户端时调用方持有事务，异常由调用方回滚。 */
async function withTransaction<Result>(db: EditionDb, operation: (client: PoolClient) => Promise<Result>): Promise<Result> {
    if (isPool(db)) {
        const client = await db.connect();
        try {
            await client.query('BEGIN');
            const result = await operation(client);
            await client.query('COMMIT');
            return result;
        } catch (error) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw error;
        } finally {
            client.release();
        }
    }
    return operation(db as PoolClient);
}

function requireUuid(value: unknown, field: string): string {
    if (typeof value !== 'string' || !UUID_PATTERN.test(value)) throw new EditionServiceError(`${field} 无效`, 400, 'INVALID_INPUT');
    return value.toLowerCase();
}

function requireVersion(value: unknown, field: string): number {
    const parsed = typeof value === 'number' ? value : Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 1) throw new EditionServiceError(`${field} 无效`, 400, 'INVALID_INPUT');
    return parsed;
}

function optionalCount(value: unknown, field: string): number | null {
    if (value === undefined || value === null) return null;
    const parsed = typeof value === 'number' ? value : Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 0) throw new EditionServiceError(`${field} 无效`, 400, 'INVALID_INPUT');
    return parsed;
}

function ensureStatus(value: unknown): EditionUpdateStatus {
    if (typeof value !== 'string' || !UPDATE_STATUSES.includes(value as EditionUpdateStatus)) {
        throw new EditionServiceError('更新状态无效', 400, 'INVALID_INPUT');
    }
    return value as EditionUpdateStatus;
}

/**
 * 规范化单集标识。
 *
 * 数字、"E01"、"EP1"、"第01集" 等写法统一成同一把键，避免来源各自的序号造成误判。
 */
export function canonicalEpisodeKey(value: unknown): string | null {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    const numeric = trimmed.match(/^(?:第)?0*(\d+)(?:集|话|期)?$/) ?? trimmed.match(/^e(?:p)?0*(\d+)$/i);
    if (numeric) return String(Number(numeric[1]));
    return trimmed.toLowerCase();
}

/** 解析一集的结构化表示。 */
export function toEpisodeRef(value: unknown): EpisodeRef | null {
    if (value === null || value === undefined) return null;
    if (typeof value === 'number' || typeof value === 'string') {
        const key = canonicalEpisodeKey(value);
        return key === null ? null : { key, index: null, label: null };
    }
    if (typeof value !== 'object' || Array.isArray(value)) return null;
    const source = value as Record<string, unknown>;
    const raw = source.key ?? source.id ?? source.index ?? source.episode ?? source.number ?? source.name ?? source.title;
    const key = canonicalEpisodeKey(raw);
    if (key === null) return null;
    const indexValue = source.index ?? source.episode ?? source.number;
    const index = typeof indexValue === 'number' && Number.isSafeInteger(indexValue) ? indexValue : Number.isSafeInteger(Number(indexValue)) && indexValue !== null && indexValue !== undefined ? Number(indexValue) : null;
    const labelValue = source.label ?? source.name ?? source.title;
    const label = typeof labelValue === 'string' && labelValue.trim() ? labelValue.trim() : null;
    return { key, index, label };
}

/** 解析一列单集标识，去重并保持稳定顺序。 */
export function toEpisodeRefs(values: readonly unknown[] | null | undefined): EpisodeRef[] {
    const seen = new Map<string, EpisodeRef>();
    for (const value of values ?? []) {
        const ref = toEpisodeRef(value);
        if (!ref) continue;
        if (!seen.has(ref.key)) seen.set(ref.key, ref);
    }
    return [...seen.values()];
}

/** 稳定排序：可解析为数字的按数值排，其余按字典序。 */
function sortKeys(keys: readonly string[]): string[] {
    return [...keys].sort((left, right) => {
        const leftNumber = Number(left);
        const rightNumber = Number(right);
        const leftIsNumber = Number.isSafeInteger(leftNumber) && leftNumber >= 0;
        const rightIsNumber = Number.isSafeInteger(rightNumber) && rightNumber >= 0;
        if (leftIsNumber && rightIsNumber) return leftNumber - rightNumber;
        if (leftIsNumber) return -1;
        if (rightIsNumber) return 1;
        return left < right ? -1 : left > right ? 1 : 0;
    });
}

/**
 * 纯函数：比较发行版本已知集与候选已知集，得出缺集。
 *
 * `missing` 是候选声称存在但发行版本尚未收录的集（待补集），
 * `extra` 是发行版本已收录但本次候选未提供的集。
 */
export function computeMissingEpisodeSet(
    editionEpisodes: readonly unknown[] | null | undefined,
    candidateEpisodes: readonly unknown[] | null | undefined,
): MissingEpisodeSet {
    const editionKeys = new Set(toEpisodeRefs(editionEpisodes).map(ref => ref.key));
    const candidateKeys = new Set(toEpisodeRefs(candidateEpisodes).map(ref => ref.key));
    const missing: string[] = [];
    const extra: string[] = [];
    const matched: string[] = [];
    for (const key of candidateKeys) {
        if (editionKeys.has(key)) matched.push(key);
        else missing.push(key);
    }
    for (const key of editionKeys) {
        if (!candidateKeys.has(key)) extra.push(key);
    }
    return { missing: sortKeys(missing), extra: sortKeys(extra), matched: sortKeys(matched) };
}

function toKeyList(values: readonly unknown[] | null | undefined): string[] {
    return sortKeys(toEpisodeRefs(values).map(ref => ref.key));
}

function readEpisodes(raw: unknown): EpisodeRef[] {
    if (!Array.isArray(raw)) return [];
    return toEpisodeRefs(raw);
}

function readKeyList(raw: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    return sortKeys(raw.map(value => canonicalEpisodeKey(value)).filter((value): value is string => value !== null));
}

/** 进度变更的事件类型：集数减少记为移除，否则记为新增。 */
type ProgressKind = 'EPISODE_ADDED' | 'EPISODE_REMOVED';

/** 事件语义映射结果。 */
interface UpdateSemantics {
    updateKind: EpisodeUpdateKind;
    evidenceType: EpisodeEvidenceType;
    explicitStatus: EditionUpdateStatus | null;
}

/**
 * 把入参映射成追更事件语义（总方案 §7.5 五态与证据要求）。
 *
 * - 纯进度更新（无状态变更）→ `EPISODE_ADDED` / `EPISODE_REMOVED` + `SOURCE_RECORD`；
 * - 完结 → `COMPLETION_DECLARED` + 人工确认或来源声明；
 * - 暂停 → `PAUSED` + 人工确认；恢复连载 → `RESUMED` + 人工确认；
 * - 断更/未知 → `MANUAL_CORRECTION` + 人工确认，并显式指定目标状态。
 */
function mapUpdateSemantics(input: {
    target: EditionUpdateStatus | null;
    progressKind: ProgressKind;
    evidenceType: EpisodeEvidenceType | null;
    actor: string | undefined;
}): UpdateSemantics {
    const { target, progressKind, evidenceType, actor } = input;
    if (!target) {
        return { updateKind: progressKind, evidenceType: 'SOURCE_RECORD', explicitStatus: null };
    }
    if (target === 'completed') {
        return {
            updateKind: 'COMPLETION_DECLARED',
            evidenceType: evidenceType ?? (actor ? 'MANUAL_CONFIRMATION' : 'SOURCE_DECLARATION'),
            explicitStatus: null,
        };
    }
    if (target === 'paused') {
        return { updateKind: 'PAUSED', evidenceType: 'MANUAL_CONFIRMATION', explicitStatus: null };
    }
    if (target === 'ongoing') {
        return { updateKind: 'RESUMED', evidenceType: 'MANUAL_CONFIRMATION', explicitStatus: null };
    }
    return { updateKind: 'MANUAL_CORRECTION', evidenceType: 'MANUAL_CONFIRMATION', explicitStatus: target };
}

/** 比较前后集集合，判断这次是新增还是移除。 */
function progressKindOf(current: readonly EpisodeRef[], next: readonly EpisodeRef[] | null): ProgressKind {
    // 没有给出集集合：集数没有变化，按新增记（不得凭空判定集数减少）。
    if (!next) return 'EPISODE_ADDED';
    const currentKeys = new Set(current.map(ref => ref.key));
    const nextKeys = new Set(next.map(ref => ref.key));
    const added = [...nextKeys].filter(key => !currentKeys.has(key)).length;
    const removed = [...currentKeys].filter(key => !nextKeys.has(key)).length;
    return removed > 0 && added === 0 ? 'EPISODE_REMOVED' : 'EPISODE_ADDED';
}

/**
 * 更新发行版本进度与状态（总方案 §6.3）。
 *
 * 事实链：进度与状态变更统一写 `resource_edition_episode_updates`（追更事件），
 * 本函数不再自己 UPDATE `resource_editions` 与写发行版本审计；
 * 主档版本递增与主档审计仍由本函数补齐，返回结构 `EditionProgress` 保持不变。
 *
 * 乐观并发失败返回 409 `EDITION_VERSION_CONFLICT`，不写入任何数据。
 */
export async function updateEditionProgress(db: EditionDb, input: UpdateEditionProgressInput): Promise<EditionProgress> {
    const editionId = requireUuid(input?.editionId, '发行版本 ID');
    const expectedVersion = requireVersion(input?.expectedVersion, '发行版本预期版本');
    const status = input.updateStatus === undefined ? null : ensureStatus(input.updateStatus);
    const episodeCount = optionalCount(input.episodeCount, '总集数');
    const latestEpisode = optionalCount(input.latestEpisode, '最新集');
    const missingEpisodes = input.missingEpisodes === undefined ? null : JSON.stringify(toKeyList(input.missingEpisodes));
    const hasLastEpisodeAt = input.lastEpisodeAt !== undefined;
    const lastEpisodeAt = input.lastEpisodeAt ?? null;
    return withTransaction(db, async client => {
        const editionResult = await client.query<EditionRow>(
            `SELECT id, master_id, edition_key, label, version, update_status, episode_count, latest_episode,
                    episodes, missing_episodes, last_episode_at
             FROM resource_editions WHERE id = $1 FOR UPDATE`, [editionId]);
        const edition = editionResult.rows[0];
        if (!edition) throw new EditionServiceError('发行版本不存在', 404, 'EDITION_NOT_FOUND');
        const currentVersion = Number(edition.version);
        if (currentVersion !== expectedVersion) {
            throw new EditionServiceError('发行版本已变化，请刷新后重试', 409, 'EDITION_VERSION_CONFLICT');
        }
        const masterResult = await client.query<MasterRow>(
            'SELECT id, version FROM resource_masters WHERE id = $1 FOR UPDATE', [edition.master_id]);
        const master = masterResult.rows[0];
        if (!master) throw new EditionServiceError('主档不存在', 404, 'MASTER_NOT_FOUND');

        const semantics = mapUpdateSemantics({
            target: status,
            progressKind: progressKindOf(
                readEpisodes(edition.episodes),
                input.episodes === undefined ? null : toEpisodeRefs(input.episodes),
            ),
            evidenceType: input.evidenceType ?? null,
            actor: input.actor,
        });

        // 追更事件是进度变更的唯一事实链：事件、发行版本进度与发行版本审计在同一个事务里落库。
        try {
            await recordEpisodeUpdate({
                editionId,
                updateKind: semantics.updateKind,
                evidenceType: semantics.evidenceType,
                evidenceRef: { source: 'edition-progress' },
                episodeCount,
                latestEpisode,
                episodes: input.episodes ?? null,
                updateStatus: semantics.explicitStatus,
                actor: input.actor ?? null,
                reason: input.reason ?? null,
                expectedVersion,
            }, client);
        } catch (error) {
            // 对外契约不变：版本冲突仍然是 409 EDITION_VERSION_CONFLICT。
            if (error instanceof EditionTrackingError && error.statusCode === 409) {
                throw new EditionServiceError(error.message, 409, error.code);
            }
            throw error;
        }

        // 入参显式给出的缺集与最后更新时间按调用方意图落库（不额外递增版本号）。
        if (missingEpisodes !== null || hasLastEpisodeAt) {
            await client.query(
                `UPDATE resource_editions SET
                    missing_episodes = CASE WHEN $2::boolean THEN $3::jsonb ELSE missing_episodes END,
                    last_episode_at = CASE WHEN $4::boolean THEN $5::timestamptz ELSE last_episode_at END
                 WHERE id = $1`,
                [editionId, missingEpisodes !== null, missingEpisodes, hasLastEpisodeAt, lastEpisodeAt]);
        }

        const masterVersion = Number(master.version) + 1;
        await client.query('UPDATE resource_masters SET version = version + 1, updated_at = now() WHERE id = $1', [edition.master_id]);
        await client.query(
            `INSERT INTO resource_audit_events (entity_type, entity_id, action, actor_type, actor_id, request_id,
                before_summary, after_summary, reason)
             VALUES ('master', $1, 'edition_progress', $2, $3, $4, $5::jsonb, $6::jsonb, $7)`,
            [edition.master_id, input.actor ? 'operator' : 'system', input.actor ?? null, input.requestId ?? null,
                JSON.stringify({ version: Number(master.version) }),
                JSON.stringify({ version: masterVersion }), input.reason ?? null]);

        const finalResult = await client.query<EditionRow>(
            `SELECT id, master_id, edition_key, label, version, update_status, episode_count, latest_episode,
                    episodes, missing_episodes, last_episode_at
             FROM resource_editions WHERE id = $1`, [editionId]);
        const row = finalResult.rows[0];
        if (!row) throw new EditionServiceError('发行版本读取失败', 500, 'EDITION_READ_FAILED');
        return {
            editionId: row.id,
            masterId: row.master_id,
            editionKey: row.edition_key,
            version: Number(row.version),
            updateStatus: row.update_status,
            episodeCount: row.episode_count,
            latestEpisode: row.latest_episode,
            episodes: readEpisodes(row.episodes),
            missingEpisodes: readKeyList(row.missing_episodes),
            lastEpisodeAt: row.last_episode_at ? row.last_episode_at.toISOString() : null,
            masterVersion,
        };
    });
}

/**
 * 比对候选已知集与发行版本已知集，给出缺集（迁移契约 §3.1）。
 *
 * `candidateEpisodes` 缺省时从候选的 `normalized_data.episodes` 读取。
 */
export async function computeMissingEpisodes(
    db: EditionDb,
    input: { editionId: string; candidateId?: string; candidateEpisodes?: readonly unknown[] },
): Promise<{ editionId: string; masterId: string; editionVersion: number; editionEpisodes: string[]; comparison: MissingEpisodeSet }> {
    const editionId = requireUuid(input?.editionId, '发行版本 ID');
    const candidateId = input?.candidateId === undefined ? null : requireUuid(input.candidateId, '候选 ID');
    const editionResult = await db.query<EditionRow>(
        `SELECT id, master_id, edition_key, label, version, update_status, episode_count, latest_episode,
                episodes, missing_episodes, last_episode_at
         FROM resource_editions WHERE id = $1`, [editionId]);
    const edition = editionResult.rows[0];
    if (!edition) throw new EditionServiceError('发行版本不存在', 404, 'EDITION_NOT_FOUND');
    let candidateEpisodes: readonly unknown[];
    if (input?.candidateEpisodes !== undefined) {
        candidateEpisodes = input.candidateEpisodes;
    } else if (candidateId) {
        const candidate = await db.query<{ normalized_data: unknown }>(
            'SELECT normalized_data FROM resource_candidates WHERE id = $1', [candidateId]);
        const data = candidate.rows[0]?.normalized_data;
        const raw = data && typeof data === 'object' && !Array.isArray(data)
            ? (data as Record<string, unknown>).episodes
            : undefined;
        candidateEpisodes = Array.isArray(raw) ? raw : [];
    } else {
        candidateEpisodes = [];
    }
    const editionEpisodes = readEpisodes(edition.episodes);
    return {
        editionId: edition.id,
        masterId: edition.master_id,
        editionVersion: Number(edition.version),
        editionEpisodes: editionEpisodes.map(ref => ref.key),
        comparison: computeMissingEpisodeSet(editionEpisodes, candidateEpisodes),
    };
}

/** 标记发行版本更新状态的入口。 */
export interface MarkEditionUpdateStatusInput {
    editionId: string;
    expectedVersion: number;
    status: EditionUpdateStatus;
    actor?: string;
    requestId?: string;
    reason?: string;
}

/** 统一标记发行版本更新状态（连载中/完结/暂停/断更）。 */
export async function markEditionUpdateStatus(db: EditionDb, input: MarkEditionUpdateStatusInput): Promise<EditionProgress> {
    return updateEditionProgress(db, {
        editionId: input.editionId,
        expectedVersion: input.expectedVersion,
        updateStatus: ensureStatus(input.status),
        actor: input.actor,
        requestId: input.requestId,
        reason: input.reason ?? `标记发行版本更新状态为 ${input.status}`,
    });
}

/** 标记为连载中。 */
export async function markEditionOngoing(db: EditionDb, input: Omit<MarkEditionUpdateStatusInput, 'status'>): Promise<EditionProgress> {
    return markEditionUpdateStatus(db, { ...input, status: 'ongoing' });
}

/** 标记为已完结。 */
export async function markEditionCompleted(db: EditionDb, input: Omit<MarkEditionUpdateStatusInput, 'status'>): Promise<EditionProgress> {
    return markEditionUpdateStatus(db, { ...input, status: 'completed' });
}

/** 标记为暂停更新。 */
export async function markEditionPaused(db: EditionDb, input: Omit<MarkEditionUpdateStatusInput, 'status'>): Promise<EditionProgress> {
    return markEditionUpdateStatus(db, { ...input, status: 'paused' });
}

/** 标记为断更/陈旧。 */
export async function markEditionStale(db: EditionDb, input: Omit<MarkEditionUpdateStatusInput, 'status'>): Promise<EditionProgress> {
    return markEditionUpdateStatus(db, { ...input, status: 'stale' });
}
