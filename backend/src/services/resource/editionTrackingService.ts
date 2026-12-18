import type { Pool, PoolClient } from 'pg';
import { pool } from '../../db/index.js';

/**
 * M3 连载追更服务：追更事件、跨来源缺集比对、断更提醒与追更配置。
 *
 * 对应[总方案](../../../../docs/automated-resource-operations-platform-plan.md) §7.5「连载追踪与增量更新」：
 * - 「状态」：ongoing/completed/paused/stale/unknown 五态；**状态变化必须有证据**
 *   （更新记录、人工确认或来源声明），不能仅凭多日无更新自动宣告完结；
 * - 「集数/章节进度」：记录 episode_count、latest_episode、episodes 与 missing_episodes；
 * - 「新增集数时每版生成完整交付清单」：只传差异文件，变更事件只记录变化文件；
 * - 「跨来源缺集比对」：同一发行版本绑定多个来源候选时按来源清单比对完整度，
 *   不能把缺失集静默当作完整；
 * - 「断更异常提醒」：ongoing 且超过配置天数无新增集时标记 stale 并生成提醒，
 *   **不自动删除已有内容、不取消发布**（不得改动发布绑定），来源恢复更新后回到 ongoing；
 * - 「人工与审计」：集数/完结状态可人工修正并记录原因，修正只作用于当前版本并保留历史。
 *
 * 安全约束：
 * - 凭据、完整分享链接与提取码不得写入本服务的任何列、审计摘要或错误消息；
 * - 证据引用（evidence_ref）只允许脱敏事实，不做链接与提取码存储；
 * - 修正类写入必须带原因（reason），否则拒绝。
 */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** 可传入的数据库句柄：连接池（内部自开事务）或调用方持有的事务客户端。 */
export type EditionTrackingDb = Pick<Pool, 'query'>;

/** 发行版本更新状态（总方案 §7.5 五态）。 */
export type EditionUpdateStatus = 'ongoing' | 'completed' | 'paused' | 'stale' | 'unknown';

/** 追更事件类型。 */
export type EpisodeUpdateKind =
    | 'EPISODE_ADDED'
    | 'EPISODE_REMOVED'
    | 'COMPLETION_DECLARED'
    | 'PAUSED'
    | 'RESUMED'
    | 'MANUAL_CORRECTION';

/** 追更证据类型：状态变化必须有证据（总方案 §7.5）。 */
export type EpisodeEvidenceType =
    | 'SOURCE_RECORD'
    | 'MANUAL_CONFIRMATION'
    | 'SOURCE_DECLARATION'
    | 'CROSS_SOURCE_DIFF';

const UPDATE_STATUSES: readonly EditionUpdateStatus[] = ['ongoing', 'completed', 'paused', 'stale', 'unknown'];
const UPDATE_KINDS: readonly EpisodeUpdateKind[] = [
    'EPISODE_ADDED', 'EPISODE_REMOVED', 'COMPLETION_DECLARED', 'PAUSED', 'RESUMED', 'MANUAL_CORRECTION',
];
const EVIDENCE_TYPES: readonly EpisodeEvidenceType[] = [
    'SOURCE_RECORD', 'MANUAL_CONFIRMATION', 'SOURCE_DECLARATION', 'CROSS_SOURCE_DIFF',
];

/** 宣告完结合法证据：只有来源声明或人工确认可以宣告完结。 */
const COMPLETION_EVIDENCE: readonly EpisodeEvidenceType[] = ['SOURCE_DECLARATION', 'MANUAL_CONFIRMATION'];

/** 默认断更阈值（天）。 */
export const DEFAULT_STALE_DAYS = 30;

/** 追更服务错误。 */
export class EditionTrackingError extends Error {
    constructor(message: string, readonly statusCode = 400, readonly code = 'INVALID_REQUEST') {
        super(message);
        this.name = 'EditionTrackingError';
    }
}

/** 追更事件入参。 */
export interface EpisodeUpdateInput {
    editionId: string;
    candidateId?: string | null;
    sourceId?: string | null;
    updateKind: EpisodeUpdateKind;
    evidenceType: EpisodeEvidenceType;
    evidenceRef?: Record<string, unknown>;
    episodeCount?: number | null;
    latestEpisode?: number | null;
    /** 已知集集合：兼容数字数组与 {key,index,label} 结构化数组。 */
    episodes?: readonly unknown[] | null;
    files?: string[] | null;
    previousFiles?: string[] | null;
    actor?: string | null;
    reason?: string | null;
    expectedVersion?: number | null;
    /** 人工修正时显式指定的目标状态（总方案 §7.5「修正只作用于当前版本」）。 */
    updateStatus?: EditionUpdateStatus | null;
}

/** 追更事件记录。 */
export interface EpisodeUpdateRecord {
    id: string;
    editionId: string;
    masterId: string;
    candidateId: string | null;
    sourceId: string | null;
    updateKind: EpisodeUpdateKind;
    evidenceType: EpisodeEvidenceType;
    evidenceRef: Record<string, unknown>;
    previousEpisodeCount: number | null;
    episodeCount: number | null;
    previousLatestEpisode: number | null;
    latestEpisode: number | null;
    addedEpisodes: number[];
    removedEpisodes: number[];
    changedFiles: string[];
    previousUpdateStatus: EditionUpdateStatus | null;
    updateStatus: EditionUpdateStatus;
    actor: string | null;
    reason: string | null;
    createdAt: string;
}

/** 发行版本进度快照。 */
export interface EditionSnapshot {
    editionId: string;
    masterId: string;
    editionKey: string;
    version: number;
    updateStatus: EditionUpdateStatus;
    episodeCount: number | null;
    latestEpisode: number | null;
    episodes: number[];
    missingEpisodes: number[];
    lastEpisodeAt: string | null;
    updatedAt: string;
}

/** 变化文件差异。 */
export interface ChangedFileDiff {
    added: string[];
    removed: string[];
    changed: string[];
}

/** 追更写入结果。 */
export interface EpisodeUpdateResult {
    update: EpisodeUpdateRecord;
    edition: EditionSnapshot;
    changedFiles: { added: string[]; removed: string[] };
}

/** 单来源覆盖度。 */
export interface SourceCoverage {
    editionId: string;
    candidateId: string;
    sourceId: string | null;
    episodeCount: number | null;
    latestEpisode: number | null;
    episodes: number[];
    missingEpisodes: number[];
    coverageRatio: number | null;
    isComplete: boolean;
    observedAt: string;
}

/** 跨来源覆盖比对结果。 */
export interface SourceCoverageComparison {
    editionId: string;
    completeEpisodeCount: number | null;
    missingEpisodes: number[];
    sources: Array<{
        candidateId: string;
        sourceId: string | null;
        episodeCount: number | null;
        latestEpisode: number | null;
        coverageRatio: number | null;
        isComplete: boolean;
        missingEpisodes: number[];
    }>;
    hasConflict: boolean;
}

