import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { pool } from '../../db/index.js';
import {
    BRAND_ASSET_ROLES,
    BrandAssetError,
    normalizeBrandAssetInput,
    type BrandAssetRole,
    type NormalizeBrandAssetInput,
} from './brandAssetService.js';

/**
 * 品牌资产库的持久层（总方案 §4.3.4 / §8.3）。
 *
 * 不变式：
 * 1. 同一 asset_key 的版本只增不覆盖（版本号由库内最大值 +1 分配）；
 * 2. 同一 asset_key 最多一条 enabled = true（部分唯一索引 + 服务层切换）；
 * 3. 历史计划引用旧版本不被覆盖（版本行只追加，启停只改 enabled 标记）；
 * 4. 二进制素材复用既有 files 行，不复制文件元数据。
 */

/** 品牌资产读取/写入失败（带稳定错误码）。 */
export class BrandAssetPersistenceError extends Error {
    constructor(readonly statusCode: number, readonly code: string, message: string) {
        super(message);
        this.name = 'BrandAssetPersistenceError';
    }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function validateUuid(value: unknown, field: string): string {
    if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
        throw new BrandAssetPersistenceError(400, 'INVALID_REQUEST', `${field} 无效`);
    }
    return value.toLowerCase();
}

/** 品牌资产记录（对外投影）。 */
export interface BrandAssetRecord {
    id: string;
    assetKey: string;
    version: number;
    role: BrandAssetRole;
    language: string;
    title: string | null;
    contentTemplate: string | null;
    fileId: string | null;
    relativePath: string | null;
    fileName: string | null;
    sha256: string | null;
    mimeType: string | null;
    sizeBytes: number | null;
    scope: Record<string, unknown>;
    enabled: boolean;
    effectiveFrom: string | null;
    effectiveUntil: string | null;
    createdBy: string;
    createdAt: string;
    updatedAt: string;
}

function mapRow(row: Record<string, unknown>): BrandAssetRecord {
    return {
        id: String(row.id),
        assetKey: String(row.asset_key),
        version: Number(row.version),
        role: String(row.role) as BrandAssetRole,
        language: String(row.language),
        title: row.title === null || row.title === undefined ? null : String(row.title),
        contentTemplate: row.content_template === null || row.content_template === undefined ? null : String(row.content_template),
        fileId: row.file_id === null || row.file_id === undefined ? null : String(row.file_id),
        relativePath: row.relative_path === null || row.relative_path === undefined ? null : String(row.relative_path),
        fileName: row.file_name === null || row.file_name === undefined ? null : String(row.file_name),
        sha256: row.sha256 === null || row.sha256 === undefined ? null : String(row.sha256),
        mimeType: row.mime_type === null || row.mime_type === undefined ? null : String(row.mime_type),
        sizeBytes: row.size_bytes === null || row.size_bytes === undefined ? null : Number(row.size_bytes),
        scope: (row.scope ?? {}) as Record<string, unknown>,
        enabled: Boolean(row.enabled),
        effectiveFrom: row.effective_from ? new Date(row.effective_from as string).toISOString() : null,
        effectiveUntil: row.effective_until ? new Date(row.effective_until as string).toISOString() : null,
        createdBy: String(row.created_by ?? ''),
        createdAt: new Date(row.created_at as string).toISOString(),
        updatedAt: new Date(row.updated_at as string).toISOString(),
    };
}

const SELECT_COLUMNS = `id, asset_key, version, role, language, title, content_template, file_id, relative_path,
    file_name, sha256, mime_type, size_bytes, scope, enabled, effective_from, effective_until,
    created_by, created_at, updated_at`;

/** 文件行与已登记资产行的元数据。 */
interface FileMetadata {
    fileId: string;
    name: string;
    path: string;
    mimeType: string | null;
    sizeBytes: number | null;
    sha256: string | null;
    type: string | null;
}

async function loadFileMetadata(client: PoolClient, fileId: string): Promise<FileMetadata> {
    const file = await client.query<{
        id: string; name: string; path: string; mime_type: string | null; size: string | number; type: string;
    }>('SELECT id, name, path, mime_type, size, type FROM files WHERE id = $1', [fileId]);
    const row = file.rows[0];
    if (!row) throw new BrandAssetPersistenceError(404, 'BRAND_ASSET_FILE_NOT_FOUND', '品牌资产引用的文件不存在');
    const registered = await client.query<{ sha256: string; relative_path: string }>(
        'SELECT sha256, relative_path FROM resource_assets WHERE file_id = $1 AND sha256 IS NOT NULL ORDER BY created_at DESC LIMIT 1',
        [fileId],
    );
    return {
        fileId: String(row.id),
        name: String(row.name),
        path: String(row.path),
        mimeType: row.mime_type === null ? null : String(row.mime_type),
        sizeBytes: row.size === null || row.size === undefined ? null : Number(row.size),
        sha256: registered.rows[0]?.sha256 ?? null,
        type: row.type === null ? null : String(row.type),
    };
}

