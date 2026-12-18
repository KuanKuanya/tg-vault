import { apiJson } from './httpClient';
import { getApiHeaders } from './clients/clientHeaders';

/**
 * M6 图片管理接口封装。
 *
 * 覆盖「图片物理内容（blob）→ 使用关系（usage）→ 识别结果（analysis）→ 公开预览与图集」，
 * 供浏览器端「图片管理」页面完成按 usage 的审核、封面、预览签发/撤销、分析采纳与图集整理。
 *
 * 关键约定：
 * - 审核以 usage 为单位：同一 blob 被多个来源复用时，每个 usage 的授权与审核状态互相独立。
 * - 公开预览地址一律使用后端返回的 URL，不在前端按 blob id 拼接。
 * - 批量审核默认 dry-run：只统计会处理多少条，不会直接改写任何 usage。
 */

/** 图片审核状态。 */
export type ImageReviewState = 'approved' | 'rejected' | 'quarantined';

/** 图片物理内容（内容寻址，一份内容只存一份）。 */
export interface ImageBlob {
    id: string;
    sha256?: string | null;
    phash?: string | null;
    width?: number | null;
    height?: number | null;
    format?: string | null;
    sizeBytes?: number | null;
    state?: string | null;
    storageRef?: string | null;
}

/** 图片使用关系：一个物理内容在某个来源/作品下的独立授权与审核记录。 */
export interface ImageUsage {
    id: string;
    blobId?: string | null;
    sourceId?: string | null;
    sourceKind?: string | null;
    candidateId?: string | null;
    editionId?: string | null;
    imageRole?: string | null;
    groupKey?: string | null;
    sortOrder?: number | null;
    reviewState?: string | null;
    /**
     * 授权范围：后端是 jsonb，可能返回对象。
     * 渲染时必须转成文本 —— 直接把对象当 React 子节点会整页崩掉。
     */
    authorizationScope?: Record<string, unknown> | string | null;
    origin?: string | null;
    createdAt?: string | null;
}

/** 图片识别结果（按模型/词表版本留存）。 */
export interface ImageAnalysis {
    id: string;
    imageId?: string | null;
    usageId?: string | null;
    state?: string | null;
    model?: string | null;
    promptVersion?: string | null;
    schemaVersion?: string | null;
    taxonomyVersion?: string | null;
    summary?: string | null;
    labels?: string[] | null;
    flags?: string[] | null;
    createdAt?: string | null;
}

/** 公开预览（后端签发，撤销需带原因）。 */
export interface ImagePreview {
    id: string;
    usageId?: string | null;
    /** 后端返回的预览地址；前端不得自行拼接。 */
    url?: string | null;
    variant?: string | null;
    maxEdge?: number | null;
    state?: string | null;
    revokedAt?: string | null;
    createdAt?: string | null;
}

/** 图集清单条目。 */
export interface GalleryManifestEntry {
    usageId: string;
    imageId: string;
    relativePath: string;
    role: string;
    width: number | null;
    height: number | null;
    format: string | null;
    sizeBytes: number | null;
    sha256: string | null;
    sourceKind: string | null;
    analysisId: string | null;
    derivativeOf: string | null;
}

/** 图集清单。 */
export interface GalleryManifest {
    assetSetId: string;
    contentKind: 'IMAGE_GALLERY';
    contentFingerprint: string | null;
    entries: GalleryManifestEntry[];
}

/** 重复簇（物理内容层面的相似/重复分组）。 */
export interface ImageDuplicateCluster {
    id?: string | null;
    clusterKind?: string | null;
    representativeBlobId?: string | null;
    memberBlobIds?: string[] | null;
    usageCount?: number | null;
    reason?: string | null;
}

/** usage 列表过滤条件。 */
export interface ImageUsageFilter {
    sourceId?: string;
    candidateId?: string;
    editionId?: string;
    reviewState?: string;
    imageRole?: string;
    limit?: number;
    offset?: number;
}

const imagesPath = '/api/resource-images';

function post<Result>(path: string, body: unknown) {
    return apiJson<Result>(path, {
        method: 'POST', body: JSON.stringify(body),
        headers: getApiHeaders({ 'Content-Type': 'application/json' }),
    });
}