/** 断更提醒。 */
export interface StaleAlert {
    id: string;
    editionId: string;
    masterId: string;
    alertKind: 'STALE_UPDATE' | 'MISSING_EPISODES' | 'COMPLETION_CONFLICT';
    state: 'open' | 'acknowledged' | 'resolved';
    thresholdDays: number;
    lastEpisodeAt: string | null;
    detectedAt: string;
    acknowledgedBy: string | null;
    acknowledgedAt: string | null;
    resolvedAt: string | null;
    detail: Record<string, unknown>;
}

/** 追更配置。 */
export interface TrackingConfig {
    scopeKey: string;
    scopeType: 'GLOBAL' | 'SOURCE' | 'EDITION';
    scopeId: string | null;
    staleDays: number;
    enabled: boolean;
    updatedBy: string | null;
    reason: string | null;
    createdAt: string;
    updatedAt: string;
}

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
    updated_at: Date;
};

type UpdateRow = {
    id: string;
    edition_id: string;
    master_id: string;
    candidate_id: string | null;
    source_id: string | null;
    update_kind: EpisodeUpdateKind;
    evidence_type: EpisodeEvidenceType;
    evidence_ref: unknown;
    previous_episode_count: number | null;
    episode_count: number | null;
    previous_latest_episode: number | null;
    latest_episode: number | null;
    added_episodes: unknown;
    removed_episodes: unknown;
    changed_files: unknown;
    previous_update_status: EditionUpdateStatus | null;
    update_status: EditionUpdateStatus;
    actor: string | null;
    reason: string | null;
    created_at: Date;
};

type CoverageRow = {
    edition_id: string;
    candidate_id: string;
    source_id: string | null;
    episode_count: number | null;
    latest_episode: number | null;
    episodes: unknown;
    missing_episodes: unknown;
    coverage_ratio: string | null;
    is_complete: boolean;
    observed_at: Date;
};

type AlertRow = {
    id: string;
    edition_id: string;
    master_id: string;
    alert_kind: StaleAlert['alertKind'];
    state: StaleAlert['state'];
    threshold_days: number;
    last_episode_at: Date | null;
    detected_at: Date;
    acknowledged_by: string | null;
    acknowledged_at: Date | null;
    resolved_at: Date | null;
    detail: unknown;
};

type ConfigRow = {
    id: string;
    scope_key: string;
    scope_type: TrackingConfig['scopeType'];
    scope_id: string | null;
    stale_days: number;
    enabled: boolean;
    updated_by: string | null;
    reason: string | null;
    created_at: Date;
    updated_at: Date;
};

/** 连接池自开事务；调用方已持有事务客户端时直接复用。 */
async function withTransaction<Result>(db: EditionTrackingDb, operation: (client: PoolClient) => Promise<Result>): Promise<Result> {
    const candidate = db as unknown as { connect?: () => Promise<PoolClient>; release?: () => void };
    if (typeof candidate.connect === 'function' && typeof candidate.release !== 'function') {
        const client = await candidate.connect();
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
    return operation(db as unknown as PoolClient);
}

function requireUuid(value: unknown, field: string): string {
    if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
        throw new EditionTrackingError(`${field}无效`, 400, 'INVALID_REQUEST');
    }
    return value.toLowerCase();
}

function optionalUuid(value: unknown, field: string): string | null {
    if (value === undefined || value === null) return null;
    return requireUuid(value, field);
}

function requireVersion(value: unknown): number {
    const parsed = typeof value === 'number' ? value : Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw new EditionTrackingError('预期版本无效', 400, 'INVALID_REQUEST');
    }
    return parsed;
}

function optionalPositiveInt(value: unknown, field: string): number | null {
    if (value === undefined || value === null) return null;
    const parsed = typeof value === 'number' ? value : Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw new EditionTrackingError(`${field}无效`, 400, 'INVALID_REQUEST');
    }
    return parsed;
}

function optionalText(value: unknown, field: string, maxLength = 500): string | null {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string') throw new EditionTrackingError(`${field}无效`, 400, 'INVALID_REQUEST');
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (trimmed.length > maxLength) throw new EditionTrackingError(`${field}过长`, 400, 'INVALID_REQUEST');
    return trimmed;
}

function requireUpdateKind(value: unknown): EpisodeUpdateKind {
    if (typeof value !== 'string' || !UPDATE_KINDS.includes(value as EpisodeUpdateKind)) {
        throw new EditionTrackingError('追更事件类型无效', 400, 'INVALID_REQUEST');
    }
    return value as EpisodeUpdateKind;
}

function requireEvidenceType(value: unknown): EpisodeEvidenceType {
    if (typeof value !== 'string' || !EVIDENCE_TYPES.includes(value as EpisodeEvidenceType)) {
        throw new EditionTrackingError('追更证据缺失或无效：状态变化必须有证据', 400, 'EDITION_EVIDENCE_REQUIRED');
    }
    return value as EpisodeEvidenceType;
}

function optionalUpdateStatus(value: unknown): EditionUpdateStatus | null {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string' || !UPDATE_STATUSES.includes(value as EditionUpdateStatus)) {
        throw new EditionTrackingError('更新状态无效', 400, 'INVALID_REQUEST');
    }
    return value as EditionUpdateStatus;
}

/** 宣告完结必须由来源声明或人工确认背书（总方案 §7.5）。 */
function assertEvidenceForKind(updateKind: EpisodeUpdateKind, evidenceType: EpisodeEvidenceType): void {
    if (updateKind === 'COMPLETION_DECLARED' && !COMPLETION_EVIDENCE.includes(evidenceType)) {
        throw new EditionTrackingError(
            '宣告完结必须提供来源声明或人工确认证据',
            400,
            'EDITION_EVIDENCE_REQUIRED',
        );
    }
}

/**
 * 规范化单集序号。
 *
 * 接受数字与 `'3'`、`'EP01'`、`'E01'`、`'第 3 集'`、`'3集'` 等写法，统一成正整数；
 * 无法解析时返回 null（不臆造集号）。
 */
export function normalizeEpisodeNumber(value: unknown): number | null {
    if (typeof value === 'number') {
        return Number.isSafeInteger(value) && value >= 1 ? value : null;
    }
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    const patterns = [
        /^(\d+)$/,
        /^[eE][pP]?\.?\s*0*(\d+)$/,
        /^第\s*0*(\d+)\s*[集话期]$/,
        /^0*(\d+)\s*[集话期]$/,
        /^[eE][pP]\.?\s*0*(\d+)\s*[集话期]$/,
    ];
    for (const pattern of patterns) {
        const matched = trimmed.match(pattern);
        if (!matched) continue;
        const parsed = Number(matched[1]);
        return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
    }
    return null;
}

/** 规范化集号列表：去重、升序、丢弃无法解析的项。 */
export function normalizeEpisodeList(values: readonly unknown[] | null | undefined): number[] {
    const seen = new Set<number>();
    for (const value of values ?? []) {
        const normalized = normalizeEpisodeNumber(value);
        if (normalized !== null) seen.add(normalized);
    }
    return [...seen].sort((left, right) => left - right);
}

