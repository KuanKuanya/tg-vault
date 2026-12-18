import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { CollectorError } from './adapters/collectorTypes.js';
import { getImageBlob, getImageUsage, type ImageUsageRecord } from './imageAssetService.js';

/**
 * M6 图集整理（总方案 §9.5「图片去重、选择与图集整理」）。
 *
 * 图集用既有 `resource_asset_sets`（`content_kind='IMAGE_GALLERY'`）+ `resource_assets` 表达，
 * 不新建第二套资产管线。清单记录每张图的 usage/blob、相对路径、角色、宽高、格式、大小、
 * SHA-256、来源、采用的 analysis 版本与衍生关系。
 *
 * 注意：`protect_ready_resource_asset_set` 触发器禁止修改 READY 资产集，
 * 因此顺序/内容变更必须生成新的资产集版本。
 */

export type GalleryDb = Pool | PoolClient;

/** 图集清单条目。 */
export interface GalleryManifestEntry {
    usageId: string;
    imageId: string;
    assetId: string;
    relativePath: string;
    fileName: string;
    role: string;
    width: number | null;
    height: number | null;
    format: string | null;
    mimeType: string | null;
    sizeBytes: number | null;
    sha256: string | null;
    sourceId: string | null;
    origin: string;
    groupKey: string | null;
    sortOrder: number | null;
    analysisId: string | null;
    fileId: string | null;
    derivativeFileId: string | null;
    derivativeRelation: string;
}

/** 图集清单。 */
export interface GalleryManifest {
    assetSetId: string;
    editionId: string | null;
    candidateId: string;
    groupKey: string | null;
    contentKind: string;
    contentFingerprint: string;
    status: string;
    isCurrent: boolean;
    entries: GalleryManifestEntry[];
}

type AssetSetRow = {
    id: string;
    candidate_id: string;
    edition_id: string | null;
    kind: string;
    version: number;
    content_fingerprint: string;
    status: string;
    is_current: boolean;
    content_kind: string;
    group_key?: string | null;
};

type AssetRow = {
    id: string;
    asset_set_id: string;
    file_id: string | null;
    relative_path: string;
    file_name: string;
    mime_type: string | null;
    size_bytes: string | number | null;
    sha256: string | null;
    role: string;
    source_ref: Record<string, unknown> | null;
};

function safeSegment(value: string, fallback: string): string {
    const cleaned = value
        .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
        .replace(/\s+/g, '_')
        .replace(/^\.+/, '_')
        .slice(0, 80);
    return cleaned || fallback;
}

