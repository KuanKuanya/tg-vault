import { apiJson } from './httpClient';
import { getApiHeaders } from './clients/clientHeaders';

/**
 * M6 来源与采集任务接口封装。
 *
 * 覆盖「来源登记 → 配置/启停 → 连接测试 → 手动采集（限量 + dry-run）→ 死信重试/丢弃」，
 * 供浏览器端「来源与采集任务」页面完成日常处置。返回结构严格对齐后端
 * resourceSources（挂载 /api/resource-sources）与 resourceCollection（挂载 /api/resource-collection）路由契约。
 *
 * 安全约定：来源 config 一律按后端返回的「脱敏视图」使用；本页不会把脱敏视图回写进请求，
 * 也不会把任何令牌渲染到页面上。
 */

/** 适配器契约中的来源类型（计划书 §5.1）。新来源类型默认关闭，需逐项灰度。 */
export const SOURCE_KINDS: readonly string[] = [
    'telegram', 'website', 'rss', 'api', 'qq_group', 'tieba', 'manual', 'netdisk_share', 'webhook',
];

/** 采集任务触发方式。 */
export type CollectionRunMode = 'manual' | 'scheduled' | 'backfill';

/** 来源健康状态（后端自由文本，前端只按原文展示）。 */
export interface SourceHealth {
    state: string;
    consecutiveFailures: number;
    lastSuccessAt: string | null;
    lastErrorCode: string | null;
    lastLatencyMs: number | null;
    circuitOpenUntil: string | null;
}

/** 来源限频与配额。 */
export interface SourceLimits {
    maxConcurrency: number;
    rateLimitPerMinute: number;
    maxBatchItems: number;
    maxItemBytes: number;
    maxRetries: number;
    backoffSeconds: number;
}

/** 来源视图（脱敏）。 */
export interface SourceView {
    id: string;
    kind: string;
    name: string;
    enabled: boolean;
    aiEnabled: boolean;
    schedule: unknown;
    nextRunAt: string | null;
    health: SourceHealth;
    limits: SourceLimits;
    /** 脱敏后的配置视图；可能含有被后端掩码的敏感字段。 */
    config: unknown;
    /** 积压条数：后端未返回时按「未知」展示，不得用 0 冒充。 */
    backlog?: number | null;
}

/** 采集任务。计数缺失时按「未知」展示，不臆造结果。 */
export interface CollectionTask {
    id: string;
    sourceId?: string | null;
    mode?: string | null;
    state?: string | null;
    dryRun?: boolean | null;
    considered?: number | null;
    enqueued?: number | null;
    skipped?: number | null;
    errorCode?: string | null;
    errorMessage?: string | null;
    createdAt?: string | null;
    finishedAt?: string | null;
}

/** 死信条目。 */
export interface DeadLetter {
    id: string;
    sourceId?: string | null;
    sourceKind?: string | null;
    externalKey?: string | null;
    state?: string | null;
    errorCode?: string | null;
    errorMessage?: string | null;
    attempts?: number | null;
    createdAt?: string | null;
    updatedAt?: string | null;
}

/** 列表过滤条件。 */
export interface SourceListFilter {
    kind?: string;
    enabled?: boolean;
}

/** 新建来源入参。 */
export interface SourceCreateInput {
    kind: string;
    name: string;
    config?: unknown;
    schedule?: unknown;
    enabled?: boolean;
    maxConcurrency?: number;
    rateLimitPerMinute?: number;
    maxBatchItems?: number;
    maxItemBytes?: number;
}

/** 修改来源入参（全部可选）。 */
export type SourceUpdateInput = Partial<SourceCreateInput>;

/** 手动采集入参。dry-run 默认开启。 */
export interface SourceRunInput {
    mode: CollectionRunMode;
    limit?: number;
    dryRun?: boolean;
}

const sourcesPath = '/api/resource-sources';
const collectionPath = '/api/resource-collection';

function post<Result>(path: string, body: unknown) {
    return apiJson<Result>(path, {
        method: 'POST', body: JSON.stringify(body),
        headers: getApiHeaders({ 'Content-Type': 'application/json' }),
    });
}

