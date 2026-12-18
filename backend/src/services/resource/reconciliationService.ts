/**
 * M3 周期对账服务。
 *
 * 依据：总方案 §10.5「对账、恢复与预算」——
 *   1) 周期对账：定期核对本地资产/分享记录、provider 目标清单、Halo 展示入口；
 *      发现漂移生成运维事件或补偿任务，不静默改历史。
 *   2) 未知状态恢复：先查询本地处理输出与 provider 目标清单，仍不确定进入人工核对。
 * 依据：总方案 §11.5「回读与巡检」：定时巡检分享健康、链接失效、Halo 文章与绑定漂移。
 * 依据：总方案 §16.1「数据最小化与隐私」：对账结论只保存结构化摘要，不写完整分享链接或提取码。
 *
 * 边界：对账只产出 findings 与补偿建议，绝不直接改 resource_distribution_targets、
 * resource_publication_bindings 或删除任何分享；实际补偿由调用方显式执行
 * （重建分享走共用外部操作台账，隐藏入口走 shareHealthService）。
 *
 * P0-04 对账真实核验：探针必须带回**远端事实**（实际状态、远端版本、远端摘要），
 * 对账逐项与本地投影比对，不一致落成差异；拿不到远端事实时如实记为「本轮未核对」，
 * 绝不静默回落成「一致」（没有证据不是好证据）。
 */

import { pool } from '../../db/index.js';
import { buildShareKey, classifyShareOutcome, type ShareCheckResult, type ShareHealthDb } from './shareHealthService.js';

export type ReconciliationDb = ShareHealthDb;
export type ReconciliationScope = 'ALL' | 'SHARES' | 'TARGETS' | 'PUBLICATIONS' | 'STORAGE';
export type ReconciliationRunState = 'PLANNED' | 'RUNNING' | 'COMPLETED' | 'ABORTED';
export type ReconciliationDriftType =
    | 'SHARE_MISSING' | 'SHARE_INVALID' | 'TARGET_MISSING'
    | 'PUBLICATION_MISMATCH' | 'ENTRY_HIDDEN_MISMATCH' | 'STORAGE_ORPHAN'
    | 'SHARE_REVISION_MISMATCH' | 'PUBLICATION_VERSION_MISMATCH' | 'TARGET_DIGEST_MISMATCH';
export type ReconciliationSeverity = 'info' | 'warn' | 'critical';
export type ReconciliationCompensation =
    | 'NONE' | 'REBUILD_SHARE' | 'HIDE_ENTRY' | 'CREATE_TARGET' | 'RESYNC_PUBLICATION' | 'CLEAN_ORPHAN';
export type ReconciliationFindingState = 'open' | 'compensated' | 'accepted' | 'resolved';

/**
 * 远端分享探针回传的事实。
 *
 * 约定：
 * - 只回传结构化事实（状态、版本、错误码），**不得**回传凭据、分享链接或提取码；
 * - `remoteState` 为远端明确答复的实际状态，缺省或 null 表示本轮没有拿到远端答复；
 * - `remoteRevision` 为远端分享收据的版本号，缺省或 null 表示本轮没有取到版本；
 * - 探针异常由对账侧按「结果未知」处理，不得当成远端答复。
 */
export interface ReconciliationShareProbe {
    /** 远端是否健康（未回传时按 `remoteState` 推导）。 */
    healthy?: boolean;
    /** 远端实际状态：HEALTHY / EXPIRED / REVOKED；null 或缺省表示本轮未确证。 */
    remoteState?: string | null;
    /** 远端分享收据版本；null 或缺省表示本轮未取到版本。 */
    remoteRevision?: string | null;
    /** 稳定错误码（不含远端原文）。 */
    errorCode?: string | null;
}

/** 远端目标清单里的一个条目。 */
export interface ReconciliationTargetEntry {
    /** 远端条目 ID（provider item id）。 */
    targetId: string | null;
    /** 远端内容摘要（provider hash）；null 表示提供方没有给出摘要。 */
    fingerprint: string | null;
    /** 远端条目版本。 */
    revision?: string | null;
}

/**
 * 远端目标清单回读结果。
 *
 * `capabilityAvailable=false` 表示提供方没有目录清单能力（或本轮读不到），
 * 此时对账必须记为「本轮未核对」，既不得判目标缺失，也不得判无漂移。
 */
export interface ReconciliationTargetListing {
    /** 远端清单条目。 */
    entries: ReconciliationTargetEntry[];
    /** 提供方是否具备目录清单能力且本轮读到了清单。 */
    capabilityAvailable: boolean;
    /** 提供方是否声明支持内容摘要比对（`ProviderCapabilities.providerHash`）。 */
    digestComparable: boolean;
    /** 未核对原因码（如 PROVIDER_NO_LIST_CAPABILITY / PROVIDER_UNAVAILABLE）。 */
    reasonCode: string | null;
}

/** 远端发布版本回读结果。 */
export interface ReconciliationPublicationProbe {
    /** 远端当前发布版本。 */
    publishRevision: string | null;
    /** 远端已应用版本。 */
    appliedRevision: string | null;
}

/**
 * 对账探针。
 *
 * - checkShare：检查某个分享入口是否仍然可用，并带回远端实际状态与远端版本。
 * - listProviderTargets：回读某个目标目录在远端的清单（存在性与内容摘要）。
 * - readPublication：回读远端发布版本；缺省时本轮未核对发布版本。
 *
 * 探针只做只读回读，不得改写本地状态；对账服务自身只在事务外做记账。
 */
export interface ReconciliationChecker {
    checkShare(entry: {
        shareKey: string;
        provider: string | null;
        targetId: string | null;
        candidateId: string | null;
        /** 具体分享条目 ID（同一目标可能登记了多条分享记录）。 */
        shareId?: string | null;
    }): Promise<ReconciliationShareProbe>;
    listProviderTargets?(input: {
        accountId: string | null;
        provider: string | null;
        targetFolder: string;
    }): Promise<ReconciliationTargetListing>;
    readPublication?(bindingId: string): Promise<ReconciliationPublicationProbe | null>;
}

