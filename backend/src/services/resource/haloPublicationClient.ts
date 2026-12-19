import { createHmac, randomUUID } from 'node:crypto';
import {
    buildPublishPayload,
    computePayloadDigest,
    sanitizeForStorage,
    type HaloPublicationOperation,
    type HaloPublicationStep,
    type PublicationSource,
} from './haloPublicationBindingService.js';

/**
 * M2 Halo 发布绑定协议客户端（发布契约 §3、§6）。
 *
 * 对应[发布契约](../../../../docs/resource-m2-halo-contract.md)：
 * - §3 双方接口：`GET /publication-capabilities`、`POST /publication-bindings/{bindingId}/commands`、
 *   `GET /publication-bindings/{bindingId}`、`GET /publication-bindings/{bindingId}/commands/{publishRevision}`；
 * - §2.2 幂等与摘要：`Idempotency-Key: halo:<siteKey>:<bindingId>:<publishRevision>:<operation>`，
 *   `X-Request-Id` 为尝试级请求号，摘要覆盖版本、操作、期望令牌、锁代次、受管字段与入口版本；
 * - §6 错误与恢复：明确未受理（4xx）终止当前意图，未知（超时、断线、无效响应、写入后 5xx、202）
 *   记 `unknown` 且不得按普通失败重发，409 冲突保留原因并回读。
 *
 * 安全约定（与 `haloImportPublisher.ts` 同一风格）：
 * - 站点地址强制 HTTPS，仅回环主机在显式测试开关下允许 HTTP；
 * - 拒绝重定向（`redirect: 'manual'`），响应体大小有上限，请求超时覆盖响应体读取；
 * - 凭据、分享链接与提取码不得进入日志、错误消息与返回对象：远端错误体只取 `errorCode`，
 *   远端 `message` 一律丢弃；返回对象统一经 `sanitizeForStorage` 过滤。
 */

/** 线路协议基路径（发布契约 §3）。 */
export const HALO_PUBLICATION_BASE_PATH = '/apis/api.resource.halo.run/v1alpha1';

/** 回环主机白名单：只有显式放行时这些主机才允许 HTTP。 */
const LOCAL_HTTP_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost', 'host.docker.internal']);

/** 发布契约 §3 支持的操作集合。 */
const OPERATIONS: readonly HaloPublicationOperation[] = [
    'PUBLISH',
    'UPDATE',
    'HIDE_SOURCE',
    'DISABLE_DOWNLOAD',
    'UNPUBLISH',
    'RESTORE',
];

/** 命令体允许的操作（与 `haloPublicationBindingService` 的操作矩阵一致）。 */
const COMMAND_OPERATIONS = new Set<string>(OPERATIONS);

/** 命令返回的远端步骤状态。 */
export type HaloRemoteStepStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped';

/** 命令整体状态（发布契约 §3）。 */
export type HaloCommandStatus = 'accepted' | 'applying' | 'applied' | 'blocked' | 'failed';

/**
 * 失败分类：
 * - `rejected`：明确未受理（4xx、明确拒绝）→ 终止当前意图，不得重发；
 * - `unknown`：结果不可信（超时、断线、无效响应、写入后 5xx、202）→ 记 `unknown`，不得按普通失败重发；
 * - `conflict`：409 → 保留原因并回读；
 * - `temporary`：明确未受理且临时失败（429）→ 有上限退避后可重试同一请求。
 */
export type HaloPublicationFailureKind = 'rejected' | 'unknown' | 'conflict' | 'temporary';

/** 客户端错误：只暴露稳定错误码与 HTTP 状态，不回显远端消息体。 */
export class HaloPublicationClientError extends Error {
    constructor(
        message: string,
        readonly code: string,
        readonly statusCode = 0,
        readonly kind: HaloPublicationFailureKind = 'rejected',
        readonly retryable = false,
        readonly retryAfterMs: number | null = null,
    ) {
        super(message);
        this.name = 'HaloPublicationClientError';
    }
}

/** 站点能力（发布契约 §3 `GET /publication-capabilities`）。 */
export interface HaloPublicationCapabilities {
    protocolVersion: number;
    siteKey: string;
    operations: HaloPublicationOperation[];
    supportsConditionalUpdate: boolean;
    supportsManualUnpublishedProtection: boolean;
    supportsDownloadDisable: boolean;
    supportsReadback: boolean;
    supportsSourceRemoval: boolean;
}

/** 命令体（发布契约 §3 冻结格式）。 */
export interface HaloCommandRequestBody {
    protocolVersion: number;
    siteKey: string;
    bindingId: string;
    externalKey: string;
    publishRevision: string;
    operation: HaloPublicationOperation;
    expectedRemoteVersion?: string;
    manualLockVersion: string;
    removeSourceKeys?: string[];
    /**
     * 入口集合：与摘要输入一致（发布契约 §2.2）。
     * 只含受限引用与版本标识，不含分享链接与提取码。
     */
    sources?: PublicationSource[];
    fields?: Record<string, unknown>;
    /** 显式恢复凭据（仅 RESTORE 携带）；由服务凭据派生，一次性有效。 */
    restoreCredential?: string;
    payloadDigest: string;
}

/** 远端步骤（发布契约 §3 `steps[]`）。 */
export interface HaloRemoteStep {
    step: string;
    status: HaloRemoteStepStatus;
    receiptRef: string | null;
    lastAttemptAt: string | null;
}

