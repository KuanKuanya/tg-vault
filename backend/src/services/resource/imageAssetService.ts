import type { Pool, PoolClient } from 'pg';
import { CollectorError } from './adapters/collectorTypes.js';

/**
 * M6 图片资产登记（总方案 §9.3 第 4 步、§6.5）。
 *
 * 三层模型：
 *   - `resource_image_blobs`：物理内容，按 sha256 唯一，跨来源只存一份；
 *   - `resource_image_usages`：使用关系，来源/授权/审核/下架逐条独立；
 *   - `resource_image_analyses`：版本化分析结果。
 *
 * 同一张图片在不同来源被分别撤销、拒绝或公开，不互相覆盖。
 */

export type ImageDb = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

export const IMAGE_REVIEW_STATES = ['pending', 'approved', 'rejected', 'quarantined', 'revoked'] as const;
export type ImageReviewState = typeof IMAGE_REVIEW_STATES[number];

export const IMAGE_ROLES = [
    'UNKNOWN', 'COVER', 'POSTER', 'STILL', 'SCREENSHOT', 'GALLERY', 'WALLPAPER', 'MATERIAL', 'OTHER', 'AD',
] as const;
export type ImageRole = typeof IMAGE_ROLES[number];

export interface ImageBlobRecord {
    id: string;
    sha256: string;
    width: number | null;
    height: number | null;
    format: string | null;
    mimeType: string | null;
    sizeBytes: number | null;
    phash: string | null;
    phashVersion: string | null;
    preprocessVersion: string | null;
    preprocessState: string;
    state: string;
    fileId: string | null;
    thumbnailFileId: string | null;
    relativePath: string | null;
    createdAt: string;
    updatedAt: string;
}

export interface ImageUsageRecord {
    id: string;
    imageId: string;
    sourceId: string | null;
    sourceRevisionId: string | null;
    candidateId: string | null;
    editionId: string | null;
    assetId: string | null;
    origin: string;
    imageRole: string;
    groupKey: string | null;
    sortOrder: number | null;
    authorizationScope: Record<string, unknown>;
    reviewState: string;
    approvedAnalysisId: string | null;
    /**
     * 审核修订号（迁移 2026121620_m6_image_usage_revision.sql）。
     *
     * 由数据库触发器在审核状态 / 采用分析 / 授权范围发生**实质变更**时 +1，
     * 只改 updated_at 不递增。AI 侧用它判断旧建议是否已经过期。
     */
    reviewVersion: number;
    createdAt: string;
    updatedAt: string;
}

export interface ImageAnalysisRecord {
    id: string;
    imageId: string;
    model: string;
    modelVersion: string;
    inputHash: string;
    reuseScopeHash: string;
    promptVersion: string;
    schemaVersion: string;
    taxonomyVersion: string;
    analysisVersion: number;
    state: string;
    labels: Record<string, unknown>;
    tags: unknown[];
    qualityScore: number | null;
    nsfwLabel: string | null;
    adScore: number | null;
    watermarkFlag: boolean | null;
    ocrText: string | null;
    embedding: unknown;
    createdAt: string;
}

type BlobRow = {
    id: string;
    sha256: string;
    width: number | null;
    height: number | null;
    format: string | null;
    mime_type: string | null;
    size_bytes: string | number | null;
    phash: string | null;
    phash_version: string | null;
    preprocess_version: string | null;
    preprocess_state: string;
    state: string;
    file_id: string | null;
    thumbnail_file_id: string | null;
    relative_path: string | null;
    created_at: Date;
    updated_at: Date;
};

type UsageRow = {
    id: string;
    image_id: string;
    source_id: string | null;
    source_revision_id: string | null;
    candidate_id: string | null;
    edition_id: string | null;
    asset_id: string | null;
    origin: string;
    image_role: string;
    group_key: string | null;
    sort_order: number | null;
    authorization_scope: Record<string, unknown> | null;
    review_state: string;
    approved_analysis_id: string | null;
    review_version: number;
    created_at: Date;
    updated_at: Date;
};