export interface ReconciliationFinding {
    id: string;
    runId: string;
    driftType: ReconciliationDriftType;
    severity: ReconciliationSeverity;
    scopeType: string;
    scopeId: string | null;
    expected: Record<string, unknown>;
    actual: Record<string, unknown>;
    compensation: ReconciliationCompensation;
    state: ReconciliationFindingState;
    /** 远端版本（分享修订号 / 发布版本）；本轮没拿到时为 null。 */
    remoteRevision: string | null;
    /** 远端内容摘要；本轮没拿到时为 null。 */
    remoteDigest: string | null;
    resolvedAt: string | null;
    resolutionNote: string | null;
    createdAt: string;
}

export interface ReconciliationRun {
    id: string;
    scope: ReconciliationScope;
    state: ReconciliationRunState;
    checkedCount: number;
    driftCount: number;
    compensatedCount: number;
    summary: Record<string, unknown>;
    actor: string | null;
    startedAt: string | null;
    finishedAt: string | null;
    createdAt: string;
}

export interface RunReconciliationInput {
    scope?: ReconciliationScope;
    actor?: string | null;
    checker?: ReconciliationChecker;
}

export interface RunReconciliationResult {
    runId: string;
    state: ReconciliationRunState;
    checkedCount: number;
    driftCount: number;
    compensatedCount: number;
    summary: Record<string, unknown>;
}

export interface ReconciliationFindingFilters {
    runId?: string | null;
    state?: ReconciliationFindingState | null;
    driftType?: ReconciliationDriftType | null;
    severity?: ReconciliationSeverity | null;
    limit?: number | null;
    offset?: number | null;
}

export interface ReconciliationRunFilters {
    scope?: ReconciliationScope | null;
    state?: ReconciliationRunState | null;
    limit?: number | null;
    offset?: number | null;
}

const SCOPES: readonly ReconciliationScope[] = ['ALL', 'SHARES', 'TARGETS', 'PUBLICATIONS', 'STORAGE'];
const DRIFT_TYPES: readonly ReconciliationDriftType[] = [
    'SHARE_MISSING', 'SHARE_INVALID', 'TARGET_MISSING', 'PUBLICATION_MISMATCH', 'ENTRY_HIDDEN_MISMATCH', 'STORAGE_ORPHAN',
    'SHARE_REVISION_MISMATCH', 'PUBLICATION_VERSION_MISMATCH', 'TARGET_DIGEST_MISMATCH',
];
const SEVERITIES: readonly ReconciliationSeverity[] = ['info', 'warn', 'critical'];
const COMPENSATIONS: readonly ReconciliationCompensation[] = [
    'NONE', 'REBUILD_SHARE', 'HIDE_ENTRY', 'CREATE_TARGET', 'RESYNC_PUBLICATION', 'CLEAN_ORPHAN',
];
const FINDING_STATES: readonly ReconciliationFindingState[] = ['open', 'compensated', 'accepted', 'resolved'];
const RUN_STATES: readonly ReconciliationRunState[] = ['PLANNED', 'RUNNING', 'COMPLETED', 'ABORTED'];

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class ReconciliationError extends Error {
    constructor(message: string, readonly statusCode = 400, readonly code = 'INVALID_REQUEST') {
        super(message);
        this.name = 'ReconciliationError';
    }
}

function requireText(value: unknown, field: string, maxLength = 500): string {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
        throw new ReconciliationError(`${field} 无效`, 400, 'INVALID_INPUT');
    }
    return value.trim();
}

function optionalText(value: unknown, maxLength = 200): string | null {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string' || value.length > maxLength) return null;
    return value.trim();
}

function optionalUuid(value: unknown): string | null {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string' || !UUID_PATTERN.test(value.trim())) {
        throw new ReconciliationError('标识格式无效', 400, 'INVALID_INPUT');
    }
    return value.trim().toLowerCase();
}

function normalizeLimit(value: number | null | undefined, fallback: number, max: number): number {
    if (value === undefined || value === null) return fallback;
    if (!Number.isInteger(value) || value < 1 || value > max) {
        throw new ReconciliationError(`数量参数必须在 1..${max} 之间`, 400, 'INVALID_LIMIT');
    }
    return value;
}

function normalizeOffset(value: number | null | undefined): number {
    if (value === undefined || value === null) return 0;
    if (!Number.isInteger(value) || value < 0) throw new ReconciliationError('偏移参数无效', 400, 'INVALID_OFFSET');
    return value;
}