function del<Result>(path: string, body: unknown) {
    return apiJson<Result>(path, {
        method: 'DELETE', body: JSON.stringify(body),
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

export const resourceImagesApi = {
    /** 列出图片物理内容。 */
    listBlobs(filter: { sha256?: string; phash?: string; state?: string; limit?: number } = {}, signal?: AbortSignal) {
        return apiJson<{ items: ImageBlob[] }>(`${imagesPath}/blobs${query(filter)}`, {
            signal, headers: getApiHeaders(), cache: 'no-store',
        });
    },
    /** 读取一个物理内容及其全部使用关系。 */
    getBlob(blobId: string, signal?: AbortSignal) {
        return apiJson<{ blob: ImageBlob; usages: ImageUsage[] }>(`${imagesPath}/blobs/${encodeURIComponent(blobId)}`, {
            signal, headers: getApiHeaders(), cache: 'no-store',
        });
    },
    /** 列出使用关系。 */
    listUsages(filter: ImageUsageFilter = {}, signal?: AbortSignal) {
        return apiJson<{ items: ImageUsage[]; total: number }>(`${imagesPath}/usages${query({
            sourceId: filter.sourceId,
            candidateId: filter.candidateId,
            editionId: filter.editionId,
            reviewState: filter.reviewState,
            imageRole: filter.imageRole,
            limit: filter.limit,
            offset: filter.offset,
        })}`, { signal, headers: getApiHeaders(), cache: 'no-store' });
    },
    /** 读取一个使用关系，含物理内容、识别结果与公开预览。 */
    getUsage(usageId: string, signal?: AbortSignal) {
        return apiJson<{ usage: ImageUsage; blob: ImageBlob; analyses: ImageAnalysis[]; previews: ImagePreview[] }>(
            `${imagesPath}/usages/${encodeURIComponent(usageId)}`, { signal, headers: getApiHeaders(), cache: 'no-store' },
        );
    },
    /** 审核一个使用关系（审核以 usage 为单位）。 */
    reviewUsage(usageId: string, body: { reviewState: ImageReviewState; reason: string; analysisId?: string }) {
        return post<{ usage: ImageUsage }>(`${imagesPath}/usages/${encodeURIComponent(usageId)}/review`, body);
    },
    /** 把一个使用关系设为封面。 */
    setCover(usageId: string, body: { editionId: string }) {
        return post<{ usage: ImageUsage; coverUrl: string }>(`${imagesPath}/usages/${encodeURIComponent(usageId)}/cover`, body);
    },
    /** 签发公开预览。 */
    issuePreview(usageId: string, body: { variant: string; maxEdge: number }) {
        return post<{ preview: ImagePreview }>(`${imagesPath}/usages/${encodeURIComponent(usageId)}/preview`, body);
    },
    /** 撤销公开预览。 */
    revokePreview(previewId: string, body: { reason: string }) {
        return del<{ preview: ImagePreview }>(`${imagesPath}/previews/${encodeURIComponent(previewId)}`, body);
    },
    /** 列出识别结果。 */
    listAnalyses(filter: { imageId?: string; state?: string } = {}, signal?: AbortSignal) {
        return apiJson<{ items: ImageAnalysis[] }>(`${imagesPath}/analyses${query(filter)}`, {
            signal, headers: getApiHeaders(), cache: 'no-store',
        });
    },
    /** 采纳一条识别结果到指定使用关系。 */
    adoptAnalysis(analysisId: string, body: { usageId: string }) {
        return post<{ usage: ImageUsage }>(`${imagesPath}/analyses/${encodeURIComponent(analysisId)}/adopt`, body);
    },
    /** 创建图集（IMAGE_GALLERY 资产集）。 */
    createGallery(body: { editionId: string; groupKey: string; usageIds: string[] }) {
        return post<{ assetSetId: string; manifest: GalleryManifest }>(`${imagesPath}/galleries`, body);
    },
    /** 读取图集清单。 */
    getGalleryManifest(assetSetId: string, signal?: AbortSignal) {
        return apiJson<{ manifest: GalleryManifest }>(`${imagesPath}/galleries/${encodeURIComponent(assetSetId)}/manifest`, {
            signal, headers: getApiHeaders(), cache: 'no-store',
        });
    },
    /** 列出重复簇。 */
    listDuplicates(filter: { imageId?: string; clusterKind?: string } = {}, signal?: AbortSignal) {
        return apiJson<{ items: ImageDuplicateCluster[] }>(`${imagesPath}/duplicates${query(filter)}`, {
            signal, headers: getApiHeaders(), cache: 'no-store',
        });
    },
};

export default resourceImagesApi;
