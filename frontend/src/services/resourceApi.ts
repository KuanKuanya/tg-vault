import { apiJson } from './httpClient';
import { getApiHeaders } from './clients/clientHeaders';

export type ResourceCandidateStatus = 'draft' | 'reviewing' | 'approved' | 'rejected' | 'duplicate' | 'published' | 'publish_failed';
export interface ResourceCandidate {
    id: string;
    title: string;
    description?: string | null;
    summary?: string | null;
    resourceType?: string | null;
    category?: string | null;
    tags?: string[] | null;
    releaseYear?: number | string | null;
    year?: number | string | null;
    version?: string | null;
    platform?: string | null;
    coverUrl?: string | null;
    confidence?: number | string | null;
    normalizedData?: Record<string, unknown> | null;
    rawContent?: {
        id: string;
        contentType?: string | null;
        title?: string | null;
        body?: string | null;
        payload?: Record<string, unknown> | null;
        capturedAt?: string | null;
    } | null;
    status: ResourceCandidateStatus;
    sourceId?: string | null;
    sourceKind?: string | null;
    sourceName?: string | null;
    sourceUrl?: string | null;
    createdAt?: string | null;
    updatedAt?: string | null;
    reviewedAt?: string | null;
    reviewVersion?: string;
    assetKind?: 'ORIGINAL' | 'CLEANED' | 'BRANDED' | null;
    hasManualShares?: boolean;
    hasReadyDistribution?: boolean;
}
export interface ResourceCandidateUpdate {
    expectedReviewVersion?: string;
    status: ResourceCandidateStatus;
    title: string;
    description: string;
    resourceType?: string;
    category: string;
    tags: string[];
    releaseYear?: number | null;
    version: string;
    platform: string;
}
export interface ResourceSource { id: string; name: string; kind?: string | null; enabled?: boolean; }
export interface PublishEvent {
    id: string;
    candidate_id: string;
    candidate_version: string;
    asset_set_version: number;
    source_revision: string;
    state: 'pending' | 'processing' | 'succeeded' | 'failed' | 'dead' | 'superseded';
    attempts: number;
    created_at: string;
    updated_at: string;
    last_error_code: string | null;
}
type PublishReceipt = PublishEvent & { workerEnabled: boolean };
type PublishQueue = { items: PublishEvent[]; workerEnabled: boolean };
export interface ResourceDistributionSummary {
    planId: string;
    candidateId: string;
    title: string;
    state: string;
    assetSetVersion: number;
    createdAt: string;
    readyTargets: number;
    totalTargets: number;
}
export interface DistributionRuntime {
    mode: 'demo' | 'disabled';
    workerEnabled: boolean;
    accounts: { id: string; name: string; provider: 'baidu' | 'quark' }[];
}
export interface ResourceDistributionPlan extends DistributionRuntime {
    planId: string;
    state: string;
    assetSetVersion: number;
    targets: {
        targetId: string;
        managed: boolean;
        provider: 'baidu' | 'quark';
        state: string;
        progress: number;
        lastErrorCode: string | null;
        shareHealth: { state: string; lastCheckedAt: string | null } | null;
    }[];
}
export interface ResourceCandidatePage { items: ResourceCandidate[]; total: number; limit: number; offset: number; }
/** 发布绑定（M2 发布绑定协议读模型）。 */
export interface PublicationBindingItem {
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
    /** 未回读时为 null：未知不等于可用。 */
    downloadEnabled: boolean | null;
    openBlockCount: number;
    pendingStepCount: number;
    lastReadbackAt: string | null;
    updatedAt: string;
}
/** 对账阻塞：未知写入必须先核对，不得重复提交。 */
export interface ReconciliationBlockItem {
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
/** 共用外部操作（一次远端写入的唯一事实记录）。 */
export interface ExecutionOperationItem {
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
/** 下架工单。 */
export interface TakedownRequestItem {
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
}
/** M3 指标：业务运营指标与技术指标共用同一结构。 */
export type MetricDataStatus = 'fresh' | 'stale' | 'unavailable' | 'disabled';
export interface OperationsMetricValue {
    key: string;
    label: string;
    /** 未知时为 null：分母为 0 或数据源不可用时不得填 0。 */
    value: number | null;
    numerator: number | null;
    denominator: number | null;
    unit: 'count' | 'ratio' | 'hours' | 'minutes' | 'bytes';
    dataStatus: MetricDataStatus;
    reasonCode: string | null;
    detail: Record<string, unknown>;
}
export interface OperationsMetricSection {
    key: string;
    title: string;
    dataStatus: MetricDataStatus;
    lastSuccessAt: string | null;
    metrics: OperationsMetricValue[];
}
export interface OperationsOverview {
    asOf: string;
    siteKey: string;
    dataStatus: MetricDataStatus;
    business: OperationsMetricValue[];
    technical: OperationsMetricValue[];
    sections: OperationsMetricSection[];
}
/** M3 运维事件：按根因聚合，不为每条消息制造独立红点。 */
export interface OperationIncidentItem {
    id: string;
    fingerprint: string;
    siteKey: string;
    stage: string;
    category: string;
    severity: 'info' | 'warn' | 'critical';
    state: 'open' | 'acknowledged' | 'handling' | 'verifying' | 'recovered' | 'closed';
    title: string;
    reasonCode: string;
    reasonDetail: string | null;
    impactSummary: Record<string, unknown>;
    firstSeenAt: string;
    lastSeenAt: string;
    occurrences: number;
    recoveryCycle: number;
    owner: string | null;
    nextCheckAt: string | null;
    deadlineAt: string | null;
    memberCount: number;
    updatedAt: string;
}
/** M3 存储压力：没有观测记录时使用率为 null（未知不得填 0）。 */
export interface StoragePressure {
    volumeKey: string;
    totalBytes: number;
    usedBytes: number;
    availableBytes: number;
    usageRatio: number | null;
    highWatermarkRatio: number;
    safeWatermarkRatio: number;
    highWatermark: boolean;
    writePaused: boolean;
    pausedReason: string | null;
    reservedBytes: number;
    freeAfterReservation: number | null;
    dataStatus: 'fresh' | 'unknown';
    observedAt: string | null;
}
/** M3 卷观测状态：恢复写入后由服务端回读的真实状态。 */
export interface StorageVolumeState {
    volumeKey: string;
    totalBytes: number;
    usedBytes: number;
    availableBytes: number;
    usageRatio: number;
    highWatermark: boolean;
    writePaused: boolean;
    pausedReason: string | null;
    pausedAt: string | null;
    lastObservedAt: string;
}
/** M3 分享健康：失效入口只隐藏对应入口，资源与副本记录保留。 */
export interface ShareHealthStateItem {
    shareKey: string;
    shareScope: 'CLOUD' | 'MANUAL' | 'DISTRIBUTION';
    provider: string | null;
    accountId: string | null;
    targetId: string | null;
    candidateId: string | null;
    masterId: string | null;
    editionId: string | null;
    state: 'HEALTHY' | 'DEGRADED' | 'BROKEN' | 'EXPIRED' | 'REVOKED' | 'UNKNOWN';
    lastResult: string | null;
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
/** M3 生命周期阶段：只读派生，不新增第二套状态机。 */
export type LifecycleStage =
    | 'DISCOVERED' | 'PENDING_REVIEW' | 'CONFIRMED' | 'PROCESSING' | 'DISTRIBUTING'
    | 'READY_TO_PUBLISH' | 'PUBLISHED' | 'PARTIALLY_BROKEN' | 'FULLY_BROKEN'
    | 'REPAIR_TAKEDOWN_ARCHIVED';
/** M3 投诉下架闭环条目：逐项处置进度、冻结状态与时长（不含联系方式原文与分享链接）。 */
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
    actionProgress: Array<{
        actionType: string;
        succeeded: number;
        failed: number;
        unknown: number;
        skipped: number;
        pending: number;
    }>;
    freezeState: string | null;
    freezeId: string | null;
    frozenAt: string | null;
    minutesToFreeze: number | null;
    minutesToTakedown: number | null;
}
/** P0-03 紧急关闭后待对账的远端写入条目（不含分享链接与凭据）。 */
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
/** M3 已固化的指标快照：口径可回溯。 */
export interface MetricSnapshotItem {
    snapshotDate: string;
    metricKey: string;
    scopeKey: string;
    value: number | null;
    numerator: number | null;
    denominator: number | null;
    unit: string;
    dataStatus: string;
    computedAt: string;
}
/** M3 操作收据：离开页面后可凭原收据继续查看进度。 */
export interface ActionReceiptItem {
    id: string;
    receiptKey: string;
    incidentId: string | null;
    scopeType: string;
    scopeId: string | null;
    actionCode: string;
    state: 'accepted' | 'running' | 'succeeded' | 'failed' | 'partial' | 'unknown' | 'cancelled';
    requestId: string | null;
    actor: string;
    affectedCount: number;
    succeededCount: number;
    failedCount: number;
    pendingCount: number;
    nextCheckAt: string | null;
    errorCode: string | null;
    createdAt: string;
    updatedAt: string;
}
export interface ResourceLifecycleItem {
    masterId: string;
    title: string;
    editionId: string;
    editionKey: string;
    stage: LifecycleStage;
    masterStage: LifecycleStage;
    reasonCodes: string[];
    blockers: string[];
    candidateCount: number;
    onlineRevision: number | null;
    pendingRevision: number | null;
    appliedRevision: number | null;
    publishRevision: number | null;
    /** 未回读时为 null：未知不等于可见。 */
    readbackVerified: boolean | null;
    shareSummary: { total: number; healthy: number; degraded: number; broken: number; hidden: number };
    distributionSummary: { total: number; ready: number; failed: number; unknown: number };
    takedownOpen: boolean;
    lastUpdatedAt: string;
    dataStatus: 'fresh' | 'unknown';
    updateStatus: string;
    episodeCount: number | null;
    latestEpisode: number | null;
    missingEpisodes: number[];
    lastEpisodeAt: string | null;
}
type Collection<T> = T[] | { items?: T[]; candidates?: T[]; sources?: T[]; data?: T[] };
function json<T>(path: string, options: RequestInit = {}) {
    return apiJson<T>(path, { ...options, headers: getApiHeaders({ 'Content-Type': 'application/json' }) });
}
function items<T>(payload: Collection<T>): T[] {
    return Array.isArray(payload) ? payload : payload.items ?? payload.candidates ?? payload.sources ?? payload.data ?? [];
}
const outboxPath = '/api/resource-publish/outbox';
const resourceApi = {
    async listRecentDistributionPlans(signal: AbortSignal) {
        return json<DistributionRuntime & { items: ResourceDistributionSummary[]; requestId: string }>('/api/resource-distributions?limit=10', { signal, cache: 'no-store' });
    },
    async getDistributionPlan(planId: string, signal: AbortSignal) {
        return json<ResourceDistributionPlan>(`/api/resource-distributions/${encodeURIComponent(planId)}`, { signal, cache: 'no-store' });
    },
    updateShare(targetId: string, action: 'check' | 'repair') {
        return json<unknown>(`/api/resource-distributions/targets/${encodeURIComponent(targetId)}/${action}`, { method: 'POST' });
    },
    createDistributionPlan(candidateId: string, assetSetId: string, accounts: DistributionRuntime['accounts'],
        targetFolder: string, publishPolicy: 'ALL_READY' | 'ANY_READY', idempotencyKey: string) {
        const targets = accounts.map(({ id, provider }) => ({ provider, storageAccountId: id, targetFolder, transferMode: 'STAGED_TRANSFER' }));
        return json<{ planId: string }>('/api/resource-distributions', {
            method: 'POST', body: JSON.stringify({ candidateId, assetSetId, publishPolicy, idempotencyKey, targets }),
        });
    },
    async listCandidates(options: { status?: ResourceCandidateStatus | 'all'; sourceId?: string; search?: string; offset?: number; limit?: number } = {}, signal?: AbortSignal) {
        const params = new URLSearchParams();
        if (options.status && options.status !== 'all') params.set('status', options.status);
        if (options.sourceId) params.set('sourceId', options.sourceId);
        if (options.search) params.set('search', options.search);
        if (options.offset) params.set('offset', String(options.offset));
        if (options.limit) params.set('limit', String(options.limit));
        const query = params.toString();
        return json<ResourceCandidatePage>(`/api/resource-candidates${query ? `?${query}` : ''}`, { signal });
    },
    updateCandidate(id: string, input: ResourceCandidateUpdate) {
        return json<ResourceCandidate>(`/api/resource-candidates/${encodeURIComponent(id)}/review`, {
            method: 'PATCH', body: JSON.stringify(input),
        });
    },
    reviewCandidate({ id, reviewVersion }: ResourceCandidate, action: 'approve' | 'reject', reason?: string) {
        return json<ResourceCandidate>(`/api/resource-candidates/${encodeURIComponent(id)}/review`, {
            method: 'POST',
            body: JSON.stringify({ status: action === 'approve' ? 'approved' : 'rejected', reason, expectedReviewVersion: reviewVersion }),
        });
    },
    listPublishEvents(candidateIds: string[], signal: AbortSignal) {
        const query = new URLSearchParams({ candidateIds: candidateIds.join(','), limit: '100' });
        return json<PublishQueue>(`${outboxPath}?${query}`, { signal, cache: 'no-store' });
    },
    listRecentPublishEvents(signal: AbortSignal) {
        return json<PublishQueue>(`${outboxPath}?limit=10`, { signal, cache: 'no-store' });
    },
    enqueuePublish(candidateId: string) {
        return json<PublishReceipt>(outboxPath, { method: 'POST', body: JSON.stringify({ candidateId }) });
    },
    retryPublish(eventId: string) {
        return json<PublishReceipt>(`${outboxPath}/${encodeURIComponent(eventId)}/retry`, { method: 'POST' });
    },
    async listSources(signal?: AbortSignal) {
        return items(await json<Collection<ResourceSource>>('/api/resource-sources', { signal }));
    },
    async listPublicationBindings(signal?: AbortSignal) {
        const payload = await json<{ items: PublicationBindingItem[] }>('/api/resource-publication/bindings?limit=50', { signal, cache: 'no-store' });
        return payload.items;
    },
    async listReconciliationBlocks(signal?: AbortSignal) {
        const payload = await json<{ items: ReconciliationBlockItem[] }>('/api/resource-publication/reconciliation-blocks?limit=50', { signal, cache: 'no-store' });
        return payload.items;
    },
    async listExecutionOperations(signal?: AbortSignal) {
        const payload = await json<{ items: ExecutionOperationItem[] }>('/api/resource-publication/operations?limit=50', { signal, cache: 'no-store' });
        return payload.items;
    },
    async listTakedownRequests(signal?: AbortSignal) {
        const payload = await json<{ items: TakedownRequestItem[] }>('/api/resource-publication/takedown-requests?limit=50', { signal, cache: 'no-store' });
        return payload.items;
    },
    /**
     * P1-05 投诉登记：同一范围 + 同一原因重复投诉幂等（服务端返回既有工单）。
     *
     * 证据原样提交给服务端校验：非 JSON 对象会被拒绝，不会被静默丢弃。
     */
    createTakedownRequest(body: {
        scopeType: string;
        scopeId: string;
        origin: string;
        reasonCode: string;
        evidence?: Record<string, unknown> | null;
        assignedTo?: string | null;
        deadlineAt?: string | null;
    }) {
        return json<{ request: TakedownRequestItem; created: boolean }>('/api/resource-publication/takedown-requests', {
            method: 'POST', body: JSON.stringify(body),
        });
    },
    /** 核实工单：核实即冻结（冻结优先于任何自动发布、重新分享与 AI 处理）。 */
    verifyTakedownRequest(requestId: string, body: { note?: string | null } = {}) {
        return json<{ request: TakedownRequestItem; freeze: { id: string; state: string } }>(
            `/api/resource-publication/takedown-requests/${encodeURIComponent(requestId)}/verify`,
            { method: 'POST', body: JSON.stringify(body) },
        );
    },
    /** 执行下架：服务端逐项执行并闭环；未完成动作返回 409 与未完成清单。 */
    executeTakedownRequest(requestId: string) {
        return json<{ request: TakedownRequestItem; actions: unknown[]; completed: boolean }>(
            `/api/resource-publication/takedown-requests/${encodeURIComponent(requestId)}/execute`,
            { method: 'POST', body: JSON.stringify({}) },
        );
    },
    /** 拒绝投诉：解冻后仍需更高发布版本才能重新上线。 */
    rejectTakedownRequest(requestId: string, body: { note: string }) {
        return json<{ request: TakedownRequestItem }>(
            `/api/resource-publication/takedown-requests/${encodeURIComponent(requestId)}/reject`,
            { method: 'POST', body: JSON.stringify(body) },
        );
    },
    /** 关闭工单：只允许从「已下架」或「已拒绝」进入。 */
    closeTakedownRequest(requestId: string, body: { note?: string | null } = {}) {
        return json<{ request: TakedownRequestItem }>(
            `/api/resource-publication/takedown-requests/${encodeURIComponent(requestId)}/close`,
            { method: 'POST', body: JSON.stringify(body) },
        );
    },
    /**
     * P0-04 显式解除冻结。
     *
     * 解冻只解除「不得写入」的门禁：旧排队任务被作废，**不会自动恢复**；
     * 重新上线必须由显式动作触发（更高发布版本的发布意图）。
     */
    releaseTakedownFreeze(freezeId: string, body: { reason: string; confirmed: true }) {
        return json<{ freeze: { id: string; state: string; restorationRequired: boolean } }>(
            `/api/resource-publication/takedown-freezes/${encodeURIComponent(freezeId)}/release`,
            { method: 'POST', body: JSON.stringify(body) },
        );
    },
    resolveReconciliationBlock(blockId: string, resolution: string) {
        return json<ReconciliationBlockItem>(`/api/resource-publication/reconciliation-blocks/${encodeURIComponent(blockId)}/resolve`, {
            method: 'POST', body: JSON.stringify({ resolution }),
        });
    },
    /** M3 指标看板概览：业务运营指标优先。 */
    async getOperationsOverview(signal?: AbortSignal) {
        return json<OperationsOverview>('/api/resource-operations/overview', { signal, cache: 'no-store' });
    },
    /** M3 运维事件列表。 */
    async listIncidents(signal?: AbortSignal) {
        const payload = await json<{ items: OperationIncidentItem[] }>('/api/resource-operations/incidents?limit=50', { signal, cache: 'no-store' });
        return payload.items;
    },
    /** 接手事件：只推进处置流程，不改变业务状态。 */
    acknowledgeIncident(incidentId: string, note?: string) {
        return json<OperationIncidentItem>(`/api/resource-operations/incidents/${encodeURIComponent(incidentId)}/acknowledge`, {
            method: 'POST', body: JSON.stringify({ note }),
        });
    },
    /**
     * 确认恢复：服务端回读业务事实核验是否真的恢复；
     * `evidence` 只作运营备注，不能代替服务端核验。
     */
    recoverIncident(incidentId: string, evidence: Record<string, unknown>) {
        return json<OperationIncidentItem>(`/api/resource-operations/incidents/${encodeURIComponent(incidentId)}/recover`, {
            method: 'POST', body: JSON.stringify({ evidence }),
        });
    },
    /** M3 存储压力：磁盘高水位时只暂停新写入。 */
    async getStoragePressure(signal?: AbortSignal) {
        return json<StoragePressure>('/api/resource-operations/storage', { signal, cache: 'no-store' });
    },
    /**
     * 恢复写入：高水位只暂停新的写入，降回安全水位以下后必须人工确认才能恢复。
     * 服务端会再次核验使用率，未降回安全线时以 409 STORAGE_STILL_HIGH 拒绝。
     */
    resumeStorageWrites(volumeKey: string) {
        return json<StorageVolumeState>('/api/resource-operations/storage/resume', {
            method: 'POST', body: JSON.stringify({ volumeKey, confirmed: true }),
        });
    },
    /** M3 分享健康列表。 */
    async listShareHealth(signal?: AbortSignal) {
        const payload = await json<{ items: ShareHealthStateItem[] }>('/api/resource-operations/share-health?limit=50', { signal, cache: 'no-store' });
        return payload.items;
    },
    /** M3 资源生命周期只读派生视图。 */
    async listResourceLifecycle(signal?: AbortSignal) {
        const payload = await json<{ items: ResourceLifecycleItem[] }>('/api/resource-lifecycle?limit=50', { signal, cache: 'no-store' });
        return payload.items;
    },
    /** M3 投诉下架闭环：逐项处置进度、冻结状态与时长。 */
    async listTakedownClosure(signal?: AbortSignal) {
        const payload = await json<{ items: TakedownClosureItem[] }>('/api/resource-operations/takedown-closure?limit=50', { signal, cache: 'no-store' });
        return payload.items;
    },
    /** M3 已固化的指标快照。 */
    async listMetricSnapshots(signal?: AbortSignal) {
        const payload = await json<{ items: MetricSnapshotItem[] }>('/api/resource-operations/metric-snapshots?limit=50', { signal, cache: 'no-store' });
        return payload.items;
    },
    /** M3 操作收据：离开页面后可凭原收据继续查看进度。 */
    async listActionReceipts(signal?: AbortSignal) {
        const payload = await json<{ items: ActionReceiptItem[] }>('/api/resource-operations/actions?limit=50', { signal, cache: 'no-store' });
        return payload.items;
    },
    /** P1-06：按收据键回查操作进度（凭原收据继续查看，不重复提交）。 */
    async getActionReceipt(receiptKey: string, signal?: AbortSignal) {
        return json<ActionReceiptItem>(`/api/resource-operations/actions/${encodeURIComponent(receiptKey)}`, { signal, cache: 'no-store' });
    },
    /** P0-03：紧急关闭下架工单（只有「结果未知」的动作可以留待对账）。 */
    async emergencyCloseTakedown(requestId: string, reason: string) {
        return json<{ request: TakedownRequestItem; outstanding: TakedownEmergencyItem[] }>(
            `/api/resource-publication/takedown-requests/${encodeURIComponent(requestId)}/emergency-close`,
            { method: 'POST', body: JSON.stringify({ reason, confirmed: true }) },
        );
    },
    /** P0-03：待对账条目（紧急关闭后仍未确认的远端写入）。 */
    async listTakedownEmergencyItems(signal?: AbortSignal) {
        const payload = await json<{ items: TakedownEmergencyItem[] }>(
            '/api/resource-publication/takedown-emergency-items?state=open&limit=50', { signal, cache: 'no-store' });
        return payload.items;
    },
    /** P0-03：处置一条待对账条目（已对账 / 接受未知结果）。 */
    async resolveTakedownEmergencyItem(itemId: string, input: { note: string; state: 'reconciled' | 'accepted' }) {
        const payload = await json<{ item: TakedownEmergencyItem }>(
            `/api/resource-publication/takedown-emergency-items/${encodeURIComponent(itemId)}/resolve`,
            { method: 'POST', body: JSON.stringify(input) },
        );
        return payload.item;
    },
};
export default resourceApi;