type AnalysisRow = {
    id: string;
    image_id: string;
    model: string;
    model_version: string;
    input_hash: string;
    reuse_scope_hash: string;
    prompt_version: string;
    schema_version: string;
    taxonomy_version: string;
    analysis_version: number;
    state: string;
    labels: Record<string, unknown> | null;
    tags: unknown[] | null;
    quality_score: string | number | null;
    nsfw_label: string | null;
    ad_score: string | number | null;
    watermark_flag: boolean | null;
    ocr_text: string | null;
    embedding: unknown;
    created_at: Date;
};

const BLOB_COLUMNS = `id, sha256, width, height, format, mime_type, size_bytes, phash, phash_version,
    preprocess_version, preprocess_state, state, file_id, thumbnail_file_id, relative_path, created_at, updated_at`;

const USAGE_COLUMNS = `id, image_id, source_id, source_revision_id, candidate_id, edition_id, asset_id, origin,
    image_role, group_key, sort_order, authorization_scope, review_state, approved_analysis_id, review_version,
    created_at, updated_at`;

const ANALYSIS_COLUMNS = `id, image_id, model, model_version, input_hash, reuse_scope_hash, prompt_version,
    schema_version, taxonomy_version, analysis_version, state, labels, tags, quality_score, nsfw_label,
    ad_score, watermark_flag, ocr_text, embedding, created_at`;

function toBlob(row: BlobRow): ImageBlobRecord {
    return {
        id: row.id,
        sha256: row.sha256,
        width: row.width === null ? null : Number(row.width),
        height: row.height === null ? null : Number(row.height),
        format: row.format,
        mimeType: row.mime_type,
        sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes),
        phash: row.phash,
        phashVersion: row.phash_version,
        preprocessVersion: row.preprocess_version,
        preprocessState: row.preprocess_state,
        state: row.state,
        fileId: row.file_id,
        thumbnailFileId: row.thumbnail_file_id,
        relativePath: row.relative_path,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
    };
}

function toUsage(row: UsageRow): ImageUsageRecord {
    return {
        id: row.id,
        imageId: row.image_id,
        sourceId: row.source_id,
        sourceRevisionId: row.source_revision_id,
        candidateId: row.candidate_id,
        editionId: row.edition_id,
        assetId: row.asset_id,
        origin: row.origin,
        imageRole: row.image_role,
        groupKey: row.group_key,
        sortOrder: row.sort_order === null ? null : Number(row.sort_order),
        authorizationScope: row.authorization_scope ?? {},
        reviewState: row.review_state,
        approvedAnalysisId: row.approved_analysis_id,
        reviewVersion: Number(row.review_version),
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
    };
}

function toAnalysis(row: AnalysisRow): ImageAnalysisRecord {
    return {
        id: row.id,
        imageId: row.image_id,
        model: row.model,
        modelVersion: row.model_version,
        inputHash: row.input_hash,
        reuseScopeHash: row.reuse_scope_hash,
        promptVersion: row.prompt_version,
        schemaVersion: row.schema_version,
        taxonomyVersion: row.taxonomy_version,
        analysisVersion: Number(row.analysis_version),
        state: row.state,
        labels: row.labels ?? {},
        tags: row.tags ?? [],
        qualityScore: row.quality_score === null ? null : Number(row.quality_score),
        nsfwLabel: row.nsfw_label,
        adScore: row.ad_score === null ? null : Number(row.ad_score),
        watermarkFlag: row.watermark_flag,
        ocrText: row.ocr_text,
        embedding: row.embedding,
        createdAt: row.created_at.toISOString(),
    };
}

export interface RegisterImageBlobInput {
    sha256: string;
    width?: number | null;
    height?: number | null;
    format?: string | null;
    mimeType?: string | null;
    sizeBytes?: number | null;
    phash?: string | null;
    phashVersion?: string | null;
    preprocessVersion?: string | null;
    preprocessState?: string;
    state?: string;
    fileId?: string | null;
    thumbnailFileId?: string | null;
    relativePath?: string | null;
}

/**
 * 登记图片物理内容（按 sha256 复用）。
 *
 * 同一 sha256 再次登记不会新建 blob，只补齐缺失的派生信息。
 */