/**
 * 纯函数：计算缺失集。
 *
 * 以已知完整集数为上限，返回 1..fullCount 中不在 known 里的升序集合；
 * 总集数未知或非正时返回空数组（未知不等于零缺失，完整与否由 episode_count 表达）。
 */
export function computeMissingEpisodes(fullCount: number, known: readonly number[]): number[] {
    if (!Number.isSafeInteger(fullCount) || fullCount <= 0) return [];
    const knownSet = new Set<number>();
    for (const value of known ?? []) {
        const normalized = normalizeEpisodeNumber(value);
        if (normalized !== null && normalized <= fullCount) knownSet.add(normalized);
    }
    const missing: number[] = [];
    for (let episode = 1; episode <= fullCount; episode += 1) {
        if (!knownSet.has(episode)) missing.push(episode);
    }
    return missing;
}

/** 解析相对路径条目：允许 `路径#摘要` 形式，便于识别同路径内容变化。 */
function splitFileEntries(values: readonly string[] | null | undefined): Map<string, string | null> {
    const entries = new Map<string, string | null>();
    for (const raw of values ?? []) {
        if (typeof raw !== 'string') continue;
        const trimmed = raw.trim();
        if (!trimmed) continue;
        const separator = trimmed.indexOf('#');
        const path = separator >= 0 ? trimmed.slice(0, separator).trim() : trimmed;
        const digest = separator >= 0 ? trimmed.slice(separator + 1).trim() : null;
        if (!path) continue;
        if (path.startsWith('/') || path.includes('..') || /^[a-zA-Z]:/.test(path)) {
            throw new EditionTrackingError('文件路径必须是安全的相对路径', 400, 'INVALID_FILE_PATH');
        }
        entries.set(path, digest || null);
    }
    return entries;
}

/**
 * 纯函数：计算相对路径集合差异。
 *
 * - added：本次新增的路径；
 * - removed：本次不再出现的路径；
 * - changed：两边都存在且摘要不同的路径（没有摘要证据时不算变化）。
 */
export function computeChangedFiles(previous: readonly string[], next: readonly string[]): ChangedFileDiff {
    const before = splitFileEntries(previous);
    const after = splitFileEntries(next);
    const added: string[] = [];
    const removed: string[] = [];
    const changed: string[] = [];
    for (const [path, digest] of after) {
        if (!before.has(path)) {
            added.push(path);
            continue;
        }
        const previousDigest = before.get(path) ?? null;
        if (previousDigest && digest && previousDigest !== digest) changed.push(path);
    }
    for (const path of before.keys()) {
        if (!after.has(path)) removed.push(path);
    }
    return { added: added.sort(), removed: removed.sort(), changed: changed.sort() };
}

/** 读取发行版本上已记录的集号（兼容 M1 的 {key,index,label} 结构）。 */
function readEpisodeNumbers(raw: unknown): number[] {
    return readEpisodeEntries(raw).map(entry => entry.number);
}

/** 单集条目：序号 + 可选展示名。 */
interface EpisodeEntry {
    number: number;
    label: string | null;
}

/**
 * 解析集条目列表：兼容数字数组与 {key,index,label} 结构化数组。
 *
 * 无法解析的条目直接丢弃（不臆造集号）；同一集号只保留首次出现的展示名；
 * 结果按集号升序，便于写列与差异比对保持稳定。
 */
function readEpisodeEntries(raw: unknown): EpisodeEntry[] {
    if (!Array.isArray(raw)) return [];
    const entries = new Map<number, string | null>();
    for (const item of raw) {
        if (item === null || item === undefined) continue;
        if (typeof item === 'object' && !Array.isArray(item)) {
            const source = item as Record<string, unknown>;
            const number = normalizeEpisodeNumber(source.key ?? source.index ?? source.number ?? source.episode ?? source.label);
            if (number === null) continue;
            const label = typeof source.label === 'string' && source.label.trim() ? source.label.trim() : null;
            if (!entries.has(number)) entries.set(number, label);
            continue;
        }
        const number = normalizeEpisodeNumber(item);
        if (number === null) continue;
        if (!entries.has(number)) entries.set(number, null);
    }
    return [...entries.entries()]
        .sort((left, right) => left[0] - right[0])
        .map(([number, label]) => ({ number, label }));
}

/**
 * 写回集数列时保留原有形状。
 *
 * M1 存的是结构化 [{key,index,label}]，追更服务内部用数字数组；
 * 若直接写数字数组会把 M1 的结构化形状压平（丢展示名，影响前端展示）。
 * 因此按旧值的形状落列：旧值是结构化就写结构化，
 * label 优先取本次输入，其次从旧结构按集号继承，新集没有来源时为 null。
 */
function writeEpisodeColumn(previousRaw: unknown, entries: readonly EpisodeEntry[]): unknown[] | number[] {
    const structured = Array.isArray(previousRaw)
        && previousRaw.some(item => typeof item === 'object' && item !== null && !Array.isArray(item));
    if (!structured) return entries.map(entry => entry.number);
    const inherited = new Map<number, string | null>();
    for (const entry of readEpisodeEntries(previousRaw)) inherited.set(entry.number, entry.label);
    return entries.map(entry => ({
        key: String(entry.number),
        index: entry.number,
        label: entry.label ?? inherited.get(entry.number) ?? null,
    }));
}

/** 计算目标状态（总方案 §7.5：来源恢复更新后回到 ongoing）。 */
function nextUpdateStatus(
    current: EditionUpdateStatus,
    updateKind: EpisodeUpdateKind,
    explicit: EditionUpdateStatus | null,
): EditionUpdateStatus {
    switch (updateKind) {
        case 'EPISODE_ADDED':
            return current === 'stale' || current === 'unknown' ? 'ongoing' : current;
        case 'RESUMED':
            return 'ongoing';
        case 'PAUSED':
            return 'paused';
        case 'COMPLETION_DECLARED':
            return 'completed';
        case 'MANUAL_CORRECTION':
            return explicit ?? current;
        case 'EPISODE_REMOVED':
        default:
            return current;
    }
}

function sanitizeEvidenceRef(value: unknown): Record<string, unknown> {
    if (value === undefined || value === null) return {};
    if (typeof value !== 'object' || Array.isArray(value)) {
        throw new EditionTrackingError('证据引用必须是 JSON 对象', 400, 'INVALID_REQUEST');
    }
    return value as Record<string, unknown>;
}

/**
 * 记录一次追更事件：写事件表、更新发行版本进度、写审计。
 *
 * 语义：
 * 1. 乐观并发：expectedVersion 与 `resource_editions.version` 不一致时抛 409；
 * 2. 状态变化必须有证据；宣告完结必须有来源声明或人工确认；
 * 3. 事件表保存前后集数、增删集、变化文件与前一个状态；
 * 4. 发行版本更新集数、最新集、已知集、缺集、最后更新时间与状态，版本号 +1；
 * 5. 变化文件只包含相对路径差异，供上层构建交付清单（只传差异文件）。
 */
