import { apiJson } from "./httpClient";
import { getApiHeaders } from "./clients/clientHeaders";

/**
 * M1 资源主链路接口封装。
 *
 * 覆盖「采集任务 → 原始修订 → 解析任务 → 候选 → 主档/发行版本 → 资产指针 → 交付选择 → 存量迁移」，
 * 供浏览器端工作台完成正常 / 异常 / 恢复三类验收，不需要进容器、查日志或手工查库。
 * 返回结构严格对齐后端 chainReadModel、collectionScheduler、masterService 与 deliverySelectionService。
 */

const chainPath = "/api/resource-chain";
const collectionPath = "/api/resource-collection";
const mastersPath = "/api/resource-masters";
const deliveryPath = "/api/resource-delivery";
const assetsPath = "/api/resource-assets";
const candidatesPath = "/api/resource-candidates";

export interface ChainSource {
    id: string;
    kind: string;
    name: string;
    enabled: boolean;
    subscriptionId: string | null;
}

export interface ChainTask {
    id: string;
    sourceId: string;
    streamKey: string;
    taskKind: string;
    state: string;
    executionGeneration: number;
    requestId: string;
    idempotencyKey: string;
    params: Record<string, unknown>;
    stats: Record<string, unknown>;
    errorCode: string | null;
    errorMessage: string | null;
    startedAt: string | null;
    finishedAt: string | null;
    createdAt: string;
    updatedAt: string;
}

export interface ChainParseJob {
    id: string;
    sourceId: string;
    externalKey: string;
    parserVersion: string;
    parseGeneration: number;
    mode: string;
    state: string;
    attempts: number;
    lastErrorCode: string | null;
    lastError: string | null;
    createdAt: string;
    updatedAt: string;
    finishedAt: string | null;
}

export interface ChainCandidate {
    id: string;
    externalKey: string;
    title: string;
    status: string;
    resourceType: string;
    masterId: string | null;
    masterTitle: string | null;
    editionId: string | null;
    editionKey: string | null;
    appliedRawRevisionId: string | null;
    appliedParseGeneration: number | null;
    updatedAt: string;
}

export interface ChainAssetSet {
    id: string;
    candidateId: string;
    kind: string;
    version: number;
    status: string;
    isCurrent: boolean;
    editionId: string | null;
    contentFingerprint: string | null;
    fileCount: number;
}

/** 主链路总览里的采集任务条目（字段比任务详情少）。 */
export interface ChainOverviewTask {
    id: string;
    streamKey: string;
    taskKind: string;
    state: string;
    executionGeneration: number;
    stats: Record<string, unknown>;
    errorCode: string | null;
    errorMessage: string | null;
    createdAt: string;
    updatedAt: string;
}

/** 主链路总览里的解析任务条目（字段比任务详情少）。 */
export interface ChainOverviewParseJob {
    id: string;
    externalKey: string;
    parserVersion: string;
    parseGeneration: number;
    mode: string;
    state: string;
    attempts: number;
    lastErrorCode: string | null;
    lastError: string | null;
    createdAt: string;
    updatedAt: string;
}

export interface ChainOverview {
    source: ChainSource | null;
    streams: Array<{
        sourceId: string;
        streamKey: string;
        cursorVersion: number;
        cursor: unknown;
        updatedAt: string | null;
    }>;
    tasks: ChainOverviewTask[];
    revisions: Array<{
        id: string;
        externalKey: string;
        revision: number;
        origin: string;
        capturedAt: string;
        appliedRevision: number | null;
        appliedParseGeneration: number | null;
        pending: boolean;
    }>;
    parseJobs: ChainOverviewParseJob[];
    candidates: ChainCandidate[];
    assetSets: ChainAssetSet[];
    assetHeads: Array<{ editionId: string; kind: string; assetSetId: string; version: number }>;
    deliverySelections: Array<{
        siteKey: string;
        editionId: string;
        assetSetId: string;
        manifestDigest: string;
        version: number;
        updatedAt: string;
    }>;
    counters: {
        tasksFailed: number;
        parseJobsFailed: number;
        parseJobsDead: number;
        revisionsPending: number;
        candidatesUnbound: number;
        editionsWithoutAsset: number;
        editionsWithoutSelection: number;
    };
}

