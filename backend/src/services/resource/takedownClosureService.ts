import type { Pool, PoolClient } from 'pg';
import { transaction } from '../../db/transaction.js';
import { recordIncident } from './operationIncidentService.js';

/**
 * M3 冻结与投诉下架闭环服务：核实冻结、逐项处置台账、显式解冻、工单闭环与运营读模型。
 *
 * 对应[总方案](../../../../docs/automated-resource-operations-platform-plan.md)：
 * - §8.6 侵权投诉与下架闭环：受理 → 核实与冻结（冻结优先于任何自动发布、重新分享或 AI 处理；
 *   自动流程不得恢复冻结）→ 下架执行（Halo 隐藏/撤回、网盘撤分享与删自有副本、资产停发并清公开预览，
 *   逐项记录结果与失败告警）→ 恢复（只有显式解除冻结并生成更高发布版本才可重新上线）→ 指标；
 * - §11.3「投诉与冻结」末段：投诉/下架优先级最高；撤分享、撤 Halo 入口、清理公开预览分别记录结果与失败告警；
 * - §12.2 权限与审计：所有写操作记录操作者、时间、请求 ID、前后摘要与原因；
 * - §16.1 安全与合规：数据最小化——联系方式只保留既有加密列，本服务既不解密也不回显；
 *   凭据、完整分享链接与提取码不得进入数据库普通列、日志、错误消息与接口返回。
 *
 * 约束：
 * - 本服务**不做任何网络请求**：外部动作由调用方注入的 `TakedownExecutor` 执行，服务只记账；
 * - 服务层永远不代替人工重新上线：解冻后 `restoration_required` 保持 true，
 *   重新上线必须由更高 `publish_revision` 的显式发布动作完成（见 `assertRestorable`）；
 * - 结果未知的动作不得按成功计数，也不得直接重发，必须先回读核对；
 * - 时间一律取数据库时钟（`now()` / `clock_timestamp()`），不用应用时钟。
 */

/** 下架工单表（M2 迁移 2026121604）。 */
const TAKEDOWN_TABLE = 'resource_takedown_requests';
/** 冻结记录表（M3 迁移 2026121609）。 */
const FREEZE_TABLE = 'resource_freeze_records';
/** 逐项处置台账表（M3 迁移 2026121609）。 */
const ACTION_TABLE = 'resource_takedown_actions';
/** 闭环指标表（M3 迁移 2026121609）。 */
const METRICS_TABLE = 'resource_takedown_metrics';
/** 发布绑定表（M2 迁移 2026121604）。 */
const BINDING_TABLE = 'resource_publication_bindings';
/** 发布入口集合表（M1 迁移 2026121602）。 */
const PUBLICATION_ITEM_TABLE = 'resource_publication_items';
/** 审计事件表（M1 迁移 2026121603）。 */
const AUDIT_TABLE = 'resource_audit_events';

export type TakedownDb = Pool | PoolClient;

/** 下架动作类型（与 `resource_takedown_actions.action_type` 的 CHECK 一致）。 */
export type TakedownActionType =
    | 'FREEZE' | 'HIDE_HALO_ARTICLE' | 'WITHDRAW_HALO_SOURCE' | 'DISABLE_DOWNLOAD'
    | 'REVOKE_SHARE' | 'DELETE_PAN_COPY' | 'QUARANTINE_ASSET' | 'CLEAR_PUBLIC_PREVIEW';

const ACTION_TYPES: readonly TakedownActionType[] = [
    'FREEZE', 'HIDE_HALO_ARTICLE', 'WITHDRAW_HALO_SOURCE', 'DISABLE_DOWNLOAD',
    'REVOKE_SHARE', 'DELETE_PAN_COPY', 'QUARANTINE_ASSET', 'CLEAR_PUBLIC_PREVIEW',
];

/** 投诉范围类型（与 `resource_takedown_requests.scope_type` 的 CHECK 一致）。 */
export type TakedownScopeType =
    | 'candidate' | 'master' | 'edition' | 'image_usage' | 'image_blob'
    | 'share' | 'source' | 'asset_set' | 'publication';

const SCOPE_TYPES: readonly TakedownScopeType[] = [
    'candidate', 'master', 'edition', 'image_usage', 'image_blob',
    'share', 'source', 'asset_set', 'publication',
];

/** 工单状态（与 `resource_takedown_requests.state` 的 CHECK 一致）。 */
export type TakedownState =
    | 'open' | 'verified' | 'frozen' | 'takedown_in_progress' | 'taken_down' | 'rejected'
    | 'emergency_closed' | 'closed';

/** 终结态：进入后不得再执行下架动作，也不得再流转。 */
const TERMINAL_STATES: readonly TakedownState[] = ['taken_down', 'rejected', 'emergency_closed', 'closed'];

/** 动作状态（与 `resource_takedown_actions.state` 的 CHECK 一致）。 */
export type TakedownActionState =
    | 'pending' | 'in_progress' | 'succeeded' | 'failed' | 'skipped' | 'unknown';

/** 已完成的动作状态：只有这些状态允许工单置为「已下架」。 */
const DONE_ACTION_STATES: readonly TakedownActionState[] = ['succeeded', 'skipped'];

/**
 * 外部动作执行器：由调用方注入实现（真实 Halo/网盘操作台账由集成层提供）。
 *
 * 服务层只负责记账与状态流转，不发起任何网络请求；抛出的错误表示执行失败，
 * 错误对象带 `unknown: true` 标记（或错误码表示超时/连接中断）时表示结果未知。
 */
export interface TakedownExecutor {
    /** 执行一个下架动作；返回受限收据引用。抛错表示失败。 */
    execute(action: {
        actionType: TakedownActionType;
        targetType: string;
        targetId: string | null;
        attemptNo: number;
    }): Promise<{ receiptRef: string | null }>;
}

/** 服务错误：携带 HTTP 状态码与稳定错误码。 */
export class TakedownClosureError extends Error {
    /** 未完成动作清单：仅 `TAKEDOWN_ACTIONS_INCOMPLETE` 使用。 */
    incompleteActions?: TakedownAction[];

    constructor(message: string, readonly statusCode = 400, readonly code = 'INVALID_REQUEST') {
        super(message);
        this.name = 'TakedownClosureError';
    }
}

/** 冻结记录视图。 */
export interface FreezeRecord {
    id: string;
    scopeType: string;
    scopeId: string;
    state: string;
    reasonCode: string;
    reason: string | null;
    takedownRequestId: string | null;
    frozenBy: string;
    frozenAt: string;
    releasedBy: string | null;
    releasedAt: string | null;
    releaseReason: string | null;
    /** 解冻后仍为 true：解除冻结不等于可以自动重新上线。 */
    restorationRequired: boolean;
    createdAt: string;
    updatedAt: string;
}

/** 逐项处置台账视图。 */
export interface TakedownAction {
    id: string;
    takedownRequestId: string;
    actionType: string;
    targetType: string;
    targetId: string | null;
    state: string;
    attemptNo: number;
    receiptRef: string | null;
    errorCode: string | null;
    errorMessage: string | null;
    startedAt: string | null;
    finishedAt: string | null;
    createdAt: string;
    updatedAt: string;
}

/** 工单视图（不含联系方式原文、凭据与完整分享链接）。 */
export interface TakedownRequestView {
    id: string;
    requestNo: string;
    origin: string;
    scopeType: string;
    scopeId: string;
    reasonCode: string;
    state: string;
    assignedTo: string | null;
    deadlineAt: string | null;
    createdAt: string;
    updatedAt: string;
    resolvedAt: string | null;
    /** 工单自带动作摘要（脱敏后）。 */
    actionSummaries: Array<Record<string, unknown>>;
    /** 证据脱敏摘要；不含联系方式原文、凭据与完整链接。 */
    evidenceSummary: Record<string, unknown> | null;
}

/** 闭环指标视图。 */
export interface TakedownMetricsView {
    takedownRequestId: string;
    acceptedAt: string;
    frozenAt: string | null;
    takedownCompletedAt: string | null;
    minutesToFreeze: number | null;
    minutesToTakedown: number | null;
    notificationRefs: unknown[];
    failureCodes: string[];
    /** 失败码频次（复盘用）。 */
    failureCodeCounts: Record<string, number>;
}

/** 工作台「投诉下架」列表项。 */
export interface TakedownClosureItem {
    requestId: string;
    requestNo: string;
    origin: string;
    scopeType: string;
    scopeId: string;
    reasonCode: string;
    state: string;
    assignedTo: string | null;
    deadlineAt: string | null;
    createdAt: string;
    updatedAt: string;
    resolvedAt: string | null;
    /** 逐项处置进度：按动作类型给出 succeeded/failed/unknown/skipped/pending 计数。 */
    actionProgress: Array<{
        actionType: string;
        succeeded: number;
        failed: number;
        unknown: number;
        skipped: number;
        pending: number;
    }>;
    /** 该范围当前的有效冻结状态；null 表示当前没有有效冻结（按范围关联，P0-01）。 */
    freezeState: string | null;
    freezeId: string | null;
    frozenAt: string | null;
    /** 本工单自己的有效冻结记录；null 表示本工单名下没有有效冻结。 */
    ownFreezeState: string | null;
    ownFreezeId: string | null;
    ownFrozenAt: string | null;
    /** 同一范围仍有效的投诉工单数（含本工单；已终结工单不计入）。 */
    activeComplaintCount: number;
    /** 受理 → 冻结时长（分钟）。 */
    minutesToFreeze: number | null;
    /** 受理 → 下架时长（分钟）。 */
    minutesToTakedown: number | null;
}

/** 单工单详情。 */
export interface TakedownClosureDetail {
    request: TakedownRequestView;
    actions: TakedownAction[];
    freezeRecords: FreezeRecord[];
    /** 该范围当前的有效冻结（同一范围可有多条有效冻结，每条归属自己的工单）。 */
    scopeFreeze: FreezeRecord | null;
    /** 同一范围仍有效的投诉工单数（含本工单；已终结工单不计入）。 */
    activeComplaintCount: number;
    metrics: TakedownMetricsView | null;
}

/* -------------------------------------------------------------------------- */
/* 纯函数：脱敏、动作推导、失败分类、恢复资格                                   */
/* -------------------------------------------------------------------------- */

/** 受限字段名：凭据、分享链接与提取码不得进入摘要、日志、错误消息与读模型。 */
const RESTRICTED_KEYS = new Set([
    'contact', 'contact_ciphertext', 'contacts', 'email', 'phone', 'telephone', 'mobile',
    'qq', 'wechat', 'telegram', 'user', 'username', 'nickname',
    'shareurl', 'share_url', 'sharelink', 'share_link', 'extractioncode', 'extraction_code',
    'password', 'passcode', 'pwd', 'secret', 'credential', 'credentials', 'cookie',
    'session', 'authorization', 'accesstoken', 'refreshtoken', 'apikey', 'privatekey',
]);

/** 分享链接形态：即使键名未命中也要按受限引用处理。 */
const SHARE_LINK_PATTERN = /(?:pan\.quark\.cn|pan\.baidu\.com|\/s\/[A-Za-z0-9_-]{6,})/i;

/** 递归脱敏：受限字段与分享链接只保留占位引用（总方案 §16.1）。 */
export function redactRestricted(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(item => redactRestricted(item));
    if (value && typeof value === 'object') {
        const source = value as Record<string, unknown>;
        const result: Record<string, unknown> = {};
        for (const [key, item] of Object.entries(source)) {
            if (RESTRICTED_KEYS.has(key.toLowerCase())) {
                result[key] = '[restricted]';
            } else {
                result[key] = redactRestricted(item);
            }
        }
        return result;
    }
    if (typeof value === 'string' && SHARE_LINK_PATTERN.test(value)) return '[restricted-share-link]';
    return value;
}

/** 脱敏后的文本摘要：供错误消息与收据引用使用。 */
export function redactText(value: unknown, maxLength = 500): string {
    const raw = value instanceof Error ? value.message : typeof value === 'string' ? value : '';
    const redacted = redactRestricted(raw);
    const text = typeof redacted === 'string' ? redacted : String(redacted ?? '');
    return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

/**
 * 按投诉范围推导应生成的下架动作类型。
 *
 * 规则（总方案 §8.6 第 3 条）：
 * - 任何范围都先生成 `FREEZE`（冻结优先）；
 * - 有发布绑定时生成 `HIDE_HALO_ARTICLE`；绑定还有下载入口时生成 `WITHDRAW_HALO_SOURCE`
 *   与 `DISABLE_DOWNLOAD`（最后一个可用来源失效）；
 * - 有分享时生成 `REVOKE_SHARE`；有网盘副本时生成 `DELETE_PAN_COPY`；
 * - 有资产集时生成 `QUARANTINE_ASSET`；能判定公开预览时生成 `CLEAR_PUBLIC_PREVIEW`。
 */
export function deriveExpectedActionTypes(
    scopeType: string,
    hasBindings: boolean,
    hasShares: boolean,
    hasTargets: boolean,
    hasAssets: boolean,
    options: { hasSources?: boolean; hasPreview?: boolean } = {},
): TakedownActionType[] {
    const types: TakedownActionType[] = ['FREEZE'];
    if (hasBindings) {
        types.push('HIDE_HALO_ARTICLE');
        if (options.hasSources) types.push('WITHDRAW_HALO_SOURCE', 'DISABLE_DOWNLOAD');
    }
    if (hasShares) types.push('REVOKE_SHARE');
    if (hasTargets) types.push('DELETE_PAN_COPY');
    if (hasAssets) types.push('QUARANTINE_ASSET');
    if (options.hasPreview) types.push('CLEAR_PUBLIC_PREVIEW');
    void scopeType;
    return types;
}

/** 执行器失败的分类结果。 */
export interface ExecutorFailureClassification {
    /** `failed` 表示明确失败；`unknown` 表示结果不可信（不得计成功，也不得直接重发）。 */
    state: 'failed' | 'unknown';
    errorCode: string;
    errorMessage: string;
}

/** 表示结果未知的错误码：超时、连接中断等。 */
const UNKNOWN_ERROR_CODES = new Set([
    'ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED',
    'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'ENETRESET', 'EAI_AGAIN',
    'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_SOCKET',
    'TIMEOUT', 'TIMEOUT_UNKNOWN', 'CONNECTION_RESET', 'CONNECTION_INTERRUPTED',
]);

/** 表示结果未知的错误文本形态。 */
const UNKNOWN_ERROR_PATTERN = /(timeout|timed\s*out|超时|连接中断|连接重置|网络中断|socket hang up|connection reset|aborted)/i;

/**
 * 判定执行器失败是"明确失败"还是"结果未知"。
 *
 * 结果未知的信号：错误对象带 `unknown: true` 标记，或错误码/错误文本表示超时与连接中断。
 * 未知结果必须落 `state='unknown'`，既不算成功也不允许直接重发。
 */
export function classifyExecutorFailure(error: unknown): ExecutorFailureClassification {
    const source = (error && typeof error === 'object' ? error : {}) as Record<string, unknown>;
    const rawCode = typeof source.code === 'string' ? source.code : '';
    const code = rawCode.trim().toUpperCase().replace(/[^A-Z0-9_]/g, '').slice(0, 64) || 'EXECUTOR_ERROR';
    const message = redactText(error, 500);
    const markedUnknown = source.unknown === true;
    const unknownByCode = UNKNOWN_ERROR_CODES.has(code) || /TIMEOUT|TIMED_?OUT|CONNECTION|CONNECT|RESET|UNREACH|ABORT/.test(code);
    const unknownByMessage = UNKNOWN_ERROR_PATTERN.test(message);
    if (markedUnknown || unknownByCode || unknownByMessage) {
        return { state: 'unknown', errorCode: code, errorMessage: message };
    }
    return { state: 'failed', errorCode: code, errorMessage: message };
}

/** 重新上线资格判定输入。 */
export interface RestorableInput {
    /** 是否已显式解除冻结。 */
    released: boolean;
    /** 当前发布版本（绑定 `publish_revision`）。 */
    currentPublishRevision?: string | number | null;
    /** 拟重新上线的发布版本，必须严格高于当前版本。 */
    nextPublishRevision?: string | number | null;
}

/** 十进制版本字符串归一。 */
function toDecimalString(value: unknown, field: string): string {
    if (typeof value === 'number') {
        if (!Number.isSafeInteger(value) || value < 0) {
            throw new TakedownClosureError(`${field}无效`, 400, 'INVALID_INPUT');
        }
        return String(value);
    }
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (/^\d{1,19}$/.test(trimmed)) return trimmed;
    }
    throw new TakedownClosureError(`${field}无效`, 400, 'INVALID_INPUT');
}

/** 比较十进制版本：按整数比较，不做字典序比较。 */
function compareVersions(left: string | number, right: string | number): number {
    const a = BigInt(toDecimalString(left, '版本'));
    const b = BigInt(toDecimalString(right, '版本'));
    if (a === b) return 0;
    return a < b ? -1 : 1;
}