export async function recordEpisodeUpdate(
    input: EpisodeUpdateInput,
    db: EditionTrackingDb = pool,
): Promise<EpisodeUpdateResult> {
    const editionId = requireUuid(input?.editionId, '发行版本 ID');
    const updateKind = requireUpdateKind(input?.updateKind);
    const evidenceType = requireEvidenceType(input?.evidenceType);
    assertEvidenceForKind(updateKind, evidenceType);
    const candidateId = optionalUuid(input.candidateId, '候选 ID');
    const sourceId = optionalUuid(input.sourceId, '来源 ID');
    const episodeCount = optionalPositiveInt(input.episodeCount, '已知完整集数');
    const latestEpisode = optionalPositiveInt(input.latestEpisode, '最新已获取集数');
    // 集集合兼容数字数组与 {key,index,label} 结构化数组；差异计算仍按归一后的集号。
    const episodeEntries = input.episodes === undefined || input.episodes === null
        ? null
        : readEpisodeEntries(input.episodes);
    const episodes = episodeEntries === null ? null : episodeEntries.map(entry => entry.number);
    // 提前校验相对路径（绝对路径与越级路径直接拒绝）。
    if (input.files !== undefined && input.files !== null) splitFileEntries(input.files);
    if (input.previousFiles !== undefined && input.previousFiles !== null) splitFileEntries(input.previousFiles);
    // 差异计算保留原始条目（含 `路径#摘要`），否则识别不出同路径内容变化。
    const rawFiles = input.files === undefined || input.files === null ? null : [...input.files];
    const rawPreviousFiles = input.previousFiles === undefined || input.previousFiles === null ? null : [...input.previousFiles];
    const actor = optionalText(input.actor, '操作者');
    const reason = optionalText(input.reason, '原因');
    const expectedVersion = input.expectedVersion === undefined || input.expectedVersion === null
        ? null
        : requireVersion(input.expectedVersion);
    const explicitStatus = optionalUpdateStatus(input.updateStatus);
    const evidenceRef = sanitizeEvidenceRef(input.evidenceRef);

    return withTransaction(db, async client => {
        const editionResult = await client.query<EditionRow>(
            `SELECT id, master_id, edition_key, label, version, update_status, episode_count, latest_episode,
                    episodes, missing_episodes, last_episode_at, updated_at
             FROM resource_editions WHERE id = $1 FOR UPDATE`,
            [editionId],
        );
        const edition = editionResult.rows[0];
        if (!edition) throw new EditionTrackingError('发行版本不存在', 404, 'EDITION_NOT_FOUND');
        const currentVersion = Number(edition.version);
        if (expectedVersion !== null && currentVersion !== expectedVersion) {
            throw new EditionTrackingError('发行版本已变化，请刷新后重试', 409, 'EDITION_VERSION_CONFLICT');
        }

        const previousEpisodes = readEpisodeNumbers(edition.episodes);
        const nextEpisodes = episodes ?? previousEpisodes;
        const nextEpisodeCount = episodeCount ?? edition.episode_count;
        const nextLatestEpisode = latestEpisode ?? edition.latest_episode;
        const missingEpisodes = nextEpisodeCount === null ? [] : computeMissingEpisodes(nextEpisodeCount, nextEpisodes);
        const previousSet = new Set(previousEpisodes);
        const nextSet = new Set(nextEpisodes);
        const addedEpisodes = nextEpisodes.filter(episode => !previousSet.has(episode));
        const removedEpisodes = previousEpisodes.filter(episode => !nextSet.has(episode));
        const fileDiff = computeChangedFiles(rawPreviousFiles ?? [], rawFiles ?? rawPreviousFiles ?? []);
        const updateStatus = nextUpdateStatus(edition.update_status, updateKind, explicitStatus);
        const hasNewEpisode = addedEpisodes.length > 0
            || (nextLatestEpisode !== null && edition.latest_episode !== null && nextLatestEpisode > edition.latest_episode);

        const inserted = await client.query<UpdateRow>(
            `INSERT INTO resource_edition_episode_updates (edition_id, master_id, candidate_id, source_id, update_kind,
                    evidence_type, evidence_ref, previous_episode_count, episode_count, previous_latest_episode,
                    latest_episode, added_episodes, removed_episodes, changed_files, previous_update_status,
                    update_status, actor, reason)
             VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12::jsonb, $13::jsonb, $14::jsonb, $15, $16, $17, $18)
             RETURNING id, edition_id, master_id, candidate_id, source_id, update_kind, evidence_type, evidence_ref,
                    previous_episode_count, episode_count, previous_latest_episode, latest_episode, added_episodes,
                    removed_episodes, changed_files, previous_update_status, update_status, actor, reason, created_at`,
            [
                editionId, edition.master_id, candidateId, sourceId, updateKind, evidenceType,
                JSON.stringify(evidenceRef), edition.episode_count, nextEpisodeCount, edition.latest_episode,
                nextLatestEpisode, JSON.stringify(addedEpisodes), JSON.stringify(removedEpisodes),
                JSON.stringify([...fileDiff.added, ...fileDiff.removed, ...fileDiff.changed]),
                edition.update_status, updateStatus, actor, reason,
            ],
        );
        const updateRow = inserted.rows[0];

        const updated = await client.query<EditionRow>(
            `UPDATE resource_editions SET
                episode_count = $2, latest_episode = $3,
                episodes = CASE WHEN $8::boolean THEN $4::jsonb ELSE episodes END,
                missing_episodes = $5::jsonb,
                last_episode_at = CASE WHEN $6::boolean THEN now() ELSE last_episode_at END,
                update_status = $7, version = version + 1, updated_at = now()
             WHERE id = $1
             RETURNING id, master_id, edition_key, label, version, update_status, episode_count, latest_episode,
                    episodes, missing_episodes, last_episode_at, updated_at`,
            [editionId, nextEpisodeCount, nextLatestEpisode,
                JSON.stringify(writeEpisodeColumn(edition.episodes, episodeEntries ?? readEpisodeEntries(edition.episodes))),
                JSON.stringify(missingEpisodes), hasNewEpisode, updateStatus, episodeEntries !== null],
        );
        const editionRow = updated.rows[0];

        // 审计：actor_type 区分人工与规则（总方案 §12.2），不得把规则写入伪装成人工操作。
        await client.query(
            `INSERT INTO resource_audit_events (entity_type, entity_id, action, actor_type, actor_id,
                    before_summary, after_summary, reason)
             VALUES ('resource_edition', $1, 'record_episode_update', $2, $3, $4::jsonb, $5::jsonb, $6)`,
            [
                editionId,
                actor ? 'operator' : 'system',
                actor,
                JSON.stringify({
                    version: currentVersion,
                    updateStatus: edition.update_status,
                    episodeCount: edition.episode_count,
                    latestEpisode: edition.latest_episode,
                    episodes: previousEpisodes,
                    missingEpisodes: readEpisodeNumbers(edition.missing_episodes),
                }),
                JSON.stringify({
                    version: Number(editionRow.version),
                    updateStatus: editionRow.update_status,
                    episodeCount: editionRow.episode_count,
                    latestEpisode: editionRow.latest_episode,
                    episodes: readEpisodeNumbers(editionRow.episodes),
                    missingEpisodes: readEpisodeNumbers(editionRow.missing_episodes),
                    addedEpisodes,
                    removedEpisodes,
                    changedFiles: fileDiff,
                }),
                reason,
            ],
        );

        return {
            update: toUpdateRecord(updateRow),
            edition: toEditionSnapshot(editionRow),
            changedFiles: { added: fileDiff.added, removed: fileDiff.removed },
        };
    });
}

