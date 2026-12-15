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
    enqueuePublish(candidateId: string) {
        return json<PublishReceipt>(outboxPath, { method: 'POST', body: JSON.stringify({ candidateId }) });
    },
    retryPublish(eventId: string) {
        return json<PublishReceipt>(`${outboxPath}/${encodeURIComponent(eventId)}/retry`, { method: 'POST' });
    },
    async listSources(signal?: AbortSignal) {
        return items(await json<Collection<ResourceSource>>('/api/resource-sources', { signal }));
    },
};
export default resourceApi;
