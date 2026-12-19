import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { transaction } from '../../db/transaction.js';
import { captureAndEvaluate } from './automationCases.js';
import { invalidateStaleDistributionOutputs } from './distributionEligibility.js';

/**
 * M1 采集侧原始修订服务。
 *
 * 对应[采集契约](../../../../docs/resource-m1-ingest-contract.md) §2.1 摘要与重放、
 * §3 事务A 收件和游标、§4.1 领取、§4.2 提交判定。
 *
 * 约束：
 * - 本模块不做网络访问，不调用模型、网盘或 Halo；
 * - 所有租约与时限判定使用数据库时钟 now()，不使用应用时钟；
 * - 受限字段（提取码、访问码、分享地址等）只参与摘要计算，不进入日志与回执。
 */

export class RawRevisionServiceError extends Error {
    constructor(message: string, readonly statusCode = 409, readonly code = 'INVALID_REQUEST') {
        super(message);
        this.name = 'RawRevisionServiceError';
    }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEFAULT_LEASE_MS = 60_000;
const DEFAULT_CLAIM_LIMIT = 10;

/** 可传入的数据库句柄：连接池（内部自开事务）或事务客户端（调用方持有事务）。 */
export type RawRevisionDb = Pool | PoolClient;

function runner(db: RawRevisionDb): PoolClient {
    return db as PoolClient;
}

function isPool(db: RawRevisionDb): db is Pool {
    // pg 的 PoolClient 也有 connect()，只能用 release() 区分：事务客户端有 release()，连接池没有。
    const candidate = db as unknown as { connect?: unknown; release?: unknown };
    return typeof candidate.connect === 'function' && typeof candidate.release !== 'function';
}

/** 传入连接池时由本函数开启事务；传入客户端时调用方持有事务，异常由调用方回滚。 */
async function withTransaction<Result>(db: RawRevisionDb, operation: (client: PoolClient) => Promise<Result>): Promise<Result> {
    if (isPool(db)) return transaction(db, operation);
    return operation(db);
}

function requiredText(value: unknown, field: string, maxLength = 2_000): string {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
        throw new RawRevisionServiceError(`${field} 无效`, 400, 'INVALID_INPUT');
    }
    return value.trim();
}

function optionalText(value: unknown, field: string, maxLength = 2_000): string | null {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string' || value.length > maxLength) {
        throw new RawRevisionServiceError(`${field} 无效`, 400, 'INVALID_INPUT');
    }
    return value;
}

/**
 * 数据库字段范围守卫。
 *
 * 候选表的 release_year 是 integer、confidence 是 numeric(5,4)，
 * 越界值直接写库会让 PostgreSQL 抛 22003，整条解析任务失败。
 * 来源载荷里的年份与置信度属于不可信输入，越界一律按缺失处理，
 * 不允许单条脏数据打挂整条采集→解析→候选链路。
 */
const INT32_MIN = -2_147_483_648;
const INT32_MAX = 2_147_483_647;
const NUMERIC_5_4_MAX = 9_999.9999;

function int4OrNull(value: unknown): number | null {
    if (typeof value !== 'number' || !Number.isInteger(value)) return null;
    return value >= INT32_MIN && value <= INT32_MAX ? value : null;
}

function numeric54OrNull(value: unknown): number | null {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    return Math.abs(value) <= NUMERIC_5_4_MAX ? value : null;
}

function requiredUuid(value: unknown, field: string): string {
    const text = requiredText(value, field, 64);
    if (!UUID_PATTERN.test(text)) throw new RawRevisionServiceError(`${field} 无效`, 400, 'INVALID_INPUT');
    return text.toLowerCase();
}

function optionalUuid(value: unknown, field: string): string | null {
    if (value === undefined || value === null || value === '') return null;
    return requiredUuid(value, field);
}

function requiredPositiveInteger(value: unknown, field: string): number {
    if (!Number.isSafeInteger(value) || (value as number) < 1) {
        throw new RawRevisionServiceError(`${field} 无效`, 400, 'INVALID_INPUT');
    }
    return value as number;
}

function requiredNonNegativeInteger(value: unknown, field: string): number {
    if (!Number.isSafeInteger(value) || (value as number) < 0) {
        throw new RawRevisionServiceError(`${field} 无效`, 400, 'INVALID_INPUT');
    }
    return value as number;
}

// ---------------------------------------------------------------------------
// 纯逻辑：规范化、摘要与判序
// ---------------------------------------------------------------------------

/** 统一换行：CRLF / CR → LF。 */
function normalizeNewlines(value: string): string {
    return value.replace(/\r\n?/g, '\n');
}

function canonicalValue(value: unknown): unknown {
    if (value === null) return null;
    if (Array.isArray(value)) {
        const items: unknown[] = [];
        for (const item of value) {
            const canonical = canonicalValue(item);
            if (canonical === undefined) continue;
            items.push(canonical);
        }
        return items;
    }
    if (typeof value === 'object') {
        const source = value as Record<string, unknown>;
        const result: Record<string, unknown> = {};
        // 对象键按 UTF-16 码元升序排列，保证与写入顺序无关。
        for (const key of Object.keys(source).sort()) {
            const canonical = canonicalValue(source[key]);
            if (canonical === undefined) continue;
            result[key] = canonical;
        }
        return result;
    }
    if (typeof value === 'string') return normalizeNewlines(value);
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'boolean') return value;
    // undefined、函数、符号不参与规范化内容。
    return undefined;
}

/**
 * 确定性 JSON 编码：UTF-8、CRLF/CR → LF、对象键排序、数组顺序保留、undefined 丢弃。
 * 抓取时钟、会话、临时签名、游标与重试次数不得放入被哈希的值。
 */
export function canonicalizeJson(value: unknown): string {
    const canonical = canonicalValue(value);
    return JSON.stringify(canonical === undefined ? null : canonical) ?? 'null';
}

export interface RawContentInput {
    contentType?: string | null;
    title?: string | null;
    body?: string | null;
    payload?: unknown;
    mediaRefs?: unknown;
}

/** 对 {contentType,title,body,payload,mediaRefs} 的规范化字节计算内容摘要。 */
export function hashRawContent(content: RawContentInput): string {
    const canonical = canonicalizeJson({
        body: content.body ?? null,
        contentType: content.contentType ?? null,
        mediaRefs: content.mediaRefs ?? null,
        payload: content.payload ?? null,
        title: content.title ?? null,
    });
    return `sha256:${createHash('sha256').update(canonical, 'utf8').digest('hex')}`;
}

export type ObservationDigestAlgorithm = 'obs-v1' | 'obs-v1-hmac';

export interface ObservationDigestKey {
    /** 服务端密钥，只用于计算摘要，不写入数据库、不进入日志。 */
    key: string;
    /** 密钥版本，便于轮换时按旧版本对比后迁移。 */
    keyVersion: string;
}

export interface ObservationDigestInput {
    contentHash: string;
    /** 稳定的附件身份（媒体组键、成员键、顺序等）。 */
    attachmentIdentity?: unknown;
    /** 受限字段变化标识（如访问码、提取码）；只用于计算变化标记。 */
    restrictedFields?: Record<string, string | null | undefined> | null;
    /** 服务端带密钥摘要模式；低熵受限字段必须使用该模式。 */
    key?: ObservationDigestKey | null;
}

export interface ObservationDigest {
    digest: string;
    algorithm: ObservationDigestAlgorithm;
    keyVersion: string;
}

function normalizeRestrictedFields(
    fields: Record<string, string | null | undefined> | null | undefined,
): Record<string, unknown> | null {
    if (!fields || typeof fields !== 'object') return null;
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(fields).sort()) {
        const value = fields[key];
        if (value === undefined || value === null || value === '') continue;
        result[key] = typeof value === 'string' ? normalizeNewlines(value) : String(value);
    }
    return Object.keys(result).length ? result : null;
}

function restrictedMarker(restricted: Record<string, unknown>, key: ObservationDigestKey | null): string {
    const canonical = canonicalizeJson(restricted);
    if (key) return createHmac('sha256', key.key).update(canonical, 'utf8').digest('hex');
    return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * 观察摘要：覆盖内容摘要、稳定附件身份与受限字段变化标识。
 * 带密钥模式（obs-v1-hmac）下低熵受限值不会留下可枚举的明文摘要。
 */
export function computeObservationDigest(input: ObservationDigestInput): ObservationDigest {
    const contentHash = requiredText(input.contentHash, '内容摘要', 200);
    const key = input.key && input.key.key ? input.key : null;
    if (key && !key.keyVersion.trim()) {
        throw new RawRevisionServiceError('带密钥摘要必须标明密钥版本', 400, 'INVALID_INPUT');
    }
    const restricted = normalizeRestrictedFields(input.restrictedFields);
    const payload = canonicalizeJson({
        attachmentIdentity: input.attachmentIdentity ?? null,
        contentHash,
        restrictedMarker: restricted ? restrictedMarker(restricted, key) : null,
    });
    const hex = key
        ? createHmac('sha256', key.key).update(payload, 'utf8').digest('hex')
        : createHash('sha256').update(payload, 'utf8').digest('hex');
    return {
        digest: `sha256:${hex}`,
        algorithm: key ? 'obs-v1-hmac' : 'obs-v1',
        keyVersion: key ? key.keyVersion.trim() : 'plain',
    };
}

export interface ComparableSourceOrder {
    /** sequence：适配器提供的单调编辑序号；timestamp：可比较时间戳（epoch 毫秒）。 */
    kind: 'sequence' | 'timestamp';
    value: number;
}

function sequenceValue(value: unknown): number | null {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'bigint') {
        const parsed = Number(value);
        return Number.isSafeInteger(parsed) ? parsed : null;
    }
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed || !/^-?\d+$/.test(trimmed)) return null;
        const parsed = Number(trimmed);
        return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
}

function timestampValue(value: unknown): number | null {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed) return null;
        const parsed = Date.parse(trimmed);
        return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
}

/**
 * 校验适配器提供的来源顺序（单调编辑序号或时间戳）。
 * 不可比较或非法时返回 null，表示该观察没有可靠顺序。
 */