function toUpdateRecord(row: UpdateRow): EpisodeUpdateRecord {
    return {
        id: row.id,
        editionId: row.edition_id,
        masterId: row.master_id,
        candidateId: row.candidate_id,
        sourceId: row.source_id,
        updateKind: row.update_kind,
        evidenceType: row.evidence_type,
        evidenceRef: (row.evidence_ref && typeof row.evidence_ref === 'object' && !Array.isArray(row.evidence_ref))
            ? row.evidence_ref as Record<string, unknown>
            : {},
        previousEpisodeCount: row.previous_episode_count,
        episodeCount: row.episode_count,
        previousLatestEpisode: row.previous_latest_episode,
        latestEpisode: row.latest_episode,
        addedEpisodes: readEpisodeNumbers(row.added_episodes),
        removedEpisodes: readEpisodeNumbers(row.removed_episodes),
        changedFiles: Array.isArray(row.changed_files)
            ? row.changed_files.filter((item): item is string => typeof item === 'string')
            : [],
        previousUpdateStatus: row.previous_update_status,
        updateStatus: row.update_status,
        actor: row.actor,
        reason: row.reason,
        createdAt: row.created_at.toISOString(),
    };
}

function toEditionSnapshot(row: EditionRow): EditionSnapshot {
    return {
        editionId: row.id,
        masterId: row.master_id,
        editionKey: row.edition_key,
        version: Number(row.version),
        updateStatus: row.update_status,
        episodeCount: row.episode_count,
        latestEpisode: row.latest_episode,
        episodes: readEpisodeNumbers(row.episodes),
        missingEpisodes: readEpisodeNumbers(row.missing_episodes),
        lastEpisodeAt: row.last_episode_at ? row.last_episode_at.toISOString() : null,
        updatedAt: row.updated_at.toISOString(),
    };
}

/** 人工修正集数与完结状态。 */
export interface CorrectEpisodeProgressInput {
    editionId: string;
    episodeCount?: number | null;
    latestEpisode?: number | null;
    /** 已知集集合：兼容数字数组与 {key,index,label} 结构化数组。 */
    episodes?: readonly unknown[] | null;
    updateStatus?: EditionUpdateStatus | null;
    actor: string;
    reason: string;
    expectedVersion?: number | null;
}

/**
 * 人工修正集数/完结状态。
 *
 * 只作用于当前版本并保留历史：写一条 MANUAL_CORRECTION 事件（人工确认为证据），
 * 原版本事件不被覆盖或删除（总方案 §7.5「修正只作用于当前版本并保留历史」）。
 */
export async function correctEpisodeProgress(
    input: CorrectEpisodeProgressInput,
    db: EditionTrackingDb = pool,
): Promise<EpisodeUpdateResult> {
    const reason = optionalText(input?.reason, '原因');
    if (!reason) throw new EditionTrackingError('人工修正必须填写原因', 400, 'EDITION_REASON_REQUIRED');
    return recordEpisodeUpdate({
        editionId: input.editionId,
        updateKind: 'MANUAL_CORRECTION',
        evidenceType: 'MANUAL_CONFIRMATION',
        evidenceRef: { correction: 'manual' },
        episodeCount: input.episodeCount ?? null,
        latestEpisode: input.latestEpisode ?? null,
        episodes: input.episodes ?? null,
        updateStatus: input.updateStatus ?? null,
        actor: input.actor,
        reason,
        expectedVersion: input.expectedVersion ?? null,
    }, db);
}

/**
 * 标记发行版本更新状态（人工或来源声明）。
 *
 * 走与追更事件同一套证据与审计规则：宣告完结必须有来源声明或人工确认。
 */
export async function setEditionUpdateStatus(
    editionId: string,
    status: EditionUpdateStatus,
    db: EditionTrackingDb = pool,
    options: {
        evidenceType: EpisodeEvidenceType;
        evidenceRef?: Record<string, unknown>;
        actor?: string | null;
        reason?: string | null;
        expectedVersion?: number | null;
    },
): Promise<EpisodeUpdateResult> {
    const target = optionalUpdateStatus(status);
    if (!target) throw new EditionTrackingError('更新状态无效', 400, 'INVALID_REQUEST');
    const kind: EpisodeUpdateKind = target === 'completed'
        ? 'COMPLETION_DECLARED'
        : target === 'paused'
            ? 'PAUSED'
            : target === 'ongoing'
                ? 'RESUMED'
                : 'MANUAL_CORRECTION';
    return recordEpisodeUpdate({
        editionId,
        updateKind: kind,
        evidenceType: options?.evidenceType,
        evidenceRef: options?.evidenceRef ?? {},
        updateStatus: target,
        actor: options?.actor ?? null,
        reason: options?.reason ?? null,
        expectedVersion: options?.expectedVersion ?? null,
    }, db);
}

/** 记录单来源覆盖度。 */
export interface UpsertSourceCoverageInput {
    editionId: string;
    candidateId: string;
    sourceId?: string | null;
    episodeCount?: number | null;
    latestEpisode?: number | null;
    episodes?: number[] | null;
}

/**
 * 写入/更新单来源覆盖度。
 *
 * 缺集按该来源自身的总集数计算；覆盖率 = 已知集数 / 总集数（总集数未知时为 null）；
 * is_complete 仅在总集数已知且无缺集时为真。
 */
export async function upsertSourceCoverage(
    input: UpsertSourceCoverageInput,
    db: EditionTrackingDb = pool,
): Promise<SourceCoverage> {
    const editionId = requireUuid(input?.editionId, '发行版本 ID');
    const candidateId = requireUuid(input?.candidateId, '候选 ID');
    const sourceId = optionalUuid(input?.sourceId, '来源 ID');
    const episodeCount = optionalPositiveInt(input?.episodeCount, '来源总集数');
    const latestEpisode = optionalPositiveInt(input?.latestEpisode, '来源最新集');
    const episodes = input?.episodes === undefined || input?.episodes === null ? [] : normalizeEpisodeList(input.episodes);
    const missingEpisodes = episodeCount === null ? [] : computeMissingEpisodes(episodeCount, episodes);
    const coverageRatio = episodeCount === null || episodeCount <= 0
        ? null
        : Math.round(((episodeCount - missingEpisodes.length) / episodeCount) * 10000) / 10000;
    const isComplete = episodeCount !== null && episodeCount > 0 && missingEpisodes.length === 0;

    const result = await db.query<CoverageRow>(
        `INSERT INTO resource_edition_source_coverage (edition_id, candidate_id, source_id, episode_count,
                latest_episode, episodes, missing_episodes, coverage_ratio, is_complete, observed_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, now())
         ON CONFLICT (edition_id, candidate_id) DO UPDATE SET
                source_id = EXCLUDED.source_id, episode_count = EXCLUDED.episode_count,
                latest_episode = EXCLUDED.latest_episode, episodes = EXCLUDED.episodes,
                missing_episodes = EXCLUDED.missing_episodes, coverage_ratio = EXCLUDED.coverage_ratio,
                is_complete = EXCLUDED.is_complete, observed_at = now()
         RETURNING edition_id, candidate_id, source_id, episode_count, latest_episode, episodes,
                missing_episodes, coverage_ratio, is_complete, observed_at`,
        [editionId, candidateId, sourceId, episodeCount, latestEpisode, JSON.stringify(episodes),
            JSON.stringify(missingEpisodes), coverageRatio, isComplete],
    );
    return toSourceCoverage(result.rows[0]);
}

