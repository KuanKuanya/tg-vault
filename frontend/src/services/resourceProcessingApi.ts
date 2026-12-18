import { apiJson, apiRequest } from './httpClient';
import { getApiHeaders } from './clients/clientHeaders';
import type { ResourceCandidate } from './resourceApi';

export interface LocalFile {
    fileId: string;
    name: string;
    sizeBytes: number;
}

export interface AssetSet {
    assetSetId: string;
    kind: 'ORIGINAL' | 'CLEANED' | 'BRANDED';
    version: number;
    files: {
        assetId: string;
        fileId: string | null;
        relativePath: string;
        role: 'FILE' | 'COVER' | 'AD_INSERT';
        sizeBytes: number;
    }[];
}

export interface AssetInventory {
    current: AssetSet | null;
    adSets: AssetSet[];
    manualShares?: {
        revision: string;
        verifiedAt: string;
        expiresAt: string;
        shares: { provider: 'baidu' | 'quark'; url: string; extractionCode: string | null }[];
    };
}

export interface ScanPreview {
    processingTaskId: string;
    scanVersion: string;
    items: { assetId: string; relativePath: string; disposition: 'KEEP' | 'QUARANTINE'; ruleId: string | null }[];
}

/** 植入计划种类：仅广告 / 仅免责声明 / 混合。 */
export type InsertionPlanKind = 'AD_INSERT' | 'DISCLAIMER_INSERT' | 'MIXED';

export interface InsertionPolicy {
    /** 广告素材集 ID：AD_INSERT / MIXED 必填，DISCLAIMER_INSERT 必须不传。 */
    adAssetSetId?: string;
    /** 免责声明品牌资产 ID：DISCLAIMER_INSERT / MIXED 必填，AD_INSERT 必须不传。 */
    brandAssetId?: string;
    /** 植入种类，缺省 AD_INSERT。 */
    planKind?: InsertionPlanKind;
    targetDirectory: string;
    maxDepth: number;
    directoryKeywords: string[];
    selection: 'ALL' | 'RANDOM';
    count?: number;
    conflictPolicy: 'SKIP' | 'RENAME' | 'REPLACE';
}

interface InsertionDecision {
    relativePath: string;
    conflictResult: 'NONE' | 'RENAMED' | 'SKIPPED' | 'REPLACED';
    replacedAssetId?: string;
}

/** 免责声明落点决策。 */
export interface DisclaimerInsertionDecision {
    relativePath: string;
    renamed: boolean;
    index: number | null;
    conflictPath: string | null;
}

export interface InsertionPreview {
    insertionPlanId: string;
    planVersion: string;
    planKind?: InsertionPlanKind;
    result: {
        additions: InsertionDecision[];
        skipped: InsertionDecision[];
        replacedAssetIds: string[];
        disclaimerDecisions?: DisclaimerInsertionDecision[];
        disclaimerSha256?: string;
        disclaimerSizeBytes?: number;
        brandAssetId?: string;
        brandAssetVersion?: number;
    };
}

/** BRANDED 成品校验摘要（字段可能缺失，按后端实际写入的摘要展示）。 */
export interface InsertionValidationSummary {
    planKind?: string;
    totalItems?: number;
    insertItems?: number;
    replaceItems?: number;
    skipItems?: number;
    adItems?: number;
    disclaimerItems?: number;
    manifestFileCount?: number;
    missingPaths?: string[];
    sha256Mismatches?: string[];
    unsafePaths?: string[];
    duplicatePaths?: string[];
    invalidParenNames?: string[];
    policyViolations?: string[];
    unreadableDisclaimers?: string[];
    failureCodes?: string[];
}

/** 确认植入的返回体（含成品校验结论）。 */
export interface InsertionConfirmation {
    outputVersion: number;
    outputAssetSetId?: string;
    validationState?: 'PASSED' | 'FAILED';
    validationSummary?: InsertionValidationSummary;
}

export interface VideoTask {
    processingTaskId: string;
    state: 'QUEUED' | 'RUNNING' | 'READY' | 'FAILED' | 'CANCELLED';
    outputAssetSetId: string | null;
    lastErrorCode: string | null;
}