/** 命令回执（发布契约 §3 响应体）。 */
export interface HaloCommandResponse {
    bindingId: string;
    operation: string;
    publishRevision: string;
    payloadDigest: string;
    receiptId: string;
    status: HaloCommandStatus;
    steps: HaloRemoteStep[];
    errorCode: string | null;
    highestAcceptedRevision: string | null;
    appliedRevision: string | null;
    appliedDigest: string | null;
    remoteVersion: string | null;
    manualLockVersion: string | null;
    manualUnpublished: boolean;
    lockedFields: string[];
    articleName: string | null;
    resourceName: string | null;
    slug: string | null;
    canonicalUrl: string | null;
    visible: string | null;
    downloadEnabled: boolean | null;
    sourceDigest: string | null;
    /** HTTP 状态：200 = 已确认，202 = 已登记待完成。 */
    httpStatus: number;
}

/** 绑定视图（发布契约 §3 `GET /publication-bindings/{bindingId}`）。 */
export interface HaloBindingSource {
    sourceKey: string;
    shareRevision: string;
    shareRef: string | null;
}

export interface HaloBindingView {
    bindingId: string;
    siteKey: string | null;
    externalKey: string | null;
    publishRevision: string | null;
    appliedRevision: string | null;
    appliedDigest: string | null;
    remoteVersion: string | null;
    manualLockVersion: string | null;
    manualUnpublished: boolean;
    lockedFields: string[];
    articleName: string | null;
    resourceName: string | null;
    slug: string | null;
    canonicalUrl: string | null;
    visible: string | null;
    downloadEnabled: boolean | null;
    sourceDigest: string | null;
    sources: HaloBindingSource[];
}

/** 命令视图（发布契约 §3 `GET /publication-bindings/{bindingId}/commands/{publishRevision}`）。 */
export interface HaloCommandView {
    bindingId: string;
    operation: string;
    publishRevision: string;
    payloadDigest: string;
    receiptId: string | null;
    status: HaloCommandStatus;
    steps: HaloRemoteStep[];
    errorCode: string | null;
    highestAcceptedRevision: string | null;
    appliedRevision: string | null;
    appliedDigest: string | null;
    remoteVersion: string | null;
    manualLockVersion: string | null;
    manualUnpublished: boolean;
}

/** 提交命令的输入。 */
export interface HaloSubmitCommandInput {
    /** 冻结的命令载荷（Outbox 快照）。 */
    payload: unknown;
    /** 载荷摘要；缺省时由载荷重算。 */
    payloadDigest?: string | null;
    /** 尝试级请求 ID；缺省时生成 UUID。 */
    requestId?: string | null;
    /** 幂等键；缺省时按 `halo:<siteKey>:<bindingId>:<publishRevision>:<operation>` 生成。 */
    idempotencyKey?: string | null;
}

/**
 * 显式恢复凭据的输入。
 *
 * 凭据绑定站点、绑定、当前人工锁代次与请求意图，由服务凭据派生；
 * 成功恢复会递增锁代次，因此凭据一次性失效（发布契约 §4 RESTORE）。
 */
export interface RestoreCredentialInput {
    serviceCredential: string;
    siteKey: string;
    bindingId: string;
    manualLockVersion: string | number;
    publishRevision: string | number;
}

/**
 * 计算显式恢复凭据。
 *
 * 口径与 Halo 插件侧 `PublicationEndpoint.restoreCredential` 一致：
 * `hex(HMAC-SHA256(serviceCredential, siteKey \n bindingId \n manualLockVersion \n RESTORE \n publishRevision))`。
 * 版本与锁代次按整数取值后再拼装（比较按整数，前导零不参与）。
 */
export function computeRestoreCredential(input: RestoreCredentialInput): string {
    const credential = input?.serviceCredential;
    if (typeof credential !== 'string' || !credential) {
        throw new HaloPublicationClientError('HALO_INVALID_CONFIGURATION', 'INVALID_CONFIGURATION', 0, 'rejected');
    }
    const manualLockVersion = decimalOf(input?.manualLockVersion, 'manualLockVersion');
    const publishRevision = decimalOf(input?.publishRevision, 'publishRevision');
    const siteKey = textOf(input?.siteKey, 'siteKey');
    const bindingId = textOf(input?.bindingId, 'bindingId');
    const message = [siteKey, bindingId, manualLockVersion, 'RESTORE', publishRevision].join('\n');
    return createHmac('sha256', credential).update(message, 'utf8').digest('hex');
}

/** 十进制版本取值：只接受十进制数字串，按整数规范化。 */
function decimalOf(value: unknown, field: string): string {
    const text = textOf(value, field);
    if (!/^\d{1,19}$/.test(text)) {
        throw new HaloPublicationClientError('HALO_INVALID_PAYLOAD', 'INVALID_PAYLOAD', 0, 'rejected');
    }
    return String(BigInt(text));
}

/** 文本取值。 */
function textOf(value: unknown, field: string): string {
    if (typeof value !== 'string' || !value.trim()) {
        throw new HaloPublicationClientError('HALO_INVALID_PAYLOAD', 'INVALID_PAYLOAD', 0, 'rejected');
    }
    return value.trim();
}

