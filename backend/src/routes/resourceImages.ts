import { Router, type Request, type Response } from 'express';
import { requireAuth } from './auth.js';
import { pool } from '../db/index.js';
import { CollectorError } from '../services/resource/adapters/collectorTypes.js';
import {
    adoptImageAnalysis,
    getImageAnalysis,
    getImageBlob,
    getImageUsage,
    listImageAnalyses,
    listImageBlobs,
    listImageUsages,
    reviewImageUsage,
    setCoverUsage,
    type ImageAnalysisRecord,
    type ImageBlobRecord,
    type ImageUsageRecord,
} from '../services/resource/imageAssetService.js';
import {
    issuePublicPreview,
    listPublicPreviews,
    revokePublicPreview,
    type PublicPreviewRecord,
} from '../services/resource/imagePublicPreviewService.js';
import { buildGalleryAssetSet, getGalleryManifest, type GalleryManifest } from '../services/resource/galleryService.js';
import { findImageDuplicates, listImageDuplicateClusters } from '../services/resource/imageDedupService.js';
import { enqueueImageAnalysis } from '../services/resource/imageAnalysisService.js';
import { ingestImages, type ImageIngestItem } from '../services/resource/imageIngestService.js';

/**
 * M6 图片管理接口。
 *
 * 三层模型：物理内容（blob）→ 使用关系（usage）→ 识别结果（analysis）。
 * 审核、授权与下架都以 usage 为单位：同一 blob 被多个来源复用时互不影响。
 */

const router = Router();
router.use(requireAuth);
router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function requireUuid(value: unknown, field: string): string {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!UUID_PATTERN.test(text)) throw new CollectorError(`${field} 无效`, 400, 'INVALID_INPUT');
    return text.toLowerCase();
}