function post<Result>(path: string, body: object, key?: string) {
    return apiJson<Result>(path, {
        method: 'POST', body: JSON.stringify(body),
        headers: getApiHeaders({ 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) }),
    });
}

const assetsPath = '/api/resource-assets';
const processingPath = '/api/resource-processing';
const videoPath = `${processingPath}/video-branding`;

export const processingApi = {
    replaceShares(candidate: ResourceCandidate, assetSetId: string, expectedRevision: string | null,
        shares: { url: string; extractionCode?: string }[]) {
        return post('/api/resource-publish/manual-shares', {
            candidateId: candidate.id, expectedReviewVersion: candidate.reviewVersion, assetSetId, expectedRevision, confirmed: true, shares,
        });
    },
    async download(candidateId: string, assets: AssetSet) {
        const params = new URLSearchParams({ candidateId, assetSetId: assets.assetSetId });
        const response = await apiRequest(`${assetsPath}/export?${params}`, { headers: getApiHeaders({ Accept: 'application/zip' }), cache: 'no-store' });
        const link = document.createElement('a');
        link.href = URL.createObjectURL(await response.blob());
        link.download = `resource-${assets.assetSetId}-v${assets.version}.zip`;
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    },
    inventory(candidateId: string, signal: AbortSignal) {
        return apiJson<AssetInventory>(`${assetsPath}/current?${new URLSearchParams({ candidateId })}`, { signal, headers: getApiHeaders(), cache: 'no-store' });
    },
    files(search: string, offset: number, signal: AbortSignal) {
        const params = new URLSearchParams({ search, offset: String(offset), limit: '30' });
        return apiJson<{ items: LocalFile[]; hasMore: boolean }>(`${assetsPath}/local-files?${params}`, { signal, headers: getApiHeaders(), cache: 'no-store' });
    },
    importFiles(candidate: ResourceCandidate, purpose: 'CONTENT' | 'AD_INSERT', files: { fileId: string; relativePath: string }[]) {
        return post<{ version: number }>(`${assetsPath}/import-local-batch`, {
            candidateId: candidate.id, expectedReviewVersion: candidate.reviewVersion, purpose,
            files: files.map(({ fileId, relativePath }) => ({ fileId, relativePath })),
        });
    },
    scan(assetSetId: string, mode: 'contains' | 'exact' | 'regex', patterns: string[], exceptions: string[], allowedExtensions: string[], maxDepth: number) {
        const policySnapshot = {
            rules: patterns.map((value, index) => ({ mode, value, id: String(index + 1), action: 'REVIEW' })),
            allowlist: exceptions.map(value => ({ mode: 'contains', value })), allowedExtensions, maxDepth,
        };
        return post<ScanPreview>(`${processingPath}/ad-scan`, { assetSetId, policySnapshot });
    },
    confirmScan({ processingTaskId, scanVersion }: ScanPreview, assetIds: string[]) {
        return post<{ outputVersion: number }>(`${processingPath}/${encodeURIComponent(processingTaskId)}/ad-scan/confirm`, {
            scanVersion, assetIds, action: assetIds.length ? 'QUARANTINE' : 'KEEP_ALL',
        });
    },
    plan(candidateId: string, assetSetId: string, policy: InsertionPolicy, key: string) {
        return post<InsertionPreview>(`${processingPath}/ad-insertion`, { candidateId, assetSetId, ...policy }, key);
    },
    confirmInsertion({ insertionPlanId, planVersion }: InsertionPreview, confirmedReplacementAssetIds: string[]) {
        return post<InsertionConfirmation>(`${processingPath}/ad-insertion/${encodeURIComponent(insertionPlanId)}/confirm`, {
            planVersion, confirmedReplacementAssetIds,
        });
    },
    composeVideo(candidateId: string, assetSetId: string, adAssetId: string, insertAtSeconds: number) {
        return post<VideoTask>(videoPath, { candidateId, assetSetId, adAssetId, insertAtSeconds });
    },
    videoStatus(taskId: string, signal: AbortSignal) {
        return apiJson<VideoTask>(`${videoPath}/${encodeURIComponent(taskId)}`, { headers: getApiHeaders(), signal, cache: 'no-store' });
    },
    cancelVideo(taskId: string) {
        return post<VideoTask>(`${videoPath}/${encodeURIComponent(taskId)}/cancel`, {});
    },
};