export async function registerImageBlob(db: ImageDb, input: RegisterImageBlobInput): Promise<ImageBlobRecord> {
    if (typeof input.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(input.sha256)) {
        throw new CollectorError('图片摘要无效', 400, 'INVALID_INPUT');
    }
    const result = await db.query<BlobRow>(
        `INSERT INTO resource_image_blobs
            (sha256, width, height, format, mime_type, size_bytes, phash, phash_version,
                preprocess_version, preprocess_state, state, file_id, thumbnail_file_id, relative_path)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         ON CONFLICT (sha256) DO UPDATE
            SET width = COALESCE(resource_image_blobs.width, EXCLUDED.width),
                height = COALESCE(resource_image_blobs.height, EXCLUDED.height),
                format = COALESCE(resource_image_blobs.format, EXCLUDED.format),
                mime_type = COALESCE(resource_image_blobs.mime_type, EXCLUDED.mime_type),
                size_bytes = COALESCE(resource_image_blobs.size_bytes, EXCLUDED.size_bytes),
                phash = COALESCE(resource_image_blobs.phash, EXCLUDED.phash),
                phash_version = COALESCE(resource_image_blobs.phash_version, EXCLUDED.phash_version),
                preprocess_version = COALESCE(resource_image_blobs.preprocess_version, EXCLUDED.preprocess_version),
                preprocess_state = CASE
                    WHEN resource_image_blobs.preprocess_state = 'ready' THEN resource_image_blobs.preprocess_state
                    ELSE EXCLUDED.preprocess_state END,
                file_id = COALESCE(resource_image_blobs.file_id, EXCLUDED.file_id),
                thumbnail_file_id = COALESCE(resource_image_blobs.thumbnail_file_id, EXCLUDED.thumbnail_file_id),
                relative_path = COALESCE(resource_image_blobs.relative_path, EXCLUDED.relative_path),
                updated_at = now()
         RETURNING ${BLOB_COLUMNS}`,
        [
            input.sha256,
            input.width ?? null,
            input.height ?? null,
            input.format ?? null,
            input.mimeType ?? null,
            input.sizeBytes ?? null,
            input.phash ?? null,
            input.phashVersion ?? null,
            input.preprocessVersion ?? null,
            input.preprocessState ?? 'ready',
            input.state ?? 'ready',
            input.fileId ?? null,
            input.thumbnailFileId ?? null,
            input.relativePath ?? null,
        ],
    );
    return toBlob(result.rows[0]);
}

export interface RegisterImageUsageInput {
    imageId: string;
    sourceId?: string | null;
    sourceRevisionId?: string | null;
    candidateId?: string | null;
    editionId?: string | null;
    assetId?: string | null;
    origin: string;
    imageRole?: string;
    groupKey?: string | null;
    sortOrder?: number | null;
    authorizationScope?: Record<string, unknown> | null;
    reviewState?: string;
    /**
     * 受控媒体引用键（同一来源下同一媒体引用只允许一条 usage）。
     * 远端地址只保留摘要（`url:<sha256>`），不落原始地址。
     */
    mediaRef?: string | null;
}

/** 登记图片使用关系（每个来源/候选/授权范围一条）。 */
export async function registerImageUsage(db: ImageDb, input: RegisterImageUsageInput): Promise<ImageUsageRecord> {
    const imageId = typeof input.imageId === 'string' ? input.imageId.trim() : '';
    if (!imageId) throw new CollectorError('图片 ID 无效', 400, 'INVALID_INPUT');
    if (typeof input.origin !== 'string' || !input.origin.trim()) {
        throw new CollectorError('图片来源无效', 400, 'INVALID_INPUT');
    }
    const role = input.imageRole ?? 'UNKNOWN';
    if (!IMAGE_ROLES.includes(role as ImageRole)) {
        throw new CollectorError('图片角色无效', 400, 'INVALID_INPUT');
    }
    const reviewState = input.reviewState ?? 'pending';
    if (!IMAGE_REVIEW_STATES.includes(reviewState as ImageReviewState)) {
        throw new CollectorError('图片审核状态无效', 400, 'IMAGE_REVIEW_STATE_INVALID');
    }
    const blob = await db.query<{ id: string }>('SELECT id FROM resource_image_blobs WHERE id = $1::uuid', [imageId]);
    if (!blob.rows[0]) throw new CollectorError('图片物理内容不存在', 404, 'IMAGE_BLOB_NOT_FOUND');
    const result = await db.query<UsageRow>(
        `INSERT INTO resource_image_usages
            (image_id, source_id, source_revision_id, candidate_id, edition_id, asset_id, origin,
                image_role, group_key, sort_order, authorization_scope, review_state, media_ref)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::uuid, $7, $8, $9, $10, $11::jsonb, $12, $13)
         RETURNING ${USAGE_COLUMNS}`,
        [
            imageId,
            input.sourceId ?? null,
            input.sourceRevisionId ?? null,
            input.candidateId ?? null,
            input.editionId ?? null,
            input.assetId ?? null,
            input.origin.trim(),
            role,
            input.groupKey ?? null,
            input.sortOrder ?? null,
            JSON.stringify(input.authorizationScope ?? {}),
            reviewState,
            input.mediaRef ?? null,
        ],
    );
    return toUsage(result.rows[0]);
}