function toSourceCoverage(row: CoverageRow): SourceCoverage {
    return {
        editionId: row.edition_id,
        candidateId: row.candidate_id,
        sourceId: row.source_id,
        episodeCount: row.episode_count,
        latestEpisode: row.latest_episode,
        episodes: readEpisodeNumbers(row.episodes),
        missingEpisodes: readEpisodeNumbers(row.missing_episodes),
        coverageRatio: row.coverage_ratio === null ? null : Number(row.coverage_ratio),
        isComplete: row.is_complete,
        observedAt: row.observed_at.toISOString(),
    };
}

/**
 * 跨来源缺集比对。
 *
 * 总集数取各来源 `episode_count` 的最大值；
 * 缺集 = 以最大值为基准、**并非每个来源都提供**的集（各来源缺集的并集），
 * 这样"最大来源恰好完整"不会把其他来源的缺集变成空集 —— 不能把缺失集静默当作完整
 * （总方案 §7.5「跨来源缺集比对」、验收：百度 30 集/夸克 28 集时正确显示缺失集且不冒充完整）。
 *
 * 每个来源给出相对最大集数的缺集与是否完整；来源集数不一致时给出冲突标记。
 */
export async function compareSourceCoverage(
    editionId: string,
    db: EditionTrackingDb = pool,
): Promise<SourceCoverageComparison> {
    const parsedEditionId = requireUuid(editionId, '发行版本 ID');
    const result = await db.query<CoverageRow>(
        `SELECT edition_id, candidate_id, source_id, episode_count, latest_episode, episodes, missing_episodes,
                coverage_ratio, is_complete, observed_at
         FROM resource_edition_source_coverage WHERE edition_id = $1 ORDER BY candidate_id`,
        [parsedEditionId],
    );
    const rows = result.rows.map(row => ({
        candidateId: row.candidate_id,
        sourceId: row.source_id,
        episodeCount: row.episode_count,
        latestEpisode: row.latest_episode,
        episodes: readEpisodeNumbers(row.episodes),
        coverageRatio: row.coverage_ratio === null ? null : Number(row.coverage_ratio),
        storedComplete: row.is_complete,
    }));
    const counts = rows.map(row => row.episodeCount).filter((value): value is number => value !== null);
    const completeEpisodeCount = counts.length ? Math.max(...counts) : null;
    // 交集：所有来源都提供的集；"不是每个来源都提供"的集就是跨来源缺集。
    let shared: Set<number> | null = null;
    for (const row of rows) {
        const current = new Set(row.episodes);
        if (shared === null) {
            shared = current;
            continue;
        }
        const intersection = new Set<number>();
        for (const episode of shared) {
            if (current.has(episode)) intersection.add(episode);
        }
        shared = intersection;
    }
    const missingEpisodes = completeEpisodeCount === null
        ? []
        : computeMissingEpisodes(completeEpisodeCount, [...(shared ?? [])]);
    const sources = rows.map(row => {
        const relativeMissing = completeEpisodeCount === null
            ? []
            : computeMissingEpisodes(completeEpisodeCount, row.episodes);
        return {
            candidateId: row.candidateId,
            sourceId: row.sourceId,
            episodeCount: row.episodeCount,
            latestEpisode: row.latestEpisode,
            coverageRatio: row.coverageRatio,
            isComplete: completeEpisodeCount === null
                ? row.storedComplete
                : relativeMissing.length === 0,
            missingEpisodes: relativeMissing,
        };
    });
    const actualCounts = new Set(rows.map(row => row.episodes.length));
    const hasConflict = new Set(counts).size > 1 || actualCounts.size > 1;
    return { editionId: parsedEditionId, completeEpisodeCount, missingEpisodes, sources, hasConflict };
}

/** 追更配置范围。 */
export interface TrackingScope {
    editionId?: string | null;
    sourceId?: string | null;
}

/** 解析出的追更配置（按最具体范围优先）。 */
interface ResolvedTracking {
    thresholdDays: number;
    enabled: boolean;
    scopeKey: string | null;
}

/** 按发行版本 → 来源 → 全局的顺序解析断更阈值与开关。 */
async function resolveTracking(scope: TrackingScope, db: EditionTrackingDb): Promise<ResolvedTracking> {
    const scopeKeys: string[] = [];
    if (scope?.editionId) scopeKeys.push(`edition:${scope.editionId}`);
    if (scope?.sourceId) scopeKeys.push(`source:${scope.sourceId}`);
    scopeKeys.push('global');
    for (const scopeKey of scopeKeys) {
        const result = await db.query<ConfigRow>(
            `SELECT id, scope_key, scope_type, scope_id, stale_days, enabled, updated_by, reason, created_at, updated_at
             FROM resource_edition_tracking_config WHERE scope_key = $1`,
            [scopeKey],
        );
        const row = result.rows[0];
        if (!row) continue;
        return { thresholdDays: row.stale_days, enabled: row.enabled, scopeKey: row.scope_key };
    }
    return { thresholdDays: DEFAULT_STALE_DAYS, enabled: true, scopeKey: null };
}

/**
 * 解析断更阈值天数。
 *
 * 优先级：入参 staleDays > 追更配置（发行版本 → 来源 → 全局）> 默认 30 天。
 */
export async function resolveStaleDays(scope: TrackingScope, db: EditionTrackingDb = pool): Promise<number> {
    const resolved = await resolveTracking(scope ?? {}, db);
    return resolved.thresholdDays;
}

/** 读取追更配置。 */
export async function getTrackingConfig(scopeKey: string, db: EditionTrackingDb = pool): Promise<TrackingConfig | null> {
    if (typeof scopeKey !== 'string' || !scopeKey.trim()) {
        throw new EditionTrackingError('配置范围键无效', 400, 'INVALID_REQUEST');
    }
    const result = await db.query<ConfigRow>(
        `SELECT id, scope_key, scope_type, scope_id, stale_days, enabled, updated_by, reason, created_at, updated_at
         FROM resource_edition_tracking_config WHERE scope_key = $1`,
        [scopeKey.trim()],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
        scopeKey: row.scope_key,
        scopeType: row.scope_type,
        scopeId: row.scope_id,
        staleDays: row.stale_days,
        enabled: row.enabled,
        updatedBy: row.updated_by,
        reason: row.reason,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
    };
}

