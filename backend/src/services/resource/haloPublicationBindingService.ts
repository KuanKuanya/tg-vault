import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { transaction } from '../../db/transaction.js';
import type { ReconciliationVerificationContext, ReconciliationVerifier } from './reconciliationVerification.js';
import { assertBrandedValidationPassed } from './brandedValidationGate.js';
import { resolveBindingFreezeScopes } from './freezeGate.js';
import {
    assertRestorable,
    readRestorationRequirement,
    TakedownClosureError,
} from './takedownClosureService.js';

/**
 * M2 Halo 发布绑定服务：发布绑定、单调发布版本、载荷摘要、字段锁、人工下架保护、
 * 分步台账、对账阻塞与回读投影。
 *
 * 对应[发布契约](../../../../docs/resource-m2-halo-contract.md)：
 * - §1 写入所有权与存量身份（`bindingId`/`externalKey`/`sourceKey`/`publishRevision`/`remoteVersion`/`manualLockVersion`，
 *   同站点键空间唯一；存量沿用旧键且不把旧键搬进 `legacy_external_key`）；
 * - §2 发布事件与快照（§2.1 本地事务整笔提交；§2.2 幂等键、`payloadDigest`、RFC 8785 规范化、
 *   `sources`/`removeSourceKeys` 排序去重、缺失与空数组可区分）；
 * - §4 操作矩阵（PUBLISH/UPDATE/HIDE_SOURCE/DISABLE_DOWNLOAD/UNPUBLISH/RESTORE 的允许条件与效果）；
 * - §5 并发保护和部分成功（§5.1 Halo 最终写入条件与人工下架保护、§5.2 TG Vault 分步台账）；
 * - §6 错误和恢复（迟到回执只追加历史、未知写入持久化对账阻塞、只有核对器能凭证据解除阻塞）。
 *
 * 对应[总方案](../../../../docs/automated-resource-operations-platform-plan.md)：
 * - §4.3.5 发布绑定、分步台账、下架与审计；§11.2 稳定绑定、单调版本与分步台账；
 * - §11.3 字段归属与合并、手工下架保护、来源隐藏与撤回。
 *
 * 对应[迁移契约](../../../../docs/resource-m1-migration-contract.md)：
 * - §3 三类版本分别选取（发布版本、已应用水位、分享修订分别推进；`resource_publication_items`
 *   保存每次发布的完整入口集合，移除全部入口的事件可以为空）。
 *
 * 约束：
 * - 凭据、分享链接与提取码不得进入摘要、日志、收据与审计行，只允许受限引用（`shareRef`）；
 * - 业务版本与执行代次以十进制字符串传输并按整数比较（`protocolVersion` 为整数）；
 * - 回读结果只是投影，永远不是发布状态的唯一事实来源；
 * - 安全处置（HIDE_SOURCE/DISABLE_DOWNLOAD/UNPUBLISH）不得被权限、分享、预算或队列状态阻断。
 */

/** 审计表名（总方案 §4.3.5）。 */
const AUDIT_TABLE = 'resource_audit_events';

/** 发布绑定表（总方案 §4.3.5）。 */
const BINDING_TABLE = 'resource_publication_bindings';

/** 站点键空间表（总方案 §4.3.5）。 */
const KEYS_TABLE = 'resource_publication_keys';

/** 分步台账与尝试追加表（发布契约 §5.2）。 */
const STEPS_TABLE = 'resource_halo_publish_steps';
const STEP_ATTEMPTS_TABLE = 'resource_halo_publish_step_attempts';

/** 未知写入的持久化阻塞表（发布契约 §6）。 */
const BLOCKS_TABLE = 'resource_halo_reconciliation_blocks';

/** Outbox 表（发布契约 §2.1）。 */
const OUTBOX_TABLE = 'resource_halo_publish_outbox';

/** 每次发布的完整入口集合（迁移契约 §3）。 */
const PUBLICATION_ITEMS_TABLE = 'resource_publication_items';

/** 绑定协议版本：Outbox 行协议 >= 2 表示绑定协议（发布契约 §2.1.4）。 */
export const BINDING_PROTOCOL_VERSION = 2;

/** 命令载荷格式版本：发布契约 §3 联调样例的 `protocolVersion` 为 1。 */
export const BINDING_PAYLOAD_PROTOCOL_VERSION = 1;

/** 恢复凭据的最大时效（毫秒）；超期凭据不再放行自动恢复。 */
export const RESTORE_CREDENTIAL_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const OPERATIONS = ['PUBLISH', 'UPDATE', 'HIDE_SOURCE', 'DISABLE_DOWNLOAD', 'UNPUBLISH', 'RESTORE'] as const;

/**
 * 安全处置操作：只收缩曝光（下架、关闭下载、隐藏入口）。
 *
 * 这些操作在存在未解除的对账阻塞时仍然允许提交 —— 阻塞是写入侧的保护，不是曝光侧的闸门，
 * 不能因为上一次写入结果未知就放弃收缩曝光（网盘契约 §1.2、发布契约 §6）。
 */
const SAFETY_OPERATIONS: ReadonlySet<string> = new Set(['HIDE_SOURCE', 'DISABLE_DOWNLOAD', 'UNPUBLISH']);

const STEPS = [
    'ENSURE_ARTICLE',
    'IMPORT_RESOURCE',
    'SYNC_METADATA',
    'PUBLISH_ARTICLE',
    'HIDE_SOURCE',
    'DISABLE_DOWNLOAD',
    'UNPUBLISH',
    'RESTORE',
    'READBACK',
] as const;

const STEP_STATES = ['pending', 'running', 'succeeded', 'failed', 'skipped', 'unknown'] as const;

const ATTEMPT_STATES = ['started', 'succeeded', 'failed', 'unknown'] as const;

/** 凭据类键名：这些键不得进入命令载荷、摘要、收据、审计与回读投影。 */
const CREDENTIAL_KEY_PATTERN =
    /^(shareurl|share_url|sharelink|share_link|extractioncode|extraction_code|pwd|password|passcode|token|secret|cookie|authorization|apikey|api_key|credential|credentials)$/i;

/** 落库前需要剔除的凭据类键名（比载荷校验更宽，覆盖审计与回读摘要）。 */
const SENSITIVE_KEY_PATTERN =
    /(shareurl|share_url|sharelink|share_link|extractioncode|extraction_code|password|passcode|pwd|token|secret|cookie|authorization|apikey|api_key|credential|credentials)/i;

export type HaloPublicationDb = Pool | PoolClient;

export type HaloPublicationOperation = (typeof OPERATIONS)[number];

export type HaloPublicationStep = (typeof STEPS)[number];

export type HaloPublicationStepState = (typeof STEP_STATES)[number];

export type HaloPublicationAttemptState = (typeof ATTEMPT_STATES)[number];

export type HaloPublicationDecision = 'allow' | 'review' | 'deny';

/** 服务错误：携带 HTTP 状态码与稳定错误码，风格与 `MasterServiceError` 一致。 */
export class HaloPublicationServiceError extends Error {
    constructor(
        message: string,
        readonly statusCode = 400,
        readonly code = 'INVALID_REQUEST',
        readonly reasonCodes: readonly string[] = [],
    ) {
        super(message);
        this.name = 'HaloPublicationServiceError';
    }
}

/** 绑定内下载入口的稳定描述：只允许受限引用，不允许凭据。 */
export interface PublicationSource {
    /** 绑定内下载入口稳定 ID；换 URL 或提取码保持该 ID 并递增 `shareRevision`。 */
    sourceKey: string;
    /** 分享修订（十进制字符串），递增表示入口内容变化。 */
    shareRevision: string;
    /** 受限引用（例如 `verified-share-b-v3`）；不得放完整链接或提取码。 */
    shareRef?: string | null;
    /** 交付选中的发行版本（写入 `resource_publication_items`）。 */
    editionId?: string | null;
    /** 资产集 ID。 */
    assetSetId?: string | null;
    /** 清单摘要。 */
    manifestDigest?: string | null;
    /** 网盘提供方，仅作展示。 */
    provider?: string | null;
}

/** 命令载荷：发布契约 §3 的命令体。 */
export interface PublishCommandPayload {
    protocolVersion: number;
    siteKey: string;
    bindingId: string;
    externalKey: string;
    publishRevision: string;
    operation: HaloPublicationOperation;
    expectedRemoteVersion?: string;
    manualLockVersion: string;
    removeSourceKeys?: string[];
    sources?: PublicationSource[];
    /** 受管字段（标题、简介、分类、标签等）；摘要覆盖这些字段。 */
    fields?: Record<string, unknown>;
    /** 尝试级请求 ID；不进入摘要。 */
    requestId?: string;
    /** 载荷摘要；不进入摘要输入。 */
    payloadDigest?: string;
}

/** 构造命令载荷的输入。 */
export interface BuildPublishPayloadInput {
    protocolVersion?: number;
    siteKey: string;
    bindingId: string;
    externalKey: string;
    publishRevision: string | number;
    operation: HaloPublicationOperation;
    expectedRemoteVersion?: string | null;
    manualLockVersion: string | number;
    removeSourceKeys?: readonly string[] | undefined;
    sources?: readonly PublicationSource[] | undefined;
    fields?: Record<string, unknown> | undefined;
    requestId?: string | null;
}

/** 发布意图：操作矩阵与保护规则的输入。 */
export interface PublishIntentInput {
    operation: HaloPublicationOperation;
    expectedRemoteVersion?: string | null;
    manualLockVersion?: string | number | null;
    /** 显式恢复凭据（站点、绑定、锁代次、意图绑定，单次消费）。 */
    restoreCredential?: RestoreCredential | null;
    /** 是否具备发布权限。 */
    publicationPermission?: boolean | null;
    /** 是否存在独立验证通过的健康分享。 */
    hasHealthyShare?: boolean | null;
    /** 预算/配额是否可用。 */
    budgetAvailable?: boolean | null;
    /** 发布队列是否暂停。 */
    publicationQueuePaused?: boolean | null;
    /** 本次意图是否开启下载组件。 */
    downloadEnabled?: boolean | null;
    /** 是否显式重新开启此前关闭的下载组件。 */
    explicitDownloadEnable?: boolean | null;
    /** 同一候选片段未确认的发布目标数（>=2 需人工复核）。 */
    candidateUnconfirmedTargets?: number | null;
    /** 变更后的完整目标入口集合；`undefined` 表示字段不变，`[]` 表示空集合。 */
    sources?: readonly PublicationSource[] | undefined;
    /** 待移除入口。 */
    removeSourceKeys?: readonly string[] | undefined;
    /** 本次要写入的受管字段。 */
    fields?: Record<string, unknown> | undefined;
    /** 恢复凭据时效判断基准（毫秒或 ISO 时间）；缺省取当前时间。 */
    now?: string | number | null;
}

/** 显式恢复凭据。 */
export interface RestoreCredential {
    credentialId?: string | null;
    siteKey?: string | null;
    bindingId?: string | null;
    manualLockVersion?: string | number | null;
    operation?: string | null;
    /** 是否同时显式解除相关冻结。 */
    releaseFrozen?: boolean | null;
    issuedAt?: string | null;
    /** 凭据是否已被消费（单次消费）。 */
    consumed?: boolean | null;
}

/** 绑定快照（决策与控制台读模型的最小视图）。 */
export interface PublicationBindingSnapshot {
    id: string;
    siteKey?: string | null;
    state?: string | null;
    externalKey?: string | null;
    remoteVersion?: string | null;
    manualLockVersion?: string | number | null;
    publishRevision?: string | number | null;
    appliedRevision?: string | number | null;
    fieldLocks?: Record<string, unknown> | null;
    manualUnpublishedAt?: string | null;
    frozenAt?: string | null;
    /** 下载组件是否仍然开启；此前关闭后普通更新不得顺带开启。 */
    downloadEnabled?: boolean | null;
    /** 绑定当前的入口集合，用于 HIDE_SOURCE 子集校验。 */
    currentSourceKeys?: readonly string[] | null;
}

/** 意图判定结果。 */
export interface PublishIntentEvaluation {
    /** 是否可以按本意图继续（`review` 需要人工介入，不算放行）。 */
    allowed: boolean;
    decision: HaloPublicationDecision;
    reasonCodes: string[];
}

/** 完整绑定视图。 */
export interface PublicationBinding {
    id: string;
    siteKey: string;
    masterId: string;
    haloName: string | null;
    resourceName: string | null;
    slug: string | null;
    canonicalUrl: string | null;
    remoteVersion: string | null;
    manualLockVersion: string;
    externalKey: string;
    legacyExternalKey: string | null;
    candidateId: string | null;
    publishRevision: string;
    appliedRevision: string;
    appliedDigest: string | null;
    state: string;
    fieldLocks: Record<string, unknown>;
    manualUnpublishedAt: string | null;
    manualUnpublishedBy: string | null;
    frozenAt: string | null;
    frozenReason: string | null;
    lastReadbackAt: string | null;
    lastReadbackResult: Record<string, unknown> | null;
    /** 下载组件状态：绑定表没有该列，只能来自最近一次回读投影。 */
    downloadEnabled: boolean | null;
    /** 绑定当前入口集合：来自最近一次回读投影。 */
    currentSourceKeys: string[];
    createdAt: string;
    updatedAt: string;
}

