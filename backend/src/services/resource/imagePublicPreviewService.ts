import { randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { CollectorError } from './adapters/collectorTypes.js';
import { getImageUsage } from './imageAssetService.js';

/**
 * M6 受限公开预览（总方案 §9.6「Halo 发布」、§16.1「站点公开面」）。
 *
 * - 只有 `review_state='approved'` 且授权范围允许公开展示的使用关系才能签发预览；
 * - 预览按 usage 签发并可追溯：一个来源下架只撤销自己的预览，
 *   同一 blob 在其它来源的使用关系与预览不受影响；
 * - 公开路由必须校验预览处于 active + authorized 状态，数据库异常时一律失败关闭。
 */

export type ImagePreviewDb = Pool | PoolClient;

export const PREVIEW_VARIANTS = ['thumbnail', 'preview', 'cover'] as const;
export type PreviewVariant = typeof PREVIEW_VARIANTS[number];

/** 各变体的最大边策略（超过即拒绝签发）。 */
export const PREVIEW_VARIANT_MAX_EDGE: Record<PreviewVariant, number> = {
    thumbnail: 512,
    preview: 1_024,
    cover: 2_048,
};

export interface PublicPreviewRecord {
    id: string;
    usageId: string;
    imageId: string;
    fileId: string | null;
    publicToken: string;
    variant: string;
    maxEdge: number;
    state: string;
    authorized: boolean;
    createdAt: string;
    activatedAt: string | null;
    revokedAt: string | null;
    revokedBy: string | null;
    revocationReason: string | null;
}

type PreviewRow = {
    id: string;
    usage_id: string;
    image_id: string;
    file_id: string | null;
    public_token: string;
    variant: string;
    max_edge: number;
    state: string;
    authorized: boolean;
    created_at: Date;
    activated_at: Date | null;
    revoked_at: Date | null;
    revoked_by: string | null;
    revocation_reason: string | null;
};

const PREVIEW_COLUMNS = `id, usage_id, image_id, file_id, public_token, variant, max_edge, state, authorized,
    created_at, activated_at, revoked_at, revoked_by, revocation_reason`;

function toRecord(row: PreviewRow): PublicPreviewRecord {
    return {
        id: row.id,
        usageId: row.usage_id,
        imageId: row.image_id,
        fileId: row.file_id,
        publicToken: row.public_token,
        variant: row.variant,
        maxEdge: Number(row.max_edge),
        state: row.state,
        authorized: row.authorized,
        createdAt: row.created_at.toISOString(),
        activatedAt: row.activated_at ? row.activated_at.toISOString() : null,
        revokedAt: row.revoked_at ? row.revoked_at.toISOString() : null,
        revokedBy: row.revoked_by,
        revocationReason: row.revocation_reason,
    };
}

/** 生成公开令牌：`resource_` + 24 位十六进制。 */
export function generatePublicToken(): string {
    return `resource_${randomBytes(12).toString('hex')}`;
}

export interface IssuePublicPreviewInput {
    usageId: string;
    variant?: string;
    maxEdge?: number;
    actor?: string | null;
}

/**
 * 签发公开预览。
 *
 * 未审核通过 → `IMAGE_USAGE_NOT_APPROVED`；
 * 授权范围不允许公开展示 → `IMAGE_PUBLIC_DISPLAY_FORBIDDEN`；
 * 超出尺寸/来源状态策略 → `IMAGE_PREVIEW_POLICY_DENIED`。
 */
export async function issuePublicPreview(
    db: ImagePreviewDb,
    input: IssuePublicPreviewInput,
): Promise<PublicPreviewRecord> {
    const usage = await getImageUsage(db, input.usageId);
    if (!usage) throw new CollectorError('图片使用关系不存在', 404, 'IMAGE_USAGE_NOT_FOUND');
    if (usage.reviewState !== 'approved') {
        throw new CollectorError('只有已审核通过的图片才能公开预览', 409, 'IMAGE_USAGE_NOT_APPROVED');
    }
    const scope = usage.authorizationScope ?? {};
    if (scope.publicDisplay !== true) {
        throw new CollectorError('该图片的授权范围不允许公开展示', 403, 'IMAGE_PUBLIC_DISPLAY_FORBIDDEN');
    }
    const variant = (input.variant ?? 'thumbnail') as PreviewVariant;
    if (!PREVIEW_VARIANTS.includes(variant)) {
        throw new CollectorError('预览变体无效', 400, 'INVALID_INPUT');
    }
    const maxEdge = Math.max(64, Math.min(Number(input.maxEdge ?? PREVIEW_VARIANT_MAX_EDGE[variant]), 2_048));
    if (maxEdge > PREVIEW_VARIANT_MAX_EDGE[variant]) {
        throw new CollectorError(
            `预览尺寸 ${maxEdge} 超过 ${variant} 的策略上限 ${PREVIEW_VARIANT_MAX_EDGE[variant]}`,
            403,
            'IMAGE_PREVIEW_POLICY_DENIED',
        );
    }
    if (usage.sourceId) {
        const source = await db.query<{ enabled: boolean; health_state: string }>(
            'SELECT enabled, health_state FROM resource_sources WHERE id = $1::uuid',
            [usage.sourceId],
        );
        const row = source.rows[0];
        if (!row || !row.enabled || ['paused', 'disabled'].includes(row.health_state)) {
            throw new CollectorError('来源当前状态不允许公开预览', 403, 'IMAGE_PREVIEW_POLICY_DENIED');
        }
    }

    const blob = await db.query<{ file_id: string | null; thumbnail_file_id: string | null }>(
        'SELECT file_id, thumbnail_file_id FROM resource_image_blobs WHERE id = $1::uuid',
        [usage.imageId],
    );
    const fileId = blob.rows[0]?.thumbnail_file_id ?? blob.rows[0]?.file_id ?? null;

    const inserted = await db.query<PreviewRow>(
        `INSERT INTO resource_image_public_previews
            (usage_id, image_id, file_id, public_token, variant, max_edge, state, authorized, activated_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, 'active', true, now())
         RETURNING ${PREVIEW_COLUMNS}`,
        [usage.id, usage.imageId, fileId, generatePublicToken(), variant, maxEdge],
    );
    return toRecord(inserted.rows[0]);
}

/** 撤销公开预览。 */
export async function revokePublicPreview(
    db: ImagePreviewDb,
    previewId: string,
    options: { reason?: string | null; actor?: string | null } = {},
): Promise<PublicPreviewRecord> {
    const updated = await db.query<PreviewRow>(
        `UPDATE resource_image_public_previews
            SET state = 'revoked',
                authorized = false,
                revoked_at = now(),
                revoked_by = $2,
                revocation_reason = $3,
                updated_at = now()
          WHERE id = $1::uuid
          RETURNING ${PREVIEW_COLUMNS}`,
        [previewId, options.actor ?? null, options.reason ?? null],
    );
    const row = updated.rows[0];
    if (!row) throw new CollectorError('公开预览不存在', 404, 'IMAGE_PREVIEW_NOT_FOUND');
    return toRecord(row);
}

/** 列出公开预览。 */
export async function listPublicPreviews(
    db: ImagePreviewDb,
    filters: { usageId?: string | null; imageId?: string | null; state?: string | null; limit?: number } = {},
): Promise<PublicPreviewRecord[]> {
    const limit = Math.min(Math.max(Number(filters.limit ?? 50), 1), 200);
    const result = await db.query<PreviewRow>(
        `SELECT ${PREVIEW_COLUMNS} FROM resource_image_public_previews
          WHERE ($1::uuid IS NULL OR usage_id = $1)
            AND ($2::uuid IS NULL OR image_id = $2)
            AND ($3::text IS NULL OR state = $3)
          ORDER BY created_at DESC LIMIT $4`,
        [filters.usageId ?? null, filters.imageId ?? null, filters.state ?? null, limit],
    );
    return result.rows.map(toRecord);
}

/**
 * 公开路由门禁：预览必须 active + authorized，且所属使用关系仍然审核通过。
 *
 * 失败时抛错（公开路由必须失败关闭，不得回落到仅凭文件名放行）。
 */
export async function assertPreviewPublic(db: ImagePreviewDb, token: string): Promise<PublicPreviewRecord> {
    if (typeof token !== 'string' || !/^resource_[0-9a-f]{24}$/.test(token)) {
        throw new CollectorError('公开预览不存在', 404, 'IMAGE_PREVIEW_NOT_FOUND');
    }
    const result = await db.query<PreviewRow>(
        `SELECT ${PREVIEW_COLUMNS} FROM resource_image_public_previews WHERE public_token = $1`,
        [token],
    );
    const row = result.rows[0];
    if (!row) throw new CollectorError('公开预览不存在', 404, 'IMAGE_PREVIEW_NOT_FOUND');
    if (row.state !== 'active' || !row.authorized) {
        throw new CollectorError('公开预览已撤销', 403, 'IMAGE_PREVIEW_REVOKED');
    }
    const usage = await getImageUsage(db, row.usage_id);
    if (!usage || usage.reviewState !== 'approved') {
        throw new CollectorError('公开预览已失效', 403, 'IMAGE_PREVIEW_REVOKED');
    }
    return toRecord(row);
}