/** 写入追更配置。 */
export interface UpsertTrackingConfigInput {
    scopeKey: string;
    scopeType: 'GLOBAL' | 'SOURCE' | 'EDITION';
    scopeId?: string | null;
    staleDays: number;
    enabled: boolean;
    actor: string;
    reason: string;
}

/** 新增或更新追更配置（按范围键幂等）。 */
export async function upsertTrackingConfig(
    input: UpsertTrackingConfigInput,
    db: EditionTrackingDb = pool,
): Promise<TrackingConfig> {
    const scopeKey = optionalText(input?.scopeKey, '配置范围键');
    if (!scopeKey) throw new EditionTrackingError('配置范围键无效', 400, 'INVALID_REQUEST');
    const scopeType = input?.scopeType;
    if (scopeType !== 'GLOBAL' && scopeType !== 'SOURCE' && scopeType !== 'EDITION') {
        throw new EditionTrackingError('配置范围类型无效', 400, 'INVALID_REQUEST');
    }
    const scopeId = optionalUuid(input?.scopeId, '配置范围 ID');
    const staleDays = requireVersion(input?.staleDays);
    const actor = optionalText(input?.actor, '操作者');
    if (!actor) throw new EditionTrackingError('操作者无效', 400, 'INVALID_REQUEST');
    const reason = optionalText(input?.reason, '原因');
    if (!reason) throw new EditionTrackingError('配置变更必须填写原因', 400, 'EDITION_REASON_REQUIRED');
    const result = await db.query<ConfigRow>(
        `INSERT INTO resource_edition_tracking_config (scope_key, scope_type, scope_id, stale_days, enabled,
                updated_by, reason)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (scope_key) DO UPDATE SET scope_type = EXCLUDED.scope_type, scope_id = EXCLUDED.scope_id,
                stale_days = EXCLUDED.stale_days, enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by,
                reason = EXCLUDED.reason, updated_at = now()
         RETURNING id, scope_key, scope_type, scope_id, stale_days, enabled, updated_by, reason, created_at, updated_at`,
        [scopeKey, scopeType, scopeId, staleDays, input.enabled !== false, actor, reason],
    );
    const row = result.rows[0];
    return {
        scopeKey: row.scope_key,
        scopeType: row.scope_type,
        scopeId: row.scope_id,
        staleDays: row.stale_days,
        enabled: row.enabled,
        updatedBy: row.updated_by,
        reason: row.reason,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
    };
}

/** 断更评估结果。 */
export interface StalenessEvaluation {
    stale: boolean;
    alert: StaleAlert | null;
    thresholdDays: number;
}

/**
 * 评估断更。
 *
 * 仅当发行版本状态为 ongoing 且最后更新距今超过阈值天数时判定为 stale：
 * 写/更新一条断更提醒（部分唯一索引保证不重复开），并把状态改为 stale。
 * **不删除已有内容、不取消发布**（不得改动发布绑定）。
 */
export async function evaluateStaleness(
    editionId: string,
    db: EditionTrackingDb = pool,
    options: { now?: Date | string; staleDays?: number; sourceId?: string | null } = {},
): Promise<StalenessEvaluation> {
    const parsedEditionId = requireUuid(editionId, '发行版本 ID');
    const now = resolveNow(options?.now);
    const scopeSourceId = options?.sourceId ? requireUuid(options.sourceId, '来源 ID') : null;
    const configured = await resolveTracking({ editionId: parsedEditionId, sourceId: scopeSourceId }, db);
    const thresholdDays = options?.staleDays !== undefined && options?.staleDays !== null
        ? requireVersion(options.staleDays)
        : configured.thresholdDays;
    if (!configured.enabled) {
        return { stale: false, alert: null, thresholdDays };
    }

    return withTransaction(db, async client => {
        const editionResult = await client.query<EditionRow>(
            `SELECT id, master_id, edition_key, label, version, update_status, episode_count, latest_episode,
                    episodes, missing_episodes, last_episode_at, updated_at
             FROM resource_editions WHERE id = $1 FOR UPDATE`,
            [parsedEditionId],
        );
        const edition = editionResult.rows[0];
        if (!edition) throw new EditionTrackingError('发行版本不存在', 404, 'EDITION_NOT_FOUND');

        if (edition.update_status === 'stale') {
            const existing = await client.query<AlertRow>(
                `SELECT id, edition_id, master_id, alert_kind, state, threshold_days, last_episode_at, detected_at,
                        acknowledged_by, acknowledged_at, resolved_at, detail
                 FROM resource_stale_episode_alerts
                 WHERE edition_id = $1 AND alert_kind = 'STALE_UPDATE' AND state IN ('open','acknowledged')
                 ORDER BY detected_at DESC LIMIT 1`,
                [parsedEditionId],
            );
            return {
                stale: true,
                alert: existing.rows[0] ? toStaleAlert(existing.rows[0]) : null,
                thresholdDays,
            };
        }
        if (edition.update_status !== 'ongoing') {
            return { stale: false, alert: null, thresholdDays };
        }
        if (!edition.last_episode_at) {
            // 没有最后更新时间就没有断更证据，宁可不判定也不臆造。
            return { stale: false, alert: null, thresholdDays };
        }
        const ageDays = (now.getTime() - edition.last_episode_at.getTime()) / (24 * 60 * 60 * 1000);
        if (ageDays < thresholdDays) {
            return { stale: false, alert: null, thresholdDays };
        }

        const detail = {
            staleDays: thresholdDays,
            ageDays: Math.round(ageDays * 100) / 100,
            episodeCount: edition.episode_count,
            latestEpisode: edition.latest_episode,
            scopeKey: configured.scopeKey,
        };
        const inserted = await client.query<AlertRow>(
            `INSERT INTO resource_stale_episode_alerts (edition_id, master_id, alert_kind, state, threshold_days,
                    last_episode_at, detected_at, detail)
             VALUES ($1, $2, 'STALE_UPDATE', 'open', $3, $4, $5, $6::jsonb)
             ON CONFLICT (edition_id, alert_kind) WHERE state IN ('open','acknowledged') DO UPDATE SET
                    threshold_days = EXCLUDED.threshold_days, last_episode_at = EXCLUDED.last_episode_at,
                    detected_at = EXCLUDED.detected_at, detail = EXCLUDED.detail
             RETURNING id, edition_id, master_id, alert_kind, state, threshold_days, last_episode_at, detected_at,
                    acknowledged_by, acknowledged_at, resolved_at, detail`,
            [parsedEditionId, edition.master_id, thresholdDays, edition.last_episode_at, now, JSON.stringify(detail)],
        );
        const alertRow = inserted.rows[0];
        await client.query(
            `UPDATE resource_editions SET update_status = 'stale', version = version + 1, updated_at = now()
             WHERE id = $1`,
            [parsedEditionId],
        );
        await client.query(
            `INSERT INTO resource_audit_events (entity_type, entity_id, action, actor_type, before_summary,
                    after_summary, reason)
             VALUES ('resource_edition', $1, 'mark_stale_update', 'system', $2::jsonb, $3::jsonb, $4)`,
            [
                parsedEditionId,
                JSON.stringify({ updateStatus: edition.update_status, lastEpisodeAt: edition.last_episode_at?.toISOString() ?? null }),
                JSON.stringify({ updateStatus: 'stale', thresholdDays, alertId: alertRow.id }),
                `超过 ${thresholdDays} 天无新增集`,
            ],
        );
        return { stale: true, alert: toStaleAlert(alertRow), thresholdDays };
    });
}