export interface HaloPublicationClientOptions {
    origin: string;
    readToken: () => string;
    /**
     * 站点平台令牌（PAT）读取函数，可选。
     *
     * Halo 的 `/apis/**` 受平台鉴权保护：只带服务凭据（`X-Resource-Download-Import-Token`）
     * 的请求会被鉴权层 302 重定向到登录页，永远到不了插件端点。
     * 因此站点启用平台鉴权时必须同时带平台令牌；未配置时不发送该头，
     * 但重定向会被识别为 `AUTH_REQUIRED` 并显式失败，不得静默当作普通失败。
     */
    readPlatformToken?: () => string;
    timeoutMs?: number;
    allowLoopbackHttp?: boolean;
    maxResponseBytes?: number;
    /** 离线测试注入的假 fetch。 */
    fetchImpl?: typeof fetch;
}

export interface HaloPublicationClient {
    readonly origin: string;
    getCapabilities(input?: { siteKey?: string }): Promise<HaloPublicationCapabilities>;
    submitCommand(input: HaloSubmitCommandInput): Promise<HaloCommandResponse>;
    getBinding(bindingId: string): Promise<HaloBindingView>;
    getCommand(bindingId: string, publishRevision: string | number): Promise<HaloCommandView>;
}

/* -------------------------------------------------------------------------- */
/* 纯函数                                                                      */
/* -------------------------------------------------------------------------- */

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function optionalString(value: unknown, maxLength = 500): string | undefined {
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value !== 'string' || value.length > maxLength) {
        throw new HaloPublicationClientError('HALO_INVALID_PAYLOAD', 'INVALID_PAYLOAD', 0, 'rejected');
    }
    return value;
}

function requiredString(value: unknown, field: string, maxLength = 500): string {
    if (typeof value !== 'string' || !value.trim() || value.length > maxLength) {
        throw new HaloPublicationClientError(`HALO_INVALID_PAYLOAD:${field}`, 'INVALID_PAYLOAD', 0, 'rejected');
    }
    return value;
}

/**
 * 拒绝载荷中的凭据类键名（分享链接、提取码、令牌等）。
 * 复用服务层的 `sanitizeForStorage`：过滤结果与原对象不同即说明存在凭据类键名。
 */
export function assertNoCredentials(value: unknown, field = 'payload'): void {
    const sanitized = sanitizeForStorage(value);
    if (JSON.stringify(sanitized) !== JSON.stringify(value)) {
        throw new HaloPublicationClientError(
            `HALO_CREDENTIAL_NOT_ALLOWED:${field}`, 'CREDENTIAL_NOT_ALLOWED', 0, 'rejected');
    }
}

/**
 * 构造命令体（发布契约 §3 冻结格式）。
 *
 * 复用服务层的 `buildPublishPayload`：`sources` 按 `sourceKey` 升序、`removeSourceKeys` 升序、
 * 两组各自拒绝重复键、缺失与空数组可区分、凭据类键名被拒绝。
 * 命令体是摘要输入本体（去掉 `payloadDigest` 与尝试级 `requestId`），保证双方摘要一致。
 */
export function buildCommandRequestBody(
    payload: unknown,
    options: { payloadDigest?: string | null } = {},
): HaloCommandRequestBody {
    if (!isPlainObject(payload)) {
        throw new HaloPublicationClientError('HALO_INVALID_PAYLOAD', 'INVALID_PAYLOAD', 0, 'rejected');
    }
    const operation = requiredString(payload.operation, 'operation', 40);
    if (!COMMAND_OPERATIONS.has(operation)) {
        throw new HaloPublicationClientError('HALO_INVALID_PAYLOAD:operation', 'INVALID_PAYLOAD', 0, 'rejected');
    }
    const protocolVersion = typeof payload.protocolVersion === 'number' && Number.isSafeInteger(payload.protocolVersion)
        ? payload.protocolVersion
        : 1;
    let normalized;
    try {
        normalized = buildPublishPayload({
            protocolVersion,
            siteKey: requiredString(payload.siteKey, 'siteKey', 100),
            bindingId: requiredString(payload.bindingId, 'bindingId', 100),
            externalKey: requiredString(payload.externalKey, 'externalKey', 200),
            publishRevision: requiredString(payload.publishRevision, 'publishRevision', 40),
            operation: operation as HaloPublicationOperation,
            expectedRemoteVersion: optionalString(payload.expectedRemoteVersion, 200) ?? null,
            manualLockVersion: requiredString(payload.manualLockVersion, 'manualLockVersion', 40),
            removeSourceKeys: Array.isArray(payload.removeSourceKeys)
                ? payload.removeSourceKeys.filter((key): key is string => typeof key === 'string')
                : undefined,
            sources: Array.isArray(payload.sources) ? (payload.sources as PublicationSource[]) : undefined,
            fields: isPlainObject(payload.fields) ? payload.fields : undefined,
        });
    } catch (error) {
        throw new HaloPublicationClientError('HALO_INVALID_PAYLOAD', 'INVALID_PAYLOAD', 0, 'rejected');
    }

    const body = {
        protocolVersion: normalized.protocolVersion,
        siteKey: normalized.siteKey,
        bindingId: normalized.bindingId,
        externalKey: normalized.externalKey,
        publishRevision: normalized.publishRevision,
        operation: normalized.operation,
        ...(normalized.expectedRemoteVersion ? { expectedRemoteVersion: normalized.expectedRemoteVersion } : {}),
        manualLockVersion: normalized.manualLockVersion,
        ...(normalized.removeSourceKeys !== undefined ? { removeSourceKeys: normalized.removeSourceKeys } : {}),
        ...(normalized.sources !== undefined ? { sources: normalized.sources } : {}),
        ...(normalized.fields !== undefined ? { fields: normalized.fields } : {}),
    } satisfies Omit<HaloCommandRequestBody, 'payloadDigest'>;

    assertNoCredentials(body, 'command');

    // 摘要覆盖的就是这条命令体（去掉顶层 payloadDigest 与尝试级 requestId），
    // 因此双方按同一对象规范化时必然得到同一摘要。
    const computedDigest = computePayloadDigest(body);
    const suppliedDigest = options.payloadDigest
        ?? (typeof (payload as Record<string, unknown>).payloadDigest === 'string'
            ? (payload as Record<string, unknown>).payloadDigest as string
            : null);
    if (suppliedDigest && suppliedDigest !== computedDigest) {
        // 记录的摘要与本次要下发的命令体不一致：属于快照异常，不得下发。
        throw new HaloPublicationClientError(
            'HALO_INVALID_PAYLOAD:payloadDigest', 'PAYLOAD_DIGEST_MISMATCH', 0, 'rejected');
    }
    return { ...body, payloadDigest: suppliedDigest ?? computedDigest };
}

