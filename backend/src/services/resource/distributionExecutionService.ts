import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { transaction } from '../../db/transaction.js';
import { canonicalJson, sha256Digest } from './dedupService.js';
import { findEffectiveFreezes, resolveCandidateFreezeScopes } from './freezeGate.js';

/**
 * M2 网盘执行服务：执行路由接管、共用外部操作记录、统一授权判定与未知结果对账。
 *
 * 对应[网盘执行与旧任务接管契约](../../../../docs/resource-m2-distribution-contract.md)：
 * - §1 所有写入口共用一套授权判定（§1.1 判定输入与结果、§1.2 动作矩阵）；
 * - §2 共用执行记录与幂等（`resource_execution_routes` / `resource_external_operations` / `resource_operation_attempts`）；
 * - §3 一次写入的事务和故障窗口（创建意图 → 领取 → 发送前 → 保存结果 → 独立核验 → 撤权竞态）；
 * - §4 存量任务接管（draining 代次切换、旧任务映射或阻塞原因）。
 *
 * 对应[总方案](../../../../docs/automated-resource-operations-platform-plan.md)：
 * - §3.2 运行组件（`DistributionWorker` / `CloudShareWorker`：未知状态不重发、执行代次防旧 worker 覆盖）；
 * - §3.4 核心不变量（单一写入口、版本与指纹、租约与代次、外部副作用可核对、审计追加）。
 *
 * 约束：
 * - 本模块不做任何网络调用与模型调用；提供方请求永远发生在事务之外、且由调用方发起；
 * - 判定时钟一律取数据库时钟（`clock_timestamp()`），绝不使用应用时钟；
 * - 客户端提交的账号归属、权限布尔值、路径与 AI 建议永不参与放行；
 * - 分享链接、提取码与凭据不进入幂等键、摘要、日志与审计行，只保留受限引用。
 */

/** 审计表名（总方案 §4.3.5）。 */
const AUDIT_TABLE = 'resource_audit_events';
/** 执行路由表名（网盘契约 §2）。 */
const ROUTE_TABLE = 'resource_execution_routes';
/** 共用外部操作表名（网盘契约 §2）。 */
const OPERATION_TABLE = 'resource_external_operations';
/** 操作尝试表名（网盘契约 §2）。 */
const ATTEMPT_TABLE = 'resource_operation_attempts';

export type ExecutionDb = Pool | PoolClient;

/** 执行路由状态（网盘契约 §2）。 */
export type RouteState = 'legacy' | 'draining' | 'managed' | 'paused';
/** 共用操作状态（网盘契约 §2）。 */
export type OperationState = 'reserved' | 'sending' | 'unknown' | 'reconciling' | 'confirmed' | 'failed' | 'cancelled';
/** 授权判定结果（网盘契约 §1.1）。 */
export type ExecutionDecisionKind = 'allow' | 'review' | 'deny' | 'wait';

/** 动作矩阵中的执行动作（网盘契约 §1.2）。 */
export const EXECUTION_ACTIONS = [
    'INSPECT', 'VERIFY', 'RECONCILE',
    'COPY', 'UPLOAD', 'RELAY_COPY',
    'CLEAN', 'BRAND',
    'CREATE_SHARE', 'REBUILD_SHARE',
    'PUBLISH', 'RESTORE',
    'REVOKE_SHARE', 'HIDE_SOURCE', 'UNPUBLISH',
] as const;
export type ExecutionAction = typeof EXECUTION_ACTIONS[number];

const ROUTE_STATES: readonly RouteState[] = ['legacy', 'draining', 'managed', 'paused'];
const OPERATION_STATES: readonly OperationState[] = [
    'reserved', 'sending', 'unknown', 'reconciling', 'confirmed', 'failed', 'cancelled',
];
/** 未完成状态：同一 `effect_key` 下最多存在一条（网盘契约 §2 部分唯一约束）。 */
const UNFINISHED_OPERATION_STATES: readonly OperationState[] = ['reserved', 'sending', 'unknown', 'reconciling'];

/** 判定有效期：过期决定必须重算（网盘契约 §1.1）。 */
export const EXECUTION_DECISION_TTL_MS = 300_000;
/** 目标路径最大长度。 */
const TARGET_PATH_MAX_LENGTH = 2048;
/** 受控处置动作：安全处置不因缺少发布许可、分享健康、预算或发布队列被拒绝（网盘契约 §1.2）。 */
const DISPOSAL_ACTIONS: readonly ExecutionAction[] = ['REVOKE_SHARE', 'HIDE_SOURCE', 'UNPUBLISH'];
/** 只读核对动作：只要已授权账号与指定对象的只读权限（网盘契约 §1.2）。 */
const READ_ONLY_ACTIONS: readonly ExecutionAction[] = ['INSPECT', 'VERIFY', 'RECONCILE'];
/** 可执行受权处置的角色。 */
const DISPOSAL_ROLES: readonly string[] = ['operator', 'admin', 'service', 'system'];
/** 判定认为来源已解析完成的状态。 */
const PARSED_STATES: readonly string[] = ['parsed', 'ready', 'completed', 'success'];

/** 服务端错误：携带机器可读 `code` 与 HTTP `statusCode`。 */
export class DistributionExecutionError extends Error {
    readonly statusCode: number;
    readonly code: string;
    /** 结构化上下文（如 `EXECUTION_ROUTE_CHANGED` 的原收据引用）。 */
    readonly detail: Record<string, unknown>;

    constructor(message: string, statusCode = 400, code = 'INVALID_REQUEST', detail: Record<string, unknown> = {}) {
        super(message);
        this.name = 'DistributionExecutionError';
        this.statusCode = statusCode;
        this.code = code;
        this.detail = detail;
    }
}

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isPool(db: ExecutionDb): db is Pool {
    // pg 的 PoolClient 也有 connect()，只能用 release() 区分：事务客户端有 release()，连接池没有。
    const candidate = db as unknown as { connect?: unknown; release?: unknown };
    return typeof candidate.connect === 'function' && typeof candidate.release !== 'function';
}

/** 只读句柄：连接池与事务客户端都提供 query。 */
function reader(db: ExecutionDb): PoolClient {
    return db as PoolClient;
}

/** 传入连接池时由本函数开启事务；传入客户端时调用方持有事务，异常由调用方回滚。 */
async function withTransaction<Result>(db: ExecutionDb, operation: (client: PoolClient) => Promise<Result>): Promise<Result> {
    if (isPool(db)) return transaction(db, operation);
    return operation(db as PoolClient);
}

function requireText(value: unknown, field: string, maxLength = 500): string {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
        throw new DistributionExecutionError(`${field} 无效`, 400, 'INVALID_INPUT');
    }
    return value.trim();
}

function optionalText(value: unknown, field: string, maxLength = 500): string | null {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string' || value.length > maxLength) {
        throw new DistributionExecutionError(`${field} 无效`, 400, 'INVALID_INPUT');
    }
    return value.trim();
}

function requireUuid(value: unknown, field: string): string {
    if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
        throw new DistributionExecutionError(`${field} 无效`, 400, 'INVALID_INPUT');
    }
    return value.toLowerCase();
}

function optionalUuid(value: unknown, field: string): string | null {
    if (value === undefined || value === null || value === '') return null;
    return requireUuid(value, field);
}

function toNumber(value: unknown): number {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : 0;
}

function ensureRouteState(value: unknown): RouteState {
    if (typeof value !== 'string' || !ROUTE_STATES.includes(value as RouteState)) {
        throw new DistributionExecutionError('执行路由状态无效', 400, 'INVALID_INPUT');
    }
    return value as RouteState;
}

function ensureOperationState(value: unknown): OperationState {
    if (typeof value !== 'string' || !OPERATION_STATES.includes(value as OperationState)) {
        throw new DistributionExecutionError('共用操作状态无效', 400, 'INVALID_INPUT');
    }
    return value as OperationState;
}

/** 固定字段顺序、带类型的规范化编码；数组与对象按固定顺序拼接，保证摘要可复现。 */
function canonicalTuple(values: readonly (string | number | boolean | null)[]): string {
    return values.map(value => {
        if (value === null) return 'null';
        if (typeof value === 'number') return `n:${value}`;
        if (typeof value === 'boolean') return `b:${value}`;
        return `s:${value}`;
    }).join('\u001f');
}

