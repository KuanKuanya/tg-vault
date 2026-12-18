import type { Pool } from 'pg';
import { pool } from '../../db/index.js';

/**
 * M2 工作台读模型：发布绑定、对账阻塞、下架工单与共用执行台账。
 *
 * 依据总方案 §15.1 M2、工作台契约 §2.1「分发与发布」与「任务与异常」、§4 异常中心、
 * 发布契约 §6（对账阻塞）与网盘契约 §2（共用外部操作）。
 *
 * 安全约束（总方案 §16.1）：普通列表与响应不返回完整分享链接、提取码或凭据；
 * 受限引用只以 `receipt_ref` / `shareRef` 形式出现，读模型统一做脱敏。
 */

type Db = Pick<Pool, 'query'>;

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** 受限字段名：出现在读模型里一律替换成占位符。 */
const RESTRICTED_KEY = /^(share_?url|extraction_?code|shareurl|share_?link|password|passwd|credential|credentials|token|api_?key|cookie|session|authorization|secret)$/i;

/** 自由文本里可能出现的网盘链接与提取码。 */
const RESTRICTED_TEXT: { pattern: RegExp; replace: (match: string, ...rest: string[]) => string }[] = [
    {
        // 完整网盘链接：整段打码。
        // 分享链接在库里的实际形态是 pan.quark.cn（见 resource_cloud_shares 的 CHECK），
        // 漏掉它会让读模型直接回显完整分享链接。
        pattern: /https?:\/\/[^\s"']*(?:pan\.baidu\.com|pan\.quark\.com|pan\.quark\.cn|yun\.baidu\.com)[^\s"']*/gi,
        replace: () => '[redacted]',
    },
    {
        // 提取码/密码：保留标签，只打码取值。
        pattern: /(提取码|密码|访问码)(\s*[:：]?\s*)[A-Za-z0-9]{4,8}/gi,
        replace: (_match, label: string, gap: string) => `${label}${gap}[redacted]`,
    },
];

/** 脱敏任意 JSON 值：受限键替换为占位符，自由文本中的链接与提取码打码。 */
export function redactReadModel(value: unknown): unknown {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') return redactText(value);
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (Array.isArray(value)) return value.map(item => redactReadModel(item));
    if (typeof value === 'object') {
        const output: Record<string, unknown> = {};
        for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
            output[key] = RESTRICTED_KEY.test(key) ? '[redacted]' : redactReadModel(item);
        }
        return output;
    }
    return null;
}

/** 脱敏自由文本。 */
export function redactText(value: string): string {
    let output = value;
    for (const rule of RESTRICTED_TEXT) output = output.replace(rule.pattern, rule.replace);
    return output;
}

function requireUuid(value: unknown, label: string): string {
    if (typeof value !== 'string' || !uuidPattern.test(value)) {
        throw new PublicationConsoleError(`${label}无效`, 400, 'INVALID_REQUEST');
    }
    return value.toLowerCase();
}

function optionalText(value: unknown): string | null {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string') throw new PublicationConsoleError('查询参数无效', 400, 'INVALID_REQUEST');
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
}

function pageArgs(limit: unknown, offset: unknown): { limit: number; offset: number } {
    const parsedLimit = limit === undefined ? 50 : Number(limit);
    const parsedOffset = offset === undefined ? 0 : Number(offset);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
        throw new PublicationConsoleError('分页参数无效', 400, 'INVALID_REQUEST');
    }
    if (!Number.isInteger(parsedOffset) || parsedOffset < 0 || parsedOffset > 1_000_000) {
        throw new PublicationConsoleError('分页参数无效', 400, 'INVALID_REQUEST');
    }
    return { limit: parsedLimit, offset: parsedOffset };
}

/** 工作台读模型错误。 */
export class PublicationConsoleError extends Error {
    constructor(message: string, readonly statusCode = 400, readonly code = 'INVALID_REQUEST') {
        super(message);
        this.name = 'PublicationConsoleError';
    }
}

/* -------------------------------------------------------------------------- */
/* 发布绑定                                                                    */
/* -------------------------------------------------------------------------- */

