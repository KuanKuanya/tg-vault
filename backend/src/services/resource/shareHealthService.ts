/**
 * M3 分享健康检查与失效处置服务。
 *
 * 依据：总方案 §10.4「分享创建、健康检查与失效处理」——独立健康检查、周期从每日一次起、失败指数退避；
 * 区分链接失效、文件被删、提取码错误、账号会话失效、服务临时不可用；链接失效只隐藏对应下载入口，
 * 保留资源与目标副本记录以便重建分享；一个网盘失效不影响其他网盘入口。
 * 依据：总方案 §10.5「对账、恢复与预算」——失败分类分列，"结果未知"单列不算失败可重发。
 * 依据：总方案 §16.1「数据最小化与隐私」——完整分享链接、提取码、凭据不得进入数据库普通列、日志或报告；
 * 分享一律用内部键 share_key 与受限引用 receipt_ref 表示。
 *
 * 边界：本服务只产出健康结论与处置意图，绝不自己发起远端写请求；
 * 重建分享必须由调用方接入共用外部操作台账（distributionExecutionService.reserveOperation 等）。
 */

import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { pool } from '../../db/index.js';

/** 只要求具备 query 能力；默认使用全局连接池。 */
export type ShareHealthDb = Pick<Pool, 'query'>;

export class ShareHealthError extends Error {
    constructor(message: string, readonly statusCode = 400, readonly code = 'INVALID_REQUEST') {
        super(message);
        this.name = 'ShareHealthError';
    }
}

export type ShareScope = 'CLOUD' | 'MANUAL' | 'DISTRIBUTION';
export type ShareCheckResult =
    | 'HEALTHY' | 'LINK_EXPIRED' | 'FILE_DELETED' | 'CODE_INVALID'
    | 'SESSION_EXPIRED' | 'TEMP_UNAVAILABLE' | 'UNKNOWN';
export type ShareFailureClass = 'NONE' | 'RETRYABLE' | 'FINAL';
export type ShareHealthStateName = 'HEALTHY' | 'DEGRADED' | 'BROKEN' | 'EXPIRED' | 'REVOKED' | 'UNKNOWN';

export interface ShareHealthState {
    shareKey: string;
    shareScope: ShareScope;
    provider: string | null;
    accountId: string | null;
    targetId: string | null;
    candidateId: string | null;
    masterId: string | null;
    editionId: string | null;
    state: ShareHealthStateName;
    lastResult: ShareCheckResult | null;
    consecutiveFailures: number;
    lastCheckedAt: string | null;
    nextCheckAt: string | null;
    entryHidden: boolean;
    hiddenAt: string | null;
    hiddenReason: string | null;
    rebuildRequired: boolean;
    version: number;
    updatedAt: string;
}

export interface ShareHealthCheckRecord {
    id: string;
    shareKey: string;
    checkGeneration: number;
    result: ShareCheckResult;
    retryable: boolean;
    failureClass: ShareFailureClass;
    detail: Record<string, unknown>;
    errorCode: string | null;
    receiptRef: string | null;
    checkedAt: string;
    nextCheckAt: string | null;
    backoffSeconds: number;
    actor: string | null;
}

export interface RecordShareHealthCheckInput {
    shareKey: string;
    shareScope: ShareScope;
    provider?: string | null;
    accountId?: string | null;
    targetId?: string | null;
    candidateId?: string | null;
    masterId?: string | null;
    editionId?: string | null;
    result: ShareCheckResult;
    retryable: boolean;
    failureClass: ShareFailureClass;
    detail?: Record<string, unknown> | null;
    errorCode?: string | null;
    receiptRef?: string | null;
    actor?: string | null;
    /** 调用方固定代次时使用；同一 (shareKey, 代次) 只记一次。 */
    checkGeneration?: number | null;
}

export interface ShareHealthFilters {
    state?: ShareHealthStateName | null;
    shareScope?: ShareScope | null;
    candidateId?: string | null;
    hiddenOnly?: boolean | null;
    limit?: number | null;
    offset?: number | null;
}

export interface ShareRebuildPlan {
    shareKey: string;
    provider: string | null;
    accountId: string | null;
    targetId: string | null;
    candidateId: string | null;
    masterId: string | null;
    editionId: string | null;
    action: 'REBUILD_SHARE';
    reason: string;
    /** 入口当前处于隐藏状态；重建成功后调用方应显式恢复入口。 */
    hidden: boolean;
}

export interface EntryAvailabilitySummary {
    total: number;
    healthy: number;
    degraded: number;
    broken: number;
    hidden: number;
    available: number;
}

const SHARE_SCOPES: readonly ShareScope[] = ['CLOUD', 'MANUAL', 'DISTRIBUTION'];
const CHECK_RESULTS: readonly ShareCheckResult[] = [
    'HEALTHY', 'LINK_EXPIRED', 'FILE_DELETED', 'CODE_INVALID', 'SESSION_EXPIRED', 'TEMP_UNAVAILABLE', 'UNKNOWN',
];
const FAILURE_CLASSES: readonly ShareFailureClass[] = ['NONE', 'RETRYABLE', 'FINAL'];
const HEALTH_STATE_NAMES: readonly ShareHealthStateName[] = [
    'HEALTHY', 'DEGRADED', 'BROKEN', 'EXPIRED', 'REVOKED', 'UNKNOWN',
];