/* -------------------------------------------------------------------------- */
/* 纯函数：规范化、摘要、幂等键、版本比较与操作矩阵                            */
/* -------------------------------------------------------------------------- */

/** UTF-16 码元序比较（与 RFC 8785 的键排序一致）。 */
function compareCodeUnits(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * RFC 8785 风格的确定性 JSON 子集：
 * 对象键按 UTF-16 码元升序、数组保持顺序、无空白、数字用最短往返表示、
 * 字符串按 JSON 转义、值为 `undefined` 的成员被丢弃。
 */
export function canonicalJsonForDigest(value: unknown): string {
    return canonicalize(value);
}

function canonicalize(value: unknown): string {
    if (value === null) return 'null';
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
            throw new HaloPublicationServiceError('摘要输入包含非有限数值', 400, 'INVALID_INPUT');
        }
        return JSON.stringify(value) ?? '0';
    }
    if (typeof value === 'string') return JSON.stringify(value);
    if (typeof value === 'bigint') {
        throw new HaloPublicationServiceError('摘要输入不支持 bigint', 400, 'INVALID_INPUT');
    }
    if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') return 'null';
    if (Array.isArray(value)) return `[${value.map(item => canonicalize(item)).join(',')}]`;
    const record = value as Record<string, unknown>;
    const toJSON = (record as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === 'function') {
        return canonicalize((toJSON as () => unknown).call(record));
    }
    const keys = Object.keys(record)
        .filter(key => {
            const member = record[key];
            return member !== undefined && typeof member !== 'function' && typeof member !== 'symbol';
        })
        .sort(compareCodeUnits);
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalize(record[key])}`).join(',')}}`;
}

/** 摘要输入：去掉顶层 `payloadDigest` 与尝试级 `requestId`。 */
function digestInputOf(payload: unknown): unknown {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
    const copy: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
        if (key === 'payloadDigest' || key === 'requestId' || key === 'request_id') continue;
        copy[key] = value;
    }
    return copy;
}

/**
 * 载荷摘要：`sha256:` 加小写十六进制，覆盖版本、操作、期望令牌、锁代次、受管字段与入口版本。
 * 顶层 `payloadDigest` 与尝试级 `requestId` 不参与摘要。
 */
export function computePayloadDigest(payload: unknown): string {
    const canonical = canonicalJsonForDigest(digestInputOf(payload));
    return `sha256:${createHash('sha256').update(Buffer.from(canonical, 'utf8')).digest('hex')}`;
}

/** 意图指纹：忽略发布版本，用于识别“同一意图的重试”。 */
function intentFingerprintOf(payload: unknown): string {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return canonicalJsonForDigest(payload);
    const copy = { ...(payload as Record<string, unknown>) };
    delete copy.publishRevision;
    return canonicalJsonForDigest(digestInputOf(copy));
}

/** 十进制版本字符串归一（业务版本与代次以十进制字符串传输）。 */
function toDecimalString(value: unknown, field: string): string {
    if (typeof value === 'number') {
        if (!Number.isSafeInteger(value) || value < 0) {
            throw new HaloPublicationServiceError(`${field} 无效`, 400, 'INVALID_INPUT');
        }
        return String(value);
    }
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (/^\d{1,19}$/.test(trimmed)) return trimmed;
    }
    throw new HaloPublicationServiceError(`${field} 无效`, 400, 'INVALID_INPUT');
}

/**
 * 比较高斯版本：协议版本与执行代次以十进制字符串传输，按整数比较，
 * 不做字典序比较（`"10"` 大于 `"9"`）。
 */
export function compareVersions(left: string | number, right: string | number): number {
    const a = BigInt(toDecimalString(left, '版本'));
    const b = BigInt(toDecimalString(right, '版本'));
    if (a === b) return 0;
    return a < b ? -1 : 1;
}

/**
 * 意图重试判定结果。
 *
 * - `retry`：候选事件就是本次请求的重试 → 返回原收据，不再新建事件；
 * - `new-version`：候选事件是更早版本上的同一内容（内容回到旧形态）→ 必须走正常版本分配；
 * - `conflict`：同一个目标版本已被另一个幂等键占用 → 判幂等冲突。
 */
export type IntentRetryDecision = 'retry' | 'new-version' | 'conflict';

/** 意图重试判定的输入。 */
export interface IntentRetryDecisionInput {
    /** 候选事件（已存在）的发布版本。 */
    candidateRevision: string;
    /** 候选事件的幂等键。 */
    candidateKey: string;
    /** 绑定当前发布水位（服务端权威事实，绑定行锁内读取）。 */
    watermark: string;
    /** 客户端显式声明的目标版本（显式幂等键内含的版本）；缺省为 null。 */
    targetRevision: string | null;
    /** 客户端提交的显式幂等键；缺省为 null。 */
    explicitKey: string | null;
    /** 客户端声明的预期当前水位；缺省为 null。 */
    expectedPublishRevision: string | number | null;
}

/**
 * 判定「内容相同的候选事件」是不是本次请求的重试。
 *
 * 意图指纹忽略发布版本（内容回到旧形态时指纹不变），因此必须再引入一个维度：
 * 服务端权威事实（绑定发布水位）与客户端显式声明的目标版本。
 *
 * - 客户端用显式幂等键声明了目标版本：只有正好占用该目标版本的事件才是同一次请求；
 *   目标版本更高说明客户端明确要求新版本（内容回到旧形态 A→B→A），不得折叠成重试；
 *   同一目标版本被别的幂等键占用时判幂等冲突。
 * - 客户端没有声明目标版本：只有仍是发布水位头部（未被后续版本取代）的事件才是重试；
 *   水位已推进说明其间发生过服务端可观测的版本推进，同内容再次提交属于新的发布意图。
 */
export function decideIntentRetry(input: IntentRetryDecisionInput): IntentRetryDecision {
    if (input.targetRevision !== null) {
        if (compareVersions(input.candidateRevision, input.targetRevision) !== 0) return 'new-version';
        return input.explicitKey === input.candidateKey ? 'retry' : 'conflict';
    }
    if (compareVersions(input.candidateRevision, input.watermark) !== 0) return 'new-version';
    if (input.expectedPublishRevision === null) return 'retry';
    const expected = BigInt(toDecimalString(input.expectedPublishRevision, '预期发布版本'));
    const candidate = BigInt(toDecimalString(input.candidateRevision, '候选发布版本'));
    // 预期水位等于头部版本：客户端知道当前状态，同内容即同一意图。
    if (expected === candidate) return 'retry';
    // 预期水位比头部版本少一：客户端就是创建该事件的那次请求，网络重试必须幂等。
    if (candidate > 0n && expected === candidate - 1n) return 'retry';
    return 'new-version';
}

/** 命令载荷不得携带凭据、分享链接与提取码。 */
function assertNoCredentials(value: unknown, path: string): void {
    if (Array.isArray(value)) {
        value.forEach((item, index) => assertNoCredentials(item, `${path}[${index}]`));
        return;
    }
    if (!value || typeof value !== 'object') return;
    for (const [key, member] of Object.entries(value as Record<string, unknown>)) {
        if (CREDENTIAL_KEY_PATTERN.test(key)) {
            throw new HaloPublicationServiceError(
                `${path}.${key} 不得携带凭据、分享链接或提取码`, 400, 'CREDENTIAL_NOT_ALLOWED');
        }
        assertNoCredentials(member, `${path}.${key}`);
    }
}

/** 剔除凭据类成员（落库前统一处理审计摘要、回读投影与收据）。 */
export function sanitizeForStorage(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(item => sanitizeForStorage(item));
    if (value && typeof value === 'object') {
        const output: Record<string, unknown> = {};
        for (const [key, member] of Object.entries(value as Record<string, unknown>)) {
            if (SENSITIVE_KEY_PATTERN.test(key)) continue;
            output[key] = sanitizeForStorage(member);
        }
        return output;
    }
    return value;
}

function requireOperation(value: unknown): HaloPublicationOperation {
    if (typeof value !== 'string' || !OPERATIONS.includes(value as HaloPublicationOperation)) {
        throw new HaloPublicationServiceError('发布操作无效', 400, 'INVALID_INPUT');
    }
    return value as HaloPublicationOperation;
}

function requireStep(value: unknown): HaloPublicationStep {
    if (typeof value !== 'string' || !STEPS.includes(value as HaloPublicationStep)) {
        throw new HaloPublicationServiceError('发布步骤无效', 400, 'INVALID_INPUT');
    }
    return value as HaloPublicationStep;
}

function requireStepState(value: unknown): HaloPublicationStepState {
    if (typeof value !== 'string' || !STEP_STATES.includes(value as HaloPublicationStepState)) {
        throw new HaloPublicationServiceError('步骤状态无效', 400, 'INVALID_INPUT');
    }
    return value as HaloPublicationStepState;
}

function requireAttemptState(value: unknown): HaloPublicationAttemptState {
    if (typeof value !== 'string' || !ATTEMPT_STATES.includes(value as HaloPublicationAttemptState)) {
        throw new HaloPublicationServiceError('尝试状态无效', 400, 'INVALID_INPUT');
    }
    return value as HaloPublicationAttemptState;
}

/**
 * 构造命令载荷：
 * - `sources` 按 `sourceKey` 升序、`removeSourceKeys` 升序，两组各自拒绝重复键；
 * - 缺失与空数组必须可区分（缺失即不出现该键，空数组为 `[]`）；
 * - 顶层 `payloadDigest` 与尝试级 `requestId` 不进入摘要输入。
 */
export function buildPublishPayload(input: BuildPublishPayloadInput): PublishCommandPayload {
    const siteKey = requireShortText(input?.siteKey, '站点键', 100);
    const bindingId = requireUuid(input?.bindingId, '绑定 ID');
    const externalKey = requireShortText(input?.externalKey, '外部键', 200);
    const operation = requireOperation(input?.operation);
    const protocolVersion = typeof input?.protocolVersion === 'number'
        ? Math.trunc(input.protocolVersion)
        : BINDING_PAYLOAD_PROTOCOL_VERSION;
    if (!Number.isSafeInteger(protocolVersion) || protocolVersion < 1) {
        throw new HaloPublicationServiceError('协议版本无效', 400, 'INVALID_INPUT');
    }
    const payload: PublishCommandPayload = {
        protocolVersion,
        siteKey,
        bindingId,
        externalKey,
        publishRevision: toDecimalString(input?.publishRevision, '发布版本'),
        operation,
        manualLockVersion: toDecimalString(input?.manualLockVersion, '人工锁代次'),
    };
    const expectedRemoteVersion = optionalShortText(input?.expectedRemoteVersion, '期望远端令牌', 200);
    if (expectedRemoteVersion) payload.expectedRemoteVersion = expectedRemoteVersion;
    if (input?.removeSourceKeys !== undefined) {
        payload.removeSourceKeys = sortedUniqueKeys(input.removeSourceKeys, '待移除入口');
    }
    if (input?.sources !== undefined) {
        // 先校验原始输入：凭据类成员必须被拒绝而不是被静默丢弃。
        assertNoCredentials(input.sources, 'sources');
        const sources = input.sources.map((source, index) => normalizeSource(source, index));
        payload.sources = sortSources(sources);
    }
    if (input?.fields !== undefined) {
        if (!input.fields || typeof input.fields !== 'object' || Array.isArray(input.fields)) {
            throw new HaloPublicationServiceError('受管字段无效', 400, 'INVALID_INPUT');
        }
        payload.fields = input.fields as Record<string, unknown>;
    }
    const requestId = optionalShortText(input?.requestId, '请求 ID', 100);
    if (requestId) payload.requestId = requestId;
    return payload;
}

/** 幂等键：`halo:<siteKey>:<bindingId>:<publishRevision>:<operation>`，步骤键另加 `:<step>`。 */
export function buildIdempotencyKey(
    input: { siteKey: string; bindingId: string; publishRevision: string | number; operation: string },
    step?: string | null,
): string {
    const siteKey = requireShortText(input?.siteKey, '站点键', 100);
    const bindingId = requireUuid(input?.bindingId, '绑定 ID');
    const revision = toDecimalString(input?.publishRevision, '发布版本');
    const operation = requireShortText(input?.operation, '发布操作', 40);
    const base = `halo:${siteKey}:${bindingId}:${revision}:${operation}`;
    if (step === undefined || step === null || step === '') return base;
    return `${base}:${requireShortText(step, '发布步骤', 40)}`;
}

/** 解析幂等键；返回各段或 `null`（格式不符）。 */
function parseIdempotencyKey(key: string): { siteKey: string; bindingId: string; publishRevision: string; operation: string } | null {
    const parts = key.split(':');
    if (parts.length < 5 || parts[0] !== 'halo') return null;
    const [, siteKey, bindingId, publishRevision, operation] = parts;
    if (!siteKey || !bindingId || !publishRevision || !operation) return null;
    if (!/^\d{1,19}$/.test(publishRevision)) return null;
    return { siteKey, bindingId, publishRevision, operation };
}

/**
 * 判定发布意图（发布契约 §4 操作矩阵 + §5.1 保护规则）。
 *
 * 关键不变式：
 * - 人工下架或冻结阻断 PUBLISH/UPDATE；恢复只认显式恢复凭据与匹配的锁代次；
 * - HIDE_SOURCE/DISABLE_DOWNLOAD/UNPUBLISH 是安全处置，不被权限、分享、预算或队列状态阻断；
 * - UNPUBLISH 不需要候选、资产或分享；
 * - UPDATE 不得顺带开启此前关闭的下载组件；
 * - 同一候选片段出现两个未确认目标时进人工复核。
 */