/** 目录模板：`images/{group}/{sort}_{slug}.{ext}`。 */
export function galleryRelativePath(input: {
    groupKey: string | null;
    sortOrder: number;
    title: string | null;
    format: string | null;
}): string {
    const group = safeSegment(input.groupKey ?? 'default', 'default');
    const order = String(input.sortOrder + 1).padStart(3, '0');
    const slug = safeSegment((input.title ?? 'image').slice(0, 40), 'image');
    const extension = (input.format ?? 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg';
    return `images/${group}/${order}_${slug}.${extension}`;
}

/** 清单指纹：`sha256(sorted(path\0size\0sha256))`。 */
export function computeGalleryFingerprint(entries: Array<{ relativePath: string; sizeBytes: number | null; sha256: string | null }>): string {
    const parts = entries
        .map(entry => `${entry.relativePath}\0${entry.sizeBytes ?? 0}\0${entry.sha256 ?? ''}`)
        .sort()
        .join('\n');
    return `sha256:${createHash('sha256').update(parts, 'utf8').digest('hex')}`;
}

async function loadUsages(db: GalleryDb, usageIds: string[]): Promise<ImageUsageRecord[]> {
    const result = await db.query<{ id: string }>(
        'SELECT id FROM resource_image_usages WHERE id = ANY($1::uuid[]) ORDER BY id',
        [usageIds],
    );
    const found = new Set(result.rows.map(row => row.id));
    const missing = usageIds.filter(id => !found.has(id));
    if (missing.length) {
        throw new CollectorError('图片使用关系不存在', 404, 'IMAGE_USAGE_NOT_FOUND');
    }
    const usages: ImageUsageRecord[] = [];
    for (const id of usageIds) {
        const usage = await getImageUsage(db, id);
        if (!usage) throw new CollectorError('图片使用关系不存在', 404, 'IMAGE_USAGE_NOT_FOUND');
        usages.push(usage);
    }
    return usages;
}

/** 组装图集条目（usage + blob + 相对路径）。 */
async function buildEntries(
    db: GalleryDb,
    usages: ImageUsageRecord[],
    groupKey: string | null,
): Promise<Array<{ usage: ImageUsageRecord; entry: GalleryManifestEntry }>> {
    const result: Array<{ usage: ImageUsageRecord; entry: GalleryManifestEntry }> = [];
    let index = 0;
    for (const usage of usages) {
        const blob = await getImageBlob(db, usage.imageId);
        if (!blob) throw new CollectorError('图片物理内容不存在', 404, 'IMAGE_BLOB_NOT_FOUND');
        const sortOrder = usage.sortOrder ?? index;
        const relativePath = galleryRelativePath({
            groupKey: usage.groupKey ?? groupKey,
            sortOrder,
            title: usage.imageRole === 'COVER' ? 'cover' : null,
            format: blob.format,
        });
        result.push({
            usage,
            entry: {
                usageId: usage.id,
                imageId: usage.imageId,
                assetId: '',
                relativePath,
                fileName: relativePath.split('/').pop() as string,
                role: usage.imageRole === 'COVER' ? 'COVER' : 'FILE',
                width: blob.width,
                height: blob.height,
                format: blob.format,
                mimeType: blob.mimeType,
                sizeBytes: blob.sizeBytes,
                sha256: blob.sha256,
                sourceId: usage.sourceId,
                origin: usage.origin,
                groupKey: usage.groupKey ?? groupKey,
                sortOrder,
                analysisId: usage.approvedAnalysisId,
                fileId: blob.fileId,
                derivativeFileId: blob.thumbnailFileId,
                derivativeRelation: blob.thumbnailFileId ? 'thumbnail_of_original' : 'none',
            },
        });
        index += 1;
    }
    return result;
}

async function resolveCandidateId(db: GalleryDb, usages: ImageUsageRecord[], editionId: string | null): Promise<string> {
    const fromUsage = usages.find(usage => usage.candidateId)?.candidateId;
    if (fromUsage) return fromUsage;
    if (editionId) {
        const current = await db.query<{ candidate_id: string }>(
            `SELECT candidate_id FROM resource_asset_sets
              WHERE edition_id = $1::uuid ORDER BY created_at DESC LIMIT 1`,
            [editionId],
        );
        if (current.rows[0]) return current.rows[0].candidate_id;
    }
    throw new CollectorError('图集需要至少一张已绑定候选的图片', 400, 'INVALID_INPUT');
}

async function insertAssetSet(
    db: GalleryDb,
    input: { candidateId: string; editionId: string | null; version: number; createdBy: string },
    entries: Array<{ usage: ImageUsageRecord; entry: GalleryManifestEntry }>,
): Promise<string> {
    const fingerprint = computeGalleryFingerprint(entries.map(item => item.entry));
    const inserted = await db.query<AssetSetRow>(
        `INSERT INTO resource_asset_sets
            (candidate_id, kind, version, content_fingerprint, status, is_current, edition_id, content_kind, created_by)
         VALUES ($1::uuid, 'ORIGINAL', $2, $3, 'BUILDING', false, $4::uuid, 'IMAGE_GALLERY', $5)
         RETURNING id, candidate_id, edition_id, kind, version, content_fingerprint, status, is_current, content_kind`,
        [input.candidateId, input.version, fingerprint, input.editionId, input.createdBy],
    );
    const assetSetId = inserted.rows[0].id;

    for (const item of entries) {
        const entry = item.entry;
        if (entry.sizeBytes === null || !entry.sha256) {
            throw new CollectorError('图集图片缺少大小或摘要，无法生成完整清单', 400, 'INVALID_INPUT');
        }
        const asset = await db.query<{ id: string }>(
            `INSERT INTO resource_assets
                (asset_set_id, file_id, relative_path, file_name, mime_type, size_bytes, sha256, role, source_ref)
             VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6::bigint, $7, $8, $9::jsonb)
             RETURNING id`,
            [
                assetSetId,
                entry.fileId,
                entry.relativePath,
                entry.fileName,
                entry.mimeType,
                entry.sizeBytes,
                entry.sha256,
                entry.role,
                JSON.stringify({
                    usageId: entry.usageId,
                    imageId: entry.imageId,
                    width: entry.width,
                    height: entry.height,
                    format: entry.format,
                    groupKey: entry.groupKey,
                    sortOrder: entry.sortOrder,
                    analysisId: entry.analysisId,
                    derivativeFileId: entry.derivativeFileId,
                    derivativeRelation: entry.derivativeRelation,
                    sourceId: entry.sourceId,
                }),
            ],
        );
        entry.assetId = asset.rows[0].id;
    }

    // 就绪前先清理旧版本，保证同一候选只有一个当前资产集。
    await db.query(
        'UPDATE resource_asset_sets SET is_current = false WHERE candidate_id = $1::uuid AND is_current',
        [input.candidateId],
    );
    await db.query(
        `UPDATE resource_asset_sets SET status = 'READY', is_current = true, updated_at = now() WHERE id = $1::uuid`,
        [assetSetId],
    );
    return assetSetId;
}

export interface BuildGalleryInput {
    editionId?: string | null;
    groupKey?: string | null;
    usageIds: string[];
    createdBy?: string | null;
}

/**
 * 构建图集资产集。
 *
 * 只有 `review_state='approved'` 的使用关系可以进入图集。
 */
export async function buildGalleryAssetSet(
    db: GalleryDb,
    input: BuildGalleryInput,
): Promise<{ assetSetId: string; manifest: GalleryManifest }> {
    const usageIds = Array.isArray(input.usageIds) ? input.usageIds.filter(Boolean) : [];
    if (!usageIds.length) throw new CollectorError('图集至少需要一张图片', 400, 'INVALID_INPUT');
    const usages = await loadUsages(db, usageIds);
    for (const usage of usages) {
        if (usage.reviewState !== 'approved') {
            throw new CollectorError(
                '图集只能包含已审核通过的图片使用关系',
                409,
                'GALLERY_USAGE_NOT_APPROVED',
            );
        }
    }
    const candidateId = await resolveCandidateId(db, usages, input.editionId ?? null);
    const versionRow = await db.query<{ next: number }>(
        'SELECT COALESCE(MAX(version), 0) + 1 AS next FROM resource_asset_sets WHERE candidate_id = $1::uuid',
        [candidateId],
    );
    const version = Number(versionRow.rows[0]?.next ?? 1);
    const entries = await buildEntries(db, usages, input.groupKey ?? null);
    const assetSetId = await insertAssetSet(
        db,
        { candidateId, editionId: input.editionId ?? null, version, createdBy: input.createdBy ?? 'system' },
        entries,
    );
    const manifest = await getGalleryManifest(db, assetSetId);
    return { assetSetId, manifest };
}

/** 读取图集清单。 */
export async function getGalleryManifest(db: GalleryDb, assetSetId: string): Promise<GalleryManifest> {
    const setRow = await db.query<AssetSetRow>(
        `SELECT id, candidate_id, edition_id, kind, version, content_fingerprint, status, is_current, content_kind
           FROM resource_asset_sets WHERE id = $1::uuid`,
        [assetSetId],
    );
    const assetSet = setRow.rows[0];
    if (!assetSet || assetSet.content_kind !== 'IMAGE_GALLERY') {
        throw new CollectorError('图集资产集不存在', 404, 'ASSET_SET_NOT_FOUND');
    }
    const assets = await db.query<AssetRow>(
        `SELECT id, asset_set_id, file_id, relative_path, file_name, mime_type, size_bytes, sha256, role, source_ref
           FROM resource_assets WHERE asset_set_id = $1::uuid ORDER BY relative_path`,
        [assetSetId],
    );
    const entries: GalleryManifestEntry[] = assets.rows.map(asset => {
        const ref = (asset.source_ref ?? {}) as Record<string, unknown>;
        return {
            usageId: String(ref.usageId ?? ''),
            imageId: String(ref.imageId ?? ''),
            assetId: asset.id,
            relativePath: asset.relative_path,
            fileName: asset.file_name,
            role: asset.role,
            width: ref.width === undefined || ref.width === null ? null : Number(ref.width),
            height: ref.height === undefined || ref.height === null ? null : Number(ref.height),
            format: ref.format === undefined || ref.format === null ? null : String(ref.format),
            mimeType: asset.mime_type,
            sizeBytes: asset.size_bytes === null ? null : Number(asset.size_bytes),
            sha256: asset.sha256,
            sourceId: ref.sourceId === undefined || ref.sourceId === null ? null : String(ref.sourceId),
            origin: String(ref.origin ?? 'unknown'),
            groupKey: ref.groupKey === undefined || ref.groupKey === null ? null : String(ref.groupKey),
            sortOrder: ref.sortOrder === undefined || ref.sortOrder === null ? null : Number(ref.sortOrder),
            analysisId: ref.analysisId === undefined || ref.analysisId === null ? null : String(ref.analysisId),
            fileId: asset.file_id,
            derivativeFileId: ref.derivativeFileId === undefined || ref.derivativeFileId === null ? null : String(ref.derivativeFileId),
            derivativeRelation: String(ref.derivativeRelation ?? 'none'),
        };
    });
    return {
        assetSetId: assetSet.id,
        editionId: assetSet.edition_id,
        candidateId: assetSet.candidate_id,
        groupKey: entries[0]?.groupKey ?? null,
        contentKind: assetSet.content_kind,
        contentFingerprint: assetSet.content_fingerprint,
        status: assetSet.status,
        isCurrent: assetSet.is_current,
        entries,
    };
}

/**
 * 调整图集顺序。
 *
 * READY 资产集不可变，因此顺序变更会生成新的资产集版本（内容指纹同步更新）。
 */
export async function setGalleryOrder(
    db: GalleryDb,
    assetSetId: string,
    entries: Array<{ usageId: string; sortOrder?: number | null; groupKey?: string | null }>,
): Promise<GalleryManifest> {
    const manifest = await getGalleryManifest(db, assetSetId);
    const updates = new Map(entries.map(entry => [entry.usageId, entry]));
    for (const entry of manifest.entries) {
        const update = updates.get(entry.usageId);
        if (!update) continue;
        await db.query(
            `UPDATE resource_image_usages
                SET sort_order = COALESCE($2::integer, sort_order),
                    group_key = COALESCE($3, group_key),
                    updated_at = now()
              WHERE id = $1::uuid`,
            [entry.usageId, update.sortOrder ?? null, update.groupKey ?? null],
        );
    }
    const usageIds = manifest.entries.map(entry => entry.usageId).filter(Boolean);
    const usages = await loadUsages(db, usageIds);
    const versionRow = await db.query<{ next: number }>(
        'SELECT COALESCE(MAX(version), 0) + 1 AS next FROM resource_asset_sets WHERE candidate_id = $1::uuid',
        [manifest.candidateId],
    );
    const version = Number(versionRow.rows[0]?.next ?? 1);
    const rebuilt = await buildEntries(db, usages, manifest.groupKey);
    const newAssetSetId = await insertAssetSet(
        db,
        {
            candidateId: manifest.candidateId,
            editionId: manifest.editionId,
            version,
            createdBy: 'system',
        },
        rebuilt,
    );
    return getGalleryManifest(db, newAssetSetId);
}
