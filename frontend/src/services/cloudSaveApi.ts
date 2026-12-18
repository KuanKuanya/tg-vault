import { apiJson } from './httpClient';
import { getApiHeaders } from './clients/clientHeaders';

export type Drive = 'quark' | 'baidu';
export type DriveConnection = { label: string; status: 'connected' | 'expired' | 'legacy' };
type LoginFlow = { flowId: string; qrImage: string; expiresAt: string };
type LoginStatus = { status: 'waiting' | 'scanned' | 'connected' | 'expired' };
type Target = { provider: Drive; folder: string };
type Batch = Target & { ids: string[] };
type Rule = Target & { sourceId: string; account: string };
type TaskStatus = 'pending' | 'running' | 'completed' | 'failed' | 'unknown' | 'cancelled';
export interface SaveOverview {
    accounts: Partial<Record<Drive, string>>;
    connections: Partial<Record<Drive, DriveConnection>>;
    rules: (Rule & { revision: string })[];
    tasks: (Target & { id: string; title: string; account: string; status: TaskStatus; error: string | null;
        automatic: boolean; updatedAt: string; stage: string; relayProvider?: Drive | null })[];
    more: boolean;
    counts: Partial<Record<TaskStatus, number>>;
}
export interface SavePreview {
    token: string;
    items: { id: string; title: string; folder: string; relay?: { provider: Drive; account: string } }[];
    skipped: { excluded: number; invalid: number; duplicate: number };
    existing: number;
    queued: number;
    relayed: number;
}

function request<Result>(path: string, body?: object, signal?: AbortSignal) {
    return apiJson<Result>(`/api/resource-cloud-saves${path}`, { method: body ? 'POST' : 'GET',
        body: JSON.stringify(body), headers: getApiHeaders({ 'Content-Type': 'application/json' }), cache: 'no-store', signal });
}

export const cloudSaveApi = {
    startLogin: (provider: Drive) => request<LoginFlow>('/login/start', { provider }),
    pollLogin: (flowId: string, signal: AbortSignal) => request<LoginStatus>('/login/poll', { flowId }, signal),
    cancelLogin: (flowId: string) => request('/login/cancel', { flowId }),
    probe: (provider: Drive, label: string) => request('/connection/probe', { provider, label }),
    disconnect: (provider: Drive, label: string) => request('/connection/disconnect', { provider, label }),
    list: (offset: number, attention: boolean, signal: AbortSignal) => request<SaveOverview>(`?offset=${offset}&attention=${attention}`, undefined, signal),
    preview: (batch: Batch) => request<SavePreview>('/preview', batch),
    submit: (batch: Batch, token: string) => request<SavePreview>('/submit', { ...batch, token }),
    enable: (rule: Rule) => request('/rules', rule),
    disable: (sourceId: string, provider: Drive, revision: string) => request('/rules/disable', { sourceId, provider, revision }),
    update: (id: string, operation: 'retry' | 'recheck' | 'complete' | 'cancel') => request(`/${id}/${operation}`, {}),
};