/**
 * 重新上线资格断言（总方案 §8.6 第 4 条）。
 *
 * 解除冻结**不等于**可以自动重新上线：`restoration_required` 保持 true，
 * 重新上线必须由更高 `publish_revision` 的显式发布动作完成。本函数只做资格判定，
 * 不代替发布动作；调用方应在提交发布意图前调用它。
 */
export function assertRestorable(input: RestorableInput): void {
    if (!input?.released) {
        throw new TakedownClosureError('尚未显式解除冻结，不能重新上线', 409, 'FREEZE_NOT_RELEASED');
    }
    const current = toDecimalString(input.currentPublishRevision ?? 0, '当前发布版本');
    const next = toDecimalString(input.nextPublishRevision ?? 0, '目标发布版本');
    if (compareVersions(next, current) <= 0) {
        throw new TakedownClosureError(
            '重新上线必须使用更高发布版本（解冻不等于可以自动重新上线）',
            409,
            'RESTORATION_REQUIRES_HIGHER_REVISION',
        );
    }
}

/* -------------------------------------------------------------------------- */
/* 通用工具                                                                    */
/* -------------------------------------------------------------------------- */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isPool(db: TakedownDb): db is Pool {
    // pg 的 PoolClient 也有 connect()，只能用 release() 区分：事务客户端有 release()，连接池没有。
    const candidate = db as unknown as { connect?: unknown; release?: unknown };
    return typeof candidate.connect === 'function' && typeof candidate.release !== 'function';
}

/** 传入连接池时由本函数开启事务；传入客户端时调用方持有事务。 */
async function withTransaction<Result>(
    db: TakedownDb,
    operation: (client: PoolClient) => Promise<Result>,
): Promise<Result> {
    if (isPool(db)) return transaction(db, operation);
    return operation(db as PoolClient);
}

function requireUuid(value: unknown, field: string): string {
    if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
        throw new TakedownClosureError(`${field}无效`, 400, 'INVALID_INPUT');
    }
    return value.toLowerCase();
}

function requireText(value: unknown, field: string, maxLength = 500): string {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
        throw new TakedownClosureError(`${field}无效`, 400, 'INVALID_INPUT');
    }
    return value.trim();
}

function optionalText(value: unknown, field: string, maxLength = 500): string | null {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string' || value.length > maxLength) {
        throw new TakedownClosureError(`${field}无效`, 400, 'INVALID_INPUT');
    }
    return value.trim();
}

function requireScopeType(value: unknown): TakedownScopeType {
    if (typeof value !== 'string' || !SCOPE_TYPES.includes(value as TakedownScopeType)) {
        throw new TakedownClosureError('投诉范围类型无效', 400, 'INVALID_INPUT');
    }
    return value as TakedownScopeType;
}

function requireActionType(value: unknown): TakedownActionType {
    if (typeof value !== 'string' || !ACTION_TYPES.includes(value as TakedownActionType)) {
        throw new TakedownClosureError('下架动作类型无效', 400, 'INVALID_INPUT');
    }
    return value as TakedownActionType;
}

/** 分页上限：工作台读模型不返回无界结果。 */
function resolveLimit(value: unknown, fallback = 20): number {
    if (value === undefined || value === null) return fallback;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 100) {
        throw new TakedownClosureError('分页大小无效（1～100）', 400, 'INVALID_INPUT');
    }
    return value;
}

function resolveOffset(value: unknown): number {
    if (value === undefined || value === null) return 0;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        throw new TakedownClosureError('分页偏移无效', 400, 'INVALID_INPUT');
    }
    return value;
}

function toJsonObject(value: unknown): Record<string, unknown> {
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
    return {};
}

function toIso(value: Date | string | null | undefined): string | null {
    if (!value) return null;
    if (value instanceof Date) return value.toISOString();
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

/* -------------------------------------------------------------------------- */
/* 行类型与映射                                                                */
/* -------------------------------------------------------------------------- */

type FreezeRow = {
    id: string;
    scope_type: string;
    scope_id: string;
    state: string;
    reason_code: string;
    reason: string | null;
    takedown_request_id: string | null;
    frozen_by: string;
    frozen_at: Date;
    released_by: string | null;
    released_at: Date | null;
    release_reason: string | null;
    restoration_required: boolean;
    created_at: Date;
    updated_at: Date;
};

type ActionRow = {
    id: string;
    takedown_request_id: string;
    action_type: string;
    target_type: string;
    target_id: string | null;
    state: string;
    attempt_no: number;
    receipt_ref: string | null;
    error_code: string | null;
    error_message: string | null;
    started_at: Date | null;
    finished_at: Date | null;
    created_at: Date;
    updated_at: Date;
};

type RequestRow = {
    id: string;
    request_no: string;
    origin: string;
    scope_type: string;
    scope_id: string;
    reason_code: string;
    evidence: unknown;
    state: string;
    actions: unknown;
    assigned_to: string | null;
    deadline_at: Date | null;
    created_at: Date;
    updated_at: Date;
    resolved_at: Date | null;
};

type MetricsRow = {
    takedown_request_id: string;
    accepted_at: Date;
    frozen_at: Date | null;
    takedown_completed_at: Date | null;
    minutes_to_freeze: number | null;
    minutes_to_takedown: number | null;
    notification_refs: unknown;
    failure_codes: unknown;
};

const FREEZE_COLUMNS = `id, scope_type, scope_id, state, reason_code, reason, takedown_request_id,
    frozen_by, frozen_at, released_by, released_at, release_reason, restoration_required, created_at, updated_at`;

const ACTION_COLUMNS = `id, takedown_request_id, action_type, target_type, target_id, state, attempt_no,
    receipt_ref, error_code, error_message, started_at, finished_at, created_at, updated_at`;

const REQUEST_COLUMNS = `id, request_no, origin, scope_type, scope_id, reason_code, evidence, state,
    actions, assigned_to, deadline_at, created_at, updated_at, resolved_at`;

const METRICS_COLUMNS = `takedown_request_id, accepted_at, frozen_at, takedown_completed_at,
    minutes_to_freeze, minutes_to_takedown, notification_refs, failure_codes`;

function toFreezeRecord(row: FreezeRow): FreezeRecord {
    return {
        id: row.id,
        scopeType: row.scope_type,
        scopeId: row.scope_id,
        state: row.state,
        reasonCode: row.reason_code,
        reason: row.reason,
        takedownRequestId: row.takedown_request_id,
        frozenBy: row.frozen_by,
        frozenAt: toIso(row.frozen_at) ?? '',
        releasedBy: row.released_by,
        releasedAt: toIso(row.released_at),
        releaseReason: row.release_reason,
        restorationRequired: row.restoration_required,
        createdAt: toIso(row.created_at) ?? '',
        updatedAt: toIso(row.updated_at) ?? '',
    };
}

function toAction(row: ActionRow): TakedownAction {
    return {
        id: row.id,
        takedownRequestId: row.takedown_request_id,
        actionType: row.action_type,
        targetType: row.target_type,
        targetId: row.target_id,
        state: row.state,
        attemptNo: Number(row.attempt_no),
        receiptRef: row.receipt_ref,
        errorCode: row.error_code,
        errorMessage: row.error_message,
        startedAt: toIso(row.started_at),
        finishedAt: toIso(row.finished_at),
        createdAt: toIso(row.created_at) ?? '',
        updatedAt: toIso(row.updated_at) ?? '',
    };
}

/**
 * 工单视图映射。
 *
 * 联系方式原文只保留在既有加密列 `contact_ciphertext`，本映射既不读取也不回显该列；
 * `evidence` 与 `actions` 一律经过脱敏，只保留摘要。
 */
function toRequestView(row: RequestRow): TakedownRequestView {
    const summaries = Array.isArray(row.actions)
        ? row.actions
            .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
            .map(item => redactRestricted(item) as Record<string, unknown>)
        : [];
    const evidence = redactRestricted(toJsonObject(row.evidence)) as Record<string, unknown>;
    return {
        id: row.id,
        requestNo: row.request_no,
        origin: row.origin,
        scopeType: row.scope_type,
        scopeId: row.scope_id,
        reasonCode: row.reason_code,
        state: row.state,
        assignedTo: row.assigned_to,
        deadlineAt: toIso(row.deadline_at),
        createdAt: toIso(row.created_at) ?? '',
        updatedAt: toIso(row.updated_at) ?? '',
        resolvedAt: toIso(row.resolved_at),
        actionSummaries: summaries,
        evidenceSummary: Object.keys(evidence).length ? evidence : null,
    };
}

function toMetricsView(row: MetricsRow, failureCodeCounts: Record<string, number> = {}): TakedownMetricsView {
    const refs = Array.isArray(row.notification_refs) ? row.notification_refs : [];
    const codes = Array.isArray(row.failure_codes)
        ? row.failure_codes.filter((item): item is string => typeof item === 'string')
        : [];
    return {
        takedownRequestId: row.takedown_request_id,
        acceptedAt: toIso(row.accepted_at) ?? '',
        frozenAt: toIso(row.frozen_at),
        takedownCompletedAt: toIso(row.takedown_completed_at),
        minutesToFreeze: row.minutes_to_freeze === null ? null : Number(row.minutes_to_freeze),
        minutesToTakedown: row.minutes_to_takedown === null ? null : Number(row.minutes_to_takedown),
        notificationRefs: refs,
        failureCodes: codes,
        failureCodeCounts,
    };
}

/* -------------------------------------------------------------------------- */
/* 审计                                                                        */
/* -------------------------------------------------------------------------- */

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
            JSON.stringify(redactRestricted(entry.before ?? null)), JSON.stringify(redactRestricted(entry.after ?? null)),
            entry.reason],
    );
}

function actorTypeOf(actor: string | null | undefined): 'operator' | 'rule' | 'ai' | 'system' {
    return actor ? 'operator' : 'system';
}

/* -------------------------------------------------------------------------- */
/* 范围解析                                                                    */
/* -------------------------------------------------------------------------- */

/** 图片范围解析结果。 */
interface ImageScope {
    /** 需要撤销的使用关系（image_usage 只有一条）。 */
    usageIds: string[];
    /** 涉及的物理图片。 */
    blobId: string;
    /** 使用关系所属来源（image_blob 为 null）。 */
    sourceId: string | null;
}

/**
 * 单分享投诉范围（P0-05 最小影响范围）。
 *
 * 投诉只针对一个分享时，影响面必须收敛到这一个分享：
 * 同一候选下的其它分享、其它网盘副本、成品资产集、公开预览与发布绑定都不在影响面内。
 */
interface ShareScope {
    /** 被投诉的自有分享（`resource_cloud_shares`）行 ID。 */
    cloudShareId: string | null;
    /** 被投诉的分发分享链接（`resource_share_links`）行 ID。 */
    shareLinkId: string | null;
    /** 被投诉分享所依附的分发目标（仅用于审计，不产生副本删除动作）。 */
    distributionTargetId: string | null;
}

/** 投诉范围解析结果。 */
interface ScopeContext {
    scopeType: TakedownScopeType;
    scopeId: string;
    /** 关联主档；无法解析时为 null。 */
    masterId: string | null;
    /** 关联候选。 */
    candidateIds: string[];
    /** 关联发布绑定。 */
    bindingIds: string[];
    /** 图片范围（image_usage / image_blob）；其它范围为 null。 */
    imageScope: ImageScope | null;
    /** 单分享范围（scopeType = 'share'）；其它范围为 null。 */
    shareScope: ShareScope | null;
    /** 范围是否解析到了主档或候选。 */
    resolved: boolean;
}

async function resolveMasterId(
    client: PoolClient,
    scopeType: TakedownScopeType,
    scopeId: string,
): Promise<string | null> {
    if (scopeType === 'master') {
        const masters = await client.query<{ id: string }>('SELECT id FROM resource_masters WHERE id = $1', [scopeId]);
        return masters.rows[0]?.id ?? null;
    }
    if (scopeType === 'edition') {
        const editions = await client.query<{ master_id: string }>(
            'SELECT master_id FROM resource_editions WHERE id = $1', [scopeId]);
        return editions.rows[0]?.master_id ?? null;
    }
    if (scopeType === 'publication') {
        const bindings = await client.query<{ master_id: string }>(
            `SELECT master_id FROM ${BINDING_TABLE} WHERE id = $1`, [scopeId]);
        return bindings.rows[0]?.master_id ?? null;
    }
    if (scopeType === 'candidate') {
        const bindings = await client.query<{ master_id: string }>(
            `SELECT master_id FROM resource_master_bindings
             WHERE candidate_id = $1 AND state <> 'rejected'
             ORDER BY CASE state WHEN 'active' THEN 0 ELSE 1 END, updated_at DESC LIMIT 1`, [scopeId]);
        if (bindings.rows[0]) return bindings.rows[0].master_id;
        const publication = await client.query<{ master_id: string }>(
            `SELECT master_id FROM ${BINDING_TABLE} WHERE candidate_id = $1 LIMIT 1`, [scopeId]);
        return publication.rows[0]?.master_id ?? null;
    }
    if (scopeType === 'asset_set') {
        const sets = await client.query<{ candidate_id: string }>(
            'SELECT candidate_id FROM resource_asset_sets WHERE id = $1', [scopeId]);
        const candidateId = sets.rows[0]?.candidate_id;
        if (!candidateId) return null;
        return resolveMasterId(client, 'candidate', candidateId);
    }
    if (scopeType === 'share') {
        const cloud = await client.query<{ candidate_id: string }>(
            'SELECT candidate_id FROM resource_cloud_shares WHERE id = $1', [scopeId]);
        if (cloud.rows[0]) return resolveMasterId(client, 'candidate', cloud.rows[0].candidate_id);
        const links = await client.query<{ candidate_id: string }>(
            `SELECT plan.candidate_id FROM resource_share_links link
             JOIN resource_distribution_targets target ON target.id = link.target_id
             JOIN resource_distribution_plans plan ON plan.id = target.plan_id
             WHERE link.id = $1`, [scopeId]);
        if (links.rows[0]) return resolveMasterId(client, 'candidate', links.rows[0].candidate_id);
        return null;
    }
    if (scopeType === 'source') {
        const candidates = await client.query<{ id: string }>(
            'SELECT id FROM resource_candidates WHERE source_id = $1 ORDER BY created_at LIMIT 1', [scopeId]);
        if (candidates.rows[0]) return resolveMasterId(client, 'candidate', candidates.rows[0].id);
        return null;
    }
    if (scopeType === 'image_usage') {
        // 图片使用关系 → 候选 → 主档：只用于审计关联，不扩大冻结影响面。
        const usages = await client.query<{ candidate_id: string | null }>(
            'SELECT candidate_id FROM resource_image_usages WHERE id = $1', [scopeId]);
        const candidateId = usages.rows[0]?.candidate_id;
        if (!candidateId) return null;
        return resolveMasterId(client, 'candidate', candidateId);
    }
    // image_blob：物理图片可能被多个来源/候选共用，无法唯一归属主档。
    return null;
}

/**
 * 解析投诉范围涉及的候选。
 *
 * 范围类型必须严格决定影响面，**不得一律爬到主档后全量扩张**：
 * - `master`：聚合范围，涵盖该主档下的全部候选；
 * - `edition`：只涵盖该发行版本自身绑定的候选，不含同一主档的其它发行版本；
 * - `publication`：只涵盖该绑定对应的候选；
 * - `candidate` / `asset_set` / `source` / `share`：先解析到候选本身。
 */