/** 发布绑定列表项。 */
export interface PublicationBindingListItem {
    id: string;
    siteKey: string;
    masterId: string;
    externalKey: string;
    haloName: string | null;
    resourceName: string | null;
    slug: string | null;
    canonicalUrl: string | null;
    state: string;
    publishRevision: string;
    appliedRevision: string;
    appliedDigest: string | null;
    manualLockVersion: string;
    remoteVersion: string | null;
    manualUnpublished: boolean;
    frozen: boolean;
    /** 下载组件状态；只有回读过才有结论，未知时为 null（禁止填 0 或显示正常）。 */
    downloadEnabled: boolean | null;
    openBlockCount: number;
    pendingStepCount: number;
    lastReadbackAt: string | null;
    updatedAt: string;
}

/**
 * 列出发布绑定（工作台「分发与发布」首屏）。
 *
 * 每行给出站点身份、版本水位、并发条件、人工下架与冻结状态、未决对账阻塞数和待处理步骤数；
 * 失败或未回读的下载组件显示为未知，而不是乐观地当作可用。
 */
export async function listPublicationBindings(
    filters: { siteKey?: unknown; state?: unknown; limit?: unknown; offset?: unknown },
    db: Db = pool,
): Promise<PublicationBindingListItem[]> {
    const siteKey = optionalText(filters?.siteKey);
    const state = optionalText(filters?.state);
    const { limit, offset } = pageArgs(filters?.limit, filters?.offset);
    const result = await db.query<{
        id: string;
        site_key: string;
        master_id: string;
        external_key: string;
        halo_name: string | null;
        resource_name: string | null;
        slug: string | null;
        canonical_url: string | null;
        state: string;
        publish_revision: string;
        applied_revision: string;
        applied_digest: string | null;
        manual_lock_version: string;
        remote_version: string | null;
        manual_unpublished_at: Date | null;
        frozen_at: Date | null;
        download_enabled: boolean | null;
        open_block_count: number;
        pending_step_count: number;
        last_readback_at: Date | null;
        updated_at: Date;
    }>(
        `SELECT b.id, b.site_key, b.master_id, b.external_key, b.halo_name, b.resource_name, b.slug,
                b.canonical_url, b.state, b.publish_revision, b.applied_revision, b.applied_digest,
                b.manual_lock_version, b.remote_version, b.manual_unpublished_at, b.frozen_at,
                CASE WHEN b.last_readback_result ? 'downloadEnabled'
                    THEN (b.last_readback_result ->> 'downloadEnabled')::boolean END AS download_enabled,
                (SELECT count(*)::int FROM resource_halo_reconciliation_blocks blk
                    WHERE blk.binding_id = b.id AND blk.state = 'open') AS open_block_count,
                (SELECT count(*)::int FROM resource_halo_publish_steps st
                    WHERE st.binding_id = b.id AND st.state NOT IN ('succeeded', 'skipped')) AS pending_step_count,
                b.last_readback_at, b.updated_at
         FROM resource_publication_bindings b
         WHERE ($1::text IS NULL OR b.site_key = $1) AND ($2::text IS NULL OR b.state = $2)
         ORDER BY b.updated_at DESC, b.id
         LIMIT $3 OFFSET $4`,
        [siteKey, state, limit, offset],
    );
    return result.rows.map(row => ({
        id: row.id,
        siteKey: row.site_key,
        masterId: row.master_id,
        externalKey: row.external_key,
        haloName: row.halo_name,
        resourceName: row.resource_name,
        slug: row.slug,
        canonicalUrl: row.canonical_url,
        state: row.state,
        publishRevision: row.publish_revision,
        appliedRevision: row.applied_revision,
        appliedDigest: row.applied_digest,
        manualLockVersion: row.manual_lock_version,
        remoteVersion: row.remote_version,
        manualUnpublished: Boolean(row.manual_unpublished_at),
        frozen: Boolean(row.frozen_at),
        downloadEnabled: row.download_enabled,
        openBlockCount: row.open_block_count,
        pendingStepCount: row.pending_step_count,
        lastReadbackAt: row.last_readback_at ? row.last_readback_at.toISOString() : null,
        updatedAt: row.updated_at.toISOString(),
    }));
}

/* -------------------------------------------------------------------------- */
/* 对账阻塞                                                                    */
/* -------------------------------------------------------------------------- */

/** 对账阻塞列表项。 */
export interface ReconciliationBlockListItem {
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
    createdAt: string;
    updatedAt: string;
}

/**
 * 列出对账阻塞（工作台「任务与异常」）。
 *
 * 未决阻塞排在前面并按下次核对时间排序；已解除的保留为历史，供事后核对。
 */