export function normalizeSourceOrder(order: unknown): ComparableSourceOrder | null {
    if (order === null || order === undefined) return null;
    if (typeof order === 'number' || typeof order === 'bigint') {
        const value = sequenceValue(order);
        return value === null ? null : { kind: 'sequence', value };
    }
    if (typeof order === 'string') {
        const sequence = sequenceValue(order);
        if (sequence !== null) return { kind: 'sequence', value: sequence };
        const timestamp = timestampValue(order);
        return timestamp === null ? null : { kind: 'timestamp', value: timestamp };
    }
    if (typeof order === 'object' && !Array.isArray(order)) {
        const source = order as Record<string, unknown>;
        for (const key of ['sequence', 'editSequence', 'edit_sequence', 'revisionSequence']) {
            if (key in source) {
                const value = sequenceValue(source[key]);
                if (value !== null) return { kind: 'sequence', value };
            }
        }
        for (const key of ['editedAt', 'edited_at', 'timestamp', 'at', 'observedAt', 'observed_at']) {
            if (key in source) {
                const value = timestampValue(source[key]);
                if (value !== null) return { kind: 'timestamp', value };
            }
        }
    }
    return null;
}

/** 比较两个来源顺序；缺少任一侧或类型不同（序号 vs 时间戳）时不可比较，返回 null。 */
export function compareSourceOrders(left: ComparableSourceOrder | null, right: ComparableSourceOrder | null): number | null {
    if (!left || !right || left.kind !== right.kind) return null;
    if (left.value === right.value) return 0;
    return left.value > right.value ? 1 : -1;
}

export type RevisionOrigin = 'live' | 'legacy_baseline' | 'confirmed_correction';

export type RevisionOutcome = 'unchanged' | 'historical_only' | 'new_revision';

export type RevisionReasonCode =
    | 'UNCHANGED_OBSERVATION'
    | 'FIRST_OBSERVATION'
    | 'NEW_OBSERVATION'
    | 'CONFIRMED_CORRECTION'
    | 'SOURCE_ORDER_CONFLICT'
    | 'SOURCE_ORDER_UNAVAILABLE';

export interface RevisionDecisionInput {
    observationDigest: string;
    sourceOrder?: unknown;
    currentObservationDigest?: string | null;
    currentSourceOrder?: unknown;
    origin?: RevisionOrigin;
    /** 经确认的更正：即使顺序更旧也创建新修订。 */
    confirmedCorrection?: boolean;
    /** 无可比顺序时禁止提升（回填与历史导出只做预览）。 */
    requireComparableOrder?: boolean;
}

export interface RevisionDecision {
    outcome: RevisionOutcome;
    reasonCode: RevisionReasonCode;
    shouldEnqueueParse: boolean;
}

/**
 * 采集契约 §2.1 的纯判定：只与最新有效观察比较，先判来源顺序再比较摘要。
 * - 观察摘要相同 → unchanged，不新增修订与实时解析任务；
 * - 顺序更旧或相同但内容不同 → historical_only + SOURCE_ORDER_CONFLICT，只留历史不提升；
 * - 顺序更新或经确认的更正 → new_revision。
 */
export function decideRevisionOutcome(input: RevisionDecisionInput): RevisionDecision {
    const digest = requiredText(input.observationDigest, '观察摘要', 200);
    const origin = input.origin ?? 'live';
    const currentDigest = optionalText(input.currentObservationDigest, '当前观察摘要', 200);

    if (!currentDigest) {
        // P1-04：无可比顺序（历史补采）时，首次观察同样只留历史：
        // 不提升消息头、不排实时解析任务，避免历史补采改动正常采集的实时状态。
        if (input.requireComparableOrder) {
            return { outcome: 'historical_only', reasonCode: 'SOURCE_ORDER_UNAVAILABLE', shouldEnqueueParse: false };
        }
        return { outcome: 'new_revision', reasonCode: 'FIRST_OBSERVATION', shouldEnqueueParse: origin !== 'legacy_baseline' };
    }
    if (digest === currentDigest) {
        return { outcome: 'unchanged', reasonCode: 'UNCHANGED_OBSERVATION', shouldEnqueueParse: false };
    }
    if (input.confirmedCorrection === true) {
        return { outcome: 'new_revision', reasonCode: 'CONFIRMED_CORRECTION', shouldEnqueueParse: true };
    }
    const incoming = normalizeSourceOrder(input.sourceOrder);
    const current = normalizeSourceOrder(input.currentSourceOrder);
    if (incoming && current && incoming.kind === current.kind) {
        if (incoming.value > current.value) {
            return { outcome: 'new_revision', reasonCode: 'NEW_OBSERVATION', shouldEnqueueParse: true };
        }
        // 顺序更旧或同序异内容：只留历史观察，绝不提升为最新。
        return { outcome: 'historical_only', reasonCode: 'SOURCE_ORDER_CONFLICT', shouldEnqueueParse: false };
    }
    if (input.requireComparableOrder) {
        return { outcome: 'historical_only', reasonCode: 'SOURCE_ORDER_UNAVAILABLE', shouldEnqueueParse: false };
    }
    return { outcome: 'new_revision', reasonCode: 'NEW_OBSERVATION', shouldEnqueueParse: true };
}

export interface ParseIdempotencyKeyInput {
    sourceId: string;
    externalKey: string;
    revision: number;
    parseGeneration: number;
    parserVersion: string;
}

/** 解析请求的稳定业务幂等键：(source_id, external_key, revision, parse_generation, parser_version)。 */
export function buildParseIdempotencyKey(input: ParseIdempotencyKeyInput): string {
    const sourceId = requiredUuid(input.sourceId, '来源 ID');
    const externalKey = requiredText(input.externalKey, '外部键', 500);
    const parserVersion = requiredText(input.parserVersion, '解析器版本', 200);
    const revision = requiredPositiveInteger(input.revision, '修订号');
    const parseGeneration = requiredPositiveInteger(input.parseGeneration, '解析代次');
    return `parse:${sourceId}:${externalKey}:${revision}:${parseGeneration}:${parserVersion}`;
}

// ---------------------------------------------------------------------------
// 数据库行结构
// ---------------------------------------------------------------------------

type CollectionTaskRow = {
    id: string;
    source_id: string;
    stream_key: string;
    state: string;
    execution_generation: string | number;
    lease_token: string | null;
    lease_valid: boolean;
    stats: Record<string, unknown> | null;
};

type CursorRow = {
    source_id: string;
    stream_key: string;
    cursor: unknown;
    cursor_version: string | number;
    etag: string | null;
    last_modified: string | null;
    high_watermark: unknown;
    updated_at: Date;
};

type RawHeadRow = {
    source_id: string;
    external_key: string;
    latest_revision: number | string;
    latest_raw_revision_id: string | null;
    desired_parse_generation: string | number;
    applied_revision: number | string;
    applied_parse_generation: string | number;
    applied_job_id: string | null;
    mapping_version: string | number;
    observation_digest: string | null;
    source_order: unknown;
    revision: number | null;
};

type ParseJobRow = {
    id: string;
    source_id: string;
    raw_revision_id: string;
    external_key: string;
    parser_version: string;
    parse_generation: string | number;
    execution_generation: string | number;
    mode: string;
    request_id: string;
    requested_by: string;
    reason: string | null;
    input_fingerprint: string | null;
    state: string;
    attempts: number;
    result: Record<string, unknown> | null;
    lease_token: string | null;
    lease_expires_at: Date | null;
    lease_valid: boolean;
};

type CandidateRow = {
    id: string;
    source_id: string;
    external_key: string;
    title: string;
    description: string | null;
    resource_type: string;
    category: string | null;
    tags: unknown;
    release_year: number | null;
    resource_version: string | null;
    platform: string | null;
    cover_url: string | null;
    confidence: number | string | null;
    normalized_data: unknown;
    ingest_fingerprint: string | null;
    applied_raw_revision_id: string | null;
    applied_parse_generation: string | number | null;
    locked_fields: unknown;
    review_version: string | number | null;
};

// ---------------------------------------------------------------------------
// 事务A：收件、快照寻址、修订追加与游标推进
// ---------------------------------------------------------------------------

export interface IngestRawItem {
    externalKey: string;
    contentType?: string | null;
    title?: string | null;
    body?: string | null;
    payload?: unknown;
    mediaRefs?: unknown;
    /** 适配器提供的可比较来源顺序。 */
    sourceOrder?: unknown;
    /** 稳定附件身份。 */
    attachmentIdentity?: unknown;
    /** 受限字段变化标识，只参与摘要，不落库、不入日志。 */
    restrictedFields?: Record<string, string | null | undefined> | null;
    evidenceRef?: string | null;
    capturedAt?: string | null;
    parserVersion?: string | null;
    origin?: RevisionOrigin;
    confirmedCorrection?: boolean;
}

export interface IngestRawBatchParams {
    sourceId: string;
    streamKey: string;
    taskId: string;
    leaseToken: string;
    executionGeneration: number;
    /** 预期游标版本，推进时按 compare-and-set 命中。 */
    expectedCursorVersion: number;
    cursorAfter: unknown;
    items: IngestRawItem[];
    parserVersion: string;
    requestId: string;
    requestedBy?: string;
    reason?: string | null;
    digestKey?: ObservationDigestKey | null;
    /** 无可比顺序时禁止提升（回填与历史导出）。 */
    requireComparableOrder?: boolean;
}

export interface IngestRawBatchResult {
    taskId: string;
    sourceId: string;
    streamKey: string;
    itemCount: number;
    revisionsCreated: number;
    snapshotsCreated: number;
    snapshotsReused: number;
    unchanged: number;
    historicalOnly: number;
    parseJobsEnqueued: number;
    cursorVersionBefore: number;
    cursorVersionAfter: number;
    cursorBefore: unknown;
    cursorAfter: unknown;
    revisionIds: string[];
    parseJobIds: string[];
}

type PlannedItem = { item: IngestRawItem; index: number };

type BatchPlan = {
    sourceId: string;
    streamKey: string;
    taskId: string;
    leaseToken: string;
    executionGeneration: number;
    expectedCursorVersion: number;
    cursorAfter: unknown;
    parserVersion: string;
    requestId: string;
    requestedBy: string;
    reason: string | null;
    digestKey: ObservationDigestKey | null;
    requireComparableOrder: boolean;
    items: PlannedItem[];
};

