import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { CollectorError } from './adapters/collectorTypes.js';
import { readAiConfig, type AiConfig } from './aiConfigService.js';
import { enqueueAiJob, loadAiTargetRevision, type AiJobRecord } from './aiJobService.js';
import { AI_PROMPT_VERSION } from './aiPrompts.js';
import { AI_SCHEMA_VERSION } from './aiSchemas.js';
import {
    getImageAnalysis,
    getImageBlob,
    getImageUsage,
    type ImageAnalysisRecord,
    type ImageBlobRecord,
    type ImageUsageRecord,
} from './imageAssetService.js';
import { isPathInside } from '../../utils/localPath.js';

/**
 * P1-03 图片视觉分析闭环（总方案 §9.3「图片资产登记与预处理」、§13.3 AI 辅助内容理解）。
 *
 * 闭环的四个环节（本模块负责前三环，第四环在 `imageAssetService.adoptImageAnalysis`）：
 *   1. **登记分析**：为一条图片使用关系登记一条版本化分析记录（`resource_image_analyses`，state='pending'）；
 *   2. **入队推理**：把视觉推理登记成 AI 任务（`resource_ai_jobs`，task='image_analyze'）；
 *   3. **结果回写**：推理成功后把结论写回分析记录（state='succeeded' + 质量/标签/水印/NSFW/OCR）；
 *   4. **采纳**：只有**成功**的分析结果才能被采纳到使用关系（pending/failed 一律拒绝）。
 *
 * 不变式：
 * - **服务层只记账，不发网络请求**：本模块只写数据库；模型调用发生在 AI Worker
 *   （`aiManager`）里，且在事务之外；
 * - 缺能力一律明确失败（稳定错误码）：AI 未开启、图片分析未开启、视觉模型未配置、
 *   目标修订读不到、图片字节取不到，都不允许静默返回「已提交」；
 * - 分析记录按 (image, model, model_version, input_hash, reuse_scope_hash, prompt/schema/taxonomy version)
 *   唯一，重复发起复用既有记录，不产生第二份结论。
 */

/** 读取句柄：连接池或事务客户端（只要能查询即可）。 */
export type ImageAnalysisDb = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

/** 单张图片送入模型的最大字节数（默认 8 MiB）。 */
export const IMAGE_ANALYSIS_MAX_BYTES = 8 * 1024 * 1024;

/** 分析快照（写入 `resource_ai_jobs.input_snapshot`）。不含凭据、链接或分享信息。 */
export interface ImageAnalysisSnapshot {
    analysisId: string;
    imageId: string;
    sha256: string;
    mimeType: string | null;
    sizeBytes: number | null;
    /** 受控文件 ID（`files` 表）；远端副本为 null。 */
    fileId: string | null;
    /** 上传目录内的相对路径（POSIX 风格）。 */
    relativePath: string | null;
}

/** 入队结果。 */
export interface EnqueueImageAnalysisResult {
    analysis: ImageAnalysisRecord;
    job: AiJobRecord;
    /** 是否新建了分析记录（false 表示复用了既有版本化记录）。 */
    analysisCreated: boolean;
    /** 是否新建了 AI 任务（false 表示命中幂等键复用了既有任务）。 */
    jobCreated: boolean;
}

/** 入队参数。 */
export interface EnqueueImageAnalysisOptions {
    db: ImageAnalysisDb;
    usageId: string;
    /** 操作者（审计用）。 */
    actor?: string | null;
    /** 请求 ID（审计用）。 */
    requestId?: string | null;
}

function sha256Hex(value: string): string {
    return createHash('sha256').update(value).digest('hex');
}

/** 上传目录根（缺省取 `UPLOAD_DIR`，再缺省 `./data/uploads`）。 */
function uploadRootOf(uploadDir?: string): string {
    return resolve(uploadDir ?? (process.env.UPLOAD_DIR || './data/uploads'));
}

/**
 * 受控读取图片字节。
 *
 * 只接受：`files` 表登记的本地文件，或上传目录内的相对路径。
 * 读取失败一律以稳定错误码失败，**绝不**返回空内容（空内容会被当成「模型看到了空图」）。
 */