async function resolveCandidateIds(
    client: PoolClient,
    scopeType: TakedownScopeType,
    scopeId: string,
    masterId: string | null,
): Promise<string[]> {
    const ids = new Set<string>();
    if (scopeType === 'candidate') {
        ids.add(scopeId);
    } else if (scopeType === 'asset_set') {
        const sets = await client.query<{ candidate_id: string }>(
            'SELECT candidate_id FROM resource_asset_sets WHERE id = $1', [scopeId]);
        if (sets.rows[0]) ids.add(sets.rows[0].candidate_id);
    } else if (scopeType === 'source') {
        const candidates = await client.query<{ id: string }>(
            'SELECT id FROM resource_candidates WHERE source_id = $1', [scopeId]);
        candidates.rows.forEach(row => ids.add(row.id));
    } else if (scopeType === 'share') {
        const cloud = await client.query<{ candidate_id: string }>(
            'SELECT candidate_id FROM resource_cloud_shares WHERE id = $1', [scopeId]);
        if (cloud.rows[0]) ids.add(cloud.rows[0].candidate_id);
        const links = await client.query<{ candidate_id: string }>(
            `SELECT plan.candidate_id FROM resource_share_links link
             JOIN resource_distribution_targets target ON target.id = link.target_id
             JOIN resource_distribution_plans plan ON plan.id = target.plan_id
             WHERE link.id = $1`, [scopeId]);
        if (links.rows[0]) ids.add(links.rows[0].candidate_id);
    } else if (scopeType === 'edition') {
        const bindings = await client.query<{ candidate_id: string }>(
            'SELECT DISTINCT candidate_id FROM resource_master_bindings WHERE edition_id = $1', [scopeId]);
        bindings.rows.forEach(row => ids.add(row.candidate_id));
    } else if (scopeType === 'publication') {
        const bindings = await client.query<{ candidate_id: string }>(
            `SELECT candidate_id FROM ${BINDING_TABLE} WHERE id = $1 AND candidate_id IS NOT NULL`, [scopeId]);
        if (bindings.rows[0]) ids.add(bindings.rows[0].candidate_id);
    }
    // 只有主档范围才是聚合范围，才把主档下全部候选纳入影响面。
    if (scopeType === 'master' && masterId) {
        const bindings = await client.query<{ candidate_id: string }>(
            `SELECT DISTINCT candidate_id FROM resource_master_bindings WHERE master_id = $1`, [masterId]);
        bindings.rows.forEach(row => ids.add(row.candidate_id));
        const publication = await client.query<{ candidate_id: string }>(
            `SELECT candidate_id FROM ${BINDING_TABLE} WHERE master_id = $1 AND candidate_id IS NOT NULL`, [masterId]);
        publication.rows.forEach(row => ids.add(row.candidate_id));
    }
    return [...ids];
}

/**
 * 解析投诉范围涉及的发布绑定。
 *
 * 与候选解析同粒度：
 * - `master`：该主档的全部绑定（跨站点）；
 * - `edition`：只取该发行版本实际发布过的绑定（`resource_publication_items.edition_id`），
 *   不得牵连同一主档的其它发行版本；
 * - `publication`：只取该绑定本身；
 * - 其余范围：取对应候选的绑定。
 */
async function resolveBindingIds(
    client: PoolClient,
    scopeType: TakedownScopeType,
    scopeId: string,
    masterId: string | null,
    candidateIds: string[],
): Promise<string[]> {
    const ids = new Set<string>();
    if (scopeType === 'publication') {
        ids.add(scopeId);
        return [...ids];
    }
    if (scopeType === 'edition') {
        const items = await client.query<{ binding_id: string }>(
            'SELECT DISTINCT binding_id FROM resource_publication_items WHERE edition_id = $1', [scopeId]);
        items.rows.forEach(row => ids.add(row.binding_id));
        return [...ids];
    }
    if (scopeType === 'master' && masterId) {
        const bindings = await client.query<{ id: string }>(
            `SELECT id FROM ${BINDING_TABLE} WHERE master_id = $1`, [masterId]);
        bindings.rows.forEach(row => ids.add(row.id));
        return [...ids];
    }
    if (scopeType === 'share') {
        // P0-05 最小影响范围：单分享投诉不牵连 Halo 发布绑定。
        // 下架一个分享不等于下架整篇文章或关闭整站下载入口——那是候选级 / 主档级投诉的范围。
        return [];
    }
    if (candidateIds.length) {
        const bindings = await client.query<{ id: string }>(
            `SELECT id FROM ${BINDING_TABLE} WHERE candidate_id = ANY($1::uuid[])`, [candidateIds]);
        bindings.rows.forEach(row => ids.add(row.id));
    }
    return [...ids];
}

async function resolveScope(
    client: PoolClient,
    scopeType: TakedownScopeType,
    scopeId: string,
): Promise<ScopeContext> {
    const masterId = await resolveMasterId(client, scopeType, scopeId);
    const candidateIds = await resolveCandidateIds(client, scopeType, scopeId, masterId);
    const bindingIds = await resolveBindingIds(client, scopeType, scopeId, masterId, candidateIds);
    const imageScope = await resolveImageScope(client, scopeType, scopeId);
    const shareScope = await resolveShareScope(client, scopeType, scopeId);
    return {
        scopeType,
        scopeId,
        masterId,
        candidateIds,
        bindingIds,
        imageScope,
        shareScope,
        // 图片范围（image_usage / image_blob）只冻结图片使用关系本身：
        // 既不展开到候选与发布绑定，也不牵连同一 blob 在其它来源的使用关系。
        resolved: Boolean(masterId) || candidateIds.length > 0 || imageScope !== null,
    };
}

/**
 * 解析单分享范围（P0-05 最小影响范围）。
 *
 * 投诉范围既可能指向一条自有分享（`resource_cloud_shares`），
 * 也可能指向一条分发分享链接（`resource_share_links`）。
 * 解析结果只用于把影响面收敛到这一个分享，不做任何扩张。
 */
async function resolveShareScope(
    client: PoolClient,
    scopeType: TakedownScopeType,
    scopeId: string,
): Promise<ShareScope | null> {
    if (scopeType !== 'share') return null;
    const cloud = await client.query<{ id: string }>(
        'SELECT id FROM resource_cloud_shares WHERE id = $1', [scopeId]);
    if (cloud.rows[0]) {
        return { cloudShareId: String(cloud.rows[0].id), shareLinkId: null, distributionTargetId: null };
    }
    const link = await client.query<{ id: string; target_id: string }>(
        'SELECT id, target_id FROM resource_share_links WHERE id = $1', [scopeId]);
    if (link.rows[0]) {
        return {
            cloudShareId: null,
            shareLinkId: String(link.rows[0].id),
            distributionTargetId: String(link.rows[0].target_id),
        };
    }
    return { cloudShareId: null, shareLinkId: null, distributionTargetId: null };
}

/**
 * 解析图片范围。
 *
 * - `image_usage`：一条使用关系（来源/候选/授权范围各自独立）；
 * - `image_blob`：一份物理图片（可能被多个来源共用）。
 */
async function resolveImageScope(
    client: PoolClient,
    scopeType: TakedownScopeType,
    scopeId: string,
): Promise<ImageScope | null> {
    if (scopeType === 'image_usage') {
        const usages = await client.query<{ id: string; image_id: string; source_id: string | null }>(
            'SELECT id, image_id, source_id FROM resource_image_usages WHERE id = $1', [scopeId]);
        const usage = usages.rows[0];
        if (!usage) return null;
        return { usageIds: [usage.id], blobId: usage.image_id, sourceId: usage.source_id };
    }
    if (scopeType === 'image_blob') {
        const blobs = await client.query<{ id: string }>(
            'SELECT id FROM resource_image_blobs WHERE id = $1', [scopeId]);
        if (!blobs.rows[0]) return null;
        return { usageIds: [], blobId: blobs.rows[0].id, sourceId: null };
    }
    return null;
}

/** 读取某范围内当前有效的发布绑定（用于解冻时还原）。 */
async function loadBindings(client: PoolClient, bindingIds: string[]): Promise<Array<{
    id: string;
    state: string;
    applied_revision: string;
    manual_unpublished_at: Date | null;
    frozen_at: Date | null;
}>> {
    if (!bindingIds.length) return [];
    const result = await client.query<{
        id: string;
        state: string;
        applied_revision: string;
        manual_unpublished_at: Date | null;
        frozen_at: Date | null;
    }>(
        `SELECT id, state, applied_revision, manual_unpublished_at, frozen_at
         FROM ${BINDING_TABLE} WHERE id = ANY($1::uuid[])`, [bindingIds]);
    return result.rows;
}

/* -------------------------------------------------------------------------- */
/* 工单创建                                                                    */
/* -------------------------------------------------------------------------- */

/** 投诉来源（与 `resource_takedown_requests.origin` 的 CHECK 一致）。 */
export type TakedownOrigin = 'rights_holder' | 'operator' | 'platform';

const ORIGINS: readonly TakedownOrigin[] = ['rights_holder', 'operator', 'platform'];

/** 创建下架工单的入参。 */
export interface CreateTakedownRequestInput {
    /** 投诉范围类型。 */
    scopeType: string;
    /** 投诉范围对象 ID。 */
    scopeId: string;
    /** 投诉来源。 */
    origin: string;
    /** 投诉原因码。 */
    reasonCode: string;
    /** 脱敏后的证据摘要：只接受 JSON 对象，服务层会再脱敏一次。 */
    evidence?: Record<string, unknown> | null;
    /** 受理人。 */
    assignedTo?: string | null;
    /** 处理时限。 */
    deadlineAt?: string | Date | null;
    /** 操作者：写入审计。 */
    actor: string;
    /** 关联请求 ID：写入审计。 */
    requestId?: string | null;
}

/** 创建结果：`created=false` 表示命中未关闭的同指纹工单（幂等复用）。 */
export interface CreateTakedownRequestResult {
    request: TakedownRequestView;
    created: boolean;
}

/** 证据摘要上限：避免把整段材料塞进工单行。 */
const MAX_EVIDENCE_LENGTH = 8_000;

function requireOrigin(value: unknown): TakedownOrigin {
    if (typeof value !== 'string' || !ORIGINS.includes(value as TakedownOrigin)) {
        throw new TakedownClosureError('投诉来源无效', 400, 'INVALID_INPUT');
    }
    return value as TakedownOrigin;
}

/**
 * 证据摘要：只接受 JSON 对象，长度有上限，并统一脱敏。
 *
 * 联系方式原文、凭据、完整分享链接与提取码由 `redactRestricted` 替换为占位符；
 * 本服务**不解密也不回显** `contact_ciphertext`，创建入口也从不写入该列。
 */
function requireEvidence(value: unknown): Record<string, unknown> {
    if (value === undefined || value === null) return {};
    if (typeof value !== 'object' || Array.isArray(value)) {
        throw new TakedownClosureError('证据必须是 JSON 对象', 400, 'INVALID_INPUT');
    }
    const redacted = redactRestricted(value) as Record<string, unknown>;
    if (JSON.stringify(redacted).length > MAX_EVIDENCE_LENGTH) {
        throw new TakedownClosureError('证据摘要过长', 400, 'INVALID_INPUT');
    }
    return redacted;
}

/** 处理时限：只接受可解析的时间。 */
function optionalTimestamp(value: unknown, field: string): Date | null {
    if (value === undefined || value === null || value === '') return null;
    if (value instanceof Date) {
        if (Number.isNaN(value.getTime())) throw new TakedownClosureError(`${field}无效`, 400, 'INVALID_INPUT');
        return value;
    }
    if (typeof value !== 'string') throw new TakedownClosureError(`${field}无效`, 400, 'INVALID_INPUT');
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) throw new TakedownClosureError(`${field}无效`, 400, 'INVALID_INPUT');
    return parsed;
}

/** PostgreSQL 唯一约束冲突（23505）。 */
function isUniqueViolation(error: unknown): boolean {
    return Boolean(error && typeof error === 'object' && (error as { code?: string }).code === '23505');
}

/**
 * 生成工单号：`TD-{数据库日期}-{随机后缀}`。
 *
 * 日期取数据库时钟（`clock_timestamp()`），随机后缀取数据库随机源，
 * 因此工单号跨实例可追溯且不依赖应用时钟。
 */
async function nextRequestNo(client: PoolClient): Promise<string> {
    const result = await client.query<{ request_no: string }>(
        `SELECT 'TD-' || to_char(clock_timestamp(), 'YYYYMMDD') || '-'
             || upper(substr(md5(random()::text || clock_timestamp()::text), 1, 8)) AS request_no`);
    return result.rows[0].request_no;
}

/**
 * 创建下架工单（生产写入入口）。
 *
 * 规则：
 * - 只接受表 CHECK 取值域内的 `scopeType` / `origin`，`scopeId` 必须是合法 UUID，`reasonCode` 非空；
 * - `contact_ciphertext` **从不写入**（联系方式只保留既有加密列，本服务不解密也不回显）；
 * - `evidence` 只接受脱敏后的 JSON 对象；
 * - 同一 `scopeType + scopeId + reasonCode` 幂等：命中**未关闭**的同指纹工单时直接返回既有工单
 *   （`created=false`）；既有工单已终结（`taken_down` / `rejected` / `closed`）时按新周期建单；
 * - 工单号唯一：冲突时换一个随机后缀重试若干次。
 */
export async function createTakedownRequest(
    input: CreateTakedownRequestInput,
    db: TakedownDb,
): Promise<CreateTakedownRequestResult> {
    const scopeType = requireScopeType(input?.scopeType);
    const scopeId = requireUuid(input?.scopeId, '范围 ID');
    const origin = requireOrigin(input?.origin);
    const reasonCode = requireText(input?.reasonCode, '投诉原因码', 100);
    const evidence = requireEvidence(input?.evidence);
    const assignedTo = optionalText(input?.assignedTo, '受理人', 200);
    const deadlineAt = optionalTimestamp(input?.deadlineAt, '处理时限');
    const actor = requireText(input?.actor, '操作者', 200);
    const requestId = input?.requestId ? requireUuid(input.requestId, '请求 ID') : null;

    // 指纹：同范围 + 同原因视为同一次投诉；并发创建用事务级咨询锁串行化。
    const fingerprint = `${scopeType}|${scopeId}|${reasonCode}`;

    return withTransaction(db, async tx => {
        await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [fingerprint]);

        const existing = await tx.query<RequestRow>(
            `SELECT ${REQUEST_COLUMNS} FROM ${TAKEDOWN_TABLE}
             WHERE scope_type = $1 AND scope_id = $2 AND reason_code = $3
               AND state NOT IN ('taken_down', 'rejected', 'closed')
             ORDER BY created_at DESC LIMIT 1`,
            [scopeType, scopeId, reasonCode]);
        const current = existing.rows[0];
        if (current) {
            // 未关闭周期内同指纹复用既有工单：不重复建单，也不重复冻结。
            return { request: toRequestView(current), created: false };
        }

        let inserted: RequestRow | undefined;
        for (let attempt = 0; attempt < 5 && !inserted; attempt += 1) {
            const requestNo = await nextRequestNo(tx);
            try {
                const result = await tx.query<RequestRow>(
                    `INSERT INTO ${TAKEDOWN_TABLE}
                        (request_no, origin, scope_type, scope_id, reason_code, evidence, assigned_to, deadline_at, state)
                     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, 'open')
                     RETURNING ${REQUEST_COLUMNS}`,
                    [requestNo, origin, scopeType, scopeId, reasonCode, JSON.stringify(evidence),
                        assignedTo, deadlineAt]);
                inserted = result.rows[0];
            } catch (error) {
                if (!isUniqueViolation(error)) throw error;
                // 工单号撞车：换一个后缀重试。
            }
        }
        if (!inserted) {
            throw new TakedownClosureError('工单号生成冲突，请重试', 409, 'TAKEDOWN_REQUEST_NO_CONFLICT');
        }

        // 受理即记账：闭环指标行在受理时就建立，
        // 否则失败码与受理→冻结时长在「未核实即执行」的路径上无处落账。
        await tx.query(
            `INSERT INTO ${METRICS_TABLE} (takedown_request_id, accepted_at)
             VALUES ($1, now()) ON CONFLICT (takedown_request_id) DO NOTHING`,
            [inserted.id]);

        await appendAudit(tx, {
            entityType: 'resource_takedown_request',
            entityId: inserted.id,
            action: 'create_takedown_request',
            actorType: actorTypeOf(actor),
            actorId: actor,
            requestId: requestId ?? inserted.id,
            before: null,
            after: {
                requestNo: inserted.request_no,
                origin: inserted.origin,
                scopeType: inserted.scope_type,
                scopeId: inserted.scope_id,
                reasonCode: inserted.reason_code,
                state: inserted.state,
                assignedTo: inserted.assigned_to,
                deadlineAt: toIso(inserted.deadline_at),
            },
            reason: inserted.reason_code,
        });

        return { request: toRequestView(inserted), created: true };
    });
}

/* -------------------------------------------------------------------------- */
/* 冻结                                                                        */
/* -------------------------------------------------------------------------- */

/** 冻结结果。 */
interface FreezeOutcome {
    record: FreezeRecord;
    /** 是否新建了冻结记录（false 表示幂等命中既有有效冻结）。 */
    created: boolean;
    /** 本次（或此前）受影响的发布绑定。 */
    bindingIds: string[];
}

/**
 * 查找本次冻结可复用的有效冻结行。
 *
 * - **工单归属的冻结**：同一工单在同一范围内至多一条有效冻结行，重复核实幂等复用；
 * - **独立冻结（无工单）**：优先复用无工单归属的冻结行，其次复用该范围已有的任意
 *   有效冻结行（保持「同一范围重复冻结幂等返回原记录」的既有语义）。
 *
 * 注意：**不同工单不再复用同一行**。同一范围可以同时存在多条有效冻结，每条各自归属
 * 自己的工单——驳回其中一条投诉不得连带解除其它投诉仍然依赖的冻结事实（P0-01）。
 */