export async function listReconciliationBlocks(
    filters: { state?: unknown; bindingId?: unknown; limit?: unknown; offset?: unknown },
    db: Db = pool,
): Promise<ReconciliationBlockListItem[]> {
    const state = optionalText(filters?.state);
    const bindingId = filters?.bindingId === undefined || filters?.bindingId === null
        ? null
        : requireUuid(filters.bindingId, '绑定 ID');
    const { limit, offset } = pageArgs(filters?.limit, filters?.offset);
    const result = await db.query<{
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
        created_at: Date;
        updated_at: Date;
    }>(
        `SELECT id, outbox_event_id, binding_id, reason, state, next_check_at, evidence_ref,
                resolved_by, resolved_at, resolution, created_at, updated_at
         FROM resource_halo_reconciliation_blocks
         WHERE ($1::text IS NULL OR state = $1) AND ($2::uuid IS NULL OR binding_id = $2)
         ORDER BY (state = 'open') DESC, next_check_at NULLS LAST, created_at, id
         LIMIT $3 OFFSET $4`,
        [state, bindingId, limit, offset],
    );
    return result.rows.map(row => ({
        id: row.id,
        outboxEventId: row.outbox_event_id,
        bindingId: row.binding_id,
        reason: redactText(row.reason),
        state: row.state,
        nextCheckAt: row.next_check_at ? row.next_check_at.toISOString() : null,
        evidenceRef: redactReadModel(row.evidence_ref) as Record<string, unknown>,
        resolvedBy: row.resolved_by,
        resolvedAt: row.resolved_at ? row.resolved_at.toISOString() : null,
        resolution: row.resolution,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
    }));
}

/**
 * 读取单条对账阻塞。
 */
export async function getReconciliationBlock(
    blockId: unknown,
    db: Db = pool,
): Promise<ReconciliationBlockListItem> {
    const id = requireUuid(blockId, '阻塞 ID');
    const result = await db.query<{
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
        created_at: Date;
        updated_at: Date;
    }>(
        `SELECT id, outbox_event_id, binding_id, reason, state, next_check_at, evidence_ref,
                resolved_by, resolved_at, resolution, created_at, updated_at
         FROM resource_halo_reconciliation_blocks WHERE id = $1`,
        [id],
    );
    const row = result.rows[0];
    if (!row) throw new PublicationConsoleError('对账阻塞不存在', 404, 'BLOCK_NOT_FOUND');
    return {
        id: row.id,
        outboxEventId: row.outbox_event_id,
        bindingId: row.binding_id,
        reason: redactText(row.reason),
        state: row.state,
        nextCheckAt: row.next_check_at ? row.next_check_at.toISOString() : null,
        evidenceRef: redactReadModel(row.evidence_ref) as Record<string, unknown>,
        resolvedBy: row.resolved_by,
        resolvedAt: row.resolved_at ? row.resolved_at.toISOString() : null,
        resolution: row.resolution,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
    };
}

/* -------------------------------------------------------------------------- */
/* 下架工单                                                                    */
/* -------------------------------------------------------------------------- */

/** 下架工单列表项。 */
export interface TakedownRequestListItem {
    id: string;
    requestNo: string;
    origin: string;
    scopeType: string;
    scopeId: string;
    reasonCode: string;
    evidence: unknown;
    state: string;
    actions: unknown;
    assignedTo: string | null;
    deadlineAt: string | null;
    createdAt: string;
    updatedAt: string;
    resolvedAt: string | null;
}

/**
 * 列出下架工单。
 *
 * `contact_ciphertext`（联系方式密文）**绝不进入读模型**（总方案 §16.1）。
 */
export async function listTakedownRequests(
    filters: { state?: unknown; scopeType?: unknown; limit?: unknown; offset?: unknown },
    db: Db = pool,
): Promise<TakedownRequestListItem[]> {
    const state = optionalText(filters?.state);
    const scopeType = optionalText(filters?.scopeType);
    const { limit, offset } = pageArgs(filters?.limit, filters?.offset);
    const result = await db.query<{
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
    }>(
        `SELECT id, request_no, origin, scope_type, scope_id, reason_code, evidence, state, actions,
                assigned_to, deadline_at, created_at, updated_at, resolved_at
         FROM resource_takedown_requests
         WHERE ($1::text IS NULL OR state = $1) AND ($2::text IS NULL OR scope_type = $2)
         ORDER BY created_at DESC, id
         LIMIT $3 OFFSET $4`,
        [state, scopeType, limit, offset],
    );
    return result.rows.map(row => ({
        id: row.id,
        requestNo: row.request_no,
        origin: row.origin,
        scopeType: row.scope_type,
        scopeId: row.scope_id,
        reasonCode: row.reason_code,
        evidence: redactReadModel(row.evidence),
        state: row.state,
        actions: redactReadModel(row.actions),
        assignedTo: row.assigned_to,
        deadlineAt: row.deadline_at ? row.deadline_at.toISOString() : null,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
        resolvedAt: row.resolved_at ? row.resolved_at.toISOString() : null,
    }));
}