export function evaluatePublishIntent(
    binding: PublicationBindingSnapshot,
    intent: PublishIntentInput,
): PublishIntentEvaluation {
    if (!binding || typeof binding.id !== 'string' || !binding.id) {
        throw new HaloPublicationServiceError('绑定快照无效', 400, 'INVALID_INPUT');
    }
    const operation = requireOperation(intent?.operation);
    const safety = operation === 'HIDE_SOURCE' || operation === 'DISABLE_DOWNLOAD' || operation === 'UNPUBLISH';
    const exposure = operation === 'PUBLISH' || operation === 'UPDATE' || operation === 'RESTORE';
    const reasons: string[] = [];

    // 同一候选片段出现两个未确认发布目标：曝光动作进人工复核，安全处置不受影响。
    if (!safety && (intent.candidateUnconfirmedTargets ?? 0) >= 2) {
        return { allowed: false, decision: 'review', reasonCodes: ['CANDIDATE_TARGET_CONFLICT'] };
    }

    const manualUnpublished = Boolean(binding.manualUnpublishedAt) || binding.state === 'unpublished';
    const frozen = Boolean(binding.frozenAt) || binding.state === 'frozen';

    // 锁代次与远端令牌：曝光动作必须与本地预期一致；安全处置在条件失配时先回读再收缩。
    const bindingLock = binding.manualLockVersion ?? 0;
    const intentLock = intent.manualLockVersion ?? bindingLock;
    if (exposure && compareVersions(intentLock, bindingLock) !== 0) {
        reasons.push('MANUAL_LOCK_VERSION_MISMATCH');
    }
    if (exposure && intent.expectedRemoteVersion && binding.remoteVersion
        && intent.expectedRemoteVersion !== binding.remoteVersion) {
        reasons.push('REMOTE_VERSION_MISMATCH');
    }

    // 人工下架保护：旧任务、旧版本与自动重试都不得重新上线。
    if (manualUnpublished && (operation === 'PUBLISH' || operation === 'UPDATE')) {
        reasons.push('MANUAL_UNPUBLISHED');
    }

    // 冻结：投诉/下架优先级最高，冻结后自动流程不得重新发布或恢复。
    if (frozen && (operation === 'PUBLISH' || operation === 'UPDATE')) {
        reasons.push('FROZEN');
    }

    // 显式恢复：必须携带新鲜恢复凭据并匹配当前锁代次；冻结还需显式解除。
    if (operation === 'RESTORE') {
        const credential = intent.restoreCredential;
        if (!credential) {
            reasons.push('RESTORE_CREDENTIAL_MISSING');
        } else {
            if (credential.consumed) reasons.push('RESTORE_CREDENTIAL_CONSUMED');
            if (credential.siteKey && binding.siteKey && credential.siteKey !== binding.siteKey) {
                reasons.push('RESTORE_CREDENTIAL_SCOPE_MISMATCH');
            }
            if (credential.bindingId && credential.bindingId !== binding.id) {
                reasons.push('RESTORE_CREDENTIAL_SCOPE_MISMATCH');
            }
            if (credential.operation && credential.operation !== operation) {
                reasons.push('RESTORE_CREDENTIAL_SCOPE_MISMATCH');
            }
            if (credential.manualLockVersion === undefined || credential.manualLockVersion === null) {
                reasons.push('RESTORE_LOCK_VERSION_MISSING');
            } else if (compareVersions(credential.manualLockVersion, intentLock) !== 0) {
                reasons.push('RESTORE_LOCK_VERSION_MISMATCH');
            }
            const issuedAt = credential.issuedAt ? Date.parse(credential.issuedAt) : Number.NaN;
            if (Number.isFinite(issuedAt)) {
                const now = intent.now === undefined || intent.now === null
                    ? Date.now()
                    : (typeof intent.now === 'number' ? intent.now : Date.parse(intent.now));
                if (Number.isFinite(now) && now - issuedAt > RESTORE_CREDENTIAL_MAX_AGE_MS) {
                    reasons.push('RESTORE_CREDENTIAL_STALE');
                }
            }
            if (frozen && credential.releaseFrozen !== true) reasons.push('FROZEN');
        }
    }

    // 字段锁：人工锁定字段不得被自动同步覆盖。
    if (exposure && intent.fields) {
        const locked = lockedFieldNames(binding.fieldLocks);
        const conflicts = Object.keys(intent.fields).filter(key => locked.has(key));
        if (conflicts.length) reasons.push('FIELD_LOCK_CONFLICT');
    }

    // UPDATE 不得顺带开启此前关闭的下载组件。
    if (operation === 'UPDATE' && binding.downloadEnabled === false) {
        const enables = intent.downloadEnabled === true
            || (intent.sources !== undefined && intent.sources.length > 0);
        if (enables && intent.explicitDownloadEnable !== true) {
            reasons.push('DOWNLOAD_REENABLE_NOT_ALLOWED');
        }
    }

    // HIDE_SOURCE 的剩余来源必须是当前集合的子集，不能替换成不同链接。
    if (operation === 'HIDE_SOURCE' && intent.sources && binding.currentSourceKeys) {
        const current = new Set(binding.currentSourceKeys);
        if (intent.sources.some(source => !current.has(source.sourceKey))) {
            reasons.push('SOURCE_SET_NOT_SUBSET');
        }
    }

    // 曝光动作的发布前置条件（安全处置不受这些条件影响）。
    if (operation === 'PUBLISH' || operation === 'UPDATE') {
        if (intent.publicationPermission === false) reasons.push('PUBLICATION_PERMISSION_MISSING');
        if (intent.budgetAvailable === false) reasons.push('BUDGET_EXHAUSTED');
        if (intent.publicationQueuePaused === true) reasons.push('PUBLICATION_QUEUE_PAUSED');
    }
    if (operation === 'PUBLISH') {
        const noShare = intent.hasHealthyShare === false
            || (intent.sources !== undefined && intent.sources.length === 0)
            || (intent.sources === undefined && intent.hasHealthyShare !== true);
        if (noShare) reasons.push('NO_HEALTHY_SHARE');
    }

    if (reasons.length === 0) return { allowed: true, decision: 'allow', reasonCodes: [] };
    const reviewOnly = reasons.every(code => code === 'FIELD_LOCK_CONFLICT' || code === 'CANDIDATE_TARGET_CONFLICT');
    if (reviewOnly) return { allowed: false, decision: 'review', reasonCodes: reasons };
    return { allowed: false, decision: 'deny', reasonCodes: reasons };
}

/* -------------------------------------------------------------------------- */
/* 数据库辅助                                                                  */
/* -------------------------------------------------------------------------- */

function isPool(db: HaloPublicationDb): db is Pool {
    // pg 的 PoolClient 也有 connect()，只能用 release() 区分：事务客户端有 release()，连接池没有。
    const candidate = db as unknown as { connect?: unknown; release?: unknown };
    return typeof candidate.connect === 'function' && typeof candidate.release !== 'function';
}

function reader(db: HaloPublicationDb): PoolClient {
    return db as PoolClient;
}

/** 传入连接池时由本函数开启事务；传入客户端时调用方持有事务。 */
async function withTransaction<Result>(
    db: HaloPublicationDb,
    operation: (client: PoolClient) => Promise<Result>,
): Promise<Result> {
    if (isPool(db)) return transaction(db, operation);
    return operation(db as PoolClient);
}

function requireUuid(value: unknown, field: string): string {
    if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
        throw new HaloPublicationServiceError(`${field} 无效`, 400, 'INVALID_INPUT');
    }
    return value.toLowerCase();
}

function requireShortText(value: unknown, field: string, maxLength = 500): string {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
        throw new HaloPublicationServiceError(`${field} 无效`, 400, 'INVALID_INPUT');
    }
    return value.trim();
}

function optionalShortText(value: unknown, field: string, maxLength = 500): string | null {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string' || value.length > maxLength) {
        throw new HaloPublicationServiceError(`${field} 无效`, 400, 'INVALID_INPUT');
    }
    return value.trim();
}

function requirePositiveInteger(value: unknown, field: string): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
        throw new HaloPublicationServiceError(`${field} 无效`, 400, 'INVALID_INPUT');
    }
    return value;
}

function toJsonObject(value: unknown): Record<string, unknown> {
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
    return {};
}

function lockedFieldNames(fieldLocks: Record<string, unknown> | null | undefined): Set<string> {
    const names = new Set<string>();
    if (!fieldLocks || typeof fieldLocks !== 'object') return names;
    const container = fieldLocks.fields && typeof fieldLocks.fields === 'object' && !Array.isArray(fieldLocks.fields)
        ? (fieldLocks.fields as Record<string, unknown>)
        : fieldLocks;
    for (const [key, value] of Object.entries(container)) {
        if (value === false || value === null || value === undefined) continue;
        names.add(key);
    }
    return names;
}

/** 排序并拒绝重复键。 */
function sortedUniqueKeys(keys: readonly string[], field: string): string[] {
    if (!Array.isArray(keys)) throw new HaloPublicationServiceError(`${field}无效`, 400, 'INVALID_INPUT');
    const normalized = keys.map(key => requireShortText(key, field, 200));
    const sorted = [...normalized].sort(compareCodeUnits);
    for (let index = 1; index < sorted.length; index += 1) {
        if (sorted[index] === sorted[index - 1]) {
            throw new HaloPublicationServiceError(`${field}存在重复键`, 400, 'DUPLICATE_SOURCE_KEY');
        }
    }
    return sorted;
}

function normalizeSource(source: PublicationSource, index: number): PublicationSource {
    if (!source || typeof source !== 'object') {
        throw new HaloPublicationServiceError(`来源[${index}]无效`, 400, 'INVALID_INPUT');
    }
    const normalized: PublicationSource = {
        sourceKey: requireShortText(source.sourceKey, `来源[${index}]的 sourceKey`, 200),
        shareRevision: toDecimalString(source.shareRevision, `来源[${index}]的 shareRevision`),
    };
    if (source.shareRef !== undefined && source.shareRef !== null) {
        normalized.shareRef = requireShortText(source.shareRef, `来源[${index}]的 shareRef`, 300);
    }
    if (source.editionId !== undefined && source.editionId !== null) {
        normalized.editionId = requireUuid(source.editionId, `来源[${index}]的 editionId`);
    }
    if (source.assetSetId !== undefined && source.assetSetId !== null) {
        normalized.assetSetId = requireUuid(source.assetSetId, `来源[${index}]的 assetSetId`);
    }
    if (source.manifestDigest !== undefined && source.manifestDigest !== null) {
        normalized.manifestDigest = requireShortText(source.manifestDigest, `来源[${index}]的 manifestDigest`, 200);
    }
    if (source.provider !== undefined && source.provider !== null) {
        normalized.provider = requireShortText(source.provider, `来源[${index}]的 provider`, 60);
    }
    return normalized;
}

/** 来源按 `sourceKey` 升序并拒绝重复键。 */
function sortSources(sources: PublicationSource[]): PublicationSource[] {
    const sorted = [...sources].sort((left, right) => compareCodeUnits(left.sourceKey, right.sourceKey));
    for (let index = 1; index < sorted.length; index += 1) {
        if (sorted[index].sourceKey === sorted[index - 1].sourceKey) {
            throw new HaloPublicationServiceError('来源集合存在重复 sourceKey', 400, 'DUPLICATE_SOURCE_KEY');
        }
    }
    return sorted;
}

type BindingRow = {
    id: string;
    site_key: string;
    master_id: string;
    halo_name: string | null;
    resource_name: string | null;
    slug: string | null;
    canonical_url: string | null;
    remote_version: string | null;
    manual_lock_version: string;
    external_key: string;
    legacy_external_key: string | null;
    candidate_id: string | null;
    publish_revision: string;
    applied_revision: string;
    applied_digest: string | null;
    state: string;
    field_locks: unknown;
    manual_unpublished_at: Date | null;
    manual_unpublished_by: string | null;
    frozen_at: Date | null;
    frozen_reason: string | null;
    last_readback_at: Date | null;
    last_readback_result: unknown;
    created_at: Date;
    updated_at: Date;
};

type OutboxRow = {
    id: string;
    binding_id: string | null;
    publish_revision: string;
    operation: string;
    protocol_version: number;
    payload: unknown;
    payload_digest: string;
    idempotency_key: string;
    state: string;
    created_at: Date;
};

type StepRow = {
    id: string;
    outbox_event_id: string;
    step: string;
    state: string;
    attempt: number;
};

const BINDING_COLUMNS = `id, site_key, master_id, halo_name, resource_name, slug, canonical_url, remote_version,
    manual_lock_version, external_key, legacy_external_key, candidate_id, publish_revision, applied_revision,
    applied_digest, state, field_locks, manual_unpublished_at, manual_unpublished_by, frozen_at, frozen_reason,
    last_readback_at, last_readback_result, created_at, updated_at`;