function isoOrNull(value: Date | string | null | undefined): string | null {
    if (!value) return null;
    if (value instanceof Date) return value.toISOString();
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function toInt(value: string | number | null | undefined): number {
    if (value === null || value === undefined) return 0;
    const parsed = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
}

interface FindingRow {
    id: string;
    run_id: string;
    drift_type: ReconciliationDriftType;
    severity: ReconciliationSeverity;
    scope_type: string;
    scope_id: string | null;
    expected: Record<string, unknown>;
    actual: Record<string, unknown>;
    compensation: ReconciliationCompensation;
    state: ReconciliationFindingState;
    remote_revision: string | null;
    remote_digest: string | null;
    resolved_at: Date | null;
    resolution_note: string | null;
    created_at: Date | null;
}

interface RunRow {
    id: string;
    scope: ReconciliationScope;
    state: ReconciliationRunState;
    checked_count: number;
    drift_count: number;
    compensated_count: number;
    summary: Record<string, unknown>;
    actor: string | null;
    started_at: Date | null;
    finished_at: Date | null;
    created_at: Date | null;
}

function toFinding(row: FindingRow): ReconciliationFinding {
    return {
        id: row.id,
        runId: row.run_id,
        driftType: row.drift_type,
        severity: row.severity,
        scopeType: row.scope_type,
        scopeId: row.scope_id,
        expected: row.expected ?? {},
        actual: row.actual ?? {},
        compensation: row.compensation,
        state: row.state,
        remoteRevision: row.remote_revision ?? null,
        remoteDigest: row.remote_digest ?? null,
        resolvedAt: isoOrNull(row.resolved_at),
        resolutionNote: row.resolution_note,
        createdAt: isoOrNull(row.created_at) ?? new Date(0).toISOString(),
    };
}

function toRun(row: RunRow): ReconciliationRun {
    return {
        id: row.id,
        scope: row.scope,
        state: row.state,
        checkedCount: Number(row.checked_count ?? 0),
        driftCount: Number(row.drift_count ?? 0),
        compensatedCount: Number(row.compensated_count ?? 0),
        summary: row.summary ?? {},
        actor: row.actor,
        startedAt: isoOrNull(row.started_at),
        finishedAt: isoOrNull(row.finished_at),
        createdAt: isoOrNull(row.created_at) ?? new Date(0).toISOString(),
    };
}

/* -------------------------------------------------------------------------- */
/* 脱敏                                                                        */
/* -------------------------------------------------------------------------- */

/**
 * 差异载荷里禁止出现的键名（凭据、分享链接与提取码）。
 *
 * 依据总方案 §16.1「数据最小化与隐私」：对账结论只保存结构化摘要。
 */
const FORBIDDEN_PAYLOAD_KEYS = new Set([
    'url', 'link', 'shareurl', 'sharelink', 'extractioncode', 'code', 'pwd', 'password', 'passcode',
    'token', 'accesstoken', 'refreshtoken', 'cookie', 'session', 'sessionid', 'credential', 'secret',
    'authorization', 'apikey',
]);
/** 差异载荷里允许落库的最长字符串。 */
const PAYLOAD_MAX_STRING = 200;

/**
 * 差异载荷脱敏：逐字段剔除凭据类键名，并拒绝链接、控制字符与超长文本。
 *
 * 与 `shareHealthService.sanitizeDetail` 同一口径：只保留结构化标量事实，
 * 绝不把分享链接、提取码或令牌写进差异记录（总方案 §16.1）。
 */
export function redactReconciliationPayload(value: unknown): Record<string, unknown> {
    const output: Record<string, unknown> = {};
    if (!value || typeof value !== 'object' || Array.isArray(value)) return output;
    for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
        if (FORBIDDEN_PAYLOAD_KEYS.has(key.toLowerCase())) continue;
        if (raw === null) {
            output[key] = null;
            continue;
        }
        if (typeof raw === 'boolean') {
            output[key] = raw;
            continue;
        }
        if (typeof raw === 'number') {
            if (Number.isFinite(raw)) output[key] = raw;
            continue;
        }
        if (typeof raw === 'string') {
            if (raw.length > PAYLOAD_MAX_STRING) continue;
            if (/[\x00-\x1F]/.test(raw)) continue;
            if (raw.includes('://') || /https?:/i.test(raw)) continue;
            output[key] = raw;
            continue;
        }
        // 嵌套对象与数组一律丢弃：差异载荷只允许标量事实。
    }
    return output;
}

/**
 * 摘要归一化：`sha256:<hex>` 与裸 hex 归一到同一形式；不可信输入返回 null。
 *
 * 本地 `content_fingerprint` 是 `sha256:<hex>`，provider 的 `providerHash` 是裸 hex，
 * 不归一化就会把同一份内容判成不一致。
 */
function normalizeDigest(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const text = value.trim().toLowerCase();
    const hex = text.startsWith('sha256:') ? text.slice('sha256:'.length) : text;
    if (!/^[0-9a-f]{64}$/.test(hex)) return null;
    return `sha256:${hex}`;
}

/** 版本比较：两边都是十进制数字时按整数比较，否则按字符串比较。 */
function revisionEquals(left: string, right: string): boolean {
    const a = left.trim();
    const b = right.trim();
    if (a === b) return true;
    if (/^\d{1,19}$/.test(a) && /^\d{1,19}$/.test(b)) {
        try {
            return BigInt(a) === BigInt(b);
        } catch {
            return false;
        }
    }
    return false;
}

/* -------------------------------------------------------------------------- */
/* 对账内部结构                                                                */
/* -------------------------------------------------------------------------- */

interface LocalShareRecord {
    shareKey: string;
    scopeType: string;
    scopeId: string | null;
    scope: 'DISTRIBUTION' | 'CLOUD' | 'MANUAL';
    provider: string | null;
    targetId: string | null;
    candidateId: string | null;
    accountId: string | null;
    localState: string;
    /** 具体分享条目 ID（同一目标可能登记了多条分享记录）。 */
    shareId: string | null;
    /** 本地登记的分享版本（`resource_share_links.share_revision`）。 */
    shareRevision: string | null;
}

interface HealthStateView {
    shareKey: string;
    state: string;
    lastResult: string | null;
    entryHidden: boolean;
    rebuildRequired: boolean;
    targetId: string | null;
    candidateId: string | null;
    accountId: string | null;
}

interface DraftFinding {
    driftType: ReconciliationDriftType;
    severity: ReconciliationSeverity;
    scopeType: string;
    scopeId: string | null;
    expected: Record<string, unknown>;
    actual: Record<string, unknown>;
    compensation: ReconciliationCompensation;
    /** 远端版本（写入 `remote_revision` 列）。 */
    remoteRevision?: string | null;
    /** 远端内容摘要（写入 `remote_digest` 列）。 */
    remoteDigest?: string | null;
}

/** 终态失效状态：这些状态的分享入口不可用，需要重建分享。 */
const BROKEN_HEALTH_STATES = new Set(['BROKEN', 'EXPIRED', 'REVOKED']);
/** 结果不确定或服务临时不可用：只报提醒，不触发重建。 */
const INVALID_HEALTH_RESULTS = new Set(['TEMP_UNAVAILABLE', 'UNKNOWN']);

/** 探针给出的远端实际状态；null 表示本轮没有拿到远端答复。 */
function remoteStateOf(probe: ReconciliationShareProbe | null): 'HEALTHY' | 'EXPIRED' | 'REVOKED' | null {
    if (!probe) return null;
    const state = typeof probe.remoteState === 'string' ? probe.remoteState.trim().toUpperCase() : '';
    if (state === 'HEALTHY' || state === 'EXPIRED' || state === 'REVOKED') return state;
    if (probe.healthy === true) return 'HEALTHY';
    return null;
}