async function findReusableFreeze(
    client: PoolClient,
    input: { scopeType: TakedownScopeType; scopeId: string; takedownRequestId: string | null },
): Promise<FreezeRow | undefined> {
    if (input.takedownRequestId) {
        const owned = await client.query<FreezeRow>(
            `SELECT ${FREEZE_COLUMNS} FROM ${FREEZE_TABLE}
             WHERE scope_type = $1 AND scope_id = $2 AND state = 'frozen' AND takedown_request_id = $3
             FOR UPDATE`,
            [input.scopeType, input.scopeId, input.takedownRequestId]);
        return owned.rows[0];
    }
    const standalone = await client.query<FreezeRow>(
        `SELECT ${FREEZE_COLUMNS} FROM ${FREEZE_TABLE}
         WHERE scope_type = $1 AND scope_id = $2 AND state = 'frozen' AND takedown_request_id IS NULL
         FOR UPDATE`,
        [input.scopeType, input.scopeId]);
    if (standalone.rows[0]) return standalone.rows[0];
    const any = await client.query<FreezeRow>(
        `SELECT ${FREEZE_COLUMNS} FROM ${FREEZE_TABLE}
         WHERE scope_type = $1 AND scope_id = $2 AND state = 'frozen'
         ORDER BY frozen_at DESC LIMIT 1 FOR UPDATE`,
        [input.scopeType, input.scopeId]);
    return any.rows[0];
}

async function applyFreeze(
    client: PoolClient,
    input: {
        scopeType: TakedownScopeType;
        scopeId: string;
        reasonCode: string;
        reason: string | null;
        takedownRequestId: string | null;
        actor: string;
    },
): Promise<FreezeOutcome> {
    const current = await findReusableFreeze(client, input);

    const scope = await resolveScope(client, input.scopeType, input.scopeId);
    const bindings = await loadBindings(client, scope.bindingIds);
    const previousStates = bindings.map(row => ({ id: row.id, previousState: row.state }));

    let record: FreezeRow;
    let created = false;
    if (current) {
        record = current;
    } else {
        const inserted = await client.query<FreezeRow>(
            `INSERT INTO ${FREEZE_TABLE} (scope_type, scope_id, state, reason_code, reason,
                takedown_request_id, frozen_by, frozen_at, restoration_required)
             VALUES ($1, $2, 'frozen', $3, $4, $5, $6, now(), true)
             RETURNING ${FREEZE_COLUMNS}`,
            [input.scopeType, input.scopeId, input.reasonCode, input.reason,
                input.takedownRequestId, input.actor]);
        record = inserted.rows[0];
        created = true;
    }

    // 冻结优先于任何自动发布、重新分享或 AI 处理：相关发布绑定一律进入 frozen。
    if (bindings.length) {
        await client.query(
            `UPDATE ${BINDING_TABLE}
             SET frozen_at = COALESCE(frozen_at, now()),
                 frozen_reason = $2,
                 state = 'frozen',
                 updated_at = now()
             WHERE id = ANY($1::uuid[])`,
            [scope.bindingIds, input.reasonCode]);
    }

    // 图片范围：按 usage 撤销公开能力，绝不牵连同一 blob 在其它来源的使用关系。
    const imageOutcome = await applyImageFreeze(client, scope, {
        reasonCode: input.reasonCode,
        actor: input.actor,
    });

    await appendAudit(client, {
        entityType: 'resource_freeze_record',
        entityId: record.id,
        action: 'freeze_scope',
        actorType: actorTypeOf(input.actor),
        actorId: input.actor,
        requestId: input.takedownRequestId,
        before: { scopeType: input.scopeType, scopeId: input.scopeId, bindings: previousStates },
        after: {
            state: 'frozen',
            reasonCode: input.reasonCode,
            frozenAt: toIso(record.frozen_at),
            frozenBy: input.actor,
            takedownRequestId: input.takedownRequestId,
            bindingIds: scope.bindingIds,
            resolved: scope.resolved,
            images: imageOutcome,
        },
        reason: input.reason ?? input.reasonCode,
    });

    return { record: toFreezeRecord(record), created, bindingIds: scope.bindingIds };
}

/**
 * 图片范围冻结动作。
 *
 * - `image_usage`：该使用关系置为 `revoked`，并撤销它自己的公开预览；
 * - `image_blob`：物理图片置为 `quarantined`（不再允许新公开），
 *   并撤销该 blob 的公开预览；**其它来源的使用关系审核状态保持不变**。
 */
async function applyImageFreeze(
    client: PoolClient,
    scope: ScopeContext,
    input: { reasonCode: string; actor: string },
): Promise<{ revokedUsages: number; revokedPreviews: number; quarantinedBlobs: number }> {
    const imageScope = scope.imageScope;
    if (!imageScope) return { revokedUsages: 0, revokedPreviews: 0, quarantinedBlobs: 0 };

    let revokedUsages = 0;
    let quarantinedBlobs = 0;
    if (scope.scopeType === 'image_usage' && imageScope.usageIds.length) {
        const updated = await client.query(
            `UPDATE resource_image_usages
                SET review_state = 'revoked', updated_at = now()
              WHERE id = ANY($1::uuid[]) AND review_state <> 'revoked'`,
            [imageScope.usageIds]);
        revokedUsages = updated.rowCount ?? 0;
    }
    if (scope.scopeType === 'image_blob' && imageScope.blobId) {
        const updated = await client.query(
            `UPDATE resource_image_blobs SET state = 'quarantined', updated_at = now() WHERE id = $1::uuid`,
            [imageScope.blobId]);
        quarantinedBlobs = updated.rowCount ?? 0;
    }

    const previews = scope.scopeType === 'image_usage' && imageScope.usageIds.length
        ? await client.query(
            `UPDATE resource_image_public_previews
                SET state = 'revoked',
                    authorized = false,
                    revoked_at = now(),
                    revoked_by = $2,
                    revocation_reason = $3,
                    updated_at = now()
              WHERE state <> 'revoked' AND usage_id = ANY($1::uuid[])
              RETURNING id`,
            [imageScope.usageIds, input.actor, input.reasonCode])
        : scope.scopeType === 'image_blob' && imageScope.blobId
            ? await client.query(
                `UPDATE resource_image_public_previews
                    SET state = 'revoked',
                        authorized = false,
                        revoked_at = now(),
                        revoked_by = $2,
                        revocation_reason = $3,
                        updated_at = now()
                  WHERE state <> 'revoked' AND image_id = $1::uuid
                  RETURNING id`,
                [imageScope.blobId, input.actor, input.reasonCode])
            : { rowCount: 0 };
    return { revokedUsages, revokedPreviews: previews.rowCount ?? 0, quarantinedBlobs };
}

/** 独立冻结入口的输入。 */
export interface FreezeScopeInput {
    scopeType: string;
    scopeId: string;
    reasonCode: string;
    reason?: string | null;
    takedownRequestId?: string | null;
}

/**
 * 独立冻结（无工单时也可冻结）。
 *
 * 规则与工单核实一致：同一范围已有有效冻结时幂等返回原记录（不重复冻结）；
 * 相关发布绑定同步进入 `frozen`。
 *
 * 注意：投诉工单各自的冻结行互不复用——同一范围可以同时存在多条有效冻结，
 * 每条归属自己的工单（P0-01）。
 */
export async function freezeScope(
    input: FreezeScopeInput,
    db: TakedownDb,
    context: { actor?: string | null } = {},
): Promise<FreezeRecord> {
    const scopeType = requireScopeType(input?.scopeType);
    const scopeId = requireUuid(input?.scopeId, '范围 ID');
    const reasonCode = requireText(input?.reasonCode, '冻结原因码', 100);
    const reason = optionalText(input?.reason, '冻结说明', 1000);
    const takedownRequestId = input?.takedownRequestId
        ? requireUuid(input.takedownRequestId, '下架工单 ID')
        : null;
    const actor = optionalText(context?.actor, '操作者', 200) ?? 'system';
    return withTransaction(db, async tx => {
        const outcome = await applyFreeze(tx, {
            scopeType, scopeId, reasonCode, reason, takedownRequestId, actor,
        });
        return outcome.record;
    });
}

/* -------------------------------------------------------------------------- */
/* 核实工单                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 核实投诉工单并冻结范围内对象。
 *
 * 步骤：
 * 1. 工单不存在 → 404 `TAKEDOWN_NOT_FOUND`；已终结 → 409 `TAKEDOWN_NOT_OPEN`；
 * 2. 冻结范围内对象，工单置 `frozen`；
 * 3. 相关发布绑定同步 `frozen`（冻结优先于任何自动发布、重新分享或 AI 处理）；
 * 4. 写冻结记录（同一工单已有有效冻结时幂等返回原记录；不同工单各自一条冻结行）；
 * 5. 更新闭环指标（受理 → 冻结时长）；
 * 6. 写审计。
 */
export async function verifyTakedownRequest(
    requestId: string,
    db: TakedownDb,
    context: { actor?: string | null; note?: string | null } = {},
): Promise<{ request: TakedownRequestView; freeze: FreezeRecord; actions: TakedownAction[] }> {
    const id = requireUuid(requestId, '下架工单 ID');
    const actor = optionalText(context?.actor, '操作者', 200) ?? 'system';
    const note = optionalText(context?.note, '核实说明', 1000);

    return withTransaction(db, async tx => {
        const locked = await tx.query<RequestRow>(
            `SELECT ${REQUEST_COLUMNS} FROM ${TAKEDOWN_TABLE} WHERE id = $1 FOR UPDATE`, [id]);
        const row = locked.rows[0];
        if (!row) throw new TakedownClosureError('下架工单不存在', 404, 'TAKEDOWN_NOT_FOUND');
        if (row.state === 'closed' || row.state === 'rejected') {
            throw new TakedownClosureError('下架工单已终结，不能再次核实', 409, 'TAKEDOWN_NOT_OPEN');
        }

        const outcome = await applyFreeze(tx, {
            scopeType: requireScopeType(row.scope_type),
            scopeId: row.scope_id,
            reasonCode: row.reason_code,
            reason: note,
            takedownRequestId: row.id,
            actor,
        });

        const summary = {
            type: 'FREEZE',
            scopeType: row.scope_type,
            scopeId: row.scope_id,
            reasonCode: row.reason_code,
            freezeRecordId: outcome.record.id,
            frozenAt: outcome.record.frozenAt,
            frozenBy: actor,
            affectedBindings: outcome.bindingIds.length,
        };
        await tx.query(
            `UPDATE ${TAKEDOWN_TABLE}
             SET state = 'frozen', updated_at = now(), actions = actions || $2::jsonb
             WHERE id = $1`,
            [row.id, JSON.stringify([summary])]);

        // 指标：受理时间取工单创建时间，冻结时长按分钟计且不得为负。
        await tx.query(
            `INSERT INTO ${METRICS_TABLE} (takedown_request_id, accepted_at, frozen_at, minutes_to_freeze)
             VALUES ($1, $2, now(), GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - $2::timestamptz)) / 60)::int))
             ON CONFLICT (takedown_request_id) DO UPDATE
             SET frozen_at = COALESCE(${METRICS_TABLE}.frozen_at, EXCLUDED.frozen_at),
                 minutes_to_freeze = COALESCE(${METRICS_TABLE}.minutes_to_freeze, EXCLUDED.minutes_to_freeze),
                 updated_at = now()`,
            [row.id, row.created_at]);

        await appendAudit(tx, {
            entityType: 'resource_takedown_request',
            entityId: row.id,
            action: 'verify_and_freeze',
            actorType: actorTypeOf(actor),
            actorId: actor,
            requestId: row.id,
            before: { state: row.state, scopeType: row.scope_type, scopeId: row.scope_id },
            after: {
                state: 'frozen',
                freezeRecordId: outcome.record.id,
                frozenAt: outcome.record.frozenAt,
                affectedBindings: outcome.bindingIds.length,
                note: note ?? null,
            },
            reason: note ?? row.reason_code,
        });

        const refreshed = await tx.query<RequestRow>(
            `SELECT ${REQUEST_COLUMNS} FROM ${TAKEDOWN_TABLE} WHERE id = $1`, [row.id]);
        const actions = await tx.query<ActionRow>(
            `SELECT ${ACTION_COLUMNS} FROM ${ACTION_TABLE} WHERE takedown_request_id = $1 ORDER BY created_at, action_type`,
            [row.id]);
        return {
            request: toRequestView(refreshed.rows[0]),
            freeze: outcome.record,
            actions: actions.rows.map(toAction),
        };
    });
}

/* -------------------------------------------------------------------------- */
/* 冻结记录查询                                                                */
/* -------------------------------------------------------------------------- */

/** 冻结记录列表筛选条件。 */
export interface FreezeRecordFilters {
    state?: string | null;
    scopeType?: string | null;
    scopeId?: string | null;
    takedownRequestId?: string | null;
    limit?: number | null;
    offset?: number | null;
}

export async function listFreezeRecords(filters: FreezeRecordFilters, db: TakedownDb): Promise<FreezeRecord[]> {
    const limit = resolveLimit(filters?.limit, 50);
    const offset = resolveOffset(filters?.offset);
    const state = optionalText(filters?.state, '冻结状态', 40);
    const scopeType = optionalText(filters?.scopeType, '范围类型', 40);
    const scopeId = filters?.scopeId ? requireUuid(filters.scopeId, '范围 ID') : null;
    const requestId = filters?.takedownRequestId ? requireUuid(filters.takedownRequestId, '下架工单 ID') : null;
    const result = await db.query<FreezeRow>(
        `SELECT ${FREEZE_COLUMNS} FROM ${FREEZE_TABLE}
         WHERE ($1::text IS NULL OR state = $1)
           AND ($2::text IS NULL OR scope_type = $2)
           AND ($3::uuid IS NULL OR scope_id = $3)
           AND ($4::uuid IS NULL OR takedown_request_id = $4)
         ORDER BY frozen_at DESC, created_at DESC
         LIMIT $5 OFFSET $6`,
        [state, scopeType, scopeId, requestId, limit, offset]);
    return result.rows.map(toFreezeRecord);
}

export async function getFreezeRecord(id: string, db: TakedownDb): Promise<FreezeRecord> {
    const recordId = requireUuid(id, '冻结记录 ID');
    const result = await db.query<FreezeRow>(
        `SELECT ${FREEZE_COLUMNS} FROM ${FREEZE_TABLE} WHERE id = $1`, [recordId]);
    if (!result.rows[0]) throw new TakedownClosureError('冻结记录不存在', 404, 'FREEZE_NOT_FOUND');
    return toFreezeRecord(result.rows[0]);
}

/** 查找某范围内当前有效的冻结；没有则返回 null。 */
export async function findActiveFreeze(
    scopeType: string,
    scopeId: string,
    db: TakedownDb,
): Promise<FreezeRecord | null> {
    const type = requireScopeType(scopeType);
    const id = requireUuid(scopeId, '范围 ID');
    const result = await db.query<FreezeRow>(
        `SELECT ${FREEZE_COLUMNS} FROM ${FREEZE_TABLE}
         WHERE scope_type = $1 AND scope_id = $2 AND state = 'frozen' LIMIT 1`, [type, id]);
    return result.rows[0] ? toFreezeRecord(result.rows[0]) : null;
}

/* -------------------------------------------------------------------------- */
/* 解除冻结                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 显式解除冻结。
 *
 * 规则：
 * - 必须显式确认（`confirmed === true`）并给出原因，否则 409/400；
 * - 解除后 `restoration_required` 仍为 true：解除冻结**不等于**可以自动重新上线，
 *   重新上线必须由更高 `publish_revision` 的显式发布动作完成（`assertRestorable`）；
 * - 关联发布绑定解冻：清空 `frozen_at`/`frozen_reason`，
 *   状态优先还原为冻结前的状态，其次按"已应用版本 → active / 未应用 → pending"，
 *   存在手工下架记录时保持 `unpublished`（手工下架保护优先，总方案 §11.3）；
 * - 被其它有效冻结覆盖的绑定不得在此解冻。
 */
export async function releaseFreeze(
    id: string,
    db: TakedownDb,
    context: { actor?: string | null; reason: string; confirmed: boolean },
): Promise<FreezeRecord> {
    const recordId = requireUuid(id, '冻结记录 ID');
    const actor = optionalText(context?.actor, '操作者', 200) ?? 'system';
    if (context?.confirmed !== true) {
        throw new TakedownClosureError('解除冻结必须显式确认', 409, 'FREEZE_RELEASE_NOT_CONFIRMED');
    }
    if (!context?.reason || !String(context.reason).trim()) {
        throw new TakedownClosureError('解除冻结必须填写原因', 400, 'FREEZE_RELEASE_REASON_REQUIRED');
    }
    const reason = requireText(context.reason, '解除冻结原因', 1000);
    return withTransaction(db, async tx => releaseFreezeInTx(tx, recordId, { actor, reason, confirmed: true }));
}