export async function loadImageAnalysisBytes(
    db: ImageAnalysisDb,
    snapshot: ImageAnalysisSnapshot,
    options: { uploadDir?: string; maxBytes?: number } = {},
): Promise<Buffer> {
    const maxBytes = options.maxBytes ?? IMAGE_ANALYSIS_MAX_BYTES;
    const base = uploadRootOf(options.uploadDir);
    const root = await realpath(base).catch(() => null);
    if (!root) throw new CollectorError('上传目录不可用', 500, 'IMAGE_UPLOAD_DIR_UNAVAILABLE');

    let candidate: string | null = null;
    if (snapshot.fileId) {
        const file = await db.query<{ path: string; storage_account_id: string | null }>(
            'SELECT path, storage_account_id FROM files WHERE id = $1::uuid', [snapshot.fileId]);
        const row = file.rows[0];
        if (!row) throw new CollectorError('受控文件不存在', 404, 'IMAGE_FILE_NOT_FOUND');
        if (row.storage_account_id) {
            throw new CollectorError('受控文件不在本地存储中，无法送入模型', 409, 'IMAGE_FILE_REMOTE_STORAGE_UNSUPPORTED');
        }
        candidate = row.path;
    } else if (snapshot.relativePath) {
        candidate = snapshot.relativePath;
    }
    if (!candidate) {
        throw new CollectorError('图片没有可用的受控字节来源', 409, 'IMAGE_ANALYSIS_SOURCE_MISSING');
    }

    const target = isAbsolute(candidate) ? candidate : resolve(root, candidate);
    if (!isPathInside(root, target)) {
        throw new CollectorError('受控文件路径超出上传目录', 403, 'IMAGE_MEDIA_REF_NOT_ALLOWED');
    }
    const location = await realpath(target).catch(() => null);
    if (!location || !isPathInside(root, location)) {
        throw new CollectorError('受控文件路径超出上传目录', 403, 'IMAGE_MEDIA_REF_NOT_ALLOWED');
    }
    const info = await stat(location);
    if (!info.isFile()) throw new CollectorError('受控引用不是文件', 400, 'IMAGE_MEDIA_REF_INVALID');
    if (info.size > maxBytes) {
        throw new CollectorError('受控文件超过大小上限', 413, 'IMAGE_MEDIA_TOO_LARGE');
    }
    return readFile(location);
}

/** 复用范围哈希：默认按来源私域处理（不跨来源复用推理结果）。 */
function reuseScopeHashOf(usage: ImageUsageRecord): string {
    return sha256Hex(usage.sourceId ? `source:${usage.sourceId}` : `usage:${usage.id}`);
}

/**
 * 登记一条版本化分析记录（幂等）。
 *
 * 同一 (image, model, 版本组合) 已有记录时复用既有记录，不产生第二份结论。
 */
async function registerAnalysisRow(
    db: ImageAnalysisDb,
    input: {
        imageId: string;
        model: string;
        inputHash: string;
        reuseScopeHash: string;
        taxonomyVersion: string;
    },
): Promise<{ analysis: ImageAnalysisRecord; created: boolean }> {
    const inserted = await db.query<{ id: string }>(
        `INSERT INTO resource_image_analyses
            (image_id, model, model_version, input_hash, reuse_scope_hash, prompt_version,
                schema_version, taxonomy_version, analysis_version, state)
         VALUES ($1::uuid, $2, $2, $3, $4, $5, $6, $7, 1, 'pending')
         ON CONFLICT ON CONSTRAINT resource_image_analyses_version_key DO NOTHING
         RETURNING id`,
        [input.imageId, input.model, input.inputHash, input.reuseScopeHash,
            AI_PROMPT_VERSION, AI_SCHEMA_VERSION, input.taxonomyVersion],
    );
    if (inserted.rows[0]) {
        const analysis = await getImageAnalysis(db, inserted.rows[0].id);
        if (!analysis) throw new CollectorError('视觉分析登记结果无法确认', 500, 'IMAGE_ANALYSIS_UNCONFIRMED');
        return { analysis, created: true };
    }
    const existing = await db.query<{ id: string }>(
        `SELECT id FROM resource_image_analyses
          WHERE image_id = $1::uuid AND model = $2 AND model_version = $2 AND input_hash = $3
            AND reuse_scope_hash = $4 AND prompt_version = $5 AND schema_version = $6
            AND taxonomy_version = $7 AND analysis_version = 1
          LIMIT 1`,
        [input.imageId, input.model, input.inputHash, input.reuseScopeHash,
            AI_PROMPT_VERSION, AI_SCHEMA_VERSION, input.taxonomyVersion],
    );
    if (!existing.rows[0]) {
        throw new CollectorError('视觉分析登记结果无法确认', 500, 'IMAGE_ANALYSIS_UNCONFIRMED');
    }
    const analysis = await getImageAnalysis(db, existing.rows[0].id);
    if (!analysis) throw new CollectorError('视觉分析登记结果无法确认', 500, 'IMAGE_ANALYSIS_UNCONFIRMED');
    return { analysis, created: false };
}