/** 探针给出的远端分享版本；null 表示本轮没有取到版本。 */
function remoteRevisionOf(probe: ReconciliationShareProbe | null): string | null {
    const value = probe?.remoteRevision;
    if (typeof value !== 'string') return null;
    const text = value.trim();
    return text ? text : null;
}

/**
 * 回读远端发布版本。
 *
 * 没有探针、探针异常或远端没有给出版本时返回 null：调用方必须记为「本轮未核对」，
 * 不得静默回落成「一致」。
 */
async function readRemotePublicationVersion(
    checker: ReconciliationChecker | undefined,
    bindingId: string,
): Promise<ReconciliationPublicationProbe | null> {
    if (!checker?.readPublication) return null;
    try {
        const probe = await checker.readPublication(bindingId);
        if (!probe) return null;
        const publishRevision = typeof probe.publishRevision === 'string' ? probe.publishRevision.trim() : '';
        const appliedRevision = typeof probe.appliedRevision === 'string' ? probe.appliedRevision.trim() : '';
        if (!publishRevision && !appliedRevision) return null;
        return {
            publishRevision: publishRevision || null,
            appliedRevision: appliedRevision || null,
        };
    } catch {
        return null;
    }
}

async function loadLocalShares(db: ReconciliationDb): Promise<LocalShareRecord[]> {
    const links = await db.query<{
        link_id: string; target_id: string; provider: string; link_state: string;
        share_id: string; share_revision: string | null;
        storage_account_id: string; candidate_id: string;
    }>(
        // 分享链接与提取码是凭据类字段：对账用不到，刻意不读入内存（总方案 §16.1）。
        `SELECT l.id AS link_id, l.target_id, l.provider, l.state AS link_state,
                l.share_id, l.share_revision,
                t.storage_account_id, plan.candidate_id
         FROM resource_share_links l
         JOIN resource_distribution_targets t ON t.id = l.target_id
         JOIN resource_distribution_plans plan ON plan.id = t.plan_id
         ORDER BY l.created_at ASC, l.id ASC`,
    );
    const cloud = await db.query<{
        cloud_share_id: string; candidate_id: string; provider: string; share_state: string; account_label: string;
    }>(
        `SELECT c.id AS cloud_share_id, c.candidate_id, c.provider, c.state AS share_state, c.account_label
         FROM resource_cloud_shares c
         ORDER BY c.created_at ASC, c.id ASC`,
    );
    const manual = await db.query<{
        asset_set_id: string; candidate_id: string; provider: string | null; expires_at: Date;
    }>(
        `SELECT m.asset_set_id, m.candidate_id, NULL::text AS provider, m.expires_at
         FROM resource_manual_shares m
         ORDER BY m.asset_set_id ASC`,
    );
    const records: LocalShareRecord[] = [];
    for (const row of links.rows) {
        records.push({
            shareKey: buildShareKey({ scope: 'DISTRIBUTION', provider: row.provider, targetId: row.target_id }),
            scopeType: 'distribution_target',
            scopeId: row.target_id,
            scope: 'DISTRIBUTION',
            provider: row.provider,
            targetId: row.target_id,
            candidateId: row.candidate_id,
            accountId: row.storage_account_id,
            localState: row.link_state,
            shareId: row.share_id,
            shareRevision: row.share_revision,
        });
    }
    for (const row of cloud.rows) {
        records.push({
            shareKey: buildShareKey({ scope: 'CLOUD', provider: row.provider, candidateId: row.candidate_id }),
            scopeType: 'cloud_share',
            scopeId: row.cloud_share_id,
            scope: 'CLOUD',
            provider: row.provider,
            targetId: null,
            candidateId: row.candidate_id,
            accountId: null,
            localState: row.share_state,
            // 自有分享的 share_revision 是本地生成的 UUID，与 provider 回执版本不同源，不可比。
            shareId: null,
            shareRevision: null,
        });
    }
    // 人工分享同样是对账对象：此前被排除在清单外，导致人工分享的失效永远不会被发现。
    for (const row of manual.rows) {
        records.push({
            shareKey: buildShareKey({ scope: 'MANUAL', candidateId: row.candidate_id }),
            scopeType: 'manual_share',
            scopeId: row.asset_set_id,
            scope: 'MANUAL',
            provider: row.provider,
            targetId: null,
            candidateId: row.candidate_id,
            accountId: null,
            localState: row.expires_at && row.expires_at.getTime() <= Date.now() ? 'EXPIRED' : 'READY',
            shareId: null,
            shareRevision: null,
        });
    }
    return records;
}

async function loadHealthStates(db: ReconciliationDb): Promise<Map<string, HealthStateView>> {
    const result = await db.query<{
        share_key: string; state: string; last_result: string | null; entry_hidden: boolean;
        rebuild_required: boolean; target_id: string | null; candidate_id: string | null; account_id: string | null;
    }>(
        `SELECT share_key, state, last_result, entry_hidden, rebuild_required, target_id, candidate_id, account_id
         FROM resource_share_health_states`,
    );
    const map = new Map<string, HealthStateView>();
    for (const row of result.rows) {
        map.set(row.share_key, {
            shareKey: row.share_key,
            state: row.state,
            lastResult: row.last_result,
            entryHidden: Boolean(row.entry_hidden),
            rebuildRequired: Boolean(row.rebuild_required),
            targetId: row.target_id,
            candidateId: row.candidate_id,
            accountId: row.account_id,
        });
    }
    return map;
}

/** 判断发布入口是否对应某个分享健康状态。 */
function matchesHealthState(sourceKey: string | null, shareRef: string | null, view: HealthStateView): boolean {
    const candidates = [sourceKey, shareRef].filter((value): value is string => Boolean(value));
    if (!candidates.length) return false;
    for (const value of candidates) {
        if (value === view.shareKey) return true;
        if (view.targetId && value.includes(view.targetId)) return true;
        if (view.candidateId && value.includes(view.candidateId)) return true;
    }
    return false;
}

/* -------------------------------------------------------------------------- */
/* 周期对账                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 执行一轮周期对账。
 *
 * 只产出 findings 与补偿建议：不改写既有业务表的历史状态（总方案 §10.5「不静默改历史」）。
 */