export interface CollectionIngest {
    itemCount: number;
    revisionsCreated: number;
    parseJobsEnqueued: number;
    unchanged: number;
    historicalOnly: number;
    cursorVersionAfter: number;
}

export interface RunCollectionResult {
    task: ChainTask;
    ingest: CollectionIngest;
}

export interface MasterRecord {
    id: string;
    masterKey: string;
    title: string;
    normalizedTitle: string;
    resourceType: string;
    category: string | null;
    releaseYear: number | null;
    aliases: string[];
    status: string;
    mergedIntoId: string | null;
    version: number;
    createdByType: string;
}

export interface EditionRecord {
    id: string;
    masterId: string;
    editionKey: string;
    label: string;
    mediaKind: string;
    version: number;
}

export interface BindingRecord {
    id: string;
    masterId: string;
    editionId: string;
    candidateId: string;
    bindingKind: string;
    scopeKey: string;
    confidence: number | null;
    reasonCode: string | null;
    evidence: Record<string, unknown>;
    state: string;
    decidedBy: string | null;
    decidedAt: string | null;
}

export interface MasterBundle {
    master: MasterRecord;
    editions: EditionRecord[];
    bindings: BindingRecord[];
}

export interface BindCandidateResult {
    binding: BindingRecord;
    masterVersion: number;
    editionVersion: number;
    supersededPrimaryBindingIds: string[];
    reviewRequired: boolean;
}

export interface DeliverySelectionRecord {
    siteKey: string;
    editionId: string;
    assetSetId: string;
    manifestDigest: string;
    policyRevisionId: string | null;
    version: number;
    updatedAt: string;
}

export interface EditionDeliveryStatus {
    editionId: string;
    masterId: string | null;
    editionKey: string | null;
    label: string | null;
    assetSets: Array<{
        id: string;
        kind: string;
        version: number;
        status: string;
        isCurrent: boolean;
        contentFingerprint: string | null;
        candidateId: string;
        candidateStatus: string;
        candidateTitle: string;
    }>;
    heads: Array<{ kind: string; assetSetId: string; version: number }>;
    selections: DeliverySelectionRecord[];
    ready: boolean;
    blockers: string[];
}

export interface BackfillProgress {
    totalCandidates: number;
    baselined: number;
    pending: number;
    boundCandidates: number;
}

export interface BackfillSummary {
    scanned: number;
    planned: number;
    baselineCreated: number;
    baselineSkipped: number;
    mappingCreated: number;
    mastersCreated: number;
    bindingsCreated: number;
    errors: Array<{ candidateId: string; message: string }>;
    dryRun: boolean;
}

export interface LocalAssetImportResult {
    candidateId: string;
    assetSetId: string;
    kind: string;
    status: string;
    version: number;
    contentFingerprint: string;
    idempotent: boolean;
    editionId: string | null;
}

export interface ManualCollectionItem {
    externalKey: string;
    contentType?: string;
    title?: string;
    body?: string;
    payload?: Record<string, unknown>;
    sourceOrder?: Record<string, unknown>;
}

export interface CreateManualTaskInput {
    sourceId: string;
    idempotencyKey?: string;
    items: ManualCollectionItem[];
}

function get<T>(path: string, signal?: AbortSignal): Promise<T> {
    return apiJson<T>(path, { headers: getApiHeaders(), cache: "no-store", signal });
}

function post<T>(path: string, body: unknown): Promise<T> {
    return apiJson<T>(path, {
        method: "POST",
        body: JSON.stringify(body),
        headers: getApiHeaders({ "Content-Type": "application/json" }),
    });
}