/**
 * 能力判定（发布契约 §3、§5.1）：缺必要能力时对已接管资源停止自动写入。
 *
 * 全局必需：`supportsConditionalUpdate`（最终条件写）、`supportsManualUnpublishedProtection`（人工下架保护）、
 * `supportsReadback`（推进水位前必须完成回读）。按操作附加：`HIDE_SOURCE` 需要 `supportsSourceRemoval`，
 * `DISABLE_DOWNLOAD` 与 `UNPUBLISH` 需要 `supportsDownloadDisable`。
 */
export function evaluateCapabilities(
    capabilities: HaloPublicationCapabilities | null | undefined,
    operation: HaloPublicationOperation,
): { allowed: boolean; reasonCodes: string[] } {
    const reasonCodes: string[] = [];
    if (!capabilities) {
        return { allowed: false, reasonCodes: ['CAPABILITIES_UNAVAILABLE'] };
    }
    if (!Number.isSafeInteger(capabilities.protocolVersion) || capabilities.protocolVersion < 1) {
        reasonCodes.push('PROTOCOL_VERSION_UNSUPPORTED');
    }
    if (!capabilities.supportsConditionalUpdate) reasonCodes.push('CONDITIONAL_UPDATE_UNSUPPORTED');
    if (!capabilities.supportsManualUnpublishedProtection) reasonCodes.push('MANUAL_UNPUBLISHED_PROTECTION_UNSUPPORTED');
    if (!capabilities.supportsReadback) reasonCodes.push('READBACK_UNSUPPORTED');
    if (!capabilities.operations.includes(operation)) reasonCodes.push('OPERATION_UNSUPPORTED');
    if (operation === 'HIDE_SOURCE' && !capabilities.supportsSourceRemoval) reasonCodes.push('SOURCE_REMOVAL_UNSUPPORTED');
    if ((operation === 'DISABLE_DOWNLOAD' || operation === 'UNPUBLISH') && !capabilities.supportsDownloadDisable) {
        reasonCodes.push('DOWNLOAD_DISABLE_UNSUPPORTED');
    }
    return { allowed: reasonCodes.length === 0, reasonCodes };
}

/**
 * HTTP 状态分类（发布契约 §6）。
 *
 * 命令（写）：
 * - 4xx（409 除外）→ `rejected`（明确未受理，终止当前意图）；
 * - 409 → `conflict`；
 * - 429 → `temporary`（明确未受理且临时失败，可有上限退避重试同一请求）；
 * - 408 与 5xx → `unknown`（写入后失败，不得按普通失败重发）；
 * - 3xx → `rejected`（拒绝重定向）。
 *
 * 读取（只读）：5xx 与 429 → `temporary`（只读检查可安全重试）；404 → `rejected`。
 */
export function classifyPublicationStatus(
    status: number,
    context: 'command' | 'read',
): { kind: HaloPublicationFailureKind; retryable: boolean } {
    if (status >= 200 && status < 300) return { kind: 'rejected', retryable: false };
    if (status >= 300 && status < 400) return { kind: 'rejected', retryable: false };
    if (status === 409) return { kind: 'conflict', retryable: false };
    if (status === 429) return { kind: 'temporary', retryable: true };
    if (status === 404) return { kind: 'rejected', retryable: false };
    if (status === 408) {
        return context === 'command' ? { kind: 'unknown', retryable: false } : { kind: 'temporary', retryable: true };
    }
    if (status >= 500) {
        return context === 'command' ? { kind: 'unknown', retryable: false } : { kind: 'temporary', retryable: true };
    }
    return { kind: 'rejected', retryable: false };
}

/** 远端步骤状态映射到本地尝试状态（发布契约 §5.2）。 */
export function mapRemoteStepStatus(status: string): 'started' | 'succeeded' | 'failed' | 'unknown' | null {
    switch (status) {
        case 'done': return 'succeeded';
        case 'failed': return 'failed';
        case 'skipped': return 'succeeded';
        case 'running':
        case 'pending': return 'started';
        default: return null;
    }
}