async function releaseFreezeInTx(
    client: PoolClient,
    recordId: string,
    context: { actor: string; reason: string; confirmed: boolean },
): Promise<FreezeRecord> {
    const locked = await client.query<FreezeRow>(
        `SELECT ${FREEZE_COLUMNS} FROM ${FREEZE_TABLE} WHERE id = $1 FOR UPDATE`, [recordId]);
    const record = locked.rows[0];
    if (!record) throw new TakedownClosureError('冻结记录不存在', 404, 'FREEZE_NOT_FOUND');
    if (record.state === 'released') return toFreezeRecord(record);
    if (context.confirmed !== true) {
        throw new TakedownClosureError('解除冻结必须显式确认', 409, 'FREEZE_RELEASE_NOT_CONFIRMED');
    }
    if (!context.reason || !context.reason.trim()) {
        throw new TakedownClosureError('解除冻结必须填写原因', 400, 'FREEZE_RELEASE_REASON_REQUIRED');
    }
    const reason = requireText(context.reason, '解除冻结原因', 1000);

    const scopeType = requireScopeType(record.scope_type);
    const scope = await resolveScope(client, scopeType, record.scope_id);

    // 其它有效冻结覆盖的绑定不得在此解冻。
    const others = await client.query<{ id: string; scope_type: string; scope_id: string }>(
        `SELECT id, scope_type, scope_id FROM ${FREEZE_TABLE} WHERE state = 'frozen' AND id <> $1`, [recordId]);
    const covered = new Set<string>();
    for (const other of others.rows) {
        const otherScope = await resolveScope(client, requireScopeType(other.scope_type), other.scope_id);
        otherScope.bindingIds.forEach(bindingId => covered.add(bindingId));
    }

    const bindings = await loadBindings(client, scope.bindingIds);
    const previousStates = await loadPreviousBindingStates(client, record.id);
    const restored: Array<{ id: string; state: string }> = [];
    for (const binding of bindings) {
        if (covered.has(binding.id)) continue;
        if (!binding.frozen_at) continue;
        const previous = previousStates.get(binding.id);
        const nextState = previous && previous !== 'frozen'
            ? previous
            : binding.manual_unpublished_at
                ? 'unpublished'
                : Number(binding.applied_revision) > 0 ? 'active' : 'pending';
        await client.query(
            `UPDATE ${BINDING_TABLE}
             SET frozen_at = NULL, frozen_reason = NULL, state = $2, updated_at = now()
             WHERE id = $1`,
            [binding.id, nextState]);
        restored.push({ id: binding.id, state: nextState });
    }

    const updated = await client.query<FreezeRow>(
        `UPDATE ${FREEZE_TABLE}
         SET state = 'released', released_by = $2, released_at = now(), release_reason = $3, updated_at = now()
         WHERE id = $1 RETURNING ${FREEZE_COLUMNS}`,
        [recordId, context.actor, reason]);

    // P0-04 显式恢复协议：解冻时作废该范围内的旧排队任务。
    // 解冻不等于自动恢复——冻结期间（或冻结前）排队的任务不得在解冻后续跑。
    const invalidated = await invalidateQueuedWorkForScope(client, scope);

    await appendAudit(client, {
        entityType: 'resource_freeze_record',
        entityId: recordId,
        action: 'release_freeze',
        actorType: actorTypeOf(context.actor),
        actorId: context.actor,
        requestId: record.takedown_request_id,
        before: { state: 'frozen', frozenAt: toIso(record.frozen_at), frozenBy: record.frozen_by },
        after: {
            state: 'released',
            releasedBy: context.actor,
            releasedAt: toIso(updated.rows[0].released_at),
            restoredBindings: restored,
            restorationRequired: updated.rows[0].restoration_required,
            invalidatedQueuedWork: invalidated,
        },
        reason,
    });

    return toFreezeRecord(updated.rows[0]);
}

/**
 * P0-04：作废冻结范围内的旧排队任务。
 *
 * 解冻只解除「不得写入」的门禁，**不恢复**冻结前排队的任务：
 * - Halo 发布事件（`resource_halo_publish_outbox`）→ `dead`（终态，不可再领取）；
 * - 分发目标（`resource_distribution_targets`）→ `FAILED_FINAL`（终态，不自动续跑）；
 * - 对应的转存任务（`transfer_tasks`）→ `failed`；
 * - AI 任务（`resource_ai_jobs`）→ `superseded`（不再排队模型调用）。
 *
 * 重新上线必须由显式动作触发：更高 `publish_revision` 的发布意图（见 `assertRestorable`）。
 */
async function invalidateQueuedWorkForScope(
    client: PoolClient,
    scope: ScopeContext,
): Promise<{ publishEvents: number; distributionTargets: number; transferTasks: number; aiJobs: number }> {
    const candidateIds = scope.candidateIds ?? [];
    const bindingIds = scope.bindingIds ?? [];
    const summary = { publishEvents: 0, distributionTargets: 0, transferTasks: 0, aiJobs: 0 };
    if (!candidateIds.length && !bindingIds.length) return summary;

    // 1) Halo 发布事件：终态作废（解冻后不得被领取）。
    const outbox = await client.query(
        `UPDATE resource_halo_publish_outbox
            SET state = 'dead', lease_token = NULL, lease_expires_at = NULL,
                last_error_code = 'FROZEN_SUPERSEDED',
                last_error = 'Frozen content was released; explicit re-publish required',
                updated_at = now()
          WHERE state IN ('pending', 'failed', 'processing')
            AND (candidate_id = ANY($1::uuid[]) OR binding_id = ANY($2::uuid[]))`,
        [candidateIds, bindingIds]);
    summary.publishEvents = outbox.rowCount ?? 0;

    if (candidateIds.length) {
        // 2) 分发目标与其转存任务：终态作废（解冻后不得自动续跑分发）。
        const tasks = await client.query<{ id: string }>(
            `SELECT target.transfer_task_id AS id
               FROM resource_distribution_targets target
               JOIN resource_distribution_plans plan ON plan.id = target.plan_id
              WHERE plan.candidate_id = ANY($1::uuid[])
                AND target.state IN ('WAITING', 'FAILED_RETRYABLE')`, [candidateIds]);
        if (tasks.rows.length) {
            const transfer = await client.query(
                `UPDATE transfer_tasks
                    SET status = 'failed', error = 'Frozen content was released; explicit re-plan required',
                        retryable = false, lease_token = NULL, lease_expires_at = NULL, updated_at = now()
                  WHERE source_type = 'resource_distribution' AND id = ANY($1::text[])`,
                [tasks.rows.map(row => row.id)]);
            summary.transferTasks = transfer.rowCount ?? 0;
        }
        const targets = await client.query(
            `UPDATE resource_distribution_targets
                SET state = 'FAILED_FINAL', stage = COALESCE(stage, 'TRANSFERRING'),
                    last_error_code = 'FROZEN_SUPERSEDED',
                    last_error = 'Frozen content was released; explicit re-plan required', updated_at = now()
              WHERE state IN ('WAITING', 'FAILED_RETRYABLE')
                AND plan_id IN (SELECT id FROM resource_distribution_plans WHERE candidate_id = ANY($1::uuid[]))`,
            [candidateIds]);
        summary.distributionTargets = targets.rowCount ?? 0;

        // 3) AI 任务：不再排队模型调用（解冻后不得自动续跑）。
        // 表尚未落地（早期迁移集）时跳过：没有 AI 任务表就没有可作废的 AI 任务。
        const aiTable = await client.query<{ reg: string | null }>(
            "SELECT to_regclass('public.resource_ai_jobs') AS reg");
        if (aiTable.rows[0]?.reg) {
            const aiJobs = await client.query(
                `UPDATE resource_ai_jobs
                    SET status = 'superseded', error_code = 'FROZEN_SUPERSEDED',
                        error_detail = 'Frozen content was released; explicit re-run required', updated_at = now()
                  WHERE status IN ('queued', 'running') AND target_type = 'candidate'
                    AND target_id = ANY($1::uuid[])`, [candidateIds]);
            summary.aiJobs = aiJobs.rowCount ?? 0;
        }
    }
    return summary;
}

/**
 * P0-04 恢复协议台账读取：按冻结范围读权威事实（`resource_freeze_records`）。
 *
 * - `frozen`：该范围仍有 `state = 'frozen'` 的行 → 不得发起新的对外写入；
 * - `restorationRequired`：曾被冻结且已显式解除（`restoration_required = true`）
 *   → 重新上线必须由更高 `publish_revision` 的显式发布动作完成。
 *
 * 不采信客户端自报的凭据：只以台账为准；读库失败直接抛出（没有证据不是好证据）。
 */
export interface RestorationRequirement {
    /** 该范围仍有生效中的冻结。 */
    frozen: boolean;
    /** 该范围曾被冻结且已显式解除，重新上线需要显式动作与更高发布版本。 */
    restorationRequired: boolean;
    /** 生效中的冻结行数。 */
    frozenCount: number;
    /** 已解除的冻结行数。 */
    releasedCount: number;
}

export async function readRestorationRequirement(
    db: TakedownDb,
    scopes: ReadonlyArray<{ scopeType: string; scopeId: string }>,
): Promise<RestorationRequirement> {
    const usable = scopes.filter(scope => scope && scope.scopeType && scope.scopeId);
    if (!usable.length) return { frozen: false, restorationRequired: false, frozenCount: 0, releasedCount: 0 };
    const result = await db.query<{ state: string; restoration_required: boolean }>(
        `SELECT record.state, record.restoration_required
           FROM resource_freeze_records record
          WHERE (record.scope_type::text, record.scope_id::text) IN (SELECT * FROM unnest($1::text[], $2::text[]))`,
        [usable.map(scope => scope.scopeType), usable.map(scope => scope.scopeId)]);
    const frozenCount = result.rows.filter(row => row.state === 'frozen').length;
    const releasedCount = result.rows.filter(row => row.state === 'released').length;
    const restorationRequired = result.rows.some(row => row.state === 'released' && row.restoration_required === true);
    return { frozen: frozenCount > 0, restorationRequired, frozenCount, releasedCount };
}

/**
 * 读取冻结前各发布绑定的状态。
 *
 * 冻结时的"前后摘要"写在审计行里（总方案 §12.2），解冻时据此还原，
 * 避免把 `hidden`/`unpublished` 之类的收缩状态误还原为 `active`。
 */
async function loadPreviousBindingStates(client: PoolClient, freezeRecordId: string): Promise<Map<string, string>> {
    const result = await client.query<{ before_summary: unknown }>(
        `SELECT before_summary FROM ${AUDIT_TABLE}
         WHERE entity_type = 'resource_freeze_record' AND entity_id = $1 AND action = 'freeze_scope'
         ORDER BY created_at DESC LIMIT 1`,
        [freezeRecordId]);
    const states = new Map<string, string>();
    const summary = toJsonObject(result.rows[0]?.before_summary);
    const bindings = Array.isArray(summary.bindings) ? summary.bindings : [];
    for (const item of bindings) {
        if (!item || typeof item !== 'object') continue;
        const entry = item as Record<string, unknown>;
        if (typeof entry.id === 'string' && typeof entry.previousState === 'string') {
            states.set(entry.id, entry.previousState);
        }
    }
    return states;
}

/* -------------------------------------------------------------------------- */
/* 下架动作规划                                                                */
/* -------------------------------------------------------------------------- */

/** 目标集合：一次规划要处置的对象。 */
interface TakedownTargets {
    bindings: Array<{ id: string; appliedRevision: number; publishRevision: number }>;
    publicationSources: Array<{ bindingId: string; sourceKey: string; publishRevision: number }>;
    cloudShares: Array<{ id: string }>;
    shareLinks: Array<{ id: string }>;
    distributionTargets: Array<{ id: string }>;
    assetSets: Array<{ id: string }>;
    previewCandidates: Array<{ id: string }>;
}

async function loadTargets(client: PoolClient, scope: ScopeContext): Promise<TakedownTargets> {
    const empty: TakedownTargets = {
        bindings: [], publicationSources: [], cloudShares: [], shareLinks: [],
        distributionTargets: [], assetSets: [], previewCandidates: [],
    };

    // P0-05 最小影响范围：单分享投诉只收敛到被投诉的那一个分享。
    // 同一候选下的其它分享、其它网盘副本、成品资产集、公开预览与发布绑定都不受影响。
    if (scope.shareScope) {
        if (scope.shareScope.cloudShareId) empty.cloudShares = [{ id: scope.shareScope.cloudShareId }];
        if (scope.shareScope.shareLinkId) empty.shareLinks = [{ id: scope.shareScope.shareLinkId }];
        return empty;
    }

    if (!scope.bindingIds.length && !scope.candidateIds.length) return empty;

    if (scope.bindingIds.length) {
        const bindings = await client.query<{ id: string; applied_revision: string; publish_revision: string }>(
            `SELECT id, applied_revision, publish_revision FROM ${BINDING_TABLE} WHERE id = ANY($1::uuid[])`,
            [scope.bindingIds]);
        empty.bindings = bindings.rows.map(row => ({
            id: row.id,
            appliedRevision: Number(row.applied_revision),
            publishRevision: Number(row.publish_revision),
        }));
        // 下载入口以当前已应用版本的入口集合为准。
        const sources = await client.query<{ binding_id: string; source_key: string; publish_revision: string }>(
            `SELECT items.binding_id, items.source_key, items.publish_revision
             FROM ${PUBLICATION_ITEM_TABLE} items
             JOIN ${BINDING_TABLE} binding ON binding.id = items.binding_id
             WHERE items.binding_id = ANY($1::uuid[])
               AND binding.applied_revision > 0
               AND items.publish_revision = binding.applied_revision
             ORDER BY items.binding_id, items.source_key`,
            [scope.bindingIds]);
        empty.publicationSources = sources.rows.map(row => ({
            bindingId: row.binding_id,
            sourceKey: row.source_key,
            publishRevision: Number(row.publish_revision),
        }));
    }

    if (scope.candidateIds.length) {
        const shares = await client.query<{ id: string }>(
            'SELECT id FROM resource_cloud_shares WHERE candidate_id = ANY($1::uuid[]) ORDER BY created_at',
            [scope.candidateIds]);
        empty.cloudShares = shares.rows.map(row => ({ id: row.id }));

        const targets = await client.query<{ id: string }>(
            `SELECT target.id FROM resource_distribution_targets target
             JOIN resource_distribution_plans plan ON plan.id = target.plan_id
             WHERE plan.candidate_id = ANY($1::uuid[])
             ORDER BY target.created_at`,
            [scope.candidateIds]);
        empty.distributionTargets = targets.rows.map(row => ({ id: row.id }));

        const links = await client.query<{ id: string }>(
            `SELECT link.id FROM resource_share_links link
             JOIN resource_distribution_targets target ON target.id = link.target_id
             JOIN resource_distribution_plans plan ON plan.id = target.plan_id
             WHERE plan.candidate_id = ANY($1::uuid[])
             ORDER BY link.created_at`,
            [scope.candidateIds]);
        empty.shareLinks = links.rows.map(row => ({ id: row.id }));

        const sets = await client.query<{ id: string }>(
            'SELECT id FROM resource_asset_sets WHERE candidate_id = ANY($1::uuid[]) ORDER BY created_at',
            [scope.candidateIds]);
        empty.assetSets = sets.rows.map(row => ({ id: row.id }));

        // 公开预览：只有能判定封面/预览存在时才生成清理动作。
        const previews = await client.query<{ id: string }>(
            `SELECT id FROM resource_candidates
             WHERE id = ANY($1::uuid[]) AND cover_url IS NOT NULL ORDER BY created_at`,
            [scope.candidateIds]);
        empty.previewCandidates = previews.rows.map(row => ({ id: row.id }));
    }

    return empty;
}

/**
 * 生成下架动作清单（幂等）。
 *
 * 动作初始为 `pending`、`attempt_no = 1`；按唯一键 upsert，重复规划不会重复创建。
 * 目标类型约定：
 * - `publication_binding`：Halo 文章/资源绑定；
 * - `publication_source:<sourceKey>`：绑定下的下载入口（`source_key` 是内部稳定键，不是链接）；
 * - `cloud_share` / `share_link`：网盘分享；
 * - `distribution_target`：自有网盘副本；
 * - `asset_set`：成品资产集；
 * - `public_preview`：封面/公开预览。
 */