function planBatch(params: IngestRawBatchParams): BatchPlan {
    if (!params || !Array.isArray(params.items)) {
        throw new RawRevisionServiceError('批次条目无效', 400, 'INVALID_INPUT');
    }
    const plan: BatchPlan = {
        sourceId: requiredUuid(params.sourceId, '来源 ID'),
        streamKey: requiredText(params.streamKey, '流键', 500),
        taskId: requiredUuid(params.taskId, '采集任务 ID'),
        leaseToken: requiredUuid(params.leaseToken, '租约令牌'),
        executionGeneration: requiredPositiveInteger(params.executionGeneration, '执行代次'),
        expectedCursorVersion: requiredNonNegativeInteger(params.expectedCursorVersion, '游标版本'),
        cursorAfter: params.cursorAfter ?? null,
        parserVersion: requiredText(params.parserVersion, '解析器版本', 200),
        requestId: requiredUuid(params.requestId, '请求 ID'),
        requestedBy: optionalText(params.requestedBy, '操作者', 200) ?? 'ingest',
        reason: optionalText(params.reason, '理由', 500),
        digestKey: params.digestKey && params.digestKey.key
            ? { key: params.digestKey.key, keyVersion: requiredText(params.digestKey.keyVersion, '密钥版本', 100) }
            : null,
        requireComparableOrder: params.requireComparableOrder === true,
        items: params.items.map((item, index) => ({ item, index })),
    };
    for (const entry of plan.items) {
        if (!entry.item || typeof entry.item !== 'object') {
            throw new RawRevisionServiceError('批次条目无效', 400, 'INVALID_INPUT');
        }
        requiredText(entry.item.externalKey, '外部键', 500);
    }
    // 批内按稳定外部键顺序处理，同一键内按可靠来源顺序处理。
    plan.items.sort((left, right) => {
        if (left.item.externalKey !== right.item.externalKey) {
            return left.item.externalKey < right.item.externalKey ? -1 : 1;
        }
        const leftOrder = normalizeSourceOrder(left.item.sourceOrder);
        const rightOrder = normalizeSourceOrder(right.item.sourceOrder);
        if (leftOrder && rightOrder && leftOrder.kind === rightOrder.kind && leftOrder.value !== rightOrder.value) {
            return leftOrder.value - rightOrder.value;
        }
        return left.index - right.index;
    });
    return plan;
}

async function lockCollectionTask(client: PoolClient, plan: BatchPlan): Promise<CollectionTaskRow> {
    const result = await client.query<CollectionTaskRow>(
        `SELECT id, source_id, stream_key, state, execution_generation, lease_token, stats,
                (lease_expires_at IS NOT NULL AND lease_expires_at > now()) AS lease_valid
           FROM resource_collection_tasks
          WHERE id = $1::uuid AND source_id = $2::uuid
          FOR UPDATE`,
        [plan.taskId, plan.sourceId],
    );
    const task = result.rows[0];
    if (!task) throw new RawRevisionServiceError('采集任务不存在或不属于该来源', 409, 'TASK_NOT_FOUND');
    if (task.stream_key !== plan.streamKey) throw new RawRevisionServiceError('采集任务与流键不匹配', 409, 'TASK_MISMATCH');
    if (task.state !== 'running') throw new RawRevisionServiceError('采集任务不在运行状态', 409, 'TASK_NOT_RUNNING');
    if (task.lease_token !== plan.leaseToken) throw new RawRevisionServiceError('采集租约令牌不匹配', 409, 'LEASE_LOST');
    if (!task.lease_valid) throw new RawRevisionServiceError('采集租约已失效', 409, 'LEASE_LOST');
    if (Number(task.execution_generation) !== plan.executionGeneration) {
        throw new RawRevisionServiceError('采集执行代次不匹配', 409, 'STALE_EXECUTION_GENERATION');
    }
    return task;
}

async function lockCursorRow(client: PoolClient, plan: BatchPlan): Promise<CursorRow> {
    await client.query(
        `INSERT INTO resource_source_cursors (source_id, stream_key, cursor, cursor_version, updated_at)
         VALUES ($1::uuid, $2, '{}'::jsonb, 0, now())
         ON CONFLICT (source_id, stream_key) DO NOTHING`,
        [plan.sourceId, plan.streamKey],
    );
    const result = await client.query<CursorRow>(
        `SELECT source_id, stream_key, cursor, cursor_version, etag, last_modified, high_watermark, updated_at
           FROM resource_source_cursors
          WHERE source_id = $1::uuid AND stream_key = $2
          FOR UPDATE`,
        [plan.sourceId, plan.streamKey],
    );
    const cursor = result.rows[0];
    if (!cursor) throw new RawRevisionServiceError('采集游标不存在', 409, 'CURSOR_NOT_FOUND');
    if (Number(cursor.cursor_version) !== plan.expectedCursorVersion) {
        throw new RawRevisionServiceError('采集游标版本不匹配', 409, 'CURSOR_VERSION_CONFLICT');
    }
    return cursor;
}

async function lockRawHeads(client: PoolClient, plan: BatchPlan): Promise<Map<string, RawHeadRow>> {
    const keys = Array.from(new Set(plan.items.map(entry => entry.item.externalKey)));
    if (!keys.length) return new Map();
    // 首次出现的键先占位再锁定；未应用时应用序号为 0。
    await client.query(
        `INSERT INTO resource_raw_heads
            (source_id, external_key, latest_revision, applied_revision, applied_parse_generation)
         SELECT $1::uuid, key, 0, 0, 0 FROM unnest($2::text[]) AS t(key)
         ON CONFLICT (source_id, external_key) DO NOTHING`,
        [plan.sourceId, keys],
    );
    const result = await client.query<RawHeadRow>(
        `SELECT h.source_id, h.external_key, h.latest_revision, h.latest_raw_revision_id,
                h.desired_parse_generation, h.applied_revision, h.applied_parse_generation,
                h.applied_job_id, h.mapping_version,
                r.observation_digest, r.source_order, r.revision
           FROM resource_raw_heads h
           LEFT JOIN resource_raw_revisions r ON r.id = h.latest_raw_revision_id
          WHERE h.source_id = $1::uuid AND h.external_key = ANY($2::text[])
          ORDER BY h.external_key
          FOR UPDATE OF h`,
        [plan.sourceId, keys],
    );
    const heads = new Map<string, RawHeadRow>();
    for (const row of result.rows) heads.set(row.external_key, row);
    for (const key of keys) {
        if (!heads.has(key)) throw new RawRevisionServiceError('消息头锁定失败', 409, 'HEAD_CONFLICT');
    }
    return heads;
}

async function maxRevisions(client: PoolClient, plan: BatchPlan): Promise<Map<string, number>> {
    const keys = Array.from(new Set(plan.items.map(entry => entry.item.externalKey)));
    const result = new Map<string, number>();
    if (!keys.length) return result;
    const rows = await client.query<{ external_key: string; max_revision: number | null }>(
        `SELECT external_key, MAX(revision) AS max_revision
           FROM resource_raw_revisions
          WHERE source_id = $1::uuid AND external_key = ANY($2::text[])
          GROUP BY external_key`,
        [plan.sourceId, keys],
    );
    for (const row of rows.rows) result.set(row.external_key, Number(row.max_revision ?? 0));
    return result;
}

async function upsertSnapshot(
    client: PoolClient,
    item: IngestRawItem,
    contentHash: string,
): Promise<{ id: string; created: boolean }> {
    const result = await client.query<{ id: string; created: boolean }>(
        `INSERT INTO resource_raw_snapshots (content_hash, content_type, title, body, payload, media_refs)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb)
         ON CONFLICT (content_hash) DO UPDATE SET content_hash = EXCLUDED.content_hash
         RETURNING id, (xmax = 0) AS created`,
        [
            contentHash,
            optionalText(item.contentType, '内容类型', 100),
            optionalText(item.title, '标题', 2_000),
            optionalText(item.body, '正文', 200_000),
            JSON.stringify(item.payload ?? {}),
            JSON.stringify(item.mediaRefs ?? []),
        ],
    );
    return { id: result.rows[0].id, created: result.rows[0].created === true };
}

async function upsertRawProjection(
    client: PoolClient,
    plan: BatchPlan,
    item: IngestRawItem,
): Promise<string> {
    const result = await client.query<{ id: string }>(
        `INSERT INTO resource_raw_contents
            (source_id, external_key, content_type, title, body, payload, captured_at, updated_at)
         VALUES ($1::uuid, $2, $3, $4, $5, $6::jsonb, COALESCE($7::timestamptz, now()), now())
         ON CONFLICT (source_id, external_key) DO UPDATE SET
            content_type = EXCLUDED.content_type,
            title = EXCLUDED.title,
            body = EXCLUDED.body,
            payload = EXCLUDED.payload,
            captured_at = EXCLUDED.captured_at,
            updated_at = now()
         RETURNING id`,
        [
            plan.sourceId,
            item.externalKey,
            optionalText(item.contentType, '内容类型', 100),
            optionalText(item.title, '标题', 2_000),
            optionalText(item.body, '正文', 200_000),
            JSON.stringify(item.payload ?? {}),
            optionalText(item.capturedAt, '采集时间', 100),
        ],
    );
    return result.rows[0].id;
}

async function insertRevision(
    client: PoolClient,
    plan: BatchPlan,
    item: IngestRawItem,
    params: {
        rawContentId: string | null;
        revision: number;
        snapshotId: string;
        origin: RevisionOrigin;
        observationDigest: string;
    },
): Promise<string> {
    const result = await client.query<{ id: string }>(
        `INSERT INTO resource_raw_revisions
            (raw_content_id, source_id, external_key, revision, snapshot_id, origin,
             observation_digest, source_order, evidence_ref, captured_at, parser_version)
         VALUES ($1::uuid, $2::uuid, $3, $4, $5::uuid, $6, $7, $8::jsonb, $9::uuid,
                 COALESCE($10::timestamptz, now()), $11)
         RETURNING id`,
        [
            params.rawContentId,
            plan.sourceId,
            item.externalKey,
            params.revision,
            params.snapshotId,
            params.origin,
            params.observationDigest,
            item.sourceOrder === undefined || item.sourceOrder === null ? null : JSON.stringify(item.sourceOrder),
            optionalUuid(item.evidenceRef, '受限证据引用'),
            optionalText(item.capturedAt, '采集时间', 100),
            optionalText(item.parserVersion, '解析器版本', 200) ?? plan.parserVersion,
        ],
    );
    return result.rows[0].id;
}