/** 终态失效：需要重建分享（总方案 §10.4 的四类失效）。 */
const TERMINAL_RESULTS: readonly ShareCheckResult[] = ['LINK_EXPIRED', 'FILE_DELETED', 'CODE_INVALID', 'SESSION_EXPIRED'];
/** 结果不确定或服务临时不可用：只降级，不隐藏入口（总方案 §10.5「结果未知」单列）。 */
const DEGRADED_RESULTS: readonly ShareCheckResult[] = ['TEMP_UNAVAILABLE', 'UNKNOWN'];

const HEALTH_BASE_SECONDS = 24 * 60 * 60;
const HEALTH_MAX_SECONDS = 168 * 60 * 60;

/** detail 里允许落库的键（白名单）；其余键一律丢弃，避免链接或提取码混入。 */
const DETAIL_ALLOWED_KEYS = new Set([
    'provider', 'account_id', 'target_id', 'candidate_id', 'master_id', 'edition_id',
    'share_scope', 'state', 'reason', 'hint', 'source',
]);
const DETAIL_MAX_STRING = 200;
const ERROR_CODE_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
const RECEIPT_REF_PATTERN = /^[A-Za-z0-9_.:-]{1,200}$/;
const PROVIDER_PATTERN = /^[a-z0-9_-]{1,32}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EXTERNAL_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{2,63}$/;

/* -------------------------------------------------------------------------- */
/* 纯逻辑                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * 把 provider 的检查结论分类成内部结论。
 *
 * 顺序说明：先判语义更具体的规则（文件被删 / 提取码 / 会话 / 临时不可用），
 * 再落到通用的「链接失效」，避免 'code_invalid'、'session_expired' 这类错误码被误判为链接失效。
 */
export function classifyShareOutcome(input: {
    healthy: boolean;
    errorCode?: string | null;
    errorMessage?: string | null;
}): { result: ShareCheckResult; retryable: boolean; failureClass: ShareFailureClass } {
    if (input?.healthy) return { result: 'HEALTHY', retryable: false, failureClass: 'NONE' };
    const code = (input?.errorCode ?? '').trim().toLowerCase();
    if (code) {
        if (code.includes('deleted') || code.includes('file_not_exist') || code.includes('file_not_found')) {
            return { result: 'FILE_DELETED', retryable: false, failureClass: 'FINAL' };
        }
        if (code.includes('code') || code.includes('password') || code.includes('pwd')) {
            return { result: 'CODE_INVALID', retryable: false, failureClass: 'FINAL' };
        }
        if (code.includes('session') || code.includes('login') || code.includes('cookie')
            || code.includes('unauthorized') || code.includes('401')) {
            return { result: 'SESSION_EXPIRED', retryable: false, failureClass: 'FINAL' };
        }
        if (code.includes('timeout') || code.includes('ratelimit') || code.includes('rate_limit')
            || code.includes('429') || code.includes('500') || code.includes('502') || code.includes('503')
            || code.includes('unavailable')) {
            return { result: 'TEMP_UNAVAILABLE', retryable: true, failureClass: 'RETRYABLE' };
        }
        if (code.includes('expired') || code.includes('invalid') || code.includes('not_found')
            || code.includes('notfound') || code.includes('404')) {
            return { result: 'LINK_EXPIRED', retryable: false, failureClass: 'FINAL' };
        }
        return { result: 'UNKNOWN', retryable: true, failureClass: 'RETRYABLE' };
    }
    // 没有错误码时按脱敏错误文案兜底；文案只用于分类，不入库。
    const message = (input?.errorMessage ?? '').trim();
    if (message.includes('链接失效') || message.includes('已失效')) {
        return { result: 'LINK_EXPIRED', retryable: false, failureClass: 'FINAL' };
    }
    if (message.includes('提取码')) {
        return { result: 'CODE_INVALID', retryable: false, failureClass: 'FINAL' };
    }
    if (message.includes('登录') || message.includes('会话')) {
        return { result: 'SESSION_EXPIRED', retryable: false, failureClass: 'FINAL' };
    }
    return { result: 'UNKNOWN', retryable: true, failureClass: 'RETRYABLE' };
}

/** 分享检查结论映射结果：结论 + 失败分类 + 原始错误码。 */
export interface ShareCheckOutcome {
    result: ShareCheckResult;
    retryable: boolean;
    failureClass: ShareFailureClass;
    errorCode: string | null;
}

/**
 * 把 provider / 网盘的检查结论映射成健康台账结论。
 *
 * 硬规则（总方案 §10.4「区分链接失效、文件被删、提取码错误、账号会话失效、服务临时不可用」、
 * §10.5「结果未知单列不算失败可重发」）：
 * 1. 只有远端明确答复失效（EXPIRED / REVOKED）才算终态失效，需要重建分享；
 * 2. 检查异常（回读失败、提供方不可达）一律落「结果未知」——
 *    没有证据不是坏证据，不得判成终态失效。
 */