/** 操作对应的远端主步骤（发布契约 §5.2）。 */
export const OPERATION_PRIMARY_STEP: Record<HaloPublicationOperation, HaloPublicationStep> = {
    PUBLISH: 'PUBLISH_ARTICLE',
    UPDATE: 'SYNC_METADATA',
    HIDE_SOURCE: 'HIDE_SOURCE',
    DISABLE_DOWNLOAD: 'DISABLE_DOWNLOAD',
    UNPUBLISH: 'UNPUBLISH',
    RESTORE: 'RESTORE',
};

/** 解析能力响应；缺失的能力一律按不支持处理。 */
export function parseCapabilities(value: unknown): HaloPublicationCapabilities {
    if (!isPlainObject(value)) {
        throw new HaloPublicationClientError('HALO_INVALID_RESPONSE', 'INVALID_RESPONSE', 0, 'unknown');
    }
    const protocolVersion = typeof value.protocolVersion === 'number' && Number.isSafeInteger(value.protocolVersion)
        ? value.protocolVersion
        : 0;
    if (protocolVersion < 1) {
        throw new HaloPublicationClientError('HALO_INVALID_RESPONSE', 'INVALID_RESPONSE', 0, 'unknown');
    }
    const operations = Array.isArray(value.operations)
        ? value.operations.filter((item): item is HaloPublicationOperation =>
            typeof item === 'string' && OPERATIONS.includes(item as HaloPublicationOperation))
        : [];
    const flag = (key: string): boolean => value[key] === true;
    /**
     * 人工下架保护能力在两端存在两种拼写：
     * - `supportsManualUnpublishedProtection`：本仓库契约文档与内部模型用词；
     * - `supportsManualUnpublishProtection`：Halo 插件侧 `PublicationProtocol.CapabilitiesResponse` 用词。
     *
     * 两者语义相同。缺一即判 false 会让能力闸门把「已具备该能力」的站点永久挡在自动写入之外，
     * 因此这里同时接受两种拼写，不对远端拼写作单向假设。
     */
    const manualUnpublishProtection =
        flag('supportsManualUnpublishedProtection') || flag('supportsManualUnpublishProtection');
    return {
        protocolVersion,
        siteKey: typeof value.siteKey === 'string' ? value.siteKey : '',
        operations,
        supportsConditionalUpdate: flag('supportsConditionalUpdate'),
        supportsManualUnpublishedProtection: manualUnpublishProtection,
        supportsDownloadDisable: flag('supportsDownloadDisable'),
        supportsReadback: flag('supportsReadback'),
        supportsSourceRemoval: flag('supportsSourceRemoval'),
    };
}

function parseRemoteSteps(value: unknown): HaloRemoteStep[] {
    if (!Array.isArray(value)) return [];
    const steps: HaloRemoteStep[] = [];
    for (const item of value) {
        if (!isPlainObject(item)) continue;
        const step = typeof item.step === 'string' ? item.step : null;
        if (!step) continue;
        const status = typeof item.status === 'string' ? item.status : 'pending';
        steps.push({
            step,
            status: (['pending', 'running', 'done', 'failed', 'skipped'] as const).includes(status as never)
                ? (status as HaloRemoteStepStatus)
                : 'pending',
            receiptRef: typeof item.receiptRef === 'string' ? item.receiptRef : null,
            lastAttemptAt: typeof item.lastAttemptAt === 'string' ? item.lastAttemptAt : null,
        });
    }
    return steps;
}

const COMMAND_STATUSES: readonly HaloCommandStatus[] = ['accepted', 'applying', 'applied', 'blocked', 'failed'];

function parseCommandStatus(value: unknown): HaloCommandStatus {
    if (typeof value === 'string' && (COMMAND_STATUSES as readonly string[]).includes(value)) {
        return value as HaloCommandStatus;
    }
    throw new HaloPublicationClientError('HALO_INVALID_RESPONSE', 'INVALID_RESPONSE', 0, 'unknown');
}

function parseCommandResponse(value: unknown, httpStatus: number): HaloCommandResponse {
    if (!isPlainObject(value)) {
        throw new HaloPublicationClientError('HALO_INVALID_RESPONSE', 'INVALID_RESPONSE', httpStatus, 'unknown');
    }
    const bindingId = typeof value.bindingId === 'string' ? value.bindingId : '';
    const publishRevision = typeof value.publishRevision === 'string' ? value.publishRevision : '';
    const payloadDigest = typeof value.payloadDigest === 'string' ? value.payloadDigest : '';
    if (!bindingId || !publishRevision || !/^sha256:[0-9a-f]{64}$/.test(payloadDigest)) {
        throw new HaloPublicationClientError('HALO_INVALID_RESPONSE', 'INVALID_RESPONSE', httpStatus, 'unknown');
    }
    const lockedFields = Array.isArray(value.lockedFields)
        ? value.lockedFields.filter((item): item is string => typeof item === 'string')
        : [];
    return {
        bindingId,
        operation: typeof value.operation === 'string' ? value.operation : '',
        publishRevision,
        payloadDigest,
        receiptId: typeof value.receiptId === 'string' ? value.receiptId : '',
        status: parseCommandStatus(value.status),
        steps: parseRemoteSteps(value.steps),
        errorCode: typeof value.errorCode === 'string' ? value.errorCode : null,
        highestAcceptedRevision: typeof value.highestAcceptedRevision === 'string' ? value.highestAcceptedRevision : null,
        appliedRevision: typeof value.appliedRevision === 'string' ? value.appliedRevision : null,
        appliedDigest: typeof value.appliedDigest === 'string' ? value.appliedDigest : null,
        remoteVersion: typeof value.remoteVersion === 'string' ? value.remoteVersion : null,
        manualLockVersion: typeof value.manualLockVersion === 'string' ? value.manualLockVersion : null,
        manualUnpublished: value.manualUnpublished === true,
        lockedFields,
        articleName: typeof value.articleName === 'string' ? value.articleName : null,
        resourceName: typeof value.resourceName === 'string' ? value.resourceName : null,
        slug: typeof value.slug === 'string' ? value.slug : null,
        canonicalUrl: typeof value.canonicalUrl === 'string' ? value.canonicalUrl : null,
        visible: typeof value.visible === 'string' ? value.visible : null,
        downloadEnabled: typeof value.downloadEnabled === 'boolean' ? value.downloadEnabled : null,
        sourceDigest: typeof value.sourceDigest === 'string' ? value.sourceDigest : null,
        httpStatus,
    };
}