function optionalString(value: unknown): string | null {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function sendError(res: Response, error: unknown) {
    if (error instanceof CollectorError) {
        return res.status(error.statusCode).json({ error: error.message, code: error.code });
    }
    console.error('图片接口失败:', error);
    return res.status(500).json({ error: '图片操作失败', code: 'IMAGE_OPERATION_FAILED' });
}

function toBlobView(blob: ImageBlobRecord) {
    return {
        id: blob.id,
        sha256: blob.sha256,
        phash: blob.phash,
        width: blob.width,
        height: blob.height,
        format: blob.format,
        mimeType: blob.mimeType,
        sizeBytes: blob.sizeBytes,
        state: blob.state,
        preprocessState: blob.preprocessState,
        storageRef: blob.fileId,
        thumbnailRef: blob.thumbnailFileId,
    };
}

function toUsageView(usage: ImageUsageRecord, sourceKind: string | null = null) {
    return {
        id: usage.id,
        blobId: usage.imageId,
        imageId: usage.imageId,
        sourceId: usage.sourceId,
        sourceKind,
        candidateId: usage.candidateId,
        editionId: usage.editionId,
        assetId: usage.assetId,
        imageRole: usage.imageRole,
        groupKey: usage.groupKey,
        sortOrder: usage.sortOrder,
        reviewState: usage.reviewState,
        reviewVersion: usage.reviewVersion,
        authorizationScope: usage.authorizationScope,
        origin: usage.origin,
        approvedAnalysisId: usage.approvedAnalysisId,
        createdAt: usage.createdAt,
        updatedAt: usage.updatedAt,
    };
}

function toAnalysisView(analysis: ImageAnalysisRecord, usageId: string | null = null) {
    const labels = Array.isArray(analysis.tags)
        ? analysis.tags.map(tag => String(tag))
        : Object.keys(analysis.labels ?? {});
    const flags: string[] = [];
    if (analysis.nsfwLabel && analysis.nsfwLabel !== 'safe') flags.push(`nsfw:${analysis.nsfwLabel}`);
    if (analysis.watermarkFlag) flags.push('watermark');
    if (analysis.adScore && Number(analysis.adScore) > 0.5) flags.push('ad');
    if (analysis.state === 'failed' || analysis.state === 'dead') flags.push(`analysis:${analysis.state}`);
    return {
        id: analysis.id,
        imageId: analysis.imageId,
        usageId,
        state: analysis.state,
        model: analysis.model,
        modelVersion: analysis.modelVersion,
        promptVersion: analysis.promptVersion,
        schemaVersion: analysis.schemaVersion,
        taxonomyVersion: analysis.taxonomyVersion,
        summary: analysis.ocrText,
        labels,
        flags,
        qualityScore: analysis.qualityScore,
        nsfwLabel: analysis.nsfwLabel,
        adScore: analysis.adScore,
        watermarkFlag: analysis.watermarkFlag,
        createdAt: analysis.createdAt,
    };
}

function toPreviewView(preview: PublicPreviewRecord) {
    return {
        id: preview.id,
        usageId: preview.usageId,
        imageId: preview.imageId,
        url: `/thumbnails/${preview.publicToken}`,
        publicToken: preview.publicToken,
        variant: preview.variant,
        maxEdge: preview.maxEdge,
        state: preview.state,
        authorized: preview.authorized,
        revokedAt: preview.revokedAt,
        createdAt: preview.createdAt,
    };
}

function toIngestItemView(item: ImageIngestItem) {
    return {
        mediaRef: item.mediaRef,
        imageId: item.imageId,
        sha256: item.sha256,
        usageId: item.usageId,
        imageRole: item.imageRole,
        reviewState: item.reviewState,
        analysisId: item.analysisId,
        reused: item.reused,
        state: item.state,
    };
}

function toManifestView(manifest: GalleryManifest) {
    return {
        assetSetId: manifest.assetSetId,
        contentKind: manifest.contentKind,
        contentFingerprint: manifest.contentFingerprint,
        status: manifest.status,
        isCurrent: manifest.isCurrent,
        editionId: manifest.editionId,
        candidateId: manifest.candidateId,
        entries: manifest.entries.map(entry => ({
            usageId: entry.usageId,
            imageId: entry.imageId,
            assetId: entry.assetId,
            relativePath: entry.relativePath,
            role: entry.role,
            width: entry.width,
            height: entry.height,
            format: entry.format,
            sizeBytes: entry.sizeBytes,
            sha256: entry.sha256,
            sourceKind: null,
            sourceId: entry.sourceId,
            origin: entry.origin,
            groupKey: entry.groupKey,
            sortOrder: entry.sortOrder,
            analysisId: entry.analysisId,
            derivativeOf: entry.derivativeFileId,
            derivativeRelation: entry.derivativeRelation,
        })),
    };
}

async function sourceKindOf(sourceId: string | null): Promise<string | null> {
    if (!sourceId) return null;
    const result = await pool.query<{ kind: string }>(
        'SELECT kind FROM resource_sources WHERE id = $1::uuid', [sourceId]);
    return result.rows[0]?.kind ?? null;
}

/** 物理内容列表。 */
router.get('/blobs', async (req: Request, res: Response) => {
    try {
        const result = await listImageBlobs(pool, {
            sha256: optionalString(req.query.sha256),
            state: optionalString(req.query.state),
            limit: Number(req.query.limit ?? 50),
            offset: Number(req.query.offset ?? 0),
        });
        return res.json({ items: result.items.map(toBlobView) });
    } catch (error) { return sendError(res, error); }
});

/** 物理内容详情 + 全部使用关系。 */
router.get('/blobs/:blobId', async (req: Request, res: Response) => {
    try {
        const blobId = requireUuid(req.params.blobId, '图片 ID');
        const blob = await getImageBlob(pool, blobId);
        if (!blob) return res.status(404).json({ error: '图片物理内容不存在', code: 'IMAGE_BLOB_NOT_FOUND' });
        const usages = await listImageUsages(pool, { imageId: blobId, limit: 200 });
        const items = await Promise.all(usages.items.map(async usage => (
            toUsageView(usage, await sourceKindOf(usage.sourceId))
        )));
        return res.json({ blob: toBlobView(blob), usages: items });
    } catch (error) { return sendError(res, error); }
});

/** 使用关系列表。 */
router.get('/usages', async (req: Request, res: Response) => {
    try {
        const result = await listImageUsages(pool, {
            sourceId: optionalString(req.query.sourceId),
            candidateId: optionalString(req.query.candidateId),
            editionId: optionalString(req.query.editionId),
            imageId: optionalString(req.query.imageId),
            reviewState: optionalString(req.query.reviewState),
            limit: Number(req.query.limit ?? 50),
            offset: Number(req.query.offset ?? 0),
        });
        const items = await Promise.all(result.items.map(async usage => (
            toUsageView(usage, await sourceKindOf(usage.sourceId))
        )));
        return res.json({ items, total: result.total });
    } catch (error) { return sendError(res, error); }
});

/** 使用关系详情：物理内容 + 识别结果 + 公开预览。 */
router.get('/usages/:usageId', async (req: Request, res: Response) => {
    try {
        const usageId = requireUuid(req.params.usageId, '图片使用关系 ID');
        const usage = await getImageUsage(pool, usageId);
        if (!usage) return res.status(404).json({ error: '图片使用关系不存在', code: 'IMAGE_USAGE_NOT_FOUND' });
        const blob = await getImageBlob(pool, usage.imageId);
        const analyses = await listImageAnalyses(pool, { imageId: usage.imageId, limit: 50 });
        const previews = await listPublicPreviews(pool, { usageId });
        return res.json({
            usage: toUsageView(usage, await sourceKindOf(usage.sourceId)),
            blob: blob ? toBlobView(blob) : null,
            analyses: analyses.map(analysis => toAnalysisView(analysis, usage.id)),
            previews: previews.map(toPreviewView),
        });
    } catch (error) { return sendError(res, error); }
});

/** 审核使用关系（审核以 usage 为单位）。 */
router.post('/usages/:usageId/review', async (req: Request, res: Response) => {
    try {
        const usageId = requireUuid(req.params.usageId, '图片使用关系 ID');
        const body = (req.body ?? {}) as Record<string, unknown>;
        const reviewState = typeof body.reviewState === 'string' ? body.reviewState : '';
        const usage = await reviewImageUsage(pool, usageId, {
            reviewState,
            reason: optionalString(body.reason),
            analysisId: optionalString(body.analysisId),
        });
        return res.json({ usage: toUsageView(usage, await sourceKindOf(usage.sourceId)) });
    } catch (error) { return sendError(res, error); }
});

/** 设为封面（只允许已审核通过的使用关系）。 */
router.post('/usages/:usageId/cover', async (req: Request, res: Response) => {
    try {
        const usageId = requireUuid(req.params.usageId, '图片使用关系 ID');
        const body = (req.body ?? {}) as Record<string, unknown>;
        const usage = await setCoverUsage(pool, usageId, {
            editionId: optionalString(body.editionId),
        });
        const blob = await getImageBlob(pool, usage.imageId);
        const previews = await listPublicPreviews(pool, { usageId, state: 'active' });
        const coverUrl = previews[0]
            ? `/thumbnails/${previews[0].publicToken}`
            : blob?.relativePath ?? null;
        return res.json({ usage: toUsageView(usage, await sourceKindOf(usage.sourceId)), coverUrl });
    } catch (error) { return sendError(res, error); }
});

/** 签发公开预览。 */
router.post('/usages/:usageId/preview', async (req: Request, res: Response) => {
    try {
        const usageId = requireUuid(req.params.usageId, '图片使用关系 ID');
        const body = (req.body ?? {}) as Record<string, unknown>;
        const preview = await issuePublicPreview(pool, {
            usageId,
            variant: typeof body.variant === 'string' ? body.variant : 'thumbnail',
            maxEdge: typeof body.maxEdge === 'number' ? body.maxEdge : undefined,
        });
        return res.status(201).json({ preview: toPreviewView(preview) });
    } catch (error) { return sendError(res, error); }
});

/** 撤销公开预览。 */
router.delete('/previews/:previewId', async (req: Request, res: Response) => {
    try {
        const previewId = requireUuid(req.params.previewId, '公开预览 ID');
        const body = (req.body ?? {}) as Record<string, unknown>;
        const preview = await revokePublicPreview(pool, previewId, {
            reason: optionalString(body.reason),
        });
        return res.json({ preview: toPreviewView(preview) });
    } catch (error) { return sendError(res, error); }
});

/** 识别结果列表。 */
router.get('/analyses', async (req: Request, res: Response) => {
    try {
        const analyses = await listImageAnalyses(pool, {
            imageId: optionalString(req.query.imageId),
            limit: Number(req.query.limit ?? 50),
        });
        return res.json({ items: analyses.map(analysis => toAnalysisView(analysis)) });
    } catch (error) { return sendError(res, error); }
});

/** 采纳识别结果到指定使用关系。 */
router.post('/analyses/:analysisId/adopt', async (req: Request, res: Response) => {
    try {
        const analysisId = requireUuid(req.params.analysisId, '识别结果 ID');
        const body = (req.body ?? {}) as Record<string, unknown>;
        const usageId = optionalString(body.usageId);
        if (!usageId) throw new CollectorError('缺少使用关系 ID', 400, 'INVALID_INPUT');
        const usage = await adoptImageAnalysis(pool, analysisId, requireUuid(usageId, '图片使用关系 ID'));
        return res.json({ usage: toUsageView(usage, await sourceKindOf(usage.sourceId)) });
    } catch (error) { return sendError(res, error); }
});

/**
 * 发起图片视觉分析（P1-03）。
 *
 * 只做记账与入队：登记一条版本化分析记录（pending）并把视觉推理排进 AI 队列；
 * 模型调用由 AI Worker 执行，成功后结论回写到分析记录（state='succeeded'）。
 * 只有成功结果可以被采纳（`POST /analyses/:analysisId/adopt`）。
 *
 * 缺能力时明确失败：AI 未开启 / 图片分析未开启 / 视觉模型未配置 / 图片字节不可读。
 */
router.post('/usages/:usageId/analysis', async (req: Request, res: Response) => {
    try {
        const usageId = requireUuid(req.params.usageId, '图片使用关系 ID');
        const result = await enqueueImageAnalysis({ db: pool, usageId });
        return res.status(201).json({
            analysis: toAnalysisView(result.analysis, usageId),
            job: {
                id: result.job.id,
                status: result.job.status,
                task: result.job.task,
                targetType: result.job.targetType,
                targetId: result.job.targetId,
                targetRevision: result.job.targetRevision,
            },
            analysisCreated: result.analysisCreated,
            jobCreated: result.jobCreated,
        });
    } catch (error) { return sendError(res, error); }
});

/**
 * 图片入库：受控媒体引用 → 物理内容 → 使用关系 → 待处理视觉分析。
 *
 * - 只接受**已登记的受控文件引用**（`files` 表 ID / 上传目录内路径 / 受控远端副本）；
 * - 幂等：同一来源同一媒体引用重复调用不会产生第二条使用关系；
 * - 审核状态固定为 `pending`（本接口不提供审核入口，审核走 `/usages/:usageId/review`）。
 */
router.post('/ingest', async (req: Request, res: Response) => {
    try {
        const body = (req.body ?? {}) as Record<string, unknown>;
        const sourceId = requireUuid(body.sourceId, '来源 ID');
        const mediaRefs = Array.isArray(body.mediaRefs) ? body.mediaRefs : null;
        if (!mediaRefs || mediaRefs.length === 0) {
            throw new CollectorError('缺少媒体引用列表', 400, 'INVALID_INPUT');
        }
        const scope = body.authorizationScope && typeof body.authorizationScope === 'object' && !Array.isArray(body.authorizationScope)
            ? body.authorizationScope as Record<string, unknown>
            : {};
        const result = await ingestImages({
            db: pool,
            sourceId,
            sourceRevisionId: optionalString(body.sourceRevisionId),
            candidateId: optionalString(body.candidateId),
            editionId: optionalString(body.editionId),
            assetId: optionalString(body.assetId),
            groupKey: optionalString(body.groupKey),
            authorizationScope: scope,
            media: mediaRefs,
        });
        return res.json({
            summary: result.summary,
            items: result.items.map(toIngestItemView),
            failures: result.failures,
            skipped: result.skipped,
            warnings: result.warnings,
        });
    } catch (error) { return sendError(res, error); }
});

/** 创建图集（IMAGE_GALLERY 资产集）。 */
router.post('/galleries', async (req: Request, res: Response) => {
    try {
        const body = (req.body ?? {}) as Record<string, unknown>;
        const usageIds = Array.isArray(body.usageIds)
            ? body.usageIds.filter((value): value is string => typeof value === 'string')
            : [];
        const result = await buildGalleryAssetSet(pool, {
            editionId: optionalString(body.editionId),
            groupKey: optionalString(body.groupKey),
            usageIds,
        });
        return res.status(201).json({
            assetSetId: result.assetSetId,
            manifest: toManifestView(result.manifest),
        });
    } catch (error) { return sendError(res, error); }
});

/** 图集清单。 */
router.get('/galleries/:assetSetId/manifest', async (req: Request, res: Response) => {
    try {
        const assetSetId = requireUuid(req.params.assetSetId, '资产集 ID');
        const manifest = await getGalleryManifest(pool, assetSetId);
        return res.json({ manifest: toManifestView(manifest) });
    } catch (error) { return sendError(res, error); }
});

/** 重复聚类（相似不等于相同，需人工确认）。 */
router.get('/duplicates', async (req: Request, res: Response) => {
    try {
        const imageId = optionalString(req.query.imageId);
        if (imageId) {
            const result = await findImageDuplicates(pool, { blobIds: [requireUuid(imageId, '图片 ID')] });
            return res.json({
                items: result.clusters.map(cluster => ({
                    id: cluster.id,
                    clusterKind: 'IMAGE',
                    representativeBlobId: cluster.representativeId,
                    memberBlobIds: cluster.memberIds,
                    usageCount: null,
                    reason: `pHash 汉明距离 ${cluster.minDistance}`,
                })),
            });
        }
        const clusters = await listImageDuplicateClusters(pool, {
            state: optionalString(req.query.state),
            limit: Number(req.query.limit ?? 50),
        });
        return res.json({
            items: clusters.map(cluster => ({
                id: cluster.id,
                clusterKind: 'IMAGE',
                representativeBlobId: cluster.members.find(member => member.role === 'PRIMARY')?.memberId ?? null,
                memberBlobIds: cluster.members.map(member => member.memberId),
                usageCount: null,
                reason: typeof cluster.evidence?.note === 'string' ? cluster.evidence.note : null,
            })),
        });
    } catch (error) { return sendError(res, error); }
});

export default router;