async function enqueueParseJob(
    client: PoolClient,
    plan: BatchPlan,
    params: { rawRevisionId: string; externalKey: string; parseGeneration: number },
): Promise<string | null> {
    const result = await client.query<{ id: string }>(
        `INSERT INTO resource_parse_jobs
            (source_id, raw_revision_id, external_key, parser_version, parse_generation, execution_generation,
             mode, request_id, requested_by, reason, state, available_at, created_at, updated_at)
         VALUES ($1::uuid, $2::uuid, $3, $4, $5::bigint, 0, 'live', $6::uuid, $7, $8, 'pending', now(), now(), now())
         ON CONFLICT (raw_revision_id, parse_generation) DO NOTHING
         RETURNING id`,
        [
            plan.sourceId,
            params.rawRevisionId,
            params.externalKey,
            plan.parserVersion,
            params.parseGeneration,
            plan.requestId,
            plan.requestedBy,
            plan.reason,
        ],
    );
    return result.rows[0]?.id ?? null;
}

/** 事务A 内部：按 compare-and-set 推进游标，受影响行数不为 1 时整批回滚。 */
async function advanceCursor(
    client: PoolClient,
    plan: BatchPlan,
    expectedCursorVersion: number,
): Promise<{ cursorVersionAfter: number; cursorAfter: unknown }> {
    const result = await client.query<{ cursor_version: string | number; cursor: unknown }>(
        `UPDATE resource_source_cursors
            SET cursor = $3::jsonb, cursor_version = cursor_version + 1, updated_at = now()
          WHERE source_id = $1::uuid AND stream_key = $2 AND cursor_version = $4::bigint
          RETURNING cursor_version, cursor`,
        [plan.sourceId, plan.streamKey, JSON.stringify(plan.cursorAfter ?? {}), expectedCursorVersion],
    );
    if (result.rowCount !== 1) throw new RawRevisionServiceError('采集游标推进失败', 409, 'CURSOR_VERSION_CONFLICT');
    return {
        cursorVersionAfter: Number(result.rows[0].cursor_version),
        cursorAfter: result.rows[0].cursor,
    };
}

/**
 * 事务A：收件、判序、快照寻址、修订追加、解析任务入队与游标推进，全部在一个事务内完成。
 * 不做网络访问，不调用模型、网盘或 Halo。
 *
 * 说明：这是实时采集路径，写入 origin='live' 与 mode='live' 的解析任务。
 * 回填与历史导出缺少可靠来源顺序时，应使用预览解析路径（mode='preview'），
 * 并通过 requireComparableOrder 禁止把旧输入提升为最新。
 */
export async function ingestRawBatch(db: RawRevisionDb, params: IngestRawBatchParams): Promise<IngestRawBatchResult> {
    const plan = planBatch(params);
    return withTransaction(db, client => runIngest(client, plan));
}

async function runIngest(client: PoolClient, plan: BatchPlan): Promise<IngestRawBatchResult> {
    const task = await lockCollectionTask(client, plan);
    const cursor = await lockCursorRow(client, plan);
    const heads = await lockRawHeads(client, plan);
    const revisions = await maxRevisions(client, plan);

    const result: IngestRawBatchResult = {
        taskId: plan.taskId,
        sourceId: plan.sourceId,
        streamKey: plan.streamKey,
        itemCount: plan.items.length,
        revisionsCreated: 0,
        snapshotsCreated: 0,
        snapshotsReused: 0,
        unchanged: 0,
        historicalOnly: 0,
        parseJobsEnqueued: 0,
        cursorVersionBefore: Number(cursor.cursor_version),
        cursorVersionAfter: Number(cursor.cursor_version),
        cursorBefore: cursor.cursor,
        cursorAfter: cursor.cursor,
        revisionIds: [],
        parseJobIds: [],
    };

    for (const entry of plan.items) {
        const item = entry.item;
        const head = heads.get(item.externalKey) as RawHeadRow;
        const contentHash = hashRawContent(item);
        const observation = computeObservationDigest({
            contentHash,
            attachmentIdentity: item.attachmentIdentity ?? null,
            restrictedFields: item.restrictedFields ?? null,
            key: plan.digestKey,
        });
        const decision = decideRevisionOutcome({
            observationDigest: observation.digest,
            sourceOrder: item.sourceOrder,
            currentObservationDigest: head.observation_digest,
            currentSourceOrder: head.source_order,
            origin: item.origin ?? 'live',
            confirmedCorrection: item.confirmedCorrection === true,
            requireComparableOrder: plan.requireComparableOrder,
        });

        if (decision.outcome === 'unchanged') {
            result.unchanged += 1;
            // 重复消息只更新统计与最后观察时间，不新增修订与实时任务。
            await client.query(
                'UPDATE resource_raw_heads SET updated_at = now() WHERE source_id = $1::uuid AND external_key = $2',
                [plan.sourceId, item.externalKey],
            );
            continue;
        }

        const snapshot = await upsertSnapshot(client, item, contentHash);
        if (snapshot.created) result.snapshotsCreated += 1;
        else result.snapshotsReused += 1;

        const nextRevision = Math.max(Number(head.latest_revision ?? 0), revisions.get(item.externalKey) ?? 0) + 1;
        revisions.set(item.externalKey, nextRevision);

        if (decision.outcome === 'historical_only') {
            // 只留历史观察：不提升消息头，不排实时解析任务。
            const revisionId = await insertRevision(client, plan, item, {
                rawContentId: null,
                revision: nextRevision,
                snapshotId: snapshot.id,
                origin: item.origin ?? 'live',
                observationDigest: observation.digest,
            });
            result.historicalOnly += 1;
            result.revisionsCreated += 1;
            result.revisionIds.push(revisionId);
            continue;
        }

        const rawContentId = await upsertRawProjection(client, plan, item);
        const revisionId = await insertRevision(client, plan, item, {
            rawContentId,
            revision: nextRevision,
            snapshotId: snapshot.id,
            origin: item.origin ?? 'live',
            observationDigest: observation.digest,
        });
        result.revisionsCreated += 1;
        result.revisionIds.push(revisionId);

        const headUpdate = await client.query(
            `UPDATE resource_raw_heads
                SET latest_revision = $3, latest_raw_revision_id = $4::uuid,
                    desired_parse_generation = 1, updated_at = now()
              WHERE source_id = $1::uuid AND external_key = $2 AND latest_revision = $5`,
            [plan.sourceId, item.externalKey, nextRevision, revisionId, Number(head.latest_revision ?? 0)],
        );
        if (headUpdate.rowCount !== 1) throw new RawRevisionServiceError('消息头推进失败', 409, 'HEAD_CONFLICT');

        const jobId = decision.shouldEnqueueParse
            ? await enqueueParseJob(client, plan, {
                rawRevisionId: revisionId,
                externalKey: item.externalKey,
                parseGeneration: 1,
            })
            : null;
        if (jobId) {
            result.parseJobsEnqueued += 1;
            result.parseJobIds.push(jobId);
        }
    }

    const advanced = await advanceCursor(client, plan, plan.expectedCursorVersion);
    result.cursorVersionAfter = advanced.cursorVersionAfter;
    result.cursorAfter = advanced.cursorAfter;

    const stats = {
        ...(task.stats ?? {}),
        itemCount: result.itemCount,
        revisionsCreated: result.revisionsCreated,
        snapshotsCreated: result.snapshotsCreated,
        snapshotsReused: result.snapshotsReused,
        unchanged: result.unchanged,
        historicalOnly: result.historicalOnly,
        parseJobsEnqueued: result.parseJobsEnqueued,
    };
    await client.query(
        `UPDATE resource_collection_tasks
            SET stats = ($2::jsonb || jsonb_build_object('lastIngestAt', now())),
                cursor_before = $3::jsonb,
                cursor_after = $4::jsonb,
                cursor_version_before = $5::bigint,
                cursor_version_after = $6::bigint,
                updated_at = now()
          WHERE id = $1::uuid`,
        [
            plan.taskId,
            JSON.stringify(stats),
            JSON.stringify(result.cursorBefore ?? {}),
            JSON.stringify(result.cursorAfter ?? {}),
            result.cursorVersionBefore,
            result.cursorVersionAfter,
        ],
    );

    return result;
}

// ---------------------------------------------------------------------------
// 事务B §4.1：领取解析任务
// ---------------------------------------------------------------------------

export interface ClaimParseJobsOptions {
    limit?: number;
    /** 兼容参数；判定与租约一律使用数据库时钟 now()，该值不参与任何时限判断。 */
    now?: Date | string | null;
    leaseDurationMs?: number;
}

export interface ClaimedParseJob {
    id: string;
    sourceId: string;
    rawRevisionId: string;
    externalKey: string;
    parserVersion: string;
    parseGeneration: number;
    executionGeneration: number;
    mode: string;
    requestId: string;
    requestedBy: string;
    reason: string | null;
    inputFingerprint: string | null;
    attempts: number;
    leaseToken: string;
    leaseExpiresAt: Date | null;
}

/**
 * 事务B §4.1：使用 FOR UPDATE SKIP LOCKED 领取到期 pending/failed 任务或租约过期的 processing 任务，
 * 递增执行代次并写入新的租约令牌与截止时间。网络计算在事务外进行。
 */