/** 角色与文件类型的期望映射（LOGO 允许图片或文档）。 */
const ROLE_FILE_TYPES: Record<string, readonly string[]> = {
    AD_IMAGE: ['image'],
    AD_VIDEO: ['video'],
    LOGO: ['image', 'other', 'document'],
};

/** 校验并归一化创建入参，把持久层错误统一成 BrandAssetPersistenceError。 */
function normalize(input: NormalizeBrandAssetInput) {
    try {
        return normalizeBrandAssetInput(input);
    } catch (error) {
        if (error instanceof BrandAssetError) {
            throw new BrandAssetPersistenceError(400, error.code, error.message);
        }
        throw error;
    }
}

function resolveScopeMatch(scope: Record<string, unknown>, context: { siteKey?: string | null; sourceKind?: string | null }): boolean {
    const siteKeys = Array.isArray(scope.siteKeys) ? scope.siteKeys.map(String) : [];
    const sourceKinds = Array.isArray(scope.sourceKinds) ? scope.sourceKinds.map(String) : [];
    if (siteKeys.length && context.siteKey && !siteKeys.includes(context.siteKey)) return false;
    if (sourceKinds.length && context.sourceKind && !sourceKinds.includes(context.sourceKind)) return false;
    return true;
}

/**
 * 新建品牌资产版本。
 *
 * - 版本号由库内最大值 +1 分配，历史版本永不被覆盖；
 * - enabled = true 时先在同一事务内停用同 asset_key 的旧启用版本（启用版本唯一）；
 * - 二进制角色必须绑定既有 files 行，并解析出内容指纹（无证据则明确失败）。
 */
export async function createBrandAssetVersion(
    input: NormalizeBrandAssetInput & { actor?: unknown },
    database: Pool = pool,
): Promise<BrandAssetRecord> {
    const draft = normalize(input);
    const actor = typeof input.actor === 'string' && input.actor.trim() ? input.actor.trim() : 'system';
    const client = await database.connect();
    try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`brand-asset:${draft.assetKey}`]);

        let fileMetadata: FileMetadata | null = null;
        if (draft.fileId) {
            fileMetadata = await loadFileMetadata(client, draft.fileId);
            const allowed = ROLE_FILE_TYPES[draft.role] ?? [];
            if (allowed.length && fileMetadata.type && !allowed.includes(fileMetadata.type)) {
                throw new BrandAssetPersistenceError(409, 'BRAND_ASSET_FILE_TYPE_MISMATCH', '品牌资产角色与文件类型不匹配');
            }
            if (!draft.sha256 && !fileMetadata.sha256) {
                throw new BrandAssetPersistenceError(
                    409,
                    'BRAND_ASSET_SHA256_REQUIRED',
                    '品牌资产缺少内容指纹，且该文件尚未登记到任何资产集',
                );
            }
        }

        const sha256 = draft.sha256 ?? fileMetadata?.sha256 ?? null;
        const relativePath = draft.relativePath ?? fileMetadata?.path ?? null;
        const fileName = draft.fileName ?? fileMetadata?.name ?? null;
        const mimeType = draft.mimeType ?? fileMetadata?.mimeType ?? null;
        const sizeBytes = draft.sizeBytes ?? fileMetadata?.sizeBytes ?? null;

        const version = await client.query<{ next: number }>(
            'SELECT COALESCE(MAX(version), 0) + 1 AS next FROM resource_brand_assets WHERE asset_key = $1',
            [draft.assetKey],
        );
        const nextVersion = Number(version.rows[0].next);

        if (draft.enabled) {
            await client.query(
                'UPDATE resource_brand_assets SET enabled = false, updated_at = now() WHERE asset_key = $1 AND enabled = true',
                [draft.assetKey],
            );
        }

        const inserted = await client.query(
            `INSERT INTO resource_brand_assets
                (id, asset_key, version, role, language, title, content_template, file_id, relative_path, file_name,
                 sha256, mime_type, size_bytes, scope, enabled, effective_from, effective_until, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8::uuid, $9, $10, $11, $12, $13, $14::jsonb, $15, $16::timestamptz, $17::timestamptz, $18)
             RETURNING ${SELECT_COLUMNS}`,
            [
                randomUUID(), draft.assetKey, nextVersion, draft.role, draft.language, draft.title, draft.contentTemplate,
                draft.fileId, relativePath, fileName, sha256, mimeType, sizeBytes, JSON.stringify(draft.scope),
                draft.enabled, draft.effectiveFrom, draft.effectiveUntil, actor,
            ],
        );
        await client.query('COMMIT');
        return mapRow(inserted.rows[0]);
    } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        if (error instanceof BrandAssetPersistenceError) throw error;
        if ((error as { code?: string })?.code === '23505') {
            throw new BrandAssetPersistenceError(409, 'BRAND_ASSET_VERSION_CONFLICT', '品牌资产版本冲突或启用版本重复');
        }
        throw error;
    } finally {
        client.release();
    }
}