/**
 * 发起一次图片视觉分析。
 *
 * 只做记账与入队（数据库写入），**不在此处调用模型**：模型调用由 AI Worker 在事务之外执行。
 */
export async function enqueueImageAnalysis(
    options: EnqueueImageAnalysisOptions,
): Promise<EnqueueImageAnalysisResult> {
    const { db, usageId } = options;
    const usage = await getImageUsage(db, usageId);
    if (!usage) throw new CollectorError('图片使用关系不存在', 404, 'IMAGE_USAGE_NOT_FOUND');
    const blob = await getImageBlob(db, usage.imageId);
    if (!blob) throw new CollectorError('图片物理内容不存在', 404, 'IMAGE_BLOB_NOT_FOUND');

    const config = await readAiConfig(db);
    assertImageAnalysisCapable(config);

    const targetRevision = await loadAiTargetRevision('image_usage', usageId, db);
    if (!targetRevision) {
        throw new CollectorError('图片使用关系缺少可核对的版本信息，无法发起分析', 409, 'AI_TARGET_REVISION_UNKNOWN');
    }

    const { analysis, created: analysisCreated } = await registerAnalysisRow(db, {
        imageId: usage.imageId,
        model: config.visionModel,
        inputHash: blob.sha256,
        reuseScopeHash: reuseScopeHashOf(usage),
        taxonomyVersion: config.taxonomyVersion,
    });

    const snapshot: ImageAnalysisSnapshot = {
        analysisId: analysis.id,
        imageId: usage.imageId,
        sha256: blob.sha256,
        mimeType: blob.mimeType,
        sizeBytes: blob.sizeBytes === null ? null : Number(blob.sizeBytes),
        fileId: blob.fileId,
        relativePath: blob.relativePath,
    };

    const enqueued = await enqueueAiJob({
        targetType: 'image_usage',
        targetId: usageId,
        targetRevision,
        task: 'image_analyze',
        cacheKey: `image-analysis:${analysis.id}`,
        inputHash: blob.sha256,
        inputSnapshot: snapshot as unknown as Record<string, unknown>,
        modelDigest: null,
        promptVersion: AI_PROMPT_VERSION,
        schemaVersion: AI_SCHEMA_VERSION,
        redactionVersion: config.redactionVersion,
        taxonomyVersion: config.taxonomyVersion,
        maxAttempts: config.maxAttempts,
    }, db);

    return {
        analysis,
        job: enqueued.job,
        analysisCreated,
        jobCreated: enqueued.created,
    };
}

/** 图片分析能力门禁：缺能力一律明确失败。 */
export function assertImageAnalysisCapable(config: AiConfig): void {
    if (!config.enabled) {
        throw new CollectorError('AI 全局开关未开启，不产生任何外部请求', 409, 'AI_GLOBAL_DISABLED');
    }
    if (!config.allowImageAnalysis) {
        throw new CollectorError('图片分析能力未开启', 409, 'AI_CAPABILITY_DISABLED');
    }
    if (!config.visionModel.trim()) {
        throw new CollectorError('未配置视觉模型', 409, 'AI_MODEL_NOT_CONFIGURED');
    }
}

/** 模型输出的结构（与 `aiSchemas.imageAnalyzeOutputSchema` 对齐）。 */
export interface ImageAnalysisOutput {
    imageType?: { value?: string; confidence?: number };
    contentCategory?: { value?: string; confidence?: number };
    tags?: Array<{ value?: string; confidence?: number }>;
    ocr?: { text?: string; hasPromo?: boolean; confidence?: number };
    quality?: { score?: number; blurry?: boolean; tooSmall?: boolean; watermark?: boolean };
    ad?: { isAd?: boolean; confidence?: number };
    nsfw?: { label?: string; confidence?: number };
    description?: { value?: string | null; confidence?: number };
    abstain?: string[];
}

function clampScore(value: unknown): number | null {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return null;
    return Math.min(1, Math.max(0, parsed));
}

/**
 * 把模型结论写回分析记录（state='succeeded'）。
 *
 * 只允许把 `pending` 或 `failed` 的记录推进为 `succeeded`：
 * - `failed` 也要允许——可重试失败后任务重试成功时必须能补写结论，
 *   否则任务成功而分析仍失败，状态必然不一致（P1-03）；
 * - `succeeded` 不允许被覆盖（已被采纳的结论不可改写）。
 *
 * 返回 false 表示记录已处于终态（已被其它执行者处理）。
 */