export async function planTakedownExecution(
    requestId: string,
    db: TakedownDb,
): Promise<{ request: TakedownRequestView; actions: TakedownAction[] }> {
    const id = requireUuid(requestId, '下架工单 ID');
    return withTransaction(db, async tx => {
        const locked = await tx.query<RequestRow>(
            `SELECT ${REQUEST_COLUMNS} FROM ${TAKEDOWN_TABLE} WHERE id = $1 FOR UPDATE`, [id]);
        const row = locked.rows[0];
        if (!row) throw new TakedownClosureError('下架工单不存在', 404, 'TAKEDOWN_NOT_FOUND');
        if (row.state === 'closed' || row.state === 'rejected') {
            throw new TakedownClosureError('下架工单已终结，不能再生成处置动作', 409, 'TAKEDOWN_NOT_OPEN');
        }

        const scopeType = requireScopeType(row.scope_type);
        const scope = await resolveScope(tx, scopeType, row.scope_id);
        const targets = await loadTargets(tx, scope);

        const planned: Array<{ actionType: TakedownActionType; targetType: string; targetId: string }> = [];
        planned.push({ actionType: 'FREEZE', targetType: scopeType, targetId: scope.scopeId });
        for (const binding of targets.bindings) {
            planned.push({ actionType: 'HIDE_HALO_ARTICLE', targetType: 'publication_binding', targetId: binding.id });
        }
        for (const source of targets.publicationSources) {
            planned.push({
                actionType: 'WITHDRAW_HALO_SOURCE',
                targetType: `publication_source:${source.sourceKey}`,
                targetId: source.bindingId,
            });
        }
        for (const binding of targets.bindings) {
            const hasSource = targets.publicationSources.some(source => source.bindingId === binding.id);
            if (hasSource || binding.appliedRevision > 0) {
                planned.push({ actionType: 'DISABLE_DOWNLOAD', targetType: 'publication_binding', targetId: binding.id });
            }
        }
        for (const share of targets.cloudShares) {
            planned.push({ actionType: 'REVOKE_SHARE', targetType: 'cloud_share', targetId: share.id });
        }
        for (const link of targets.shareLinks) {
            planned.push({ actionType: 'REVOKE_SHARE', targetType: 'share_link', targetId: link.id });
        }
        for (const target of targets.distributionTargets) {
            planned.push({ actionType: 'DELETE_PAN_COPY', targetType: 'distribution_target', targetId: target.id });
        }
        for (const set of targets.assetSets) {
            planned.push({ actionType: 'QUARANTINE_ASSET', targetType: 'asset_set', targetId: set.id });
        }
        for (const candidate of targets.previewCandidates) {
            planned.push({ actionType: 'CLEAR_PUBLIC_PREVIEW', targetType: 'public_preview', targetId: candidate.id });
        }

        for (const item of planned) {
            await tx.query(
                `INSERT INTO ${ACTION_TABLE} (takedown_request_id, action_type, target_type, target_id, state, attempt_no)
                 VALUES ($1, $2, $3, $4, 'pending', 1)
                 ON CONFLICT (takedown_request_id, action_type, target_type, target_id) DO NOTHING`,
                [row.id, item.actionType, item.targetType, item.targetId]);
        }

        const actions = await tx.query<ActionRow>(
            `SELECT ${ACTION_COLUMNS} FROM ${ACTION_TABLE} WHERE takedown_request_id = $1
             ORDER BY action_type, target_type, target_id`,
            [row.id]);
        const refreshed = await tx.query<RequestRow>(
            `SELECT ${REQUEST_COLUMNS} FROM ${TAKEDOWN_TABLE} WHERE id = $1`, [row.id]);
        return { request: toRequestView(refreshed.rows[0]), actions: actions.rows.map(toAction) };
    });
}

/* -------------------------------------------------------------------------- */
/* 执行下架动作                                                                */
/* -------------------------------------------------------------------------- */

/**
 * 撤销分享成功后的本地投影（P0-03）。
 *
 * 执行器只做远端动作、不写库；投影必须落在结算事务里，与动作台账同生共死：
 * 远端已撤销而本地仍显示可用，发布选源会把被投诉的分享再次发出去。
 *
 * - `share_link`：`resource_share_links.state = 'REVOKED'`、`revoked_at = now()`；
 * - `cloud_share`：`resource_cloud_shares.state = 'removed'`（同时清租约，
 *   否则「状态为 creating」与「租约存在」的 CHECK 会互相冲突）。
 *
 * 影响面只限被投诉的那一条分享：资产集、主档、发布绑定与同候选的其它分享都不动。
 * 撤销不等于解冻：share 级冻结记录保持 frozen。
 */
async function applyShareRevocationProjection(
    client: PoolClient,
    targetType: string,
    targetId: string,
): Promise<boolean> {
    if (targetType === 'share_link') {
        const result = await client.query(
            `UPDATE resource_share_links
             SET state = 'REVOKED', revoked_at = now()
             WHERE id = $1 AND state <> 'REVOKED'`,
            [targetId]);
        return (result.rowCount ?? 0) > 0;
    }
    if (targetType === 'cloud_share') {
        const result = await client.query(
            `UPDATE resource_cloud_shares
             SET state = 'removed', lease_token = NULL, lease_expires_at = NULL, updated_at = now()
             WHERE id = $1 AND state <> 'removed'`,
            [targetId]);
        return (result.rowCount ?? 0) > 0;
    }
    return false;
}

/**
 * 执行单个下架动作（通过注入的执行器）。
 *
 * - `pending`/`failed` 才会被执行；`unknown` 必须先回读核对，不得直接重发；
 * - 执行器抛错 → 按 `classifyExecutorFailure` 落 `failed` 或 `unknown`，
 *   明确失败时把失败码追加进闭环指标；
 * - 成功只保存受限收据引用，不保存凭据、完整分享链接与提取码。
 */
export async function executeTakedownAction(
    actionId: string,
    db: TakedownDb,
    input: { actor?: string | null; executor: TakedownExecutor },
): Promise<TakedownAction> {
    const id = requireUuid(actionId, '下架动作 ID');
    const actor = optionalText(input?.actor, '操作者', 200) ?? 'system';
    if (!input?.executor || typeof input.executor.execute !== 'function') {
        throw new TakedownClosureError('缺少下架动作执行器', 400, 'INVALID_INPUT');
    }

    // 阶段一：领取动作（状态置 in_progress、尝试次数加一），事务提交后再执行外部动作。
    const prepared = await withTransaction(db, async tx => {
        const locked = await tx.query<ActionRow>(
            `SELECT ${ACTION_COLUMNS} FROM ${ACTION_TABLE} WHERE id = $1 FOR UPDATE`, [id]);
        const action = locked.rows[0];
        if (!action) throw new TakedownClosureError('下架动作不存在', 404, 'TAKEDOWN_ACTION_NOT_FOUND');
        if (action.state === 'succeeded' || action.state === 'skipped') {
            return { action, terminal: true as const };
        }
        if (action.state === 'unknown') {
            throw new TakedownClosureError(
                '该动作结果未知，必须先回读核对远端状态再决定是否重发', 409, 'TAKEDOWN_ACTION_UNKNOWN_REQUIRES_REVIEW');
        }
        if (action.state === 'in_progress') {
            throw new TakedownClosureError('该动作正在执行中', 409, 'TAKEDOWN_ACTION_IN_PROGRESS');
        }
        const request = await tx.query<{ state: string }>(
            `SELECT state FROM ${TAKEDOWN_TABLE} WHERE id = $1`, [action.takedown_request_id]);
        if (!request.rows[0]) throw new TakedownClosureError('下架工单不存在', 404, 'TAKEDOWN_NOT_FOUND');
        if (request.rows[0].state === 'closed' || request.rows[0].state === 'rejected') {
            throw new TakedownClosureError('下架工单已终结，不能继续执行下架动作', 409, 'TAKEDOWN_NOT_OPEN');
        }
        const updated = await tx.query<ActionRow>(
            `UPDATE ${ACTION_TABLE}
             SET state = 'in_progress', started_at = now(), finished_at = NULL,
                 attempt_no = attempt_no + 1, error_code = NULL, error_message = NULL, updated_at = now()
             WHERE id = $1 RETURNING ${ACTION_COLUMNS}`,
            [id]);
        await tx.query(
            `UPDATE ${TAKEDOWN_TABLE} SET state = 'takedown_in_progress', updated_at = now()
             WHERE id = $1 AND state = 'frozen'`,
            [action.takedown_request_id]);
        return { action: updated.rows[0], terminal: false as const };
    });

    if (prepared.terminal) return toAction(prepared.action);
    const action = prepared.action;

    try {
        const receipt = await input.executor.execute({
            actionType: action.action_type as TakedownActionType,
            targetType: action.target_type,
            targetId: action.target_id,
            attemptNo: Number(action.attempt_no),
        });
        const receiptRef = receipt && typeof receipt.receiptRef === 'string' && receipt.receiptRef.trim()
            ? redactText(receipt.receiptRef, 300)
            : null;
        return await withTransaction(db, async tx => {
            const updated = await tx.query<ActionRow>(
                `UPDATE ${ACTION_TABLE}
                 SET state = 'succeeded', receipt_ref = $2, error_code = NULL, error_message = NULL,
                     finished_at = now(), updated_at = now()
                 WHERE id = $1 RETURNING ${ACTION_COLUMNS}`,
                [action.id, receiptRef]);
            // P0-03：撤销分享成功后必须落本地投影。执行器只做远端动作，
            // 写库由结算层完成，与动作台账同生共死——远端已撤销而本地仍可用，
            // 发布选源就会把被投诉的分享再次发出去。
            const projected = action.action_type === 'REVOKE_SHARE' && action.target_id
                ? await applyShareRevocationProjection(tx, action.target_type, action.target_id)
                : false;
            if (action.action_type === 'FREEZE' && action.target_id) {
                // 冻结事实必须归属到工单：执行器冻结的记录同样要挂上工单号，
                // 否则闭环视图看不到「已冻结」，受理→冻结时长也无从计算。
                // 同一工单在同一范围只保留一条冻结行：已有该工单的冻结行时不再改挂。
                await tx.query(
                    `UPDATE ${FREEZE_TABLE} frozen SET takedown_request_id = $3, updated_at = now()
                     WHERE frozen.scope_type = $1 AND frozen.scope_id = $2 AND frozen.state = 'frozen'
                       AND (frozen.takedown_request_id IS NULL OR frozen.takedown_request_id = $3)
                       AND NOT EXISTS (
                           SELECT 1 FROM ${FREEZE_TABLE} owned
                           WHERE owned.scope_type = $1 AND owned.scope_id = $2 AND owned.state = 'frozen'
                             AND owned.takedown_request_id = $3 AND owned.id <> frozen.id
                       )`,
                    [action.target_type, action.target_id, action.takedown_request_id]);
                // 受理 → 冻结时长：按冻结真实发生的时间记账，不接受人工说明代替。
                await tx.query(
                    `INSERT INTO ${METRICS_TABLE} (takedown_request_id, accepted_at, frozen_at, minutes_to_freeze)
                     SELECT request.id, request.created_at, now(),
                            GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - request.created_at)) / 60)::int)
                     FROM ${TAKEDOWN_TABLE} request WHERE request.id = $1
                     ON CONFLICT (takedown_request_id) DO UPDATE
                     SET frozen_at = COALESCE(${METRICS_TABLE}.frozen_at, EXCLUDED.frozen_at),
                         minutes_to_freeze = COALESCE(${METRICS_TABLE}.minutes_to_freeze, EXCLUDED.minutes_to_freeze),
                         updated_at = now()`,
                    [action.takedown_request_id]);
            }
            await appendAudit(tx, {
                entityType: 'resource_takedown_action',
                entityId: action.id,
                action: 'execute_takedown_action',
                actorType: actorTypeOf(actor),
                actorId: actor,
                requestId: action.takedown_request_id,
                before: { state: 'in_progress', attemptNo: Number(action.attempt_no) },
                after: {
                    state: 'succeeded',
                    receiptRef,
                    actionType: action.action_type,
                    targetType: action.target_type,
                    ...(projected ? { projection: 'share_revoked' } : {}),
                },
                reason: null,
            });
            return toAction(updated.rows[0]);
        });
    } catch (error) {
        const failure = classifyExecutorFailure(error);
        const failed = await withTransaction(db, async tx => {
            const updated = await tx.query<ActionRow>(
                `UPDATE ${ACTION_TABLE}
                 SET state = $2, error_code = $3, error_message = $4, finished_at = now(), updated_at = now()
                 WHERE id = $1 RETURNING ${ACTION_COLUMNS}`,
                [action.id, failure.state, failure.errorCode, failure.errorMessage]);
            if (failure.state === 'failed') {
                // 明确失败：失败码进入闭环指标，供复盘与告警聚合。
                await tx.query(
                    `UPDATE ${METRICS_TABLE}
                     SET failure_codes = failure_codes || $2::jsonb, updated_at = now()
                     WHERE takedown_request_id = $1`,
                    [action.takedown_request_id, JSON.stringify([failure.errorCode])]);
            }
            await appendAudit(tx, {
                entityType: 'resource_takedown_action',
                entityId: action.id,
                action: 'execute_takedown_action',
                actorType: actorTypeOf(actor),
                actorId: actor,
                requestId: action.takedown_request_id,
                before: { state: 'in_progress', attemptNo: Number(action.attempt_no) },
                after: {
                    state: failure.state,
                    errorCode: failure.errorCode,
                    actionType: action.action_type,
                    targetType: action.target_type,
                },
                reason: failure.errorMessage,
            });
            return toAction(updated.rows[0]);
        });
        // 异常中心统一接线：下架处置失败进入运维事件（同一工单合并为一件）。
        // 结果未知（unknown）同样上报：远端可能已经执行，必须人工回读核对。
        await recordTakedownFailureIncident(action, failure, actor, db);
        return failed;
    }
}

/**
 * 下架处置失败 → 运维事件。
 *
 * - `stage='TAKEDOWN'` 是恢复核验支持的环节，成员按 `takedown_request` 登记；
 * - 指纹只按工单聚合：同一工单的多个动作失败合并为一件，避免刷屏；
 * - 事件写入失败不得影响下架动作本身的失败记账。
 */
async function recordTakedownFailureIncident(
    action: ActionRow,
    failure: { state: string; errorCode: string; errorMessage: string },
    actor: string,
    db: TakedownDb,
): Promise<void> {
    try {
        await recordIncident({
            stage: 'TAKEDOWN',
            category: 'TAKEDOWN_ACTION_FAILED',
            title: `下架处置失败：${action.action_type}`,
            reasonCode: failure.errorCode,
            reasonDetail: failure.errorMessage,
            severity: 'warn',
            scopeRef: action.takedown_request_id,
            owner: actor,
            impact: { blockedTasks: 1 },
            members: [{
                scopeType: 'takedown_request',
                scopeId: action.takedown_request_id,
                impactKind: 'blocked',
                detail: {
                    actionType: action.action_type,
                    targetType: action.target_type,
                    state: failure.state,
                    errorCode: failure.errorCode,
                },
            }],
        }, db);
    } catch (error) {
        console.error('下架失败事件登记失败:', error instanceof Error ? error.message : String(error));
    }
}

/* -------------------------------------------------------------------------- */
/* 工单闭环                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 完成下架：所有动作都是 `succeeded`/`skipped` 时才允许把工单置为 `taken_down`。
 *
 * 仍有 `pending`/`in_progress`/`failed`/`unknown` 时抛 409 `TAKEDOWN_ACTIONS_INCOMPLETE`，
 * 并在错误的 `incompleteActions` 上返回未完成动作清单。
 */