function parseBindingView(value: unknown): HaloBindingView {
    if (!isPlainObject(value)) {
        throw new HaloPublicationClientError('HALO_INVALID_RESPONSE', 'INVALID_RESPONSE', 0, 'unknown');
    }
    const bindingId = typeof value.bindingId === 'string' ? value.bindingId : '';
    if (!bindingId) {
        throw new HaloPublicationClientError('HALO_INVALID_RESPONSE', 'INVALID_RESPONSE', 0, 'unknown');
    }
    const sources: HaloBindingSource[] = [];
    if (Array.isArray(value.sources)) {
        for (const item of value.sources) {
            if (!isPlainObject(item)) continue;
            const sourceKey = typeof item.sourceKey === 'string' ? item.sourceKey : null;
            if (!sourceKey) continue;
            sources.push({
                sourceKey,
                shareRevision: typeof item.shareRevision === 'string' ? item.shareRevision : '0',
                shareRef: typeof item.shareRef === 'string' ? item.shareRef : null,
            });
        }
    }
    return {
        bindingId,
        siteKey: typeof value.siteKey === 'string' ? value.siteKey : null,
        externalKey: typeof value.externalKey === 'string' ? value.externalKey : null,
        publishRevision: typeof value.publishRevision === 'string' ? value.publishRevision : null,
        appliedRevision: typeof value.appliedRevision === 'string' ? value.appliedRevision : null,
        appliedDigest: typeof value.appliedDigest === 'string' ? value.appliedDigest : null,
        remoteVersion: typeof value.remoteVersion === 'string' ? value.remoteVersion : null,
        manualLockVersion: typeof value.manualLockVersion === 'string' ? value.manualLockVersion : null,
        manualUnpublished: value.manualUnpublished === true,
        lockedFields: Array.isArray(value.lockedFields)
            ? value.lockedFields.filter((item): item is string => typeof item === 'string')
            : [],
        articleName: typeof value.articleName === 'string' ? value.articleName : null,
        resourceName: typeof value.resourceName === 'string' ? value.resourceName : null,
        slug: typeof value.slug === 'string' ? value.slug : null,
        canonicalUrl: typeof value.canonicalUrl === 'string' ? value.canonicalUrl : null,
        visible: typeof value.visible === 'string' ? value.visible : null,
        downloadEnabled: typeof value.downloadEnabled === 'boolean' ? value.downloadEnabled : null,
        sourceDigest: typeof value.sourceDigest === 'string' ? value.sourceDigest : null,
        sources,
    };
}

function parseCommandView(value: unknown): HaloCommandView {
    if (!isPlainObject(value)) {
        throw new HaloPublicationClientError('HALO_INVALID_RESPONSE', 'INVALID_RESPONSE', 0, 'unknown');
    }
    const bindingId = typeof value.bindingId === 'string' ? value.bindingId : '';
    const publishRevision = typeof value.publishRevision === 'string' ? value.publishRevision : '';
    if (!bindingId || !publishRevision) {
        throw new HaloPublicationClientError('HALO_INVALID_RESPONSE', 'INVALID_RESPONSE', 0, 'unknown');
    }
    return {
        bindingId,
        operation: typeof value.operation === 'string' ? value.operation : '',
        publishRevision,
        payloadDigest: typeof value.payloadDigest === 'string' ? value.payloadDigest : '',
        receiptId: typeof value.receiptId === 'string' ? value.receiptId : null,
        status: parseCommandStatus(value.status),
        steps: parseRemoteSteps(value.steps),
        errorCode: typeof value.errorCode === 'string' ? value.errorCode : null,
        highestAcceptedRevision: typeof value.highestAcceptedRevision === 'string' ? value.highestAcceptedRevision : null,
        appliedRevision: typeof value.appliedRevision === 'string' ? value.appliedRevision : null,
        appliedDigest: typeof value.appliedDigest === 'string' ? value.appliedDigest : null,
        remoteVersion: typeof value.remoteVersion === 'string' ? value.remoteVersion : null,
        manualLockVersion: typeof value.manualLockVersion === 'string' ? value.manualLockVersion : null,
        manualUnpublished: value.manualUnpublished === true,
    };
}

/* -------------------------------------------------------------------------- */
/* 客户端实现                                                                  */
/* -------------------------------------------------------------------------- */