export async function applyImageAnalysisOutput(
    db: ImageAnalysisDb,
    analysisId: string,
    output: ImageAnalysisOutput,
): Promise<boolean> {
    const labels: Record<string, unknown> = {};
    if (output.imageType?.value) {
        labels.imageType = { value: output.imageType.value, confidence: clampScore(output.imageType.confidence) ?? 0 };
    }
    if (output.contentCategory?.value) {
        labels.contentCategory = {
            value: output.contentCategory.value,
            confidence: clampScore(output.contentCategory.confidence) ?? 0,
        };
    }
    if (output.description?.value) {
        labels.description = { value: output.description.value, confidence: clampScore(output.description.confidence) ?? 0 };
    }
    const tags = Array.isArray(output.tags)
        ? output.tags
            .filter(tag => typeof tag?.value === 'string' && tag.value.trim().length > 0)
            .map(tag => ({ value: String(tag.value), confidence: clampScore(tag.confidence) ?? 0 }))
        : [];
    const ocrText = typeof output.ocr?.text === 'string' && output.ocr.text.trim() ? output.ocr.text : null;
    const adScore = output.ad?.isAd === true ? clampScore(output.ad.confidence) ?? 1 : 0;
    const nsfwLabel = typeof output.nsfw?.label === 'string' && output.nsfw.label.trim()
        ? output.nsfw.label
        : null;

    const updated = await db.query<{ id: string }>(
        `UPDATE resource_image_analyses
            SET state = 'succeeded',
                labels = $2::jsonb,
                tags = $3::jsonb,
                quality_score = $4,
                nsfw_label = $5,
                ad_score = $6,
                watermark_flag = $7,
                ocr_text = $8
          WHERE id = $1::uuid AND state IN ('pending', 'failed')
          RETURNING id`,
        [
            analysisId,
            JSON.stringify(labels),
            JSON.stringify(tags),
            clampScore(output.quality?.score),
            nsfwLabel,
            adScore,
            output.quality?.watermark === true,
            ocrText,
        ],
    );
    return Boolean(updated.rows[0]);
}

/**
 * 把分析记录标记为失败（state='failed'）。
 *
 * 只允许从 `pending` 推进；已经 succeeded 的结论不会被失败覆盖。
 */
export async function markImageAnalysisFailed(
    db: ImageAnalysisDb,
    analysisId: string,
): Promise<boolean> {
    const updated = await db.query<{ id: string }>(
        `UPDATE resource_image_analyses SET state = 'failed'
          WHERE id = $1::uuid AND state = 'pending' RETURNING id`,
        [analysisId],
    );
    return Boolean(updated.rows[0]);
}

/** 从任务快照还原分析快照（读不到时返回 null，由调用方明确失败）。 */
export function parseImageAnalysisSnapshot(snapshot: unknown): ImageAnalysisSnapshot | null {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return null;
    const record = snapshot as Record<string, unknown>;
    const analysisId = typeof record.analysisId === 'string' ? record.analysisId : null;
    const imageId = typeof record.imageId === 'string' ? record.imageId : null;
    const sha256 = typeof record.sha256 === 'string' ? record.sha256 : null;
    if (!analysisId || !imageId || !sha256) return null;
    return {
        analysisId,
        imageId,
        sha256,
        mimeType: typeof record.mimeType === 'string' ? record.mimeType : null,
        sizeBytes: typeof record.sizeBytes === 'number' ? record.sizeBytes : null,
        fileId: typeof record.fileId === 'string' ? record.fileId : null,
        relativePath: typeof record.relativePath === 'string' ? record.relativePath : null,
    };
}

/** 供测试与运维查询：某张图的全部分析记录。 */
export async function listAnalysesForImage(
    db: ImageAnalysisDb,
    imageId: string,
): Promise<ImageAnalysisRecord[]> {
    const result = await db.query<{ id: string }>(
        'SELECT id FROM resource_image_analyses WHERE image_id = $1::uuid ORDER BY created_at DESC', [imageId]);
    const analyses: ImageAnalysisRecord[] = [];
    for (const row of result.rows) {
        const analysis = await getImageAnalysis(db, row.id);
        if (analysis) analyses.push(analysis);
    }
    return analyses;
}

/** 供测试与运维查询：某个 blob 的物理内容。 */
export async function getBlob(db: ImageAnalysisDb, imageId: string): Promise<ImageBlobRecord | null> {
    return getImageBlob(db, imageId);
}