function toBinding(row: BindingRow): PublicationBinding {
    const readback = row.last_readback_result ? toJsonObject(row.last_readback_result) : null;
    return {
        id: row.id,
        siteKey: row.site_key,
        masterId: row.master_id,
        haloName: row.halo_name,
        resourceName: row.resource_name,
        slug: row.slug,
        canonicalUrl: row.canonical_url,
        remoteVersion: row.remote_version,
        manualLockVersion: row.manual_lock_version,
        externalKey: row.external_key,
        legacyExternalKey: row.legacy_external_key,
        candidateId: row.candidate_id,
        publishRevision: row.publish_revision,
        appliedRevision: row.applied_revision,
        appliedDigest: row.applied_digest,
        state: row.state,
        fieldLocks: toJsonObject(row.field_locks),
        manualUnpublishedAt: row.manual_unpublished_at ? row.manual_unpublished_at.toISOString() : null,
        manualUnpublishedBy: row.manual_unpublished_by,
        frozenAt: row.frozen_at ? row.frozen_at.toISOString() : null,
        frozenReason: row.frozen_reason,
        lastReadbackAt: row.last_readback_at ? row.last_readback_at.toISOString() : null,
        lastReadbackResult: readback,
        downloadEnabled: typeof readback?.downloadEnabled === 'boolean' ? readback.downloadEnabled : null,
        currentSourceKeys: Array.isArray(readback?.sourceKeys)
            ? readback.sourceKeys.filter((key): key is string => typeof key === 'string')
            : [],
        createdAt: row.created_at ? row.created_at.toISOString() : '',
        updatedAt: row.updated_at ? row.updated_at.toISOString() : '',
    };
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
            JSON.stringify(sanitizeForStorage(entry.before ?? null)), JSON.stringify(sanitizeForStorage(entry.after ?? null)),
            entry.reason],
    );
}

function actorTypeOf(actor: string | null | undefined): 'operator' | 'rule' | 'ai' | 'system' {
    return actor ? 'operator' : 'system';
}

/** PostgreSQL 唯一约束冲突（23505）。 */
function isUniqueViolation(error: unknown): boolean {
    return Boolean(error && typeof error === 'object' && (error as { code?: string }).code === '23505');
}

/**
 * 把键镜像进站点键空间（发布契约 §1）：`(site_key, key)` 主键阻止跨角色冲突。
 * 已被其他绑定占用的键直接报冲突，不静默覆盖。
 */
async function mirrorPublicationKey(
    client: PoolClient,
    siteKey: string,
    bindingId: string,
    key: string,
    role: 'EXTERNAL_KEY' | 'LEGACY_KEY' | 'ALIAS' | 'ARTICLE_NAME' | 'RESOURCE_NAME',
): Promise<void> {
    try {
        const inserted = await client.query(
            `INSERT INTO ${KEYS_TABLE} (site_key, key, binding_id, role) VALUES ($1, $2, $3, $4)
             ON CONFLICT (site_key, key) DO NOTHING RETURNING binding_id`,
            [siteKey, key, bindingId, role],
        );
        if (inserted.rowCount === 1) return;
    } catch (error) {
        // 单值角色的部分唯一索引冲突：同一绑定不能持有两个同角色键。
        if (!isUniqueViolation(error)) throw error;
        throw new HaloPublicationServiceError(
            `发布键 ${key} 的 ${role} 角色已被占用`, 409, 'PUBLICATION_KEY_CONFLICT');
    }
    const owner = await client.query<{ binding_id: string; role: string }>(
        `SELECT binding_id, role FROM ${KEYS_TABLE} WHERE site_key = $1 AND key = $2 FOR UPDATE`,
        [siteKey, key],
    );
    const holder = owner.rows[0];
    if (!holder || holder.binding_id !== bindingId) {
        throw new HaloPublicationServiceError(
            `发布键 ${key} 已被其他绑定占用`, 409, 'PUBLICATION_KEY_CONFLICT');
    }
    // 同一绑定已镜像该键：仅当该绑定已持有同角色的其它键时才算冲突。
    const roleConflict = await client.query<{ key: string }>(
        `SELECT key FROM ${KEYS_TABLE} WHERE binding_id = $1 AND role = $2 AND key <> $3 LIMIT 1`,
        [bindingId, role, key]);
    if (roleConflict.rows[0]) {
        throw new HaloPublicationServiceError(
            `发布键 ${key} 的 ${role} 角色已被占用`, 409, 'PUBLICATION_KEY_CONFLICT');
    }
}

/* -------------------------------------------------------------------------- */
/* 发布绑定                                                                    */
/* -------------------------------------------------------------------------- */

/** 建立或读取发布绑定的输入。 */
export interface GetOrCreateBindingInput {
    siteKey: string;
    masterId: string;
    /** 存量绑定的实际生效键；缺省时新建绑定使用 `tg-vault:master:<主档UUID>`。 */
    externalKey?: string | null;
    candidateId?: string | null;
    haloName?: string | null;
    resourceName?: string | null;
    aliases?: readonly string[] | null;
    actor?: string | null;
    requestId?: string | null;
}

/** 建立或读取发布绑定的结果。 */
export interface GetOrCreateBindingResult {
    binding: PublicationBinding;
    created: boolean;
    /** 请求的外部键与存量绑定实际生效键不一致；存量键不被改写。 */
    externalKeyMismatch: boolean;
}

/**
 * 一个 `(site_key, master_id)` 只对应一个绑定。
 *
 * - 新绑定使用 `tg-vault:master:<masterUUID>` 作为外部键；
 * - 存量绑定沿用其现有外部键，`legacy_external_key` 只用于追溯，绝不把旧键搬进该列；
 * - 外部键、文章名、资源名与别名在同一事务镜像到站点键空间。
 */
export async function getOrCreateBinding(
    db: HaloPublicationDb,
    input: GetOrCreateBindingInput,
): Promise<GetOrCreateBindingResult> {
    const siteKey = requireShortText(input?.siteKey, '站点键', 100);
    const masterId = requireUuid(input?.masterId, '主档 ID');
    const requestedExternalKey = optionalShortText(input?.externalKey, '外部键', 200);
    const candidateId = input?.candidateId ? requireUuid(input.candidateId, '候选 ID') : null;
    const actor = optionalShortText(input?.actor, '操作者', 200);
    const requestId = optionalShortText(input?.requestId, '请求 ID', 100);
    return withTransaction(db, async tx => {
        const masters = await tx.query<{ id: string; aliases: unknown }>(
            'SELECT id, aliases FROM resource_masters WHERE id = $1', [masterId]);
        if (!masters.rows[0]) throw new HaloPublicationServiceError('主档不存在', 404, 'MASTER_NOT_FOUND');

        const found = await tx.query<BindingRow>(
            `SELECT ${BINDING_COLUMNS} FROM ${BINDING_TABLE} WHERE site_key = $1 AND master_id = $2 FOR UPDATE`,
            [siteKey, masterId]);
        let row = found.rows[0];
        let created = false;
        if (!row) {
            const externalKey = requestedExternalKey ?? `tg-vault:master:${masterId}`;
            const inserted = await tx.query<BindingRow>(
                `INSERT INTO ${BINDING_TABLE} (site_key, master_id, external_key, candidate_id, state,
                    publish_revision, applied_revision, manual_lock_version, field_locks)
                 VALUES ($1, $2, $3, $4, 'pending', 0, 0, 0, '{}'::jsonb)
                 RETURNING ${BINDING_COLUMNS}`,
                [siteKey, masterId, externalKey, candidateId]);
            row = inserted.rows[0];
            created = true;
        }

        // 存量绑定保留其现有外部键；不把旧键搬进 legacy_external_key。
        const externalKeyMismatch = Boolean(requestedExternalKey) && requestedExternalKey !== row.external_key;

        // 候选只在为空时补齐，避免覆盖存量映射。
        if (!row.candidate_id && candidateId) {
            const updated = await tx.query<BindingRow>(
                `UPDATE ${BINDING_TABLE} SET candidate_id = $2, updated_at = now() WHERE id = $1 RETURNING ${BINDING_COLUMNS}`,
                [row.id, candidateId]);
            row = updated.rows[0];
        }

        // 文章名与资源名只在缺省时补齐，随后镜像进键空间。
        const haloName = optionalShortText(input?.haloName, '文章名', 200);
        const resourceName = optionalShortText(input?.resourceName, '资源名', 200);
        if ((haloName && !row.halo_name) || (resourceName && !row.resource_name)) {
            const updated = await tx.query<BindingRow>(
                `UPDATE ${BINDING_TABLE}
                 SET halo_name = COALESCE($2, halo_name), resource_name = COALESCE($3, resource_name), updated_at = now()
                 WHERE id = $1 RETURNING ${BINDING_COLUMNS}`,
                [row.id, haloName, resourceName]);
            row = updated.rows[0];
        }

        await mirrorPublicationKey(tx, siteKey, row.id, row.external_key, 'EXTERNAL_KEY');
        if (row.halo_name) await mirrorPublicationKey(tx, siteKey, row.id, row.halo_name, 'ARTICLE_NAME');
        if (row.resource_name) await mirrorPublicationKey(tx, siteKey, row.id, row.resource_name, 'RESOURCE_NAME');
        if (row.legacy_external_key) {
            await mirrorPublicationKey(tx, siteKey, row.id, row.legacy_external_key, 'LEGACY_KEY');
        }
        const aliases = (input?.aliases ?? toAliases(masters.rows[0].aliases)).filter(alias => alias.trim());
        for (const alias of aliases) {
            await mirrorPublicationKey(tx, siteKey, row.id, alias.trim(), 'ALIAS');
        }
        return { binding: toBinding(row), created, externalKeyMismatch };
    });
}

function toAliases(raw: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    return raw.filter((value): value is string => typeof value === 'string').map(value => value.trim()).filter(Boolean);
}

/* -------------------------------------------------------------------------- */
/* 发布版本分配                                                                */
/* -------------------------------------------------------------------------- */

/** 分配发布版本的输入。 */
export interface AllocatePublishRevisionInput {
    /** 调用方预期的当前水位；不符时返回 `VERSION_CONFLICT`。 */
    expectedPublishRevision?: string | number | null;
}

/** 分配发布版本的结果。 */
export interface AllocatePublishRevisionResult {
    bindingId: string;
    publishRevision: string;
    previousRevision: string;
}

/**
 * 在绑定行锁内分配下一个单调发布版本（发布契约 §1、§2.1.3）。
 *
 * 版本不回退，允许跳号：本地水位可能落后远端（灾备恢复），恢复后从更高水位继续。
 */
export async function allocatePublishRevision(
    db: HaloPublicationDb,
    bindingId: string,
    input: AllocatePublishRevisionInput = {},
): Promise<AllocatePublishRevisionResult> {
    const id = requireUuid(bindingId, '绑定 ID');
    return withTransaction(db, async tx => {
        const row = await tx.query<{ id: string; publish_revision: string }>(
            `SELECT id, publish_revision FROM ${BINDING_TABLE} WHERE id = $1 FOR UPDATE`, [id]);
        if (!row.rows[0]) throw new HaloPublicationServiceError('发布绑定不存在', 404, 'BINDING_NOT_FOUND');
        return allocateRevisionInTx(tx, id, row.rows[0].publish_revision, input.expectedPublishRevision ?? null);
    });
}

/** 事务内分配版本：调用方必须已持有绑定行锁。 */
async function allocateRevisionInTx(
    tx: PoolClient,
    bindingId: string,
    currentRevision: string,
    expectedPublishRevision: string | number | null,
): Promise<AllocatePublishRevisionResult> {
    if (expectedPublishRevision !== null && expectedPublishRevision !== undefined) {
        if (compareVersions(expectedPublishRevision, currentRevision) !== 0) {
            throw new HaloPublicationServiceError('发布版本已变化，请刷新后重试', 409, 'VERSION_CONFLICT');
        }
    }
    const next = (BigInt(currentRevision) + 1n).toString();
    await tx.query(`UPDATE ${BINDING_TABLE} SET publish_revision = $2, updated_at = now() WHERE id = $1`,
        [bindingId, next]);
    return { bindingId, publishRevision: next, previousRevision: currentRevision };
}

/* -------------------------------------------------------------------------- */
/* 发布意图提交                                                                */
/* -------------------------------------------------------------------------- */

/** 提交发布意图的输入。 */
export interface SubmitPublishIntentInput {
    siteKey: string;
    bindingId: string;
    operation: HaloPublicationOperation;
    /** 调用方预期的当前发布水位。 */
    expectedPublishRevision?: string | number | null;
    expectedRemoteVersion?: string | null;
    manualLockVersion?: string | number | null;
    /** 对外幂等键；缺省时按版本与操作生成。 */
    idempotencyKey?: string | null;
    requestId?: string | null;
    actor?: string | null;
    reason?: string | null;
    /** 变更后的完整目标入口集合；`undefined` 表示字段不变，`[]` 表示空集合。 */
    sources?: readonly PublicationSource[] | undefined;
    removeSourceKeys?: readonly string[] | undefined;
    fields?: Record<string, unknown> | undefined;
    /** 本次事件的步骤；缺省时按操作矩阵推导。 */
    steps?: readonly HaloPublicationStep[] | undefined;
    candidateId?: string | null;
    assetSetId?: string | null;
    publicationPermission?: boolean | null;
    hasHealthyShare?: boolean | null;
    budgetAvailable?: boolean | null;
    publicationQueuePaused?: boolean | null;
    downloadEnabled?: boolean | null;
    explicitDownloadEnable?: boolean | null;
    candidateUnconfirmedTargets?: number | null;
    restoreCredential?: RestoreCredential | null;
    now?: string | number | null;
}