export async function runReconciliation(
    input: RunReconciliationInput = {},
    db: ReconciliationDb = pool,
): Promise<RunReconciliationResult> {
    const scope = input?.scope ?? 'ALL';
    if (!SCOPES.includes(scope)) throw new ReconciliationError('对账范围无效', 400, 'RECONCILIATION_SCOPE_INVALID');
    const actor = optionalText(input?.actor, 200);
    const checker = input?.checker;

    const created = await db.query<RunRow>(
        `INSERT INTO resource_reconciliation_runs (scope, state, actor, started_at, created_at, updated_at)
         VALUES ($1, 'RUNNING', $2, now(), now(), now())
         RETURNING id, scope, state, checked_count, drift_count, compensated_count, summary, actor, started_at,
                   finished_at, created_at`,
        [scope, actor],
    );
    const run = created.rows[0];
    if (!run) throw new ReconciliationError('对账运行记录创建失败', 500, 'RECONCILIATION_RUN_CREATE_FAILED');

    const findings: DraftFinding[] = [];
    const notes: string[] = [];
    let checkedShares = 0;
    let checkedTargets = 0;
    let checkedPublications = 0;
    /** 本轮未能核对的对象数：没有远端事实就是「未核对」，不得当作一致。 */
    const unverified = {
        /** 没有拿到远端答复的分享数。 */
        shares: 0,
        /** 没有核对到远端清单的目标数。 */
        targets: 0,
        /** 拿到清单但没有可比摘要的目标数。 */
        targetDigests: 0,
        /** 没有可比远端版本的分享数。 */
        shareRevisions: 0,
        /** 没有回读远端发布版本的绑定数。 */
        publications: 0,
    };

    try {
        const healthStates = await loadHealthStates(db);

        if (scope === 'ALL' || scope === 'SHARES') {
            const shares = await loadLocalShares(db);
            checkedShares = shares.length;
            for (const share of shares) {
                const view = healthStates.get(share.shareKey);
                let probe: ReconciliationShareProbe | null = null;
                if (checker) {
                    try {
                        probe = await checker.checkShare({
                            shareKey: share.shareKey,
                            provider: share.provider,
                            targetId: share.targetId,
                            candidateId: share.candidateId,
                            shareId: share.shareId,
                        });
                    } catch {
                        // 探针异常按「结果未知」处理，不静默改写历史状态。
                        probe = null;
                    }
                }
                const remoteState = remoteStateOf(probe);
                const outcome: ShareCheckResult | null = probe
                    ? classifyShareOutcome({
                        healthy: probe.healthy ?? remoteState === 'HEALTHY',
                        errorCode: probe.errorCode ?? null,
                    }).result
                    : null;
                // 没有健康台账记录不等于分享已失效：**没有证据不是坏证据**。
                // 缺记录时状态为未知，只能按未知上报，不得判为 critical 失效。
                const brokenByState = view ? BROKEN_HEALTH_STATES.has(view.state) : false;
                const invalidByState = view?.lastResult ? INVALID_HEALTH_RESULTS.has(view.lastResult) : false;
                const unknownState = !view && outcome === null;
                const terminalOutcome = outcome !== null
                    && outcome !== 'HEALTHY'
                    && outcome !== 'TEMP_UNAVAILABLE'
                    && outcome !== 'UNKNOWN';
                const uncertainOutcome = outcome === 'TEMP_UNAVAILABLE' || outcome === 'UNKNOWN';

                // 本地投影：分享链接自身状态 + 健康台账状态。
                const linkState = share.localState;
                const healthState = view?.state ?? null;
                const localProjectionBroken = BROKEN_HEALTH_STATES.has(linkState)
                    || (healthState !== null && BROKEN_HEALTH_STATES.has(healthState));

                if (remoteState === 'HEALTHY' && localProjectionBroken) {
                    // 远端实际健康、本地投影记失效：矛盾必须落成差异，不得直接跳过。
                    // 严重级别保持 warn 且不建议重建：远端证明分享仍可用，重建只会制造新的漂移。
                    findings.push({
                        driftType: 'SHARE_INVALID',
                        severity: 'warn',
                        scopeType: share.scopeType,
                        scopeId: share.scopeId,
                        expected: { state: 'HEALTHY', shareScope: share.scope, linkState, healthState },
                        actual: {
                            remoteState: 'HEALTHY',
                            linkState,
                            healthState,
                            provider: share.provider,
                            reasonCode: 'LOCAL_STATE_MISMATCH',
                        },
                        compensation: 'NONE',
                    });
                } else if (outcome === 'HEALTHY') {
                    // 远端健康且本地投影一致：不产出失效差异。
                    // 若入口仍隐藏，由 ENTRY_HIDDEN_MISMATCH 单独提示。
                } else if (terminalOutcome || (outcome === null && brokenByState)) {
                    findings.push({
                        driftType: 'SHARE_MISSING',
                        severity: 'critical',
                        scopeType: share.scopeType,
                        scopeId: share.scopeId,
                        expected: { state: 'HEALTHY', shareScope: share.scope },
                        actual: {
                            state: view?.state ?? null,
                            lastResult: view?.lastResult ?? outcome ?? null,
                            provider: share.provider,
                            localState: share.localState,
                            remoteState: remoteState ?? null,
                        },
                        compensation: 'REBUILD_SHARE',
                    });
                } else if (uncertainOutcome || unknownState || (outcome === null && invalidByState)) {
                    findings.push({
                        driftType: 'SHARE_INVALID',
                        severity: 'warn',
                        scopeType: share.scopeType,
                        scopeId: share.scopeId,
                        expected: { state: 'HEALTHY', shareScope: share.scope },
                        actual: {
                            state: view?.state ?? null,
                            lastResult: view?.lastResult ?? outcome ?? null,
                            provider: share.provider,
                            remoteState: remoteState ?? null,
                        },
                        compensation: 'NONE',
                    });
                }
                if (remoteState === null) unverified.shares += 1;

                // 版本核对：远端分享收据版本 vs 本地 `resource_share_links.share_revision`。
                const remoteRevision = remoteRevisionOf(probe);
                const localRevision = share.shareRevision;
                if (remoteRevision && localRevision) {
                    if (!revisionEquals(remoteRevision, localRevision)) {
                        findings.push({
                            driftType: 'SHARE_REVISION_MISMATCH',
                            severity: 'warn',
                            scopeType: share.scopeType,
                            scopeId: share.scopeId,
                            expected: { shareRevision: localRevision, shareScope: share.scope, provider: share.provider },
                            actual: {
                                remoteRevision,
                                linkState,
                                healthState,
                                provider: share.provider,
                            },
                            compensation: 'NONE',
                            remoteRevision,
                        });
                    }
                } else {
                    // 拿不到远端版本（或本地没有版本记录）：如实记为未核对，不得当作一致。
                    unverified.shareRevisions += 1;
                }
            }
            if (shares.length === 0) notes.push('本地没有分享记录，本轮未核对分享。');

            // 入口已恢复可用但仍处于隐藏：只提示，由人工或调用方确认是否恢复入口。
            for (const view of healthStates.values()) {
                if (!view.entryHidden || view.state !== 'HEALTHY') continue;
                findings.push({
                    driftType: 'ENTRY_HIDDEN_MISMATCH',
                    severity: 'warn',
                    scopeType: 'share_health_state',
                    scopeId: view.targetId ?? view.candidateId,
                    expected: { state: 'HEALTHY', entryHidden: false },
                    actual: { state: view.state, entryHidden: true },
                    compensation: 'HIDE_ENTRY',
                });
            }
        }

        if (scope === 'ALL' || scope === 'TARGETS') {
            const targets = await db.query<{
                id: string; storage_account_id: string; provider: string; provider_item_id: string | null;
                content_fingerprint: string | null; target_folder: string;
            }>(
                `SELECT id, storage_account_id, provider, provider_item_id, content_fingerprint, target_folder
                 FROM resource_distribution_targets WHERE state = 'READY' ORDER BY created_at ASC, id ASC`,
            );
            checkedTargets = targets.rows.length;
            // 清单按「账号 + 目录」缓存：同一目录只回读一次远端。
            const listings = new Map<string, ReconciliationTargetListing>();
            const unverifiedReasons = new Map<string, number>();
            for (const target of targets.rows) {
                if (!checker?.listProviderTargets) {
                    // 没有清单探针：整段未核对，既不得判缺失，也不得判无漂移。
                    unverified.targets += 1;
                    unverifiedReasons.set('NO_TARGET_LIST_PROBE', (unverifiedReasons.get('NO_TARGET_LIST_PROBE') ?? 0) + 1);
                    continue;
                }
                const cacheKey = `${target.storage_account_id}|${target.target_folder}`;
                let listing = listings.get(cacheKey);
                if (!listing) {
                    try {
                        listing = await checker.listProviderTargets({
                            accountId: target.storage_account_id,
                            provider: target.provider,
                            targetFolder: target.target_folder,
                        });
                    } catch {
                        listing = {
                            entries: [],
                            capabilityAvailable: false,
                            digestComparable: false,
                            reasonCode: 'PROVIDER_UNAVAILABLE',
                        };
                    }
                    listings.set(cacheKey, listing);
                }
                if (!listing.capabilityAvailable) {
                    // 提供方没有清单能力（或本轮读不到）：如实记为未核对。
                    unverified.targets += 1;
                    const reason = listing.reasonCode ?? 'NO_CAPABILITY';
                    unverifiedReasons.set(reason, (unverifiedReasons.get(reason) ?? 0) + 1);
                    continue;
                }
                const matched = listing.entries.find(
                    entry => entry.targetId === target.provider_item_id || entry.targetId === target.id) ?? null;
                if (!matched) {
                    findings.push({
                        driftType: 'TARGET_MISSING',
                        severity: 'critical',
                        scopeType: 'distribution_target',
                        scopeId: target.id,
                        expected: { state: 'READY', provider: target.provider, fingerprint: target.content_fingerprint },
                        actual: { state: 'READY', provider: target.provider, providerListed: false },
                        compensation: 'CREATE_TARGET',
                    });
                    continue;
                }
                // 摘要核对：只在提供方声明支持摘要、且确实拿到远端摘要时进行。
                const localDigest = normalizeDigest(target.content_fingerprint);
                const remoteDigest = normalizeDigest(matched.fingerprint);
                if (!listing.digestComparable || !remoteDigest || !localDigest) {
                    unverified.targetDigests += 1;
                    unverifiedReasons.set(
                        listing.digestComparable ? 'REMOTE_DIGEST_UNAVAILABLE' : 'PROVIDER_NO_DIGEST_CAPABILITY',
                        (unverifiedReasons.get(listing.digestComparable ? 'REMOTE_DIGEST_UNAVAILABLE' : 'PROVIDER_NO_DIGEST_CAPABILITY') ?? 0) + 1,
                    );
                    continue;
                }
                if (remoteDigest !== localDigest) {
                    findings.push({
                        driftType: 'TARGET_DIGEST_MISMATCH',
                        severity: 'warn',
                        scopeType: 'distribution_target',
                        scopeId: target.id,
                        expected: { state: 'READY', provider: target.provider, fingerprint: localDigest },
                        actual: {
                            state: 'READY',
                            provider: target.provider,
                            fingerprint: remoteDigest,
                            providerItemId: target.provider_item_id,
                        },
                        compensation: 'NONE',
                        remoteDigest,
                    });
                }
            }
            for (const [reason, count] of unverifiedReasons) {
                notes.push(`目标清单本轮未核对：${reason}（${count} 个目标）。`);
            }
        }

        if (scope === 'ALL' || scope === 'PUBLICATIONS') {
            const bindings = await db.query<{
                id: string; site_key: string; master_id: string; publish_revision: string; applied_revision: string;
                state: string;
            }>(
                `SELECT id, site_key, master_id, publish_revision, applied_revision, state
                 FROM resource_publication_bindings ORDER BY created_at ASC, id ASC`,
            );
            const items = await db.query<{
                binding_id: string; publish_revision: string; source_key: string; share_ref: string | null; edition_id: string;
                manifest_digest: string | null; asset_set_id: string | null; asset_content_fingerprint: string | null;
            }>(
                `SELECT item.binding_id, item.publish_revision, item.source_key, item.share_ref, item.edition_id,
                        item.manifest_digest, item.asset_set_id, aset.content_fingerprint AS asset_content_fingerprint
                 FROM resource_publication_items item
                 LEFT JOIN resource_asset_sets aset ON aset.id = item.asset_set_id
                 ORDER BY item.binding_id ASC, item.publish_revision ASC, item.source_key ASC`,
            );
            checkedPublications = bindings.rows.length;
            const itemsByBinding = new Map<string, typeof items.rows>();
            for (const item of items.rows) {
                const list = itemsByBinding.get(item.binding_id) ?? [];
                list.push(item);
                itemsByBinding.set(item.binding_id, list);
            }
            for (const binding of bindings.rows) {
                const bindingItems = itemsByBinding.get(binding.id) ?? [];
                let latestRevision = 0;
                for (const item of bindingItems) latestRevision = Math.max(latestRevision, toInt(item.publish_revision));
                const appliedRevision = toInt(binding.applied_revision);
                const revisionMismatch = latestRevision > 0
                    ? latestRevision !== appliedRevision
                    : appliedRevision > 0;
                let hiddenSource: string | null = null;
                for (const item of bindingItems) {
                    if (toInt(item.publish_revision) !== latestRevision) continue;
                    for (const view of healthStates.values()) {
                        if (view.entryHidden && matchesHealthState(item.source_key, item.share_ref, view)) {
                            hiddenSource = item.source_key;
                            break;
                        }
                    }
                    if (hiddenSource) break;
                }
                // 发布出去的清单摘要必须与当前资产集指纹一致：发布后清单变了就是漂移。
                let manifestDrift: { sourceKey: string; published: string; current: string } | null = null;
                for (const item of bindingItems) {
                    if (toInt(item.publish_revision) !== latestRevision) continue;
                    const published = normalizeDigest(item.manifest_digest);
                    const current = normalizeDigest(item.asset_content_fingerprint);
                    if (published && current && published !== current) {
                        manifestDrift = { sourceKey: item.source_key, published, current };
                        break;
                    }
                }
                if (revisionMismatch || hiddenSource || manifestDrift) {
                    findings.push({
                        driftType: 'PUBLICATION_MISMATCH',
                        severity: 'critical',
                        scopeType: 'publication_binding',
                        scopeId: binding.id,
                        expected: {
                            appliedRevision,
                            latestItemRevision: latestRevision,
                            entryHidden: false,
                            manifestDigest: manifestDrift?.current ?? null,
                        },
                        actual: {
                            appliedRevision,
                            latestItemRevision: latestRevision,
                            bindingState: binding.state,
                            hiddenSourceKey: hiddenSource,
                            manifestDigest: manifestDrift?.published ?? null,
                            manifestSourceKey: manifestDrift?.sourceKey ?? null,
                        },
                        compensation: 'RESYNC_PUBLICATION',
                    });
                }
                // 远端发布版本：探针可用时逐项比对，否则如实记为未核对。
                const remoteVersion = await readRemotePublicationVersion(checker, binding.id);
                if (!remoteVersion) {
                    unverified.publications += 1;
                    continue;
                }
                const localPublish = String(binding.publish_revision);
                const localApplied = String(binding.applied_revision);
                const remotePublish = remoteVersion.publishRevision;
                const remoteApplied = remoteVersion.appliedRevision;
                const publishMismatch = remotePublish !== null && !revisionEquals(remotePublish, localPublish);
                const appliedMismatch = remoteApplied !== null && !revisionEquals(remoteApplied, localApplied);
                if (!publishMismatch && !appliedMismatch) continue;
                findings.push({
                    driftType: 'PUBLICATION_VERSION_MISMATCH',
                    severity: 'warn',
                    scopeType: 'publication_binding',
                    scopeId: binding.id,
                    expected: { publishRevision: localPublish, appliedRevision: localApplied },
                    actual: {
                        remotePublishRevision: remotePublish,
                        remoteAppliedRevision: remoteApplied,
                        bindingState: binding.state,
                    },
                    compensation: 'RESYNC_PUBLICATION',
                    remoteRevision: remotePublish ?? remoteApplied,
                });
            }
            if (bindings.rows.length && unverified.publications === bindings.rows.length) {
                notes.push('未提供发布版本回读探针，本轮未核对远端发布版本。');
            }
        }

        if (scope === 'STORAGE') {
            notes.push('存储治理（孤立文件扫描）不在本轮对账范围内。');
        }

        // 入口已恢复可用但仍处于隐藏的检查已在上方 SHARES 分支内完成。

        for (const finding of findings) {
            // 差异载荷统一脱敏：凭据、分享链接与提取码一律不得落库（总方案 §16.1）。
            const expected = redactReconciliationPayload(finding.expected);
            const actual = redactReconciliationPayload(finding.actual);
            await db.query(
                `INSERT INTO resource_reconciliation_findings
                    (run_id, drift_type, severity, scope_type, scope_id, expected, actual, compensation, state,
                     created_at, remote_revision, remote_digest)
                 VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, 'open', now(), $9, $10)`,
                [run.id, finding.driftType, finding.severity, finding.scopeType, finding.scopeId,
                    JSON.stringify(expected), JSON.stringify(actual), finding.compensation,
                    finding.remoteRevision ?? null, finding.remoteDigest ?? null],
            );
        }

        const byDriftType: Record<string, number> = {};
        const bySeverity: Record<string, number> = { info: 0, warn: 0, critical: 0 };
        for (const finding of findings) {
            byDriftType[finding.driftType] = (byDriftType[finding.driftType] ?? 0) + 1;
            bySeverity[finding.severity] += 1;
        }
        const summary = {
            scope,
            checked: { shares: checkedShares, targets: checkedTargets, publications: checkedPublications },
            byDriftType,
            bySeverity,
            // 本轮未能核对的对象：调用方据此知道「没有结论」而不是「没有问题」。
            unverified,
            notes,
        };
        const updated = await db.query<RunRow>(
            `UPDATE resource_reconciliation_runs
             SET state = 'COMPLETED', finished_at = now(), checked_count = $2, drift_count = $3,
                 compensated_count = 0, summary = $4::jsonb, updated_at = now()
             WHERE id = $1
             RETURNING id, scope, state, checked_count, drift_count, compensated_count, summary, actor, started_at,
                       finished_at, created_at`,
            [run.id, checkedShares + checkedTargets + checkedPublications, findings.length, JSON.stringify(summary)],
        );
        const finished = updated.rows[0];
        if (!finished) throw new ReconciliationError('对账运行记录更新失败', 500, 'RECONCILIATION_RUN_UPDATE_FAILED');
        return {
            runId: finished.id,
            state: finished.state,
            checkedCount: Number(finished.checked_count ?? 0),
            driftCount: Number(finished.drift_count ?? 0),
            compensatedCount: Number(finished.compensated_count ?? 0),
            summary: finished.summary ?? {},
        };
    } catch (error) {
        await db.query(
            `UPDATE resource_reconciliation_runs
             SET state = 'ABORTED', finished_at = now(), summary = jsonb_set(summary, '{notes}', $2::jsonb, true),
                 updated_at = now()
             WHERE id = $1`,
            [run.id, JSON.stringify([...(notes ?? []), '本轮对账中断，未完成的检查留待下一轮。'])],
        );
        throw error;
    }
}