export function classifyShareCheckOutcome(input: {
    /** 检查状态：READY/HEALTHY（健康）、EXPIRED（远端答复失效）、REVOKED（远端答复撤销）、CHECK_FAILED（检查异常）。 */
    state: string;
    errorCode?: string | null;
    /** 异常路径：即使错误码看似终态也只按结果未知处理（默认 true）。 */
    errorIsException?: boolean;
}): ShareCheckOutcome {
    const state = (input?.state ?? '').trim().toUpperCase();
    if (state === 'READY' || state === 'HEALTHY') {
        return { result: 'HEALTHY', retryable: false, failureClass: 'NONE', errorCode: null };
    }
    if (state === 'EXPIRED' || state === 'REVOKED') {
        // 远端明确答复失效：终态，标记需要重建分享。
        // 撤销同样按「分享无效」记错误码：分类必须能落到终态（LINK_EXPIRED）。
        return {
            result: 'LINK_EXPIRED',
            retryable: false,
            failureClass: 'FINAL',
            errorCode: state === 'EXPIRED' ? 'SHARE_EXPIRED' : 'SHARE_INVALID',
        };
    }
    const classified = classifyShareOutcome({ healthy: false, errorCode: input?.errorCode ?? null });
    if (TERMINAL_RESULTS.includes(classified.result) && input?.errorIsException !== false) {
        // 检查异常不等于远端明确答复失效：降级为结果未知，只降级不隐藏入口。
        return {
            result: 'UNKNOWN',
            retryable: true,
            failureClass: 'RETRYABLE',
            errorCode: sanitizeErrorCode(input?.errorCode),
        };
    }
    return {
        result: classified.result,
        retryable: classified.retryable,
        failureClass: classified.failureClass,
        errorCode: sanitizeErrorCode(input?.errorCode),
    };
}

/**
 * 失败退避：健康周期每日一次（24 小时），第 n 次失败延迟 min(24h * 2^(n-1), 168h)。
 */
export function computeShareBackoff(consecutiveFailures: number): {
    backoffSeconds: number;
    nextCheckDelayHours: number;
} {
    const failures = Number.isFinite(consecutiveFailures) ? Math.max(0, Math.floor(consecutiveFailures)) : 0;
    const seconds = failures <= 0
        ? HEALTH_BASE_SECONDS
        : Math.min(HEALTH_BASE_SECONDS * Math.pow(2, failures - 1), HEALTH_MAX_SECONDS);
    return { backoffSeconds: seconds, nextCheckDelayHours: seconds / 3600 };
}

/**
 * 生成稳定的分享内部键。
 *
 * 键内只允许出现内部标识（provider、目标 ID、候选 ID），绝不出现分享链接或提取码。
 */
export function buildShareKey(input: {
    scope: ShareScope;
    provider?: string | null;
    targetId?: string | null;
    candidateId?: string | null;
    externalRef?: string | null;
}): string {
    if (!input || !SHARE_SCOPES.includes(input.scope)) {
        throw new ShareHealthError('分享范围无效', 400, 'SHARE_SCOPE_INVALID');
    }
    const provider = (input.provider ?? '').trim().toLowerCase();
    const targetId = (input.targetId ?? '').trim();
    const candidateId = (input.candidateId ?? '').trim();
    if (input.scope === 'DISTRIBUTION') {
        if (!PROVIDER_PATTERN.test(provider) || !UUID_PATTERN.test(targetId)) {
            throw new ShareHealthError('分发分享缺少有效的提供方或目标标识', 400, 'SHARE_KEY_INVALID');
        }
        return `dist:${provider}:${targetId.toLowerCase()}`;
    }
    if (input.scope === 'CLOUD') {
        if (!PROVIDER_PATTERN.test(provider) || !UUID_PATTERN.test(candidateId)) {
            throw new ShareHealthError('网盘分享缺少有效的提供方或候选标识', 400, 'SHARE_KEY_INVALID');
        }
        return `cloud:${provider}:${candidateId.toLowerCase()}`;
    }
    if (UUID_PATTERN.test(candidateId)) return `manual:${candidateId.toLowerCase()}`;
    // 人工分享没有候选标识时，只接受「看起来像内部引用」的外部引用：
    // 必须含分隔符，避免把提取码（短纯字母数字）写进键里。
    const externalRef = (input.externalRef ?? '').trim();
    if (EXTERNAL_REF_PATTERN.test(externalRef) && /[-_.:]/.test(externalRef)) return `manual:${externalRef}`;
    throw new ShareHealthError('人工分享缺少可用的内部标识', 400, 'SHARE_KEY_INVALID');
}

/**
 * 汇总下载入口可用性：用于「有效下载入口占比」与「一个网盘失效不影响其他网盘」的判定。
 * 可用 = 状态健康且入口未被隐藏；降级与失效入口都不计入可用。
 */
export function summarizeEntryAvailability(states: readonly ShareHealthState[]): EntryAvailabilitySummary {
    const list = Array.isArray(states) ? states : [];
    let healthy = 0;
    let degraded = 0;
    let broken = 0;
    let hidden = 0;
    let available = 0;
    for (const state of list) {
        if (state.entryHidden) hidden += 1;
        if (state.state === 'HEALTHY') healthy += 1;
        else if (state.state === 'DEGRADED') degraded += 1;
        else if (state.state === 'BROKEN' || state.state === 'EXPIRED' || state.state === 'REVOKED') broken += 1;
        if (state.state === 'HEALTHY' && !state.entryHidden) available += 1;
    }
    return { total: list.length, healthy, degraded, broken, hidden, available };
}

/* -------------------------------------------------------------------------- */
/* 内部辅助                                                                    */
/* -------------------------------------------------------------------------- */

function requireText(value: unknown, field: string, maxLength = 200): string {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
        throw new ShareHealthError(`${field} 无效`, 400, 'INVALID_INPUT');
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
        throw new ShareHealthError('标识格式无效', 400, 'INVALID_INPUT');
    }
    return value.trim().toLowerCase();
}