/** 业务收据：不可变快照 + 步骤进度的本地视图。 */
export interface PublishReceipt {
    receiptId: string;
    bindingId: string;
    siteKey: string;
    operation: HaloPublicationOperation;
    publishRevision: string;
    payloadDigest: string;
    idempotencyKey: string;
    state: string;
    steps: { step: string; state: string }[];
    createdAt: string;
    /** 是否命中已有事件（同一意图重试）。 */
    replayed: boolean;
}

/** 每个操作默认需要的步骤（发布契约 §5.2）。 */
const DEFAULT_STEPS: Record<HaloPublicationOperation, HaloPublicationStep[]> = {
    PUBLISH: ['ENSURE_ARTICLE', 'IMPORT_RESOURCE', 'SYNC_METADATA', 'PUBLISH_ARTICLE', 'READBACK'],
    UPDATE: ['SYNC_METADATA', 'READBACK'],
    HIDE_SOURCE: ['HIDE_SOURCE', 'READBACK'],
    DISABLE_DOWNLOAD: ['DISABLE_DOWNLOAD', 'READBACK'],
    UNPUBLISH: ['UNPUBLISH', 'READBACK'],
    RESTORE: ['RESTORE', 'READBACK'],
};

function resolveSteps(operation: HaloPublicationOperation, sources: readonly PublicationSource[] | undefined): HaloPublicationStep[] {
    const steps = [...DEFAULT_STEPS[operation]];
    if (operation === 'UPDATE' && sources !== undefined && !steps.includes('IMPORT_RESOURCE')) {
        steps.splice(steps.indexOf('SYNC_METADATA'), 0, 'IMPORT_RESOURCE');
    }
    return steps;
}

/** 重试探测的输入。 */
interface DetectIntentRetryInput {
    bindingId: string;
    /** 客户端提交的显式幂等键；缺省为 null。 */
    explicitKey: string | null;
    /** 显式幂等键声明的目标发布版本；缺省为 null。 */
    targetRevision: string | null;
    /** 客户端声明的预期当前水位；缺省为 null。 */
    expectedPublishRevision: string | number | null;
    /** 绑定当前发布水位（服务端权威事实）。 */
    watermark: string;
    /** 计算意图指纹用的载荷（发布版本已归一，不影响指纹）。 */
    payload: PublishCommandPayload;
}

/**
 * 探测本次请求是不是已有事件的重试（只读，不写库）。
 *
 * - 显式幂等键命中同一条事件：同一幂等键重复提交就是同一次请求，返回原收据；
 * - 意图指纹命中且判定为「同一请求的重试」：返回原收据；
 * - 意图指纹命中但判定为新版本（内容回到旧形态 A→B→A）：返回 null，交给正常版本分配；
 * - 同一目标版本被别的幂等键占用：抛 `IDEMPOTENCY_CONFLICT`。
 */
async function detectIntentRetry(tx: PoolClient, input: DetectIntentRetryInput): Promise<OutboxRow | null> {
    if (input.explicitKey) {
        const existing = await tx.query<OutboxRow>(
            `SELECT id, binding_id, publish_revision, operation, protocol_version, payload, payload_digest,
                    idempotency_key, state, created_at
             FROM ${OUTBOX_TABLE} WHERE idempotency_key = $1 FOR UPDATE`, [input.explicitKey]);
        if (existing.rows[0]) return existing.rows[0];
    }
    const fingerprint = intentFingerprintOf(input.payload);
    const recent = await tx.query<OutboxRow>(
        `SELECT id, binding_id, publish_revision, operation, protocol_version, payload, payload_digest,
                idempotency_key, state, created_at
         FROM ${OUTBOX_TABLE} WHERE binding_id = $1 AND protocol_version >= $2
         ORDER BY publish_revision DESC LIMIT 50`, [input.bindingId, BINDING_PROTOCOL_VERSION]);
    for (const row of recent.rows) {
        if (intentFingerprintOf(row.payload) !== fingerprint) continue;
        const decision = decideIntentRetry({
            candidateRevision: row.publish_revision,
            candidateKey: row.idempotency_key,
            watermark: input.watermark,
            targetRevision: input.targetRevision,
            explicitKey: input.explicitKey,
            expectedPublishRevision: input.expectedPublishRevision,
        });
        if (decision === 'retry') return row;
        if (decision === 'conflict') {
            throw new HaloPublicationServiceError(
                '同一意图已存在其他幂等键下的事件', 409, 'IDEMPOTENCY_CONFLICT');
        }
        // 'new-version'：内容回到旧形态或显式声明了更高目标版本 → 走正常版本分配路径。
    }
    return null;
}

/**
 * P0-04 显式恢复协议（发布层）：曾被冻结的绑定必须先显式解冻，
 * 且重新上线必须使用严格更高的发布版本。
 *
 * - 仍有生效中的冻结 → 409 `FREEZE_NOT_RELEASED`（冻结期间不得发起新的对外写入）；
 * - 曾被冻结且已显式解除 → 走 `assertRestorable` 资格判定：
 *   解冻时旧排队任务已被作废（终态），不会自动续跑，必须由本次显式意图重新发布，
 *   且发布版本必须高于当前水位；
 * - 安全处置（撤回 / 隐藏来源 / 关闭下载）只收缩曝光，不受冻结与恢复协议限制。
 *
 * 判定只以权威台账（`resource_freeze_records`）为准，不采信客户端自报的凭据。
 */
async function assertRestorableForBinding(
    tx: PoolClient,
    bindingId: string,
    currentPublishRevision: string,
    nextPublishRevision: string,
    operation: string,
): Promise<void> {
    if (SAFETY_OPERATIONS.has(operation)) return;
    const requirement = await readRestorationRequirement(tx, await resolveBindingFreezeScopes(tx, bindingId));
    if (requirement.frozen) {
        throw new HaloPublicationServiceError('该绑定仍有生效中的冻结，不得发布', 409, 'FREEZE_NOT_RELEASED');
    }
    if (!requirement.restorationRequired) return;
    try {
        assertRestorable({
            released: true,
            currentPublishRevision,
            nextPublishRevision,
        });
    } catch (error) {
        if (error instanceof TakedownClosureError) {
            throw new HaloPublicationServiceError(error.message, error.statusCode ?? 409, error.code);
        }
        throw error;
    }
}

/**
 * 提交发布意图（发布契约 §2.1 本地事务）：
 * 校验意图 → 分配发布版本 → 写入不可变操作快照与完整目标入口集合 → 写 Outbox →
 * 写步骤台账 → 追加审计 → 返回业务收据。整笔提交或回滚。
 *
 * 同一幂等键、同一意图重试返回原收据；同一幂等键下载荷不同返回 `IDEMPOTENCY_CONFLICT`。
 * 意图指纹忽略发布版本，因此重试判定还看发布水位：内容回到旧形态（A→B→A）必须分配新版本。
 */
export async function submitPublishIntent(
    db: HaloPublicationDb,
    input: SubmitPublishIntentInput,
): Promise<PublishReceipt> {
    const siteKey = requireShortText(input?.siteKey, '站点键', 100);
    const bindingId = requireUuid(input?.bindingId, '绑定 ID');
    const operation = requireOperation(input?.operation);
    const requestId = optionalShortText(input?.requestId, '请求 ID', 100);
    const actor = optionalShortText(input?.actor, '操作者', 200);
    const reason = optionalShortText(input?.reason, '原因', 500);
    const explicitKey = optionalShortText(input?.idempotencyKey, '幂等键', 300);
    const sources = input?.sources;
    const removeSourceKeys = input?.removeSourceKeys;
    if (operation === 'PUBLISH' && (!sources || !sources.length)) {
        throw new HaloPublicationServiceError('PUBLISH 需要完整目标入口集合', 400, 'INVALID_INPUT');
    }

    return withTransaction(db, async tx => {
        const locked = await tx.query<BindingRow>(
            `SELECT ${BINDING_COLUMNS} FROM ${BINDING_TABLE} WHERE id = $1 FOR UPDATE`, [bindingId]);
        const bindingRow = locked.rows[0];
        if (!bindingRow) throw new HaloPublicationServiceError('发布绑定不存在', 404, 'BINDING_NOT_FOUND');
        if (bindingRow.site_key !== siteKey) {
            throw new HaloPublicationServiceError('绑定不属于该站点', 409, 'SITE_MISMATCH');
        }
        const binding = toBinding(bindingRow);
        // 未解除的对账阻塞必须先核对：重新入队不能绕过阻塞（发布契约 §6）。
        // 安全处置（下架、关闭下载）允许在阻塞期间提交，因为它们只收缩曝光。
        const blocking = await tx.query<{ id: string }>(
            `SELECT id FROM ${BLOCKS_TABLE} WHERE binding_id = $1 AND state = 'open' LIMIT 1`, [bindingId]);
        if (blocking.rows[0] && !SAFETY_OPERATIONS.has(operation)) {
            throw new HaloPublicationServiceError(
                '该绑定存在未解除的对账阻塞，请先核对并解除', 409, 'RECONCILIATION_BLOCKED', [blocking.rows[0].id]);
        }
        const baseInput: BuildPublishPayloadInput = {
            siteKey,
            bindingId,
            externalKey: binding.externalKey,
            publishRevision: binding.publishRevision,
            operation,
            expectedRemoteVersion: input.expectedRemoteVersion ?? null,
            manualLockVersion: input.manualLockVersion ?? binding.manualLockVersion,
            removeSourceKeys,
            sources,
            fields: input.fields,
        };

        // 显式幂等键必须与站点、绑定与操作一致，并声明目标发布版本。
        let targetRevision: string | null = null;
        if (explicitKey) {
            const parsed = parseIdempotencyKey(explicitKey);
            if (!parsed || parsed.siteKey !== siteKey || parsed.bindingId !== bindingId || parsed.operation !== operation) {
                throw new HaloPublicationServiceError('幂等键与绑定或操作不匹配', 400, 'INVALID_INPUT');
            }
            targetRevision = parsed.publishRevision;
        }

        // 同一请求的重试探测（只读，不写库）：
        // - 显式幂等键命中同一条事件：同一幂等键重复提交，返回原收据；
        // - 意图指纹命中且判定为同一请求的重试：返回原收据；
        // - 指纹命中但水位已推进（内容回到旧形态 A→B→A）：不得折叠，交给正常版本分配。
        const retryEvent = await detectIntentRetry(tx, {
            bindingId,
            explicitKey,
            targetRevision,
            expectedPublishRevision: input.expectedPublishRevision ?? null,
            watermark: binding.publishRevision,
            payload: buildPublishPayload({ ...baseInput, publishRevision: '0' }),
        });

        // 版本水位校验：同一请求的重试不受水位推进影响（否则网络重试会被误判为版本冲突）。
        if (!retryEvent && input.expectedPublishRevision !== undefined && input.expectedPublishRevision !== null) {
            if (compareVersions(input.expectedPublishRevision, binding.publishRevision) !== 0) {
                throw new HaloPublicationServiceError('发布版本已变化，请刷新后重试', 409, 'VERSION_CONFLICT');
            }
        }

        const evaluation = evaluatePublishIntent(binding, {
            operation,
            expectedRemoteVersion: input.expectedRemoteVersion ?? null,
            manualLockVersion: input.manualLockVersion ?? binding.manualLockVersion,
            restoreCredential: input.restoreCredential ?? null,
            publicationPermission: input.publicationPermission ?? null,
            hasHealthyShare: input.hasHealthyShare ?? (sources ? sources.length > 0 : false),
            budgetAvailable: input.budgetAvailable ?? null,
            publicationQueuePaused: input.publicationQueuePaused ?? null,
            downloadEnabled: input.downloadEnabled ?? null,
            explicitDownloadEnable: input.explicitDownloadEnable ?? null,
            candidateUnconfirmedTargets: input.candidateUnconfirmedTargets ?? null,
            sources,
            removeSourceKeys,
            fields: input.fields,
            now: input.now ?? null,
        });
        if (!evaluation.allowed) {
            const code = evaluation.decision === 'review' ? 'PUBLISH_INTENT_REVIEW_REQUIRED' : 'PUBLISH_INTENT_BLOCKED';
            throw new HaloPublicationServiceError(
                `发布意图未放行：${evaluation.reasonCodes.join(', ')}`, 409, code, evaluation.reasonCodes);
        }

        // 命中重试：返回原收据，不再新建事件（同一意图不得重复下发）。
        if (retryEvent) {
            return replayReceipt(tx, retryEvent, buildPublishPayload({
                ...baseInput, publishRevision: retryEvent.publish_revision,
            }), retryEvent.idempotency_key);
        }

        // 分配发布版本：显式幂等键可指定更高版本（允许跳号），否则取水位 +1。
        let publishRevision: string;
        if (targetRevision !== null) {
            publishRevision = targetRevision;
            if (compareVersions(publishRevision, binding.publishRevision) <= 0) {
                throw new HaloPublicationServiceError('发布版本已变化，请刷新后重试', 409, 'VERSION_CONFLICT');
            }
            await tx.query(`UPDATE ${BINDING_TABLE} SET publish_revision = $2, updated_at = now() WHERE id = $1`,
                [bindingId, publishRevision]);
        } else {
            const allocated = await allocateRevisionInTx(tx, bindingId, binding.publishRevision, null);
            publishRevision = allocated.publishRevision;
        }

        // P0-04 显式恢复协议：曾被冻结的绑定必须先显式解冻，且重新上线必须用更高发布版本。
        // 判定只以权威台账（`resource_freeze_records`）为准，不采信客户端自报的凭据。
        await assertRestorableForBinding(tx, bindingId, binding.publishRevision, publishRevision, operation);

        const payload = buildPublishPayload({ ...baseInput, publishRevision });
        const payloadDigest = computePayloadDigest(payload);
        const idempotencyKey = explicitKey
            ?? buildIdempotencyKey({ siteKey, bindingId, publishRevision, operation });
        const storedPayload = { ...payload, payloadDigest };

        let event: OutboxRow | undefined;
        try {
            const inserted = await tx.query<OutboxRow>(
                `INSERT INTO ${OUTBOX_TABLE} (candidate_id, candidate_version, asset_set_id, asset_set_version,
                        source_revision, idempotency_key, payload, state, protocol_version, binding_id, publish_revision,
                        operation, payload_digest, execution_generation, available_at, requested_at)
                 VALUES (NULL, NULL, $1::uuid, NULL, NULL, $2, $3::jsonb, 'pending', $4, $5::uuid, $6, $7, $8, 1,
                        now(), clock_timestamp())
                 ON CONFLICT (idempotency_key) DO NOTHING
                 RETURNING id, binding_id, publish_revision, operation, protocol_version, payload, payload_digest,
                        idempotency_key, state, created_at`,
                [input.assetSetId ?? null, idempotencyKey, JSON.stringify(storedPayload), BINDING_PROTOCOL_VERSION,
                    bindingId, publishRevision, operation, payloadDigest]);
            event = inserted.rows[0];
        } catch (error) {
            // 同一绑定的业务版本唯一：冲突时回查原事件并按摘要判定是重试还是冲突。
            if (!isUniqueViolation(error)) throw error;
            event = undefined;
        }
        if (!event) {
            const conflict = await tx.query<OutboxRow>(
                `SELECT id, binding_id, publish_revision, operation, protocol_version, payload, payload_digest,
                        idempotency_key, state, created_at
                 FROM ${OUTBOX_TABLE}
                 WHERE idempotency_key = $1 OR (binding_id = $2 AND publish_revision = $3)
                 ORDER BY created_at LIMIT 1 FOR UPDATE`, [idempotencyKey, bindingId, publishRevision]);
            if (!conflict.rows[0]) {
                throw new HaloPublicationServiceError('发布事件写入冲突', 409, 'IDEMPOTENCY_CONFLICT');
            }
            return replayReceipt(tx, conflict.rows[0], payload, idempotencyKey);
        }

        // 步骤台账（发布契约 §5.2）。
        const steps = input?.steps?.length ? [...input.steps].map(requireStep) : resolveSteps(operation, sources);
        for (const step of steps) {
            const remoteRef: Record<string, unknown> = {};
            if (step === 'HIDE_SOURCE' || step === 'DISABLE_DOWNLOAD') {
                remoteRef.removeSourceKeys = removeSourceKeys ? [...removeSourceKeys].sort(compareCodeUnits) : [];
                remoteRef.targetSourceKeys = sources ? sources.map(source => source.sourceKey) : [];
            }
            await tx.query(
                `INSERT INTO ${STEPS_TABLE} (outbox_event_id, binding_id, step, state, attempt, request_digest, remote_ref)
                 VALUES ($1, $2, $3, 'pending', 0, $4, $5::jsonb)`,
                [event.id, bindingId, step, payloadDigest, JSON.stringify(remoteRef)]);
        }

        // 完整目标入口集合（迁移契约 §3）。
        await writeTargetSourceSet(tx, bindingId, publishRevision, binding.publishRevision, sources, removeSourceKeys);

        await appendAudit(tx, {
            entityType: 'publication_binding',
            entityId: bindingId,
            action: 'halo_publish_submit',
            actorType: actorTypeOf(actor),
            actorId: actor,
            requestId,
            before: { publishRevision: binding.publishRevision, state: binding.state },
            after: {
                publishRevision,
                operation,
                payloadDigest,
                idempotencyKey,
                outboxEventId: event.id,
                sourceKeys: sources ? sources.map(source => source.sourceKey) : [],
            },
            reason: reason ?? `提交 ${operation} 发布意图`,
        });

        return {
            receiptId: event.id,
            bindingId,
            siteKey,
            operation,
            publishRevision,
            payloadDigest,
            idempotencyKey,
            state: event.state,
            steps: steps.map(step => ({ step, state: 'pending' })),
            createdAt: event.created_at ? event.created_at.toISOString() : '',
            replayed: false,
        };
    });
}