/** 读取单个品牌资产版本。 */
export async function getBrandAsset(idInput: unknown, database: Pool = pool): Promise<BrandAssetRecord> {
    const id = validateUuid(idInput, '品牌资产 ID');
    const result = await database.query(`SELECT ${SELECT_COLUMNS} FROM resource_brand_assets WHERE id = $1`, [id]);
    if (!result.rows[0]) throw new BrandAssetPersistenceError(404, 'BRAND_ASSET_NOT_FOUND', '品牌资产不存在');
    return mapRow(result.rows[0]);
}

/** 列出品牌资产（按 asset_key 分组时返回全部版本）。 */
export async function listBrandAssets(
    filter: { assetKey?: unknown; role?: unknown; language?: unknown; enabledOnly?: unknown } = {},
    database: Pool = pool,
): Promise<BrandAssetRecord[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (typeof filter.assetKey === 'string' && filter.assetKey.trim()) {
        params.push(filter.assetKey.trim().toLowerCase());
        conditions.push(`asset_key = $${params.length}`);
    }
    if (typeof filter.role === 'string' && filter.role.trim()) {
        if (!BRAND_ASSET_ROLES.includes(filter.role.trim() as BrandAssetRole)) {
            throw new BrandAssetPersistenceError(400, 'BRAND_ASSET_ROLE_INVALID', '品牌资产角色无效');
        }
        params.push(filter.role.trim());
        conditions.push(`role = $${params.length}`);
    }
    if (typeof filter.language === 'string' && filter.language.trim()) {
        params.push(filter.language.trim());
        conditions.push(`language = $${params.length}`);
    }
    if (filter.enabledOnly === true) conditions.push('enabled = true');
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const result = await database.query(
        `SELECT ${SELECT_COLUMNS} FROM resource_brand_assets ${where}
         ORDER BY asset_key ASC, version DESC LIMIT 500`,
        params,
    );
    return result.rows.map(mapRow);
}

/** 读取当前生效的品牌资产版本（启用 + 有效期 + 适用范围匹配）。 */
export async function resolveActiveBrandAsset(
    input: { role: BrandAssetRole; assetKey?: string | null; language?: string | null; siteKey?: string | null; sourceKind?: string | null; now?: Date },
    database: Pool = pool,
): Promise<BrandAssetRecord | null> {
    const now = input.now ?? new Date();
    const params: unknown[] = [now];
    const conditions = ['enabled = true', 'role = $2', '(effective_from IS NULL OR effective_from <= $1::timestamptz)',
        '(effective_until IS NULL OR effective_until > $1::timestamptz)'];
    if (input.assetKey) { params.push(input.assetKey); conditions.push(`asset_key = $${params.length}`); }
    if (input.language) { params.push(input.language); conditions.push(`language = $${params.length}`); }
    const result = await database.query(
        `SELECT ${SELECT_COLUMNS} FROM resource_brand_assets WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC LIMIT 50`,
        params,
    );
    const matched = result.rows.map(mapRow)
        .filter(row => resolveScopeMatch(row.scope, { siteKey: input.siteKey ?? null, sourceKind: input.sourceKind ?? null }));
    return matched[0] ?? null;
}