function publicationEndpoint(origin: string, allowLoopbackHttp: boolean): URL {
    const invalid = new HaloPublicationClientError('HALO_INVALID_CONFIGURATION', 'INVALID_CONFIGURATION', 0, 'rejected');
    if (!URL.canParse(origin)) throw invalid;
    const url = new URL(origin);
    const localHttp = allowLoopbackHttp === true && url.protocol === 'http:' && LOCAL_HTTP_HOSTS.has(url.hostname);
    if ((!localHttp && url.protocol !== 'https:') || url.href !== `${url.origin}/`) throw invalid;
    if (url.username || url.password) throw invalid;
    return url;
}

function retryAfterMsOf(headers: Headers): number | null {
    const raw = headers.get('retry-after');
    if (!raw) return null;
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(3600_000, Math.round(seconds * 1000));
    const at = Date.parse(raw);
    if (Number.isFinite(at)) return Math.max(0, Math.min(3600_000, at - Date.now()));
    return null;
}

function errorCodeOf(body: unknown, fallback: string): string {
    if (isPlainObject(body) && typeof body.errorCode === 'string' && /^[A-Z0-9_]{1,80}$/.test(body.errorCode)) {
        return body.errorCode;
    }
    return fallback;
}

/**
 * 创建发布绑定协议客户端。
 *
 * 认证使用插件服务凭据（请求头 `X-Resource-Download-Import-Token`），
 * 凭据只在此处读取一次并放入请求头，不进入日志、错误消息与返回对象。
 */