/* -------------------------------------------------------------------------- */
/* 受管字段派生                                                                */
/* -------------------------------------------------------------------------- */

/**
 * 从绑定对应的候选派生受管字段（标题、简介、分类、标签、封面）。
 *
 * 发布绑定协议只搬运受管字段，不搬运资源本体；候选是这些字段的权威来源。
 * 封面只接受绝对 HTTPS 地址：本地相对路径 Halo 无法加载。
 */
export async function deriveManagedFields(
    candidateId: string | null | undefined,
    db: Db = pool,
): Promise<Record<string, unknown>> {
    if (!candidateId) return {};
    const result = await db.query<{
        title: string | null;
        description: string | null;
        category: string | null;
        tags: unknown;
        cover_url: string | null;
    }>(
        'SELECT title, description, category, tags, cover_url FROM resource_candidates WHERE id = $1',
        [requireUuid(candidateId, '候选 ID')],
    );
    const row = result.rows[0];
    if (!row) return {};
    const fields: Record<string, unknown> = {};
    if (row.title?.trim()) fields.title = row.title.trim();
    if (row.description?.trim()) fields.description = row.description.trim();
    if (row.category?.trim()) fields.categories = [row.category.trim()];
    if (Array.isArray(row.tags)) {
        const tags = row.tags.filter((tag): tag is string => typeof tag === 'string' && !!tag.trim());
        if (tags.length) fields.tags = tags;
    }
    const cover = row.cover_url?.trim();
    if (cover && /^https:\/\//i.test(cover)) fields.cover = cover;
    return fields;
}

/* -------------------------------------------------------------------------- */
/* 共用执行台账                                                                */
/* -------------------------------------------------------------------------- */

/** 共用外部操作列表项。 */
export interface ExternalOperationListItem {
    id: string;
    operationKey: string;
    effectKey: string;
    action: string;
    owner: string;
    routeGeneration: string;
    accountId: string | null;
    targetId: string | null;
    inputDigest: string;
    decisionId: string | null;
    state: string;
    executionGeneration: string;
    providerTaskId: string | null;
    receiptRef: Record<string, unknown>;
    verifiedAt: string | null;
    lastErrorCode: string | null;
    createdAt: string;
    updatedAt: string;
}

/** 共用外部操作表行。 */
interface OperationRow {
    id: string;
    operation_key: string;
    effect_key: string;
    action: string;
    owner: string;
    route_generation: string;
    account_id: string | null;
    target_id: string | null;
    input_digest: string;
    decision_id: string | null;
    state: string;
    execution_generation: string;
    provider_task_id: string | null;
    receipt_ref: unknown;
    verified_at: Date | null;
    last_error_code: string | null;
    created_at: Date;
    updated_at: Date;
}

/** 行转列表项。 */
function toExternalOperationItem(row: OperationRow): ExternalOperationListItem {
    return {
        id: row.id,
        operationKey: row.operation_key,
        effectKey: row.effect_key,
        action: row.action,
        owner: row.owner,
        routeGeneration: row.route_generation,
        accountId: row.account_id,
        targetId: row.target_id,
        inputDigest: row.input_digest,
        decisionId: row.decision_id,
        state: row.state,
        executionGeneration: row.execution_generation,
        providerTaskId: row.provider_task_id,
        receiptRef: redactReadModel(row.receipt_ref) as Record<string, unknown>,
        verifiedAt: row.verified_at ? row.verified_at.toISOString() : null,
        lastErrorCode: row.last_error_code,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
    };
}

/**
 * 列出共用外部操作（网盘契约 §2）。
 *
 * 未决状态（reserved / sending / unknown / reconciling）排在前面：这些是「结果待核实」的事项，
 * 页面只允许核对，不允许重复提交写入。
 */
export async function listExternalOperations(
    filters: { state?: unknown; action?: unknown; targetId?: unknown; limit?: unknown; offset?: unknown },
    db: Db = pool,
): Promise<ExternalOperationListItem[]> {
    const state = optionalText(filters?.state);
    const action = optionalText(filters?.action);
    const targetId = filters?.targetId === undefined || filters?.targetId === null
        ? null
        : requireUuid(filters.targetId, '目标 ID');
    const { limit, offset } = pageArgs(filters?.limit, filters?.offset);
    const result = await db.query<OperationRow>(
        `SELECT id, operation_key, effect_key, action, owner, route_generation, account_id, target_id,
                input_digest, decision_id, state, execution_generation, provider_task_id, receipt_ref,
                verified_at, last_error_code, created_at, updated_at
         FROM resource_external_operations
         WHERE ($1::text IS NULL OR state = $1) AND ($2::text IS NULL OR action = $2)
           AND ($3::uuid IS NULL OR target_id = $3)
         ORDER BY (state IN ('reserved','sending','unknown','reconciling')) DESC, updated_at DESC, id
         LIMIT $4 OFFSET $5`,
        [state, action, targetId, limit, offset],
    );
    return result.rows.map(toExternalOperationItem);
}

/** 操作尝试记录。 */
export interface OperationAttemptView {
    id: string;
    executionGeneration: string;
    attemptNo: number;
    sourceType: string | null;
    taskId: string | null;
    requestDigest: string | null;
    responseSummary: Record<string, unknown>;
    errorCode: string | null;
    errorClass: string | null;
    remoteRef: Record<string, unknown>;
    verification: Record<string, unknown>;
    startedAt: string;
    finishedAt: string | null;
}

/** 操作详情：台账本体 + 逐次尝试。 */
export interface ExternalOperationDetail {
    operation: ExternalOperationListItem;
    attempts: OperationAttemptView[];
}

/**
 * 读取一条共用操作及其逐次尝试（网盘契约 §3.4、§3.5）。
 */
export async function getExternalOperationDetail(
    operationId: unknown,
    db: Db = pool,
): Promise<ExternalOperationDetail> {
    const id = requireUuid(operationId, '操作 ID');
    const [operationResult, attempts] = await Promise.all([
        db.query<OperationRow>(
            `SELECT id, operation_key, effect_key, action, owner, route_generation, account_id, target_id,
                    input_digest, decision_id, state, execution_generation, provider_task_id, receipt_ref,
                    verified_at, last_error_code, created_at, updated_at
             FROM resource_external_operations WHERE id = $1`,
            [id],
        ),
        db.query<{
            id: string;
            execution_generation: string;
            attempt_no: number;
            source_type: string | null;
            task_id: string | null;
            request_digest: string | null;
            response_summary: unknown;
            error_code: string | null;
            error_class: string | null;
            remote_ref: unknown;
            verification: unknown;
            started_at: Date;
            finished_at: Date | null;
        }>(
            `SELECT id, execution_generation, attempt_no, source_type, task_id, request_digest,
                    response_summary, error_code, error_class, remote_ref, verification, started_at, finished_at
             FROM resource_operation_attempts WHERE operation_id = $1
             ORDER BY execution_generation, attempt_no`,
            [id],
        ),
    ]);
    const row = operationResult.rows[0];
    if (!row) throw new PublicationConsoleError('共用操作不存在', 404, 'OPERATION_NOT_FOUND');
    return {
        operation: toExternalOperationItem(row),
        attempts: attempts.rows.map(attempt => ({
            id: attempt.id,
            executionGeneration: attempt.execution_generation,
            attemptNo: attempt.attempt_no,
            sourceType: attempt.source_type,
            taskId: attempt.task_id,
            requestDigest: attempt.request_digest,
            responseSummary: redactReadModel(attempt.response_summary) as Record<string, unknown>,
            errorCode: attempt.error_code,
            errorClass: attempt.error_class,
            remoteRef: redactReadModel(attempt.remote_ref) as Record<string, unknown>,
            verification: redactReadModel(attempt.verification) as Record<string, unknown>,
            startedAt: attempt.started_at.toISOString(),
            finishedAt: attempt.finished_at ? attempt.finished_at.toISOString() : null,
        })),
    };
}

/* -------------------------------------------------------------------------- */
/* 键空间与分步台账                                                            */
/* -------------------------------------------------------------------------- */

/** 正整数取值：用于 bigint 型的步骤 ID。 */
function optionalPositiveInt(value: unknown, label: string): string | null {
    if (value === undefined || value === null || value === '') return null;
    const parsed = typeof value === 'number' ? value : Number(String(value).trim());
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw new PublicationConsoleError(`${label}无效`, 400, 'INVALID_REQUEST');
    }
    return String(parsed);
}