/** 读取使用关系。 */
export async function getImageUsage(db: ImageDb, usageId: string): Promise<ImageUsageRecord | null> {
    const result = await db.query<UsageRow>(
        `SELECT ${USAGE_COLUMNS} FROM resource_image_usages WHERE id = $1::uuid`, [usageId]);
    return result.rows[0] ? toUsage(result.rows[0]) : null;
}

export interface ListImageUsageFilters {
    sourceId?: string | null;
    candidateId?: string | null;
    editionId?: string | null;
    imageId?: string | null;
    reviewState?: string | null;
    limit?: number;
    offset?: number;
}

/** 列出使用关系。 */
export async function listImageUsages(
    db: ImageDb,
    filters: ListImageUsageFilters = {},
): Promise<{ items: ImageUsageRecord[]; total: number; limit: number; offset: number }> {
    const limit = Math.min(Math.max(Number(filters.limit ?? 50), 1), 200);
    const offset = Math.max(Number(filters.offset ?? 0), 0);
    const params = [
        filters.sourceId ?? null,
        filters.candidateId ?? null,
        filters.editionId ?? null,
        filters.imageId ?? null,
        filters.reviewState ?? null,
    ];
    const [items, total] = await Promise.all([
        db.query<UsageRow>(
            `SELECT ${USAGE_COLUMNS} FROM resource_image_usages
              WHERE ($1::uuid IS NULL OR source_id = $1)
                AND ($2::uuid IS NULL OR candidate_id = $2)
                AND ($3::uuid IS NULL OR edition_id = $3)
                AND ($4::uuid IS NULL OR image_id = $4)
                AND ($5::text IS NULL OR review_state = $5)
              ORDER BY created_at DESC, id DESC LIMIT $6 OFFSET $7`,
            [...params, limit, offset]),
        db.query<{ count: number }>(
            `SELECT count(*)::int AS count FROM resource_image_usages
              WHERE ($1::uuid IS NULL OR source_id = $1)
                AND ($2::uuid IS NULL OR candidate_id = $2)
                AND ($3::uuid IS NULL OR edition_id = $3)
                AND ($4::uuid IS NULL OR image_id = $4)
                AND ($5::text IS NULL OR review_state = $5)`,
            params),
    ]);
    return { items: items.rows.map(toUsage), total: Number(total.rows[0]?.count ?? 0), limit, offset };
}

/** 读取物理内容。 */
export async function getImageBlob(db: ImageDb, blobId: string): Promise<ImageBlobRecord | null> {
    const result = await db.query<BlobRow>(
        `SELECT ${BLOB_COLUMNS} FROM resource_image_blobs WHERE id = $1::uuid`, [blobId]);
    return result.rows[0] ? toBlob(result.rows[0]) : null;
}

export interface ListImageBlobFilters {
    sha256?: string | null;
    state?: string | null;
    limit?: number;
    offset?: number;
}