export function createHaloPublicationClient(options: HaloPublicationClientOptions): HaloPublicationClient {
    if (!options || typeof options.readToken !== 'function') {
        throw new HaloPublicationClientError('HALO_INVALID_CONFIGURATION', 'INVALID_CONFIGURATION', 0, 'rejected');
    }
    const endpoint = publicationEndpoint(options.origin, options.allowLoopbackHttp === true);
    const timeoutMs = options.timeoutMs ?? 10_000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
        throw new HaloPublicationClientError('HALO_INVALID_CONFIGURATION', 'INVALID_CONFIGURATION', 0, 'rejected');
    }
    const maxResponseBytes = options.maxResponseBytes ?? 131_072;
    if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1024 || maxResponseBytes > 4_194_304) {
        throw new HaloPublicationClientError('HALO_INVALID_CONFIGURATION', 'INVALID_CONFIGURATION', 0, 'rejected');
    }
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
        throw new HaloPublicationClientError('HALO_INVALID_CONFIGURATION', 'INVALID_CONFIGURATION', 0, 'rejected');
    }
    const base = `${endpoint.origin}${HALO_PUBLICATION_BASE_PATH}`;

    function readToken(): string {
        let token: string;
        try {
            token = options.readToken();
        } catch {
            throw new HaloPublicationClientError('HALO_TOKEN_UNAVAILABLE', 'TOKEN_UNAVAILABLE', 0, 'temporary', true);
        }
        if (typeof token !== 'string' || !/^[\x21-\x7e]+$/.test(token)) {
            throw new HaloPublicationClientError('HALO_INVALID_CONFIGURATION', 'INVALID_CONFIGURATION', 0, 'rejected');
        }
        return token;
    }

    /**
     * 读取站点平台令牌（PAT）。
     *
     * 未配置读取函数时返回 null（不发送 `Authorization` 头）；
     * 配置了但取不到值时按不可用失败：缺证据不能当好证据，
     * 静默不带头只会让请求被 302 到登录页，表现为「远端没反应」。
     */
    function readPlatformToken(): string | null {
        if (typeof options.readPlatformToken !== 'function') return null;
        let token: string;
        try {
            token = options.readPlatformToken();
        } catch {
            throw new HaloPublicationClientError('HALO_TOKEN_UNAVAILABLE', 'TOKEN_UNAVAILABLE', 0, 'temporary', true);
        }
        if (typeof token !== 'string' || !/^[\x21-\x7e]+$/.test(token)) {
            throw new HaloPublicationClientError('HALO_INVALID_CONFIGURATION', 'INVALID_CONFIGURATION', 0, 'rejected');
        }
        return token;
    }

    async function readBoundedJson(response: Response): Promise<unknown> {
        const invalid = new HaloPublicationClientError('HALO_INVALID_RESPONSE', 'INVALID_RESPONSE', response.status, 'unknown');
        const contentType = response.headers.get('content-type') ?? '';
        if (!/^application\/json(?:;|$)/i.test(contentType)) throw invalid;
        if (!response.body) throw invalid;
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
            while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                size += value.length;
                if (size > maxResponseBytes) throw invalid;
                chunks.push(value);
            }
        } finally {
            reader.releaseLock();
        }
        try {
            return JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
            throw invalid;
        }
    }

    async function send(
        method: 'GET' | 'POST',
        path: string,
        context: 'command' | 'read',
        init: { body?: unknown; headers?: Record<string, string> } = {},
    ): Promise<{ status: number; json: unknown }> {
        const token = readToken();
        const platformToken = readPlatformToken();
        const signal = AbortSignal.timeout(timeoutMs);
        const headers: Record<string, string> = {
            Accept: 'application/json',
            'X-Resource-Download-Import-Token': token,
            ...(platformToken ? { Authorization: `Bearer ${platformToken}` } : {}),
            ...(init.headers ?? {}),
        };
        let body: string | undefined;
        if (init.body !== undefined) {
            headers['Content-Type'] = 'application/json';
            body = JSON.stringify(init.body);
        }
        let response: Response;
        try {
            response = await fetchImpl(new URL(`${base}${path}`), {
                method,
                redirect: 'manual',
                signal,
                headers,
                ...(body === undefined ? {} : { body }),
            });
        } catch {
            throw new HaloPublicationClientError(
                signal.aborted ? 'HALO_TIMEOUT' : 'HALO_TRANSPORT_ERROR', signal.aborted ? 'TIMEOUT' : 'TRANSPORT_ERROR',
                0, 'unknown');
        }
        if (response.status >= 300 && response.status < 400) {
            await response.body?.cancel().catch(() => undefined);
            // Halo 鉴权层把未认证请求重定向到登录页：这不是「远端拒绝写入」，
            // 而是「请求没带上平台身份」。必须单独报错，否则会被当成明确未受理而终止意图，
            // 现场只看到事件失败却查不到根因。
            const location = response.headers.get('location') ?? '';
            if (/login|authentication_required/i.test(location)) {
                throw new HaloPublicationClientError('HALO_AUTH_REQUIRED', 'AUTH_REQUIRED', response.status, 'rejected');
            }
            throw new HaloPublicationClientError('HALO_REDIRECT_REFUSED', 'REDIRECT_REFUSED', response.status, 'rejected');
        }
        if (response.status < 200 || response.status >= 300) {
            let payload: unknown = null;
            try {
                payload = await readBoundedJson(response);
            } catch {
                payload = null;
            }
            const classification = classifyPublicationStatus(response.status, context);
            const fallback = context === 'command'
                ? (response.status === 409 ? 'REVISION_DIGEST_CONFLICT' : 'INVALID_REQUEST')
                : 'REQUEST_FAILED';
            const code = errorCodeOf(payload, fallback);
            const retryAfter = classification.kind === 'temporary' ? retryAfterMsOf(response.headers) : null;
            throw new HaloPublicationClientError(
                `HALO_PUBLICATION_REQUEST_FAILED:${code}`,
                code,
                response.status,
                classification.kind,
                classification.retryable,
                retryAfter);
        }
        return { status: response.status, json: await readBoundedJson(response) };
    }

    return {
        origin: endpoint.origin,

        async getCapabilities(input = {}) {
            const siteKey = typeof input.siteKey === 'string' && input.siteKey.trim() ? input.siteKey.trim() : null;
            const query = siteKey ? `?siteKey=${encodeURIComponent(siteKey)}` : '';
            const result = await send('GET', `/publication-capabilities${query}`, 'read');
            return parseCapabilities(result.json);
        },

        async submitCommand(input) {
            const body = buildCommandRequestBody(input.payload, { payloadDigest: input.payloadDigest ?? null });
            const requestId = typeof input.requestId === 'string' && input.requestId
                ? input.requestId
                : randomUUID();
            const idempotencyKey = typeof input.idempotencyKey === 'string' && input.idempotencyKey
                ? input.idempotencyKey
                : `halo:${body.siteKey}:${body.bindingId}:${body.publishRevision}:${body.operation}`;
            if (!/^[\x21-\x7e]{1,500}$/.test(idempotencyKey) || !/^[0-9a-f-]{36}$/i.test(requestId)) {
                throw new HaloPublicationClientError('HALO_INVALID_PAYLOAD', 'INVALID_PAYLOAD', 0, 'rejected');
            }
            // 显式恢复必须带一次性恢复凭据：普通更新、旧任务与分享恢复都不能替代显式恢复（发布契约 §4）。
            if (body.operation === 'RESTORE') {
                body.restoreCredential = computeRestoreCredential({
                    serviceCredential: readToken(),
                    siteKey: body.siteKey,
                    bindingId: body.bindingId,
                    manualLockVersion: body.manualLockVersion,
                    publishRevision: body.publishRevision,
                });
            }
            const result = await send('POST', `/publication-bindings/${encodeURIComponent(body.bindingId)}/commands`, 'command', {
                body,
                headers: { 'Idempotency-Key': idempotencyKey, 'X-Request-Id': requestId },
            });
            return parseCommandResponse(result.json, result.status);
        },

        async getBinding(bindingId) {
            if (typeof bindingId !== 'string' || !bindingId.trim()) {
                throw new HaloPublicationClientError('HALO_INVALID_PAYLOAD', 'INVALID_PAYLOAD', 0, 'rejected');
            }
            const result = await send('GET', `/publication-bindings/${encodeURIComponent(bindingId)}`, 'read');
            return parseBindingView(result.json);
        },

        async getCommand(bindingId, publishRevision) {
            if (typeof bindingId !== 'string' || !bindingId.trim()) {
                throw new HaloPublicationClientError('HALO_INVALID_PAYLOAD', 'INVALID_PAYLOAD', 0, 'rejected');
            }
            const revision = String(publishRevision);
            if (!/^\d{1,19}$/.test(revision)) {
                throw new HaloPublicationClientError('HALO_INVALID_PAYLOAD', 'INVALID_PAYLOAD', 0, 'rejected');
            }
            const result = await send(
                'GET', `/publication-bindings/${encodeURIComponent(bindingId)}/commands/${revision}`, 'read');
            return parseCommandView(result.json);
        },
    };
}

/** 便捷导出：命令体摘要（与 Outbox 快照共用同一实现，保证双方摘要一致）。 */
export { computePayloadDigest };