/* -------------------------------------------------------------------------- */
/* 查询与处置                                                                  */
/* -------------------------------------------------------------------------- */

/** 列出一轮对账（或全部未关闭轮次）的差异。 */
export async function listReconciliationFindings(
    filters: ReconciliationFindingFilters = {},
    db: ReconciliationDb = pool,
): Promise<ReconciliationFinding[]> {
    const runId = optionalUuid(filters?.runId);
    const state = filters?.state ?? null;
    if (state && !FINDING_STATES.includes(state)) throw new ReconciliationError('差异状态无效', 400, 'INVALID_INPUT');
    const driftType = filters?.driftType ?? null;
    if (driftType && !DRIFT_TYPES.includes(driftType)) throw new ReconciliationError('漂移类型无效', 400, 'INVALID_INPUT');
    const severity = filters?.severity ?? null;
    if (severity && !SEVERITIES.includes(severity)) throw new ReconciliationError('严重级别无效', 400, 'INVALID_INPUT');
    const limit = normalizeLimit(filters?.limit, 50, 200);
    const offset = normalizeOffset(filters?.offset);
    const result = await db.query<FindingRow>(
        `SELECT id, run_id, drift_type, severity, scope_type, scope_id, expected, actual, compensation, state,
                remote_revision, remote_digest,
                resolved_at, resolution_note, created_at
         FROM resource_reconciliation_findings
         WHERE ($1::uuid IS NULL OR run_id = $1)
           AND ($2::text IS NULL OR state = $2)
           AND ($3::text IS NULL OR drift_type = $3)
           AND ($4::text IS NULL OR severity = $4)
         ORDER BY created_at DESC, id DESC LIMIT $5 OFFSET $6`,
        [runId, state, driftType, severity, limit, offset],
    );
    return result.rows.map(toFinding);
}