export async function claimParseJobs(
    db: RawRevisionDb,
    options: ClaimParseJobsOptions = {},
): Promise<ClaimedParseJob[]> {
    const limit = options.limit === undefined ? DEFAULT_CLAIM_LIMIT : options.limit;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
        throw new RawRevisionServiceError('领取条数无效', 400, 'INVALID_INPUT');
    }
    const leaseMs = options.leaseDurationMs === undefined ? DEFAULT_LEASE_MS : options.leaseDurationMs;
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) {
        throw new RawRevisionServiceError('租约时长无效', 400, 'INVALID_INPUT');
    }
    return withTransaction(db, async client => {
        const due = await client.query<ParseJobRow>(
            `SELECT id, source_id, raw_revision_id, external_key, parser_version, parse_generation,
                    execution_generation, mode, request_id, requested_by, reason, input_fingerprint,
                    state, attempts, result, lease_token,
                    (lease_expires_at IS NOT NULL AND lease_expires_at > now()) AS lease_valid
               FROM resource_parse_jobs
              WHERE (state IN ('pending', 'failed') AND available_at <= now())
                 OR (state = 'processing' AND lease_expires_at IS NOT NULL AND lease_expires_at <= now())
              ORDER BY available_at, created_at, id
              FOR UPDATE SKIP LOCKED
              LIMIT $1`,
            [limit],
        );
        const claimed: ClaimedParseJob[] = [];
        for (const row of due.rows) {
            const leaseToken = randomUUID();
            const updated = await client.query<ParseJobRow>(
                `UPDATE resource_parse_jobs
                    SET state = 'processing',
                        attempts = attempts + 1,
                        execution_generation = execution_generation + 1,
                        lease_token = $2::uuid,
                        lease_expires_at = now() + ($3::bigint * interval '1 millisecond'),
                        updated_at = now()
                  WHERE id = $1::uuid
                  RETURNING id, source_id, raw_revision_id, external_key, parser_version, parse_generation,
                            execution_generation, mode, request_id, requested_by, reason, input_fingerprint,
                            state, attempts, result, lease_token, lease_expires_at`,
                [row.id, leaseToken, leaseMs],
            );
            const job = updated.rows[0];
            claimed.push({
                id: job.id,
                sourceId: job.source_id,
                rawRevisionId: job.raw_revision_id,
                externalKey: job.external_key,
                parserVersion: job.parser_version,
                parseGeneration: Number(job.parse_generation),
                executionGeneration: Number(job.execution_generation),
                mode: job.mode,
                requestId: job.request_id,
                requestedBy: job.requested_by,
                reason: job.reason,
                inputFingerprint: job.input_fingerprint,
                attempts: Number(job.attempts),
                leaseToken,
                leaseExpiresAt: job.lease_expires_at ?? null,
            });
        }
        return claimed;
    });
}

// ---------------------------------------------------------------------------
// 事务B §4.2：提交判定
// ---------------------------------------------------------------------------

export interface ParseOutcomePart {
    partKey: string;
    partIndex: number;
    candidateId?: string | null;
    /**
     * 候选稳定外部键。缺省时按 `${external_key}:${partIndex}` 推导，
     * 与总方案 §5.3「候选保留 telegram:{source_peer}:{message_id}:{index}」一致。
     */
    candidateExternalKey?: string | null;
    partDigest: string;
    /**
     * 解析侧的映射意图：
     * - created：片段尚未有候选，提交时在候选事务内晋升为新候选；
     * - matched：片段已有候选，按当前人工锁合并；
     * - missing / conflict / review：不自动归并，交人工确认。
     */
    mappingState: string;
    title?: string | null;
    description?: string | null;
    resourceType?: string | null;
    category?: string | null;
    tags?: string[] | null;
    releaseYear?: number | null;
    resourceVersion?: string | null;
    platform?: string | null;
    coverUrl?: string | null;
    confidence?: number | null;
    normalizedData?: Record<string, unknown> | null;
    /** 计算期间观察到的候选审核版本，用于检测计算期间的人工修改。 */
    reviewVersion?: number | null;
    /** 计算期间观察到的锁定字段。 */
    lockedFields?: string[] | null;
    /**
     * 可信 Telegram 实时采集的 A1 影子评估上下文。
     * 历史回填、人工导入与预览不得携带该上下文（契约 §4.3）。
     */
    automation?: ParseAutomationContext | null;
}

export interface ParseAutomationContext {
    /** 可信 Telegram 订阅 ID；不在可信订阅内的来源不写 A1 影子评估。 */
    subscriptionId: string;
    messageId: number;
    partIndex: number;
}

export interface ParseOutcome {
    /** 解析输出摘要；与既有收据不一致时判定为非确定性解析。 */
    outputDigest?: string | null;
    result?: Record<string, unknown> | null;
    parts?: ParseOutcomePart[];
    /** 计算期间观察到的片段映射版本。 */
    observedMappingVersion?: number | null;
    /** 计算期间观察到的候选审核版本。 */
    observedReviewVersion?: number | null;
    /** 计算期间观察到的锁定字段。 */
    observedLockedFields?: Record<string, unknown> | null;
}

export interface CommitParseOutcomeParams {
    jobId: string;
    leaseToken: string;
    executionGeneration: number;
    outcome: ParseOutcome;
}

export type CommitParseOutcomeKind =
    | 'succeeded'
    | 'preview_saved'
    | 'superseded'
    | 'already_committed'
    | 'nondeterministic';

export interface CommitParseOutcomeResult {
    jobId: string;
    outcome: CommitParseOutcomeKind;
    state: string;
    reasonCode: string | null;
    receipt: Record<string, unknown>;
    appliedRevision: number | null;
    appliedParseGeneration: number | null;
    conflicts: string[];
}

const CANDIDATE_BUSINESS_COLUMNS = [
    'title',
    'description',
    'resource_type',
    'category',
    'tags',
    'release_year',
    'resource_version',
    'platform',
    'cover_url',
    'normalized_data',
] as const;

function lockedFieldNames(value: unknown): Set<string> {
    const names = new Set<string>();
    if (Array.isArray(value)) {
        for (const item of value) {
            if (typeof item === 'string' && item.trim()) names.add(item.trim());
        }
        return names;
    }
    if (value && typeof value === 'object') {
        for (const [key, flag] of Object.entries(value as Record<string, unknown>)) {
            if (flag === false || flag === null || flag === undefined) continue;
            names.add(key);
        }
    }
    return names;
}

function sameJson(left: unknown, right: unknown): boolean {
    return canonicalizeJson(left) === canonicalizeJson(right);
}

function incomingCandidateFields(part: ParseOutcomePart): Record<string, unknown> {
    const fields: Record<string, unknown> = {};
    if (part.title !== undefined) fields.title = part.title;
    if (part.description !== undefined) fields.description = part.description;
    if (part.resourceType !== undefined) fields.resource_type = part.resourceType;
    if (part.category !== undefined) fields.category = part.category;
    if (part.tags !== undefined) fields.tags = part.tags;
    if (part.releaseYear !== undefined) fields.release_year = int4OrNull(part.releaseYear);
    if (part.resourceVersion !== undefined) fields.resource_version = part.resourceVersion;
    if (part.platform !== undefined) fields.platform = part.platform;
    if (part.coverUrl !== undefined) fields.cover_url = part.coverUrl;
    if (part.normalizedData !== undefined) fields.normalized_data = part.normalizedData;
    return fields;
}

/** 按当前人工锁重新合并：锁定字段保留人工值，未锁定字段取来源新值。 */
function mergeCandidateFields(current: CandidateRow, part: ParseOutcomePart): Record<string, unknown> {
    const locked = lockedFieldNames(current.locked_fields);
    const merged: Record<string, unknown> = {
        title: current.title,
        description: current.description,
        resource_type: current.resource_type,
        category: current.category,
        tags: current.tags,
        release_year: current.release_year,
        resource_version: current.resource_version,
        platform: current.platform,
        cover_url: current.cover_url,
        normalized_data: current.normalized_data,
    };
    for (const [column, value] of Object.entries(incomingCandidateFields(part))) {
        if (locked.has(column)) continue;
        merged[column] = value;
    }
    return merged;
}

function candidateFingerprint(fields: Record<string, unknown>): string {
    const business: Record<string, unknown> = {};
    for (const column of CANDIDATE_BUSINESS_COLUMNS) business[column] = fields[column] ?? null;
    return `sha256:${createHash('sha256').update(canonicalizeJson(business), 'utf8').digest('hex')}`;
}

/**
 * 候选内容变化时使既有资产与待执行计划失效。
 * 与旧采集路径（resourceService.createResourceCandidate）保持同一语义：
 * 旧批准不再授权新交付，资产集不再是当前版本，待执行计划取消。
 */
async function invalidateCandidateOutputs(client: PoolClient, candidateId: string): Promise<void> {
    await client.query(
        `UPDATE resource_asset_sets SET is_current = false, updated_at = now()
          WHERE candidate_id = $1 AND is_current`, [candidateId]);
    await invalidateStaleDistributionOutputs(client, candidateId);
}

/**
 * 候选晋升：在候选提交事务内为「解析判定为新建」的片段建立候选。
 *
 * 候选外部键缺省按 `${external_key}:${partIndex}` 推导，与总方案 §5.3 一致；
 * 已存在同键候选时按业务指纹比较：指纹不同才覆盖并回到待审核，指纹相同只推进应用水位。
 */