/** 前缀匹配：转义 LIKE 元字符，避免用户输入的 `%` / `_` 变成通配。 */
function likePrefix(value: string): string {
    return `${value.replace(/[\\%_]/g, match => `\\${match}`)}%`;
}

/** 键空间条目。 */
export interface PublicationKeyListItem {
    siteKey: string;
    key: string;
    bindingId: string;
    role: string;
    createdAt: string;
}

/**
 * 列出站点键空间（发布契约 §1「同站点外部键、别名、文章名及资源名分别有唯一所有者」）。
 *
 * 键空间表只保存键名与角色，不含凭据；返回前仍统一脱敏，
 * 以防历史数据里混入链接或提取码形态的键。
 */
export async function listPublicationKeys(
    filters: {
        siteKey?: unknown; bindingId?: unknown; role?: unknown; key?: unknown; keyExact?: unknown;
        limit?: unknown; offset?: unknown;
    },
    db: Db = pool,
): Promise<PublicationKeyListItem[]> {
    const siteKey = optionalText(filters?.siteKey);
    const bindingId = filters?.bindingId === undefined || filters?.bindingId === null
        ? null
        : requireUuid(filters.bindingId, '绑定 ID');
    const role = optionalText(filters?.role);
    const key = optionalText(filters?.key);
    const keyExact = filters?.keyExact === true || filters?.keyExact === 'true';
    const { limit, offset } = pageArgs(filters?.limit, filters?.offset);
    const result = await db.query<{
        site_key: string;
        key: string;
        binding_id: string;
        role: string;
        created_at: Date;
    }>(
        `SELECT site_key, key, binding_id, role, created_at
         FROM resource_publication_keys
         WHERE ($1::text IS NULL OR site_key = $1)
           AND ($2::uuid IS NULL OR binding_id = $2)
           AND ($3::text IS NULL OR role = $3)
           AND ($4::text IS NULL
                OR ($5::boolean AND key = $4)
                OR (NOT $5::boolean AND key LIKE $6 ESCAPE '\\'))
         ORDER BY site_key, role, key
         LIMIT $7 OFFSET $8`,
        [siteKey, bindingId, role, key, keyExact, key ? likePrefix(key) : null, limit, offset],
    );
    return result.rows.map(row => ({
        siteKey: row.site_key,
        key: redactText(row.key),
        bindingId: row.binding_id,
        role: row.role,
        createdAt: row.created_at.toISOString(),
    }));
}