/** 关闭一条差异；已关闭的重复调用幂等返回原结果。 */
export async function resolveReconciliationFinding(
    id: string,
    db: ReconciliationDb = pool,
    options: { note: string; actor?: string | null },
): Promise<ReconciliationFinding> {
    const findingId = requireText(id, '差异 ID', 64);
    if (!UUID_PATTERN.test(findingId)) throw new ReconciliationError('差异 ID 无效', 400, 'INVALID_INPUT');
    const note = requireText(options?.note, '处置说明', 1000);
    const updated = await db.query<FindingRow>(
        `UPDATE resource_reconciliation_findings
         SET state = 'resolved', resolved_at = now(), resolution_note = $2
         WHERE id = $1 AND state <> 'resolved'
         RETURNING id, run_id, drift_type, severity, scope_type, scope_id, expected, actual, compensation, state,
                   remote_revision, remote_digest,
                   resolved_at, resolution_note, created_at`,
        [findingId, note],
    );
    if (updated.rows[0]) return toFinding(updated.rows[0]);
    const existing = await db.query<FindingRow>(
        `SELECT id, run_id, drift_type, severity, scope_type, scope_id, expected, actual, compensation, state,
                remote_revision, remote_digest,
                resolved_at, resolution_note, created_at
         FROM resource_reconciliation_findings WHERE id = $1`,
        [findingId],
    );
    if (!existing.rows[0]) throw new ReconciliationError('差异不存在', 404, 'FINDING_NOT_FOUND');
    return toFinding(existing.rows[0]);
}