async function promoteCandidate(
    client: PoolClient,
    params: {
        job: ParseJobRow;
        part: ParseOutcomePart;
        partKey: string;
        rawContentId: string | null;
        parseGeneration: number;
    },
): Promise<{ candidateId: string; created: boolean; changed: boolean }> {
    const { job, part, parseGeneration } = params;
    const candidateExternalKey = (part.candidateExternalKey ?? `${job.external_key}:${part.partIndex}`).trim();
    if (!candidateExternalKey) throw new RawRevisionServiceError('候选外部键无效', 400, 'INVALID_INPUT');

    const title = requiredText(part.title, '候选标题', 500);
    const resourceType = optionalText(part.resourceType, '资源类型', 100) ?? 'generic';
    const fields: Record<string, unknown> = {
        title,
        description: optionalText(part.description, '候选简介', 2_000_000),
        resource_type: resourceType,
        category: optionalText(part.category, '分类', 200),
        tags: Array.isArray(part.tags) ? part.tags : [],
        release_year: int4OrNull(part.releaseYear),
        resource_version: optionalText(part.resourceVersion, '版本', 200),
        platform: optionalText(part.platform, '平台', 200),
        cover_url: optionalText(part.coverUrl, '封面地址', 2_000),
        normalized_data: part.normalizedData ?? {},
    };
    const fingerprint = candidateFingerprint(fields);

    const inserted = await client.query<{ id: string; created: boolean }>(
        `INSERT INTO resource_candidates
            (source_id, raw_content_id, external_key, title, description, resource_type, category, tags,
             release_year, resource_version, platform, cover_url, confidence, normalized_data, ingest_fingerprint,
             status, applied_raw_revision_id, applied_parse_generation, updated_at)
         VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13, $14::jsonb, $15,
                 'reviewing', $16::uuid, $17::bigint, now())
         ON CONFLICT (source_id, external_key) DO UPDATE SET
            raw_content_id = EXCLUDED.raw_content_id,
            title = EXCLUDED.title,
            description = EXCLUDED.description,
            resource_type = EXCLUDED.resource_type,
            category = EXCLUDED.category,
            tags = EXCLUDED.tags,
            release_year = EXCLUDED.release_year,
            resource_version = EXCLUDED.resource_version,
            platform = EXCLUDED.platform,
            cover_url = EXCLUDED.cover_url,
            confidence = EXCLUDED.confidence,
            normalized_data = EXCLUDED.normalized_data,
            ingest_fingerprint = EXCLUDED.ingest_fingerprint,
            status = 'reviewing',
            reviewed_at = NULL,
            applied_raw_revision_id = EXCLUDED.applied_raw_revision_id,
            applied_parse_generation = EXCLUDED.applied_parse_generation,
            updated_at = now()
           WHERE resource_candidates.ingest_fingerprint IS DISTINCT FROM EXCLUDED.ingest_fingerprint
         RETURNING id, (xmax = 0) AS created`,
        [
            job.source_id,
            params.rawContentId,
            candidateExternalKey,
            fields.title,
            fields.description,
            fields.resource_type,
            fields.category,
            JSON.stringify(fields.tags),
            fields.release_year,
            fields.resource_version,
            fields.platform,
            fields.cover_url,
            numeric54OrNull(part.confidence),
            JSON.stringify(fields.normalized_data),
            fingerprint,
            job.raw_revision_id,
            parseGeneration,
        ],
    );
    const row = inserted.rows[0];
    if (row) {
        if (row.created === true) return { candidateId: row.id, created: true, changed: false };
        // 同键候选此前存在且内容确实变化：旧批准不再授权新交付。
        await invalidateCandidateOutputs(client, row.id);
        return { candidateId: row.id, created: false, changed: true };
    }
    // 指纹相同（并发重解析或重复提交）：只推进应用水位，不重置审核。
    const existing = await client.query<{ id: string }>(
        `UPDATE resource_candidates
            SET applied_raw_revision_id = $2::uuid, applied_parse_generation = $3::bigint, updated_at = now()
          WHERE source_id = $1::uuid AND external_key = $4
          RETURNING id`,
        [job.source_id, job.raw_revision_id, parseGeneration, candidateExternalKey],
    );
    const found = existing.rows[0];
    if (!found) throw new RawRevisionServiceError('候选晋升失败', 409, 'CANDIDATE_CONFLICT');
    return { candidateId: found.id, created: false, changed: false };
}

/**
 * 事务B §4.2 提交判定，严格按契约顺序执行：
 * 1 租约/代次/状态/期限不匹配 → LEASE_LOST；
 * 2 preview → 只保存预览结果，不推进实时水位；
 * 3 输入修订过期或代次落后 → superseded；
 * 4 同修订同代次已提交 → 返回原收据，输出摘要不同则 NONDETERMINISTIC_PARSE；
 * 5 审核版本/锁/映射版本变化 → 按当前锁重新合并或记录冲突并保留人工内容；
 * 6 其余 → 应用片段并以条件更新推进应用水位。
 */
export async function commitParseOutcome(
    db: RawRevisionDb,
    params: CommitParseOutcomeParams,
): Promise<CommitParseOutcomeResult> {
    const jobId = requiredUuid(params.jobId, '解析任务 ID');
    const leaseToken = requiredUuid(params.leaseToken, '租约令牌');
    const executionGeneration = requiredPositiveInteger(params.executionGeneration, '执行代次');
    const outcome = params.outcome ?? {};
    return withTransaction(db, client => runCommit(client, { jobId, leaseToken, executionGeneration, outcome }));
}