/** 命中已有事件：摘要一致返回原收据，不一致报幂等冲突。 */
async function replayReceipt(
    tx: PoolClient,
    event: OutboxRow,
    payload: PublishCommandPayload,
    idempotencyKey: string,
): Promise<PublishReceipt> {
    const digest = computePayloadDigest(payload);
    if (digest !== event.payload_digest) {
        throw new HaloPublicationServiceError('同一幂等键下的载荷不同', 409, 'IDEMPOTENCY_CONFLICT');
    }
    const steps = await tx.query<{ step: string; state: string }>(
        `SELECT step, state FROM ${STEPS_TABLE} WHERE outbox_event_id = $1 ORDER BY id`, [event.id]);
    return {
        receiptId: event.id,
        bindingId: event.binding_id ?? '',
        siteKey: (event.payload as Record<string, unknown>)?.siteKey as string ?? '',
        operation: event.operation as HaloPublicationOperation,
        publishRevision: event.publish_revision,
        payloadDigest: event.payload_digest,
        idempotencyKey: event.idempotency_key || idempotencyKey,
        state: event.state,
        steps: steps.rows.map(row => ({ step: row.step, state: row.state })),
        createdAt: event.created_at ? event.created_at.toISOString() : '',
        replayed: true,
    };
}

/**
 * 写入本次发布的完整目标入口集合（迁移契约 §3）：
 * - 来源集合缺省时沿用上一版本集合（`HIDE_SOURCE` 再减去待移除入口）；
 * - 来源集合为空时表示移除全部入口。
 */
async function writeTargetSourceSet(
    tx: PoolClient,
    bindingId: string,
    publishRevision: string,
    previousRevision: string,
    sources: readonly PublicationSource[] | undefined,
    removeSourceKeys: readonly string[] | undefined,
): Promise<void> {
    let target: PublicationSource[];
    if (sources !== undefined) {
        target = sources.map((source, index) => normalizeSource(source, index));
    } else {
        const previous = await tx.query<{
            source_key: string;
            edition_id: string;
            asset_set_id: string | null;
            manifest_digest: string | null;
            share_ref: string | null;
            share_revision: string | null;
        }>(
            `SELECT source_key, edition_id, asset_set_id, manifest_digest, share_ref, share_revision
             FROM ${PUBLICATION_ITEMS_TABLE} WHERE binding_id = $1 AND publish_revision = $2 ORDER BY source_key`,
            [bindingId, previousRevision]);
        const removed = new Set(removeSourceKeys ?? []);
        target = previous.rows
            .filter(row => !removed.has(row.source_key))
            .map(row => ({
                sourceKey: row.source_key,
                shareRevision: row.share_revision ?? '0',
                shareRef: row.share_ref,
                editionId: row.edition_id,
                assetSetId: row.asset_set_id,
                manifestDigest: row.manifest_digest,
            }));
    }
    if (!target.length) return;
    const ordered = sortSources(target);
    for (const source of ordered) {
        // 完整入口集合必须可追溯到交付选中的发行版本（迁移契约 §3）。
        if (!source.editionId) {
            throw new HaloPublicationServiceError(
                `入口 ${source.sourceKey} 缺少发行版本，无法记录完整入口集合`, 400, 'EDITION_REQUIRED');
        }
        // 未通过成品校验的 BRANDED 成品不得发布（总方案 §8.5）。
        if (source.assetSetId) {
            await assertBrandedValidationPassed(source.assetSetId, tx, '发布');
        }
        await tx.query(
            `INSERT INTO ${PUBLICATION_ITEMS_TABLE} (binding_id, publish_revision, source_key, edition_id,
                    asset_set_id, manifest_digest, share_ref, share_revision)
             VALUES ($1, $2, $3, $4::uuid, $5::uuid, $6, $7, $8::bigint)
             ON CONFLICT (binding_id, publish_revision, source_key) DO UPDATE SET
                edition_id = EXCLUDED.edition_id,
                asset_set_id = EXCLUDED.asset_set_id,
                manifest_digest = EXCLUDED.manifest_digest,
                share_ref = EXCLUDED.share_ref,
                share_revision = EXCLUDED.share_revision`,
            [bindingId, publishRevision, source.sourceKey, source.editionId, source.assetSetId ?? null,
                source.manifestDigest ?? null, source.shareRef ?? null, source.shareRevision]);
    }
}

/* -------------------------------------------------------------------------- */
/* 分步台账                                                                    */
/* -------------------------------------------------------------------------- */

/** 记录步骤尝试的输入。 */
export interface RecordStepAttemptInput {
    outboxEventId: string;
    bindingId?: string | null;
    step: HaloPublicationStep;
    state: HaloPublicationAttemptState;
    executionGeneration: number;
    attempt: number;
    requestId: string;
    requestDigest?: string | null;
    receiptRef?: Record<string, unknown> | null;
    responseSummary?: Record<string, unknown> | null;
    errorCode?: string | null;
    errorMessage?: string | null;
    startedAt?: string | null;
    finishedAt?: string | null;
}

/** 记录步骤尝试的结果。 */
export interface RecordStepAttemptResult {
    stepId: string;
    step: HaloPublicationStep;
    state: HaloPublicationStepState;
    attempt: number;
    /** `appended`：新增尝试行；`completed`：补全在途尝试行；`skipped`：历史尝试行不可改写。 */
    outcome: 'appended' | 'completed' | 'skipped';
}

/**
 * 记录一次远端尝试（发布契约 §5.2）：
 * 步骤当前状态就地更新，尝试历史只追加；同一尝试号的在途行可补全终态，已完成行不可改写。
 */
export async function recordStepAttempt(
    db: HaloPublicationDb,
    input: RecordStepAttemptInput,
): Promise<RecordStepAttemptResult> {
    const outboxEventId = requireUuid(input?.outboxEventId, '事件 ID');
    const step = requireStep(input?.step);
    const attemptState = requireAttemptState(input?.state);
    const generation = requirePositiveInteger(input?.executionGeneration, '执行代次');
    const attempt = requirePositiveInteger(input?.attempt, '尝试次数');
    const requestId = requireUuid(input?.requestId, '请求 ID');
    const bindingId = input?.bindingId ? requireUuid(input.bindingId, '绑定 ID') : null;
    const stepState: HaloPublicationStepState = attemptState === 'started' ? 'running' : attemptState;
    const requestDigest = optionalShortText(input?.requestDigest, '请求摘要', 200);
    const receiptRef = toJsonObject(sanitizeForStorage(input?.receiptRef ?? {}));
    const responseSummary = input?.responseSummary ? toJsonObject(sanitizeForStorage(input.responseSummary)) : null;
    const errorCode = optionalShortText(input?.errorCode, '错误码', 80);
    const errorMessage = optionalShortText(input?.errorMessage, '错误信息', 1000);

    return withTransaction(db, async tx => {
        const stepRow = await tx.query<StepRow>(
            `INSERT INTO ${STEPS_TABLE} (outbox_event_id, binding_id, step, state, attempt, request_digest,
                    remote_ref, response_summary, last_error_code, last_error)
             VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10)
             ON CONFLICT (outbox_event_id, step) DO UPDATE SET
                state = EXCLUDED.state,
                attempt = GREATEST(${STEPS_TABLE}.attempt, EXCLUDED.attempt),
                request_digest = COALESCE(EXCLUDED.request_digest, ${STEPS_TABLE}.request_digest),
                remote_ref = ${STEPS_TABLE}.remote_ref || EXCLUDED.remote_ref,
                response_summary = COALESCE(EXCLUDED.response_summary, ${STEPS_TABLE}.response_summary),
                last_error_code = EXCLUDED.last_error_code,
                last_error = EXCLUDED.last_error,
                updated_at = now()
             RETURNING id, outbox_event_id, step, state, attempt`,
            [outboxEventId, bindingId, step, stepState, attempt, requestDigest, JSON.stringify(receiptRef),
                responseSummary ? JSON.stringify(responseSummary) : null, errorCode, errorMessage]);
        const stepId = stepRow.rows[0].id;

        const attemptRow = await tx.query<{ id: string; state: string }>(
            `INSERT INTO ${STEP_ATTEMPTS_TABLE} (outbox_event_id, step_id, execution_generation, attempt, request_id,
                    request_digest, receipt_ref, response_summary, state, error_code, started_at, finished_at)
             VALUES ($1, $2, $3, $4, $5::uuid, $6, $7::jsonb, $8::jsonb, $9, $10,
                    COALESCE($11::timestamptz, now()), $12::timestamptz)
             ON CONFLICT (outbox_event_id, step_id, execution_generation, attempt) DO UPDATE SET
                state = EXCLUDED.state,
                receipt_ref = EXCLUDED.receipt_ref,
                response_summary = EXCLUDED.response_summary,
                error_code = EXCLUDED.error_code,
                finished_at = EXCLUDED.finished_at
             WHERE ${STEP_ATTEMPTS_TABLE}.state = 'started'
             RETURNING id, state`,
            [outboxEventId, stepId, generation, attempt, requestId, requestDigest, JSON.stringify(receiptRef),
                responseSummary ? JSON.stringify(responseSummary) : null, attemptState, errorCode,
                input?.startedAt ?? null, input?.finishedAt ?? null]);
        if (!attemptRow.rows[0]) {
            const existing = await tx.query<{ id: string; state: string }>(
                `SELECT id, state FROM ${STEP_ATTEMPTS_TABLE}
                 WHERE outbox_event_id = $1 AND step_id = $2 AND execution_generation = $3 AND attempt = $4`,
                [outboxEventId, stepId, generation, attempt]);
            const state = existing.rows[0]?.state ?? attemptState;
            return { stepId, step, state: state as HaloPublicationStepState, attempt, outcome: 'skipped' };
        }
        const outcome = attemptState === 'started' ? 'appended' : 'completed';
        return {
            stepId,
            step,
            state: attemptRow.rows[0].state === 'started' ? 'running' : (attemptRow.rows[0].state as HaloPublicationStepState),
            attempt,
            outcome,
        };
    });
}