/** 列出物理内容。 */
export async function listImageBlobs(
    db: ImageDb,
    filters: ListImageBlobFilters = {},
): Promise<{ items: ImageBlobRecord[]; total: number }> {
    const limit = Math.min(Math.max(Number(filters.limit ?? 50), 1), 200);
    const offset = Math.max(Number(filters.offset ?? 0), 0);
    const [items, total] = await Promise.all([
        db.query<BlobRow>(
            `SELECT ${BLOB_COLUMNS} FROM resource_image_blobs
              WHERE ($1::text IS NULL OR sha256 = $1) AND ($2::text IS NULL OR state = $2)
              ORDER BY created_at DESC, id DESC LIMIT $3 OFFSET $4`,
            [filters.sha256 ?? null, filters.state ?? null, limit, offset]),
        db.query<{ count: number }>(
            `SELECT count(*)::int AS count FROM resource_image_blobs
              WHERE ($1::text IS NULL OR sha256 = $1) AND ($2::text IS NULL OR state = $2)`,
            [filters.sha256 ?? null, filters.state ?? null]),
    ]);
    return { items: items.rows.map(toBlob), total: Number(total.rows[0]?.count ?? 0) };
}

/** 读取分析结果。 */
export async function getImageAnalysis(db: ImageDb, analysisId: string): Promise<ImageAnalysisRecord | null> {
    const result = await db.query<AnalysisRow>(
        `SELECT ${ANALYSIS_COLUMNS} FROM resource_image_analyses WHERE id = $1::uuid`, [analysisId]);
    return result.rows[0] ? toAnalysis(result.rows[0]) : null;
}

/** 列出分析结果。 */
export async function listImageAnalyses(
    db: ImageDb,
    filters: { imageId?: string | null; limit?: number } = {},
): Promise<ImageAnalysisRecord[]> {
    const limit = Math.min(Math.max(Number(filters.limit ?? 50), 1), 200);
    const result = await db.query<AnalysisRow>(
        `SELECT ${ANALYSIS_COLUMNS} FROM resource_image_analyses
          WHERE ($1::uuid IS NULL OR image_id = $1)
          ORDER BY created_at DESC LIMIT $2`,
        [filters.imageId ?? null, limit]);
    return result.rows.map(toAnalysis);
}

/**
 * 断言一条视觉分析可以被采纳。
 *
 * 只有 `state='succeeded'` 的结论可以采纳：pending（还在推理）、failed、dead、
 * superseded 都没有可用结论，采纳它们等于把「没有证据」当成「有证据」。
 */
export function assertImageAnalysisAdoptable(analysis: { state: string }): void {
    if (analysis.state !== 'succeeded') {
        throw new CollectorError('只有成功的视觉分析结果可以采纳', 409, 'IMAGE_ANALYSIS_NOT_ADOPTABLE');
    }
}

/**
 * 审核一条图片使用关系。
 *
 * 采用的分析必须属于同一 `image_id`，否则 `IMAGE_ANALYSIS_MISMATCH`。
 *
 * 审核状态 / 采用分析 / 授权范围发生**实质变更**时，`review_version` 由数据库触发器
 * （2026121620_m6_image_usage_revision.sql）自动 +1；重复提交相同审核状态不递增。
 */
export async function reviewImageUsage(
    db: ImageDb,
    usageId: string,
    options: { reviewState: string; reason?: string | null; analysisId?: string | null },
): Promise<ImageUsageRecord> {
    const reviewState = options.reviewState;
    if (!IMAGE_REVIEW_STATES.includes(reviewState as ImageReviewState)) {
        throw new CollectorError('图片审核状态无效', 400, 'IMAGE_REVIEW_STATE_INVALID');
    }
    const usage = await getImageUsage(db, usageId);
    if (!usage) throw new CollectorError('图片使用关系不存在', 404, 'IMAGE_USAGE_NOT_FOUND');

    let approvedAnalysisId: string | null = usage.approvedAnalysisId;
    if (options.analysisId) {
        const analysis = await getImageAnalysis(db, options.analysisId);
        if (!analysis) throw new CollectorError('视觉分析不存在', 404, 'IMAGE_ANALYSIS_NOT_FOUND');
        if (analysis.imageId !== usage.imageId) {
            throw new CollectorError('视觉分析与图片不匹配', 409, 'IMAGE_ANALYSIS_MISMATCH');
        }
        assertImageAnalysisAdoptable(analysis);
        approvedAnalysisId = analysis.id;
    }

    const updated = await db.query<UsageRow>(
        `UPDATE resource_image_usages
            SET review_state = $2,
                approved_analysis_id = COALESCE($3::uuid, approved_analysis_id),
                updated_at = now()
          WHERE id = $1::uuid
          RETURNING ${USAGE_COLUMNS}`,
        [usageId, reviewState, approvedAnalysisId],
    );
    return toUsage(updated.rows[0]);
}