function resolveNow(value: Date | string | undefined): Date {
    if (value === undefined || value === null) return new Date();
    const parsed = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(parsed.getTime())) throw new EditionTrackingError('时间参数无效', 400, 'INVALID_REQUEST');
    return parsed;
}

function toStaleAlert(row: AlertRow): StaleAlert {
    return {
        id: row.id,
        editionId: row.edition_id,
        masterId: row.master_id,
        alertKind: row.alert_kind,
        state: row.state,
        thresholdDays: row.threshold_days,
        lastEpisodeAt: row.last_episode_at ? row.last_episode_at.toISOString() : null,
        detectedAt: row.detected_at.toISOString(),
        acknowledgedBy: row.acknowledged_by,
        acknowledgedAt: row.acknowledged_at ? row.acknowledged_at.toISOString() : null,
        resolvedAt: row.resolved_at ? row.resolved_at.toISOString() : null,
        detail: (row.detail && typeof row.detail === 'object' && !Array.isArray(row.detail))
            ? row.detail as Record<string, unknown>
            : {},
    };
}

/** 断更提醒筛选条件。 */
export interface StaleAlertFilters {
    state?: 'open' | 'acknowledged' | 'resolved';
    editionId?: string;
    masterId?: string;
    limit?: number;
    offset?: number;
}

/** 列出断更提醒。 */
export async function listStaleAlerts(
    filters: StaleAlertFilters = {},
    db: EditionTrackingDb = pool,
): Promise<StaleAlert[]> {
    const limit = Math.min(Math.max(Number(filters?.limit ?? 50) || 50, 1), 200);
    const offset = Math.max(Number(filters?.offset ?? 0) || 0, 0);
    const result = await db.query<AlertRow>(
        `SELECT id, edition_id, master_id, alert_kind, state, threshold_days, last_episode_at, detected_at,
                acknowledged_by, acknowledged_at, resolved_at, detail
         FROM resource_stale_episode_alerts
         WHERE ($1::text IS NULL OR state = $1)
           AND ($2::uuid IS NULL OR edition_id = $2)
           AND ($3::uuid IS NULL OR master_id = $3)
         ORDER BY detected_at DESC LIMIT $4 OFFSET $5`,
        [filters?.state ?? null, filters?.editionId ?? null, filters?.masterId ?? null, limit, offset],
    );
    return result.rows.map(toStaleAlert);
}

/** 受理断更提醒。 */
export async function acknowledgeStaleAlert(
    id: string,
    db: EditionTrackingDb = pool,
    options: { actor: string; note?: string | null },
): Promise<StaleAlert> {
    const alertId = requireUuid(id, '提醒 ID');
    const actor = optionalText(options?.actor, '操作者');
    if (!actor) throw new EditionTrackingError('操作者无效', 400, 'INVALID_REQUEST');
    const result = await db.query<AlertRow>(
        `UPDATE resource_stale_episode_alerts SET state = 'acknowledged', acknowledged_by = $2,
                acknowledged_at = now(), detail = detail || jsonb_build_object('note', $3::text)
         WHERE id = $1 AND state = 'open'
         RETURNING id, edition_id, master_id, alert_kind, state, threshold_days, last_episode_at, detected_at,
                acknowledged_by, acknowledged_at, resolved_at, detail`,
        [alertId, actor, options?.note ?? ''],
    );
    const row = result.rows[0];
    if (!row) throw new EditionTrackingError('提醒不存在或已受理', 404, 'ALERT_NOT_FOUND');
    return toStaleAlert(row);
}

/**
 * 关闭断更提醒。
 *
 * 关闭时把发行版本状态恢复为 ongoing（可按备注或显式参数指定其他状态），
 * 关闭后同一发行版本同一类提醒允许重新开启。
 */
export async function resolveStaleAlert(
    id: string,
    db: EditionTrackingDb = pool,
    options: { actor: string; note?: string | null; status?: EditionUpdateStatus | null },
): Promise<StaleAlert> {
    const alertId = requireUuid(id, '提醒 ID');
    const actor = optionalText(options?.actor, '操作者');
    if (!actor) throw new EditionTrackingError('操作者无效', 400, 'INVALID_REQUEST');
    const explicit = optionalUpdateStatus(options?.status);
    const target = explicit ?? statusFromNote(options?.note) ?? 'ongoing';

    return withTransaction(db, async client => {
        const updated = await client.query<AlertRow>(
            `UPDATE resource_stale_episode_alerts SET state = 'resolved', resolved_at = now(),
                    detail = detail || jsonb_build_object('note', $2::text, 'resolvedStatus', $3::text)
             WHERE id = $1 AND state IN ('open','acknowledged')
             RETURNING id, edition_id, master_id, alert_kind, state, threshold_days, last_episode_at, detected_at,
                    acknowledged_by, acknowledged_at, resolved_at, detail`,
            [alertId, options?.note ?? '', target],
        );
        const row = updated.rows[0];
        if (!row) throw new EditionTrackingError('提醒不存在或已关闭', 404, 'ALERT_NOT_FOUND');
        const editionResult = await client.query<{ update_status: EditionUpdateStatus }>(
            'SELECT update_status FROM resource_editions WHERE id = $1 FOR UPDATE',
            [row.edition_id],
        );
        const edition = editionResult.rows[0];
        if (edition && edition.update_status !== target) {
            await client.query(
                `UPDATE resource_editions SET update_status = $2, version = version + 1, updated_at = now()
                 WHERE id = $1`,
                [row.edition_id, target],
            );
            await client.query(
                `INSERT INTO resource_audit_events (entity_type, entity_id, action, actor_type, actor_id,
                        before_summary, after_summary, reason)
                 VALUES ('resource_edition', $1, 'resolve_stale_alert', 'operator', $2, $3::jsonb, $4::jsonb, $5)`,
                [
                    row.edition_id, actor,
                    JSON.stringify({ updateStatus: edition.update_status }),
                    JSON.stringify({ updateStatus: target, alertId: row.id }),
                    options?.note ?? '关闭断更提醒',
                ],
            );
        }
        return toStaleAlert(row);
    });
}

/** 从备注里解析目标状态（允许「完结/暂停/连载」等中文备注）。 */
function statusFromNote(note: string | null | undefined): EditionUpdateStatus | null {
    if (typeof note !== 'string' || !note.trim()) return null;
    if (/完结|completed/i.test(note)) return 'completed';
    if (/暂停|paused/i.test(note)) return 'paused';
    if (/断更|stale/i.test(note)) return 'stale';
    if (/未知|unknown/i.test(note)) return 'unknown';
    if (/连载|恢复|ongoing/i.test(note)) return 'ongoing';
    return null;
}