async function runCommit(
    client: PoolClient,
    params: { jobId: string; leaseToken: string; executionGeneration: number; outcome: ParseOutcome },
): Promise<CommitParseOutcomeResult> {
    // 先无锁读取任务以定位消息头，锁顺序固定为：消息头 → 任务 → 片段映射 → 候选 UUID。
    const peek = await client.query<{ source_id: string; external_key: string }>(
        'SELECT source_id, external_key FROM resource_parse_jobs WHERE id = $1::uuid',
        [params.jobId],
    );
    const peeked = peek.rows[0];
    if (!peeked) throw new RawRevisionServiceError('解析任务不存在', 404, 'JOB_NOT_FOUND');

    const headResult = await client.query<RawHeadRow>(
        `SELECT h.source_id, h.external_key, h.latest_revision, h.latest_raw_revision_id,
                h.desired_parse_generation, h.applied_revision, h.applied_parse_generation,
                h.applied_job_id, h.mapping_version,
                r.observation_digest, r.source_order, r.revision
           FROM resource_raw_heads h
           LEFT JOIN resource_raw_revisions r ON r.id = h.latest_raw_revision_id
          WHERE h.source_id = $1::uuid AND h.external_key = $2
          FOR UPDATE OF h`,
        [peeked.source_id, peeked.external_key],
    );
    const head = headResult.rows[0];

    const jobResult = await client.query<ParseJobRow>(
        `SELECT id, source_id, raw_revision_id, external_key, parser_version, parse_generation,
                execution_generation, mode, request_id, requested_by, reason, input_fingerprint,
                state, attempts, result, lease_token,
                (lease_expires_at IS NOT NULL AND lease_expires_at > now()) AS lease_valid
           FROM resource_parse_jobs
          WHERE id = $1::uuid
          FOR UPDATE`,
        [params.jobId],
    );
    const job = jobResult.rows[0];
    if (!job) throw new RawRevisionServiceError('解析任务不存在', 404, 'JOB_NOT_FOUND');

    // 1. 租约令牌、代次、状态或期限不匹配 → LEASE_LOST，不更新任何业务行。
    // 已提交（succeeded）的任务允许幂等重放：同摘要返回原收据，异摘要记非确定性解析。
    if (job.state === 'succeeded') {
        const previousDigest = job.result?.outputDigest ?? null;
        const nextDigest = params.outcome.outputDigest ?? null;
        if (previousDigest && nextDigest && previousDigest !== nextDigest) {
            await client.query(
                `UPDATE resource_parse_jobs
                    SET state = 'dead', last_error_code = 'NONDETERMINISTIC_PARSE',
                        last_error = '同一修订与代次的解析输出摘要不一致', lease_token = NULL, lease_expires_at = NULL,
                        finished_at = now(), updated_at = now()
                  WHERE id = $1::uuid`,
                [params.jobId],
            );
            return {
                jobId: params.jobId,
                outcome: 'nondeterministic',
                state: 'dead',
                reasonCode: 'NONDETERMINISTIC_PARSE',
                receipt: { previousOutputDigest: previousDigest, outputDigest: nextDigest },
                appliedRevision: head ? Number(head.applied_revision ?? 0) : null,
                appliedParseGeneration: head ? Number(head.applied_parse_generation ?? 0) : null,
                conflicts: [],
            };
        }
        return {
            jobId: params.jobId,
            outcome: 'already_committed',
            state: 'succeeded',
            reasonCode: null,
            receipt: job.result ?? {},
            appliedRevision: head ? Number(head.applied_revision ?? 0) : null,
            appliedParseGeneration: head ? Number(head.applied_parse_generation ?? 0) : null,
            conflicts: [],
        };
    }
    if (job.state !== 'processing') throw new RawRevisionServiceError('解析任务不在处理状态', 409, 'LEASE_LOST');
    if (job.lease_token !== params.leaseToken) throw new RawRevisionServiceError('解析租约令牌不匹配', 409, 'LEASE_LOST');
    if (!job.lease_valid) throw new RawRevisionServiceError('解析租约已失效', 409, 'LEASE_LOST');
    if (Number(job.execution_generation) !== params.executionGeneration) {
        throw new RawRevisionServiceError('解析执行代次不匹配', 409, 'LEASE_LOST');
    }

    const parseGeneration = Number(job.parse_generation);
    const conflicts: string[] = [];

    // 2. mode=preview → 只保存预览结果，不推进实时水位、不入队模型、不产生外部操作。
    if (job.mode === 'preview') {
        const receipt = {
            ...(params.outcome.result ?? {}),
            mode: 'preview',
            outputDigest: params.outcome.outputDigest ?? null,
        };
        await client.query(
            `UPDATE resource_parse_jobs
                SET state = 'succeeded', result = $2::jsonb, lease_token = NULL, lease_expires_at = NULL,
                    finished_at = now(), updated_at = now(), last_error_code = NULL, last_error = NULL
              WHERE id = $1::uuid`,
            [params.jobId, JSON.stringify(receipt)],
        );
        return {
            jobId: params.jobId,
            outcome: 'preview_saved',
            state: 'succeeded',
            reasonCode: null,
            receipt,
            appliedRevision: head ? Number(head.applied_revision ?? 0) : null,
            appliedParseGeneration: head ? Number(head.applied_parse_generation ?? 0) : null,
            conflicts,
        };
    }

    const revision = await client.query<{ id: string; revision: number; raw_content_id: string | null; body: string | null }>(
        `SELECT r.id, r.revision, r.raw_content_id, s.body
           FROM resource_raw_revisions r
           JOIN resource_raw_snapshots s ON s.id = r.snapshot_id
          WHERE r.id = $1::uuid`,
        [job.raw_revision_id],
    );
    const revisionRow = revision.rows[0];

    // 3. 输入修订不是当前最新修订，或代次小于当前目标代次 → superseded。
    if (head) {
        if (head.latest_raw_revision_id !== job.raw_revision_id) {
            await supersedeJob(client, params.jobId, 'STALE_REVISION', '输入修订不是当前最新修订');
            return {
                jobId: params.jobId,
                outcome: 'superseded',
                state: 'superseded',
                reasonCode: 'STALE_REVISION',
                receipt: { reasonCode: 'STALE_REVISION' },
                appliedRevision: Number(head.applied_revision ?? 0),
                appliedParseGeneration: Number(head.applied_parse_generation ?? 0),
                conflicts,
            };
        }
        if (parseGeneration < Number(head.desired_parse_generation ?? 1)) {
            await supersedeJob(client, params.jobId, 'STALE_PARSER_GENERATION', '解析代次落后于目标代次');
            return {
                jobId: params.jobId,
                outcome: 'superseded',
                state: 'superseded',
                reasonCode: 'STALE_PARSER_GENERATION',
                receipt: { reasonCode: 'STALE_PARSER_GENERATION' },
                appliedRevision: Number(head.applied_revision ?? 0),
                appliedParseGeneration: Number(head.applied_parse_generation ?? 0),
                conflicts,
            };
        }
    }

    // 4. 同一修订和代次已提交 → 返回原收据；输出摘要不同则记录 NONDETERMINISTIC_PARSE，禁止覆盖。
    if (head && revisionRow && Number(head.applied_revision ?? 0) === Number(revisionRow.revision)
        && Number(head.applied_parse_generation ?? 0) === parseGeneration) {
        const previousDigest = job.result?.outputDigest ?? null;
        const nextDigest = params.outcome.outputDigest ?? null;
        if (previousDigest && nextDigest && previousDigest !== nextDigest) {
            await client.query(
                `UPDATE resource_parse_jobs
                    SET state = 'dead', last_error_code = 'NONDETERMINISTIC_PARSE',
                        last_error = '同一修订与代次的解析输出摘要不一致', lease_token = NULL, lease_expires_at = NULL,
                        finished_at = now(), updated_at = now()
                  WHERE id = $1::uuid`,
                [params.jobId],
            );
            return {
                jobId: params.jobId,
                outcome: 'nondeterministic',
                state: 'dead',
                reasonCode: 'NONDETERMINISTIC_PARSE',
                receipt: { previousOutputDigest: previousDigest, outputDigest: nextDigest },
                appliedRevision: Number(head.applied_revision ?? 0),
                appliedParseGeneration: Number(head.applied_parse_generation ?? 0),
                conflicts,
            };
        }
        return {
            jobId: params.jobId,
            outcome: 'already_committed',
            state: job.state,
            reasonCode: null,
            receipt: job.result ?? {},
            appliedRevision: Number(head.applied_revision ?? 0),
            appliedParseGeneration: Number(head.applied_parse_generation ?? 0),
            conflicts,
        };
    }

    // 5. 审核版本、锁或片段映射在计算期间变化 → 按当前锁重新合并，或记录冲突并保留人工内容。
    const mappingChanged = params.outcome.observedMappingVersion !== undefined
        && params.outcome.observedMappingVersion !== null
        && head
        && Number(head.mapping_version ?? 0) !== Number(params.outcome.observedMappingVersion);
    if (mappingChanged) conflicts.push('MAPPING_VERSION_CHANGED');

    const parts = params.outcome.parts ?? [];
    const partReceipts: Array<Record<string, unknown>> = [];
    const changedCandidates: string[] = [];
    const createdCandidates: string[] = [];

    for (const part of parts) {
        const partKey = requiredText(part.partKey, '片段键', 500);
        const mappingState = requiredText(part.mappingState, '片段映射状态', 100);
        const isConflict = mappingState === 'conflict' || mappingState === 'review';
        let candidateId: string | null = null;
        let candidateChanged = false;
        let effectiveMappingState = mappingState;

        if (!isConflict && part.candidateId) {
            const candidateResult = await client.query<CandidateRow>(
                `SELECT id, source_id, external_key, title, description, resource_type, category, tags,
                        release_year, resource_version, platform, cover_url, confidence, normalized_data,
                        ingest_fingerprint, applied_raw_revision_id, applied_parse_generation,
                        locked_fields, review_version
                   FROM resource_candidates
                  WHERE id = $1::uuid
                  FOR UPDATE`,
                [part.candidateId],
            );
            const candidate = candidateResult.rows[0];
            if (!candidate) {
                conflicts.push('CANDIDATE_MISSING');
            } else {
                candidateId = candidate.id;
                const reviewChanged = part.reviewVersion !== undefined && part.reviewVersion !== null
                    && Number(candidate.review_version ?? 0) !== Number(part.reviewVersion);
                if (reviewChanged) conflicts.push('REVIEW_VERSION_CHANGED');
                if (part.lockedFields !== undefined
                    && !sameJson(lockedFieldNames(part.lockedFields), lockedFieldNames(candidate.locked_fields))) {
                    conflicts.push('LOCKED_FIELDS_CHANGED');
                }
                // 始终按当前锁重新合并：锁定字段保留人工值。
                const merged = mergeCandidateFields(candidate, part);
                const fingerprint = candidateFingerprint(merged);
                if (fingerprint !== candidate.ingest_fingerprint) {
                    const updated = await client.query(
                        `UPDATE resource_candidates
                            SET title = $2, description = $3, resource_type = $4, category = $5, tags = $6::jsonb,
                                release_year = $7, resource_version = $8, platform = $9, cover_url = $10,
                                confidence = $11, normalized_data = $12::jsonb, ingest_fingerprint = $13,
                                applied_raw_revision_id = $14::uuid, applied_parse_generation = $15::bigint,
                                updated_at = now()
                          WHERE id = $1::uuid`,
                        [
                            candidate.id,
                            merged.title ?? null,
                            merged.description ?? null,
                            merged.resource_type ?? candidate.resource_type,
                            merged.category ?? null,
                            JSON.stringify(merged.tags ?? []),
                            merged.release_year ?? null,
                            merged.resource_version ?? null,
                            merged.platform ?? null,
                            merged.cover_url ?? null,
                            numeric54OrNull(part.confidence) ?? candidate.confidence,
                            JSON.stringify(merged.normalized_data ?? {}),
                            fingerprint,
                            job.raw_revision_id,
                            parseGeneration,
                        ],
                    );
                    if (updated.rowCount !== 1) throw new RawRevisionServiceError('候选更新失败', 409, 'CANDIDATE_CONFLICT');
                    candidateChanged = true;
                    changedCandidates.push(candidate.id);
                    effectiveMappingState = 'updated';
                    // 业务内容变化：旧批准不再授权新交付，既有资产与待执行计划一并失效。
                    await invalidateCandidateOutputs(client, candidate.id);
                } else {
                    // 指纹相同：只推进应用水位与关联，不重置审核与下游任务。
                    await client.query(
                        `UPDATE resource_candidates
                            SET applied_raw_revision_id = $2::uuid, applied_parse_generation = $3::bigint, updated_at = now()
                          WHERE id = $1::uuid`,
                        [candidate.id, job.raw_revision_id, parseGeneration],
                    );
                    effectiveMappingState = 'unchanged';
                }
            }
        } else if (!isConflict && mappingState === 'created') {
            // 候选晋升：片段尚无候选且解析判定为新建时，在候选提交事务内建立候选。
            const promoted = await promoteCandidate(client, {
                job,
                part,
                partKey,
                rawContentId: revisionRow?.raw_content_id ?? null,
                parseGeneration,
            });
            candidateId = promoted.candidateId;
            candidateChanged = promoted.changed;
            effectiveMappingState = promoted.created ? 'created' : 'unchanged';
            if (promoted.created) createdCandidates.push(promoted.candidateId);
            if (promoted.changed) changedCandidates.push(promoted.candidateId);
        } else if (!part.candidateId) {
            conflicts.push(`PART_MAPPING_REVIEW:${partKey}`);
        }

        await client.query(
            `INSERT INTO resource_candidate_parts
                (source_id, external_key, raw_revision_id, parse_generation, part_key, part_index,
                 candidate_id, part_digest, mapping_state, created_at)
             VALUES ($1::uuid, $2, $3::uuid, $4::bigint, $5, $6, $7::uuid, $8, $9, now())
             ON CONFLICT (raw_revision_id, parse_generation, part_key) DO UPDATE SET
                part_index = EXCLUDED.part_index,
                candidate_id = EXCLUDED.candidate_id,
                part_digest = EXCLUDED.part_digest,
                mapping_state = EXCLUDED.mapping_state`,
            [
                job.source_id,
                job.external_key,
                job.raw_revision_id,
                parseGeneration,
                partKey,
                part.partIndex,
                candidateId,
                requiredText(part.partDigest, '片段摘要', 200),
                effectiveMappingState,
            ],
        );
        partReceipts.push({
            partKey,
            partIndex: part.partIndex,
            candidateId,
            mappingState: effectiveMappingState,
            changed: candidateChanged,
        });

        // 5.5 可信 Telegram 实时采集：在候选提交事务内执行 A1 影子评估。
        // 历史回填、人工导入与预览不携带 automation 上下文，因此不会伪装成实时试点。
        if (part.automation && job.mode === 'live' && candidateId) {
            await runAutomationCapture(client, {
                candidateId,
                sourceId: job.source_id,
                subscriptionId: part.automation.subscriptionId,
                messageId: part.automation.messageId,
                partIndex: part.automation.partIndex,
                parserVersion: job.parser_version,
                body: revisionRow?.body ?? null,
            });
        }
    }

    // 6. 输入可提交：以最新修订和目标代次为条件推进应用水位，命中失败整笔回滚。
    const appliedRevision = revisionRow ? Number(revisionRow.revision) : null;
    let appliedParseGeneration = parseGeneration;
    if (head) {
        const advanced = await client.query(
            `UPDATE resource_raw_heads
                SET applied_revision = $3, applied_parse_generation = $4, applied_job_id = $5::uuid, updated_at = now()
              WHERE source_id = $1::uuid AND external_key = $2
                AND latest_revision = $6 AND desired_parse_generation = $7`,
            [
                job.source_id,
                job.external_key,
                appliedRevision,
                parseGeneration,
                params.jobId,
                Number(head.latest_revision ?? 0),
                Number(head.desired_parse_generation ?? 1),
            ],
        );
        if (advanced.rowCount !== 1) throw new RawRevisionServiceError('应用水位推进失败', 409, 'HEAD_CONFLICT');
        appliedParseGeneration = parseGeneration;
    }

    // 5.5 可信 Telegram 实时采集：在候选提交事务内执行 A1 影子评估。
    // 历史回填、人工导入与预览不携带 automation 上下文，因此不会伪装成实时试点。
    const receipt = {
        ...(params.outcome.result ?? {}),
        outputDigest: params.outcome.outputDigest ?? null,
        appliedRevision,
        appliedParseGeneration,
        parts: partReceipts,
        changedCandidates,
        createdCandidates,
        conflicts,
    };
    await client.query(
        `UPDATE resource_parse_jobs
            SET state = 'succeeded', result = $2::jsonb, lease_token = NULL, lease_expires_at = NULL,
                finished_at = now(), updated_at = now(), last_error_code = NULL, last_error = NULL
          WHERE id = $1::uuid`,
        [params.jobId, JSON.stringify(receipt)],
    );

    return {
        jobId: params.jobId,
        outcome: 'succeeded',
        state: 'succeeded',
        reasonCode: null,
        receipt,
        appliedRevision,
        appliedParseGeneration,
        conflicts,
    };
}

