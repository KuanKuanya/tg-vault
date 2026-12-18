import { apiJson } from './httpClient';
import { getApiHeaders } from './clients/clientHeaders';

export interface HaloSyncCountRow {
    provider?: string;
    state: string;
    count: number;
}

export interface HaloShareRecord {
    id: string;
    candidateId: string;
    title: string | null;
    provider: string;
    state: string;
    shareUrl: string | null;
    lastErrorCode: string | null;
    lastError: string | null;
    updatedAt: string;
}

export interface HaloOutboxRecord {
    id: string;
    candidateId: string;
    title: string | null;
    state: string;
    attempts: number;
    lastErrorCode: string | null;
    createdAt: string;
    updatedAt: string;
}

export interface HaloSyncStatus {
    configured: boolean;
    enabled: boolean;
    origin: string;
    autoArticle: boolean;
    hasPlatformToken: boolean;
    hasImportToken: boolean;
    corrupted: boolean;
    workerRunning: boolean;
    stats: {
        approved: number;
        shares: Array<HaloSyncCountRow & { provider: string }>;
        outbox: HaloSyncCountRow[];
    };
    recentShares: HaloShareRecord[];
    recentOutbox: HaloOutboxRecord[];
}

export interface HaloSettingsInput {
    origin?: string;
    platformToken?: string;
    enabled?: boolean;
    autoArticle?: boolean;
}

export interface HaloSyncResult {
    candidates: number;
    queued: number;
    events: number;
    skipped: number;
    errors: number;
    workerRunning: boolean;
}

function request<Result>(path: string, init: RequestInit = {}) {
    const headers = getApiHeaders({
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers as Record<string, string> | undefined),
    });
    return apiJson<Result>(`/api/halo-sync${path}`, { ...init, headers, cache: 'no-store' });
}

export const haloApi = {
    getSettings: () => request<HaloSyncStatus>('/settings'),
    saveSettings: (input: HaloSettingsInput) => request<HaloSyncStatus>('/settings', {
        method: 'PUT',
        body: JSON.stringify(input),
    }),
    sync: () => request<HaloSyncResult>('/sync', { method: 'POST', body: '{}' }),
};