export async function completeTakedownRequest(
    requestId: string,
    db: TakedownDb,
    context: { actor?: string | null } = {},
): Promise<{ request: TakedownRequestView; metrics: TakedownMetricsView | null }> {
    const id = requireUuid(requestId, '下架工单 ID');
    const actor = optionalText(context?.actor, '操作者', 200) ?? 'system';
    return withTransaction(db, async tx => {
        const locked = await tx.query<RequestRow>(
            `SELECT ${REQUEST_COLUMNS} FROM ${TAKEDOWN_TABLE} WHERE id = $1 FOR UPDATE`, [id]);
        const row = locked.rows[0];
        if (!row) throw new TakedownClosureError('下架工单不存在', 404, 'TAKEDOWN_NOT_FOUND');
        if (row.state === 'closed' || row.state === 'rejected') {
            throw new TakedownClosureError('下架工单已终结，不能标记为已下架', 409, 'TAKEDOWN_NOT_OPEN');
        }

        const actions = await tx.query<ActionRow>(
            `SELECT ${ACTION_COLUMNS} FROM ${ACTION_TABLE} WHERE takedown_request_id = $1 ORDER BY created_at`, [id]);
        // 空动作工单不得被判为「已下架」：没有生成任何处置动作时，什么都没做，
        // 必须先走 `planTakedownExecution` 生成动作清单并逐项处置。
        if (!actions.rows.length) {
            throw new TakedownClosureError(
                '该工单还没有任何处置动作，不能标记为已下架；请先生成处置计划并逐项执行',
                409,
                'TAKEDOWN_ACTIONS_EMPTY',
            );
        }
        const incomplete = actions.rows
            .filter(action => !DONE_ACTION_STATES.includes(action.state as TakedownActionState))
            .map(toAction);
        if (incomplete.length) {
            const error = new TakedownClosureError(
                `还有 ${incomplete.length} 项下架动作未完成，不能把工单置为已下架`,
                409,
                'TAKEDOWN_ACTIONS_INCOMPLETE',
            );
            error.incompleteActions = incomplete;
            throw error;
        }

        await tx.query(
            `UPDATE ${TAKEDOWN_TABLE}
             SET state = 'taken_down', resolved_at = now(), updated_at = now()
             WHERE id = $1`,
            [id]);

        const metrics = await tx.query<MetricsRow>(
            `INSERT INTO ${METRICS_TABLE} (takedown_request_id, accepted_at, takedown_completed_at, minutes_to_takedown)
             VALUES ($1, $2, now(), GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - $2::timestamptz)) / 60)::int))
             ON CONFLICT (takedown_request_id) DO UPDATE
             SET takedown_completed_at = COALESCE(${METRICS_TABLE}.takedown_completed_at, EXCLUDED.takedown_completed_at),
                 minutes_to_takedown = COALESCE(${METRICS_TABLE}.minutes_to_takedown, EXCLUDED.minutes_to_takedown),
                 updated_at = now()
             RETURNING ${METRICS_COLUMNS}`,
            [id, row.created_at]);

        await appendAudit(tx, {
            entityType: 'resource_takedown_request',
            entityId: id,
            action: 'complete_takedown',
            actorType: actorTypeOf(actor),
            actorId: actor,
            requestId: id,
            before: { state: row.state, actionCount: actions.rows.length },
            after: { state: 'taken_down', resolvedAt: toIso(new Date()) },
            reason: '全部处置动作已完成',
        });

        const refreshed = await tx.query<RequestRow>(
            `SELECT ${REQUEST_COLUMNS} FROM ${TAKEDOWN_TABLE} WHERE id = $1`, [id]);
        return {
            request: toRequestView(refreshed.rows[0]),
            metrics: metrics.rows[0] ? toMetricsView(metrics.rows[0]) : null,
        };
    });
}

/* -------------------------------------------------------------------------- */
/* 紧急关闭                                                                    */
/* -------------------------------------------------------------------------- */

/** 紧急关闭允许遗留的动作状态：只有「结果未知」可以留待对账。 */
const EMERGENCY_CLOSABLE_ACTION_STATES: readonly TakedownActionState[] = ['unknown'];

/** 紧急关闭待对账条目的视图。 */
export interface TakedownEmergencyItem {
    id: string;
    takedownRequestId: string;
    actionId: string;
    actionType: string;
    targetType: string;
    targetId: string | null;
    state: string;
    reasonCode: string | null;
    closedBy: string | null;
    closedAt: string | null;
    resolutionNote: string | null;
    createdAt: string;
    updatedAt: string;
}

/** 紧急关闭结果。 */
export interface EmergencyCloseResult {
    request: TakedownRequestView;
    /** 留待对账的未知写入条目。 */
    outstanding: TakedownEmergencyItem[];
}

const EMERGENCY_ITEM_COLUMNS = `id, takedown_request_id, action_id, action_type, target_type, target_id,
    state, reason_code, closed_by, closed_at, resolution_note, created_at, updated_at`;

function toEmergencyItem(row: Record<string, unknown>): TakedownEmergencyItem {
    return {
        id: String(row.id),
        takedownRequestId: String(row.takedown_request_id),
        actionId: String(row.action_id),
        actionType: String(row.action_type),
        targetType: String(row.target_type),
        targetId: row.target_id ? String(row.target_id) : null,
        state: String(row.state),
        reasonCode: row.reason_code ? String(row.reason_code) : null,
        closedBy: row.closed_by ? String(row.closed_by) : null,
        closedAt: row.closed_at ? toIso(new Date(String(row.closed_at))) : null,
        resolutionNote: row.resolution_note ? String(row.resolution_note) : null,
        createdAt: toIso(new Date(String(row.created_at))) ?? '',
        updatedAt: toIso(new Date(String(row.updated_at))) ?? '',
    };
}

/**
 * 统一紧急下架协议（P0-03）。
 *
 * 场景：某个下架动作的远端结果不可信（`state='unknown'`），常规闭环
 * （`completeTakedownRequest`）会一直以 `TAKEDOWN_ACTIONS_INCOMPLETE` 阻断，
 * 运营在紧急场景下没有合法的关闭通道。
 *
 * 协议约束：
 * - 必须显式确认（`confirmed === true`）并给出原因，否则 409/400；
 * - **只有「结果未知」的动作可以留待对账**：`pending`/`in_progress`/`failed`
 *   表示动作确实没生效或还在执行，一律阻断（否则等于把「没做」写成「已关闭」）；
 * - 紧急关闭**不解冻**：内容仍然冻结，未确认的远端写入由 `resource_takedown_emergency_items`
 *   逐条留痕，运营台账可以查询与逐条处置；
 * - 工单进入新终态 `emergency_closed`，与 `taken_down` 区分：它表示「流程已归档」，
 *   不表示「远端状态已确认」。
 */
export async function emergencyCloseTakedownRequest(
    requestId: string,
    db: TakedownDb,
    context: { actor?: string | null; reason: string; confirmed: boolean },
): Promise<EmergencyCloseResult> {
    const id = requireUuid(requestId, '下架工单 ID');
    const actor = optionalText(context?.actor, '操作者', 200) ?? 'system';
    if (context?.confirmed !== true) {
        throw new TakedownClosureError('紧急关闭必须显式确认', 409, 'TAKEDOWN_EMERGENCY_NOT_CONFIRMED');
    }
    const reason = requireText(context?.reason, '紧急关闭原因', 1000);
    return withTransaction(db, async tx => {
        const locked = await tx.query<RequestRow>(
            `SELECT ${REQUEST_COLUMNS} FROM ${TAKEDOWN_TABLE} WHERE id = $1 FOR UPDATE`, [id]);
        const row = locked.rows[0];
        if (!row) throw new TakedownClosureError('下架工单不存在', 404, 'TAKEDOWN_NOT_FOUND');
        if (TERMINAL_STATES.includes(row.state as TakedownState)) {
            throw new TakedownClosureError('下架工单已终结，不能再次紧急关闭', 409, 'TAKEDOWN_NOT_OPEN');
        }
        const actions = await tx.query<ActionRow>(
            `SELECT ${ACTION_COLUMNS} FROM ${ACTION_TABLE} WHERE takedown_request_id = $1 ORDER BY created_at`, [id]);
        if (!actions.rows.length) {
            throw new TakedownClosureError(
                '该工单还没有任何处置动作，不能紧急关闭；请先生成处置计划并逐项执行',
                409,
                'TAKEDOWN_ACTIONS_EMPTY',
            );
        }
        const unresolved = actions.rows
            .filter(action => !DONE_ACTION_STATES.includes(action.state as TakedownActionState))
            .map(toAction);
        const blocking = unresolved.filter(action => !EMERGENCY_CLOSABLE_ACTION_STATES.includes(action.state as TakedownActionState));
        if (blocking.length) {
            const error = new TakedownClosureError(
                `还有 ${blocking.length} 项下架动作明确未完成（不是结果未知），不能紧急关闭`,
                409,
                'TAKEDOWN_EMERGENCY_BLOCKED',
            );
            error.incompleteActions = blocking;
            throw error;
        }
        const outstanding: TakedownEmergencyItem[] = [];
        for (const action of unresolved) {
            const inserted = await tx.query(
                `INSERT INTO resource_takedown_emergency_items
                    (takedown_request_id, action_id, action_type, target_type, target_id, state, reason_code)
                 VALUES ($1, $2, $3, $4, $5, 'open', $6)
                 ON CONFLICT (action_id) DO UPDATE SET updated_at = now()
                 RETURNING ${EMERGENCY_ITEM_COLUMNS}`,
                [id, action.id, action.actionType, action.targetType, action.targetId, action.errorCode]);
            if (inserted.rows[0]) outstanding.push(toEmergencyItem(inserted.rows[0] as Record<string, unknown>));
        }

        const summary = {
            type: 'EMERGENCY_CLOSE',
            reason,
            actor,
            at: toIso(new Date()),
            outstandingActions: outstanding.map(item => ({
                actionId: item.actionId,
                actionType: item.actionType,
                targetType: item.targetType,
                targetId: item.targetId,
                errorCode: item.reasonCode,
            })),
        };
        await tx.query(
            `UPDATE ${TAKEDOWN_TABLE}
             SET state = 'emergency_closed', resolved_at = now(), updated_at = now(), actions = actions || $2::jsonb
             WHERE id = $1`,
            [id, JSON.stringify([summary])]);

        // 闭环指标：紧急关闭不是「已下架」，因此不写 takedown_completed_at，
        // 但必须留下失败原因码，便于运营台账统计未确认写入。
        await tx.query(
            `INSERT INTO ${METRICS_TABLE} (takedown_request_id, accepted_at, failure_codes)
             VALUES ($1, $2, $3::jsonb)
             ON CONFLICT (takedown_request_id) DO UPDATE
             SET failure_codes = EXCLUDED.failure_codes, updated_at = now()`,
            [id, row.created_at, JSON.stringify(outstanding.map(item => item.reasonCode ?? 'UNKNOWN_RESULT'))]);

        await appendAudit(tx, {
            entityType: 'resource_takedown_request',
            entityId: id,
            action: 'emergency_close_takedown_request',
            actorType: actorTypeOf(actor),
            actorId: actor,
            requestId: id,
            before: { state: row.state, actionCount: actions.rows.length },
            after: {
                state: 'emergency_closed',
                outstandingActions: outstanding.length,
                outstanding: outstanding.map(item => item.actionId),
            },
            reason,
        });

        const refreshed = await tx.query<RequestRow>(
            `SELECT ${REQUEST_COLUMNS} FROM ${TAKEDOWN_TABLE} WHERE id = $1`, [id]);
        return { request: toRequestView(refreshed.rows[0]), outstanding };
    });
}

/** 查询待对账的紧急关闭条目（运营台账用）。 */
export async function listTakedownEmergencyItems(
    filters: { state?: string | null; takedownRequestId?: string | null; limit?: number | null; offset?: number | null },
    db: TakedownDb,
): Promise<TakedownEmergencyItem[]> {
    const limit = resolveLimit(filters?.limit, 50);
    const offset = resolveOffset(filters?.offset);
    const state = optionalText(filters?.state, '待对账状态', 40);
    const requestId = filters?.takedownRequestId ? requireUuid(filters.takedownRequestId, '下架工单 ID') : null;
    const result = await db.query(
        `SELECT ${EMERGENCY_ITEM_COLUMNS} FROM resource_takedown_emergency_items
         WHERE ($1::text IS NULL OR state = $1)
           AND ($2::uuid IS NULL OR takedown_request_id = $2)
         ORDER BY created_at DESC, id DESC
         LIMIT $3 OFFSET $4`,
        [state, requestId, limit, offset]);
    return result.rows.map(row => toEmergencyItem(row as Record<string, unknown>));
}

/**
 * 处置一条待对账条目：对账确认完成或运营明确接受未知结果。
 *
 * 处置只关闭「待对账条目」，不会自动解冻内容：解冻仍需显式动作。
 */
export async function resolveTakedownEmergencyItem(
    itemId: string,
    db: TakedownDb,
    context: { actor?: string | null; note: string; state: 'reconciled' | 'accepted' },
): Promise<TakedownEmergencyItem> {
    const id = requireUuid(itemId, '待对账条目 ID');
    const actor = optionalText(context?.actor, '操作者', 200) ?? 'system';
    const note = requireText(context?.note, '处置说明', 1000);
    if (context?.state !== 'reconciled' && context?.state !== 'accepted') {
        throw new TakedownClosureError('待对账条目的处置结论无效', 400, 'INVALID_REQUEST');
    }
    return withTransaction(db, async tx => {
        const locked = await tx.query(
            `SELECT ${EMERGENCY_ITEM_COLUMNS} FROM resource_takedown_emergency_items WHERE id = $1 FOR UPDATE`, [id]);
        const row = locked.rows[0];
        if (!row) throw new TakedownClosureError('待对账条目不存在', 404, 'EMERGENCY_ITEM_NOT_FOUND');
        const item = toEmergencyItem(row as Record<string, unknown>);
        if (item.state !== 'open') {
            throw new TakedownClosureError('待对账条目已处置', 409, 'EMERGENCY_ITEM_ALREADY_RESOLVED');
        }
        const updated = await tx.query(
            `UPDATE resource_takedown_emergency_items
             SET state = $2, closed_by = $3, closed_at = now(), resolution_note = $4, updated_at = now()
             WHERE id = $1 RETURNING ${EMERGENCY_ITEM_COLUMNS}`,
            [id, context.state, actor, note]);
        await appendAudit(tx, {
            entityType: 'resource_takedown_emergency_item',
            entityId: id,
            action: 'resolve_takedown_emergency_item',
            actorType: actorTypeOf(actor),
            actorId: actor,
            requestId: item.takedownRequestId,
            before: { state: item.state },
            after: { state: context.state },
            reason: note,
        });
        return toEmergencyItem(updated.rows[0] as Record<string, unknown>);
    });
}

/* -------------------------------------------------------------------------- */
/* 多投诉冻结关系（P0-01）                                                      */
/* -------------------------------------------------------------------------- */

/**
 * 同一范围内「仍有效」的投诉工单数量（不含已终结工单与指定工单）。
 *
 * 「仍有效」= 工单状态不在终结态（rejected / closed / taken_down / emergency_closed），
 * 即该投诉尚未得出结论，冻结事实必须继续有效。
 */