function patch<Result>(path: string, body: unknown) {
    return apiJson<Result>(path, {
        method: 'PATCH', body: JSON.stringify(body),
        headers: getApiHeaders({ 'Content-Type': 'application/json' }),
    });
}

function query(values: Record<string, string | number | boolean | undefined>): string {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(values)) {
        if (value === undefined || value === '') continue;
        params.set(key, String(value));
    }
    const search = params.toString();
    return search ? `?${search}` : '';
}

export const resourceSourcesApi = {
    /** 列出全部来源（脱敏视图）。 */
    listSources(filter: SourceListFilter = {}, signal?: AbortSignal) {
        return apiJson<{ items: SourceView[] }>(`${sourcesPath}${query({
            kind: filter.kind,
            enabled: filter.enabled === undefined ? undefined : String(filter.enabled),
        })}`, { signal, headers: getApiHeaders(), cache: 'no-store' });
    },
    /** 读取单个来源。 */
    getSource(sourceId: string, signal?: AbortSignal) {
        return apiJson<{ source: SourceView }>(`${sourcesPath}/${encodeURIComponent(sourceId)}`, {
            signal, headers: getApiHeaders(), cache: 'no-store',
        });
    },
    /** 新建来源。 */
    createSource(body: SourceCreateInput) {
        return post<{ source: SourceView }>(sourcesPath, body);
    },
    /** 修改来源（部分字段）。config 留空表示不修改，不会回写脱敏视图。 */
    updateSource(sourceId: string, body: SourceUpdateInput) {
        return patch<{ source: SourceView }>(`${sourcesPath}/${encodeURIComponent(sourceId)}`, body);
    },
    /** 测试连接，返回来源健康视图。 */
    testSource(sourceId: string) {
        return post<{ health: SourceHealth }>(`${sourcesPath}/${encodeURIComponent(sourceId)}/test`, {});
    },
    /** 读取来源健康视图。 */
    getHealth(sourceId: string, signal?: AbortSignal) {
        return apiJson<{ health: SourceHealth }>(`${sourcesPath}/${encodeURIComponent(sourceId)}/health`, {
            signal, headers: getApiHeaders(), cache: 'no-store',
        });
    },
    /** 立即采集（dry-run 默认开启；限量执行）。 */
    runSource(sourceId: string, body: SourceRunInput) {
        return post<{ task: CollectionTask }>(`${sourcesPath}/${encodeURIComponent(sourceId)}/run`, body);
    },
    /** 暂停来源。 */
    pauseSource(sourceId: string, body: { reason: string }) {
        return post<{ source: SourceView }>(`${sourcesPath}/${encodeURIComponent(sourceId)}/pause`, body);
    },
    /** 恢复来源。 */
    resumeSource(sourceId: string) {
        return post<{ source: SourceView }>(`${sourcesPath}/${encodeURIComponent(sourceId)}/resume`, {});
    },
    /** 某个来源下的死信列表。 */
    listSourceDeadLetters(sourceId: string, options: { state?: string; limit?: number; offset?: number } = {}, signal?: AbortSignal) {
        return apiJson<{ items: DeadLetter[]; total: number }>(`${sourcesPath}/${encodeURIComponent(sourceId)}/dead-letters${query(options)}`, {
            signal, headers: getApiHeaders(), cache: 'no-store',
        });
    },
    /** 全部死信列表（采集队列）。 */
    listDeadLetters(options: { state?: string; limit?: number; offset?: number } = {}, signal?: AbortSignal) {
        return apiJson<{ items: DeadLetter[]; total: number }>(`${collectionPath}/dead-letters${query(options)}`, {
            signal, headers: getApiHeaders(), cache: 'no-store',
        });
    },
    /** 重试死信。 */
    retryDeadLetter(deadLetterId: string) {
        return post<{ deadLetter: DeadLetter; task: CollectionTask }>(`${collectionPath}/dead-letters/${encodeURIComponent(deadLetterId)}/retry`, {});
    },
    /** 丢弃死信。 */
    discardDeadLetter(deadLetterId: string) {
        return post<{ deadLetter: DeadLetter }>(`${collectionPath}/dead-letters/${encodeURIComponent(deadLetterId)}/discard`, {});
    },
};

export default resourceSourcesApi;