/** 列出对账运行历史。 */
export async function listReconciliationRuns(
    filters: ReconciliationRunFilters = {},
    db: ReconciliationDb = pool,
): Promise<ReconciliationRun[]> {
    const scope = filters?.scope ?? null;
    if (scope && !SCOPES.includes(scope)) throw new ReconciliationError('对账范围无效', 400, 'INVALID_INPUT');
    const state = filters?.state ?? null;
    if (state && !RUN_STATES.includes(state)) throw new ReconciliationError('运行状态无效', 400, 'INVALID_INPUT');
    const limit = normalizeLimit(filters?.limit, 50, 200);
    const offset = normalizeOffset(filters?.offset);
    const result = await db.query<RunRow>(
        `SELECT id, scope, state, checked_count, drift_count, compensated_count, summary, actor, started_at,
                finished_at, created_at
         FROM resource_reconciliation_runs
         WHERE ($1::text IS NULL OR scope = $1) AND ($2::text IS NULL OR state = $2)
         ORDER BY created_at DESC, id DESC LIMIT $3 OFFSET $4`,
        [scope, state, limit, offset],
    );
    return result.rows.map(toRun);
}

/** 供外部复用的补偿建议枚举，避免调用方拼错字符串。 */
export const RECONCILIATION_COMPENSATIONS = COMPENSATIONS;
export const RECONCILIATION_DRIFT_TYPES = DRIFT_TYPES;