export const resourceChainApi = {
    /** 主链路总览：一次读取全部环节事实。 */
    readOverview(sourceId: string, signal?: AbortSignal, limit = 100): Promise<ChainOverview> {
        const params = new URLSearchParams({ limit: String(limit) });
        if (sourceId) params.set("sourceId", sourceId);
        return get<ChainOverview>(`${chainPath}/overview?${params}`, signal);
    },
    listSources(signal?: AbortSignal): Promise<ChainSource[]> {
        return get<{ items: ChainSource[] }>(`${collectionPath}/sources`, signal).then(result => result.items);
    },
    /** 创建手动采集任务；items 即原始观察数组。 */
    createManualTask(input: CreateManualTaskInput): Promise<{ task: ChainTask; idempotent: boolean }> {
        return post(`${collectionPath}/tasks`, {
            sourceId: input.sourceId,
            taskKind: "manual",
            idempotencyKey: input.idempotencyKey,
            params: { items: input.items },
        });
    },
    runTask(taskId: string): Promise<RunCollectionResult> {
        return post(`${collectionPath}/tasks/${encodeURIComponent(taskId)}/run`, {});
    },
    cancelTask(taskId: string): Promise<ChainTask> {
        return post(`${collectionPath}/tasks/${encodeURIComponent(taskId)}/cancel`, {});
    },
    recoverLeases(): Promise<{ recovered: number }> {
        return post(`${collectionPath}/tasks/recover-leases`, {});
    },
    retryParseJob(jobId: string): Promise<{ jobId: string; state: string; parseGeneration: number }> {
        return post(`${collectionPath}/parse-jobs/${encodeURIComponent(jobId)}/retry`, {});
    },
    readBackfillProgress(signal?: AbortSignal): Promise<BackfillProgress> {
        return get<BackfillProgress>(`${collectionPath}/backfill`, signal);
    },
    runBackfill(confirm: boolean): Promise<BackfillSummary> {
        return post(`${collectionPath}/backfill`, { confirm });
    },
    createMaster(input: {
        title: string;
        resourceType: string;
        category?: string | null;
        releaseYear?: number | null;
        candidateId?: string | null;
        createdByType?: "manual" | "rule" | "ai" | "import";
    }): Promise<MasterBundle> {
        return post(`${mastersPath}`, { ...input });
    },
    readMaster(masterId: string): Promise<MasterBundle> {
        return get<MasterBundle>(`${mastersPath}/${encodeURIComponent(masterId)}`);
    },
    bindCandidate(masterId: string, input: {
        candidateId: string;
        editionId: string;
        masterId?: string;
        bindingKind?: "PRIMARY";
        scopeKey?: string;
        state?: "active";
        expectedMasterVersion: number;
        expectedEditionVersion: number;
        confidence?: number;
        reasonCode?: string;
    }): Promise<BindCandidateResult> {
        return post(`${mastersPath}/${encodeURIComponent(masterId)}/bindings`, { ...input });
    },
    upsertDeliverySelection(input: {
        siteKey: string;
        editionId: string;
        assetSetId: string;
        manifestDigest?: string | null;
        expectedVersion?: number | null;
    }): Promise<DeliverySelectionRecord> {
        return post(`${deliveryPath}/selections`, { ...input });
    },
    readEditionDelivery(editionId: string): Promise<EditionDeliveryStatus> {
        return get<EditionDeliveryStatus>(`${deliveryPath}/editions/${encodeURIComponent(editionId)}`);
    },
    /** 导入已索引的本地文件为候选资产集。 */
    importLocalBatch(candidateId: string, fileIds: string[]): Promise<LocalAssetImportResult> {
        return post(`${assetsPath}/import-local-batch`, {
            candidateId,
            files: fileIds.map(fileId => ({ fileId })),
            purpose: "CONTENT",
        });
    },
    /**
     * 候选审核（既有接口）：资产导入要求候选已批准，
     * M1 链路本身没有审批入口，这里复用既有候选审核接口把候选推进到 approved。
     */
    reviewCandidate(candidateId: string, status: string): Promise<Record<string, unknown>> {
        return apiJson<Record<string, unknown>>(`${candidatesPath}/${encodeURIComponent(candidateId)}/review`, {
            method: "PATCH",
            body: JSON.stringify({ status }),
            headers: getApiHeaders({ "Content-Type": "application/json" }),
            cache: "no-store",
        });
    },
};