/** 分步台账条目。 */
export interface PublishStepListItem {
    id: string;
    outboxEventId: string;
    bindingId: string | null;
    step: string;
    state: string;
    attempt: number;
    requestDigest: string | null;
    remoteRef: Record<string, unknown>;
    responseSummary: Record<string, unknown>;
    lastErrorCode: string | null;
    lastError: string | null;
    updatedAt: string;
}

/**
 * 列出分步台账（发布契约 §5.2）。
 *
 * `remote_ref` / `response_summary` / `last_error` 一律脱敏后返回，
 * 不返回凭据、完整分享链接与提取码。
 */
export async function listPublishSteps(
    filters: {
        bindingId?: unknown; outboxEventId?: unknown; step?: unknown; state?: unknown;
        limit?: unknown; offset?: unknown;
    },
    db: Db = pool,
): Promise<PublishStepListItem[]> {
    const bindingId = filters?.bindingId === undefined || filters?.bindingId === null
        ? null
        : requireUuid(filters.bindingId, '绑定 ID');
    const outboxEventId = filters?.outboxEventId === undefined || filters?.outboxEventId === null
        ? null
        : requireUuid(filters.outboxEventId, '事件 ID');
    const step = optionalText(filters?.step);
    const state = optionalText(filters?.state);
    const { limit, offset } = pageArgs(filters?.limit, filters?.offset);
    const result = await db.query<{
        id: string;
        outbox_event_id: string;
        binding_id: string | null;
        step: string;
        state: string;
        attempt: number;
        request_digest: string | null;
        remote_ref: unknown;
        response_summary: unknown;
        last_error_code: string | null;
        last_error: string | null;
        updated_at: Date;
    }>(
        `SELECT id, outbox_event_id, binding_id, step, state, attempt, request_digest, remote_ref,
                response_summary, last_error_code, last_error, updated_at
         FROM resource_halo_publish_steps
         WHERE ($1::uuid IS NULL OR binding_id = $1)
           AND ($2::uuid IS NULL OR outbox_event_id = $2)
           AND ($3::text IS NULL OR step = $3)
           AND ($4::text IS NULL OR state = $4)
         ORDER BY updated_at DESC, id
         LIMIT $5 OFFSET $6`,
        [bindingId, outboxEventId, step, state, limit, offset],
    );
    return result.rows.map(row => ({
        id: row.id,
        outboxEventId: row.outbox_event_id,
        bindingId: row.binding_id,
        step: row.step,
        state: row.state,
        attempt: Number(row.attempt),
        requestDigest: row.request_digest,
        remoteRef: redactReadModel(row.remote_ref) as Record<string, unknown>,
        responseSummary: redactReadModel(row.response_summary) as Record<string, unknown>,
        lastErrorCode: row.last_error_code,
        lastError: row.last_error ? redactText(row.last_error) : null,
        updatedAt: row.updated_at.toISOString(),
    }));
}