function isoOrNull(value: Date | string | null | undefined): string | null {
    if (!value) return null;
    if (value instanceof Date) return value.toISOString();
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function toBigIntNumber(value: string | number | null | undefined): number {
    if (value === null || value === undefined) return 0;
    const parsed = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
}

function actorTypeOf(actor: string | null | undefined): 'operator' | 'system' {
    return actor ? 'operator' : 'system';
}

/** 由分享内部键派生稳定的 UUID，供审计事件定位使用（审计表的 entity_id 是 uuid）。 */
function auditEntityIdOf(shareKey: string): string {
    const digest = createHash('sha256').update(shareKey, 'utf8').digest('hex');
    return [
        digest.slice(0, 8),
        digest.slice(8, 12),
        `4${digest.slice(13, 16)}`,
        `8${digest.slice(17, 20)}`,
        digest.slice(20, 32),
    ].join('-');
}

function sanitizeDetail(detail: Record<string, unknown> | null | undefined, result: ShareCheckResult): Record<string, unknown> {
    // code 固定写分类结论，避免把 provider 原文（可能是提取码）写进 detail。
    const output: Record<string, unknown> = { code: result };
    if (!detail || typeof detail !== 'object') return output;
    for (const [key, value] of Object.entries(detail)) {
        const normalized = key.toLowerCase();
        if (!DETAIL_ALLOWED_KEYS.has(normalized)) continue;
        if (typeof value === 'number' && Number.isFinite(value)) output[key] = value;
        else if (typeof value === 'boolean') output[key] = value;
        else if (typeof value === 'string' && value.length <= DETAIL_MAX_STRING
            && !/[\x00-\x1F]/.test(value) && !/https?:/i.test(value) && !value.includes('://')) {
            output[key] = value;
        }
    }
    return output;
}

function sanitizeErrorCode(value: unknown): string | null {
    const text = optionalText(value, 64);
    if (!text || !ERROR_CODE_PATTERN.test(text)) return null;
    return text;
}

function sanitizeReceiptRef(value: unknown): string | null {
    const text = optionalText(value, 200);
    if (!text || !RECEIPT_REF_PATTERN.test(text)) return null;
    return text;
}

function stateNameOf(result: ShareCheckResult): ShareHealthStateName {
    if (result === 'HEALTHY') return 'HEALTHY';
    if (result === 'LINK_EXPIRED') return 'EXPIRED';
    if (result === 'FILE_DELETED' || result === 'CODE_INVALID' || result === 'SESSION_EXPIRED') return 'BROKEN';
    if (result === 'TEMP_UNAVAILABLE' || result === 'UNKNOWN') return 'DEGRADED';
    return 'UNKNOWN';
}

interface StateRow {
    share_key: string;
    share_scope: ShareScope;
    provider: string | null;
    account_id: string | null;
    target_id: string | null;
    candidate_id: string | null;
    master_id: string | null;
    edition_id: string | null;
    state: ShareHealthStateName;
    last_result: ShareCheckResult | null;
    consecutive_failures: number;
    last_checked_at: Date | null;
    next_check_at: Date | null;
    entry_hidden: boolean;
    hidden_at: Date | null;
    hidden_reason: string | null;
    rebuild_required: boolean;
    version: string | number;
    updated_at: Date | null;
}

interface CheckRow {
    id: string;
    share_key: string;
    check_generation: string | number;
    result: ShareCheckResult;
    retryable: boolean;
    failure_class: ShareFailureClass;
    detail: Record<string, unknown>;
    error_code: string | null;
    receipt_ref: string | null;
    checked_at: Date | null;
    next_check_at: Date | null;
    backoff_seconds: number;
    actor: string | null;
}

const STATE_COLUMNS = `share_key, share_scope, provider, account_id, target_id, candidate_id, master_id, edition_id,
    state, last_result, consecutive_failures, last_checked_at, next_check_at,
    entry_hidden, hidden_at, hidden_reason, rebuild_required, version, updated_at`;

function toState(row: StateRow): ShareHealthState {
    return {
        shareKey: row.share_key,
        shareScope: row.share_scope,
        provider: row.provider,
        accountId: row.account_id,
        targetId: row.target_id,
        candidateId: row.candidate_id,
        masterId: row.master_id,
        editionId: row.edition_id,
        state: row.state,
        lastResult: row.last_result,
        consecutiveFailures: Number(row.consecutive_failures ?? 0),
        lastCheckedAt: isoOrNull(row.last_checked_at),
        nextCheckAt: isoOrNull(row.next_check_at),
        entryHidden: Boolean(row.entry_hidden),
        hiddenAt: isoOrNull(row.hidden_at),
        hiddenReason: row.hidden_reason,
        rebuildRequired: Boolean(row.rebuild_required),
        version: toBigIntNumber(row.version),
        updatedAt: isoOrNull(row.updated_at) ?? new Date(0).toISOString(),
    };
}

function toCheck(row: CheckRow): ShareHealthCheckRecord {
    return {
        id: row.id,
        shareKey: row.share_key,
        checkGeneration: toBigIntNumber(row.check_generation),
        result: row.result,
        retryable: Boolean(row.retryable),
        failureClass: row.failure_class,
        detail: row.detail ?? {},
        errorCode: row.error_code,
        receiptRef: row.receipt_ref,
        checkedAt: isoOrNull(row.checked_at) ?? new Date(0).toISOString(),
        nextCheckAt: isoOrNull(row.next_check_at),
        backoffSeconds: Number(row.backoff_seconds ?? 0),
        actor: row.actor,
    };
}

/* -------------------------------------------------------------------------- */
/* 健康检查记录                                                                */
/* -------------------------------------------------------------------------- */

interface SnapshotRow {
    share_key: string | null;
    share_scope: string | null;
    provider: string | null;
    account_id: string | null;
    target_id: string | null;
    candidate_id: string | null;
    master_id: string | null;
    edition_id: string | null;
    state: string | null;
    last_result: string | null;
    consecutive_failures: number | null;
    last_checked_at: Date | null;
    next_check_at: Date | null;
    entry_hidden: boolean | null;
    hidden_at: Date | null;
    hidden_reason: string | null;
    rebuild_required: boolean | null;
    version: string | null;
    updated_at: Date | null;
    check_id: string | null;
    check_generation: string | null;
    check_result: string | null;
    check_error_code: string | null;
    check_receipt_ref: string | null;
    check_failure_class: string | null;
    check_retryable: boolean | null;
    db_now: Date;
}

async function loadSnapshot(db: ShareHealthDb, shareKey: string): Promise<SnapshotRow> {
    const result = await db.query<SnapshotRow>(
        `SELECT s.share_key, s.share_scope, s.provider, s.account_id, s.target_id, s.candidate_id, s.master_id,
                s.edition_id, s.state, s.last_result, s.consecutive_failures, s.last_checked_at, s.next_check_at,
                s.entry_hidden, s.hidden_at, s.hidden_reason, s.rebuild_required, s.version, s.updated_at,
                c.id AS check_id, c.check_generation, c.result AS check_result, c.error_code AS check_error_code,
                c.receipt_ref AS check_receipt_ref, c.failure_class AS check_failure_class, c.retryable AS check_retryable,
                now() AS db_now
         FROM (SELECT 1) AS anchor
         LEFT JOIN resource_share_health_states s ON s.share_key = $1
         LEFT JOIN LATERAL (
                SELECT k.id, k.check_generation, k.result, k.error_code, k.receipt_ref, k.failure_class, k.retryable
                FROM resource_share_health_checks k WHERE k.share_key = $1
                ORDER BY k.check_generation DESC, k.checked_at DESC, k.id DESC LIMIT 1
         ) c ON true`,
        [shareKey],
    );
    const row = result.rows[0];
    if (!row) throw new ShareHealthError('分享健康状态读取失败', 500, 'SHARE_HEALTH_READ_FAILED');
    return row;
}

/**
 * 记录一次健康检查。
 *
 * 幂等：同一 shareKey + 同一 check_generation 只记一次，重复提交返回既有记录，不重复累计失败次数。
 * 代次由服务维护（首次 1，之后 +1）；处于当前检查周期内且结论完全相同的重复提交视为同一次检查。
 */
export async function recordShareHealthCheck(
    input: RecordShareHealthCheckInput,
    db: ShareHealthDb = pool,
): Promise<{ state: ShareHealthState; check: ShareHealthCheckRecord }> {
    const shareKey = requireText(input?.shareKey, '分享内部键');
    const shareScope = input?.shareScope;
    if (!shareScope || !SHARE_SCOPES.includes(shareScope)) {
        throw new ShareHealthError('分享范围无效', 400, 'SHARE_SCOPE_INVALID');
    }
    const result = input?.result;
    if (!result || !CHECK_RESULTS.includes(result)) {
        throw new ShareHealthError('检查结论无效', 400, 'SHARE_RESULT_INVALID');
    }
    const failureClass = input?.failureClass;
    if (!failureClass || !FAILURE_CLASSES.includes(failureClass)) {
        throw new ShareHealthError('失败分类无效', 400, 'SHARE_FAILURE_CLASS_INVALID');
    }
    const retryable = Boolean(input?.retryable);
    const provider = optionalText(input?.provider, 32)?.toLowerCase() ?? null;
    const accountId = optionalUuid(input?.accountId);
    const targetId = optionalUuid(input?.targetId);
    const candidateId = optionalUuid(input?.candidateId);
    const masterId = optionalUuid(input?.masterId);
    const editionId = optionalUuid(input?.editionId);
    const errorCode = sanitizeErrorCode(input?.errorCode);
    const receiptRef = sanitizeReceiptRef(input?.receiptRef);
    const actor = optionalText(input?.actor, 200);
    const detail = sanitizeDetail(input?.detail, result);
    const pinnedGeneration = input?.checkGeneration === undefined || input?.checkGeneration === null
        ? null
        : Math.floor(input.checkGeneration);
    if (pinnedGeneration !== null && pinnedGeneration < 1) {
        throw new ShareHealthError('检查代次无效', 400, 'SHARE_CHECK_GENERATION_INVALID');
    }

    for (let attempt = 0; attempt < 3; attempt += 1) {
        const snapshot = await loadSnapshot(db, shareKey);
        const lastGeneration = snapshot.check_generation === null ? 0 : toBigIntNumber(snapshot.check_generation);
        const withinCycle = Boolean(snapshot.next_check_at) && snapshot.db_now < snapshot.next_check_at!;
        const sameOutcome = snapshot.check_result === result
            && (snapshot.check_error_code ?? null) === errorCode
            && (snapshot.check_receipt_ref ?? null) === receiptRef
            && (snapshot.check_failure_class ?? null) === failureClass
            && (snapshot.check_retryable ?? false) === retryable;

        // 固定代次的重复提交：命中既有记录，直接返回，不重复累计失败次数。
        if (pinnedGeneration !== null) {
            const existing = await db.query<CheckRow>(
                `SELECT id, share_key, check_generation, result, retryable, failure_class, detail, error_code,
                        receipt_ref, checked_at, next_check_at, backoff_seconds, actor
                 FROM resource_share_health_checks WHERE share_key = $1 AND check_generation = $2 LIMIT 1`,
                [shareKey, pinnedGeneration],
            );
            if (existing.rows[0]) {
                const state = await getShareHealthState(shareKey, db);
                if (!state) throw new ShareHealthError('分享健康状态不存在', 404, 'SHARE_NOT_FOUND');
                return { state, check: toCheck(existing.rows[0]) };
            }
        } else if (withinCycle && sameOutcome && snapshot.check_id) {
            // 当前周期内结论完全相同的重复提交：按同一次检查处理。
            const existing = await db.query<CheckRow>(
                `SELECT id, share_key, check_generation, result, retryable, failure_class, detail, error_code,
                        receipt_ref, checked_at, next_check_at, backoff_seconds, actor
                 FROM resource_share_health_checks WHERE id = $1`,
                [snapshot.check_id],
            );
            const state = await getShareHealthState(shareKey, db);
            if (existing.rows[0] && state) {
                return { state, check: toCheck(existing.rows[0]) };
            }
        }

        const generation = pinnedGeneration ?? lastGeneration + 1;
        const previousFailures = Number(snapshot.consecutive_failures ?? 0);
        const consecutiveFailures = result === 'HEALTHY' ? 0 : previousFailures + 1;
        const backoff = computeShareBackoff(consecutiveFailures);
        const nextState = stateNameOf(result);
        const rebuildRequired = result === 'HEALTHY'
            ? false
            : TERMINAL_RESULTS.includes(result)
                ? true
                : Boolean(snapshot.rebuild_required);
        const expectedVersion = snapshot.version === null ? 0 : toBigIntNumber(snapshot.version);

        const written = await db.query<CheckRow>(
            `WITH upsert AS (
                INSERT INTO resource_share_health_states AS target
                    (share_key, share_scope, provider, account_id, target_id, candidate_id, master_id, edition_id,
                     state, last_result, consecutive_failures, last_checked_at, next_check_at,
                     entry_hidden, hidden_at, hidden_reason, rebuild_required, version, created_at, updated_at)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, clock_timestamp(),
                        clock_timestamp() + make_interval(secs => $12::double precision),
                        false, NULL, NULL, $13, 1, now(), now())
                ON CONFLICT (share_key) DO UPDATE SET
                    share_scope = EXCLUDED.share_scope,
                    provider = COALESCE(EXCLUDED.provider, target.provider),
                    account_id = COALESCE(EXCLUDED.account_id, target.account_id),
                    target_id = COALESCE(EXCLUDED.target_id, target.target_id),
                    candidate_id = COALESCE(EXCLUDED.candidate_id, target.candidate_id),
                    master_id = COALESCE(EXCLUDED.master_id, target.master_id),
                    edition_id = COALESCE(EXCLUDED.edition_id, target.edition_id),
                    state = EXCLUDED.state,
                    last_result = EXCLUDED.last_result,
                    consecutive_failures = EXCLUDED.consecutive_failures,
                    last_checked_at = clock_timestamp(),
                    next_check_at = EXCLUDED.next_check_at,
                    rebuild_required = EXCLUDED.rebuild_required,
                    version = target.version + 1,
                    updated_at = now()
                WHERE target.version = $14
                RETURNING ${STATE_COLUMNS}
             )
             INSERT INTO resource_share_health_checks
                (share_key, check_generation, result, retryable, failure_class, detail, error_code, receipt_ref,
                 checked_at, next_check_at, backoff_seconds, actor)
             SELECT $1, $15, $16, $17, $18, $19::jsonb, $20, $21, clock_timestamp(),
                    clock_timestamp() + make_interval(secs => $12::double precision), $12, $22
             FROM upsert
             RETURNING id, share_key, check_generation, result, retryable, failure_class, detail, error_code,
                       receipt_ref, checked_at, next_check_at, backoff_seconds, actor`,
            [shareKey, shareScope, provider, accountId, targetId, candidateId, masterId, editionId,
                nextState, result, consecutiveFailures, backoff.backoffSeconds, rebuildRequired, expectedVersion,
                generation, result, retryable, failureClass, JSON.stringify(detail), errorCode, receiptRef, actor],
        );
        const checkRow = written.rows[0];
        if (!checkRow) continue; // 版本冲突：重新读取快照后重试。
        const state = await getShareHealthState(shareKey, db);
        if (!state) throw new ShareHealthError('分享健康状态写入失败', 500, 'SHARE_HEALTH_WRITE_FAILED');
        return { state, check: toCheck(checkRow) };
    }
    throw new ShareHealthError('分享健康状态并发写入冲突', 409, 'SHARE_HEALTH_CONFLICT');
}

/* -------------------------------------------------------------------------- */
/* 入口隐藏与恢复                                                              */
/* -------------------------------------------------------------------------- */

async function appendAudit(
    db: ShareHealthDb,
    entry: {
        shareKey: string;
        action: string;
        actor: string | null;
        reason: string | null;
        before: Record<string, unknown>;
        after: Record<string, unknown>;
    },
): Promise<void> {
    await db.query(
        `INSERT INTO resource_audit_events
            (entity_type, entity_id, action, actor_type, actor_id, request_id, before_summary, after_summary, reason, created_at)
         VALUES ('share_health_state', $1::uuid, $2, $3, $4, NULL, $5::jsonb, $6::jsonb, $7, now())`,
        [auditEntityIdOf(entry.shareKey), entry.action, actorTypeOf(entry.actor), entry.actor,
            JSON.stringify(entry.before), JSON.stringify(entry.after), entry.reason],
    );
}

/**
 * 隐藏该分享对应的下载入口。
 *
 * 只隐藏入口：保留资源与网盘副本记录，不改 resource_distribution_targets.state，
 * 不删除 resource_publication_items（总方案 §10.4）。
 */
export async function hideShareEntry(
    shareKey: string,
    db: ShareHealthDb = pool,
    options: { reason: string; actor?: string | null },
): Promise<ShareHealthState> {
    const key = requireText(shareKey, '分享内部键');
    const reason = requireText(options?.reason, '隐藏原因', 500);
    const actor = optionalText(options?.actor, 200);
    const before = await getShareHealthState(key, db);
    if (!before) throw new ShareHealthError('分享健康状态不存在', 404, 'SHARE_NOT_FOUND');
    const written = await db.query(
        `WITH upd AS (
            UPDATE resource_share_health_states
            SET entry_hidden = true, hidden_at = now(), hidden_reason = $2, version = version + 1, updated_at = now()
            WHERE share_key = $1
            RETURNING share_key
         )
         INSERT INTO resource_audit_events
            (entity_type, entity_id, action, actor_type, actor_id, request_id, before_summary, after_summary, reason, created_at)
         SELECT 'share_health_state', $3::uuid, 'share_entry_hidden', $4, $5, NULL, $6::jsonb, $7::jsonb, $2, now()
         FROM upd`,
        [key, reason, auditEntityIdOf(key), actorTypeOf(actor), actor,
            JSON.stringify({ entryHidden: before.entryHidden, state: before.state, targetId: before.targetId }),
            JSON.stringify({ entryHidden: true, hiddenReason: reason, targetId: before.targetId, candidateId: before.candidateId })],
    );
    if (!written.rowCount) throw new ShareHealthError('分享健康状态不存在', 404, 'SHARE_NOT_FOUND');
    const state = await getShareHealthState(key, db);
    if (!state) throw new ShareHealthError('分享健康状态写入失败', 500, 'SHARE_HEALTH_WRITE_FAILED');
    return state;
}

/**
 * 恢复该分享对应的下载入口。
 *
 * 必须先完成实测验证（verified=true），否则抛 409 SHARE_RESTORE_NOT_VERIFIED：
 * 恢复入口属于对外可见动作，不允许只凭一次检查结论自动恢复。
 */
export async function restoreShareEntry(
    shareKey: string,
    db: ShareHealthDb = pool,
    options: { reason: string; actor?: string | null; verified: boolean },
): Promise<ShareHealthState> {
    const key = requireText(shareKey, '分享内部键');
    if (options?.verified !== true) {
        throw new ShareHealthError('恢复下载入口前必须完成实测验证', 409, 'SHARE_RESTORE_NOT_VERIFIED');
    }
    const reason = requireText(options?.reason, '恢复原因', 500);
    const actor = optionalText(options?.actor, 200);
    const before = await getShareHealthState(key, db);
    if (!before) throw new ShareHealthError('分享健康状态不存在', 404, 'SHARE_NOT_FOUND');
    const written = await db.query(
        `WITH upd AS (
            UPDATE resource_share_health_states
            SET entry_hidden = false, hidden_at = NULL, hidden_reason = NULL, state = 'HEALTHY',
                consecutive_failures = 0, rebuild_required = false, last_result = NULL,
                next_check_at = now() + make_interval(secs => $2::double precision),
                version = version + 1, updated_at = now()
            WHERE share_key = $1
            RETURNING share_key
         )
         INSERT INTO resource_audit_events
            (entity_type, entity_id, action, actor_type, actor_id, request_id, before_summary, after_summary, reason, created_at)
         SELECT 'share_health_state', $3::uuid, 'share_entry_restored', $4, $5, NULL, $6::jsonb, $7::jsonb, $8, now()
         FROM upd`,
        [key, HEALTH_BASE_SECONDS, auditEntityIdOf(key), actorTypeOf(actor), actor,
            JSON.stringify({ entryHidden: before.entryHidden, state: before.state, hiddenReason: before.hiddenReason }),
            JSON.stringify({ entryHidden: false, state: 'HEALTHY', targetId: before.targetId, candidateId: before.candidateId }),
            reason],
    );
    if (!written.rowCount) throw new ShareHealthError('分享健康状态不存在', 404, 'SHARE_NOT_FOUND');
    const state = await getShareHealthState(key, db);
    if (!state) throw new ShareHealthError('分享健康状态写入失败', 500, 'SHARE_HEALTH_WRITE_FAILED');
    return state;
}

/** 标记该分享需要重建；只登记意图，不发起任何远端写请求。 */
export async function markRebuildRequired(
    shareKey: string,
    db: ShareHealthDb = pool,
    options: { reason: string; actor?: string | null },
): Promise<ShareHealthState> {
    const key = requireText(shareKey, '分享内部键');
    const reason = requireText(options?.reason, '重建原因', 500);
    const actor = optionalText(options?.actor, 200);
    const before = await getShareHealthState(key, db);
    if (!before) throw new ShareHealthError('分享健康状态不存在', 404, 'SHARE_NOT_FOUND');
    const written = await db.query(
        `WITH upd AS (
            UPDATE resource_share_health_states
            SET rebuild_required = true, version = version + 1, updated_at = now()
            WHERE share_key = $1
            RETURNING share_key
         )
         INSERT INTO resource_audit_events
            (entity_type, entity_id, action, actor_type, actor_id, request_id, before_summary, after_summary, reason, created_at)
         SELECT 'share_health_state', $2::uuid, 'share_rebuild_required', $3, $4, NULL, $5::jsonb, $6::jsonb, $7, now()
         FROM upd`,
        [key, auditEntityIdOf(key), actorTypeOf(actor), actor,
            JSON.stringify({ rebuildRequired: before.rebuildRequired, state: before.state }),
            JSON.stringify({ rebuildRequired: true, state: before.state, targetId: before.targetId }),
            reason],
    );
    if (!written.rowCount) throw new ShareHealthError('分享健康状态不存在', 404, 'SHARE_NOT_FOUND');
    const state = await getShareHealthState(key, db);
    if (!state) throw new ShareHealthError('分享健康状态写入失败', 500, 'SHARE_HEALTH_WRITE_FAILED');
    return state;
}

/**
 * 产出重建分享的意图。
 *
 * 只返回意图，不发任何请求：远端写入必须由调用方接入共用外部操作台账
 * （distributionExecutionService.reserveOperation），保证幂等与未知结果不重发。
 */
export async function planShareRebuild(
    shareKey: string,
    db: ShareHealthDb = pool,
): Promise<ShareRebuildPlan> {
    const key = requireText(shareKey, '分享内部键');
    const state = await getShareHealthState(key, db);
    if (!state) throw new ShareHealthError('分享健康状态不存在', 404, 'SHARE_NOT_FOUND');
    const reasons: string[] = [];
    if (state.lastResult) reasons.push(`最近检查结论 ${state.lastResult}`);
    if (state.rebuildRequired) reasons.push('已标记需要重建分享');
    if (state.entryHidden) reasons.push('下载入口处于隐藏状态，重建成功后需显式恢复');
    if (!reasons.length) reasons.push('运营发起的分享重建');
    return {
        shareKey: state.shareKey,
        provider: state.provider,
        accountId: state.accountId,
        targetId: state.targetId,
        candidateId: state.candidateId,
        masterId: state.masterId,
        editionId: state.editionId,
        action: 'REBUILD_SHARE',
        reason: reasons.join('；'),
        hidden: state.entryHidden,
    };
}

/* -------------------------------------------------------------------------- */
/* 查询                                                                        */
/* -------------------------------------------------------------------------- */

/** 列出到期需要检查的分享（next_check_at <= now），按 next_check_at 升序。 */
export async function listDueShareHealthChecks(
    db: ShareHealthDb = pool,
    options: { limit?: number | null; now?: Date | string | null } = {},
): Promise<ShareHealthState[]> {
    const limit = normalizeLimit(options?.limit, 100, 500);
    const now = options?.now ? new Date(options.now) : null;
    if (now && Number.isNaN(now.getTime())) throw new ShareHealthError('时间格式无效', 400, 'INVALID_INPUT');
    const result = await db.query<StateRow>(
        `SELECT ${STATE_COLUMNS} FROM resource_share_health_states
         WHERE next_check_at IS NOT NULL AND next_check_at <= COALESCE($1::timestamptz, now())
         ORDER BY next_check_at ASC, share_key ASC LIMIT $2`,
        [now ? now.toISOString() : null, limit],
    );
    return result.rows.map(toState);
}

/**
 * 列出分享健康状态。
 *
 * 返回字段只含内部键与结构化状态，不含完整分享链接或提取码。
 */
export async function listShareHealthStates(
    filters: ShareHealthFilters = {},
    db: ShareHealthDb = pool,
): Promise<ShareHealthState[]> {
    const state = filters?.state ?? null;
    if (state && !HEALTH_STATE_NAMES.includes(state)) {
        throw new ShareHealthError('健康状态筛选值无效', 400, 'SHARE_STATE_INVALID');
    }
    const shareScope = filters?.shareScope ?? null;
    if (shareScope && !SHARE_SCOPES.includes(shareScope)) {
        throw new ShareHealthError('分享范围筛选值无效', 400, 'SHARE_SCOPE_INVALID');
    }
    const limit = normalizeLimit(filters?.limit, 50, 100);
    const offset = normalizeOffset(filters?.offset);
    const candidateId = optionalUuid(filters?.candidateId);
    const hiddenOnly = filters?.hiddenOnly === true;
    const result = await db.query<StateRow>(
        `SELECT ${STATE_COLUMNS} FROM resource_share_health_states
         WHERE ($1::text IS NULL OR state = $1)
           AND ($2::text IS NULL OR share_scope = $2)
           AND ($3::uuid IS NULL OR candidate_id = $3)
           AND ($4::boolean IS NOT TRUE OR entry_hidden = true)
         ORDER BY updated_at DESC, share_key ASC LIMIT $5 OFFSET $6`,
        [state, shareScope, candidateId, hiddenOnly, limit, offset],
    );
    return result.rows.map(toState);
}

/** 读取单个分享健康状态；不存在返回 null。 */
export async function getShareHealthState(
    shareKey: string,
    db: ShareHealthDb = pool,
): Promise<ShareHealthState | null> {
    const key = requireText(shareKey, '分享内部键');
    const result = await db.query<StateRow>(
        `SELECT ${STATE_COLUMNS} FROM resource_share_health_states WHERE share_key = $1`,
        [key],
    );
    return result.rows[0] ? toState(result.rows[0]) : null;
}

function normalizeLimit(value: number | null | undefined, fallback: number, max: number): number {
    if (value === undefined || value === null) return fallback;
    if (!Number.isInteger(value) || value < 1 || value > max) {
        throw new ShareHealthError(`数量参数必须在 1..${max} 之间`, 400, 'INVALID_LIMIT');
    }
    return value;
}

function normalizeOffset(value: number | null | undefined): number {
    if (value === undefined || value === null) return 0;
    if (!Number.isInteger(value) || value < 0) throw new ShareHealthError('偏移参数无效', 400, 'INVALID_OFFSET');
    return value;
}