/* -------------------------------------------------------------------------- */
/* 已应用水位                                                                  */
/* -------------------------------------------------------------------------- */

/** 推进已应用水位的输入。 */
export interface AdvanceAppliedRevisionInput {
    bindingId: string;
    publishRevision: string | number;
    appliedDigest?: string | null;
    leaseToken: string;
    requestId?: string | null;
    actor?: string | null;
}

/** 推进已应用水位的结果。 */
export interface AdvanceAppliedRevisionResult {
    advanced: boolean;
    appliedRevision: string;
    appliedDigest: string | null;
    /** 未推进原因：`STALE_REVISION`（迟到的旧回执）或 `LEASE_LOST`（租约失效）。 */
    reason: 'STALE_REVISION' | 'LEASE_LOST' | null;
}

/**
 * 单调推进已应用水位（发布契约 §6）：
 * 只有在持有当前租约且绑定行锁时才推进；迟到的旧回执只追加历史，不推进水位、不清除冻结。
 */
export async function advanceAppliedRevision(
    db: HaloPublicationDb,
    input: AdvanceAppliedRevisionInput,
): Promise<AdvanceAppliedRevisionResult> {
    const bindingId = requireUuid(input?.bindingId, '绑定 ID');
    const revision = toDecimalString(input?.publishRevision, '发布版本');
    const leaseToken = requireUuid(input?.leaseToken, '租约令牌');
    const appliedDigest = optionalShortText(input?.appliedDigest, '已应用摘要', 200);
    const requestId = optionalShortText(input?.requestId, '请求 ID', 100);
    const actor = optionalShortText(input?.actor, '操作者', 200);

    return withTransaction(db, async tx => {
        const locked = await tx.query<{ publish_revision: string; applied_revision: string; applied_digest: string | null }>(
            `SELECT publish_revision, applied_revision, applied_digest FROM ${BINDING_TABLE} WHERE id = $1 FOR UPDATE`,
            [bindingId]);
        const binding = locked.rows[0];
        if (!binding) throw new HaloPublicationServiceError('发布绑定不存在', 404, 'BINDING_NOT_FOUND');

        const event = await tx.query<{ id: string; state: string; lease_token: string | null; lease_expires_at: Date | null }>(
            `SELECT id, state, lease_token, lease_expires_at FROM ${OUTBOX_TABLE}
             WHERE binding_id = $1 AND publish_revision = $2 FOR UPDATE`, [bindingId, revision]);
        const eventRow = event.rows[0];
        if (!eventRow) throw new HaloPublicationServiceError('发布事件不存在', 404, 'OUTBOX_EVENT_NOT_FOUND');

        const leaseValid = eventRow.lease_token === leaseToken
            && eventRow.state === 'processing'
            && Boolean(eventRow.lease_expires_at && eventRow.lease_expires_at.getTime() > Date.now());
        const newerThanApplied = compareVersions(revision, binding.applied_revision) > 0;
        const withinWatermark = compareVersions(revision, binding.publish_revision) <= 0;

        if (leaseValid && newerThanApplied && withinWatermark) {
            // 绑定进入 `active`：只有 `pending`/`failed` 可以推进，
            // 冻结（frozen）、人工下架（unpublished）与隐藏（hidden）必须原样保留。
            await tx.query(
                `UPDATE ${BINDING_TABLE} SET applied_revision = $2, applied_digest = COALESCE($3, applied_digest),
                    state = CASE WHEN state IN ('pending', 'failed') THEN 'active' ELSE state END,
                    updated_at = now() WHERE id = $1`,
                [bindingId, revision, appliedDigest]);
            await appendAudit(tx, {
                entityType: 'publication_binding',
                entityId: bindingId,
                action: 'halo_publish_applied',
                actorType: actorTypeOf(actor),
                actorId: actor,
                requestId,
                before: { appliedRevision: binding.applied_revision, appliedDigest: binding.applied_digest },
                after: { appliedRevision: revision, appliedDigest: appliedDigest ?? binding.applied_digest },
                reason: `发布版本 ${revision} 已应用`,
            });
            return {
                advanced: true,
                appliedRevision: revision,
                appliedDigest: appliedDigest ?? binding.applied_digest,
                reason: null,
            };
        }

        // 迟到回执或租约失效：只追加历史，不推进水位。
        await appendAudit(tx, {
            entityType: 'publication_binding',
            entityId: bindingId,
            action: 'halo_publish_receipt_history',
            actorType: actorTypeOf(actor),
            actorId: actor,
            requestId,
            before: { appliedRevision: binding.applied_revision, appliedDigest: binding.applied_digest },
            after: {
                outboxEventId: eventRow.id,
                publishRevision: revision,
                leaseValid,
                appliedDigest,
            },
            reason: leaseValid ? `迟到的发布回执 ${revision}` : `租约失效，未推进水位 ${revision}`,
        });
        return {
            advanced: false,
            appliedRevision: binding.applied_revision,
            appliedDigest: binding.applied_digest,
            reason: leaseValid ? 'STALE_REVISION' : 'LEASE_LOST',
        };
    });
}

/* -------------------------------------------------------------------------- */
/* 人工下架与显式解除                                                          */
/* -------------------------------------------------------------------------- */

/** 标记人工下架的输入。 */
export interface MarkManualUnpublishedInput {
    bindingId: string;
    actor: string;
    reason?: string | null;
    requestId?: string | null;
}

/** 解除人工下架的输入。 */
export interface ClearManualUnpublishedInput {
    bindingId: string;
    actor: string;
    /** 必须与绑定当前锁代次一致。 */
    manualLockVersion: string | number;
    requestId?: string | null;
}

/** 人工下架标记的结果。 */
export interface ManualUnpublishedResult {
    binding: PublicationBinding;
    changed: boolean;
}

/**
 * 标记人工下架（发布契约 §5.1.3）：原子记录禁止自动恢复的标记。
 * 标记后旧任务、旧版本、自动重试与补偿都不得重新发布。
 */
export async function markManualUnpublished(
    db: HaloPublicationDb,
    input: MarkManualUnpublishedInput,
): Promise<ManualUnpublishedResult> {
    const bindingId = requireUuid(input?.bindingId, '绑定 ID');
    const actor = requireShortText(input?.actor, '操作者', 200);
    const reason = optionalShortText(input?.reason, '原因', 500);
    const requestId = optionalShortText(input?.requestId, '请求 ID', 100);
    return withTransaction(db, async tx => {
        const locked = await tx.query<BindingRow>(
            `SELECT ${BINDING_COLUMNS} FROM ${BINDING_TABLE} WHERE id = $1 FOR UPDATE`, [bindingId]);
        const row = locked.rows[0];
        if (!row) throw new HaloPublicationServiceError('发布绑定不存在', 404, 'BINDING_NOT_FOUND');
        if (row.manual_unpublished_at) {
            return { binding: toBinding(row), changed: false };
        }
        const updated = await tx.query<BindingRow>(
            `UPDATE ${BINDING_TABLE}
             SET manual_unpublished_at = now(), manual_unpublished_by = $2,
                 state = CASE WHEN state IN ('pending', 'active', 'hidden') THEN 'unpublished' ELSE state END,
                 updated_at = now()
             WHERE id = $1 RETURNING ${BINDING_COLUMNS}`, [bindingId, actor]);
        await appendAudit(tx, {
            entityType: 'publication_binding',
            entityId: bindingId,
            action: 'halo_manual_unpublish',
            actorType: 'operator',
            actorId: actor,
            requestId,
            before: { state: row.state, manualUnpublishedAt: null },
            after: { state: updated.rows[0].state, manualUnpublishedAt: updated.rows[0].manual_unpublished_at },
            reason: reason ?? '人工下架',
        });
        return { binding: toBinding(updated.rows[0]), changed: true };
    });
}

/**
 * 显式解除人工下架（发布契约 §4 RESTORE 前置条件）：
 * 必须携带匹配的锁代次，是唯一可以重新启用人工下架绑定的路径；解除后锁代次递增。
 */
export async function clearManualUnpublished(
    db: HaloPublicationDb,
    input: ClearManualUnpublishedInput,
): Promise<ManualUnpublishedResult> {
    const bindingId = requireUuid(input?.bindingId, '绑定 ID');
    const actor = requireShortText(input?.actor, '操作者', 200);
    const expectedLock = toDecimalString(input?.manualLockVersion, '人工锁代次');
    const requestId = optionalShortText(input?.requestId, '请求 ID', 100);
    return withTransaction(db, async tx => {
        const locked = await tx.query<BindingRow>(
            `SELECT ${BINDING_COLUMNS} FROM ${BINDING_TABLE} WHERE id = $1 FOR UPDATE`, [bindingId]);
        const row = locked.rows[0];
        if (!row) throw new HaloPublicationServiceError('发布绑定不存在', 404, 'BINDING_NOT_FOUND');
        if (compareVersions(expectedLock, row.manual_lock_version) !== 0) {
            throw new HaloPublicationServiceError('人工锁代次已变化，请刷新后重试', 409, 'MANUAL_LOCK_VERSION_CONFLICT');
        }
        if (!row.manual_unpublished_at) {
            return { binding: toBinding(row), changed: false };
        }
        const updated = await tx.query<BindingRow>(
            `UPDATE ${BINDING_TABLE}
             SET manual_unpublished_at = NULL, manual_unpublished_by = NULL,
                 manual_lock_version = manual_lock_version + 1,
                 state = CASE WHEN state = 'unpublished' THEN 'active' ELSE state END,
                 updated_at = now()
             WHERE id = $1 RETURNING ${BINDING_COLUMNS}`, [bindingId]);
        await appendAudit(tx, {
            entityType: 'publication_binding',
            entityId: bindingId,
            action: 'halo_manual_unpublish_clear',
            actorType: 'operator',
            actorId: actor,
            requestId,
            before: {
                state: row.state,
                manualUnpublishedAt: row.manual_unpublished_at,
                manualLockVersion: row.manual_lock_version,
            },
            after: {
                state: updated.rows[0].state,
                manualUnpublishedAt: null,
                manualLockVersion: updated.rows[0].manual_lock_version,
            },
            reason: '显式解除人工下架',
        });
        return { binding: toBinding(updated.rows[0]), changed: true };
    });
}

/* -------------------------------------------------------------------------- */
/* 对账阻塞                                                                    */
/* -------------------------------------------------------------------------- */

/** 打开对账阻塞的输入。 */
export interface OpenReconciliationBlockInput {
    outboxEventId: string;
    bindingId?: string | null;
    reason: string;
    nextCheckAt?: string | null;
    evidenceRef?: Record<string, unknown> | null;
}

/** 对账阻塞视图。 */
export interface ReconciliationBlock {
    id: string;
    outboxEventId: string;
    bindingId: string | null;
    reason: string;
    state: string;
    nextCheckAt: string | null;
    evidenceRef: Record<string, unknown>;
    resolvedBy: string | null;
    resolvedAt: string | null;
    resolution: string | null;
}

/**
 * 打开持久化对账阻塞（发布契约 §6）：未知写入、超时与断线必须先落阻塞，
 * 常规领取、过期回收、人工重试与重新入队都不得绕过。
 */
export async function openReconciliationBlock(
    db: HaloPublicationDb,
    input: OpenReconciliationBlockInput,
): Promise<ReconciliationBlock> {
    const outboxEventId = requireUuid(input?.outboxEventId, '事件 ID');
    const bindingId = input?.bindingId ? requireUuid(input.bindingId, '绑定 ID') : null;
    const reason = requireShortText(input?.reason, '阻塞原因', 500);
    const evidenceRef = toJsonObject(sanitizeForStorage(input?.evidenceRef ?? {}));
    return withTransaction(db, async tx => {
        const saved = await tx.query<{
            id: string;
            outbox_event_id: string;
            binding_id: string | null;
            reason: string;
            state: string;
            next_check_at: Date | null;
            evidence_ref: unknown;
            resolved_by: string | null;
            resolved_at: Date | null;
            resolution: string | null;
        }>(
            `INSERT INTO ${BLOCKS_TABLE} (outbox_event_id, binding_id, reason, state, next_check_at, evidence_ref)
             VALUES ($1, $2, $3, 'open', $4::timestamptz, $5::jsonb)
             ON CONFLICT (outbox_event_id) WHERE state = 'open' DO UPDATE SET
                reason = EXCLUDED.reason,
                next_check_at = EXCLUDED.next_check_at,
                evidence_ref = ${BLOCKS_TABLE}.evidence_ref || EXCLUDED.evidence_ref,
                updated_at = now()
             RETURNING id, outbox_event_id, binding_id, reason, state, next_check_at, evidence_ref, resolved_by,
                resolved_at, resolution`,
            [outboxEventId, bindingId, reason, input?.nextCheckAt ?? null, JSON.stringify(evidenceRef)]);
        return toBlock(saved.rows[0]);
    });
}

