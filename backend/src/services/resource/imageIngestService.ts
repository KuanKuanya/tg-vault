import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { CollectorError } from './adapters/collectorTypes.js';
import { fetchSourceUrl, type FetchSourceUrlOptions } from './adapters/httpFetchGuard.js';
import {
    IMAGE_REVIEW_STATES,
    getImageUsage,
    registerImageBlob,
    registerImageUsage,
    type ImageBlobRecord,
    type ImageReviewState,
    type ImageRole,
    type ImageUsageRecord,
    type RegisterImageBlobInput,
    type RegisterImageUsageInput,
} from './imageAssetService.js';
import { ImagePreprocessError, preprocessImage, type ImagePreprocessOptions } from './imagePreprocessService.js';
import { assertBudgetAvailable } from './costAccountingService.js';
import { findEffectiveFreezes, type FreezeScope } from './freezeGate.js';
import { recordStorageCost } from './costRateService.js';
import { DEFAULT_AI_CONFIG, readAiConfig } from './aiConfigService.js';
import { AI_PROMPT_VERSION, AI_SCHEMA_VERSION } from './aiSchemas.js';
import { isPathInside } from '../../utils/localPath.js';

/**
 * M6 图片入库（总方案 §9.3「图片资产登记与预处理」、§9.7「安全解码」、§6.5 图片去重）。
 *
 * 本模块是图片三层的**生产写入入口**：把采集条目里的受控媒体引用落成
 *   物理内容（resource_image_blobs）→ 使用关系（resource_image_usages）→ 版本化分析（resource_image_analyses）。
 *
 * 不变式：
 * 1. **字节来源必须受控**：只接受 `files` 表登记的本地文件、上传目录内的相对/绝对路径，
 *    或适配器给出的受控引用；远端地址只允许走 `adapters/httpFetchGuard.ts` 的安全抓取
 *    （协议白名单 + 公共地址校验 + 重定向/超时/大小上限），**不接受任意本地绝对路径**。
 * 2. **不信任扩展名**：真实格式按魔数判定；扩展名只在“已知图片扩展名”时参与校验，
 *    避免把 `.bin` 这类中性扩展名误判为伪造。
 * 3. **幂等**：物理内容按 sha256 复用；使用关系按 `(source_id, media_ref)` 唯一
 *    （数据库唯一约束兜底 + 应用层先查后写），同一来源重复入库不会产生第二条 usage。
 * 4. **失败隔离**：单张图片失败只进入结构化失败列表，不拖垮整批；失败图片绝不登记为 approved。
 * 5. **服务层与执行层分离**：本模块不做模型推理、不在数据库事务内发起外部请求；
 *    视觉分析只登记 `pending` 记录，真实推理由 M5 的 AI 队列承接。
 */

/** 可传入的数据库句柄：连接池或事务客户端。 */
export type ImageIngestDb = Pool | PoolClient;

/** 单次入库最多处理的媒体条目数（保护采集任务租约与内存）。 */
export const IMAGE_INGEST_MAX_MEDIA_PER_BATCH = 200;

/** 单张图片允许的最大字节数。 */
export const DEFAULT_MAX_IMAGE_BYTES = 32 * 1024 * 1024;

/**
 * 视觉分析模型版本标记。
 *
 * 来源说明：M5 目前没有暴露“模型真实摘要（model_digest）”的离线接口
 * （真实摘要只能在推理时从 `/api/tags` 取得），因此登记阶段使用这个**显式可配置的常量**。
 * 真实模型接入后，应由 AI 侧把 `model_version` 回填为真实摘要版本。
 */
export const IMAGE_ANALYSIS_MODEL_VERSION = 'configured-v1';

// ---------------------------------------------------------------------------
// 角色与类别映射
// ---------------------------------------------------------------------------

/** 采集媒体角色 → 图片角色（`resource_image_usages.image_role` 的合法值）。 */
const MEDIA_ROLE_TO_IMAGE_ROLE: Record<string, ImageRole> = {
    cover: 'COVER',
    poster: 'POSTER',
    still: 'STILL',
    screenshot: 'SCREENSHOT',
    screen_shot: 'SCREENSHOT',
    gallery: 'GALLERY',
    wallpaper: 'WALLPAPER',
    material: 'MATERIAL',
    ad: 'AD',
    advert: 'AD',
    advertisement: 'AD',
    promo: 'AD',
    other: 'OTHER',
};

/** 明确不是图片的媒体类别（直接跳过，不算失败）。 */
const NON_IMAGE_MEDIA_KINDS = new Set(['video', 'audio', 'subtitle', 'font', 'archive', 'document']);