async function countActiveComplaintsInTx(
    client: PoolClient,
    scopeType: string,
    scopeId: string,
    excludeRequestId: string | null,
): Promise<number> {
    const result = await client.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM ${TAKEDOWN_TABLE}
         WHERE scope_type = $1 AND scope_id = $2
           AND ($3::uuid IS NULL OR id <> $3)
           AND state <> ALL($4::text[])`,
        [scopeType, scopeId, excludeRequestId, [...TERMINAL_STATES]]);
    return Number(result.rows[0]?.count ?? 0);
}

/**
 * 解除该范围上「由已拒绝工单带入」的有效冻结。
 *
 * 只解除投诉工单自己的冻结行，且必须满足：
 * - 归属工单已被拒绝（审计里存在 `reject_takedown_request`）并已终结（rejected / closed）；
 * - 人工/独立冻结（`takedown_request_id IS NULL`）不得被投诉结论带走，必须显式解除；
 * - 已下架（taken_down）与紧急关闭（emergency_closed）的工单没有拒绝审计，
 *   其冻结事实保持有效（紧急关闭明确不解冻；已下架内容重新上线必须显式动作）。
 */
async function releaseRejectedScopeFreezesInTx(
    client: PoolClient,
    input: { scopeType: string; scopeId: string; actor: string; reason: string },
): Promise<number> {
    const rows = await client.query<FreezeRow>(
        `SELECT ${FREEZE_COLUMNS} FROM ${FREEZE_TABLE}
         WHERE scope_type = $1 AND scope_id = $2 AND state = 'frozen' FOR UPDATE`,
        [input.scopeType, input.scopeId]);
    if (!rows.rows.length) return 0;

    const owners = rows.rows
        .map(row => (row.takedown_request_id ? String(row.takedown_request_id) : null))
        .filter((value): value is string => value !== null);
    const rejected = new Set<string>();
    if (owners.length) {
        const owned = await client.query<{ id: string; state: string; rejected: boolean }>(
            `SELECT request.id, request.state,
                    EXISTS (
                        SELECT 1 FROM ${AUDIT_TABLE} audit
                        WHERE audit.entity_type = 'resource_takedown_request'
                          AND audit.entity_id = request.id
                          AND audit.action = 'reject_takedown_request'
                    ) AS rejected
             FROM ${TAKEDOWN_TABLE} request WHERE request.id = ANY($1::uuid[])`,
            [owners]);
        for (const item of owned.rows) {
            if (item.rejected && (item.state === 'rejected' || item.state === 'closed')) {
                rejected.add(String(item.id));
            }
        }
    }

    let released = 0;
    for (const row of rows.rows) {
        if (!row.takedown_request_id) continue;
        if (!rejected.has(String(row.takedown_request_id))) continue;
        await releaseFreezeInTx(client, row.id, { actor: input.actor, reason: input.reason, confirmed: true });
        released += 1;
    }
    return released;
}

/**
 * 拒绝投诉工单：置为 `rejected`，并按「同范围仍有效投诉数」决定冻结事实的去留。
 *
 * 规则（P0-01）：
 * - 同一范围可以存在多条有效冻结，每条归属自己的工单；
 * - 驳回本工单**不得**解除其它仍有效投诉所依赖的冻结事实：
 *   同范围还有其它未终结投诉时，只解除本工单自己的冻结行；
 * - 最后一个有效投诉被驳回/终结后，该范围的冻结才随之解除。
 *
 * 拒绝只是运营结论，不等于资源可以自动恢复：解冻后 `restoration_required` 仍为 true。
 */
export async function rejectTakedownRequest(
    requestId: string,
    db: TakedownDb,
    context: { actor?: string | null; note: string },
): Promise<TakedownRequestView> {
    const id = requireUuid(requestId, '下架工单 ID');
    const actor = optionalText(context?.actor, '操作者', 200) ?? 'system';
    const note = requireText(context?.note, '拒绝原因', 1000);
    return withTransaction(db, async tx => {
        const locked = await tx.query<RequestRow>(
            `SELECT ${REQUEST_COLUMNS} FROM ${TAKEDOWN_TABLE} WHERE id = $1 FOR UPDATE`, [id]);
        const row = locked.rows[0];
        if (!row) throw new TakedownClosureError('下架工单不存在', 404, 'TAKEDOWN_NOT_FOUND');
        if (row.state === 'closed' || row.state === 'rejected') {
            throw new TakedownClosureError('下架工单已终结，不能再次拒绝', 409, 'TAKEDOWN_NOT_OPEN');
        }

        const scopeType = requireScopeType(row.scope_type);
        const scopeId = row.scope_id;

        // 同范围其它仍有效的投诉：还有其它投诉未终结时，冻结事实不得解除。
        const remaining = await countActiveComplaintsInTx(tx, scopeType, scopeId, id);

        // 本工单名下的有效冻结。
        const freezes = await tx.query<FreezeRow>(
            `SELECT ${FREEZE_COLUMNS} FROM ${FREEZE_TABLE} WHERE takedown_request_id = $1 AND state = 'frozen' FOR UPDATE`,
            [id]);
        // 同范围其它有效冻结（不含本工单的冻结行）：用于判断解除后该范围是否仍有冻结。
        const others = await tx.query<FreezeRow>(
            `SELECT ${FREEZE_COLUMNS} FROM ${FREEZE_TABLE}
             WHERE scope_type = $1 AND scope_id = $2 AND state = 'frozen'
               AND takedown_request_id IS DISTINCT FROM $3 FOR UPDATE`,
            [scopeType, scopeId, id]);

        let released = 0;
        let retained = freezes.rows.length;
        if (remaining > 0 && !others.rows.length) {
            // 还有其它未终结投诉，但它们尚未冻结该范围：不得解除冻结事实。
            retained = freezes.rows.length;
        } else {
            // 解除本工单自己的冻结行；同范围其它有效冻结保持不变。
            for (const freeze of freezes.rows) {
                await releaseFreezeInTx(tx, freeze.id, { actor, reason: note, confirmed: true });
                released += 1;
            }
            retained = 0;
            if (remaining === 0) {
                // 最后一个有效投诉被驳回：该范围上其它被驳回工单遗留的冻结行一并解除。
                released += await releaseRejectedScopeFreezesInTx(tx, {
                    scopeType, scopeId, actor, reason: note,
                });
            }
        }

        const summary = {
            type: 'REJECT', note, actor, at: toIso(new Date()),
            releasedFreezes: released, retainedFreezes: retained, remainingComplaints: remaining,
        };
        await tx.query(
            `UPDATE ${TAKEDOWN_TABLE}
             SET state = 'rejected', resolved_at = now(), updated_at = now(), actions = actions || $2::jsonb
             WHERE id = $1`,
            [id, JSON.stringify([summary])]);

        await appendAudit(tx, {
            entityType: 'resource_takedown_request',
            entityId: id,
            action: 'reject_takedown_request',
            actorType: actorTypeOf(actor),
            actorId: actor,
            requestId: id,
            before: { state: row.state },
            after: {
                state: 'rejected',
                releasedFreezes: released,
                retainedFreezes: retained,
                remainingComplaints: remaining,
            },
            reason: note,
        });

        const refreshed = await tx.query<RequestRow>(
            `SELECT ${REQUEST_COLUMNS} FROM ${TAKEDOWN_TABLE} WHERE id = $1`, [id]);
        return toRequestView(refreshed.rows[0]);
    });
}

/**
 * 关闭投诉工单：只允许从 `taken_down`、`rejected` 或 `emergency_closed` 进入。
 *
 * 关闭只表示流程归档，不代表资源已恢复曝光；解冻与重新上线仍需显式动作。
 *
 * 关闭后若该范围已无仍有效的投诉，被拒绝工单带入的冻结事实随之解除；
 * 已下架与紧急关闭的工单没有拒绝审计，其冻结事实保持有效（P0-01）。
 */
export async function closeTakedownRequest(
    requestId: string,
    db: TakedownDb,
    context: { actor?: string | null; note?: string | null } = {},
): Promise<TakedownRequestView> {
    const id = requireUuid(requestId, '下架工单 ID');
    const actor = optionalText(context?.actor, '操作者', 200) ?? 'system';
    const note = optionalText(context?.note, '关闭说明', 1000);
    return withTransaction(db, async tx => {
        const locked = await tx.query<RequestRow>(
            `SELECT ${REQUEST_COLUMNS} FROM ${TAKEDOWN_TABLE} WHERE id = $1 FOR UPDATE`, [id]);
        const row = locked.rows[0];
        if (!row) throw new TakedownClosureError('下架工单不存在', 404, 'TAKEDOWN_NOT_FOUND');
        if (row.state !== 'taken_down' && row.state !== 'rejected' && row.state !== 'emergency_closed') {
            throw new TakedownClosureError('只有已下架、已拒绝或已紧急关闭的工单可以关闭', 409, 'TAKEDOWN_NOT_CLOSABLE');
        }

        const scopeType = requireScopeType(row.scope_type);
        const scopeId = row.scope_id;

        const summary = { type: 'CLOSE', note, actor, at: toIso(new Date()) };
        await tx.query(
            `UPDATE ${TAKEDOWN_TABLE}
             SET state = 'closed', resolved_at = now(), updated_at = now(), actions = actions || $2::jsonb
             WHERE id = $1`,
            [id, JSON.stringify([summary])]);

        // 该范围已无仍有效的投诉时，被拒绝工单带入的冻结事实随之解除。
        const remaining = await countActiveComplaintsInTx(tx, scopeType, scopeId, id);
        let released = 0;
        if (remaining === 0) {
            released = await releaseRejectedScopeFreezesInTx(tx, {
                scopeType, scopeId, actor, reason: note ?? '投诉工单已关闭，该范围已无有效投诉',
            });
        }

        await appendAudit(tx, {
            entityType: 'resource_takedown_request',
            entityId: id,
            action: 'close_takedown_request',
            actorType: actorTypeOf(actor),
            actorId: actor,
            requestId: id,
            before: { state: row.state },
            after: { state: 'closed', releasedFreezes: released, remainingComplaints: remaining },
            reason: note,
        });

        const refreshed = await tx.query<RequestRow>(
            `SELECT ${REQUEST_COLUMNS} FROM ${TAKEDOWN_TABLE} WHERE id = $1`, [id]);
        return toRequestView(refreshed.rows[0]);
    });
}

/* -------------------------------------------------------------------------- */
/* 读模型                                                                      */
/* -------------------------------------------------------------------------- */

/** 工作台「投诉下架」列表筛选条件。 */
export interface TakedownClosureFilters {
    state?: string | null;
    scopeType?: string | null;
    limit?: number | null;
    offset?: number | null;
}

/**
 * 工作台「投诉下架」视图：逐项处置进度、冻结状态与时长。
 *
 * 冻结按**范围**关联：同一范围可以同时存在多条有效冻结（每条归属自己的工单），
 * 因此每张工单都能看到该范围当前的有效冻结，以及同范围仍有效的投诉工单数（P0-01）。
 *
 * 不返回联系方式原文、凭据、完整分享链接与提取码。
 */
export async function listTakedownClosure(
    filters: TakedownClosureFilters,
    db: TakedownDb,
): Promise<TakedownClosureItem[]> {
    const limit = resolveLimit(filters?.limit, 20);
    const offset = resolveOffset(filters?.offset);
    const state = optionalText(filters?.state, '工单状态', 40);
    const scopeType = optionalText(filters?.scopeType, '范围类型', 40);
    const result = await db.query<{
        id: string;
        request_no: string;
        origin: string;
        scope_type: string;
        scope_id: string;
        reason_code: string;
        state: string;
        assigned_to: string | null;
        deadline_at: Date | null;
        created_at: Date;
        updated_at: Date;
        resolved_at: Date | null;
        minutes_to_freeze: number | null;
        minutes_to_takedown: number | null;
        freeze_id: string | null;
        freeze_state: string | null;
        freeze_frozen_at: Date | null;
        own_freeze_id: string | null;
        own_freeze_state: string | null;
        own_freeze_frozen_at: Date | null;
        active_complaint_count: number;
        action_progress: unknown;
    }>(
        `SELECT request.id, request.request_no, request.origin, request.scope_type, request.scope_id,
                request.reason_code, request.state, request.assigned_to, request.deadline_at,
                request.created_at, request.updated_at, request.resolved_at,
                metrics.minutes_to_freeze, metrics.minutes_to_takedown,
                frozen.id AS freeze_id, frozen.state AS freeze_state, frozen.frozen_at AS freeze_frozen_at,
                own.id AS own_freeze_id, own.state AS own_freeze_state, own.frozen_at AS own_freeze_frozen_at,
                (
                    SELECT count(*)::int FROM ${TAKEDOWN_TABLE} active
                    WHERE active.scope_type = request.scope_type AND active.scope_id = request.scope_id
                      AND active.state <> ALL($5::text[])
                ) AS active_complaint_count,
                progress.action_progress
         FROM ${TAKEDOWN_TABLE} request
         LEFT JOIN ${METRICS_TABLE} metrics ON metrics.takedown_request_id = request.id
         LEFT JOIN LATERAL (
             SELECT id, state, frozen_at FROM ${FREEZE_TABLE}
             WHERE scope_type = request.scope_type AND scope_id = request.scope_id AND state = 'frozen'
             ORDER BY frozen_at DESC LIMIT 1
         ) frozen ON TRUE
         LEFT JOIN LATERAL (
             SELECT id, state, frozen_at FROM ${FREEZE_TABLE}
             WHERE takedown_request_id = request.id AND state = 'frozen'
             ORDER BY frozen_at DESC LIMIT 1
         ) own ON TRUE
         LEFT JOIN LATERAL (
             SELECT jsonb_agg(grouped.item) AS action_progress FROM (
                 SELECT jsonb_build_object(
                     'actionType', action_type,
                     'succeeded', count(*) FILTER (WHERE state = 'succeeded'),
                     'failed', count(*) FILTER (WHERE state = 'failed'),
                     'unknown', count(*) FILTER (WHERE state = 'unknown'),
                     'skipped', count(*) FILTER (WHERE state = 'skipped'),
                     'pending', count(*) FILTER (WHERE state IN ('pending','in_progress'))
                 ) AS item
                 FROM ${ACTION_TABLE} WHERE takedown_request_id = request.id
                 GROUP BY action_type
             ) grouped
         ) progress ON TRUE
         WHERE ($1::text IS NULL OR request.state = $1)
           AND ($2::text IS NULL OR request.scope_type = $2)
         ORDER BY request.created_at DESC
         LIMIT $3 OFFSET $4`,
        [state, scopeType, limit, offset, [...TERMINAL_STATES]]);

    return result.rows.map(row => ({
        requestId: row.id,
        requestNo: row.request_no,
        origin: row.origin,
        scopeType: row.scope_type,
        scopeId: row.scope_id,
        reasonCode: row.reason_code,
        state: row.state,
        assignedTo: row.assigned_to,
        deadlineAt: toIso(row.deadline_at),
        createdAt: toIso(row.created_at) ?? '',
        updatedAt: toIso(row.updated_at) ?? '',
        resolvedAt: toIso(row.resolved_at),
        actionProgress: Array.isArray(row.action_progress)
            ? (row.action_progress as TakedownClosureItem['actionProgress'])
            : [],
        freezeState: row.freeze_state,
        freezeId: row.freeze_id,
        frozenAt: toIso(row.freeze_frozen_at),
        ownFreezeState: row.own_freeze_state,
        ownFreezeId: row.own_freeze_id,
        ownFrozenAt: toIso(row.own_freeze_frozen_at),
        activeComplaintCount: Number(row.active_complaint_count ?? 0),
        minutesToFreeze: row.minutes_to_freeze === null ? null : Number(row.minutes_to_freeze),
        minutesToTakedown: row.minutes_to_takedown === null ? null : Number(row.minutes_to_takedown),
    }));
}

/** 单工单详情：工单 + 逐项动作 + 冻结记录 + 时长指标。 */
export async function getTakedownClosure(requestId: string, db: TakedownDb): Promise<TakedownClosureDetail> {
    const id = requireUuid(requestId, '下架工单 ID');
    const request = await db.query<RequestRow>(
        `SELECT ${REQUEST_COLUMNS} FROM ${TAKEDOWN_TABLE} WHERE id = $1`, [id]);
    if (!request.rows[0]) throw new TakedownClosureError('下架工单不存在', 404, 'TAKEDOWN_NOT_FOUND');
    const actions = await db.query<ActionRow>(
        `SELECT ${ACTION_COLUMNS} FROM ${ACTION_TABLE} WHERE takedown_request_id = $1
         ORDER BY action_type, target_type, target_id`, [id]);
    const freezes = await db.query<FreezeRow>(
        `SELECT ${FREEZE_COLUMNS} FROM ${FREEZE_TABLE} WHERE takedown_request_id = $1 ORDER BY frozen_at DESC`, [id]);
    const metrics = await db.query<MetricsRow>(
        `SELECT ${METRICS_COLUMNS} FROM ${METRICS_TABLE} WHERE takedown_request_id = $1`, [id]);
    const requestRow = request.rows[0];
    const scopeFreeze = await db.query<FreezeRow>(
        `SELECT ${FREEZE_COLUMNS} FROM ${FREEZE_TABLE}
         WHERE scope_type = $1 AND scope_id = $2 AND state = 'frozen'
         ORDER BY frozen_at DESC LIMIT 1`,
        [requestRow.scope_type, requestRow.scope_id]);
    const active = await db.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM ${TAKEDOWN_TABLE}
         WHERE scope_type = $1 AND scope_id = $2 AND state <> ALL($3::text[])`,
        [requestRow.scope_type, requestRow.scope_id, [...TERMINAL_STATES]]);
    return {
        request: toRequestView(requestRow),
        actions: actions.rows.map(toAction),
        freezeRecords: freezes.rows.map(toFreezeRecord),
        scopeFreeze: scopeFreeze.rows[0] ? toFreezeRecord(scopeFreeze.rows[0]) : null,
        activeComplaintCount: Number(active.rows[0]?.count ?? 0),
        metrics: metrics.rows[0] ? toMetricsView(metrics.rows[0]) : null,
    };
}

/** 指标筛选条件。 */
export interface TakedownMetricsFilters {
    from?: string | Date | null;
    to?: string | Date | null;
    limit?: number | null;
    offset?: number | null;
}

/** 闭环指标列表：受理到冻结/下架时长与失败码频次。 */
export async function listTakedownMetrics(
    filters: TakedownMetricsFilters,
    db: TakedownDb,
): Promise<TakedownMetricsView[]> {
    const limit = resolveLimit(filters?.limit, 50);
    const offset = resolveOffset(filters?.offset);
    const from = filters?.from ? new Date(filters.from) : null;
    const to = filters?.to ? new Date(filters.to) : null;
    if (from && Number.isNaN(from.getTime())) throw new TakedownClosureError('起始时间无效', 400, 'INVALID_INPUT');
    if (to && Number.isNaN(to.getTime())) throw new TakedownClosureError('结束时间无效', 400, 'INVALID_INPUT');
    const result = await db.query<MetricsRow & { failure_code_counts: unknown }>(
        `SELECT ${METRICS_COLUMNS.split(',').map(column => `metrics.${column.trim()}`).join(', ')},
                COALESCE((
                    SELECT jsonb_object_agg(freq.code, freq.count)
                    FROM (
                        SELECT value AS code, count(*)::int AS count
                        FROM jsonb_array_elements_text(metrics.failure_codes) GROUP BY value
                    ) freq
                ), '{}'::jsonb) AS failure_code_counts
         FROM ${METRICS_TABLE} metrics
         WHERE ($1::timestamptz IS NULL OR metrics.accepted_at >= $1)
           AND ($2::timestamptz IS NULL OR metrics.accepted_at <= $2)
         ORDER BY metrics.accepted_at DESC
         LIMIT $3 OFFSET $4`,
        [from, to, limit, offset]);
    return result.rows.map(row => toMetricsView(row, toJsonObject(row.failure_code_counts) as Record<string, number>));
}