/** 步骤尝试条目。 */
export interface PublishStepAttemptListItem {
    id: string;
    outboxEventId: string;
    stepId: string;
    executionGeneration: string;
    attempt: number;
    requestId: string;
    requestDigest: string | null;
    receiptRef: Record<string, unknown>;
    responseSummary: Record<string, unknown>;
    state: string;
    errorCode: string | null;
    startedAt: string;
    finishedAt: string | null;
}

/**
 * 列出步骤尝试流水（发布契约 §5.2「每次外部尝试追加一行」）。
 *
 * `receipt_ref` / `response_summary` 一律脱敏后返回：远端收据只保留受限引用，
 * 凭据、完整分享链接与提取码一律不得进入读模型（总方案 §16.1）。
 */
export async function listPublishStepAttempts(
    filters: { outboxEventId?: unknown; stepId?: unknown; state?: unknown; limit?: unknown; offset?: unknown },
    db: Db = pool,
): Promise<PublishStepAttemptListItem[]> {
    const outboxEventId = filters?.outboxEventId === undefined || filters?.outboxEventId === null
        ? null
        : requireUuid(filters.outboxEventId, '事件 ID');
    const stepId = optionalPositiveInt(filters?.stepId, '步骤 ID');
    const state = optionalText(filters?.state);
    const { limit, offset } = pageArgs(filters?.limit, filters?.offset);
    const result = await db.query<{
        id: string;
        outbox_event_id: string;
        step_id: string;
        execution_generation: string;
        attempt: number;
        request_id: string;
        request_digest: string | null;
        receipt_ref: unknown;
        response_summary: unknown;
        state: string;
        error_code: string | null;
        started_at: Date;
        finished_at: Date | null;
    }>(
        `SELECT id, outbox_event_id, step_id, execution_generation, attempt, request_id, request_digest,
                receipt_ref, response_summary, state, error_code, started_at, finished_at
         FROM resource_halo_publish_step_attempts
         WHERE ($1::uuid IS NULL OR outbox_event_id = $1)
           AND ($2::bigint IS NULL OR step_id = $2)
           AND ($3::text IS NULL OR state = $3)
         ORDER BY started_at DESC, id
         LIMIT $4 OFFSET $5`,
        [outboxEventId, stepId, state, limit, offset],
    );
    return result.rows.map(row => ({
        id: row.id,
        outboxEventId: row.outbox_event_id,
        stepId: row.step_id,
        executionGeneration: row.execution_generation,
        attempt: Number(row.attempt),
        requestId: row.request_id,
        requestDigest: row.request_digest,
        receiptRef: redactReadModel(row.receipt_ref) as Record<string, unknown>,
        responseSummary: redactReadModel(row.response_summary) as Record<string, unknown>,
        state: row.state,
        errorCode: row.error_code,
        startedAt: row.started_at.toISOString(),
        finishedAt: row.finished_at ? row.finished_at.toISOString() : null,
    }));
}

