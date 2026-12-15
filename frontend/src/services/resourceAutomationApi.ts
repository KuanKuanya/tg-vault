import { apiJson } from './httpClient';
import { getApiHeaders } from './clients/clientHeaders';

export type AutomationAction = 'analyzeLocal' | 'sendToModel' | 'copy' | 'modify' | 'insertAds' | 'redistribute' | 'commercialUse';
export type AutomationPolicy = {
    scope: { siteKey: string; resourceTypes: string[]; validFrom: string | null; validUntil: string | null };
    actions: Partial<Record<AutomationAction, 'allow' | 'deny' | 'review'>>;
    rightsEvidence: null | { ref: string; actions: AutomationAction[]; validFrom: string; validUntil: string };
};
export type Page<T> = { items: T[]; total: number; limit: number; offset: number };
export type PolicyRevision = { policyRevisionId: string; revision: number; policy: AutomationPolicy; reason: string; createdBy: string; createdAt: string };
export type PolicyList = Page<PolicyRevision> & { latestRevision: number; boundPolicyRevisionId: string | null; gates: Gate[] };
export type Gate = { scopeKey: string; gateVersion: number; mode: 'paused' | 'shadow'; policyRevisionId: string | null; afterMessageId: number | null };
export type Assessment = {
    id: string; sourceRevisionId: string; candidateId: string; sourceId: string; revision: number;
    policyRevisionId: string | null; evaluatorVersion: string; summary: string;
    actionResults: Record<string, { decision: string; reasons: string[] }>;
    evidence: Array<{ field: string; value: unknown }>; createdAt: string; replayBatchId?: string | null; isCurrent?: boolean;
};
export type ReviewCase = {
    id: string; sourceId: string; candidateId?: string | null; cycle: number; version: number;
    state: string; reasonCode: string; action: string; affectedCount: number;
    firstSeenAt: string; lastSeenAt: string; until: string | null; reopenedFromId: string | null;
};
export type CaseDetail = { item: ReviewCase; members: Page<{ candidateId: string; assessmentId: string; evidence: unknown; current: boolean }>; history: unknown[] };
export type PreviewResult = { sampleCount: number; summaryCounts: Record<string, number>; reasonCounts: Record<string, number>; insufficientCount: number };

function request<T>(path: string, init: RequestInit = {}, idempotencyKey?: string) {
    return apiJson<T>(path, { ...init, cache: 'no-store', headers: getApiHeaders({
        'Content-Type': 'application/json', ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    }) });
}
function params(values: Record<string, string | number | boolean | undefined>) {
    const query = new URLSearchParams();
    Object.entries(values).forEach(([key, value]) => { if (value !== undefined && value !== '') query.set(key, String(value)); });
    return query.toString();
}
const json = (body: unknown) => JSON.stringify(body);

const resourceAutomationApi = {
    policies(sourceId: string, offset = 0) {
        return request<PolicyList>(`/api/resource-sources/${encodeURIComponent(sourceId)}/automation-policy?${params({ limit: 20, offset })}`);
    },
    savePolicy(sourceId: string, body: { expectedRevision: number; policy: AutomationPolicy; reason: string }, key: string) {
        return request<{ policyRevisionId: string; revision: number }>(`/api/resource-sources/${encodeURIComponent(sourceId)}/automation-policy`, { method: 'POST', body: json(body) }, key);
    },
    preview(sourceId: string, policy: AutomationPolicy, sourceRevisionIds: string[]) {
        return request<PreviewResult>(`/api/resource-sources/${encodeURIComponent(sourceId)}/automation-policy/preview`, { method: 'POST', body: json({ policy, sourceRevisionIds }) });
    },
    gates(scopeKey: string, offset = 0) {
        return request<Page<Gate> & { current: Gate }>(`/api/resource-automation/gates?${params({ scopeKey, limit: 20, offset })}`);
    },
    setGate(body: { scopeKey: string; expectedGateVersion: number; mode: Gate['mode']; reason: string; policyRevisionId?: string | null; afterMessageId?: number }, key: string) {
        return request<Gate>(`/api/resource-automation/gates`, { method: 'POST', body: json(body) }, key);
    },
    assessments(options: { sourceId: string; offset: number }) {
        return request<Page<Assessment>>(`/api/resource-shadow-assessments?${params({ sourceId: options.sourceId, limit: 20, offset: options.offset })}`);
    },
    replay(sourceId: string, sourceRevisionIds: string[], reason: string, key: string) {
        return request<{ replayBatchId: string; count: number; assessmentIds: string[] }>('/api/resource-shadow-assessments/replay', { method: 'POST', body: json({ sourceId, sourceRevisionIds, reason }) }, key);
    },
    cases(options: { sourceId?: string; state?: string; currentOnly: boolean; offset: number }) {
        return request<Page<ReviewCase>>(`/api/resource-review-cases?${params({ sourceId: options.sourceId, state: options.state, currentOnly: options.currentOnly, limit: 20, offset: options.offset })}`);
    },
    caseDetail(id: string, offset = 0) {
        return request<CaseDetail>(`/api/resource-review-cases/${encodeURIComponent(id)}?${params({ limit: 20, offset })}`);
    },
    resolveCase(id: string, body: { expectedVersion: number; decision: 'resolve' | 'dismiss' | 'snooze'; reason: string; until?: string }, key: string) {
        return request<{ id: string; cycle: number; state: string; version: number; until: string | null }>(`/api/resource-review-cases/${encodeURIComponent(id)}/resolve`, { method: 'POST', body: json(body) }, key);
    },
};

export default resourceAutomationApi;