/**
 * 采用一条视觉分析到指定使用关系。
 *
 * 分析必须属于同一 `image_id`，并且**必须是成功状态**：
 * pending（还在推理）/ failed / dead / superseded 的结论一律不可采纳
 * （`IMAGE_ANALYSIS_NOT_ADOPTABLE`）——没有成功结果就不是好证据。
 */
export async function adoptImageAnalysis(
    db: ImageDb,
    analysisId: string,
    usageId: string,
): Promise<ImageUsageRecord> {
    const analysis = await getImageAnalysis(db, analysisId);
    if (!analysis) throw new CollectorError('视觉分析不存在', 404, 'IMAGE_ANALYSIS_NOT_FOUND');
    const usage = await getImageUsage(db, usageId);
    if (!usage) throw new CollectorError('图片使用关系不存在', 404, 'IMAGE_USAGE_NOT_FOUND');
    if (analysis.imageId !== usage.imageId) {
        throw new CollectorError('视觉分析与图片不匹配', 409, 'IMAGE_ANALYSIS_MISMATCH');
    }
    assertImageAnalysisAdoptable(analysis);
    const updated = await db.query<UsageRow>(
        `UPDATE resource_image_usages
            SET approved_analysis_id = $2::uuid, updated_at = now()
          WHERE id = $1::uuid
          RETURNING ${USAGE_COLUMNS}`,
        [usageId, analysisId],
    );
    return toUsage(updated.rows[0]);
}

/**
 * 选定封面。
 *
 * 只允许 `review_state='approved'` 的使用关系；同一发行版本/候选下只保留一个封面角色。
 */
export async function setCoverUsage(
    db: ImageDb,
    usageId: string,
    options: { editionId?: string | null } = {},
): Promise<ImageUsageRecord> {
    const usage = await getImageUsage(db, usageId);
    if (!usage) throw new CollectorError('图片使用关系不存在', 404, 'IMAGE_USAGE_NOT_FOUND');
    if (usage.reviewState !== 'approved') {
        throw new CollectorError('只有已审核通过的图片才能作为封面', 409, 'IMAGE_USAGE_NOT_APPROVED');
    }
    const editionId = options.editionId ?? usage.editionId;

    await db.query(
        `UPDATE resource_image_usages
            SET image_role = CASE WHEN id = $1::uuid THEN 'COVER' ELSE 'UNKNOWN' END,
                updated_at = now()
          WHERE id = $1::uuid
             OR (edition_id IS NOT NULL AND edition_id = $2::uuid AND id <> $1::uuid AND image_role = 'COVER')
             OR (candidate_id IS NOT NULL AND candidate_id = $3::uuid AND id <> $1::uuid AND image_role = 'COVER')`,
        [usageId, editionId, usage.candidateId],
    );

    if (usage.candidateId) {
        // 封面地址优先用已生效的公开预览令牌，其次用受控相对路径；都没有则不改写候选封面。
        const preview = await db.query<{ public_token: string }>(
            `SELECT public_token FROM resource_image_public_previews
              WHERE usage_id = $1::uuid AND state = 'active' AND authorized
              ORDER BY created_at DESC LIMIT 1`,
            [usageId],
        );
        const blob = await getImageBlob(db, usage.imageId);
        const coverUrl = preview.rows[0]
            ? `/thumbnails/${preview.rows[0].public_token}`
            : blob?.relativePath ?? null;
        if (coverUrl) {
            await db.query(
                `UPDATE resource_candidates SET cover_url = $2, updated_at = now() WHERE id = $1::uuid`,
                [usage.candidateId, coverUrl],
            );
        }
    }
    const updated = await db.query<UsageRow>(
        `SELECT ${USAGE_COLUMNS} FROM resource_image_usages WHERE id = $1::uuid`, [usageId]);
    return toUsage(updated.rows[0]);
}

/** 读取使用关系已采用的分析结果。 */
export async function getApprovedAnalysis(db: ImageDb, usageId: string): Promise<ImageAnalysisRecord | null> {
    const usage = await getImageUsage(db, usageId);
    if (!usage || !usage.approvedAnalysisId) return null;
    return getImageAnalysis(db, usage.approvedAnalysisId);
}