/** 已知图片扩展名：只有这些扩展名才参与“伪造扩展名”校验。 */
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'tif', 'tiff', 'avif', 'heic', 'heif']);

/**
 * 采集媒体角色 → 图片角色。
 *
 * 无法识别的角色一律降级为 `UNKNOWN`，绝不产出非法角色（否则会违反数据库 CHECK 约束）。
 */
export function mapMediaRoleToImageRole(role: string | null | undefined): ImageRole {
    if (typeof role !== 'string') return 'UNKNOWN';
    const key = role.trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (!key) return 'UNKNOWN';
    return MEDIA_ROLE_TO_IMAGE_ROLE[key] ?? 'UNKNOWN';
}

/** 媒体类别是否可能是图片（未标注类别时按图片处理，交给魔数校验兜底）。 */
export function isImageMediaKind(kind: string | null | undefined): boolean {
    if (typeof kind !== 'string' || !kind.trim()) return true;
    return !NON_IMAGE_MEDIA_KINDS.has(kind.trim().toLowerCase());
}

/**
 * 从受控引用里取声明扩展名。
 *
 * 只在扩展名属于已知图片扩展名时返回（`.bin`、`.dat` 这类中性扩展名不参与校验）；
 * 远端地址不猜扩展名。
 */
export function resolveDeclaredExtension(ref: string | null | undefined): string | null {
    if (typeof ref !== 'string' || !ref.trim()) return null;
    const trimmed = ref.trim();
    if (/^https?:\/\//i.test(trimmed)) return null;
    const withoutQuery = trimmed.split(/[?#]/)[0];
    const match = /\.([a-z0-9]+)$/i.exec(withoutQuery);
    if (!match) return null;
    const extension = match[1].toLowerCase();
    return IMAGE_EXTENSIONS.has(extension) ? extension : null;
}

// ---------------------------------------------------------------------------
// 摘要
// ---------------------------------------------------------------------------

/** 规范化 JSON（对象键排序），用于稳定摘要。 */
function canonicalJson(value: unknown): string {
    if (value === null || value === undefined) return 'null';
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
    if (typeof value === 'object') {
        const source = value as Record<string, unknown>;
        return `{${Object.keys(source).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(source[key])}`).join(',')}}`;
    }
    return JSON.stringify(value) ?? 'null';
}

function sha256Hex(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * 视觉分析输入摘要：覆盖「原图 sha256 + 派生图 sha256 + 预处理版本」。
 *
 * 预处理版本进入摘要，派生规则变化后旧分析不会被误复用。
 */
export function computeImageAnalysisInputHash(
    originalSha256: string,
    derivativeSha256: string | null,
    preprocessVersion: string,
): string {
    return sha256Hex(canonicalJson({ originalSha256, derivativeSha256, preprocessVersion }));
}

/** 分析复用范围摘要：覆盖授权范围（授权不同的使用关系不得互相复用分析结果）。 */
export function computeImageReuseScopeHash(scope: Record<string, unknown> | null | undefined): string {
    return sha256Hex(canonicalJson(scope ?? {}));
}

// ---------------------------------------------------------------------------
// 媒体引用
// ---------------------------------------------------------------------------

/** 采集媒体描述（与 `adapters/collectorTypes.ts` 的 `CollectedMedia` 字段一致）。 */
export interface IngestImageMedia {
    ref?: string | null;
    kind?: string | null;
    role?: string | null;
    contentType?: string | null;
    sizeBytes?: number | null;
    sha256?: string | null;
    url?: string | null;
}

/**
 * 受控媒体引用键：用于 `(source_id, media_ref)` 幂等。
 *
 * 远端地址只保留摘要（`url:<sha256>`），避免把分享链接/凭据写进数据库与日志。
 */
export function buildMediaRefKey(media: IngestImageMedia): string | null {
    const ref = typeof media.ref === 'string' ? media.ref.trim() : '';
    if (ref) {
        if (/^https?:\/\//i.test(ref)) return `url:${sha256Hex(ref)}`;
        return ref;
    }
    const sha = typeof media.sha256 === 'string' ? media.sha256.trim().toLowerCase() : '';
    return sha ? `sha256:${sha}` : null;
}

/** 规范化媒体条目：字符串按受控引用处理，对象按契约字段读取。 */
export function normalizeMediaEntry(value: unknown): IngestImageMedia | null {
    if (typeof value === 'string') {
        const ref = value.trim();
        return ref ? { ref } : null;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    const media: IngestImageMedia = {
        ref: typeof record.ref === 'string' ? record.ref : null,
        kind: typeof record.kind === 'string' ? record.kind : null,
        role: typeof record.role === 'string' ? record.role : null,
        contentType: typeof record.contentType === 'string' ? record.contentType : null,
        sizeBytes: typeof record.sizeBytes === 'number' && Number.isFinite(record.sizeBytes) ? record.sizeBytes : null,
        sha256: typeof record.sha256 === 'string' ? record.sha256 : null,
        url: typeof record.url === 'string' ? record.url : null,
    };
    if (!media.ref && !media.url && !media.sha256) return null;
    return media;
}

// ---------------------------------------------------------------------------
// 受控字节读取
// ---------------------------------------------------------------------------

/** 受控副本字节。 */
export interface ControlledImageBytes {
    buffer: Buffer;
    /** 受控文件 ID（来自 `files` 表）；远端抓取时为 null。 */
    fileId: string | null;
    /** 上传目录内的相对路径（POSIX 风格）。 */
    relativePath: string | null;
    /** 媒体引用键（不含凭据与分享链接）。 */
    mediaRef: string;
}

/** 字节读取器（单测可注入）。 */
export type ImageBytesLoader = (media: IngestImageMedia) => Promise<ControlledImageBytes>;

/** 字节读取器选项。 */
export interface ImageBytesLoaderOptions {
    db: ImageIngestDb;
    /** 上传目录（缺省取 `UPLOAD_DIR`，再缺省 `./data/uploads`）。 */
    uploadDir?: string;
    /** 单张图片最大字节数。 */
    maxBytes?: number;
    /** 是否允许走安全抓取读取远端受控副本。 */
    allowRemoteFetch?: boolean;
    /** 测试注入的请求实现。 */
    fetchImpl?: FetchSourceUrlOptions['fetchImpl'];
}

function uploadRootOf(uploadDir?: string): string {
    return resolve(uploadDir ?? (process.env.UPLOAD_DIR || './data/uploads'));
}

/** 读取上传目录内的受控文件（路径必须在上传目录内，禁止任意本地绝对路径）。 */
async function readControlledFile(
    candidate: string,
    uploadDir: string | undefined,
    maxBytes: number,
): Promise<{ buffer: Buffer; relativePath: string }> {
    const base = uploadRootOf(uploadDir);
    const root = await realpath(base).catch(() => null);
    if (!root) throw new CollectorError('上传目录不可用', 500, 'IMAGE_UPLOAD_DIR_UNAVAILABLE');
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
    if (info.size > maxBytes) throw new CollectorError('受控文件超过大小上限', 413, 'IMAGE_MEDIA_TOO_LARGE');
    const buffer = await readFile(location);
    return { buffer, relativePath: relative(root, location).split(sep).join('/') };
}

/**
 * 默认受控字节读取器。
 *
 * 解析顺序：`files` 表登记的本地文件 → 上传目录内的受控路径 → 安全抓取的远端副本。
 * 任何无法解析的引用都以稳定错误码失败，绝不静默返回空内容。
 */
export function createControlledImageBytesLoader(options: ImageBytesLoaderOptions): ImageBytesLoader {
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_IMAGE_BYTES;
    const allowRemote = options.allowRemoteFetch !== false;

    return async (media: IngestImageMedia): Promise<ControlledImageBytes> => {
        const ref = typeof media.ref === 'string' ? media.ref.trim() : '';
        const mediaRef = buildMediaRefKey(media) ?? '';

        if (ref && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ref)) {
            const result = await options.db.query<{
                id: string; path: string; storage_account_id: string | null;
            }>('SELECT id, path, storage_account_id FROM files WHERE id = $1::uuid', [ref]);
            const file = result.rows[0];
            if (!file) throw new CollectorError('受控文件不存在', 404, 'IMAGE_FILE_NOT_FOUND');
            if (file.storage_account_id) {
                throw new CollectorError('受控文件不在本地存储中，无法直接入库', 409, 'IMAGE_FILE_REMOTE_STORAGE_UNSUPPORTED');
            }
            const read = await readControlledFile(file.path, options.uploadDir, maxBytes);
            return { buffer: read.buffer, fileId: file.id, relativePath: read.relativePath, mediaRef: mediaRef || file.id };
        }

        if (ref && !/^https?:\/\//i.test(ref)) {
            const read = await readControlledFile(ref, options.uploadDir, maxBytes);
            return { buffer: read.buffer, fileId: null, relativePath: read.relativePath, mediaRef: mediaRef || ref };
        }

        const remoteUrl = /^https?:\/\//i.test(ref) ? ref : (typeof media.url === 'string' ? media.url.trim() : '');
        if (!remoteUrl) throw new CollectorError('无法解析受控媒体引用', 404, 'IMAGE_MEDIA_REF_UNRESOLVED');
        if (!allowRemote) throw new CollectorError('远端受控副本抓取已关闭', 403, 'IMAGE_REMOTE_FETCH_DISABLED');

        try {
            const response = await fetchSourceUrl(remoteUrl, {
                maxBytes,
                timeoutMs: 15_000,
                fetchImpl: options.fetchImpl,
            });
            if (response.status !== 200) {
                throw new CollectorError('受控副本抓取失败', 502, 'IMAGE_MEDIA_FETCH_FAILED');
            }
            if (response.body.length > maxBytes) {
                throw new CollectorError('受控副本超过大小上限', 413, 'IMAGE_MEDIA_TOO_LARGE');
            }
            return {
                buffer: response.body,
                fileId: null,
                relativePath: null,
                mediaRef: mediaRef || `url:${sha256Hex(remoteUrl)}`,
            };
        } catch (error) {
            if (error instanceof CollectorError) {
                if (error.code === 'SOURCE_URL_TOO_LARGE') {
                    throw new CollectorError('受控副本超过大小上限', 413, 'IMAGE_MEDIA_TOO_LARGE');
                }
                // 只保留稳定错误码，不把地址（可能含分享链接）带进响应与日志。
                const code = error.code.startsWith('SOURCE_URL_') ? error.code : 'IMAGE_MEDIA_FETCH_FAILED';
                throw new CollectorError('受控副本抓取失败', error.statusCode, code);
            }
            throw new CollectorError('受控副本抓取失败', 502, 'IMAGE_MEDIA_FETCH_FAILED');
        }
    };
}

// ---------------------------------------------------------------------------
// 登记表（默认实现绑定真实数据库；单测可注入内存实现）
// ---------------------------------------------------------------------------

/** 视觉分析登记参数。 */
export interface RegisterImageAnalysisInput {
    imageId: string;
    model: string;
    modelVersion: string;
    inputHash: string;
    reuseScopeHash: string;
    promptVersion: string;
    schemaVersion: string;
    taxonomyVersion: string;
    analysisVersion: number;
}

/**
 * 图片入库登记表。
 *
 * 默认实现复用既有 `imageAssetService`（物理内容按 sha256 复用、使用关系按来源登记）
 * 与 `resource_image_analyses` 的版本唯一键；单测可注入内存实现以脱离数据库。
 */
export interface ImageIngestRegistry {
    registerBlob(input: RegisterImageBlobInput): Promise<ImageBlobRecord>;
    registerUsage(input: RegisterImageUsageInput): Promise<ImageUsageRecord>;
    findUsageByMediaRef(sourceId: string, mediaRef: string): Promise<ImageUsageRecord | null>;
    registerAnalysis(input: RegisterImageAnalysisInput): Promise<{ id: string; created: boolean }>;
}

/** 数据库实现。 */
export function createDatabaseImageIngestRegistry(db: ImageIngestDb): ImageIngestRegistry {
    return {
        async registerBlob(input) {
            return registerImageBlob(db, input);
        },
        async registerUsage(input) {
            return registerImageUsage(db, input);
        },
        async findUsageByMediaRef(sourceId, mediaRef) {
            const result = await db.query<{ id: string }>(
                `SELECT id FROM resource_image_usages
                  WHERE source_id = $1::uuid AND media_ref = $2
                  ORDER BY created_at LIMIT 1`, [sourceId, mediaRef]);
            if (!result.rows[0]) return null;
            return getImageUsage(db, result.rows[0].id);
        },
        async registerAnalysis(input) {
            const inserted = await db.query<{ id: string }>(
                `INSERT INTO resource_image_analyses
                    (image_id, model, model_version, input_hash, reuse_scope_hash, prompt_version,
                        schema_version, taxonomy_version, analysis_version, state)
                 VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9, 'pending')
                 ON CONFLICT ON CONSTRAINT resource_image_analyses_version_key DO NOTHING
                 RETURNING id`,
                [input.imageId, input.model, input.modelVersion, input.inputHash, input.reuseScopeHash,
                    input.promptVersion, input.schemaVersion, input.taxonomyVersion, input.analysisVersion]);
            if (inserted.rows[0]) return { id: inserted.rows[0].id, created: true };
            const existing = await db.query<{ id: string }>(
                `SELECT id FROM resource_image_analyses
                  WHERE image_id = $1::uuid AND model = $2 AND model_version = $3 AND input_hash = $4
                    AND reuse_scope_hash = $5 AND prompt_version = $6 AND schema_version = $7
                    AND taxonomy_version = $8 AND analysis_version = $9
                  LIMIT 1`,
                [input.imageId, input.model, input.modelVersion, input.inputHash, input.reuseScopeHash,
                    input.promptVersion, input.schemaVersion, input.taxonomyVersion, input.analysisVersion]);
            if (!existing.rows[0]) throw new CollectorError('视觉分析登记失败', 500, 'IMAGE_ANALYSIS_REGISTER_FAILED');
            return { id: existing.rows[0].id, created: false };
        },
    };
}

// ---------------------------------------------------------------------------
// 分析版本元数据
// ---------------------------------------------------------------------------

/** 视觉分析版本元数据。 */
export interface ImageAnalysisVersions {
    model: string;
    modelVersion: string;
    promptVersion: string;
    schemaVersion: string;
    taxonomyVersion: string;
    analysisVersion: number;
}

/**
 * 解析视觉分析版本元数据。
 *
 * - `prompt_version` / `schema_version`：取自 M5 `aiSchemas.ts` 的常量；
 * - `taxonomy_version`：取自 M5 `aiConfigService.ts` 的 `taxonomyVersion`（默认 `image-taxonomy-v1`）；
 * - `model`：取自 M5 `aiConfigService.ts` 的 `visionModel`（模型名只是配置项，行为不依赖写死模型名）；
 * - `model_version`：M5 没有离线模型摘要接口，登记阶段用显式可配置的常量 `IMAGE_ANALYSIS_MODEL_VERSION`。
 */
export async function resolveImageAnalysisVersions(
    db: ImageIngestDb,
    override?: Partial<ImageAnalysisVersions>,
): Promise<{ versions: ImageAnalysisVersions; warning: string | null }> {
    let config = DEFAULT_AI_CONFIG;
    let warning: string | null = null;
    try {
        config = await readAiConfig(db);
    } catch {
        // AI 配置不可读不影响图片入库：退回默认配置常量，并在结果里给出告警。
        warning = 'AI_CONFIG_UNREADABLE';
    }
    const versions: ImageAnalysisVersions = {
        model: (config.visionModel || DEFAULT_AI_CONFIG.visionModel).trim(),
        modelVersion: IMAGE_ANALYSIS_MODEL_VERSION,
        promptVersion: AI_PROMPT_VERSION,
        schemaVersion: AI_SCHEMA_VERSION,
        taxonomyVersion: (config.taxonomyVersion || DEFAULT_AI_CONFIG.taxonomyVersion).trim(),
        analysisVersion: 1,
    };
    return { versions: { ...versions, ...(override ?? {}) }, warning };
}

// ---------------------------------------------------------------------------
// 入库
// ---------------------------------------------------------------------------

/** 入库结果条目。 */
export interface ImageIngestItem {
    /** 媒体引用键（不含凭据与分享链接）。 */
    mediaRef: string;
    imageId: string;
    sha256: string;
    usageId: string;
    imageRole: string;
    reviewState: string;
    analysisId: string | null;
    /** 使用关系是否复用既有记录（重复入库）。 */
    reused: boolean;
    state: 'registered' | 'quarantined';
}

/** 入库失败条目。 */
export interface ImageIngestFailure {
    mediaRef: string;
    code: string;
    message: string;
    stage: 'resolve' | 'preprocess' | 'register';
}

/** 跳过的媒体条目（非图片类别等）。 */
export interface ImageIngestSkipped {
    mediaRef: string;
    code: string;
}

/** 入库汇总。 */
export interface ImageIngestSummary {
    total: number;
    registered: number;
    quarantined: number;
    failed: number;
    skipped: number;
    usagesCreated: number;
    usagesReused: number;
    analysesCreated: number;
}

/** 入库结果。 */
export interface ImageIngestResult {
    items: ImageIngestItem[];
    failures: ImageIngestFailure[];
    skipped: ImageIngestSkipped[];
    summary: ImageIngestSummary;
    /** 非致命告警（例如 AI 配置不可读）。 */
    warnings: string[];
}

/** 入库参数。 */
export interface ImageIngestInput {
    db: ImageIngestDb;
    sourceId: string;
    sourceRevisionId?: string | null;
    candidateId?: string | null;
    editionId?: string | null;
    assetId?: string | null;
    /** 来源语义（缺省取来源类型 `resource_sources.kind`）。 */
    origin?: string | null;
    groupKey?: string | null;
    /** 授权范围（缺省 `{}`）。 */
    authorizationScope?: Record<string, unknown> | null;
    /** 审核状态（缺省 `pending`；失败图片只会是 `quarantined`）。 */
    reviewState?: string;
    /** 媒体列表（字符串按受控引用处理）。 */
    media: unknown[];
    /** 字节读取器（缺省走受控解析）。 */
    loadBytes?: ImageBytesLoader;
    /** 登记表（缺省绑定 `db`）。 */
    registry?: ImageIngestRegistry;
    uploadDir?: string;
    maxBytes?: number;
    allowRemoteFetch?: boolean;
    fetchImpl?: FetchSourceUrlOptions['fetchImpl'];
    /** 覆盖视觉分析版本元数据。 */
    analysisVersions?: Partial<ImageAnalysisVersions>;
    /** 预处理参数覆盖（像素预算、派生图尺寸等）。 */
    preprocessOptions?: ImagePreprocessOptions;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function requiredUuid(value: unknown, field: string): string {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!UUID_PATTERN.test(text)) throw new CollectorError(`${field} 无效`, 400, 'INVALID_INPUT');
    return text.toLowerCase();
}

function optionalUuid(value: unknown, field: string): string | null {
    if (value === undefined || value === null || value === '') return null;
    return requiredUuid(value, field);
}

function isUniqueViolation(error: unknown): boolean {
    return typeof error === 'object' && error !== null
        && (error as { code?: string }).code === '23505';
}

/** 解析来源语义：显式 origin 优先，否则取来源类型。 */
export async function resolveImageOrigin(
    db: ImageIngestDb,
    sourceId: string,
    explicit?: string | null,
): Promise<string> {
    if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
    const result = await db.query<{ kind: string }>(
        'SELECT kind FROM resource_sources WHERE id = $1::uuid', [sourceId]);
    if (!result.rows[0]) throw new CollectorError('来源不存在', 404, 'SOURCE_NOT_FOUND');
    return result.rows[0].kind.trim() || 'unknown';
}

/**
 * 图片入库：受控媒体 → 物理内容 → 使用关系 → 待处理视觉分析。
 *
 * - 幂等：同一 `(source_id, media_ref)` 重复入库只保留一条 usage；
 * - 失败隔离：单张图片失败进入 `failures`，不影响同批其它图片；
 * - 失败图片只会被登记为 `quarantined`，绝不登记为 `approved`。
 */
export async function ingestImages(input: ImageIngestInput): Promise<ImageIngestResult> {
    const sourceId = requiredUuid(input.sourceId, '来源 ID');
    const candidateId = optionalUuid(input.candidateId, '候选 ID');
    const editionId = optionalUuid(input.editionId, '发行版本 ID');
    const assetId = optionalUuid(input.assetId, '资产 ID');
    const sourceRevisionId = optionalUuid(input.sourceRevisionId, '原始修订 ID');
    const origin = await resolveImageOrigin(input.db, sourceId, input.origin);
    const reviewState = input.reviewState ?? 'pending';
    if (!IMAGE_REVIEW_STATES.includes(reviewState as ImageReviewState)) {
        throw new CollectorError('图片审核状态无效', 400, 'IMAGE_REVIEW_STATE_INVALID');
    }
    const authorizationScope = input.authorizationScope ?? {};

    const registry = input.registry ?? createDatabaseImageIngestRegistry(input.db);
    const loadBytes = input.loadBytes ?? createControlledImageBytesLoader({
        db: input.db,
        uploadDir: input.uploadDir,
        maxBytes: input.maxBytes,
        allowRemoteFetch: input.allowRemoteFetch,
        fetchImpl: input.fetchImpl,
    });

    const { versions, warning } = await resolveImageAnalysisVersions(input.db, input.analysisVersions);
    const warnings = warning ? [warning] : [];
    const reuseScopeHash = computeImageReuseScopeHash(authorizationScope);

    // P1-07 预算闸门：图片入库会占用存储，属于**可暂停**的写入路径；
    // 预算到限就明确失败，不静默继续。撤回、下架、清理与对账路径不受影响。
    try {
        await assertBudgetAvailable(input.db, {
            scopeType: 'global',
            scopeKey: 'global',
            costKind: 'storage',
            period: 'monthly',
        });
    } catch (error) {
        const code = (error as { code?: string })?.code ?? 'BUDGET_EXHAUSTED';
        throw new CollectorError(
            error instanceof Error ? error.message : '存储预算已到上限，图片入库已暂停',
            (error as { statusCode?: number })?.statusCode ?? 409,
            code,
        );
    }

    // P0-02 冻结闸门：冻结范围内（来源 / 候选 / 发行版本）不得新增图片入库。
    // 冻结事实来自 `resource_freeze_records`（单一真相源 `freezeGate`），读不到即不放行。
    const freezeScopes: FreezeScope[] = [{ scopeType: 'source', scopeId: sourceId }];
    if (candidateId) freezeScopes.push({ scopeType: 'candidate', scopeId: candidateId });
    if (editionId) freezeScopes.push({ scopeType: 'edition', scopeId: editionId });
    if ((await findEffectiveFreezes(input.db, freezeScopes)).length > 0) {
        throw new CollectorError('内容已被冻结，图片入库已阻断', 409, 'FROZEN_BLOCKED');
    }

    const items: ImageIngestItem[] = [];
    const failures: ImageIngestFailure[] = [];
    const skipped: ImageIngestSkipped[] = [];

    const rawMedia = Array.isArray(input.media) ? input.media.slice(0, IMAGE_INGEST_MAX_MEDIA_PER_BATCH) : [];
    if (Array.isArray(input.media) && input.media.length > rawMedia.length) {
        warnings.push('IMAGE_MEDIA_BATCH_TRUNCATED');
    }
    let usagesCreated = 0;
    let usagesReused = 0;
    let analysesCreated = 0;

    for (let index = 0; index < rawMedia.length; index += 1) {
        const media = normalizeMediaEntry(rawMedia[index]);
        if (!media) {
            skipped.push({ mediaRef: '', code: 'IMAGE_MEDIA_ENTRY_INVALID' });
            continue;
        }
        const mediaRef = buildMediaRefKey(media) ?? '';
        if (!isImageMediaKind(media.kind)) {
            skipped.push({ mediaRef, code: 'IMAGE_MEDIA_NOT_IMAGE' });
            continue;
        }

        // --- 1) 受控字节 ---------------------------------------------------
        let bytes: ControlledImageBytes;
        try {
            bytes = await loadBytes(media);
        } catch (error) {
            failures.push({
                mediaRef,
                code: error instanceof CollectorError ? error.code : 'IMAGE_MEDIA_RESOLVE_FAILED',
                message: error instanceof Error ? error.message : String(error),
                stage: 'resolve',
            });
            continue;
        }

        // 声明摘要与实际字节必须一致（防止受控引用被替换）。
        const declaredSha = typeof media.sha256 === 'string' ? media.sha256.trim().toLowerCase() : '';
        const actualSha = createHash('sha256').update(bytes.buffer).digest('hex');
        if (declaredSha && /^[0-9a-f]{64}$/.test(declaredSha) && declaredSha !== actualSha) {
            failures.push({
                mediaRef,
                code: 'IMAGE_MEDIA_HASH_MISMATCH',
                message: '受控副本摘要与声明不一致',
                stage: 'resolve',
            });
            continue;
        }

        // --- 2) 预处理（魔数判真实格式、像素预算、方向纠正、派生图、pHash） ---
        let preprocessed;
        try {
            const declaredExtension = resolveDeclaredExtension(media.ref);
            preprocessed = await preprocessImage(bytes.buffer, {
                ...(input.preprocessOptions ?? {}),
                declaredExtension: declaredExtension ?? input.preprocessOptions?.declaredExtension ?? null,
            });
        } catch (error) {
            failures.push({
                mediaRef,
                code: error instanceof ImagePreprocessError ? error.code : 'IMAGE_PREPROCESS_FAILED',
                message: error instanceof Error ? error.message : String(error),
                stage: 'preprocess',
            });
            continue;
        }

        const quarantined = preprocessed.state !== 'ready';

        // --- 3) 物理内容（按 sha256 复用） --------------------------------
        let blob: ImageBlobRecord;
        try {
            blob = await registry.registerBlob({
                sha256: preprocessed.sha256,
                width: preprocessed.width,
                height: preprocessed.height,
                format: preprocessed.format,
                mimeType: preprocessed.mime,
                sizeBytes: preprocessed.sizeBytes,
                phash: preprocessed.phash,
                phashVersion: preprocessed.phashVersion,
                preprocessVersion: preprocessed.preprocessVersion,
                preprocessState: quarantined ? 'quarantined' : 'ready',
                state: quarantined ? 'quarantined' : 'ready',
                fileId: bytes.fileId,
                relativePath: bytes.relativePath,
            });
        } catch (error) {
            failures.push({
                mediaRef,
                code: error instanceof CollectorError ? error.code : 'IMAGE_BLOB_REGISTER_FAILED',
                message: error instanceof Error ? error.message : String(error),
                stage: 'register',
            });
            continue;
        }

        // P1-07：真实入库产生存储成本流水（幂等：同一张图只记一次）。
        await recordStorageCost(input.db, {
            imageId: blob.id,
            bytes: preprocessed.sizeBytes,
            sourceId,
        }).catch(error => {
            // 记账失败不推翻已经发生的入库，但必须留下明确日志，不能静默吞掉。
            console.error('图片存储成本记账失败:', error instanceof Error ? error.message : String(error));
        });

        // --- 4) 使用关系（来源 + 媒体引用幂等） -----------------------------
        const usageInput: RegisterImageUsageInput = {
            imageId: blob.id,
            sourceId,
            sourceRevisionId,
            candidateId,
            editionId,
            assetId,
            origin,
            imageRole: mapMediaRoleToImageRole(media.role),
            groupKey: input.groupKey ?? null,
            sortOrder: index,
            authorizationScope,
            reviewState: quarantined ? 'quarantined' : reviewState,
            mediaRef: bytes.mediaRef || mediaRef || null,
        };

        let usage: ImageUsageRecord;
        let reused = false;
        try {
            const existing = usageInput.mediaRef
                ? await registry.findUsageByMediaRef(sourceId, usageInput.mediaRef)
                : null;
            if (existing) {
                usage = existing;
                reused = true;
            } else {
                usage = await registry.registerUsage(usageInput);
            }
        } catch (error) {
            if (isUniqueViolation(error) && usageInput.mediaRef) {
                // 并发入库撞上唯一约束：复用先落库的那条，不产生第二条 usage。
                const existing = await registry.findUsageByMediaRef(sourceId, usageInput.mediaRef);
                if (!existing) {
                    failures.push({
                        mediaRef,
                        code: 'IMAGE_USAGE_REGISTER_FAILED',
                        message: error instanceof Error ? error.message : String(error),
                        stage: 'register',
                    });
                    continue;
                }
                usage = existing;
                reused = true;
            } else {
                failures.push({
                    mediaRef,
                    code: error instanceof CollectorError ? error.code : 'IMAGE_USAGE_REGISTER_FAILED',
                    message: error instanceof Error ? error.message : String(error),
                    stage: 'register',
                });
                continue;
            }
        }
        if (reused) usagesReused += 1;
        else usagesCreated += 1;

        // --- 5) 视觉分析登记（只登记 pending，不做真实推理） -----------------
        let analysisId: string | null = null;
        if (!quarantined) {
            try {
                const inputHash = computeImageAnalysisInputHash(
                    preprocessed.sha256,
                    preprocessed.derivative?.sha256 ?? null,
                    preprocessed.preprocessVersion,
                );
                const analysis = await registry.registerAnalysis({
                    imageId: blob.id,
                    model: versions.model,
                    modelVersion: versions.modelVersion,
                    inputHash,
                    reuseScopeHash,
                    promptVersion: versions.promptVersion,
                    schemaVersion: versions.schemaVersion,
                    taxonomyVersion: versions.taxonomyVersion,
                    analysisVersion: versions.analysisVersion,
                });
                analysisId = analysis.id;
                if (analysis.created) analysesCreated += 1;
            } catch (error) {
                failures.push({
                    mediaRef,
                    code: error instanceof CollectorError ? error.code : 'IMAGE_ANALYSIS_REGISTER_FAILED',
                    message: error instanceof Error ? error.message : String(error),
                    stage: 'register',
                });
            }
        }

        if (quarantined) {
            failures.push({
                mediaRef,
                code: 'IMAGE_QUARANTINED',
                message: preprocessed.reason ?? '图片无法安全解码，已隔离',
                stage: 'preprocess',
            });
        }

        items.push({
            mediaRef: usageInput.mediaRef ?? mediaRef,
            imageId: blob.id,
            sha256: preprocessed.sha256,
            usageId: usage.id,
            imageRole: usage.imageRole,
            reviewState: usage.reviewState,
            analysisId,
            reused,
            state: quarantined ? 'quarantined' : 'registered',
        });
    }

    const registered = items.filter(item => item.state === 'registered').length;
    const quarantined = items.filter(item => item.state === 'quarantined').length;
    return {
        items,
        failures,
        skipped,
        warnings,
        summary: {
            total: rawMedia.length,
            registered,
            quarantined,
            failed: failures.length,
            skipped: skipped.length,
            usagesCreated,
            usagesReused,
            analysesCreated,
        },
    };
}
