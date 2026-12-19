import { apiJson } from './httpClient';
import { getApiHeaders } from './clients/clientHeaders';

/**
 * 本地 Ollama AI 平台（M5 AI 辅助内容理解）。
 *
 * AI 只是内容理解与建议能力层，不拥有写工具：后端不发布、不删除、不改权限与资产版本，
 * 产出的建议必须经服务端校验与人工/灰度规则才能应用。这里只做类型化调用，
 * 不在客户端拼装模型请求，也不展示凭据或模型原始载荷。
 */

/** 任务类型（对应 plan §13.5）。 */
export type AiTask = 'enrich' | 'ad_detect' | 'dedup_compare' | 'image_analyze' | 'embedding' | 'qa';

/** 任务状态。 */
export type AiJobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'dead' | 'cancelled' | 'superseded';

/** 建议处理状态：`stale` 表示目标在模型产出之后已变化，不可直接采纳。 */
export type AiSuggestionDecision = 'proposed' | 'accepted' | 'rejected' | 'stale';

/** 任务目标类型。 */
export type AiTargetType = 'candidate' | 'image_usage';

/** AI 运行配置（plan §13.2）。 */
export interface AiConfig {
    enabled: boolean;
    provider: string;
    baseUrl: string;
    textModel: string;
    visionModel: string;
    embeddingModel: string;
    autoEnqueueNewCandidates: boolean;
    timeoutMs: number;
    concurrency: number;
    maxInputChars: number;
    maxOutputTokens: number;
    temperature: number;
    dailyJobLimit: number;
    maxAttempts: number;
    keepAlive: string;
    allowImageAnalysis: boolean;
    redactionVersion: string;
    taxonomyVersion: string;
}

/** AI 任务记录。 */
export interface AiJob {
    id: string;
    targetType: string;
    targetId: string;
    targetRevision: string;
    task: AiTask;
    cacheKey: string;
    status: AiJobStatus;
    attempts: number;
    maxAttempts: number;
    availableAt: string;
    leaseExpiresAt: string | null;
    claimedAt: string | null;
    inputSnapshot: unknown;
    inputHash: string;
    modelDigest: string | null;
    promptVersion: string;
    schemaVersion: string;
    redactionVersion: string;
    taxonomyVersion: string;
    result: unknown;
    errorCode: string | null;
    errorDetail: string | null;
    durationMs: number | null;
    promptEvalCount: number | null;
    evalCount: number | null;
    createdAt: string;
    updatedAt: string;
    completedAt: string | null;
}

/** 建议证据引用：行号来自脱敏后的编号文本，quote 是原文片段。 */
export interface AiEvidence {
    line?: number;
    quote?: string;
}

/** 建议标记（广告、推广、风险、冲突、缺失信息等）。 */
export interface AiFlag {
    type: string;
    detail?: string;
    evidence?: unknown[];
}

/**
 * AI 建议。
 *
 * `flags` 的真实形状由后端决定：可能是标记对象，也可能是标记数组；
 * 模型产出的标记另外以 `field === 'flags'` 的建议行返回，其 `value` 是
 * `Array<{ type, detail }>`。这里把两处都保持宽松，渲染时按实际形状读取。
 */
export interface AiSuggestion {
    id: string;
    jobId: string;
    targetType: string;
    targetId: string;
    field: string;
    value: unknown;
    confidence: number | null;
    evidence: AiEvidence[] | Record<string, unknown> | null;
    flags: AiFlag[] | Record<string, unknown> | null;
    decision: AiSuggestionDecision;
    decidedBy: string | null;
    decidedAt: string | null;
    reviewVersion: number | null;
    createdAt: string;
}

/** 配置读取结果。 */
export interface AiConfigResult {
    config: AiConfig;
    enabled: boolean;
}

/** 健康检查结果。 */
export interface AiHealthResult {
    reachable: boolean;
    models: Array<{ name: string; size: number; digest: string }>;
    textModel: { name: string; available: boolean; digest: string } | null;
    visionModel: { name: string; available: boolean; digest: string } | null;
    errorCode?: string;
    errorMessage?: string;
}

/** 批量入队结果。 */
export interface AiBatchResult {
    dryRun: boolean;
    considered: number;
    enqueued: number;
    skipped: number;
    jobIds: string[];
}

/** 采纳结果：`skipped` 逐条给出被跳过的建议与原因（如人工锁定字段）。 */
export interface AiAcceptResult {
    accepted: string[];
    skipped: Array<{ id: string; reason: string }>;
    applied: unknown;
}

/** 拒绝结果。 */
export interface AiRejectResult {
    rejected: string[];
}

/** 暂停/恢复结果。 */
export interface AiPauseResult {
    paused: boolean;
    circuit: unknown;
}

/** 入队单条任务的请求体。 */
export interface AiTaskRequest {
    targetType: AiTargetType;
    targetId: string;
    task: AiTask;
    targetRevision?: string;
}

/**
 * P1-02 来源级 AI 开关。
 *
 * 来源级开关只能收紧：缺省视为未开启；没有配置就不产生任何外部请求。
 */