/** 解除对账阻塞的输入。 */
export interface ResolveReconciliationBlockInput {
    outboxEventId: string;
    actor: string;
    /**
     * 人工说明。**只作为运营备注记录，不能作为解除依据**：
     * 解除必须由 `options.verifier` 的真实远端核验结论决定（发布契约 §6）。
     */
    resolution?: string | null;
    evidenceRef?: Record<string, unknown> | null;
}

/** 解除对账阻塞时必须提供的核验器（真实回读远端）。 */
export interface ResolveReconciliationBlockOptions {
    /** 核验器；缺省时拒绝解除，不允许以人工说明代替核对。 */
    verifier?: ReconciliationVerifier;
}

/**
 * 解除对账阻塞：只有核对器可以凭真实核验解除（发布契约 §6）。
 *
 * 硬约束：**不接受人工说明作为解除依据**。必须提供 `options.verifier`，
 * 由它回读远端真实状态得出结论；证据不足（远端不可读、远端仍在处理中）时
 * 一律保留阻塞并返回 409，不得放行。
 *
 * 核验在事务外完成（远端调用不得持有行锁）；落库前在事务内重新锁定阻塞行，
 * 确认仍是 `open` 才写入，避免并发重复解除。
 */
export async function resolveReconciliationBlock(
    db: HaloPublicationDb,
    input: ResolveReconciliationBlockInput,
    options: ResolveReconciliationBlockOptions = {},
): Promise<ReconciliationBlock> {
    const outboxEventId = requireUuid(input?.outboxEventId, '事件 ID');
    const actor = requireShortText(input?.actor, '核对者', 200);
    const resolution = input?.resolution ? requireShortText(input.resolution, '解除说明', 1000) : null;
    const evidenceRef = toJsonObject(sanitizeForStorage(input?.evidenceRef ?? {}));
    const verifier = options?.verifier;
    if (!verifier) {
        throw new HaloPublicationServiceError(
            '解除对账阻塞必须先完成真实远端核验，不能只凭人工说明放行',
            409,
            'RECONCILIATION_VERIFICATION_REQUIRED',
        );
    }

    // 核验上下文从库里读出，核验器不得自行猜测发布版本。
    const context = await readReconciliationVerificationContext(db, outboxEventId);
    const verification = await verifier(context);
    if (!verification?.conclusive) {
        throw new HaloPublicationServiceError(
            `远端核验证据不足，阻塞保持不变${verification?.reasonCode ? `（${verification.reasonCode}）` : ''}`,
            409,
            'RECONCILIATION_VERIFICATION_INCONCLUSIVE',
        );
    }

    const verificationEvidence = toJsonObject(sanitizeForStorage({
        verification: {
            verifiedAt: new Date().toISOString(),
            applied: verification.applied === true,
            reasonCode: verification.reasonCode ?? null,
            detail: verification.detail ?? {},
        },
    }));

    return withTransaction(db, async tx => {
        const locked = await tx.query<{ id: string; state: string }>(
            `SELECT id, state FROM ${BLOCKS_TABLE} WHERE outbox_event_id = $1 AND state = 'open' FOR UPDATE`,
            [outboxEventId]);
        const row = locked.rows[0];
        if (!row) throw new HaloPublicationServiceError('没有待解除的对账阻塞', 404, 'RECONCILIATION_BLOCK_NOT_OPEN');
        const updated = await tx.query<{
            id: string;
            outbox_event_id: string;
            binding_id: string | null;
            reason: string;
            state: string;
            next_check_at: Date | null;
            evidence_ref: unknown;
            resolved_by: string | null;
            resolved_at: Date | null;
            resolution: string | null;
        }>(
            `UPDATE ${BLOCKS_TABLE}
             SET state = 'resolved', resolved_by = $2, resolved_at = now(), resolution = COALESCE($3, resolution),
                 evidence_ref = evidence_ref || $4::jsonb || $5::jsonb, updated_at = now()
             WHERE id = $1
             RETURNING id, outbox_event_id, binding_id, reason, state, next_check_at, evidence_ref, resolved_by,
                resolved_at, resolution`,
            [row.id, actor, resolution, JSON.stringify(evidenceRef), JSON.stringify(verificationEvidence)]);

        // 核验结论决定事件去向（发布契约 §6：未知写入不得按普通失败重发）：
        // - 远端已应用：事件按成功收口，不再重新下发；
        // - 远端确认未应用：允许重新提交，但先退避，避免刚解除就立刻重发。
        await tx.query(
            `UPDATE ${OUTBOX_TABLE}
             SET state = CASE WHEN $2::boolean THEN 'succeeded' ELSE 'failed' END,
                 finished_at = CASE WHEN $2::boolean THEN now() ELSE NULL END,
                 last_error_code = CASE WHEN $2::boolean THEN NULL ELSE 'RECONCILIATION_VERIFIED_NOT_APPLIED' END,
                 available_at = CASE WHEN $2::boolean THEN now() ELSE now() + interval '15 minutes' END,
                 updated_at = now()
             WHERE id = $1`,
            [outboxEventId, verification.applied === true]);
        return toBlock(updated.rows[0]);
    });
}

/**
 * 读取对账核验上下文：阻塞行 + Outbox 事件 + 绑定行。
 *
 * 核验器只拿得到这些标识与发布版本，不得自行猜测发布版本，也拿不到凭据。
 */
async function readReconciliationVerificationContext(
    db: HaloPublicationDb,
    outboxEventId: string,
): Promise<ReconciliationVerificationContext> {
    const client = reader(db);
    const block = await client.query<{ binding_id: string | null }>(
        `SELECT binding_id FROM ${BLOCKS_TABLE} WHERE outbox_event_id = $1`, [outboxEventId]);
    const bindingId = block.rows[0]?.binding_id ?? null;
    const event = await client.query<{
        binding_id: string | null;
        publish_revision: string | null;
        operation: string | null;
        payload_digest: string | null;
    }>(
        `SELECT binding_id, publish_revision, operation, payload_digest FROM ${OUTBOX_TABLE} WHERE id = $1`,
        [outboxEventId]);
    const row = event.rows[0];
    let siteKey: string | null = null;
    const effectiveBindingId = bindingId ?? row?.binding_id ?? null;
    if (effectiveBindingId) {
        const binding = await client.query<{ site_key: string }>(
            `SELECT site_key FROM ${BINDING_TABLE} WHERE id = $1`, [effectiveBindingId]);
        siteKey = binding.rows[0]?.site_key ?? null;
    }
    return {
        outboxEventId,
        bindingId: effectiveBindingId,
        siteKey,
        publishRevision: row?.publish_revision ?? null,
        operation: row?.operation ?? null,
        payloadDigest: row?.payload_digest ?? null,
    };
}

function toBlock(row: {
    id: string;
    outbox_event_id: string;
    binding_id: string | null;
    reason: string;
    state: string;
    next_check_at: Date | null;
    evidence_ref: unknown;
    resolved_by: string | null;
    resolved_at: Date | null;
    resolution: string | null;
}): ReconciliationBlock {
    return {
        id: row.id,
        outboxEventId: row.outbox_event_id,
        bindingId: row.binding_id,
        reason: row.reason,
        state: row.state,
        nextCheckAt: row.next_check_at ? row.next_check_at.toISOString() : null,
        evidenceRef: toJsonObject(row.evidence_ref),
        resolvedBy: row.resolved_by,
        resolvedAt: row.resolved_at ? row.resolved_at.toISOString() : null,
        resolution: row.resolution,
    };
}

/* -------------------------------------------------------------------------- */
/* 回读投影                                                                    */
/* -------------------------------------------------------------------------- */

/** 回读投影的输入。 */
export interface RecordReadbackInput {
    bindingId: string;
    /** 远端回读结果：远端版本、锁代次、可见性、下载开关、来源摘要与文章/资源身份。 */
    result: Record<string, unknown>;
    requestId?: string | null;
}

/**
 * 记录回读投影（发布契约 §3、§5.2 READBACK）。
 *
 * 回读结果只写入 `last_readback_at` / `last_readback_result`，永远不是发布状态的唯一事实来源，
 * 因此不改动绑定状态、发布水位与已应用水位。
 */
export async function recordReadback(
    db: HaloPublicationDb,
    input: RecordReadbackInput,
): Promise<PublicationBinding> {
    const bindingId = requireUuid(input?.bindingId, '绑定 ID');
    if (!input?.result || typeof input.result !== 'object' || Array.isArray(input.result)) {
        throw new HaloPublicationServiceError('回读结果无效', 400, 'INVALID_INPUT');
    }
    const projection = toJsonObject(sanitizeForStorage(input.result));
    return withTransaction(db, async tx => {
        const updated = await tx.query<BindingRow>(
            `UPDATE ${BINDING_TABLE} SET last_readback_at = now(), last_readback_result = $2::jsonb, updated_at = now()
             WHERE id = $1 RETURNING ${BINDING_COLUMNS}`, [bindingId, JSON.stringify(projection)]);
        if (!updated.rows[0]) throw new HaloPublicationServiceError('发布绑定不存在', 404, 'BINDING_NOT_FOUND');
        return toBinding(updated.rows[0]);
    });
}

/* -------------------------------------------------------------------------- */
/* 控制台读模型                                                                */
/* -------------------------------------------------------------------------- */

/** 绑定控制台读模型。 */
export interface BindingStateView {
    binding: PublicationBinding;
    /** 最高受理版本（等于绑定发布水位）。 */
    highestAcceptedRevision: string;
    appliedRevision: string;
    appliedDigest: string | null;
    manualUnpublished: boolean;
    frozen: boolean;
    /** 未完成的步骤（按更新时间倒序）。 */
    pendingSteps: {
        id: string;
        outboxEventId: string;
        step: string;
        state: string;
        attempt: number;
        lastErrorCode: string | null;
        updatedAt: string;
    }[];
    /** 仍然打开的对账阻塞。 */
    openReconciliationBlocks: ReconciliationBlock[];
}

/**
 * 读取绑定的控制台读模型：当前状态、版本水位、锁、待处理步骤与未解除的对账阻塞。
 */
export async function getBindingState(
    db: HaloPublicationDb,
    bindingId: string,
): Promise<BindingStateView> {
    const id = requireUuid(bindingId, '绑定 ID');
    const client = reader(db);
    const bindingResult = await client.query<BindingRow>(
        `SELECT ${BINDING_COLUMNS} FROM ${BINDING_TABLE} WHERE id = $1`, [id]);
    const row = bindingResult.rows[0];
    if (!row) throw new HaloPublicationServiceError('发布绑定不存在', 404, 'BINDING_NOT_FOUND');
    const binding = toBinding(row);
    const [stepsResult, blocksResult] = await Promise.all([
        client.query<{
            id: string;
            outbox_event_id: string;
            step: string;
            state: string;
            attempt: number;
            last_error_code: string | null;
            updated_at: Date;
        }>(
            `SELECT id, outbox_event_id, step, state, attempt, last_error_code, updated_at
             FROM ${STEPS_TABLE} WHERE binding_id = $1 AND state NOT IN ('succeeded', 'skipped')
             ORDER BY updated_at DESC, id LIMIT 100`, [id]),
        client.query<{
            id: string;
            outbox_event_id: string;
            binding_id: string | null;
            reason: string;
            state: string;
            next_check_at: Date | null;
            evidence_ref: unknown;
            resolved_by: string | null;
            resolved_at: Date | null;
            resolution: string | null;
        }>(
            `SELECT id, outbox_event_id, binding_id, reason, state, next_check_at, evidence_ref, resolved_by,
                    resolved_at, resolution
             FROM ${BLOCKS_TABLE} WHERE binding_id = $1 AND state = 'open' ORDER BY created_at, id`, [id]),
    ]);
    return {
        binding,
        highestAcceptedRevision: binding.publishRevision,
        appliedRevision: binding.appliedRevision,
        appliedDigest: binding.appliedDigest,
        manualUnpublished: Boolean(binding.manualUnpublishedAt) || binding.state === 'unpublished',
        frozen: Boolean(binding.frozenAt) || binding.state === 'frozen',
        pendingSteps: stepsResult.rows.map(step => ({
            id: step.id,
            outboxEventId: step.outbox_event_id,
            step: step.step,
            state: step.state,
            attempt: step.attempt,
            lastErrorCode: step.last_error_code,
            updatedAt: step.updated_at ? step.updated_at.toISOString() : '',
        })),
        openReconciliationBlocks: blocksResult.rows.map(toBlock),
    };
}