/** 由稳定键推导确定性 UUID（用于执行路由的审计实体 ID）。 */
function deterministicUuid(parts: readonly string[]): string {
    const hex = createHash('sha256').update(canonicalTuple(parts)).digest('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** 受限字段：分享链接、提取码与凭据不进入摘要、日志与审计行（网盘契约 §2）。 */
const RESTRICTED_KEYS = new Set([
    'shareurl', 'share_url', 'sharelink', 'share_link', 'extractioncode', 'extraction_code',
    'password', 'passcode', 'pwd', 'secret', 'credential', 'credentials', 'cookie',
    'session', 'authorization', 'accesstoken', 'refreshtoken', 'apikey', 'privatekey',
]);
/** 分享链接形态：即使键名未命中也要按受限引用处理。 */
const SHARE_LINK_PATTERN = /(?:pan\.quark\.cn|pan\.baidu\.com|\/s\/[A-Za-z0-9_-]{6,})/i;

/** 递归脱敏：受限字段与分享链接只保留占位引用。 */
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

/** 读取数据库时钟：判定与有效期一律以数据库时间为准。 */
async function databaseClock(client: PoolClient): Promise<string> {
    const result = await client.query<{ now: Date | string }>('SELECT clock_timestamp() AS now');
    const value = result.rows[0]?.now;
    const parsed = value instanceof Date ? value : new Date(String(value));
    if (Number.isNaN(parsed.getTime())) throw new DistributionExecutionError('无法读取数据库时钟', 500, 'DATABASE_CLOCK_UNAVAILABLE');
    return parsed.toISOString();
}

function parseTimestamp(value: unknown, field: string): string {
    if (value instanceof Date) return value.toISOString();
    if (typeof value === 'string' && value.trim()) {
        const parsed = new Date(value.trim());
        if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
    }
    throw new DistributionExecutionError(`${field} 无效`, 400, 'INVALID_INPUT');
}

// ---------------------------------------------------------------------------
// 纯函数一：目标路径规范化
// ---------------------------------------------------------------------------

/**
 * 规范化目标目录（总方案 §10.3、网盘契约 §2）。
 *
 * - 折叠重复斜杠、去掉尾部斜杠；
 * - 解析 `.` 与 `..`，`..` 不得逃出根目录（逃逸直接拒绝）；
 * - 保留 Unicode（按 NFC 归一），拒绝控制字符与反斜杠；
 * - 规范形态是以 `/` 开头的根相对路径，根目录为 `/`。
 */
export function normalizeTargetPath(path: string): string {
    if (typeof path !== 'string') throw new DistributionExecutionError('目标路径无效', 400, 'INVALID_TARGET_PATH');
    const raw = path.normalize('NFC').trim();
    if (!raw) throw new DistributionExecutionError('目标路径不能为空', 400, 'INVALID_TARGET_PATH');
    if (raw.length > TARGET_PATH_MAX_LENGTH) throw new DistributionExecutionError('目标路径过长', 400, 'INVALID_TARGET_PATH');
    if (/[\p{Cc}\p{Cs}]/u.test(raw)) throw new DistributionExecutionError('目标路径包含控制字符', 400, 'INVALID_TARGET_PATH');
    if (raw.includes('\\')) throw new DistributionExecutionError('目标路径不得包含反斜杠', 400, 'INVALID_TARGET_PATH');
    // 绝对路径逃逸：UNC 前缀与盘符一律拒绝。
    if (raw.startsWith('//') || /^[A-Za-z]:/.test(raw)) {
        throw new DistributionExecutionError('目标路径不得为绝对路径', 400, 'TARGET_PATH_ESCAPE');
    }
    const segments: string[] = [];
    for (const segment of raw.split('/')) {
        if (!segment || segment === '.') continue;
        if (segment === '..') {
            if (!segments.length) throw new DistributionExecutionError('目标路径不得逃出根目录', 400, 'TARGET_PATH_ESCAPE');
            segments.pop();
            continue;
        }
        segments.push(segment);
    }
    return `/${segments.join('/')}`;
}

/** 判断路径是否位于根目录之下。 */
function isUnderRoot(path: string, root: string): boolean {
    if (root === '/') return true;
    return path === root || path.startsWith(`${root}/`);
}

// ---------------------------------------------------------------------------
// 纯函数二：效果键（远端互斥）
// ---------------------------------------------------------------------------

/** 效果键种类：复制写入与分享写入。 */
export type EffectKeyKind = 'copy' | 'share';

export interface EffectKeyInput {
    kind: EffectKeyKind;
    provider: string;
    /** 真实存储账号 UUID（中转的每一跳使用各自的账号，因此各自成键）。 */
    accountId: string;
    /** 复制写入的规范化目标路径。 */
    targetPath?: string | null;
    /** 分享写入的已核验对象引用。 */
    objectRef?: string | null;
    /** 分享用途。 */
    sharePurpose?: string | null;
}

export interface EffectKeyParts {
    kind: EffectKeyKind;
    provider: string;
    accountId: string;
    actionGroup: 'CONTENT' | 'SHARE';
    targetPath: string | null;
    objectRef: string | null;
    sharePurpose: string | null;
}

export interface EffectKey {
    /** `sha256:<hex>` 形式的确定性键。 */
    key: string;
    /** 键的结构化构成，便于排查与审计。 */
    parts: EffectKeyParts;
}

/**
 * 计算效果键：标识“可能冲突的同一次远端写入”（网盘契约 §2）。
 *
 * - 复制：提供方 + 账号 UUID + 规范化目标路径 + 写入动作组；
 * - 分享：提供方 + 账号 + 已核验对象 + 分享用途；
 * - 严禁把 Worker 名、候选 ID、队列名或随机请求号写进键：否则两个写入口会绕过互斥。
 */
export function computeEffectKey(input: EffectKeyInput): EffectKey {
    const kind = input?.kind;
    if (kind !== 'copy' && kind !== 'share') {
        throw new DistributionExecutionError('效果键种类无效', 400, 'INVALID_INPUT');
    }
    const provider = requireText(input.provider, '提供方', 50).toLowerCase();
    const accountId = requireUuid(input.accountId, '存储账号 ID');
    let parts: EffectKeyParts;
    if (kind === 'copy') {
        parts = {
            kind,
            provider,
            accountId,
            actionGroup: 'CONTENT',
            targetPath: normalizeTargetPath(requireText(input.targetPath, '目标路径', TARGET_PATH_MAX_LENGTH)),
            objectRef: null,
            sharePurpose: null,
        };
    } else {
        parts = {
            kind,
            provider,
            accountId,
            actionGroup: 'SHARE',
            targetPath: null,
            objectRef: requireText(input.objectRef, '已核验对象', 512),
            sharePurpose: requireText(input.sharePurpose, '分享用途', 100),
        };
    }
    const key = sha256Digest(canonicalTuple([
        'effect-key-v1',
        parts.kind,
        parts.provider,
        parts.accountId,
        parts.actionGroup,
        parts.targetPath,
        parts.objectRef,
        parts.sharePurpose,
    ]));
    return { key, parts };
}

// ---------------------------------------------------------------------------
// 纯函数三：业务幂等键
// ---------------------------------------------------------------------------

export interface OperationKeyInput {
    effectKey: string;
    action: string;
    /** 完整清单指纹。 */
    manifestFingerprint?: string | null;
    /** 目标内容版本。 */
    targetContentVersion?: string | null;
    /** 分享受众。 */
    shareAudience?: string | null;
    /** 分享期限。 */
    shareExpiresAt?: string | null;
    /** 授权复用范围。 */
    authorizationScope?: string | null;
    /** 显式重建代次。 */
    rebuildGeneration?: number | null;
}

/**
 * 计算业务幂等键（网盘契约 §2）。
 *
 * 固定字段顺序、带类型的规范化编码，覆盖效果键、动作、清单指纹、目标内容版本、
 * 分享受众及期限、授权复用范围与显式重建代次。重试沿用同一键；
 * 清单或受众变化必然产生不同的键。
 */
export function computeOperationKey(input: OperationKeyInput): string {
    const effectKey = requireText(input?.effectKey, '效果键', 200);
    const action = requireText(input?.action, '执行动作', 64);
    const rebuildGeneration = input.rebuildGeneration ?? null;
    if (rebuildGeneration !== null && !Number.isSafeInteger(rebuildGeneration)) {
        throw new DistributionExecutionError('重建代次无效', 400, 'INVALID_INPUT');
    }
    return sha256Digest(canonicalTuple([
        'operation-key-v1',
        effectKey,
        action,
        optionalText(input.manifestFingerprint, '清单指纹', 200),
        optionalText(input.targetContentVersion, '目标内容版本', 200),
        optionalText(input.shareAudience, '分享受众', 200),
        optionalText(input.shareExpiresAt, '分享期限', 100),
        optionalText(input.authorizationScope, '授权复用范围', 200),
        rebuildGeneration,
    ]));
}

// ---------------------------------------------------------------------------
// 纯函数四：统一授权判定
// ---------------------------------------------------------------------------

export interface ExecutionActor {
    /** 服务端身份标识。 */
    identity: string;
    /** 服务端角色。 */
    role: string;
}

export interface ExecutionPolicyRevision {
    id: string;
    revision?: number | null;
    scope?: Record<string, unknown> | null;
    actions?: Record<string, string> | null;
    rightsEvidence?: Record<string, unknown> | null;
    validFrom?: string | null;
    validUntil?: string | null;
}

export interface ExecutionEvidence {
    candidateId?: string | null;
    candidateApproved?: boolean | null;
    candidateResourceType?: string | null;
    reviewVersion?: number | null;
    sourceRevision?: string | null;
    latestParseState?: string | null;
    masterId?: string | null;
    editionId?: string | null;
    assetSetId?: string | null;
    manifestFingerprint?: string | null;
    deliverySelectionVersion?: number | null;
    routeGeneration?: number | null;
    /** 业务目标 ID（分发目标、分享对象等）。 */
    targetId?: string | null;
    /** 规范化目标路径。 */
    targetPath?: string | null;
    advertising?: boolean | null;
    commercial?: boolean | null;
    estimatedFileCount?: number | null;
    estimatedBytes?: number | null;
}

export interface ExecutionBlocking {
    paused?: boolean | null;
    complaint?: boolean | null;
    frozen?: boolean | null;
    manualTakedown?: boolean | null;
    authorizationWithdrawn?: boolean | null;
    sourceConflict?: boolean | null;
    targetUnverifiable?: boolean | null;
    inFlightUnknown?: boolean | null;
    accountSessionAnomaly?: boolean | null;
    quotaExhausted?: boolean | null;
    rateLimited?: boolean | null;
    publicationQueueMissing?: boolean | null;
    shareHealthy?: boolean | null;
}

export interface ExecutionPilotLimits {
    enabled?: boolean | null;
    maxFiles?: number | null;
    maxBytes?: number | null;
}

export interface ExecutionContext {
    /** 数据库时钟（由 DB 层以 `clock_timestamp()` 填充）；应用时钟不得使用。 */
    now: string;
    actor?: ExecutionActor | null;
    sourceId?: string | null;
    siteKey?: string | null;
    provider?: string | null;
    /** 实际存储账号 UUID。 */
    accountId?: string | null;
    /** 允许的目标根目录。 */
    allowedTargetRoots?: readonly string[] | null;
    pilot?: ExecutionPilotLimits | null;
    /** 生效的策略修订（服务端读取）。 */
    policyRevisions?: readonly ExecutionPolicyRevision[] | null;
    evidence?: ExecutionEvidence | null;
    blocking?: ExecutionBlocking | null;
    /** 客户端提交内容：仅作记录，永不参与判定。 */
    clientClaims?: Record<string, unknown> | null;
}

export interface ExecutionDecision {
    decision: ExecutionDecisionKind;
    reasonCodes: string[];
    decisionId: string;
    policyRevisionIds: string[];
    evidenceRefs: string[];
    checkedAt: string;
    validUntil: string;
    inputDigest: string;
    routeGeneration: number;
    /** 只有 `allow` 才允许创建新的外部写入。 */
    allowsExternalWrite: boolean;
}

/** 动作到所需策略权限的映射（网盘契约 §1.2 与总方案 §3.3 的 A1 动作集）。 */
function requiredPolicyActions(action: ExecutionAction, evidence: ExecutionEvidence): string[] {
    switch (action) {
        case 'COPY':
        case 'UPLOAD':
        case 'RELAY_COPY':
            return ['copy'];
        case 'CLEAN':
            return ['modify'];
        case 'BRAND':
            return evidence.advertising === true ? ['modify', 'insertAds'] : ['modify'];
        case 'CREATE_SHARE':
        case 'REBUILD_SHARE':
            return ['redistribute'];
        case 'PUBLISH':
        case 'RESTORE':
            return evidence.commercial === true ? ['redistribute', 'commercialUse'] : ['redistribute'];
        // 只读核对与受控处置不需要发布类权限。
        case 'INSPECT':
        case 'VERIFY':
        case 'RECONCILE':
        case 'REVOKE_SHARE':
        case 'HIDE_SOURCE':
        case 'UNPUBLISH':
            return [];
    }
}

function isDisposalAction(action: ExecutionAction): boolean {
    return DISPOSAL_ACTIONS.includes(action);
}

function isReadOnlyAction(action: ExecutionAction): boolean {
    return READ_ONLY_ACTIONS.includes(action);
}

/** 策略有效期：数据库时钟必须落在有效区间内。 */
function policyWindow(revision: ExecutionPolicyRevision, now: string): { valid: boolean; expired: boolean } {
    const scope = (revision.scope ?? {}) as Record<string, unknown>;
    const from = typeof scope.validFrom === 'string' ? Date.parse(scope.validFrom) : Number.NaN;
    const until = typeof scope.validUntil === 'string' ? Date.parse(scope.validUntil) : Number.NaN;
    const nowMs = Date.parse(now);
    if (!Number.isFinite(from) && !Number.isFinite(until)) return { valid: true, expired: false };
    if (Number.isFinite(from) && nowMs < from) return { valid: false, expired: false };
    if (Number.isFinite(until) && nowMs >= until) return { valid: false, expired: true };
    return { valid: true, expired: false };
}

/** 权利证据：必须覆盖所需动作且在有效期内。 */
function rightsEvidenceCovers(
    evidence: Record<string, unknown> | null | undefined,
    required: readonly string[],
    now: string,
): { ok: boolean; reason: string } {
    if (!evidence || typeof evidence !== 'object') return { ok: false, reason: 'RIGHTS_EVIDENCE_MISSING' };
    const covered = Array.isArray(evidence.actions) ? evidence.actions.map(item => String(item)) : [];
    if (required.some(action => !covered.includes(action))) return { ok: false, reason: 'RIGHTS_EVIDENCE_MISSING' };
    const from = typeof evidence.validFrom === 'string' ? Date.parse(evidence.validFrom) : Number.NaN;
    const until = typeof evidence.validUntil === 'string' ? Date.parse(evidence.validUntil) : Number.NaN;
    const nowMs = Date.parse(now);
    if (Number.isFinite(from) && nowMs < from) return { ok: false, reason: 'RIGHTS_EVIDENCE_NOT_EFFECTIVE' };
    if (Number.isFinite(until) && nowMs >= until) return { ok: false, reason: 'RIGHTS_EVIDENCE_EXPIRED' };
    return { ok: true, reason: '' };
}

/** 策略范围：必须覆盖站点与资源类型。 */
function policyScopeCovers(
    scope: Record<string, unknown> | null | undefined,
    siteKey: string | null,
    resourceType: string | null,
): boolean {
    const source = (scope ?? {}) as Record<string, unknown>;
    const scopeSite = typeof source.siteKey === 'string' ? source.siteKey : null;
    if (scopeSite && siteKey && scopeSite !== siteKey) return false;
    const types = Array.isArray(source.resourceTypes) ? source.resourceTypes.map(item => String(item)) : null;
    if (types && types.length && resourceType && !types.includes(resourceType)) return false;
    return true;
}

/** 计算判定输入摘要：只覆盖真正参与判定的服务端事实（不含时钟与客户端声明）。 */
export function computeExecutionInputDigest(context: ExecutionContext, action: ExecutionAction): string {
    const ctx = context ?? ({} as ExecutionContext);
    const evidence = ctx.evidence ?? {};
    const blocking = ctx.blocking ?? {};
    const actor = ctx.actor ?? null;
    const roots = [...new Set((ctx.allowedTargetRoots ?? [])
        .filter(root => typeof root === 'string' && root.trim())
        .map(root => normalizeTargetPath(root)))].sort();
    const revisions = (ctx.policyRevisions ?? []).map(revision => ({
        id: revision.id,
        revision: revision.revision ?? null,
        scope: revision.scope ?? null,
        actions: revision.actions ?? null,
        rightsEvidence: revision.rightsEvidence ?? null,
        validFrom: revision.validFrom ?? null,
        validUntil: revision.validUntil ?? null,
    }));
    return sha256Digest(canonicalTuple([
        'execution-decision-v1',
        action,
        actor?.identity ?? null,
        actor?.role ?? null,
        ctx.sourceId ?? null,
        ctx.siteKey ?? null,
        ctx.provider ?? null,
        ctx.accountId ?? null,
        roots.join('/'),
        canonicalJson(ctx.pilot ?? null),
        canonicalJson(revisions),
        canonicalJson({
            candidateId: evidence.candidateId ?? null,
            candidateApproved: evidence.candidateApproved ?? null,
            candidateResourceType: evidence.candidateResourceType ?? null,
            reviewVersion: evidence.reviewVersion ?? null,
            sourceRevision: evidence.sourceRevision ?? null,
            latestParseState: evidence.latestParseState ?? null,
            masterId: evidence.masterId ?? null,
            editionId: evidence.editionId ?? null,
            assetSetId: evidence.assetSetId ?? null,
            manifestFingerprint: evidence.manifestFingerprint ?? null,
            deliverySelectionVersion: evidence.deliverySelectionVersion ?? null,
            routeGeneration: evidence.routeGeneration ?? null,
            targetId: evidence.targetId ?? null,
            targetPath: evidence.targetPath ?? null,
            advertising: evidence.advertising ?? null,
            commercial: evidence.commercial ?? null,
            estimatedFileCount: evidence.estimatedFileCount ?? null,
            estimatedBytes: evidence.estimatedBytes ?? null,
        }),
        canonicalJson({
            paused: blocking.paused ?? null,
            complaint: blocking.complaint ?? null,
            frozen: blocking.frozen ?? null,
            manualTakedown: blocking.manualTakedown ?? null,
            authorizationWithdrawn: blocking.authorizationWithdrawn ?? null,
            sourceConflict: blocking.sourceConflict ?? null,
            targetUnverifiable: blocking.targetUnverifiable ?? null,
            inFlightUnknown: blocking.inFlightUnknown ?? null,
            accountSessionAnomaly: blocking.accountSessionAnomaly ?? null,
            quotaExhausted: blocking.quotaExhausted ?? null,
            rateLimited: blocking.rateLimited ?? null,
            publicationQueueMissing: blocking.publicationQueueMissing ?? null,
            shareHealthy: blocking.shareHealthy ?? null,
        }),
    ]));
}

/**
 * 统一授权判定（网盘契约 §1.1）。
 *
 * 判定顺序固定：
 * 1. 明确拒绝优先（策略显式拒绝、冻结、投诉、手工下架、授权撤回、来源冲突、跨范围目标）；
 * 2. 临时状态进入 `wait`（配额、限流、暂停新增、在途结果未知、账号会话异常）；
 * 3. 证据缺失或身份不明进入 `review`；
 * 4. 其余为 `allow`。
 *
 * 受控处置动作（`REVOKE_SHARE` / `HIDE_SOURCE` / `UNPUBLISH`）不因缺少发布许可、
 * 分享健康、预算或发布队列被拒绝：安全处置始终允许进入判定。
 */
export function evaluateExecution(context: ExecutionContext, action: ExecutionAction): ExecutionDecision {
    if (!EXECUTION_ACTIONS.includes(action)) {
        throw new DistributionExecutionError('执行动作无效', 400, 'INVALID_INPUT');
    }
    const ctx = context ?? ({} as ExecutionContext);
    const now = parseTimestamp(ctx.now, '判定时间');
    const evidence = ctx.evidence ?? {};
    const blocking = ctx.blocking ?? {};
    const actor = ctx.actor ?? null;
    const disposal = isDisposalAction(action);
    const readOnly = isReadOnlyAction(action);
    const creation = !disposal && !readOnly;

    const denyReasons: string[] = [];
    const waitReasons: string[] = [];
    const reviewReasons: string[] = [];
    const policyRevisionIds: string[] = [];
    const evidenceRefs: string[] = [];

    // 1) 服务端身份：客户端声明永不参与。
    const identityKnown = Boolean(actor && actor.identity && actor.identity.trim() && actor.role && actor.role.trim());
    if (!identityKnown) reviewReasons.push('IDENTITY_UNKNOWN');
    if (disposal) {
        const role = (actor?.role ?? '').trim().toLowerCase();
        if (!DISPOSAL_ROLES.includes(role)) reviewReasons.push('DISPOSAL_ROLE_REQUIRED');
    }

    // 2) 存储账号与目标根目录范围。
    const accountId = optionalText(ctx.accountId, '存储账号 ID', 64);
    if (!accountId) reviewReasons.push('ACCOUNT_UNKNOWN');
    const roots = [...new Set((ctx.allowedTargetRoots ?? [])
        .filter(root => typeof root === 'string' && root.trim())
        .map(root => normalizeTargetPath(root)))].sort();
    let targetPath: string | null = null;
    if (evidence.targetPath) {
        try {
            targetPath = normalizeTargetPath(evidence.targetPath);
        } catch {
            reviewReasons.push('TARGET_PATH_INVALID');
        }
    }
    if (targetPath && roots.length && !roots.some(root => isUnderRoot(targetPath as string, root))) {
        denyReasons.push('TARGET_SCOPE_MISMATCH');
    }

    // 3) 策略修订：窗口、范围、权限与权利证据（仅创建类动作需要发布类权限）。
    const requiredActions = requiredPolicyActions(action, evidence);
    if (requiredActions.length) {
        let granted = false;
        for (const revision of ctx.policyRevisions ?? []) {
            const window = policyWindow(revision, now);
            if (!window.valid) {
                reviewReasons.push(window.expired ? 'POLICY_REVISION_EXPIRED' : 'POLICY_REVISION_NOT_EFFECTIVE');
                continue;
            }
            if (!policyScopeCovers(revision.scope, ctx.siteKey ?? null, evidence.candidateResourceType ?? null)) {
                reviewReasons.push('POLICY_SCOPE_MISMATCH');
                continue;
            }
            const actions = revision.actions ?? {};
            if (requiredActions.some(required => actions[required] === 'deny')) {
                denyReasons.push('POLICY_ACTION_DENIED');
                policyRevisionIds.push(revision.id);
                break;
            }
            if (!requiredActions.every(required => actions[required] === 'allow')) {
                reviewReasons.push('POLICY_PERMISSION_MISSING');
                policyRevisionIds.push(revision.id);
                continue;
            }
            const rights = rightsEvidenceCovers(revision.rightsEvidence, requiredActions, now);
            if (!rights.ok) {
                reviewReasons.push(rights.reason);
                policyRevisionIds.push(revision.id);
                continue;
            }
            granted = true;
            policyRevisionIds.push(revision.id);
            break;
        }
        if (!granted && !denyReasons.includes('POLICY_ACTION_DENIED') && !reviewReasons.includes('POLICY_PERMISSION_MISSING')) {
            reviewReasons.push('POLICY_PERMISSION_MISSING');
        }
    }

    // 4) 业务证据。
    if (creation) {
        if (!evidence.candidateId) reviewReasons.push('EVIDENCE_CANDIDATE_MISSING');
        if (evidence.candidateApproved !== true) reviewReasons.push('CANDIDATE_NOT_APPROVED');
        if (!evidence.sourceRevision) reviewReasons.push('EVIDENCE_SOURCE_REVISION_MISSING');
        if (!evidence.latestParseState || !PARSED_STATES.includes(evidence.latestParseState)) {
            reviewReasons.push('SOURCE_PARSE_STATE_INVALID');
        }
        if (!evidence.masterId || !evidence.editionId) reviewReasons.push('EVIDENCE_MASTER_EDITION_MISSING');
        if (!evidence.assetSetId || !evidence.manifestFingerprint) reviewReasons.push('EVIDENCE_ASSET_SET_MISSING');
        if (evidence.deliverySelectionVersion === undefined || evidence.deliverySelectionVersion === null) {
            reviewReasons.push('EVIDENCE_DELIVERY_SELECTION_MISSING');
        }
        if (evidence.routeGeneration === undefined || evidence.routeGeneration === null) {
            reviewReasons.push('EVIDENCE_ROUTE_GENERATION_MISSING');
        }
        if (!roots.length) reviewReasons.push('EVIDENCE_TARGET_ROOTS_MISSING');
        if (!targetPath) reviewReasons.push('EVIDENCE_TARGET_PATH_MISSING');
    }
    if (readOnly && !evidence.targetId && !targetPath) reviewReasons.push('EVIDENCE_TARGET_MISSING');
    if (disposal && !evidence.targetId) reviewReasons.push('ATTRIBUTION_UNCLEAR');

    // 5) 试点限制：只约束新的外部写入，受控处置不受预算限制。
    const pilot = ctx.pilot ?? null;
    if (pilot && pilot.enabled === true && !disposal) {
        const maxFiles = pilot.maxFiles ?? null;
        const maxBytes = pilot.maxBytes ?? null;
        if (maxFiles !== null && (evidence.estimatedFileCount ?? 0) > maxFiles) reviewReasons.push('PILOT_LIMIT_EXCEEDED');
        if (maxBytes !== null && (evidence.estimatedBytes ?? 0) > maxBytes) reviewReasons.push('PILOT_LIMIT_EXCEEDED');
    }

    // 6) 阻断条件。
    if (!disposal) {
        if (blocking.frozen === true) denyReasons.push('FROZEN_BLOCKED');
        if (blocking.complaint === true) denyReasons.push('COMPLAINT_BLOCKED');
        if (blocking.manualTakedown === true) denyReasons.push('MANUAL_TAKEDOWN');
        if (blocking.authorizationWithdrawn === true) denyReasons.push('AUTHORIZATION_WITHDRAWN');
        if (blocking.sourceConflict === true) denyReasons.push('SOURCE_CONFLICT');
        if (blocking.paused === true) waitReasons.push('EXECUTION_PAUSED');
        if (blocking.quotaExhausted === true) waitReasons.push('QUOTA_EXHAUSTED');
        if (blocking.rateLimited === true) waitReasons.push('RATE_LIMITED');
        if (blocking.inFlightUnknown === true) waitReasons.push('IN_FLIGHT_UNKNOWN_RESULT');
    }
    // 目标不可核验只阻断需要核验的写入；受控处置即使无法核验也要继续。
    if (blocking.targetUnverifiable === true && !disposal) reviewReasons.push('TARGET_UNVERIFIABLE');
    if (blocking.accountSessionAnomaly === true) waitReasons.push('ACCOUNT_SESSION_ANOMALY');
    if (blocking.publicationQueueMissing === true && (action === 'PUBLISH' || action === 'RESTORE')) {
        reviewReasons.push('PUBLICATION_QUEUE_MISSING');
    }

    // 7) 汇总：明确拒绝优先，其次临时等待，再次证据不足。
    let decision: ExecutionDecisionKind;
    if (denyReasons.length) decision = 'deny';
    else if (waitReasons.length) decision = 'wait';
    else if (reviewReasons.length) decision = 'review';
    else decision = 'allow';

    const reasonCodes = [...new Set([...denyReasons, ...waitReasons, ...reviewReasons])];
    const inputDigest = computeExecutionInputDigest(ctx, action);
    const decisionId = sha256Digest(`decision-v1:${inputDigest}`);
    const checkedAtMs = Date.parse(now);
    const validUntil = new Date(checkedAtMs + EXECUTION_DECISION_TTL_MS).toISOString();
    const routeGeneration = evidence.routeGeneration ?? 0;

    if (evidence.candidateId) evidenceRefs.push(`candidate:${evidence.candidateId}#${evidence.reviewVersion ?? 0}`);
    if (evidence.sourceRevision) evidenceRefs.push(`source-revision:${evidence.sourceRevision}`);
    if (evidence.masterId) evidenceRefs.push(`master:${evidence.masterId}`);
    if (evidence.editionId) evidenceRefs.push(`edition:${evidence.editionId}`);
    if (evidence.assetSetId) evidenceRefs.push(`asset-set:${evidence.assetSetId}#${evidence.manifestFingerprint ?? ''}`);
    if (evidence.deliverySelectionVersion !== undefined && evidence.deliverySelectionVersion !== null) {
        evidenceRefs.push(`delivery-selection:${evidence.deliverySelectionVersion}`);
    }
    if (evidence.targetId) evidenceRefs.push(`target:${evidence.targetId}`);
    for (const revisionId of policyRevisionIds) evidenceRefs.push(`policy:${revisionId}`);

    return {
        decision,
        reasonCodes,
        decisionId,
        policyRevisionIds: [...new Set(policyRevisionIds)],
        evidenceRefs,
        checkedAt: now,
        validUntil,
        inputDigest,
        routeGeneration,
        allowsExternalWrite: decision === 'allow',
    };
}

/** 判定是否已过期；过期决定必须重算（网盘契约 §1.1）。 */
export function isDecisionExpired(decision: ExecutionDecision, now: string | Date): boolean {
    const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
    const untilMs = Date.parse(decision.validUntil);
    if (Number.isNaN(nowMs) || Number.isNaN(untilMs)) return true;
    return nowMs >= untilMs;
}

// ---------------------------------------------------------------------------
// 纯函数五：未知结果分类
// ---------------------------------------------------------------------------

export interface UnknownOutcomeInput {
    /** 请求发出前记录到的操作状态。 */
    recordedState?: OperationState | null;
    /** 请求是否已经被标记为 `sending`。 */
    markedSending?: boolean | null;
    /** 提供方是否明确拒绝。 */
    providerRejected?: boolean | null;
    /** 是否能证明没有写入远端。 */
    nonExecutionProven?: boolean | null;
    /** 拒绝是否可重试。 */
    retryable?: boolean | null;
    /** 是否已知提供方任务 ID（可只读轮询）。 */
    providerTaskId?: string | null;
}

export interface UnknownOutcome {
    /** 操作应落到的状态。 */
    state: OperationState;
    reasonCode: string;
    /** 是否必须先对账再继续。 */
    requiresReconciliation: boolean;
    /** 是否允许用同一业务键重发。 */
    allowsResend: boolean;
    detail: string;
}

/**
 * 未知结果分类（网盘契约 §3 故障窗口表）。
 *
 * - 未进入 `sending` 即失去租约：回收 `reserved`，可重新领取；
 * - 已记 `sending`：一律 `unknown`，绝不按普通失败处理；
 * - 提供方明确拒绝且证明未写入：按可重试或最终失败分类；
 * - 已知任务 ID 但轮询失败：只允许只读轮询，无法判定时仍为 `unknown`。
 */
export function classifyUnknownOutcome(input: UnknownOutcomeInput): UnknownOutcome {
    const state = input?.recordedState ?? null;
    const markedSending = input?.markedSending === true || state === 'sending';
    if (!markedSending && (state === null || state === 'reserved' || state === 'cancelled')) {
        return {
            state: 'reserved',
            reasonCode: 'RESERVATION_RECLAIMABLE',
            requiresReconciliation: false,
            allowsResend: true,
            detail: '请求未记录为 sending，保留的预约可被回收并重新核验门禁',
        };
    }
    if (input?.providerRejected === true && input?.nonExecutionProven === true) {
        return input.retryable === false
            ? {
                state: 'failed',
                reasonCode: 'PROVIDER_REJECTED_FINAL',
                requiresReconciliation: false,
                allowsResend: false,
                detail: '提供方明确拒绝且已证明未写入远端，按最终失败处理',
            }
            : {
                state: 'failed',
                reasonCode: 'PROVIDER_REJECTED_RETRYABLE',
                requiresReconciliation: false,
                allowsResend: true,
                detail: '提供方明确拒绝且已证明未写入远端，按原键退避重试',
            };
    }
    if (markedSending) {
        return {
            state: 'unknown',
            reasonCode: 'UNKNOWN_REMOTE_STATE',
            requiresReconciliation: true,
            allowsResend: false,
            detail: '已记 sending，结果未知：必须先按回执与任务 ID 对账，不得重发',
        };
    }
    return {
        state: 'unknown',
        reasonCode: 'UNKNOWN_REMOTE_STATE',
        requiresReconciliation: true,
        allowsResend: false,
        detail: '无法证明未执行，维持阻塞并转人工工单',
    };
}

// ---------------------------------------------------------------------------
// 纯函数六：已确认操作的复用
// ---------------------------------------------------------------------------

export interface ConfirmedOperationView {
    state: OperationState;
    /** 授权复用范围。 */
    authorizationScope?: string | null;
    /** 清单指纹。 */
    manifestFingerprint?: string | null;
    /** 回读是否仍然有效。 */
    readbackValid?: boolean | null;
    verifiedAt?: string | null;
}

export interface ReuseIntent {
    authorizationScope?: string | null;
    manifestFingerprint?: string | null;
    /** 是否要求独立版本目录（不同清单必须使用独立版本目录）。 */
    requiresSeparateVersionDirectory?: boolean | null;
}

export interface ReuseDecision {
    reusable: boolean;
    reasonCode: string;
    /** 是否必须写入独立版本目录。 */
    requiresSeparateVersionDirectory: boolean;
}

/**
 * 判断已确认操作能否复用（网盘契约 §2）。
 *
 * 只有授权复用范围一致且回读仍然有效时才可复用；清单不同必须使用独立版本目录，
 * 不能直接覆盖正在被分享的副本。
 */
export function canReuseConfirmedOperation(existing: ConfirmedOperationView, intent: ReuseIntent): ReuseDecision {
    if (!existing || existing.state !== 'confirmed') {
        return { reusable: false, reasonCode: 'OPERATION_NOT_CONFIRMED', requiresSeparateVersionDirectory: false };
    }
    if (existing.readbackValid !== true) {
        return { reusable: false, reasonCode: 'READBACK_STALE', requiresSeparateVersionDirectory: false };
    }
    const scope = intent?.authorizationScope ?? null;
    const existingScope = existing.authorizationScope ?? null;
    if (scope !== existingScope) {
        return { reusable: false, reasonCode: 'AUTHORIZATION_SCOPE_MISMATCH', requiresSeparateVersionDirectory: false };
    }
    const manifest = intent?.manifestFingerprint ?? null;
    const existingManifest = existing.manifestFingerprint ?? null;
    if (manifest !== existingManifest) {
        return {
            reusable: false,
            reasonCode: 'MANIFEST_MISMATCH',
            requiresSeparateVersionDirectory: intent?.requiresSeparateVersionDirectory !== false,
        };
    }
    return { reusable: true, reasonCode: 'REUSABLE', requiresSeparateVersionDirectory: false };
}

// ---------------------------------------------------------------------------
// DB 层：执行路由
// ---------------------------------------------------------------------------

export interface ExecutionRoute {
    sourceType: string;
    sourceId: string;
    action: string;
    routeState: RouteState;
    generation: number;
    updatedBy: string | null;
    reason: string | null;
    createdAt: string;
    updatedAt: string;
}

export interface RouteKey {
    sourceType: string;
    sourceId: string;
    action: string;
}

export interface SwitchRouteInput extends RouteKey {
    routeState: RouteState;
    actor: string;
    reason: string;
    requestId?: string | null;
}

type RouteRow = {
    source_type: string;
    source_id: string;
    action: string;
    route_state: RouteState;
    generation: string;
    updated_by: string | null;
    reason: string | null;
    created_at: Date | string;
    updated_at: Date | string;
};

function toRoute(row: RouteRow): ExecutionRoute {
    return {
        sourceType: row.source_type,
        sourceId: row.source_id,
        action: row.action,
        routeState: row.route_state,
        generation: toNumber(row.generation),
        updatedBy: row.updated_by,
        reason: row.reason,
        createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
        updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
    };
}

function routeKeyOf(input: RouteKey): { sourceType: string; sourceId: string; action: string } {
    return {
        sourceType: requireText(input?.sourceType, '来源类型', 64),
        sourceId: requireUuid(input?.sourceId, '来源 ID'),
        action: requireText(input?.action, '执行动作', 64),
    };
}

/** 执行路由的审计实体 ID：路由没有单列 UUID，用稳定键推导。 */
export function routeEntityId(key: RouteKey): string {
    return deterministicUuid(['execution-route-v1', key.sourceType, key.sourceId, key.action]);
}

/**
 * 获取（必要时建立）执行路由并加行锁（网盘契约 §4）。
 *
 * 新路由初始为 `legacy`、代次 1，表示仍由旧执行器拥有。
 */
export async function acquireRoute(db: ExecutionDb, key: RouteKey): Promise<ExecutionRoute> {
    const client = reader(db);
    const normalized = routeKeyOf(key);
    const result = await client.query<RouteRow>(
        `INSERT INTO ${ROUTE_TABLE} (source_type, source_id, action, route_state, generation, created_at, updated_at)
         VALUES ($1, $2::uuid, $3, 'legacy', 1, now(), now())
         ON CONFLICT (source_type, source_id, action) DO UPDATE SET updated_at = ${ROUTE_TABLE}.updated_at
         RETURNING source_type, source_id, action, route_state, generation, updated_by, reason, created_at, updated_at`,
        [normalized.sourceType, normalized.sourceId, normalized.action]);
    return toRoute(result.rows[0]);
}

async function lockRoute(client: PoolClient, key: RouteKey): Promise<ExecutionRoute> {
    const normalized = routeKeyOf(key);
    const existing = await client.query<RouteRow>(
        `SELECT source_type, source_id, action, route_state, generation, updated_by, reason, created_at, updated_at
         FROM ${ROUTE_TABLE} WHERE source_type = $1 AND source_id = $2::uuid AND action = $3 FOR UPDATE`,
        [normalized.sourceType, normalized.sourceId, normalized.action]);
    if (existing.rows[0]) return toRoute(existing.rows[0]);
    const created = await client.query<RouteRow>(
        `INSERT INTO ${ROUTE_TABLE} (source_type, source_id, action, route_state, generation, created_at, updated_at)
         VALUES ($1, $2::uuid, $3, 'legacy', 1, now(), now())
         ON CONFLICT (source_type, source_id, action) DO UPDATE SET updated_at = ${ROUTE_TABLE}.updated_at
         RETURNING source_type, source_id, action, route_state, generation, updated_by, reason, created_at, updated_at`,
        [normalized.sourceType, normalized.sourceId, normalized.action]);
    return toRoute(created.rows[0]);
}

/**
 * 安全处置动作：只收缩曝光（撤回分享、隐藏来源、撤回文章）。
 *
 * 与存储高水位「只暂停新写入、保留撤回与下架」同一原则：
 * 执行路由处于 draining/paused 时，安全处置仍然放行。
 */
const SAFETY_EXECUTION_ACTIONS = new Set<ExecutionAction>(['REVOKE_SHARE', 'HIDE_SOURCE', 'UNPUBLISH']);

/**
 * 路由状态闸门（网盘契约 §2、§4.2、§4.5）。
 *
 * - `managed`：新执行器拥有该来源，可以创建与发送远端写入；
 * - `draining`：旧执行器正在接管存量任务，**不得新建**共用操作；
 * - `paused`：该来源已暂停写入；
 * - `legacy`：仍由旧执行器拥有，新执行器不得写入。
 *
 * 安全处置不受 draining/paused 阻断。
 */
export function assertRouteAllowsWrite(route: ExecutionRoute, action: ExecutionAction): void {
    if (route.routeState === 'managed') return;
    if (SAFETY_EXECUTION_ACTIONS.has(action)) return;
    if (route.routeState === 'draining') {
        throw new DistributionExecutionError('执行路由正在切换（draining），暂不接受新的远端写入', 409, 'EXECUTION_ROUTE_DRAINING', {
            routeState: route.routeState,
            routeGeneration: route.generation,
            action,
        });
    }
    if (route.routeState === 'paused') {
        throw new DistributionExecutionError('执行路由已暂停，暂不接受新的远端写入', 409, 'EXECUTION_ROUTE_PAUSED', {
            routeState: route.routeState,
            routeGeneration: route.generation,
            action,
        });
    }
    throw new DistributionExecutionError('执行路由尚未切换到 managed', 409, 'EXECUTION_ROUTE_NOT_MANAGED', {
        routeState: route.routeState,
        routeGeneration: route.generation,
        action,
    });
}

/**
 * 切换执行路由（网盘契约 §4 第 2、4、5 步）。
 *
 * 代次单调递增；新状态、操作者与理由一并落库并追加审计。
 */
export async function switchRoute(db: ExecutionDb, input: SwitchRouteInput): Promise<ExecutionRoute> {
    const normalized = routeKeyOf(input);
    const routeState = ensureRouteState(input.routeState);
    const actor = requireText(input.actor, '操作者', 200);
    const reason = requireText(input.reason, '切换理由', 500);
    const requestId = optionalUuid(input.requestId, '请求 ID');
    return withTransaction(db, async client => {
        const before = await lockRoute(client, normalized);
        const updated = await client.query<RouteRow>(
            `UPDATE ${ROUTE_TABLE} SET route_state = $4, generation = generation + 1, updated_by = $5, reason = $6, updated_at = now()
             WHERE source_type = $1 AND source_id = $2::uuid AND action = $3
             RETURNING source_type, source_id, action, route_state, generation, updated_by, reason, created_at, updated_at`,
            [normalized.sourceType, normalized.sourceId, normalized.action, routeState, actor, reason]);
        const after = toRoute(updated.rows[0]);
        await recordExecutionAudit(client, {
            entityType: 'execution_route',
            entityId: routeEntityId(normalized),
            action: 'EXECUTION_ROUTE_SWITCHED',
            actorType: 'operator',
            actorId: actor,
            requestId,
            before: { routeState: before.routeState, generation: before.generation },
            after: { routeState: after.routeState, generation: after.generation },
            reason,
        });
        return after;
    });
}

/** 查询某来源与动作的当前路由（不建行、不加锁）。 */
export async function readRoute(db: ExecutionDb, key: RouteKey): Promise<ExecutionRoute | null> {
    const client = reader(db);
    const normalized = routeKeyOf(key);
    const result = await client.query<RouteRow>(
        `SELECT source_type, source_id, action, route_state, generation, updated_by, reason, created_at, updated_at
         FROM ${ROUTE_TABLE} WHERE source_type = $1 AND source_id = $2::uuid AND action = $3`,
        [normalized.sourceType, normalized.sourceId, normalized.action]);
    return result.rows[0] ? toRoute(result.rows[0]) : null;
}

// ---------------------------------------------------------------------------
// DB 层：共用外部操作
// ---------------------------------------------------------------------------

export interface OperationIntent {
    effectKind: EffectKeyKind;
    provider: string;
    accountId: string;
    /** 复制写入的目标路径。 */
    targetPath?: string | null;
    /** 分享写入的已核验对象。 */
    objectRef?: string | null;
    /** 分享用途。 */
    sharePurpose?: string | null;
    manifestFingerprint?: string | null;
    targetContentVersion?: string | null;
    shareAudience?: string | null;
    shareExpiresAt?: string | null;
    authorizationScope?: string | null;
    rebuildGeneration?: number | null;
    /** 业务目标（分发目标 ID 等）。 */
    targetId?: string | null;
    /** 交付选择。 */
    deliverySelection?: { siteKey: string; editionId: string; version: number } | null;
    /** 预算估算。 */
    budget?: { estimatedBytes?: number | null; maxBytes?: number | null } | null;
}

export interface ExternalOperation {
    id: string;
    operationKey: string;
    effectKey: string;
    action: string;
    owner: string;
    routeGeneration: number;
    accountId: string | null;
    targetId: string | null;
    inputDigest: string;
    decisionId: string;
    state: OperationState;
    executionGeneration: number;
    leaseToken: string | null;
    leaseExpiresAt: string | null;
    providerTaskId: string | null;
    receiptRef: unknown;
    verifiedAt: string | null;
    lastErrorCode: string | null;
    lastError: string | null;
    createdAt: string;
    updatedAt: string;
}

type OperationRow = {
    id: string;
    operation_key: string;
    effect_key: string;
    action: string;
    owner: string;
    route_generation: string;
    account_id: string | null;
    target_id: string | null;
    input_digest: string;
    decision_id: string;
    state: OperationState;
    execution_generation: string;
    lease_token: string | null;
    lease_expires_at: Date | string | null;
    provider_task_id: string | null;
    receipt_ref: unknown;
    verified_at: Date | string | null;
    last_error_code: string | null;
    last_error: string | null;
    created_at: Date | string;
    updated_at: Date | string;
};

const OPERATION_COLUMNS = `id, operation_key, effect_key, action, owner, route_generation, account_id, target_id,
    input_digest, decision_id, state, execution_generation, lease_token, lease_expires_at, provider_task_id,
    receipt_ref, verified_at, last_error_code, last_error, created_at, updated_at`;

function toOperation(row: OperationRow): ExternalOperation {
    return {
        id: row.id,
        operationKey: row.operation_key,
        effectKey: row.effect_key,
        action: row.action,
        owner: row.owner,
        routeGeneration: toNumber(row.route_generation),
        accountId: row.account_id,
        targetId: row.target_id,
        inputDigest: row.input_digest,
        decisionId: row.decision_id,
        state: row.state,
        executionGeneration: toNumber(row.execution_generation),
        leaseToken: row.lease_token,
        leaseExpiresAt: row.lease_expires_at ? (row.lease_expires_at instanceof Date ? row.lease_expires_at.toISOString() : String(row.lease_expires_at)) : null,
        providerTaskId: row.provider_task_id,
        receiptRef: row.receipt_ref ?? null,
        verifiedAt: row.verified_at ? (row.verified_at instanceof Date ? row.verified_at.toISOString() : String(row.verified_at)) : null,
        lastErrorCode: row.last_error_code,
        lastError: row.last_error,
        createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
        updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
    };
}

export interface ReserveOperationInput {
    sourceType: string;
    sourceId: string;
    action: ExecutionAction;
    /** 授权判定输入；DB 层会用数据库时钟覆盖其中的 `now`。 */
    context: ExecutionContext;
    intent: OperationIntent;
    /** 执行者标识（共用操作的所有者）。 */
    owner: string;
    /** 调用方看到的路由代次；与数据库不一致时报 `EXECUTION_ROUTE_CHANGED`。 */
    expectedRouteGeneration?: number | null;
    /** 预演：只给出影响、预算与阻断原因，不写任何数据。 */
    dryRun?: boolean;
    requestId?: string | null;
    actor?: string | null;
}

export interface ReserveOperationPreview {
    dryRun: true;
    decision: ExecutionDecision;
    impact: { provider: string; accountId: string; targetPath: string | null; effectKey: string; operationKey: string };
    budget: { estimatedBytes: number | null; maxBytes: number | null; withinLimit: boolean | null };
    blockingReasons: string[];
    routeState: RouteState;
    routeGeneration: number;
}

export interface ReservedOperation {
    dryRun: false;
    operationId: string;
    operationKey: string;
    effectKey: string;
    state: OperationState;
    routeState: RouteState;
    routeGeneration: number;
    decision: ExecutionDecision;
    /** 命中同一业务键时返回原收据。 */
    idempotent: boolean;
    taskId: string | null;
    receipt: { operationId: string; operationKey: string; effectKey: string; state: OperationState; createdAt: string };
}

export type ReserveOperationResult = ReserveOperationPreview | ReservedOperation;

async function lockOperation(client: PoolClient, operationId: string): Promise<OperationRow> {
    const result = await client.query<OperationRow>(
        `SELECT ${OPERATION_COLUMNS} FROM ${OPERATION_TABLE} WHERE id = $1 FOR UPDATE`, [operationId]);
    if (!result.rows[0]) throw new DistributionExecutionError('共用操作不存在', 404, 'OPERATION_NOT_FOUND');
    return result.rows[0];
}

function effectKeyOfIntent(intent: OperationIntent): { key: string; parts: EffectKeyParts } {
    return computeEffectKey({
        kind: intent.effectKind,
        provider: intent.provider,
        accountId: intent.accountId,
        targetPath: intent.targetPath ?? null,
        objectRef: intent.objectRef ?? null,
        sharePurpose: intent.sharePurpose ?? null,
    });
}

/**
 * 创建意图（网盘契约 §3 第 1 步）。
 *
 * 在一个短事务内锁定执行路由、业务目标与交付选择，执行统一授权判定，
 * 按业务键查重，并创建或关联共用操作与待执行任务。
 *
 * - 重复成功请求只返回原收据；
 * - 相同业务键不同请求摘要返回 `409 OPERATION_CONFLICT`；
 * - `dryRun` 只给出影响、预算与阻断原因，不写任何数据。
 */
export async function reserveOperation(db: ExecutionDb, input: ReserveOperationInput): Promise<ReserveOperationResult> {
    const sourceType = requireText(input?.sourceType, '来源类型', 64);
    const sourceId = requireUuid(input?.sourceId, '来源 ID');
    const action = input?.action;
    if (!EXECUTION_ACTIONS.includes(action)) throw new DistributionExecutionError('执行动作无效', 400, 'INVALID_INPUT');
    const owner = requireText(input?.owner, '执行者', 200);
    const intent = input?.intent;
    if (!intent) throw new DistributionExecutionError('业务意图无效', 400, 'INVALID_INPUT');
    const requestId = optionalUuid(input.requestId, '请求 ID');
    const actor = optionalText(input.actor, '操作者', 200);
    // 账号与业务目标必须是稳定的 UUID，避免把账号标签写进共用操作。
    const accountId = requireUuid(intent.accountId, '存储账号 ID');
    const targetId = optionalUuid(intent.targetId, '业务目标 ID');
    const deliverySelection = intent.deliverySelection ? {
        siteKey: requireText(intent.deliverySelection.siteKey, '交付站点键', 100),
        editionId: requireUuid(intent.deliverySelection.editionId, '发行版本 ID'),
        version: intent.deliverySelection.version,
    } : null;

    const effect = effectKeyOfIntent(intent);
    const operationKey = computeOperationKey({
        effectKey: effect.key,
        action,
        manifestFingerprint: intent.manifestFingerprint ?? null,
        targetContentVersion: intent.targetContentVersion ?? null,
        shareAudience: intent.shareAudience ?? null,
        shareExpiresAt: intent.shareExpiresAt ?? null,
        authorizationScope: intent.authorizationScope ?? null,
        rebuildGeneration: intent.rebuildGeneration ?? null,
    });
    const inputDigest = sha256Digest(canonicalTuple([
        'reserve-operation-v1',
        operationKey,
        action,
        intent.provider.toLowerCase(),
        accountId,
        effect.parts.targetPath,
        effect.parts.objectRef,
        effect.parts.sharePurpose,
        intent.manifestFingerprint ?? null,
        intent.targetContentVersion ?? null,
        intent.shareAudience ?? null,
        intent.shareExpiresAt ?? null,
        intent.authorizationScope ?? null,
        intent.rebuildGeneration ?? null,
        targetId,
    ]));

    const routeKey: RouteKey = { sourceType, sourceId, action };
    const context: ExecutionContext = { ...(input.context ?? ({} as ExecutionContext)) };

    if (input.dryRun === true) {
        const client = reader(db);
        const now = await databaseClock(client);
        const route = await readRoute(client, routeKey);
        const decision = evaluateExecution({
            ...context,
            now,
            evidence: { ...(context.evidence ?? {}), routeGeneration: route?.generation ?? context.evidence?.routeGeneration ?? null },
        }, action);
        const estimatedBytes = intent.budget?.estimatedBytes ?? null;
        const maxBytes = intent.budget?.maxBytes ?? null;
        return {
            dryRun: true,
            decision,
            impact: {
                provider: intent.provider.toLowerCase(),
                accountId,
                targetPath: effect.parts.targetPath,
                effectKey: effect.key,
                operationKey,
            },
            budget: {
                estimatedBytes,
                maxBytes,
                withinLimit: estimatedBytes === null || maxBytes === null ? null : estimatedBytes <= maxBytes,
            },
            blockingReasons: decision.reasonCodes,
            routeState: route?.routeState ?? 'legacy',
            routeGeneration: route?.generation ?? 0,
        };
    }

    return withTransaction(db, async client => {
        // 1) 锁定执行路由。
        const route = await lockRoute(client, routeKey);
        if (input.expectedRouteGeneration !== undefined && input.expectedRouteGeneration !== null
            && route.generation !== input.expectedRouteGeneration) {
            throw new DistributionExecutionError('执行路由代次已变化', 409, 'EXECUTION_ROUTE_CHANGED', {
                routeGeneration: route.generation,
                expectedRouteGeneration: input.expectedRouteGeneration,
                receiptRef: await latestReceiptForRoute(client, sourceId, action, route.generation),
            });
        }
        if (route.routeState !== 'managed') {
            assertRouteAllowsWrite(route, action);
        }

        // 2) 锁定业务目标。
        if (targetId) {
            const target = await client.query<{ id: string; state: string }>(
                'SELECT id, state FROM resource_distribution_targets WHERE id = $1 FOR UPDATE', [targetId]);
            if (!target.rows[0]) {
                throw new DistributionExecutionError('业务目标不存在', 404, 'TARGET_NOT_FOUND', { targetId });
            }
        }

        // 3) 锁定交付选择并核对清单指纹。
        if (deliverySelection) {
            const selection = await client.query<{ manifest_digest: string; version: string }>(
                `SELECT manifest_digest, version FROM resource_delivery_selections
                 WHERE site_key = $1 AND edition_id = $2 FOR UPDATE`,
                [deliverySelection.siteKey, deliverySelection.editionId]);
            if (!selection.rows[0]) {
                throw new DistributionExecutionError('交付选择不存在', 404, 'DELIVERY_SELECTION_NOT_FOUND');
            }
            if (intent.manifestFingerprint && selection.rows[0].manifest_digest !== intent.manifestFingerprint) {
                throw new DistributionExecutionError('交付选择的清单已变化', 409, 'EXECUTION_MANIFEST_CHANGED', {
                    expected: intent.manifestFingerprint,
                    actual: selection.rows[0].manifest_digest,
                });
            }
        }

        // 4) 统一授权判定（数据库时钟）。
        const now = await databaseClock(client);
        const decision = evaluateExecution({ ...context, now, evidence: { ...(context.evidence ?? {}), routeGeneration: route.generation } }, action);
        if (decision.decision !== 'allow') {
            const status = decision.decision === 'deny' ? 403 : 409;
            const code = decision.decision === 'deny' ? 'EXECUTION_DENIED'
                : decision.decision === 'wait' ? 'EXECUTION_WAIT' : 'EXECUTION_REVIEW_REQUIRED';
            throw new DistributionExecutionError(`授权判定未放行：${decision.decision}`, status, code, {
                decisionId: decision.decisionId,
                reasonCodes: decision.reasonCodes,
            });
        }

        // 5) 业务键查重：同键同摘要返回原收据，同键不同摘要报冲突。
        const existing = await client.query<OperationRow>(
            `SELECT ${OPERATION_COLUMNS} FROM ${OPERATION_TABLE} WHERE operation_key = $1 FOR UPDATE`, [operationKey]);
        if (existing.rows[0]) {
            const row = existing.rows[0];
            if (row.input_digest !== inputDigest) {
                throw new DistributionExecutionError('相同业务键对应的请求摘要不同', 409, 'OPERATION_CONFLICT', {
                    operationId: row.id,
                    operationKey,
                });
            }
            const operation = toOperation(row);
            return {
                dryRun: false,
                operationId: operation.id,
                operationKey: operation.operationKey,
                effectKey: operation.effectKey,
                state: operation.state,
                routeState: route.routeState,
                routeGeneration: route.generation,
                decision,
                idempotent: true,
                taskId: null,
                receipt: {
                    operationId: operation.id,
                    operationKey: operation.operationKey,
                    effectKey: operation.effectKey,
                    state: operation.state,
                    createdAt: operation.createdAt,
                },
            };
        }

        // 6) 同一效果键存在未完成操作时不得新建写入。
        //    未完成状态（reserved/sending/unknown/reconciling）在同一效果键上最多一条（网盘契约 §2）。
        const blocking = await client.query<{ id: string; state: OperationState }>(
            `SELECT id, state FROM ${OPERATION_TABLE}
             WHERE effect_key = $1 AND state = ANY($2::text[]) ORDER BY created_at LIMIT 1`,
            [effect.key, UNFINISHED_OPERATION_STATES]);
        if (blocking.rows[0]) {
            throw new DistributionExecutionError('同一远端写入存在未完成操作', 409, 'OPERATION_CONFLICT', {
                reason: 'EFFECT_KEY_BLOCKED',
                operationId: blocking.rows[0].id,
                state: blocking.rows[0].state,
            });
        }

        // 7) 创建共用操作与待执行任务。
        let inserted;
        try {
            inserted = await client.query<OperationRow>(
                `INSERT INTO ${OPERATION_TABLE}
                    (id, operation_key, effect_key, action, owner, route_generation, account_id, target_id,
                     input_digest, decision_id, state, execution_generation, created_at, updated_at)
                 VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6::uuid, $7::uuid, $8, $9, 'reserved', 0, now(), now())
                 RETURNING ${OPERATION_COLUMNS}`,
                [operationKey, effect.key, action, owner, route.generation, accountId, targetId,
                    inputDigest, decision.decisionId]);
        } catch (error) {
            // 并发写入命中效果键的部分唯一约束时同样按冲突返回。
            if ((error as { code?: string })?.code === '23505') {
                throw new DistributionExecutionError('同一远端写入存在未完成操作', 409, 'OPERATION_CONFLICT', {
                    reason: 'EFFECT_KEY_BLOCKED',
                    operationKey,
                });
            }
            throw error;
        }
        const operation = toOperation(inserted.rows[0]);

        const taskId = `resource-operation:${operation.id}`;
        await client.query(
            `INSERT INTO transfer_tasks (source_type, id, kind, title, status, stage, target_provider, target_account_id,
                    target_folder, total_items, payload)
             VALUES ('resource_distribution', $1, $2, $3, 'pending', 'waiting', $4, $5::uuid, $6, $7, $8::jsonb)
             ON CONFLICT (source_type, id) DO NOTHING`,
            [taskId, action, `Resource operation ${operation.id}`, intent.provider.toLowerCase(), accountId,
                effect.parts.targetPath, 1,
                JSON.stringify({
                    operationId: operation.id,
                    operationKey,
                    effectKey: effect.key,
                    decisionId: decision.decisionId,
                    sourceType,
                    sourceId,
                })]);

        await recordExecutionAudit(client, {
            entityType: 'external_operation',
            entityId: operation.id,
            action: 'OPERATION_RESERVED',
            actorType: actor ? 'operator' : 'system',
            actorId: actor,
            requestId,
            before: null,
            after: {
                operationKey,
                effectKey: effect.key,
                action,
                state: operation.state,
                routeGeneration: route.generation,
                decisionId: decision.decisionId,
            },
            reason: decision.reasonCodes.join(',') || null,
        });

        return {
            dryRun: false,
            operationId: operation.id,
            operationKey,
            effectKey: effect.key,
            state: operation.state,
            routeState: route.routeState,
            routeGeneration: route.generation,
            decision,
            idempotent: false,
            taskId,
            receipt: {
                operationId: operation.id,
                operationKey,
                effectKey: effect.key,
                state: operation.state,
                createdAt: operation.createdAt,
            },
        };
    });
}

/** 查询某来源与动作最近一次操作的收据引用（供 `EXECUTION_ROUTE_CHANGED` 携带）。 */
async function latestReceiptForRoute(
    client: PoolClient,
    sourceId: string,
    action: string,
    routeGeneration: number,
): Promise<unknown> {
    const result = await client.query<{ id: string; state: OperationState; receipt_ref: unknown }>(
        `SELECT o.id, o.state, o.receipt_ref FROM ${OPERATION_TABLE} o
         JOIN resource_distribution_targets t ON t.id = o.target_id
         JOIN resource_distribution_plans p ON p.id = t.plan_id
         JOIN resource_candidates c ON c.id = p.candidate_id
         WHERE c.source_id = $1::uuid AND o.action = $2 AND o.route_generation <= $3
         ORDER BY o.created_at DESC LIMIT 1`,
        [sourceId, action, routeGeneration]);
    const row = result.rows[0];
    if (!row) return null;
    return { operationId: row.id, state: row.state, receiptRef: redactRestricted(row.receipt_ref) };
}

// ---------------------------------------------------------------------------
// DB 层：领取与发送前复核
// ---------------------------------------------------------------------------

export interface ClaimOperationInput {
    operationId: string;
    owner: string;
    leaseSeconds?: number;
}

/**
 * 领取待执行操作（网盘契约 §3 第 2 步）。
 *
 * 分配新的执行代次与租约；同一效果键存在其他未完成操作时拒绝领取。
 */
export async function claimOperation(db: ExecutionDb, input: ClaimOperationInput): Promise<ExternalOperation> {
    const operationId = requireUuid(input?.operationId, '共用操作 ID');
    const owner = requireText(input?.owner, '执行者', 200);
    const leaseSeconds = input?.leaseSeconds ?? 60;
    if (!Number.isSafeInteger(leaseSeconds) || leaseSeconds < 5 || leaseSeconds > 3600) {
        throw new DistributionExecutionError('租约时长无效', 400, 'INVALID_INPUT');
    }
    return withTransaction(db, async client => {
        const row = await lockOperation(client, operationId);
        if (row.state !== 'reserved') {
            throw new DistributionExecutionError(`共用操作状态不可领取：${row.state}`, 409, 'OPERATION_NOT_CLAIMABLE', { state: row.state });
        }
        const blocking = await client.query<{ id: string; state: OperationState }>(
            `SELECT id, state FROM ${OPERATION_TABLE}
             WHERE effect_key = $1 AND id <> $2 AND state = ANY($3::text[]) ORDER BY created_at LIMIT 1`,
            [row.effect_key, row.id, UNFINISHED_OPERATION_STATES]);
        if (blocking.rows[0]) {
            throw new DistributionExecutionError('同一远端写入存在未完成操作', 409, 'OPERATION_CONFLICT', {
                reason: 'EFFECT_KEY_BLOCKED',
                operationId: blocking.rows[0].id,
                state: blocking.rows[0].state,
            });
        }
        const updated = await client.query<OperationRow>(
            `UPDATE ${OPERATION_TABLE} SET execution_generation = execution_generation + 1,
                lease_token = gen_random_uuid(), lease_expires_at = clock_timestamp() + ($2::integer * interval '1 second'),
                owner = $3, updated_at = now()
             WHERE id = $1 AND state = 'reserved'
             RETURNING ${OPERATION_COLUMNS}`,
            [operationId, leaseSeconds, owner]);
        if (!updated.rows[0]) throw new DistributionExecutionError('共用操作状态已变化', 409, 'OPERATION_NOT_CLAIMABLE');
        return toOperation(updated.rows[0]);
    });
}

export interface MarkSendingInput {
    operationId: string;
    executionGeneration: number;
    /** 租约令牌；缺省或非法一律拒绝发送。 */
    leaseToken: string | null;
    attemptNo: number;
    requestDigest: string;
    /** 可选：发送前复核到的最新判定（必须仍然 `allow` 且未过期）。 */
    decision?: ExecutionDecision | null;
    /** 可选：显式路由归属；缺省时按业务目标反查来源。 */
    route?: RouteKey | null;
    /** 可选：调用方看到的路由代次。 */
    expectedRouteGeneration?: number | null;
    /** 可选：旧队列来源类型与任务 ID，写入尝试记录用于回溯。 */
    attemptSourceType?: string | null;
    attemptTaskId?: string | null;
}

/**
 * 发送前复核（网盘契约 §3 第 3 步）。
 *
 * 在短事务内核对代次、租约、执行路由、冻结与全部授权，写入 `sending` 与本次尝试，
 * 提交后调用方才可以与提供方通信。本函数自身绝不发起网络请求。
 */
export async function markSending(db: ExecutionDb, input: MarkSendingInput): Promise<ExternalOperation> {
    const operationId = requireUuid(input?.operationId, '共用操作 ID');
    const leaseToken = requireUuid(input?.leaseToken, '租约令牌');
    const attemptNo = input?.attemptNo;
    if (!Number.isSafeInteger(attemptNo) || (attemptNo as number) < 1) {
        throw new DistributionExecutionError('尝试序号无效', 400, 'INVALID_INPUT');
    }
    const requestDigest = requireText(input?.requestDigest, '请求摘要', 200);
    const executionGeneration = input?.executionGeneration;
    if (!Number.isSafeInteger(executionGeneration)) {
        throw new DistributionExecutionError('执行代次无效', 400, 'INVALID_INPUT');
    }
    return withTransaction(db, async client => {
        const row = await lockOperation(client, operationId);
        if (row.state !== 'reserved') {
            throw new DistributionExecutionError(`共用操作状态不可发送：${row.state}`, 409, 'OPERATION_NOT_SENDING', { state: row.state });
        }
        if (toNumber(row.execution_generation) !== executionGeneration) {
            throw new DistributionExecutionError('执行代次不一致', 409, 'EXECUTION_GENERATION_MISMATCH', {
                expected: toNumber(row.execution_generation),
                actual: executionGeneration,
            });
        }
        if (row.lease_token !== leaseToken) {
            throw new DistributionExecutionError('租约令牌不一致', 409, 'LEASE_TOKEN_MISMATCH');
        }
        const leaseValid = await client.query<{ valid: boolean }>(
            `SELECT (lease_expires_at > clock_timestamp()) AS valid FROM ${OPERATION_TABLE} WHERE id = $1`, [operationId]);
        if (!leaseValid.rows[0]?.valid) {
            throw new DistributionExecutionError('租约已过期', 409, 'LEASE_EXPIRED');
        }

        // 路由核对。
        const routeKey = await resolveRouteKey(client, row, input.route ?? null);
        if (!routeKey) {
            throw new DistributionExecutionError('无法确定执行路由归属', 409, 'EXECUTION_ROUTE_UNRESOLVED', {
                operationId,
                routeGeneration: toNumber(row.route_generation),
            });
        }
        const route = await lockRoute(client, routeKey);
        if (route.routeState !== 'managed') {
            assertRouteAllowsWrite(route, row.action as ExecutionAction);
        }
        if (input.expectedRouteGeneration !== undefined && input.expectedRouteGeneration !== null
            && route.generation !== input.expectedRouteGeneration) {
            throw new DistributionExecutionError('执行路由代次已变化', 409, 'EXECUTION_ROUTE_CHANGED', {
                routeGeneration: route.generation,
                expectedRouteGeneration: input.expectedRouteGeneration,
                receiptRef: await latestReceiptForRoute(client, routeKey.sourceId, row.action, route.generation),
            });
        }
        if (toNumber(row.route_generation) !== route.generation) {
            throw new DistributionExecutionError('执行路由代次已变化', 409, 'EXECUTION_ROUTE_CHANGED', {
                routeGeneration: route.generation,
                expectedRouteGeneration: toNumber(row.route_generation),
                receiptRef: await latestReceiptForRoute(client, routeKey.sourceId, row.action, route.generation),
            });
        }

        // 冻结核对：全局、站点与来源三层门禁。
        await assertNotPaused(client, routeKey.sourceId, row.action, await resolveSiteKey(client, row.target_id));

        // P0-02 冻结核对：发送前复核冻结事实（候选 / 主档 / 发行版本 / 来源）。
        // 冻结后已排队的事件同样不得发送——判定来自 `resource_freeze_records`（单一真相源）。
        await assertTargetNotFrozen(client, row.target_id, routeKey.sourceId);

        // 授权复核。
        const now = await databaseClock(client);
        if (input.decision) {
            if (input.decision.decision !== 'allow') {
                throw new DistributionExecutionError('发送前授权判定未放行', 403, 'EXECUTION_DENIED', {
                    decision: input.decision.decision,
                    reasonCodes: input.decision.reasonCodes,
                });
            }
            if (isDecisionExpired(input.decision, now)) {
                throw new DistributionExecutionError('发送前授权判定已过期', 409, 'EXECUTION_DECISION_EXPIRED');
            }
            if (input.decision.routeGeneration !== route.generation) {
                throw new DistributionExecutionError('发送前授权判定的路由代次不一致', 409, 'EXECUTION_ROUTE_CHANGED', {
                    routeGeneration: route.generation,
                    decisionRouteGeneration: input.decision.routeGeneration,
                });
            }
        }
        await verifyAuthorizationState(client, routeKey.sourceId, now, row.target_id);

        const updated = await client.query<OperationRow>(
            `UPDATE ${OPERATION_TABLE} SET state = 'sending', updated_at = now()
             WHERE id = $1 AND state = 'reserved' AND execution_generation = $2 AND lease_token = $3
             RETURNING ${OPERATION_COLUMNS}`,
            [operationId, executionGeneration, leaseToken]);
        if (!updated.rows[0]) throw new DistributionExecutionError('共用操作状态已变化', 409, 'OPERATION_NOT_SENDING');

        await client.query(
            `INSERT INTO ${ATTEMPT_TABLE}
                (id, operation_id, execution_generation, attempt_no, source_type, task_id, request_digest, started_at)
             VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, clock_timestamp())
             ON CONFLICT (operation_id, execution_generation, attempt_no) DO NOTHING`,
            [operationId, executionGeneration, attemptNo, input.attemptSourceType ?? 'resource_distribution',
                input.attemptTaskId ?? null, requestDigest]);

        return toOperation(updated.rows[0]);
    });
}

/**
 * 由业务目标反查执行路由归属；无法反查时退回到“同动作同代次”的路由，
 * 仍无法定位时要求调用方显式提供 `route`。
 */
async function resolveRouteKey(client: PoolClient, row: OperationRow, explicit: RouteKey | null): Promise<RouteKey | null> {
    if (explicit) return routeKeyOf(explicit);
    if (row.target_id) {
        const resolved = await client.query<{ source_id: string }>(
            `SELECT c.source_id FROM resource_distribution_targets t
             JOIN resource_distribution_plans p ON p.id = t.plan_id
             JOIN resource_candidates c ON c.id = p.candidate_id
             WHERE t.id = $1`, [row.target_id]);
        if (resolved.rows[0]) {
            return { sourceType: 'resource_source', sourceId: resolved.rows[0].source_id, action: row.action };
        }
    }
    // 回退：共用操作只保存了路由代次，按动作与代次定位对应路由。
    const fallback = await client.query<{ source_type: string; source_id: string; action: string }>(
        `SELECT source_type, source_id, action FROM ${ROUTE_TABLE}
         WHERE action = $1 AND generation = $2 ORDER BY updated_at DESC LIMIT 1`,
        [row.action, toNumber(row.route_generation)]);
    if (fallback.rows[0]) {
        return {
            sourceType: fallback.rows[0].source_type,
            sourceId: fallback.rows[0].source_id,
            action: fallback.rows[0].action,
        };
    }
    return null;
}

/** 冻结核对：全局、站点与来源三层门禁任一为 paused 即拒绝发送。 */
async function assertNotPaused(client: PoolClient, sourceId: string, action: string, siteKey: string | null): Promise<void> {
    const scopes = ['global', `site:${siteKey ?? 'default'}`, `source:${sourceId}`];
    const result = await client.query<{ scope_key: string; mode: string }>(
        `SELECT head.scope_key, event.mode FROM resource_automation_gate_heads head
         JOIN resource_automation_gate_events event
           ON event.scope_key = head.scope_key AND event.gate_version = head.gate_version
         WHERE head.scope_key = ANY($1::text[])`, [scopes]);
    const paused = result.rows.find(row => row.mode === 'paused');
    if (paused) {
        throw new DistributionExecutionError('来源处于暂停门禁', 409, 'EXECUTION_PAUSED', { scopeKey: paused.scope_key, action });
    }
}

/**
 * P0-02 发送前冻结核对：按业务目标反查候选，按「候选 + 主档 + 发行版本 + 来源」解析冻结范围。
 *
 * 找不到候选时不做判定（没有候选就没有可冻结的范围），不把「查不到」当成「已冻结」。
 */
async function assertTargetNotFrozen(client: PoolClient, targetId: string | null, sourceId: string | null): Promise<void> {
    if (!targetId) return;
    const resolved = await client.query<{ candidate_id: string }>(
        `SELECT plan.candidate_id
           FROM resource_distribution_targets target
           JOIN resource_distribution_plans plan ON plan.id = target.plan_id
          WHERE target.id = $1`, [targetId]);
    const candidateId = resolved.rows[0]?.candidate_id;
    if (!candidateId) return;
    const scopes = await resolveCandidateFreezeScopes(client, candidateId);
    if (sourceId) scopes.push({ scopeType: 'source', scopeId: sourceId });
    const blocks = await findEffectiveFreezes(client, scopes);
    if (blocks.length) {
        throw new DistributionExecutionError('目标已冻结，不得发起新的外部写入', 409, 'FROZEN_BLOCKED', {
            candidateId: String(candidateId),
        });
    }
}

/** 由业务目标反查交付选择的站点键；没有交付选择时回落到默认站点。 */
async function resolveSiteKey(client: PoolClient, targetId: string | null): Promise<string | null> {
    if (!targetId) return null;
    const result = await client.query<{ site_key: string }>(
        `SELECT selection.site_key FROM resource_distribution_targets t
         JOIN resource_distribution_plans p ON p.id = t.plan_id
         JOIN resource_asset_sets aset ON aset.id = p.asset_set_id
         JOIN resource_delivery_selections selection ON selection.edition_id = aset.edition_id
         WHERE t.id = $1 ORDER BY selection.version DESC LIMIT 1`, [targetId]);
    return result.rows[0]?.site_key ?? null;
}

/**
 * 授权复核（服务端状态）：候选必须已批准、资产集必须当前且就绪、策略修订必须仍在有效期内。
 */
async function verifyAuthorizationState(client: PoolClient, sourceId: string, now: string, targetId?: string | null): Promise<void> {
    if (targetId) {
        const scoped = await client.query<{ candidate_status: string; asset_status: string; is_current: boolean }>(
            `SELECT c.status AS candidate_status, aset.status AS asset_status, aset.is_current
             FROM resource_distribution_targets t
             JOIN resource_distribution_plans p ON p.id = t.plan_id
             JOIN resource_candidates c ON c.id = p.candidate_id
             JOIN resource_asset_sets aset ON aset.id = p.asset_set_id
             WHERE t.id = $1`, [targetId]);
        const row = scoped.rows[0];
        if (row) {
            if (row.candidate_status !== 'approved') {
                throw new DistributionExecutionError('候选未获批准', 403, 'EXECUTION_CANDIDATE_NOT_APPROVED');
            }
            if (row.asset_status !== 'READY' || row.is_current !== true) {
                throw new DistributionExecutionError('资产集不是当前就绪版本', 409, 'EXECUTION_ASSET_SET_CHANGED');
            }
        }
    } else {
        const candidate = await client.query<{ status: string }>(
            `SELECT c.status FROM resource_candidates c
             JOIN resource_distribution_plans p ON p.candidate_id = c.id
             WHERE c.source_id = $1::uuid LIMIT 1`, [sourceId]);
        if (candidate.rows[0] && candidate.rows[0].status !== 'approved') {
            throw new DistributionExecutionError('候选未获批准', 403, 'EXECUTION_CANDIDATE_NOT_APPROVED');
        }
        const assets = await client.query<{ status: string; is_current: boolean }>(
            `SELECT aset.status, aset.is_current FROM resource_asset_sets aset
             JOIN resource_distribution_plans p ON p.asset_set_id = aset.id
             JOIN resource_candidates c ON c.id = p.candidate_id
             WHERE c.source_id = $1::uuid LIMIT 1`, [sourceId]);
        if (assets.rows[0] && (assets.rows[0].status !== 'READY' || assets.rows[0].is_current !== true)) {
            throw new DistributionExecutionError('资产集不是当前就绪版本', 409, 'EXECUTION_ASSET_SET_CHANGED');
        }
    }
    const revision = await client.query<{ scope: Record<string, unknown> }>(
        `SELECT scope FROM resource_source_policy_revisions WHERE source_id = $1::uuid ORDER BY revision DESC LIMIT 1`,
        [sourceId]);
    const scope = revision.rows[0]?.scope;
    if (scope) {
        const from = typeof scope.validFrom === 'string' ? Date.parse(scope.validFrom) : Number.NaN;
        const until = typeof scope.validUntil === 'string' ? Date.parse(scope.validUntil) : Number.NaN;
        const nowMs = Date.parse(now);
        if ((Number.isFinite(from) && nowMs < from) || (Number.isFinite(until) && nowMs >= until)) {
            throw new DistributionExecutionError('来源策略修订已失效', 403, 'EXECUTION_AUTHORIZATION_EXPIRED');
        }
    }
}

// ---------------------------------------------------------------------------
// DB 层：保存结果
// ---------------------------------------------------------------------------

export interface RecordAttemptResultInput {
    operationId: string;
    executionGeneration: number;
    /** 租约令牌；缺省或非法一律拒绝推进目标。 */
    leaseToken: string | null;
    attemptNo: number;
    /** 结果分类：`unknown` 进入对账，`failed` 为明确失败，缺省表示回执已到但尚未独立核验。 */
    outcome?: 'unknown' | 'failed' | null;
    receiptRef?: Record<string, unknown> | null;
    providerTaskId?: string | null;
    errorCode?: string | null;
    error?: string | null;
    responseSummary?: Record<string, unknown> | null;
    remoteRef?: Record<string, unknown> | null;
    verification?: Record<string, unknown> | null;
}

export interface RecordAttemptResult {
    /** 是否推进了共用操作状态。 */
    applied: boolean;
    /** 是否只是过期 Worker 追加的迟到证据。 */
    lateEvidence: boolean;
    operation: ExternalOperation;
}

/**
 * 保存结果（网盘契约 §3 第 4 步）。
 *
 * 按令牌、代次与期限条件保存回执；已过期 Worker 只能追加迟到证据，不能推进目标。
 * 提供方受理任务时记录 `provider_task_id`，随后只轮询而不重新提交。
 */
export async function recordAttemptResult(db: ExecutionDb, input: RecordAttemptResultInput): Promise<RecordAttemptResult> {
    const operationId = requireUuid(input?.operationId, '共用操作 ID');
    const leaseToken = requireUuid(input?.leaseToken, '租约令牌');
    const attemptNo = input?.attemptNo;
    if (!Number.isSafeInteger(attemptNo) || (attemptNo as number) < 1) {
        throw new DistributionExecutionError('尝试序号无效', 400, 'INVALID_INPUT');
    }
    const executionGeneration = input?.executionGeneration;
    if (!Number.isSafeInteger(executionGeneration)) {
        throw new DistributionExecutionError('执行代次无效', 400, 'INVALID_INPUT');
    }
    const receiptRef = input.receiptRef ? (redactRestricted(input.receiptRef) as Record<string, unknown>) : null;
    const responseSummary = input.responseSummary ? (redactRestricted(input.responseSummary) as Record<string, unknown>) : null;
    const remoteRef = input.remoteRef ? (redactRestricted(input.remoteRef) as Record<string, unknown>) : null;
    const verification = input.verification ? (redactRestricted(input.verification) as Record<string, unknown>) : null;

    return withTransaction(db, async client => {
        const row = await lockOperation(client, operationId);
        const valid = toNumber(row.execution_generation) === executionGeneration
            && row.lease_token === leaseToken
            && await leaseStillValid(client, operationId);
        const nextState: OperationState | null = input.outcome === 'unknown' ? 'unknown'
            : input.outcome === 'failed' ? 'failed' : null;

        const attemptSql = `INSERT INTO ${ATTEMPT_TABLE}
                (id, operation_id, execution_generation, attempt_no, source_type, task_id, request_digest,
                 response_summary, error_code, error_class, remote_ref, verification, started_at, finished_at)
             VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10::jsonb, $11::jsonb, clock_timestamp(), clock_timestamp())
             ON CONFLICT (operation_id, execution_generation, attempt_no) DO UPDATE SET
                response_summary = EXCLUDED.response_summary,
                error_code = EXCLUDED.error_code,
                error_class = EXCLUDED.error_class,
                remote_ref = EXCLUDED.remote_ref,
                verification = EXCLUDED.verification,
                finished_at = clock_timestamp()`;

        if (!valid) {
            // 过期 Worker：只追加迟到证据，不推进操作状态。
            await client.query(attemptSql, [operationId, executionGeneration, attemptNo, 'resource_distribution', null,
                null, JSON.stringify(responseSummary ?? {}), input.errorCode ?? null, 'LATE_EVIDENCE',
                JSON.stringify(remoteRef ?? {}), JSON.stringify(verification ?? {})]);
            return { applied: false, lateEvidence: true, operation: toOperation(row) };
        }

        const updated = await client.query<OperationRow>(
            `UPDATE ${OPERATION_TABLE} SET
                state = coalesce($4, state),
                receipt_ref = coalesce($5::jsonb, receipt_ref),
                provider_task_id = coalesce($6, provider_task_id),
                last_error_code = coalesce($7, last_error_code),
                last_error = coalesce($8, last_error),
                updated_at = now()
             WHERE id = $1 AND execution_generation = $2 AND lease_token = $3
               AND lease_expires_at > clock_timestamp()
             RETURNING ${OPERATION_COLUMNS}`,
            [operationId, executionGeneration, leaseToken, nextState,
                receiptRef ? JSON.stringify(receiptRef) : null, input.providerTaskId ?? null,
                input.errorCode ?? null, input.error ?? null]);
        if (!updated.rows[0]) {
            await client.query(attemptSql, [operationId, executionGeneration, attemptNo, 'resource_distribution', null,
                null, JSON.stringify(responseSummary ?? {}), input.errorCode ?? null, 'LATE_EVIDENCE',
                JSON.stringify(remoteRef ?? {}), JSON.stringify(verification ?? {})]);
            return { applied: false, lateEvidence: true, operation: toOperation(row) };
        }
        await client.query(attemptSql, [operationId, executionGeneration, attemptNo, 'resource_distribution', null,
            null, JSON.stringify(responseSummary ?? {}), input.errorCode ?? null,
            input.outcome === 'failed' ? 'FINAL' : input.outcome === 'unknown' ? 'UNKNOWN' : null,
            JSON.stringify(remoteRef ?? {}), JSON.stringify(verification ?? {})]);
        return { applied: true, lateEvidence: false, operation: toOperation(updated.rows[0]) };
    });
}

async function leaseStillValid(client: PoolClient, operationId: string): Promise<boolean> {
    const result = await client.query<{ valid: boolean }>(
        `SELECT (lease_expires_at > clock_timestamp()) AS valid FROM ${OPERATION_TABLE} WHERE id = $1`, [operationId]);
    return result.rows[0]?.valid === true;
}

// ---------------------------------------------------------------------------
// DB 层：未知结果与确认
// ---------------------------------------------------------------------------

export interface MarkUnknownInput {
    operationId: string;
    reason: string;
    /** 受限证据引用（分享链接等只保留占位）。 */
    evidenceRef?: Record<string, unknown> | null;
    requestId?: string | null;
}

/**
 * 标记结果未知（网盘契约 §3）。
 *
 * `unknown` 期间同一效果键禁止再次发送，必须先对账。
 */
export async function markUnknown(db: ExecutionDb, input: MarkUnknownInput): Promise<ExternalOperation> {
    const operationId = requireUuid(input?.operationId, '共用操作 ID');
    const reason = requireText(input?.reason, '未知原因', 500);
    const requestId = optionalUuid(input.requestId, '请求 ID');
    const evidenceRef = input.evidenceRef ? (redactRestricted(input.evidenceRef) as Record<string, unknown>) : null;
    return withTransaction(db, async client => {
        const row = await lockOperation(client, operationId);
        const updated = await client.query<OperationRow>(
            `UPDATE ${OPERATION_TABLE} SET state = 'unknown', last_error_code = 'UNKNOWN_REMOTE_STATE',
                last_error = $2, receipt_ref = coalesce($3::jsonb, receipt_ref), updated_at = now()
             WHERE id = $1 RETURNING ${OPERATION_COLUMNS}`,
            [operationId, reason, evidenceRef ? JSON.stringify(evidenceRef) : null]);
        const operation = toOperation(updated.rows[0]);
        await recordExecutionAudit(client, {
            entityType: 'external_operation',
            entityId: operation.id,
            action: 'OPERATION_UNKNOWN',
            actorType: 'system',
            actorId: null,
            requestId,
            before: { state: row.state },
            after: { state: operation.state },
            reason,
        });
        return operation;
    });
}

export interface ConfirmOperationInput {
    operationId: string;
    receiptRef?: Record<string, unknown> | null;
    verifiedAt: string | Date;
    /** 独立核验记录（网盘契约 §3 第 5 步）：路径集合、数量、逐项大小、可取得的哈希与权限。缺省时取 `receiptRef`。 */
    verification?: Record<string, unknown> | null;
    requestId?: string | null;
}

/**
 * 确认操作（网盘契约 §3 第 5 步）。
 *
 * 必须带独立核验记录（`verification` 或等价的 `receiptRef`）；只有核验通过才允许把副本推进到可发布入口。
 */
export async function confirmOperation(db: ExecutionDb, input: ConfirmOperationInput): Promise<ExternalOperation> {
    const operationId = requireUuid(input?.operationId, '共用操作 ID');
    const requestId = optionalUuid(input.requestId, '请求 ID');
    const receiptRef = input?.receiptRef ? (redactRestricted(input.receiptRef) as Record<string, unknown>) : null;
    const rawVerification = input?.verification ?? input?.receiptRef ?? null;
    if (!rawVerification || typeof rawVerification !== 'object' || !Object.keys(rawVerification).length) {
        throw new DistributionExecutionError('确认操作必须提供独立核验记录', 400, 'VERIFICATION_REQUIRED');
    }
    const verifiedAt = parseTimestamp(input?.verifiedAt, '核验时间');
    const safeVerification = redactRestricted(rawVerification) as Record<string, unknown>;
    return withTransaction(db, async client => {
        const row = await lockOperation(client, operationId);
        const updated = await client.query<OperationRow>(
            `UPDATE ${OPERATION_TABLE} SET state = 'confirmed', verified_at = $2::timestamptz,
                receipt_ref = coalesce(receipt_ref, '{}'::jsonb) || coalesce($3::jsonb, '{}'::jsonb) || $4::jsonb,
                updated_at = now()
             WHERE id = $1 RETURNING ${OPERATION_COLUMNS}`,
            [operationId, verifiedAt, receiptRef ? JSON.stringify(receiptRef) : null, JSON.stringify({ verification: safeVerification })]);
        const operation = toOperation(updated.rows[0]);
        await recordExecutionAudit(client, {
            entityType: 'external_operation',
            entityId: operation.id,
            action: 'OPERATION_CONFIRMED',
            actorType: 'system',
            actorId: null,
            requestId,
            before: { state: row.state },
            after: { state: operation.state, verifiedAt },
            reason: null,
        });
        return operation;
    });
}

export interface BlockingOperation {
    blocked: boolean;
    operationId: string | null;
    state: OperationState | null;
}

/**
 * 阻塞检查（网盘契约 §3 末段）。
 *
 * 调度、手工重试、租约回收与重新建计划在写入前都必须调用：
 * 同一效果键上存在未完成操作（`reserved/sending/unknown/reconciling`）时不得新建写入。
 * 没有阻塞操作时返回 `null`。
 */
export async function hasBlockingOperation(db: ExecutionDb, input: { effectKey: string }): Promise<BlockingOperation | null> {
    const effectKey = requireText(input?.effectKey, '效果键', 200);
    const client = reader(db);
    const result = await client.query<{ id: string; state: OperationState }>(
        `SELECT id, state FROM ${OPERATION_TABLE} WHERE effect_key = $1 AND state = ANY($2::text[])
         ORDER BY created_at LIMIT 1`, [effectKey, UNFINISHED_OPERATION_STATES]);
    const row = result.rows[0];
    return row ? { blocked: true, operationId: row.id, state: row.state } : null;
}

// ---------------------------------------------------------------------------
// DB 层：租约续租与过期回收
// ---------------------------------------------------------------------------

/** 续租默认时长（秒）；与 `claimOperation` 同口径。 */
const DEFAULT_LEASE_SECONDS = 120;
/** 租约时长下界（秒）。 */
const MIN_LEASE_SECONDS = 5;
/** 租约时长上界（秒）。 */
const MAX_LEASE_SECONDS = 3600;
/** 单次回收默认处理条数。 */
const DEFAULT_RECLAIM_LIMIT = 100;
/** 单次回收处理条数上限。 */
const MAX_RECLAIM_LIMIT = 500;
/** 过期租约的固定错误文本：不含远端内容、凭据与分享链接。 */
const LEASE_EXPIRED_ERROR_TEXT = '操作租约已过期，远端结果不可信，必须先对账';

export interface RenewOperationLeaseInput {
    operationId: string;
    /** 当前持有者的租约令牌。 */
    leaseToken: string;
    /** 当前持有者领取时拿到的执行代次。 */
    executionGeneration: number;
    /** 续租时长（秒），默认 120，合法区间 5..3600。 */
    leaseSeconds?: number;
}

/**
 * 续租（网盘契约 §3 第 2 步的延长）。
 *
 * 只有仍持有租约、状态为 `sending`、代次一致且租约尚未过期的执行者可以续租；
 * 任一校验失败一律抛错且不修改任何业务行。
 *
 * 调用位置约定（由 `executionPipeline.ts` 在整合阶段接线）：
 * - 领取（`claimOperation`）之后、发起远端写入之前，若写入耗时可能超过租约时长，
 *   必须在写入进行中周期性调用本函数延长租约；
 * - 续租参数必须用领取返回的 `leaseToken` 与 `executionGeneration`；
 * - 续租失败（`LEASE_LOST` / `LEASE_EXPIRED`）按租约丢失处理：
 *   不得继续提交结果，也不得重新领取同一操作，须交给过期回收与对账流程。
 *
 * 本函数是内部动作，不写审计行；确需留痕时由调用方按 `recordExecutionAudit` 的用法补记。
 */
export async function renewOperationLease(db: ExecutionDb, input: RenewOperationLeaseInput): Promise<ExternalOperation> {
    const operationId = requireUuid(input?.operationId, '共用操作 ID');
    const leaseToken = requireUuid(input?.leaseToken, '租约令牌');
    const executionGeneration = input?.executionGeneration;
    if (!Number.isSafeInteger(executionGeneration)) {
        throw new DistributionExecutionError('执行代次无效', 400, 'INVALID_INPUT');
    }
    const leaseSeconds = input?.leaseSeconds ?? DEFAULT_LEASE_SECONDS;
    if (!Number.isSafeInteger(leaseSeconds) || leaseSeconds < MIN_LEASE_SECONDS || leaseSeconds > MAX_LEASE_SECONDS) {
        throw new DistributionExecutionError('租约时长无效', 400, 'INVALID_INPUT');
    }
    return withTransaction(db, async client => {
        const row = await lockOperation(client, operationId);
        if (row.state !== 'sending') {
            throw new DistributionExecutionError(`共用操作状态不可续租：${row.state}`, 409, 'OPERATION_NOT_SENDING', { state: row.state });
        }
        if (row.lease_token !== leaseToken) {
            throw new DistributionExecutionError('租约令牌不一致', 409, 'LEASE_LOST');
        }
        if (toNumber(row.execution_generation) !== executionGeneration) {
            throw new DistributionExecutionError('执行代次不一致', 409, 'LEASE_LOST', {
                expected: toNumber(row.execution_generation),
                actual: executionGeneration,
            });
        }
        const leaseValid = await client.query<{ valid: boolean }>(
            `SELECT (lease_expires_at > clock_timestamp()) AS valid FROM ${OPERATION_TABLE} WHERE id = $1`, [operationId]);
        if (!leaseValid.rows[0]?.valid) {
            throw new DistributionExecutionError('租约已过期', 409, 'LEASE_EXPIRED');
        }
        const updated = await client.query<OperationRow>(
            `UPDATE ${OPERATION_TABLE} SET lease_expires_at = clock_timestamp() + ($2::integer * interval '1 second'),
                updated_at = now()
             WHERE id = $1 AND state = 'sending' AND execution_generation = $3 AND lease_token = $4
               AND lease_expires_at > clock_timestamp()
             RETURNING ${OPERATION_COLUMNS}`,
            [operationId, leaseSeconds, executionGeneration, leaseToken]);
        if (!updated.rows[0]) {
            // 校验与更新之间租约被回收：按租约丢失处理，不得续租。
            throw new DistributionExecutionError('租约已失效', 409, 'LEASE_LOST');
        }
        return toOperation(updated.rows[0]);
    });
}

export interface ReclaimExpiredOperationsOptions {
    /** 只回收该执行者名下的操作；缺省回收全部执行者。 */
    owner?: string | null;
    /** 单次回收处理条数，默认 100，上限 500。 */
    limit?: number | null;
}

export interface ReclaimExpiredOperationsResult {
    /** 回收为可再次领取的 `reserved` 操作数。 */
    reclaimedReserved: number;
    /** 置为 `unknown`（远端结果不可信）的 `sending` 操作数。 */
    markedUnknown: number;
    /** 本次回收涉及的操作 ID。 */
    operationIds: string[];
}

/**
 * 回收过期租约（网盘契约 §3 故障窗口表）。
 *
 * 判定一律使用数据库时钟（`clock_timestamp()`），不得使用应用时钟。
 *
 * - 未进入 `sending` 即失去租约（`reserved` + 租约过期）：回收为可再次领取，
 *   清空租约并递增执行代次，使旧 Worker 的迟到结果无法提交；
 * - 已记 `sending` 后租约过期：远端结果不可信，一律置为 `unknown`，
 *   **绝不回到 `reserved`、绝不重新发送**，必须先对账（`unknown` 期间同一
 *   `effect_key` 禁止再次写入）。
 *
 * `unknown` / `reconciling` / `confirmed` / `failed` / `cancelled` 一律不动。
 */
export async function reclaimExpiredOperations(
    db: ExecutionDb,
    options: ReclaimExpiredOperationsOptions = {},
): Promise<ReclaimExpiredOperationsResult> {
    const owner = options?.owner === undefined || options.owner === null ? null : requireText(options.owner, '执行者', 200);
    const requested = options?.limit === undefined || options.limit === null ? DEFAULT_RECLAIM_LIMIT : options.limit;
    if (!Number.isSafeInteger(requested) || requested < 1) {
        throw new DistributionExecutionError('回收条数无效', 400, 'INVALID_INPUT');
    }
    const limit = Math.min(requested, MAX_RECLAIM_LIMIT);
    return withTransaction(db, async client => {
        // 1) 未进入 sending 即失去租约：回收为可再次领取，并递增执行代次。
        const reserved = await client.query<{ id: string }>(
            `WITH picked AS (
                SELECT id FROM ${OPERATION_TABLE}
                 WHERE state = 'reserved' AND lease_expires_at IS NOT NULL AND lease_expires_at <= clock_timestamp()
                   AND ($1::text IS NULL OR owner = $1::text)
                 ORDER BY updated_at
                 LIMIT $2
                 FOR UPDATE SKIP LOCKED
             )
             UPDATE ${OPERATION_TABLE} operation SET lease_token = NULL, lease_expires_at = NULL,
                execution_generation = operation.execution_generation + 1, updated_at = now()
             FROM picked WHERE operation.id = picked.id
             RETURNING operation.id`,
            [owner, limit]);
        // 2) 已记 sending 后租约过期：结果不可信，按未知处理，等待对账。
        const unknown = await client.query<{ id: string }>(
            `WITH picked AS (
                SELECT id FROM ${OPERATION_TABLE}
                 WHERE state = 'sending' AND lease_expires_at IS NOT NULL AND lease_expires_at <= clock_timestamp()
                   AND ($1::text IS NULL OR owner = $1::text)
                 ORDER BY updated_at
                 LIMIT $2
                 FOR UPDATE SKIP LOCKED
             )
             UPDATE ${OPERATION_TABLE} operation SET state = 'unknown', lease_token = NULL, lease_expires_at = NULL,
                last_error_code = 'OPERATION_LEASE_EXPIRED', last_error = $3, updated_at = now()
             FROM picked WHERE operation.id = picked.id
             RETURNING operation.id`,
            [owner, limit, LEASE_EXPIRED_ERROR_TEXT]);
        for (const row of unknown.rows) {
            await recordExecutionAudit(client, {
                entityType: 'external_operation',
                entityId: row.id,
                action: 'OPERATION_UNKNOWN',
                actorType: 'system',
                actorId: null,
                requestId: null,
                before: { state: 'sending' },
                after: { state: 'unknown' },
                reason: LEASE_EXPIRED_ERROR_TEXT,
            });
        }
        return {
            reclaimedReserved: reserved.rows.length,
            markedUnknown: unknown.rows.length,
            operationIds: [...reserved.rows.map(row => row.id), ...unknown.rows.map(row => row.id)],
        };
    });
}

// ---------------------------------------------------------------------------
// DB 层：存量任务接管
// ---------------------------------------------------------------------------

export interface MapLegacyTaskInput {
    sourceType: 'resource_cloud_save' | 'resource_distribution';
    taskId: string;
    /** 账号标签到稳定账号 UUID 的映射；缺项则阻塞该账号与路径。 */
    accountMapping?: Record<string, string> | null;
    /** 旧任务的清单指纹；缺失时不猜测，直接阻塞。 */
    manifestFingerprint?: string | null;
    actor?: string | null;
    requestId?: string | null;
}

export interface LegacyOperationMapping {
    mapped: boolean;
    operationId: string | null;
    operationKey: string | null;
    effectKey: string | null;
    state: OperationState | null;
    reasonCodes: string[];
    /** 无法映射时的阻塞范围（账号与路径）。 */
    blockedScope: { provider: string | null; accountId: string | null; targetPath: string | null } | null;
    legacyTaskState: string | null;
}

type LegacyTaskRow = {
    source_type: string;
    id: string;
    kind: string;
    title: string;
    status: string;
    stage: string;
    target_provider: string | null;
    target_account_id: string | null;
    target_folder: string | null;
    total_items: number | null;
    total_bytes: string | null;
    payload: Record<string, unknown>;
    error: string | null;
};

type LegacyTargetRow = {
    id: string;
    provider: string;
    storage_account_id: string;
    target_folder: string;
    state: string;
    provider_task_id: string | null;
    provider_item_id: string | null;
    content_fingerprint: string | null;
    verified_at: Date | string | null;
    transfer_task_id: string;
};

/**
 * 解析存量任务所属来源的当前路由代次。
 *
 * 路由键是 `(source_type, source_id, action)`；存量分发任务通过目标 → 计划 → 候选找到来源。
 * 找不到路由记录时退回 1：迁移要求 `route_generation > 0`，而映射出的操作在路由切到 managed
 * 之前不会被领取，因此退回值不会伪造接管事实。
 */
async function resolveLegacyRouteGeneration(
    client: PoolClient,
    sourceType: string,
    taskId: string,
    action: string,
): Promise<number> {
    const resolved = await client.query<{ source_id: string }>(
        `SELECT c.source_id FROM resource_distribution_targets t
           JOIN resource_distribution_plans p ON p.id = t.plan_id
           JOIN resource_candidates c ON c.id = p.candidate_id
         WHERE t.transfer_task_id = $1`, [taskId]);
    if (!resolved.rows[0]) return 1;
    const route = await client.query<{ generation: number }>(
        `SELECT generation FROM resource_execution_routes
         WHERE source_type = 'resource_source' AND source_id = $1 AND action = $2`,
        [resolved.rows[0].source_id, action]);
    const generation = route.rows[0]?.generation;
    return typeof generation === 'number' && generation > 0 ? generation : 1;
}

/**
 * 存量任务接管（网盘契约 §4）。
 *
 * 把旧任务映射到共用操作；缺少清单或账号映射时记录阻塞原因并阻塞该账号与路径，
 * 绝不根据候选、提供方或目录名猜测其已成功。映射写入与旧任务失去执行资格在同一事务完成，旧行保留。
 */
export async function mapLegacyTaskToOperation(db: ExecutionDb, input: MapLegacyTaskInput): Promise<LegacyOperationMapping> {
    const sourceType = input?.sourceType;
    if (sourceType !== 'resource_cloud_save' && sourceType !== 'resource_distribution') {
        throw new DistributionExecutionError('旧任务来源类型无效', 400, 'INVALID_INPUT');
    }
    const taskId = requireText(input?.taskId, '旧任务 ID', 128);
    const requestId = optionalUuid(input.requestId, '请求 ID');
    const actor = optionalText(input.actor, '操作者', 200);

    return withTransaction(db, async client => {
        const taskResult = await client.query<LegacyTaskRow>(
            `SELECT source_type, id, kind, title, status, stage, target_provider, target_account_id, target_folder,
                    total_items, total_bytes, payload, error
             FROM transfer_tasks WHERE source_type = $1 AND id = $2 FOR UPDATE`, [sourceType, taskId]);
        const task = taskResult.rows[0];
        if (!task) throw new DistributionExecutionError('旧任务不存在', 404, 'LEGACY_TASK_NOT_FOUND');

        const reasonCodes: string[] = [];
        let provider = (task.target_provider ?? '').trim().toLowerCase() || null;
        let accountId: string | null = task.target_account_id;
        let targetPath: string | null = null;
        let manifestFingerprint = input.manifestFingerprint ?? null;
        let targetContentVersion: string | null = null;
        let legacyState = 'unknown';
        let targetId: string | null = null;

        if (sourceType === 'resource_distribution') {
            const targetResult = await client.query<LegacyTargetRow>(
                `SELECT id, provider, storage_account_id, target_folder, state, provider_task_id, provider_item_id,
                        content_fingerprint, verified_at, transfer_task_id
                 FROM resource_distribution_targets WHERE transfer_task_id = $1 FOR UPDATE`, [taskId]);
            const target = targetResult.rows[0];
            if (!target) {
                return {
                    mapped: false,
                    operationId: null,
                    operationKey: null,
                    effectKey: null,
                    state: null,
                    reasonCodes: ['LEGACY_TARGET_NOT_FOUND'],
                    blockedScope: { provider, accountId, targetPath: task.target_folder },
                    legacyTaskState: task.status,
                };
            }
            targetId = target.id;
            provider = target.provider.trim().toLowerCase();
            accountId = target.storage_account_id;
            targetPath = target.target_folder;
            manifestFingerprint = manifestFingerprint ?? target.content_fingerprint;
            targetContentVersion = target.content_fingerprint;
            legacyState = target.state;
        } else {
            const payload = (task.payload ?? {}) as Record<string, unknown>;
            const accountLabel = typeof payload.account === 'string' ? payload.account.trim() : '';
            if (!accountLabel) reasonCodes.push('LEGACY_ACCOUNT_LABEL_MISSING');
            const mapped = input.accountMapping?.[accountLabel];
            if (mapped) {
                try {
                    accountId = requireUuid(mapped, '映射账号 ID');
                } catch {
                    reasonCodes.push('LEGACY_ACCOUNT_MAPPING_INVALID');
                }
            } else {
                reasonCodes.push('LEGACY_ACCOUNT_MAPPING_MISSING');
            }
            targetPath = task.target_folder;
            legacyState = task.status;
        }

        if (!provider) reasonCodes.push('LEGACY_PROVIDER_MISSING');
        if (!accountId) reasonCodes.push('LEGACY_ACCOUNT_MAPPING_MISSING');
        if (!targetPath) reasonCodes.push('LEGACY_TARGET_PATH_MISSING');
        if (!manifestFingerprint) reasonCodes.push('LEGACY_MANIFEST_MISSING');

        if (reasonCodes.length || !provider || !accountId || !targetPath) {
            // 缺清单或缺账号映射：阻塞该账号与路径，不猜测其已成功。
            const blockedScope = { provider, accountId, targetPath: targetPath ? safePath(targetPath) : null };
            await recordExecutionAudit(client, {
                entityType: 'external_operation',
                entityId: deterministicUuid(['legacy-task-v1', sourceType, taskId]),
                action: 'LEGACY_TASK_BLOCKED',
                actorType: actor ? 'operator' : 'system',
                actorId: actor,
                requestId,
                before: { status: task.status, stage: task.stage },
                after: { blockedScope, reasonCodes },
                reason: reasonCodes.join(','),
            });
            return {
                mapped: false,
                operationId: null,
                operationKey: null,
                effectKey: null,
                state: null,
                reasonCodes: [...new Set(reasonCodes)],
                blockedScope,
                legacyTaskState: task.status,
            };
        }

        const effect = computeEffectKey({ kind: 'copy', provider, accountId, targetPath });
        const operationKey = computeOperationKey({
            effectKey: effect.key,
            action: 'COPY',
            manifestFingerprint,
            targetContentVersion,
            authorizationScope: `source:${sourceType}:${taskId}`,
        });
        const mappedState = legacyOperationState(legacyState, reasonCodes);

        const existing = await client.query<OperationRow>(
            `SELECT ${OPERATION_COLUMNS} FROM ${OPERATION_TABLE} WHERE operation_key = $1 FOR UPDATE`, [operationKey]);
        let operation = existing.rows[0] ? toOperation(existing.rows[0]) : null;
        if (!operation) {
            // 路由代次必须大于 0（迁移 CHECK）：取该来源当前路由代次，没有路由记录时退回 1。
            // 映射出的操作在路由切到 managed 之前不会被领取，因此这里不会伪造接管事实。
            const routeGeneration = await resolveLegacyRouteGeneration(client, sourceType, taskId, 'COPY');
            const inserted = await client.query<OperationRow>(
                `INSERT INTO ${OPERATION_TABLE}
                    (id, operation_key, effect_key, action, owner, route_generation, account_id, target_id,
                     input_digest, decision_id, state, execution_generation, receipt_ref, created_at, updated_at)
                 VALUES (gen_random_uuid(), $1, $2, 'COPY', $3, $4, $5::uuid, $6::uuid, $7, $8, $9, 0, $10::jsonb, now(), now())
                 RETURNING ${OPERATION_COLUMNS}`,
                [operationKey, effect.key, `legacy:${sourceType}`, routeGeneration, accountId, targetId, effect.key,
                    `legacy:${sourceType}`, mappedState,
                    JSON.stringify({ legacy: { sourceType, taskId, status: task.status, stage: task.stage } })]);
            operation = toOperation(inserted.rows[0]);
            await client.query(
                `INSERT INTO ${ATTEMPT_TABLE}
                    (id, operation_id, execution_generation, attempt_no, source_type, task_id, request_digest,
                     response_summary, error_class, started_at, finished_at)
                 VALUES (gen_random_uuid(), $1, $2, 1, $3, $4, $5, $6::jsonb, 'LEGACY_MAPPING', now(), now())
                 ON CONFLICT (operation_id, execution_generation, attempt_no) DO NOTHING`,
                [operation.id, routeGeneration, sourceType, taskId, effect.key,
                    JSON.stringify({ legacy: { status: task.status, stage: task.stage, provider, targetPath } })]);
        }

        // 映射写入与旧任务失去执行资格在同一事务完成，旧行保留。
        await client.query(
            `UPDATE transfer_tasks SET status = 'cancelled', error = 'TASK_MIGRATED_TO_SHARED_OPERATION',
                lease_token = NULL, lease_expires_at = NULL, updated_at = now()
             WHERE source_type = $1 AND id = $2`, [sourceType, taskId]);

        await recordExecutionAudit(client, {
            entityType: 'external_operation',
            entityId: operation.id,
            action: 'LEGACY_TASK_MAPPED',
            actorType: actor ? 'operator' : 'system',
            actorId: actor,
            requestId,
            before: { legacyTask: { sourceType, taskId, status: task.status, stage: task.stage } },
            after: { operationId: operation.id, operationKey, effectKey: effect.key, state: operation.state },
            reason: reasonCodes.join(',') || null,
        });

        return {
            mapped: true,
            operationId: operation.id,
            operationKey,
            effectKey: effect.key,
            state: operation.state,
            reasonCodes: [...new Set(reasonCodes)],
            blockedScope: null,
            legacyTaskState: task.status,
        };
    });
}

function safePath(value: string): string | null {
    try {
        return normalizeTargetPath(value);
    } catch {
        return null;
    }
}

/**
 * 旧任务状态到共用操作状态的映射（网盘契约 §4 第 3 步的接管表）。
 *
 * - 待运行且可证明未发请求 → `reserved`；
 * - 运行中、有部分回执、过期运行中 → `unknown`（禁止从头重跑）；
 * - 已核实成功 → `confirmed`（旧 `ready` 不直接转为自动可发布）。
 */
function legacyOperationState(legacyState: string, reasonCodes: string[]): OperationState {
    const state = (legacyState ?? '').trim().toUpperCase();
    if (reasonCodes.length) return 'unknown';
    switch (state) {
        case 'READY':
        case 'COMPLETED':
        case 'BROKEN':
            return 'confirmed';
        case 'WAITING':
        case 'PENDING':
        case 'TRANSFERRING':
        case 'VERIFYING':
        case 'CREATING_SHARE':
        case 'SAVING':
        case 'CHECKING':
        case 'UNKNOWN':
        case 'UNKNOWN_REQUIRES_RECONCILIATION':
        case 'RUNNING':
            return 'unknown';
        case 'FAILED_RETRYABLE':
        case 'FAILED_FINAL':
        case 'CANCELLED':
        case 'REMOVED':
        case 'EXPIRED':
            return 'failed';
        default:
            return 'unknown';
    }
}

// ---------------------------------------------------------------------------
// DB 层：审计
// ---------------------------------------------------------------------------

export interface ExecutionAuditEntry {
    entityType: 'external_operation' | 'execution_route';
    entityId: string;
    action: string;
    actorType?: 'operator' | 'rule' | 'ai' | 'system';
    actorId?: string | null;
    requestId?: string | null;
    before?: unknown;
    after?: unknown;
    reason?: string | null;
}

/**
 * 追加执行审计（总方案 §3.4 审计追加）。
 *
 * 只追加不修改；受限字段与分享链接在落库前被替换为占位引用。
 */
export async function recordExecutionAudit(db: ExecutionDb, entry: ExecutionAuditEntry): Promise<void> {
    const client = reader(db);
    const entityType = requireText(entry?.entityType, '审计实体类型', 64);
    const entityId = requireUuid(entry?.entityId, '审计实体 ID');
    const action = requireText(entry?.action, '审计动作', 100);
    const actorType = entry?.actorType ?? 'system';
    const actorId = optionalText(entry?.actorId, '操作者 ID', 200);
    const requestId = optionalText(entry?.requestId, '请求 ID', 64);
    const reason = optionalText(entry?.reason, '理由', 500);
    await client.query(
        `INSERT INTO ${AUDIT_TABLE} (entity_type, entity_id, action, actor_type, actor_id, request_id,
            before_summary, after_summary, reason, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, clock_timestamp())`,
        [entityType, entityId, action, actorType, actorId, requestId,
            JSON.stringify(redactRestricted(entry.before ?? null)), JSON.stringify(redactRestricted(entry.after ?? null)), reason]);
}