export interface AiSourceSetting {
    enabled: boolean;
    reuseScope?: string;
}

/** 批量入队请求体。 */
export interface AiBatchRequest {
    targetType: AiTargetType;
    task: AiTask;
    limit: number;
    dryRun: boolean;
    sourceId?: string;
    createdFrom?: string;
    createdTo?: string;
}

/** 任务列表过滤条件。 */
export interface AiJobFilter {
    targetType?: string;
    targetId?: string;
    status?: AiJobStatus;
    task?: AiTask;
    limit?: number;
}

/** 建议列表过滤条件。 */
export interface AiSuggestionFilter {
    targetType?: string;
    targetId?: string;
    decision?: AiSuggestionDecision;
}

const aiPath = '/api/resource-ai';

function post<Result>(path: string, body: object) {
    return apiJson<Result>(path, {
        method: 'POST', body: JSON.stringify(body),
        headers: getApiHeaders({ 'Content-Type': 'application/json' }),
    });
}

function query(params: Record<string, string | number | undefined>): string {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (value === undefined || value === '') continue;
        search.set(key, String(value));
    }
    const encoded = search.toString();
    return encoded ? `?${encoded}` : '';
}

export const aiApi = {
    /** 读取 AI 配置与全局开关。 */
    getConfig(signal?: AbortSignal) {
        return apiJson<AiConfigResult>(`${aiPath}/config`, {
            signal, headers: getApiHeaders(), cache: 'no-store',
        });
    },
    /** 保存 AI 配置（只提交需要变更的字段）。 */
    updateConfig(body: Partial<AiConfig>) {
        return apiJson<{ config: AiConfig }>(`${aiPath}/config`, {
            method: 'PUT', body: JSON.stringify(body),
            headers: getApiHeaders({ 'Content-Type': 'application/json' }),
        });
    },
    /** 检查模型服务连通性与模型清单。 */
    checkHealth(body: { baseUrl?: string; textModel?: string; visionModel?: string } = {}) {
        return post<AiHealthResult>(`${aiPath}/health`, body);
    },
    /**
     * P1-02：读取来源级 AI 开关。
     *
     * 缺省视为未开启——没有配置就没有任何 AI 外部请求。
     */
    getSourceSettings(signal?: AbortSignal) {
        return apiJson<{ settings: Record<string, AiSourceSetting> }>(`${aiPath}/source-settings`, {
            signal, headers: getApiHeaders(), cache: 'no-store',
        });
    },
    /** P1-02：保存来源级 AI 开关（整体覆盖；键为来源 ID）。 */
    updateSourceSettings(settings: Record<string, AiSourceSetting>) {
        return apiJson<{ settings: Record<string, AiSourceSetting> }>(`${aiPath}/source-settings`, {
            method: 'PUT', body: JSON.stringify({ settings }),
            headers: getApiHeaders({ 'Content-Type': 'application/json' }),
        });
    },
    /** 为单个目标入队一个 AI 任务。 */
    enqueueTask(body: AiTaskRequest) {
        return post<{ job: AiJob }>(`${aiPath}/tasks`, body);
    },
    /** 批量入队（管理员回填，dry-run 先行）。 */
    enqueueBatch(body: AiBatchRequest) {
        return post<AiBatchResult>(`${aiPath}/tasks/batch`, body);
    },
    /** 列出 AI 任务。 */
    listJobs(filter: AiJobFilter = {}, signal?: AbortSignal) {
        return apiJson<{ jobs: AiJob[] }>(`${aiPath}/jobs${query({ ...filter })}`, {
            signal, headers: getApiHeaders(), cache: 'no-store',
        });
    },
    /** 读取单个任务及其建议。 */
    getJob(jobId: string, signal?: AbortSignal) {
        return apiJson<{ job: AiJob; suggestions: AiSuggestion[] }>(`${aiPath}/jobs/${encodeURIComponent(jobId)}`, {
            signal, headers: getApiHeaders(), cache: 'no-store',
        });
    },
    /** 采纳建议（后端只允许对 draft/reviewing 候选落地）。 */
    acceptSuggestions(jobId: string, body: { suggestionIds: string[]; expectedReviewVersion?: number }) {
        return post<AiAcceptResult>(`${aiPath}/jobs/${encodeURIComponent(jobId)}/accept`, body);
    },
    /** 拒绝建议。 */
    rejectSuggestions(jobId: string, body: { suggestionIds: string[]; reason?: string }) {
        return post<AiRejectResult>(`${aiPath}/jobs/${encodeURIComponent(jobId)}/reject`, body);
    },
    /** 列出建议。 */
    listSuggestions(filter: AiSuggestionFilter = {}, signal?: AbortSignal) {
        return apiJson<{ suggestions: AiSuggestion[] }>(`${aiPath}/suggestions${query({ ...filter })}`, {
            signal, headers: getApiHeaders(), cache: 'no-store',
        });
    },
    /** 暂停/恢复 AI 领取新任务。 */
    setPaused(paused: boolean) {
        return post<AiPauseResult>(`${aiPath}/pause`, { paused });
    },
};