/** 启用某个版本：先停用同 asset_key 的旧启用版本，保证启用版本唯一。 */
export async function enableBrandAssetVersion(idInput: unknown, database: Pool = pool): Promise<BrandAssetRecord> {
    const id = validateUuid(idInput, '品牌资产 ID');
    const client = await database.connect();
    try {
        await client.query('BEGIN');
        const current = await client.query<{ asset_key: string; version: number }>(
            'SELECT asset_key, version FROM resource_brand_assets WHERE id = $1 FOR UPDATE', [id],
        );
        const row = current.rows[0];
        if (!row) throw new BrandAssetPersistenceError(404, 'BRAND_ASSET_NOT_FOUND', '品牌资产不存在');
        await client.query(
            'UPDATE resource_brand_assets SET enabled = false, updated_at = now() WHERE asset_key = $1 AND enabled = true AND id <> $2',
            [row.asset_key, id],
        );
        const updated = await client.query(
            `UPDATE resource_brand_assets SET enabled = true, updated_at = now() WHERE id = $1 RETURNING ${SELECT_COLUMNS}`,
            [id],
        );
        await client.query('COMMIT');
        return mapRow(updated.rows[0]);
    } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        if (error instanceof BrandAssetPersistenceError) throw error;
        if ((error as { code?: string })?.code === '23505') {
            throw new BrandAssetPersistenceError(409, 'BRAND_ASSET_ACTIVE_CONFLICT', '同一品牌资产键只能有一个启用版本');
        }
        throw error;
    } finally {
        client.release();
    }
}

/** 停用某个版本（历史版本保留，不删除）。 */
export async function disableBrandAssetVersion(idInput: unknown, database: Pool = pool): Promise<BrandAssetRecord> {
    const id = validateUuid(idInput, '品牌资产 ID');
    const updated = await database.query(
        `UPDATE resource_brand_assets SET enabled = false, updated_at = now() WHERE id = $1 RETURNING ${SELECT_COLUMNS}`,
        [id],
    );
    if (!updated.rows[0]) throw new BrandAssetPersistenceError(404, 'BRAND_ASSET_NOT_FOUND', '品牌资产不存在');
    return mapRow(updated.rows[0]);
}

/** 免责声明站点配置（受限配置：站点公开名称与公开联系渠道）。 */
export const DISCLAIMER_SITE_CONFIG_KEY = 'resource_disclaimer_config';

export interface DisclaimerSiteConfig {
    /** 站点公开名称。 */
    siteName: string;
    /** 站点公开联系渠道（不得是提取码或口令）。 */
    contactChannel: string;
    /** 站点键（用于品牌资产适用范围匹配）。 */
    siteKey: string;
}

function parseDisclaimerSiteConfig(value: unknown): DisclaimerSiteConfig | null {
    if (typeof value !== 'string' || !value.trim()) return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(value);
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const siteName = typeof record.siteName === 'string' ? record.siteName.trim() : '';
    const contactChannel = typeof record.contactChannel === 'string' ? record.contactChannel.trim() : '';
    const siteKey = typeof record.siteKey === 'string' && record.siteKey.trim() ? record.siteKey.trim() : 'default';
    if (!siteName || !contactChannel) return null;
    return { siteName, contactChannel, siteKey };
}

/**
 * 读取免责声明站点配置。
 *
 * 配置缺失时返回 null（不抛错）：调用方据此明确失败，而不是用占位站点名渲染出误导性的声明。
 */
export async function getDisclaimerSiteConfig(database: Pool = pool): Promise<DisclaimerSiteConfig | null> {
    const result = await database.query('SELECT value FROM system_settings WHERE key = $1', [DISCLAIMER_SITE_CONFIG_KEY]);
    return parseDisclaimerSiteConfig(result.rows[0]?.value);
}

/** 写入免责声明站点配置（受限配置，不进入 AI 提示词与日志）。 */
export async function setDisclaimerSiteConfig(
    input: { siteName?: unknown; contactChannel?: unknown; siteKey?: unknown },
    database: Pool = pool,
): Promise<DisclaimerSiteConfig> {
    const siteName = typeof input.siteName === 'string' ? input.siteName.trim() : '';
    const contactChannel = typeof input.contactChannel === 'string' ? input.contactChannel.trim() : '';
    const siteKey = typeof input.siteKey === 'string' && input.siteKey.trim() ? input.siteKey.trim() : 'default';
    if (!siteName || siteName.length > 200) throw new BrandAssetPersistenceError(400, 'INVALID_REQUEST', '站点名称无效');
    if (!contactChannel || contactChannel.length > 200) throw new BrandAssetPersistenceError(400, 'INVALID_REQUEST', '联系渠道无效');
    if (/提取码|访问码|密码|口令|密钥|token|secret|password|passcode|pwd/i.test(contactChannel)) {
        throw new BrandAssetPersistenceError(400, 'INVALID_REQUEST', '联系渠道必须是站点公开联系方式，不能包含提取码或口令');
    }
    const config: DisclaimerSiteConfig = { siteName, contactChannel, siteKey };
    await database.query(
        `INSERT INTO system_settings (key, value) VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
        [DISCLAIMER_SITE_CONFIG_KEY, JSON.stringify(config)],
    );
    return config;
}