/**
 * 可信 Telegram 实时采集的 A1 影子评估：与候选提交同事务执行。
 * 评估函数自身会校验来源是否为启用的可信订阅，不满足条件时直接跳过。
 */
async function runAutomationCapture(
    client: PoolClient,
    input: {
        candidateId: string;
        sourceId: string;
        subscriptionId: string;
        messageId: number;
        partIndex: number;
        parserVersion: string;
        body: string | null;
    },
): Promise<void> {
    const candidate = await client.query<{
        id: string;
        source_id: string;
        title: string;
        description: string | null;
        resource_type: string;
        normalized_data: Record<string, unknown> | null;
        ingest_fingerprint: string | null;
    }>(
        `SELECT id, source_id, title, description, resource_type, normalized_data, ingest_fingerprint
           FROM resource_candidates WHERE id = $1::uuid`,
        [input.candidateId],
    );
    const row = candidate.rows[0];
    if (!row || !row.ingest_fingerprint) return;
    const normalized = row.normalized_data ?? {};
    await captureAndEvaluate(client, {
        candidateId: row.id,
        sourceId: row.source_id,
        subscriptionId: input.subscriptionId,
        messageId: input.messageId,
        partIndex: input.partIndex,
        parserVersion: input.parserVersion,
        inputFingerprint: row.ingest_fingerprint,
        candidate: {
            resourceType: row.resource_type,
            title: row.title,
            description: row.description,
            sources: normalized.sources ?? [],
            body: input.body,
        },
    });
}

async function supersedeJob(client: PoolClient, jobId: string, code: string, message: string): Promise<void> {    await client.query(
        `UPDATE resource_parse_jobs
            SET state = 'superseded', last_error_code = $2, last_error = $3,
                lease_token = NULL, lease_expires_at = NULL, finished_at = now(), updated_at = now()
          WHERE id = $1::uuid`,
        [jobId, code, message],
    );
}

// ---------------------------------------------------------------------------
// 观测
// ---------------------------------------------------------------------------

export interface CursorSnapshot {
    sourceId: string;
    streamKey: string;
    cursor: unknown;
    cursorVersion: number;
    etag: string | null;
    lastModified: string | null;
    highWatermark: unknown;
    updatedAt: Date | null;
}

/** 读取来源流游标，供调度器与运维观测使用。 */
export async function readCursor(db: RawRevisionDb, sourceId: string, streamKey: string): Promise<CursorSnapshot | null> {
    const source = requiredUuid(sourceId, '来源 ID');
    const stream = requiredText(streamKey, '流键', 500);
    const result = await runner(db).query<CursorRow>(
        `SELECT source_id, stream_key, cursor, cursor_version, etag, last_modified, high_watermark, updated_at
           FROM resource_source_cursors
          WHERE source_id = $1::uuid AND stream_key = $2`,
        [source, stream],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
        sourceId: row.source_id,
        streamKey: row.stream_key,
        cursor: row.cursor,
        cursorVersion: Number(row.cursor_version),
        etag: row.etag,
        lastModified: row.last_modified,
        highWatermark: row.high_watermark,
        updatedAt: row.updated_at ?? null,
    };
}

// ---------------------------------------------------------------------------
// 解析任务失败与重试（契约 §5 retryParse）
// ---------------------------------------------------------------------------

export interface FailParseJobParams {
    jobId: string;
    leaseToken: string;
    executionGeneration: number;
    errorCode: string;
    errorMessage?: string | null;
    /** 退避秒数；默认 60 秒，超过上限的失败次数直接进入 dead。 */
    backoffSeconds?: number;
    maxAttempts?: number;
}

export interface FailParseJobResult {
    jobId: string;
    state: string;
    attempts: number;
    availableAt: Date | null;
    errorCode: string;
}

/**
 * 解析失败收口：释放租约并按尝试次数决定退避重试或进入 dead。
 * 失败永远不推进应用水位，也不改候选与审核。
 */
export async function failParseJob(db: RawRevisionDb, params: FailParseJobParams): Promise<FailParseJobResult> {
    const jobId = requiredUuid(params.jobId, '解析任务 ID');
    const leaseToken = requiredUuid(params.leaseToken, '租约令牌');
    const executionGeneration = requiredPositiveInteger(params.executionGeneration, '执行代次');
    const errorCode = requiredText(params.errorCode, '失败码', 100);
    const errorMessage = optionalText(params.errorMessage, '失败原因', 2_000);
    const maxAttempts = params.maxAttempts === undefined ? 5 : params.maxAttempts;
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
        throw new RawRevisionServiceError('最大尝试次数无效', 400, 'INVALID_INPUT');
    }
    return withTransaction(db, async client => {
        const locked = await client.query<ParseJobRow>(
            `SELECT id, source_id, raw_revision_id, external_key, parser_version, parse_generation,
                    execution_generation, mode, request_id, requested_by, reason, input_fingerprint,
                    state, attempts, result, lease_token,
                    (lease_expires_at IS NOT NULL AND lease_expires_at > now()) AS lease_valid
               FROM resource_parse_jobs WHERE id = $1::uuid FOR UPDATE`,
            [jobId],
        );
        const job = locked.rows[0];
        if (!job) throw new RawRevisionServiceError('解析任务不存在', 404, 'JOB_NOT_FOUND');
        if (job.state !== 'processing') throw new RawRevisionServiceError('解析任务不在处理状态', 409, 'LEASE_LOST');
        if (job.lease_token !== leaseToken) throw new RawRevisionServiceError('解析租约令牌不匹配', 409, 'LEASE_LOST');
        if (Number(job.execution_generation) !== executionGeneration) {
            throw new RawRevisionServiceError('解析执行代次不匹配', 409, 'LEASE_LOST');
        }
        const attempts = Number(job.attempts ?? 0);
        const dead = attempts >= maxAttempts;
        const backoff = params.backoffSeconds === undefined ? 60 : params.backoffSeconds;
        const delay = Math.min(Math.max(Number(backoff) || 0, 0), 3_600);
        const updated = await client.query<{ state: string; attempts: number; available_at: Date | null }>(
            `UPDATE resource_parse_jobs
                SET state = $3::text,
                    available_at = CASE WHEN $3::text = 'dead' THEN available_at ELSE now() + ($4::bigint * interval '1 second') END,
                    lease_token = NULL,
                    lease_expires_at = NULL,
                    last_error_code = $5::text,
                    last_error = $6::text,
                    finished_at = CASE WHEN $3::text = 'dead' THEN now() ELSE NULL END,
                    updated_at = now()
              WHERE id = $1::uuid AND lease_token = $2::uuid
              RETURNING state, attempts, available_at`,
            [jobId, leaseToken, dead ? 'dead' : 'failed', delay, errorCode, errorMessage],
        );
        const row = updated.rows[0];
        if (!row) throw new RawRevisionServiceError('解析租约已失效', 409, 'LEASE_LOST');
        return {
            jobId,
            state: row.state,
            attempts: Number(row.attempts ?? 0),
            availableAt: row.available_at ?? null,
            errorCode,
        };
    });
}

/**
 * 人工重试解析任务：只允许重试失败或已进入 dead 的任务，沿用解析代次，
 * 下一次领取才增加执行代次（契约 §5 retryParse）。
 *
 * 契约 §5 要求「修复原环境可人工重试当前任务」：退避耗尽转 dead 的任务
 * 同样可以人工重试，因此这里同时接受 failed 与 dead，并重置尝试预算，
 * 否则下一次失败会立刻再次进入 dead，人工重试将永远无法生效。
 * 自动退避领取仍然只取 pending/failed，dead 不会被自动复活。
 */
export async function retryParseJob(
    db: RawRevisionDb,
    params: { jobId: string; expectedExecutionGeneration?: number | null },
): Promise<{ jobId: string; state: string; parseGeneration: number }> {
    const jobId = requiredUuid(params.jobId, '解析任务 ID');
    return withTransaction(db, async client => {
        const locked = await client.query<ParseJobRow>(
            `SELECT id, source_id, raw_revision_id, external_key, parser_version, parse_generation,
                    execution_generation, mode, request_id, requested_by, reason, input_fingerprint,
                    state, attempts, result, lease_token,
                    (lease_expires_at IS NOT NULL AND lease_expires_at > now()) AS lease_valid
               FROM resource_parse_jobs WHERE id = $1::uuid FOR UPDATE`,
            [jobId],
        );
        const job = locked.rows[0];
        if (!job) throw new RawRevisionServiceError('解析任务不存在', 404, 'JOB_NOT_FOUND');
        if (job.state !== 'failed' && job.state !== 'dead') {
            throw new RawRevisionServiceError('只有失败或已进入 dead 的解析任务可以重试', 409, 'JOB_NOT_RETRYABLE');
        }
        if (params.expectedExecutionGeneration !== undefined && params.expectedExecutionGeneration !== null
            && Number(job.execution_generation) !== Number(params.expectedExecutionGeneration)) {
            throw new RawRevisionServiceError('解析任务代次已变化', 409, 'EXECUTION_GENERATION_CHANGED');
        }
        const updated = await client.query<{ state: string; parse_generation: string | number }>(
            `UPDATE resource_parse_jobs
                SET state = 'pending', available_at = now(), attempts = 0, lease_token = NULL, lease_expires_at = NULL,
                    last_error_code = NULL, last_error = NULL, finished_at = NULL, updated_at = now()
              WHERE id = $1::uuid AND state IN ('failed', 'dead')
              RETURNING state, parse_generation`,
            [jobId],
        );
        const row = updated.rows[0];
        if (!row) throw new RawRevisionServiceError('解析任务状态已变化', 409, 'JOB_NOT_RETRYABLE');
        return { jobId, state: row.state, parseGeneration: Number(row.parse_generation) };
    });
}
