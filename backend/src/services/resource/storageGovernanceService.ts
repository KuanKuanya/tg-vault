import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { pool } from '../../db/index.js';
import { transaction } from '../../db/transaction.js';
import { recordIncident } from './operationIncidentService.js';

/**
 * M3 自动维护阶段：存储治理服务（StorageManager 侧的配额预留、高水位暂停、清理与孤立扫描）。
 *
 * 对应[总方案](../../../../docs/automated-resource-operations-platform-plan.md)：
 * - §10.6 存储成本与清理：
 *   - 任务预留：取得来源文件清单后先估算临时输入与最坏输出，满足卷/账号预留配额后才领取任务，
 *     否则排队/暂停并告警，不能先写满磁盘再失败；
 *   - 磁盘高水位：使用率 ≥ 阈值（默认 85%）时暂停新采集/清洗/植入/转码/新分发写入，
 *     保留撤回、下架、清理与对账；降回安全线并人工确认或自动恢复前不重新开工；
 *   - 清理：先生成 dry-run 报告（列出排除原因），确认后再受控执行；
 *   - 孤立文件扫描：定期扫描无资产/usage/版本/任务/分享/保留策略引用的文件，先生成 dry-run 报告再受控清理；
 *   - 不绕过 StorageManager 直接删文件：本服务只产出可删清单与记账，实际删除由调用方按 path_ref 执行。
 * - §12.2 权限与审计：配置变更与人工恢复写入都记录操作者、时间、前后摘要与原因。
 * - §16.2 风险缓解表「磁盘高水位」行：高水位只暂停新写入，不阻塞撤回/下架/清理；
 *   「保留期/清理误删活跃或审计数据」行：删除前引用计数与 dry-run，保护活跃/争议引用，先标记后清理并留存记录。
 * - §16.3 第 7 条：保留期、高水位阈值、单任务预留、总配额与清理窗口尚未确认，本文件中的默认值为占位值。
 *
 * 约束：
 * - 本模块不执行任何文件系统删除，也不做网络与模型调用；只产出候选清单、判定结果与记账；
 * - 文件路径一律使用受限引用 `path_ref`（`sha256:<64hex>` 或 `file:<id>`），真实磁盘路径不得入库；
 * - 凭据、完整分享链接与提取码不得进入配置、报表与审计行；
 * - 没有观测记录不等于高水位：未观测到的卷不得被当成"正常"展示，也不得凭空暂停写入。
 */

/** 默认卷标识：治理读模型、写端点与本地清理统一使用同一个卷键。 */
export const DEFAULT_VOLUME_KEY = 'default';

/** 审计表名（总方案 §4.3.5）。 */
const AUDIT_TABLE = 'resource_audit_events';
/** 存储配置表名。 */
const CONFIG_TABLE = 'resource_storage_config';
/** 卷观测表名。 */
const VOLUME_TABLE = 'resource_storage_volumes';
/** 预留表名。 */
const RESERVATION_TABLE = 'resource_storage_reservations';
/** 清理批次表名。 */
const CLEANUP_RUN_TABLE = 'resource_storage_cleanup_runs';
/** 清理条目表名。 */
const CLEANUP_ITEM_TABLE = 'resource_storage_cleanup_items';
/** 孤立扫描表名。 */
const ORPHAN_SCAN_TABLE = 'resource_storage_orphan_scans';
/** 孤立文件表名。 */
const ORPHAN_FILE_TABLE = 'resource_storage_orphan_files';

/** 只读句柄：连接池与事务客户端都提供 query。 */
export type StorageReadDb = Pick<Pool, 'query'>;
/** 可写句柄：需要事务时必须提供可 connect 的连接池或事务客户端。 */
export type StorageWriteDb = Pool | PoolClient;

/** 服务端错误：携带机器可读 `code` 与 HTTP `statusCode`。 */
export class StorageGovernanceError extends Error {
    readonly statusCode: number;
    readonly code: string;

    constructor(message: string, statusCode = 400, code = 'INVALID_REQUEST') {
        super(message);
        this.name = 'StorageGovernanceError';
        this.statusCode = statusCode;
        this.code = code;
    }
}

/**
 * 写入种类。
 *
 * - 前五类（新采集/清洗/植入/转码/新分发）会被磁盘高水位暂停；
 * - 后六类（撤回、下架、清理、对账、回读、审计）永不因高水位被暂停（总方案 §10.6、§16.2）。
 */
export type StorageWriteKind =
    | 'collection' | 'processing' | 'distribution' | 'upload' | 'transcode'
    | 'withdrawal' | 'takedown' | 'cleanup' | 'reconciliation' | 'readback' | 'audit';

/** 会被高水位暂停的写入种类。 */
const PAUSABLE_WRITE_KINDS: readonly StorageWriteKind[] = [
    'collection', 'processing', 'distribution', 'upload', 'transcode',
];

/** 存储配置。 */
export interface StorageConfig {
    volumeKey: string;
    tempRetentionDays: number;
    productRetentionDays: number;
    rawRetentionDays: number;
    highWatermarkRatio: number;
    safeWatermarkRatio: number;
    totalQuotaBytes: number | null;
    perTaskReservationBytes: number;
    cleanupWindowStart: string;
    cleanupWindowEnd: string;
    orphanScanIntervalDays: number;
    enabled: boolean;
    version: number;
    updatedAt: string;
}

/** 存储配置默认值集合。 */
export interface StorageConfigDefaults {
    tempRetentionDays: number;
    productRetentionDays: number;
    rawRetentionDays: number;
    highWatermarkRatio: number;
    safeWatermarkRatio: number;
    totalQuotaBytes: number | null;
    perTaskReservationBytes: number;
    cleanupWindowStart: string;
    cleanupWindowEnd: string;
    orphanScanIntervalDays: number;
    enabled: boolean;
    version: number;
}

/**
 * 默认存储治理参数。
 *
 * 注意：这些数值是[总方案 §16.3 第 7 条]尚未确认的默认值（保留期、高水位阈值、单任务预留、
 * 总配额与清理窗口都要等运营确认），当前仅用于让治理能力在没有配置行时也能安全运行。
 * 数值与迁移 `2026121606_storage_manager.sql` 的列默认值一一对应，不得单方面漂移。
 */
export const DEFAULT_STORAGE_CONFIG: StorageConfigDefaults = {
    tempRetentionDays: 3,
    productRetentionDays: 30,
    rawRetentionDays: 90,
    highWatermarkRatio: 0.85,
    safeWatermarkRatio: 0.75,
    totalQuotaBytes: null,
    perTaskReservationBytes: 1073741824,
    cleanupWindowStart: '03:00',
    cleanupWindowEnd: '05:00',
    orphanScanIntervalDays: 7,
    enabled: true,
    version: 1,
};

/** 存储压力视图（控制面读模型）。 */
export interface StoragePressure {
    volumeKey: string;
    totalBytes: number;
    usedBytes: number;
    availableBytes: number;
    /** 没有观测记录时为 null：未知不得填 0 或伪装成正常。 */
    usageRatio: number | null;
    highWatermarkRatio: number;
    safeWatermarkRatio: number;
    highWatermark: boolean;
    writePaused: boolean;
    pausedReason: string | null;
    reservedBytes: number;
    /** 扣掉有效预留后的剩余空间；没有观测记录时为 null。 */
    freeAfterReservation: number | null;
    dataStatus: 'fresh' | 'unknown';
    observedAt: string | null;
}

/** 卷观测状态。 */
export interface VolumeState {
    volumeKey: string;
    totalBytes: number;
    usedBytes: number;
    availableBytes: number;
    usageRatio: number;
    highWatermark: boolean;
    writePaused: boolean;
    pausedReason: string | null;
    pausedAt: string | null;
    lastObservedAt: string;
}

/** 预留状态。 */
export type ReservationState = 'reserved' | 'committed' | 'released' | 'expired';

/** 预留记录的归属类别（与迁移中的 CHECK 一致）。 */
export type ReservationOwnerType =
    | 'collection' | 'processing' | 'distribution' | 'upload' | 'transcode' | 'other';

/** 任务预留记录。 */
export interface Reservation {
    id: string;
    volumeKey: string;
    ownerType: ReservationOwnerType;
    ownerId: string;
    estimatedInputBytes: number;
    estimatedOutputBytes: number;
    reservedBytes: number;
    state: ReservationState;
    idempotencyKey: string;
    expiresAt: string;
    releasedAt: string | null;
    reason: string | null;
    createdAt: string;
    updatedAt: string;
}

/** 清理范围。 */
export type CleanupScope = 'TEMP' | 'PRODUCT' | 'RAW' | 'ALL';
/** 文件类别。 */
export type CleanupKind = 'TEMP' | 'PRODUCT' | 'RAW';
/** 清理判定。 */
export type CleanupDecision = 'DELETE' | 'KEEP' | 'SKIP';

/** 清理候选（调用方提供的文件线索，只允许受限引用）。 */
export interface CleanupCandidate {
    /** 受限引用：`sha256:<64hex>` 或 `file:<id>`，不得是真实磁盘路径。 */
    pathRef: string;
    sizeBytes: number;
    contentDigest?: string | null;
    kind: CleanupKind;
    assetSetId?: string | null;
    candidateId?: string | null;
    editionId?: string | null;
    /** 文件创建时间，用于保留期判定。 */
    createdAt?: string | null;
    /** 额外保护引用：非空即视为受保护，不进入可删清单。 */
    protectedRefs?: readonly string[];
}

/** 清理批次。 */
export interface CleanupRun {
    id: string;
    scope: CleanupScope;
    volumeKey: string;
    state: 'PLANNED' | 'RUNNING' | 'COMPLETED' | 'ABORTED';
    dryRun: boolean;
    candidateCount: number;
    candidateBytes: number;
    deletedCount: number;
    deletedBytes: number;
    skippedCount: number;
    skippedReasons: Record<string, number>;
    report: Record<string, unknown>;
    actor: string | null;
    reason: string | null;
    startedAt: string | null;
    finishedAt: string | null;
    createdAt: string;
    updatedAt: string;
}

/** 清理条目。 */
export interface CleanupItem {
    id: string;
    runId: string;
    assetSetId: string | null;
    candidateId: string | null;
    editionId: string | null;
    pathRef: string;
    contentDigest: string | null;
    sizeBytes: number;
    kind: CleanupKind;
    decision: CleanupDecision;
    skipReason: string | null;
    protectedRefs: string[];
    executedAt: string | null;
    createdAt: string;
}

/** 孤立扫描记录。 */
export interface OrphanScan {
    id: string;
    volumeKey: string;
    state: 'PLANNED' | 'RUNNING' | 'COMPLETED' | 'ABORTED';
    dryRun: boolean;
    scannedFileCount: number;
    orphanCount: number;
    orphanBytes: number;
    report: Record<string, unknown>;
    startedAt: string | null;
    finishedAt: string | null;
    createdAt: string;
    updatedAt: string;
}

/** 孤立文件条目。 */
export interface OrphanFile {
    id: string;
    scanId: string;
    pathRef: string;
    sizeBytes: number;
    contentDigest: string | null;
    reason: string;
    decision: 'REPORTED' | 'RELEASED' | 'KEPT';
    releasedAt: string | null;
    createdAt: string;
}

/** 配置更新入参（白名单字段）。 */
export interface StorageConfigPatch {
    tempRetentionDays?: number;
    productRetentionDays?: number;
    rawRetentionDays?: number;
    highWatermarkRatio?: number;
    safeWatermarkRatio?: number;
    totalQuotaBytes?: number | null;
    perTaskReservationBytes?: number;
    cleanupWindowStart?: string;
    cleanupWindowEnd?: string;
    orphanScanIntervalDays?: number;
    enabled?: boolean;
}

/** 清理批次过滤条件。 */
export interface CleanupRunFilters {
    volumeKey?: string;
    scope?: CleanupScope;
    state?: CleanupRun['state'];
    limit?: number;
    offset?: number;
}

/** 孤立扫描过滤条件。 */
export interface OrphanScanFilters {
    volumeKey?: string;
    state?: OrphanScan['state'];
    limit?: number;
    offset?: number;
}

/** 预留过滤条件。 */
export interface ReservationFilters {
    volumeKey?: string;
    state?: ReservationState;
    ownerType?: ReservationOwnerType;
    ownerId?: string;
    limit?: number;
    offset?: number;
}

/** 写入判定结果。 */
export interface WriteAllowance {
    allowed: boolean;
    reason: string | null;
    code: string | null;
}

// ---------------------------------------------------------------------------
// 纯函数
// ---------------------------------------------------------------------------

/**
 * 计算占用率。
 *
 * - 总量 ≤ 0 视为"总量未知"，返回 0（不得据此判定磁盘健康，只表示无法计算）；
 * - 正常情况返回 used/total，并夹到 [0,1]。
 */
export function computeUsageRatio(usedBytes: number, totalBytes: number): number {
    const used = Number(usedBytes);
    const total = Number(totalBytes);
    if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0) return 0;
    const ratio = used / total;
    if (!Number.isFinite(ratio)) return 0;
    if (ratio <= 0) return 0;
    if (ratio >= 1) return 1;
    return ratio;
}

/** 是否越过高水位线（≥ 判定，与总方案 §10.6 的"使用率 ≥ 85%"一致）。 */
export function isHighWatermark(usageRatio: number, highWatermarkRatio: number): boolean {
    const ratio = Number(usageRatio);
    const threshold = Number(highWatermarkRatio);
    if (!Number.isFinite(ratio) || !Number.isFinite(threshold)) return false;
    return ratio >= threshold;
}

/**
 * 写入种类判定（纯函数，便于单测）。
 *
 * 只有会被高水位暂停的写入种类才受暂停影响；撤回、下架、清理、对账、回读与审计永远放行
 * （总方案 §10.6「保留撤回、下架、清理与对账」、§16.2「高水位只暂停新写入」）。
 */
export function evaluateWriteKind(kind: StorageWriteKind, writePaused: boolean): WriteAllowance {
    if (!PAUSABLE_WRITE_KINDS.includes(kind)) return { allowed: true, reason: null, code: null };
    if (!writePaused) return { allowed: true, reason: null, code: null };
    return { allowed: false, reason: 'HIGH_WATERMARK', code: 'STORAGE_HIGH_WATERMARK' };
}

// ---------------------------------------------------------------------------
// 内部工具
// ---------------------------------------------------------------------------

function toNumber(value: unknown): number {
    if (value === null || value === undefined) return 0;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
}

function toIsoString(value: unknown): string {
    if (value instanceof Date) return value.toISOString();
    if (typeof value === 'string' && value.trim()) {
        const parsed = new Date(value);
        if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
    }
    return new Date(0).toISOString();
}

/** `time` 列统一格式化为 `HH:MM`。 */
function formatClockTime(value: unknown): string {
    if (typeof value !== 'string') return '';
    const match = value.match(/^(\d{2}):(\d{2})/);
    return match ? `${match[1]}:${match[2]}` : value.slice(0, 5);
}

function requireText(value: unknown, field: string, maxLength = 200): string {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
        throw new StorageGovernanceError(`${field} 无效`, 400, 'INVALID_REQUEST');
    }
    return value.trim();
}

function requirePositiveInteger(value: unknown, field: string): number {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new StorageGovernanceError(`${field} 无效`, 400, 'INVALID_REQUEST');
    }
    return parsed;
}

function requireRatio(value: unknown, field: string): number {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed >= 1) {
        throw new StorageGovernanceError(`${field} 无效`, 400, 'INVALID_REQUEST');
    }
    return parsed;
}

function requireNonNegativeInteger(value: unknown, field: string): number {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw new StorageGovernanceError(`${field} 无效`, 400, 'INVALID_REQUEST');
    }
    return parsed;
}

function requireClockTime(value: unknown, field: string): string {
    const text = requireText(value, field, 16);
    if (!/^\d{2}:\d{2}(:\d{2})?$/.test(text)) {
        throw new StorageGovernanceError(`${field} 无效`, 400, 'INVALID_REQUEST');
    }
    return text.slice(0, 5);
}

/**
 * 由稳定键推导确定性 UUID。
 *
 * 审计表的 entity_id 是 uuid，而卷标识是文本键（不是 uuid），
 * 因此卷级审计事件用卷键推导出的确定性 UUID 作为实体 ID：同一卷始终得到同一个 ID，
 * 审计行之间仍可稳定关联，且不泄露真实磁盘路径。
 */
function deterministicUuid(parts: readonly string[]): string {
    const hex = createHash('sha256').update(JSON.stringify(parts)).digest('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** 判断字符串是否含控制字符（不在源码里写不可见字符）。 */
function containsControlCharacter(value: string): boolean {
    for (const char of value) {
        const code = char.charCodeAt(0);
        if (code < 32 || code === 127) return true;
    }
    return false;
}

/**
 * 校验受限文件引用：只允许 `sha256:<64hex>`、`file:<id>` 等受限引用，
 * 真实磁盘路径（绝对路径、盘符、UNC、带协议的地址）一律拒绝（安全红线）。
 */
function requirePathRef(value: unknown): string {
    const text = requireText(value, '文件受限引用', 512);
    if (containsControlCharacter(text)) {
        throw new StorageGovernanceError('文件受限引用包含控制字符', 400, 'INVALID_PATH_REF');
    }
    if (/^[A-Za-z]:[\\/]/.test(text) || text.startsWith('/') || text.startsWith('\\')
        || text.includes('://') || text.includes('\\')) {
        throw new StorageGovernanceError('文件受限引用不得是真实磁盘路径', 400, 'INVALID_PATH_REF');
    }
    return text;
}

function requireLimitOffset(limit: unknown, offset: unknown): { limit: number; offset: number } {
    const parsedLimit = limit === undefined || limit === null ? 50 : Number(limit);
    const parsedOffset = offset === undefined || offset === null ? 0 : Number(offset);
    if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
        throw new StorageGovernanceError('分页参数无效', 400, 'INVALID_REQUEST');
    }
    if (!Number.isSafeInteger(parsedOffset) || parsedOffset < 0) {
        throw new StorageGovernanceError('分页参数无效', 400, 'INVALID_REQUEST');
    }
    return { limit: parsedLimit, offset: parsedOffset };
}

async function databaseNow(db: StorageReadDb): Promise<Date> {
    const result = await db.query<{ now: Date | string }>('SELECT clock_timestamp() AS now');
    const value = result.rows[0]?.now;
    const parsed = value instanceof Date ? value : new Date(String(value));
    if (Number.isNaN(parsed.getTime())) {
        throw new StorageGovernanceError('无法读取数据库时钟', 500, 'DATABASE_CLOCK_UNAVAILABLE');
    }
    return parsed;
}

/** 连接池没有 release()，事务客户端才有：据此区分两者。 */
function isPool(db: StorageWriteDb): db is Pool {
    const candidate = db as unknown as { connect?: unknown; release?: unknown };
    return typeof candidate.connect === 'function' && typeof candidate.release !== 'function';
}

/** 传入连接池时由本函数开启事务；传入事务客户端时调用方持有事务，异常由调用方回滚。 */
async function withStorageTransaction<Result>(
    db: StorageWriteDb,
    operation: (client: PoolClient) => Promise<Result>,
): Promise<Result> {
    if (isPool(db)) return transaction(db, operation);
    return operation(db);
}

interface ConfigRow {
    id: string;
    volume_key: string;
    temp_retention_days: number;
    product_retention_days: number;
    raw_retention_days: number;
    high_watermark_ratio: string | number;
    safe_watermark_ratio: string | number;
    total_quota_bytes: string | number | null;
    per_task_reservation_bytes: string | number;
    cleanup_window_start: string;
    cleanup_window_end: string;
    orphan_scan_interval_days: number;
    enabled: boolean;
    version: string | number;
    updated_at: Date | string;
}

function mapConfig(row: ConfigRow): StorageConfig {
    return {
        volumeKey: row.volume_key,
        tempRetentionDays: Number(row.temp_retention_days),
        productRetentionDays: Number(row.product_retention_days),
        rawRetentionDays: Number(row.raw_retention_days),
        highWatermarkRatio: toNumber(row.high_watermark_ratio),
        safeWatermarkRatio: toNumber(row.safe_watermark_ratio),
        totalQuotaBytes: row.total_quota_bytes === null ? null : toNumber(row.total_quota_bytes),
        perTaskReservationBytes: toNumber(row.per_task_reservation_bytes),
        cleanupWindowStart: formatClockTime(row.cleanup_window_start),
        cleanupWindowEnd: formatClockTime(row.cleanup_window_end),
        orphanScanIntervalDays: Number(row.orphan_scan_interval_days),
        enabled: row.enabled,
        version: toNumber(row.version),
        updatedAt: toIsoString(row.updated_at),
    };
}

/** 审计摘要：只放非敏感治理字段。 */
function configSummary(config: StorageConfig): Record<string, unknown> {
    return {
        volumeKey: config.volumeKey,
        tempRetentionDays: config.tempRetentionDays,
        productRetentionDays: config.productRetentionDays,
        rawRetentionDays: config.rawRetentionDays,
        highWatermarkRatio: config.highWatermarkRatio,
        safeWatermarkRatio: config.safeWatermarkRatio,
        totalQuotaBytes: config.totalQuotaBytes,
        perTaskReservationBytes: config.perTaskReservationBytes,
        cleanupWindowStart: config.cleanupWindowStart,
        cleanupWindowEnd: config.cleanupWindowEnd,
        orphanScanIntervalDays: config.orphanScanIntervalDays,
        enabled: config.enabled,
        version: config.version,
    };
}

interface VolumeRow {
    volume_key: string;
    total_bytes: string | number;
    used_bytes: string | number;
    available_bytes: string | number;
    usage_ratio: string | number;
    high_watermark: boolean;
    write_paused: boolean;
    paused_reason: string | null;
    paused_at: Date | string | null;
    last_observed_at: Date | string;
}

function mapVolume(row: VolumeRow): VolumeState {
    return {
        volumeKey: row.volume_key,
        totalBytes: toNumber(row.total_bytes),
        usedBytes: toNumber(row.used_bytes),
        availableBytes: toNumber(row.available_bytes),
        usageRatio: toNumber(row.usage_ratio),
        highWatermark: row.high_watermark,
        writePaused: row.write_paused,
        pausedReason: row.paused_reason ?? null,
        pausedAt: row.paused_at ? toIsoString(row.paused_at) : null,
        lastObservedAt: toIsoString(row.last_observed_at),
    };
}

interface ReservationRow {
    id: string;
    volume_key: string;
    owner_type: string;
    owner_id: string;
    estimated_input_bytes: string | number;
    estimated_output_bytes: string | number;
    reserved_bytes: string | number;
    state: string;
    idempotency_key: string;
    expires_at: Date | string;
    released_at: Date | string | null;
    reason: string | null;
    created_at: Date | string;
    updated_at: Date | string;
}

function mapReservation(row: ReservationRow): Reservation {
    return {
        id: row.id,
        volumeKey: row.volume_key,
        ownerType: row.owner_type as ReservationOwnerType,
        ownerId: row.owner_id,
        estimatedInputBytes: toNumber(row.estimated_input_bytes),
        estimatedOutputBytes: toNumber(row.estimated_output_bytes),
        reservedBytes: toNumber(row.reserved_bytes),
        state: row.state as ReservationState,
        idempotencyKey: row.idempotency_key,
        expiresAt: toIsoString(row.expires_at),
        releasedAt: row.released_at ? toIsoString(row.released_at) : null,
        reason: row.reason ?? null,
        createdAt: toIsoString(row.created_at),
        updatedAt: toIsoString(row.updated_at),
    };
}

interface CleanupRunRow {
    id: string;
    scope: string;
    volume_key: string;
    state: string;
    dry_run: boolean;
    candidate_count: number;
    candidate_bytes: string | number;
    deleted_count: number;
    deleted_bytes: string | number;
    skipped_count: number;
    skipped_reasons: Record<string, unknown>;
    report: Record<string, unknown>;
    actor: string | null;
    reason: string | null;
    started_at: Date | string | null;
    finished_at: Date | string | null;
    created_at: Date | string;
    updated_at: Date | string;
}

function mapCleanupRun(row: CleanupRunRow): CleanupRun {
    return {
        id: row.id,
        scope: row.scope as CleanupScope,
        volumeKey: row.volume_key,
        state: row.state as CleanupRun['state'],
        dryRun: row.dry_run,
        candidateCount: Number(row.candidate_count),
        candidateBytes: toNumber(row.candidate_bytes),
        deletedCount: Number(row.deleted_count),
        deletedBytes: toNumber(row.deleted_bytes),
        skippedCount: Number(row.skipped_count),
        skippedReasons: (row.skipped_reasons ?? {}) as Record<string, number>,
        report: (row.report ?? {}) as Record<string, unknown>,
        actor: row.actor ?? null,
        reason: row.reason ?? null,
        startedAt: row.started_at ? toIsoString(row.started_at) : null,
        finishedAt: row.finished_at ? toIsoString(row.finished_at) : null,
        createdAt: toIsoString(row.created_at),
        updatedAt: toIsoString(row.updated_at),
    };
}

interface CleanupItemRow {
    id: string;
    run_id: string;
    asset_set_id: string | null;
    candidate_id: string | null;
    edition_id: string | null;
    path_ref: string;
    content_digest: string | null;
    size_bytes: string | number;
    kind: string;
    decision: string;
    skip_reason: string | null;
    protected_refs: unknown;
    executed_at: Date | string | null;
    created_at: Date | string;
}

function mapCleanupItem(row: CleanupItemRow): CleanupItem {
    const refs = Array.isArray(row.protected_refs) ? row.protected_refs.map(item => String(item)) : [];
    return {
        id: row.id,
        runId: row.run_id,
        assetSetId: row.asset_set_id ?? null,
        candidateId: row.candidate_id ?? null,
        editionId: row.edition_id ?? null,
        pathRef: row.path_ref,
        contentDigest: row.content_digest ?? null,
        sizeBytes: toNumber(row.size_bytes),
        kind: row.kind as CleanupKind,
        decision: row.decision as CleanupDecision,
        skipReason: row.skip_reason ?? null,
        protectedRefs: refs,
        executedAt: row.executed_at ? toIsoString(row.executed_at) : null,
        createdAt: toIsoString(row.created_at),
    };
}

interface OrphanScanRow {
    id: string;
    volume_key: string;
    state: string;
    dry_run: boolean;
    scanned_file_count: number;
    orphan_count: number;
    orphan_bytes: string | number;
    report: Record<string, unknown>;
    started_at: Date | string | null;
    finished_at: Date | string | null;
    created_at: Date | string;
    updated_at: Date | string;
}

function mapOrphanScan(row: OrphanScanRow): OrphanScan {
    return {
        id: row.id,
        volumeKey: row.volume_key,
        state: row.state as OrphanScan['state'],
        dryRun: row.dry_run,
        scannedFileCount: Number(row.scanned_file_count),
        orphanCount: Number(row.orphan_count),
        orphanBytes: toNumber(row.orphan_bytes),
        report: (row.report ?? {}) as Record<string, unknown>,
        startedAt: row.started_at ? toIsoString(row.started_at) : null,
        finishedAt: row.finished_at ? toIsoString(row.finished_at) : null,
        createdAt: toIsoString(row.created_at),
        updatedAt: toIsoString(row.updated_at),
    };
}

interface OrphanFileRow {
    id: string;
    scan_id: string;
    path_ref: string;
    size_bytes: string | number;
    content_digest: string | null;
    reason: string;
    decision: string;
    released_at: Date | string | null;
    created_at: Date | string;
}

function mapOrphanFile(row: OrphanFileRow): OrphanFile {
    return {
        id: row.id,
        scanId: row.scan_id,
        pathRef: row.path_ref,
        sizeBytes: toNumber(row.size_bytes),
        contentDigest: row.content_digest ?? null,
        reason: row.reason,
        decision: row.decision as OrphanFile['decision'],
        releasedAt: row.released_at ? toIsoString(row.released_at) : null,
        createdAt: toIsoString(row.created_at),
    };
}

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

/**
 * 读取卷的存储配置。
 *
 * 没有配置行时返回基于 `DEFAULT_STORAGE_CONFIG` 的默认值并且**不写库**：
 * 治理能力必须能在没有配置的情况下安全运行，同时避免静默落库未确认的默认参数。
 */
export async function getStorageConfig(volumeKey: string, db: StorageReadDb = pool): Promise<StorageConfig> {
    const key = requireText(volumeKey, '卷标识');
    const result = await db.query<ConfigRow>(
        `SELECT id, volume_key, temp_retention_days, product_retention_days, raw_retention_days,
                high_watermark_ratio, safe_watermark_ratio, total_quota_bytes, per_task_reservation_bytes,
                cleanup_window_start, cleanup_window_end, orphan_scan_interval_days, enabled, version, updated_at
         FROM ${CONFIG_TABLE} WHERE volume_key = $1`,
        [key],
    );
    const row = result.rows[0];
    if (row) return mapConfig(row);
    const now = await databaseNow(db);
    return {
        ...DEFAULT_STORAGE_CONFIG,
        volumeKey: key,
        updatedAt: now.toISOString(),
    };
}

/** 配置更新选项。 */
export interface StorageConfigOptions {
    actor?: string | null;
    reason?: string | null;
}

const CONFIG_PATCH_KEYS: readonly (keyof StorageConfigPatch)[] = [
    'tempRetentionDays', 'productRetentionDays', 'rawRetentionDays',
    'highWatermarkRatio', 'safeWatermarkRatio', 'totalQuotaBytes',
    'perTaskReservationBytes', 'cleanupWindowStart', 'cleanupWindowEnd',
    'orphanScanIntervalDays', 'enabled',
];

/**
 * 更新（首次写入即创建）卷的存储配置。
 *
 * 只接受白名单字段；写入后配置版本加一，并追加一条审计事件（总方案 §12.2）。
 */
export async function updateStorageConfig(
    volumeKey: string,
    patch: StorageConfigPatch,
    db: StorageWriteDb = pool,
    options: StorageConfigOptions = {},
): Promise<StorageConfig> {
    const key = requireText(volumeKey, '卷标识');
    if (!patch || typeof patch !== 'object') {
        throw new StorageGovernanceError('配置内容无效', 400, 'INVALID_REQUEST');
    }
    for (const field of Object.keys(patch)) {
        if (!CONFIG_PATCH_KEYS.includes(field as keyof StorageConfigPatch)) {
            throw new StorageGovernanceError(`配置字段 ${field} 不可修改`, 400, 'INVALID_REQUEST');
        }
    }

    return withStorageTransaction(db, async client => {
        const current = await client.query<ConfigRow>(
            `SELECT id, volume_key, temp_retention_days, product_retention_days, raw_retention_days,
                    high_watermark_ratio, safe_watermark_ratio, total_quota_bytes, per_task_reservation_bytes,
                    cleanup_window_start, cleanup_window_end, orphan_scan_interval_days, enabled, version, updated_at
             FROM ${CONFIG_TABLE} WHERE volume_key = $1 FOR UPDATE`,
            [key],
        );
        const existing = current.rows[0] ? mapConfig(current.rows[0]) : null;
        const base = existing ?? { ...DEFAULT_STORAGE_CONFIG, volumeKey: key, updatedAt: '' };

        const tempRetentionDays = patch.tempRetentionDays === undefined
            ? base.tempRetentionDays : requirePositiveInteger(patch.tempRetentionDays, '临时保留天数');
        const productRetentionDays = patch.productRetentionDays === undefined
            ? base.productRetentionDays : requirePositiveInteger(patch.productRetentionDays, '成品保留天数');
        const rawRetentionDays = patch.rawRetentionDays === undefined
            ? base.rawRetentionDays : requirePositiveInteger(patch.rawRetentionDays, '原始保留天数');
        const highWatermarkRatio = patch.highWatermarkRatio === undefined
            ? base.highWatermarkRatio : requireRatio(patch.highWatermarkRatio, '高水位阈值');
        const safeWatermarkRatio = patch.safeWatermarkRatio === undefined
            ? base.safeWatermarkRatio : requireRatio(patch.safeWatermarkRatio, '安全水位阈值');
        const totalQuotaBytes = patch.totalQuotaBytes === undefined
            ? base.totalQuotaBytes
            : (patch.totalQuotaBytes === null ? null : requirePositiveInteger(patch.totalQuotaBytes, '存储总配额'));
        const perTaskReservationBytes = patch.perTaskReservationBytes === undefined
            ? base.perTaskReservationBytes
            : requireNonNegativeInteger(patch.perTaskReservationBytes, '单任务预留额度');
        const cleanupWindowStart = patch.cleanupWindowStart === undefined
            ? base.cleanupWindowStart : requireClockTime(patch.cleanupWindowStart, '清理窗口开始时间');
        const cleanupWindowEnd = patch.cleanupWindowEnd === undefined
            ? base.cleanupWindowEnd : requireClockTime(patch.cleanupWindowEnd, '清理窗口结束时间');
        const orphanScanIntervalDays = patch.orphanScanIntervalDays === undefined
            ? base.orphanScanIntervalDays : requirePositiveInteger(patch.orphanScanIntervalDays, '孤立扫描周期');
        const enabled = patch.enabled === undefined ? base.enabled : Boolean(patch.enabled);

        if (safeWatermarkRatio >= highWatermarkRatio) {
            throw new StorageGovernanceError('安全水位阈值必须低于高水位阈值', 400, 'INVALID_REQUEST');
        }

        const updated = await client.query<ConfigRow>(
            `INSERT INTO ${CONFIG_TABLE} AS c
                (volume_key, temp_retention_days, product_retention_days, raw_retention_days,
                 high_watermark_ratio, safe_watermark_ratio, total_quota_bytes, per_task_reservation_bytes,
                 cleanup_window_start, cleanup_window_end, orphan_scan_interval_days, enabled,
                 updated_by, reason, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::time, $10::time, $11, $12, $13, $14,
                     clock_timestamp(), clock_timestamp())
             ON CONFLICT (volume_key) DO UPDATE SET
                temp_retention_days = EXCLUDED.temp_retention_days,
                product_retention_days = EXCLUDED.product_retention_days,
                raw_retention_days = EXCLUDED.raw_retention_days,
                high_watermark_ratio = EXCLUDED.high_watermark_ratio,
                safe_watermark_ratio = EXCLUDED.safe_watermark_ratio,
                total_quota_bytes = EXCLUDED.total_quota_bytes,
                per_task_reservation_bytes = EXCLUDED.per_task_reservation_bytes,
                cleanup_window_start = EXCLUDED.cleanup_window_start,
                cleanup_window_end = EXCLUDED.cleanup_window_end,
                orphan_scan_interval_days = EXCLUDED.orphan_scan_interval_days,
                enabled = EXCLUDED.enabled,
                version = c.version + 1,
                updated_by = EXCLUDED.updated_by,
                reason = EXCLUDED.reason,
                updated_at = clock_timestamp()
             RETURNING id, volume_key, temp_retention_days, product_retention_days, raw_retention_days,
                high_watermark_ratio, safe_watermark_ratio, total_quota_bytes, per_task_reservation_bytes,
                cleanup_window_start, cleanup_window_end, orphan_scan_interval_days, enabled, version, updated_at`,
            [key, tempRetentionDays, productRetentionDays, rawRetentionDays, highWatermarkRatio,
                safeWatermarkRatio, totalQuotaBytes, perTaskReservationBytes, cleanupWindowStart,
                cleanupWindowEnd, orphanScanIntervalDays, enabled, options.actor ?? null, options.reason ?? null],
        );
        const next = mapConfig(updated.rows[0]);

        await client.query(
            `INSERT INTO ${AUDIT_TABLE} (entity_type, entity_id, action, actor_type, actor_id, request_id,
                before_summary, after_summary, reason, created_at)
             VALUES ('storage_config', $1, 'update_storage_config', 'operator', $2, NULL, $3::jsonb, $4::jsonb, $5, clock_timestamp())`,
            [updated.rows[0].id, options.actor ?? null,
                JSON.stringify(existing ? configSummary(existing) : {}),
                JSON.stringify(configSummary(next)),
                options.reason ?? null],
        );
        return next;
    });
}

// ---------------------------------------------------------------------------
// 卷观测与写入闸门
// ---------------------------------------------------------------------------

/** 卷观测入参。 */
export interface ObserveVolumeInput {
    volumeKey: string;
    totalBytes: number;
    usedBytes: number;
    /** 缺省时按 total-used 推算。 */
    availableBytes?: number;
}

/**
 * 记录一次卷观测并更新写入闸门。
 *
 * - 占用率按 computeUsageRatio 计算并归一到 [0,1]；
 * - 越过高水位线即暂停新写入（paused_reason='HIGH_WATERMARK'）；
 * - 降回安全线以下**不自动恢复**：只把 high_watermark 置回 false 并保留暂停原因，
 *   必须显式调用 `resumeVolume` 并经人工确认。
 */
export async function observeVolume(
    input: ObserveVolumeInput,
    db: StorageWriteDb = pool,
): Promise<VolumeState> {
    const volumeKey = requireText(input?.volumeKey, '卷标识');
    const totalBytes = Math.max(0, Math.trunc(Number(input.totalBytes) || 0));
    const usedBytes = Math.max(0, Math.min(Math.trunc(Number(input.usedBytes) || 0), totalBytes));
    const availableBytes = input.availableBytes === undefined || input.availableBytes === null
        ? totalBytes - usedBytes
        : Math.max(0, Math.min(Math.trunc(Number(input.availableBytes) || 0), totalBytes - usedBytes));

    const config = await getStorageConfig(volumeKey, db);
    const usageRatio = computeUsageRatio(usedBytes, totalBytes);
    const highWatermark = isHighWatermark(usageRatio, config.highWatermarkRatio);

    // 暂停闸门是「进入即发生」的状态变化：只有从可写切到暂停时才登记运维事件，
    // 重复观测不重复开事件（同指纹只会累加发生次数）。
    const previous = await db.query<{ write_paused: boolean }>(
        `SELECT write_paused FROM ${VOLUME_TABLE} WHERE volume_key = $1`, [volumeKey]);
    const wasPaused = Boolean(previous.rows[0]?.write_paused);

    const result = await db.query<VolumeRow>(
        `INSERT INTO ${VOLUME_TABLE} AS v
            (volume_key, total_bytes, used_bytes, available_bytes, usage_ratio, high_watermark,
             write_paused, paused_reason, paused_at, last_observed_at, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $6, CASE WHEN $6 THEN 'HIGH_WATERMARK' ELSE NULL END,
                 CASE WHEN $6 THEN clock_timestamp() ELSE NULL END,
                 clock_timestamp(), clock_timestamp(), clock_timestamp())
         ON CONFLICT (volume_key) DO UPDATE SET
            total_bytes = EXCLUDED.total_bytes,
            used_bytes = EXCLUDED.used_bytes,
            available_bytes = EXCLUDED.available_bytes,
            usage_ratio = EXCLUDED.usage_ratio,
            high_watermark = EXCLUDED.high_watermark,
            write_paused = CASE WHEN EXCLUDED.high_watermark THEN true ELSE v.write_paused END,
            paused_reason = CASE WHEN EXCLUDED.high_watermark THEN 'HIGH_WATERMARK' ELSE v.paused_reason END,
            paused_at = CASE WHEN EXCLUDED.high_watermark THEN COALESCE(v.paused_at, clock_timestamp()) ELSE v.paused_at END,
            last_observed_at = clock_timestamp(),
            updated_at = clock_timestamp()
         RETURNING volume_key, total_bytes, used_bytes, available_bytes, usage_ratio, high_watermark,
            write_paused, paused_reason, paused_at, last_observed_at`,
        [volumeKey, totalBytes, usedBytes, availableBytes, usageRatio, highWatermark],
    );
    const volume = mapVolume(result.rows[0]);
    if (volume.writePaused && !wasPaused) {
        await recordHighWatermarkIncident(volumeKey, volume, db);
    }
    return volume;
}

/**
 * 高水位暂停写入 → 运维事件（异常中心统一接线）。
 *
 * - `stage='STORAGE'` 是恢复核验支持的环节：成员按 `storage_volume` 登记，
 *   `scopeRef` 为卷标识，恢复核验据此回读闸门与占用率；
 * - 事件写入失败不得影响观测落库：闸门状态照常生效。
 */
async function recordHighWatermarkIncident(
    volumeKey: string,
    volume: VolumeState,
    db: StorageWriteDb,
): Promise<void> {
    try {
        await recordIncident({
            stage: 'STORAGE',
            category: 'STORAGE_HIGH_WATERMARK',
            title: '存储高水位已暂停新写入',
            reasonCode: 'STORAGE_HIGH_WATERMARK',
            reasonDetail: `占用率 ${(volume.usageRatio * 100).toFixed(1)}% 超过高水位阈值，新采集与分发写入已暂停`,
            severity: 'warn',
            scopeRef: volumeKey,
            members: [{
                scopeType: 'storage_volume',
                scopeRef: volumeKey,
                impactKind: 'blocked',
                detail: { usageRatio: volume.usageRatio, pausedReason: volume.pausedReason },
            }],
        }, db);
    } catch (error) {
        console.error('存储高水位事件登记失败:', error instanceof Error ? error.message : String(error));
    }
}

/**
 * 读取卷的存储压力。
 *
 * 没有观测记录时 usageRatio 为 null、dataStatus='unknown'：
 * 未知不得填 0，也不得显示为"正常"。
 */
export async function getStoragePressure(volumeKey: string, db: StorageReadDb = pool): Promise<StoragePressure> {
    const key = requireText(volumeKey, '卷标识');
    const config = await getStorageConfig(key, db);
    const volume = await db.query<VolumeRow>(
        `SELECT volume_key, total_bytes, used_bytes, available_bytes, usage_ratio, high_watermark,
                write_paused, paused_reason, paused_at, last_observed_at
         FROM ${VOLUME_TABLE} WHERE volume_key = $1`,
        [key],
    );
    const reserved = await db.query<{ reserved: string | number }>(
        `SELECT COALESCE(SUM(reserved_bytes), 0) AS reserved FROM ${RESERVATION_TABLE}
         WHERE volume_key = $1 AND state = 'reserved' AND expires_at > clock_timestamp()`,
        [key],
    );
    const reservedBytes = toNumber(reserved.rows[0]?.reserved);
    const row = volume.rows[0];

    if (!row) {
        return {
            volumeKey: key,
            totalBytes: 0,
            usedBytes: 0,
            availableBytes: 0,
            usageRatio: null,
            highWatermarkRatio: config.highWatermarkRatio,
            safeWatermarkRatio: config.safeWatermarkRatio,
            highWatermark: false,
            writePaused: false,
            pausedReason: null,
            reservedBytes,
            freeAfterReservation: null,
            dataStatus: 'unknown',
            observedAt: null,
        };
    }

    const availableBytes = toNumber(row.available_bytes);
    return {
        volumeKey: key,
        totalBytes: toNumber(row.total_bytes),
        usedBytes: toNumber(row.used_bytes),
        availableBytes,
        usageRatio: toNumber(row.usage_ratio),
        highWatermarkRatio: config.highWatermarkRatio,
        safeWatermarkRatio: config.safeWatermarkRatio,
        highWatermark: row.high_watermark,
        writePaused: row.write_paused,
        pausedReason: row.paused_reason ?? null,
        reservedBytes,
        freeAfterReservation: availableBytes - reservedBytes,
        dataStatus: 'fresh',
        observedAt: toIsoString(row.last_observed_at),
    };
}

/**
 * 写入闸门判定。
 *
 * 签名未带卷键，按"存在任一处于写入暂停的卷即视为存储侧不可写"处理；
 * 需要按卷精确判定时先用 `getStoragePressure(volumeKey)` 或 `reserveStorage` 绑定具体卷。
 * 没有观测记录时放行：没有证据不等于高水位（总方案 §12.5「不得将未知数量填成零」的反面）。
 */
export async function assertWriteAllowed(
    kind: StorageWriteKind,
    db: StorageReadDb = pool,
): Promise<WriteAllowance> {
    if (!PAUSABLE_WRITE_KINDS.includes(kind)) return { allowed: true, reason: null, code: null };
    const paused = await db.query<{ volume_key: string }>(
        `SELECT volume_key FROM ${VOLUME_TABLE} WHERE write_paused = true ORDER BY updated_at DESC LIMIT 1`,
    );
    if (!paused.rows[0]) return { allowed: true, reason: null, code: null };
    return evaluateWriteKind(kind, true);
}

/**
 * 人工确认后恢复写入。
 *
 * - 必须显式确认（confirmed=true），否则拒绝；
 * - 使用率仍高于安全线时拒绝恢复（安全线以下才允许开工）；
 * - 成功后清除暂停标记并记录审计事件。
 */
export async function resumeVolume(
    volumeKey: string,
    db: StorageWriteDb = pool,
    options: { actor?: string | null; confirmed?: boolean } = {},
): Promise<VolumeState> {
    const key = requireText(volumeKey, '卷标识');
    if (options.confirmed !== true) {
        throw new StorageGovernanceError('恢复写入需要人工确认', 409, 'STORAGE_RESUME_NOT_CONFIRMED');
    }
    const config = await getStorageConfig(key, db);

    return withStorageTransaction(db, async client => {
        const current = await client.query<VolumeRow>(
            `SELECT volume_key, total_bytes, used_bytes, available_bytes, usage_ratio, high_watermark,
                    write_paused, paused_reason, paused_at, last_observed_at
             FROM ${VOLUME_TABLE} WHERE volume_key = $1 FOR UPDATE`,
            [key],
        );
        const row = current.rows[0];
        if (!row) {
            throw new StorageGovernanceError('该卷尚无观测记录，无法恢复写入', 404, 'STORAGE_VOLUME_NOT_FOUND');
        }
        const usageRatio = toNumber(row.usage_ratio);
        if (usageRatio > config.safeWatermarkRatio) {
            throw new StorageGovernanceError('磁盘仍高于安全线，不能恢复写入', 409, 'STORAGE_STILL_HIGH');
        }
        const updated = await client.query<VolumeRow>(
            `UPDATE ${VOLUME_TABLE} SET write_paused = false, paused_reason = NULL, paused_at = NULL,
                    high_watermark = $2, updated_at = clock_timestamp()
             WHERE volume_key = $1
             RETURNING volume_key, total_bytes, used_bytes, available_bytes, usage_ratio, high_watermark,
                write_paused, paused_reason, paused_at, last_observed_at`,
            [key, usageRatio >= config.highWatermarkRatio],
        );
        await client.query(
            `INSERT INTO ${AUDIT_TABLE} (entity_type, entity_id, action, actor_type, actor_id, request_id,
                before_summary, after_summary, reason, created_at)
             VALUES ('storage_volume', $1, 'resume_storage_writes', 'operator', $2, NULL, $3::jsonb, $4::jsonb, NULL, clock_timestamp())`,
            [deterministicUuid(['storage_volume', key]), options.actor ?? null,
                JSON.stringify({ writePaused: row.write_paused, pausedReason: row.paused_reason, usageRatio }),
                JSON.stringify({ writePaused: false, pausedReason: null, usageRatio })],
        );
        return mapVolume(updated.rows[0]);
    });
}

// ---------------------------------------------------------------------------
// 任务预留
// ---------------------------------------------------------------------------

/** 预留入参。 */
export interface ReserveStorageInput {
    volumeKey: string;
    ownerType: ReservationOwnerType;
    ownerId: string;
    estimatedInputBytes: number;
    estimatedOutputBytes: number;
    idempotencyKey: string;
    expiresAt?: string | null;
}

/** 默认预留有效期：2 小时。 */
export const DEFAULT_RESERVATION_TTL_MS = 2 * 60 * 60 * 1000;

/** 允许的预留归属类别（与迁移中的 CHECK 一致）。 */
export const RESERVATION_OWNER_TYPES: readonly ReservationOwnerType[] = [
    'collection', 'processing', 'distribution', 'upload', 'transcode', 'other',
];

/**
 * 预留卷空间。
 *
 * 判定顺序：幂等键 → 治理开关 → 高水位暂停 → 单任务预留额度 → 可用容量 → 总配额。
 * 幂等键命中既有预留时直接返回既有预留（不报错、不重复占用）。
 */
export async function reserveStorage(
    input: ReserveStorageInput,
    db: StorageWriteDb = pool,
): Promise<Reservation> {
    const volumeKey = requireText(input?.volumeKey, '卷标识');
    const ownerType = input?.ownerType;
    if (!RESERVATION_OWNER_TYPES.includes(ownerType)) {
        throw new StorageGovernanceError('预留归属类别无效', 400, 'INVALID_REQUEST');
    }
    const ownerId = requireText(input?.ownerId, '归属标识');
    const idempotencyKey = requireText(input?.idempotencyKey, '幂等键', 200);
    const estimatedInputBytes = Math.max(0, Math.trunc(Number(input.estimatedInputBytes) || 0));
    const estimatedOutputBytes = Math.max(0, Math.trunc(Number(input.estimatedOutputBytes) || 0));

    const existing = await db.query<ReservationRow>(
        `SELECT id, volume_key, owner_type, owner_id, estimated_input_bytes, estimated_output_bytes,
                reserved_bytes, state, idempotency_key, expires_at, released_at, reason, created_at, updated_at
         FROM ${RESERVATION_TABLE} WHERE idempotency_key = $1`,
        [idempotencyKey],
    );
    // P1-01：同一幂等键只允许占用一行。
    // - 仍是有效预留 → 直接复用，不重复占用；
    // - 已提交 → 直接复用（这次执行的重复调用）；
    // - 已释放或已过期 → 重新激活**同一行**（不新建行），否则反复调度会让有效预留单调增长。
    let reactivation: ReservationRow | null = null;
    if (existing.rows[0]) {
        const existingReservation = mapReservation(existing.rows[0]);
        const expired = Date.parse(existingReservation.expiresAt) <= Date.now();
        if (existingReservation.state === 'committed') return existingReservation;
        if (existingReservation.state === 'reserved' && !expired) return existingReservation;
        reactivation = existing.rows[0];
    }

    const config = await getStorageConfig(volumeKey, db);
    if (!config.enabled) {
        throw new StorageGovernanceError('存储治理未启用', 409, 'STORAGE_GOVERNANCE_DISABLED');
    }

    const volume = await db.query<VolumeRow>(
        `SELECT volume_key, total_bytes, used_bytes, available_bytes, usage_ratio, high_watermark,
                write_paused, paused_reason, paused_at, last_observed_at
         FROM ${VOLUME_TABLE} WHERE volume_key = $1`,
        [volumeKey],
    );
    const volumeRow = volume.rows[0];
    if (volumeRow?.write_paused) {
        throw new StorageGovernanceError('磁盘处于高水位，已暂停新写入', 409, 'STORAGE_HIGH_WATERMARK');
    }

    const required = estimatedInputBytes + estimatedOutputBytes;
    if (required < config.perTaskReservationBytes) {
        throw new StorageGovernanceError('单任务预留额度不足', 400, 'STORAGE_RESERVATION_TOO_SMALL');
    }

    const reserved = await db.query<{ reserved: string | number }>(
        `SELECT COALESCE(SUM(reserved_bytes), 0) AS reserved FROM ${RESERVATION_TABLE}
         WHERE volume_key = $1 AND state = 'reserved' AND expires_at > clock_timestamp()`,
        [volumeKey],
    );
    const reservedBytes = toNumber(reserved.rows[0]?.reserved);

    const availableBytes = volumeRow ? toNumber(volumeRow.available_bytes) : null;
    const usedBytes = volumeRow ? toNumber(volumeRow.used_bytes) : 0;
    if (availableBytes !== null) {
        if (availableBytes - reservedBytes - required < 0) {
            throw new StorageGovernanceError('磁盘可用空间不足以完成预留', 409, 'STORAGE_RESERVATION_DENIED');
        }
    } else if (config.totalQuotaBytes !== null) {
        // 没有卷观测时只能用总配额估算可用量（观测缺失本身不是高水位证据）。
        if (config.totalQuotaBytes - reservedBytes - required < 0) {
            throw new StorageGovernanceError('磁盘可用空间不足以完成预留', 409, 'STORAGE_RESERVATION_DENIED');
        }
    }
    if (config.totalQuotaBytes !== null && usedBytes + reservedBytes + required > config.totalQuotaBytes) {
        throw new StorageGovernanceError('超出存储总配额', 409, 'STORAGE_QUOTA_EXCEEDED');
    }

    const expiresAt = input.expiresAt
        ? new Date(input.expiresAt).toISOString()
        : new Date(Date.now() + DEFAULT_RESERVATION_TTL_MS).toISOString();
    if (Number.isNaN(Date.parse(expiresAt))) {
        throw new StorageGovernanceError('预留到期时间无效', 400, 'INVALID_REQUEST');
    }

    if (reactivation) {
        const reactivated = await db.query<ReservationRow>(
            `UPDATE ${RESERVATION_TABLE}
             SET estimated_input_bytes = $2, estimated_output_bytes = $3, reserved_bytes = $4,
                 state = 'reserved', expires_at = $5, released_at = NULL, reason = NULL,
                 updated_at = clock_timestamp()
             WHERE id = $1
             RETURNING id, volume_key, owner_type, owner_id, estimated_input_bytes, estimated_output_bytes,
                reserved_bytes, state, idempotency_key, expires_at, released_at, reason, created_at, updated_at`,
            [reactivation.id, estimatedInputBytes, estimatedOutputBytes, required, expiresAt],
        );
        return mapReservation(reactivated.rows[0]);
    }

    const inserted = await db.query<ReservationRow>(
        `INSERT INTO ${RESERVATION_TABLE}
            (volume_key, owner_type, owner_id, estimated_input_bytes, estimated_output_bytes,
             reserved_bytes, state, idempotency_key, expires_at, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'reserved', $7, $8, clock_timestamp(), clock_timestamp())
         RETURNING id, volume_key, owner_type, owner_id, estimated_input_bytes, estimated_output_bytes,
            reserved_bytes, state, idempotency_key, expires_at, released_at, reason, created_at, updated_at`,
        [volumeKey, ownerType, ownerId, estimatedInputBytes, estimatedOutputBytes,
            required, idempotencyKey, expiresAt],
    );
    return mapReservation(inserted.rows[0]);
}

/** 提交预留（空间已实际占用）。 */
export async function commitReservation(id: string, db: StorageWriteDb = pool): Promise<Reservation> {
    const reservationId = requireText(id, '预留 ID');
    const current = await db.query<ReservationRow>(
        `SELECT id, volume_key, owner_type, owner_id, estimated_input_bytes, estimated_output_bytes,
                reserved_bytes, state, idempotency_key, expires_at, released_at, reason, created_at, updated_at
         FROM ${RESERVATION_TABLE} WHERE id = $1`,
        [reservationId],
    );
    const row = current.rows[0];
    if (!row) throw new StorageGovernanceError('预留记录不存在', 404, 'STORAGE_RESERVATION_NOT_FOUND');
    if (row.state === 'released') {
        throw new StorageGovernanceError('预留已释放，不能提交', 409, 'STORAGE_RESERVATION_NOT_COMMITTABLE');
    }
    const updated = await db.query<ReservationRow>(
        `UPDATE ${RESERVATION_TABLE} SET state = 'committed', updated_at = clock_timestamp()
         WHERE id = $1
         RETURNING id, volume_key, owner_type, owner_id, estimated_input_bytes, estimated_output_bytes,
            reserved_bytes, state, idempotency_key, expires_at, released_at, reason, created_at, updated_at`,
        [reservationId],
    );
    return mapReservation(updated.rows[0]);
}

/** 释放预留（空间归还）。 */
export async function releaseReservation(
    id: string,
    db: StorageWriteDb = pool,
    options: { reason?: string | null } = {},
): Promise<Reservation> {
    const reservationId = requireText(id, '预留 ID');
    const current = await db.query<ReservationRow>(
        `SELECT id, volume_key, owner_type, owner_id, estimated_input_bytes, estimated_output_bytes,
                reserved_bytes, state, idempotency_key, expires_at, released_at, reason, created_at, updated_at
         FROM ${RESERVATION_TABLE} WHERE id = $1`,
        [reservationId],
    );
    const row = current.rows[0];
    if (!row) throw new StorageGovernanceError('预留记录不存在', 404, 'STORAGE_RESERVATION_NOT_FOUND');
    if (row.state === 'committed') {
        throw new StorageGovernanceError('预留已提交，不能释放', 409, 'STORAGE_RESERVATION_NOT_RELEASABLE');
    }
    if (row.state === 'released') return mapReservation(row);
    const updated = await db.query<ReservationRow>(
        `UPDATE ${RESERVATION_TABLE}
         SET state = 'released', released_at = clock_timestamp(), reason = COALESCE($2, reason),
             updated_at = clock_timestamp()
         WHERE id = $1
         RETURNING id, volume_key, owner_type, owner_id, estimated_input_bytes, estimated_output_bytes,
            reserved_bytes, state, idempotency_key, expires_at, released_at, reason, created_at, updated_at`,
        [reservationId, options.reason ?? null],
    );
    return mapReservation(updated.rows[0]);
}

/** 列出预留记录。 */
export async function listReservations(
    filters: ReservationFilters = {},
    db: StorageReadDb = pool,
): Promise<Reservation[]> {
    const { limit, offset } = requireLimitOffset(filters.limit, filters.offset);
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (filters.volumeKey) {
        params.push(filters.volumeKey);
        conditions.push(`volume_key = $${params.length}`);
    }
    if (filters.state) {
        params.push(filters.state);
        conditions.push(`state = $${params.length}`);
    }
    if (filters.ownerType) {
        params.push(filters.ownerType);
        conditions.push(`owner_type = $${params.length}`);
    }
    if (filters.ownerId) {
        params.push(filters.ownerId);
        conditions.push(`owner_id = $${params.length}`);
    }
    params.push(limit, offset);
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const result = await db.query<ReservationRow>(
        `SELECT id, volume_key, owner_type, owner_id, estimated_input_bytes, estimated_output_bytes,
                reserved_bytes, state, idempotency_key, expires_at, released_at, reason, created_at, updated_at
         FROM ${RESERVATION_TABLE} ${where}
         ORDER BY created_at DESC, id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
    );
    return result.rows.map(mapReservation);
}

// ---------------------------------------------------------------------------
// 清理
// ---------------------------------------------------------------------------

/** 清理保护判定结果。 */
interface ProtectionResult {
    skipReason: string | null;
    /** 实际存在的资产集 ID：资产集不存在时为 null（外键列不能写入不存在的 ID）。 */
    assetSetId: string | null;
}

/**
 * 保护判定（总方案 §10.6、§16.2）：
 * 资产集缺失/未就绪/当前版本、活跃分发目标、已上线或发布中、争议下架工单、仍在保留期。
 *
 * `retentionAlreadyChecked` 用于执行阶段：保留期是候选文件的固有属性（只会越来越旧），
 * 已在计划阶段判定过，执行时不再重复判定，避免因缺少候选创建时间而误判为仍在保留期。
 */
async function evaluateProtection(
    db: StorageReadDb,
    candidate: CleanupCandidate,
    config: StorageConfig,
    nowMs: number,
    retentionAlreadyChecked = false,
): Promise<ProtectionResult> {
    const assetSetId = candidate.assetSetId ?? null;
    const candidateId = candidate.candidateId ?? null;
    const editionId = candidate.editionId ?? null;

    if (assetSetId) {
        const assetSet = await db.query<{ status: string; is_current: boolean }>(
            'SELECT status, is_current FROM resource_asset_sets WHERE id = $1',
            [assetSetId],
        );
        const row = assetSet.rows[0];
        if (!row) return { skipReason: 'ASSET_SET_NOT_FOUND', assetSetId: null };
        if (row.status !== 'READY') return { skipReason: 'ASSET_SET_NOT_READY', assetSetId };
        if (row.is_current) return { skipReason: 'CURRENT_VERSION', assetSetId };

        const distribution = await db.query<{ found: string }>(
            `SELECT '1' AS found FROM resource_distribution_plans p
             JOIN resource_distribution_targets t ON t.plan_id = p.id
             WHERE (p.asset_set_id = $1 OR ($2::uuid IS NOT NULL AND p.candidate_id = $2))
               AND t.state IN ('WAITING','TRANSFERRING','TRANSFERRED','VERIFYING','CREATING_SHARE','READY')
             LIMIT 1`,
            [assetSetId, candidateId],
        );
        if (distribution.rows[0]) return { skipReason: 'ACTIVE_DISTRIBUTION', assetSetId };

        const published = await db.query<{ found: string }>(
            `SELECT '1' AS found FROM resource_publication_bindings b
             WHERE b.state = 'active' AND b.applied_revision > 0
               AND (($2::uuid IS NOT NULL AND b.candidate_id = $2)
                    OR EXISTS (SELECT 1 FROM resource_publication_items pi
                               WHERE pi.binding_id = b.id AND pi.asset_set_id = $1))
             LIMIT 1`,
            [assetSetId, candidateId],
        );
        if (published.rows[0]) return { skipReason: 'PUBLISHED_OR_PUBLISHING', assetSetId };

        const disputed = await db.query<{ found: string }>(
            `SELECT '1' AS found FROM resource_takedown_requests t
             WHERE t.state NOT IN ('closed','rejected')
               AND ((t.scope_type = 'candidate' AND t.scope_id = $2)
                 OR (t.scope_type = 'asset_set' AND t.scope_id = $1)
                 OR (t.scope_type = 'edition' AND t.scope_id = $3))
             LIMIT 1`,
            [assetSetId, candidateId, editionId],
        );
        if (disputed.rows[0]) return { skipReason: 'DISPUTED', assetSetId };
    }

    if (retentionAlreadyChecked) return { skipReason: null, assetSetId };

    const retentionDays = candidate.kind === 'TEMP'
        ? config.tempRetentionDays
        : candidate.kind === 'PRODUCT' ? config.productRetentionDays : config.rawRetentionDays;
    const createdAt = candidate.createdAt ? Date.parse(candidate.createdAt) : Number.NaN;
    if (!Number.isFinite(createdAt) || nowMs - createdAt < retentionDays * 86400000) {
        // 缺少创建时间时保守判定为仍在保留期（无法证明已过期就不得清理）。
        return { skipReason: 'WITHIN_RETENTION', assetSetId };
    }

    return { skipReason: null, assetSetId };
}

/** 清理计划入参。 */
export interface PlanCleanupInput {
    scope: CleanupScope;
    volumeKey: string;
    dryRun?: boolean;
    candidates: readonly CleanupCandidate[];
}

/**
 * 生成清理候选清单（dry-run 报告）。
 *
 * 只产出判定结果，不删除任何文件：服务不绕过 StorageManager 直接删文件（总方案 §10.6）。
 */
export async function planCleanup(
    input: PlanCleanupInput,
    db: StorageWriteDb = pool,
    options: { actor?: string | null; reason?: string | null } = {},
): Promise<CleanupRun & { items: CleanupItem[] }> {
    const scope = input?.scope;
    if (scope !== 'TEMP' && scope !== 'PRODUCT' && scope !== 'RAW' && scope !== 'ALL') {
        throw new StorageGovernanceError('清理范围无效', 400, 'INVALID_REQUEST');
    }
    const volumeKey = requireText(input?.volumeKey, '卷标识');
    const dryRun = input.dryRun === undefined ? true : Boolean(input.dryRun);
    const candidates = Array.isArray(input.candidates) ? input.candidates : [];

    const config = await getStorageConfig(volumeKey, db);
    const now = await databaseNow(db);
    const nowMs = now.getTime();

    const inScope = candidates.filter(candidate => scope === 'ALL' || candidate.kind === scope);
    const skippedReasons: Record<string, number> = {};
    let skippedCount = 0;
    let candidateBytes = 0;

    const decided: Array<{
        candidate: CleanupCandidate;
        decision: CleanupDecision;
        skipReason: string | null;
        protectedRefs: string[];
        resolvedAssetSetId: string | null;
    }> = [];
    for (const candidate of inScope) {
        const pathRef = requirePathRef(candidate.pathRef);
        const sizeBytes = Math.max(0, Math.trunc(Number(candidate.sizeBytes) || 0));
        const protectedRefs = (candidate.protectedRefs ?? ([] as string[])).map((item: string) => String(item));
        candidateBytes += sizeBytes;
        const protection = await evaluateProtection(db, candidate, config, nowMs);
        let decision: CleanupDecision;
        let skipReason: string | null = protection.skipReason;
        if (skipReason) {
            decision = 'SKIP';
        } else if (protectedRefs.length) {
            decision = 'KEEP';
            skipReason = 'PROTECTED_REFERENCE';
        } else {
            decision = 'DELETE';
        }
        if (skipReason) {
            skippedCount += 1;
            skippedReasons[skipReason] = (skippedReasons[skipReason] ?? 0) + 1;
        }
        decided.push({
            candidate: { ...candidate, pathRef, sizeBytes },
            decision,
            skipReason,
            protectedRefs,
            resolvedAssetSetId: protection.assetSetId,
        });
    }

    const report = {
        scope,
        scanned: candidates.length,
        inScope: inScope.length,
        outOfScope: candidates.length - inScope.length,
        deletable: decided.filter(item => item.decision === 'DELETE').length,
        note: '服务不执行文件系统删除；实际删除由调用方按 path_ref 执行',
    };

    return withStorageTransaction(db, async client => {
        const run = await client.query<CleanupRunRow>(
            `INSERT INTO ${CLEANUP_RUN_TABLE}
                (scope, volume_key, state, dry_run, candidate_count, candidate_bytes, deleted_count, deleted_bytes,
                 skipped_count, skipped_reasons, report, actor, reason, created_at, updated_at)
             VALUES ($1, $2, 'PLANNED', $3, $4, $5, 0, 0, $6, $7::jsonb, $8::jsonb, $9, $10,
                     clock_timestamp(), clock_timestamp())
             RETURNING id, scope, volume_key, state, dry_run, candidate_count, candidate_bytes, deleted_count,
                deleted_bytes, skipped_count, skipped_reasons, report, actor, reason, started_at, finished_at,
                created_at, updated_at`,
            [scope, volumeKey, dryRun, decided.length, candidateBytes, skippedCount,
                JSON.stringify(skippedReasons), JSON.stringify(report), options.actor ?? null, options.reason ?? null],
        );
        const runRow = run.rows[0];

        const items: CleanupItem[] = [];
        for (const entry of decided) {
            const inserted = await client.query<CleanupItemRow>(
                `INSERT INTO ${CLEANUP_ITEM_TABLE}
                    (run_id, asset_set_id, candidate_id, edition_id, path_ref, content_digest, size_bytes,
                     kind, decision, skip_reason, protected_refs, created_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, clock_timestamp())
                 RETURNING id, run_id, asset_set_id, candidate_id, edition_id, path_ref, content_digest, size_bytes,
                    kind, decision, skip_reason, protected_refs, executed_at, created_at`,
                [runRow.id, entry.resolvedAssetSetId, entry.candidate.candidateId ?? null,
                    entry.candidate.editionId ?? null, entry.candidate.pathRef, entry.candidate.contentDigest ?? null,
                    entry.candidate.sizeBytes, entry.candidate.kind, entry.decision, entry.skipReason,
                    JSON.stringify(entry.protectedRefs)],
            );
            items.push(mapCleanupItem(inserted.rows[0]));
        }

        return { ...mapCleanupRun(runRow), items };
    });
}

/** 列出可执行清理条目（只返回未被保护的 DELETE 条目）。 */
export async function listExecutableCleanupItems(
    runId: string,
    db: StorageReadDb = pool,
): Promise<CleanupItem[]> {
    const id = requireText(runId, '清理批次 ID');
    const result = await db.query<CleanupItemRow>(
        `SELECT id, run_id, asset_set_id, candidate_id, edition_id, path_ref, content_digest, size_bytes,
                kind, decision, skip_reason, protected_refs, executed_at, created_at
         FROM ${CLEANUP_ITEM_TABLE}
         WHERE run_id = $1 AND decision = 'DELETE' AND protected_refs = '[]'::jsonb
         ORDER BY created_at, id`,
        [id],
    );
    return result.rows.map(mapCleanupItem);
}

/**
 * 执行清理批次。
 *
 * - dry-run 批次不可执行；
 * - 执行时重新做一次保护判定，此刻已受保护的条目改为 SKIP 并跳过；
 * - 只把仍为 DELETE 的条目标记 executed_at 并累计回收量；
 * - 服务本身不删除任何文件系统文件，只产出可删清单与记账。
 */
export async function executeCleanup(
    runId: string,
    db: StorageWriteDb = pool,
    options: { actor?: string | null } = {},
): Promise<CleanupRun> {
    const id = requireText(runId, '清理批次 ID');

    return withStorageTransaction(db, async client => {
        const run = await client.query<CleanupRunRow>(
            `SELECT id, scope, volume_key, state, dry_run, candidate_count, candidate_bytes, deleted_count,
                    deleted_bytes, skipped_count, skipped_reasons, report, actor, reason, started_at, finished_at,
                    created_at, updated_at
             FROM ${CLEANUP_RUN_TABLE} WHERE id = $1 FOR UPDATE`,
            [id],
        );
        const runRow = run.rows[0];
        if (!runRow) throw new StorageGovernanceError('清理批次不存在', 404, 'STORAGE_CLEANUP_RUN_NOT_FOUND');
        if (runRow.dry_run) {
            throw new StorageGovernanceError('dry-run 报告不可执行', 409, 'CLEANUP_DRY_RUN_NOT_EXECUTABLE');
        }

        const config = await getStorageConfig(runRow.volume_key, client);
        const now = await databaseNow(client);
        const nowMs = now.getTime();

        const items = await client.query<CleanupItemRow>(
            `SELECT id, run_id, asset_set_id, candidate_id, edition_id, path_ref, content_digest, size_bytes,
                    kind, decision, skip_reason, protected_refs, executed_at, created_at
             FROM ${CLEANUP_ITEM_TABLE} WHERE run_id = $1 ORDER BY created_at, id`,
            [id],
        );

        let deletedCount = 0;
        let deletedBytes = 0;
        for (const item of items.rows) {
            if (item.decision !== 'DELETE') continue;
            const candidate: CleanupCandidate = {
                pathRef: item.path_ref,
                sizeBytes: toNumber(item.size_bytes),
                kind: item.kind as CleanupKind,
                assetSetId: item.asset_set_id ?? null,
                candidateId: item.candidate_id ?? null,
                editionId: item.edition_id ?? null,
            };
            const protection = await evaluateProtection(client, candidate, config, nowMs, true);
            if (protection.skipReason) {
                await client.query(
                    `UPDATE ${CLEANUP_ITEM_TABLE} SET decision = 'SKIP', skip_reason = $2, executed_at = NULL
                     WHERE id = $1`,
                    [item.id, protection.skipReason],
                );
                continue;
            }
            await client.query(
                `UPDATE ${CLEANUP_ITEM_TABLE} SET executed_at = clock_timestamp() WHERE id = $1`,
                [item.id],
            );
            deletedCount += 1;
            deletedBytes += toNumber(item.size_bytes);
        }

        const after = await client.query<CleanupItemRow>(
            `SELECT id, run_id, asset_set_id, candidate_id, edition_id, path_ref, content_digest, size_bytes,
                    kind, decision, skip_reason, protected_refs, executed_at, created_at
             FROM ${CLEANUP_ITEM_TABLE} WHERE run_id = $1 ORDER BY created_at, id`,
            [id],
        );
        const skippedReasons: Record<string, number> = {};
        let skippedCount = 0;
        for (const item of after.rows) {
            if (item.decision === 'DELETE') continue;
            skippedCount += 1;
            const reason = item.skip_reason ?? 'UNCLASSIFIED';
            skippedReasons[reason] = (skippedReasons[reason] ?? 0) + 1;
        }

        const report = {
            ...(runRow.report ?? {}),
            executed: true,
            executedAt: new Date(nowMs).toISOString(),
            actor: options.actor ?? runRow.actor ?? null,
            note: '服务不执行文件系统删除；实际删除由调用方按 path_ref 执行',
        };
        const updated = await client.query<CleanupRunRow>(
            `UPDATE ${CLEANUP_RUN_TABLE}
             SET state = 'COMPLETED', started_at = COALESCE(started_at, clock_timestamp()),
                 finished_at = clock_timestamp(), deleted_count = $2, deleted_bytes = $3,
                 skipped_count = $4, skipped_reasons = $5::jsonb, report = $6::jsonb,
                 updated_at = clock_timestamp()
             WHERE id = $1
             RETURNING id, scope, volume_key, state, dry_run, candidate_count, candidate_bytes, deleted_count,
                deleted_bytes, skipped_count, skipped_reasons, report, actor, reason, started_at, finished_at,
                created_at, updated_at`,
            [id, deletedCount, deletedBytes, skippedCount, JSON.stringify(skippedReasons), JSON.stringify(report)],
        );
        return mapCleanupRun(updated.rows[0]);
    });
}

/** 列出清理批次（只返回受限引用，不含真实路径）。 */
export async function listCleanupRuns(
    filters: CleanupRunFilters = {},
    db: StorageReadDb = pool,
): Promise<CleanupRun[]> {
    const { limit, offset } = requireLimitOffset(filters.limit, filters.offset);
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (filters.volumeKey) {
        params.push(filters.volumeKey);
        conditions.push(`volume_key = $${params.length}`);
    }
    if (filters.scope) {
        params.push(filters.scope);
        conditions.push(`scope = $${params.length}`);
    }
    if (filters.state) {
        params.push(filters.state);
        conditions.push(`state = $${params.length}`);
    }
    params.push(limit, offset);
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const result = await db.query<CleanupRunRow>(
        `SELECT id, scope, volume_key, state, dry_run, candidate_count, candidate_bytes, deleted_count,
                deleted_bytes, skipped_count, skipped_reasons, report, actor, reason, started_at, finished_at,
                created_at, updated_at
         FROM ${CLEANUP_RUN_TABLE} ${where}
         ORDER BY created_at DESC, id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
    );
    return result.rows.map(mapCleanupRun);
}

// ---------------------------------------------------------------------------
// 孤立文件扫描
// ---------------------------------------------------------------------------

/** 孤立扫描入参。 */
export interface PlanOrphanScanInput {
    volumeKey: string;
    files: readonly { pathRef: string; sizeBytes: number; contentDigest?: string | null }[];
}

/**
 * 判定一个受限引用是否仍被引用。
 *
 * 引用来源：files 表、resource_assets（经 asset_set_id 关联 resource_asset_sets 再落到 files.path）、
 * resource_distribution_files、resource_processing_jobs、resource_share_links 与 resource_cloud_shares。
 *
 * 导出供编排层复用：孤儿文件清理在真正删除磁盘文件之前必须先问一次「还有没有人引用它」，
 * 仍有引用就跳过删除（总方案 §10.6「删除前引用计数」、§16.2「保护活跃/争议引用」）。
 */
export async function hasReference(db: StorageReadDb, pathRef: string): Promise<boolean> {
    const result = await db.query<{ referenced: boolean }>(
        `WITH ref_files AS (
             SELECT f.id FROM files f
             WHERE ($1::text LIKE 'file:%' AND f.id::text = substring($1::text FROM 6))
                OR f.path = $1::text
         ),
         ref_assets AS (
             SELECT ra.id, ra.asset_set_id FROM resource_assets ra WHERE ra.file_id IN (SELECT id FROM ref_files)
         ),
         ref_sets AS (
             SELECT DISTINCT asset_set_id FROM ref_assets
         ),
         ref_candidates AS (
             SELECT DISTINCT s.candidate_id FROM resource_asset_sets s WHERE s.id IN (SELECT asset_set_id FROM ref_sets)
         ),
         ref_targets AS (
             SELECT t.id FROM resource_distribution_targets t
             JOIN resource_distribution_plans p ON p.id = t.plan_id
             WHERE p.asset_set_id IN (SELECT asset_set_id FROM ref_sets)
                OR p.candidate_id IN (SELECT candidate_id FROM ref_candidates)
         )
         SELECT (
             EXISTS (SELECT 1 FROM ref_files)
             OR EXISTS (SELECT 1 FROM ref_assets)
             OR EXISTS (SELECT 1 FROM resource_distribution_files df WHERE df.asset_id IN (SELECT id FROM ref_assets))
             OR EXISTS (SELECT 1 FROM resource_processing_jobs j
                        WHERE j.input_set_id IN (SELECT asset_set_id FROM ref_sets)
                           OR j.output_set_id IN (SELECT asset_set_id FROM ref_sets))
             OR EXISTS (SELECT 1 FROM resource_share_links sl WHERE sl.target_id IN (SELECT id FROM ref_targets))
             OR EXISTS (SELECT 1 FROM resource_cloud_shares cs WHERE cs.candidate_id IN (SELECT candidate_id FROM ref_candidates))
         ) AS referenced`,
        [pathRef],
    );
    return Boolean(result.rows[0]?.referenced);
}

/**
 * 生成孤立文件扫描报告（dry-run）。
 *
 * 只有没有任何引用的文件才进入孤立列表；服务不删除任何文件，只做记账。
 */
export async function planOrphanScan(
    input: PlanOrphanScanInput,
    db: StorageWriteDb = pool,
): Promise<OrphanScan & { files: OrphanFile[] }> {
    const volumeKey = requireText(input?.volumeKey, '卷标识');
    const files = Array.isArray(input?.files) ? input.files : [];

    const orphans: Array<{ pathRef: string; sizeBytes: number; contentDigest: string | null }> = [];
    let orphanBytes = 0;
    for (const file of files) {
        const pathRef = requirePathRef(file.pathRef);
        const sizeBytes = Math.max(0, Math.trunc(Number(file.sizeBytes) || 0));
        if (await hasReference(db, pathRef)) continue;
        orphans.push({ pathRef, sizeBytes, contentDigest: file.contentDigest ?? null });
        orphanBytes += sizeBytes;
    }

    const report = { scanned: files.length, orphaned: orphans.length, bytes: orphanBytes };

    return withStorageTransaction(db, async client => {
        const scan = await client.query<OrphanScanRow>(
            `INSERT INTO ${ORPHAN_SCAN_TABLE}
                (volume_key, state, dry_run, scanned_file_count, orphan_count, orphan_bytes, report,
                 created_at, updated_at)
             VALUES ($1, 'PLANNED', true, $2, $3, $4, $5::jsonb, clock_timestamp(), clock_timestamp())
             RETURNING id, volume_key, state, dry_run, scanned_file_count, orphan_count, orphan_bytes, report,
                started_at, finished_at, created_at, updated_at`,
            [volumeKey, files.length, orphans.length, orphanBytes, JSON.stringify(report)],
        );
        const scanRow = scan.rows[0];

        const rows: OrphanFile[] = [];
        for (const orphan of orphans) {
            const inserted = await client.query<OrphanFileRow>(
                `INSERT INTO ${ORPHAN_FILE_TABLE}
                    (scan_id, path_ref, size_bytes, content_digest, reason, decision, created_at)
                 VALUES ($1, $2, $3, $4, 'NO_REFERENCE', 'REPORTED', clock_timestamp())
                 RETURNING id, scan_id, path_ref, size_bytes, content_digest, reason, decision, released_at, created_at`,
                [scanRow.id, orphan.pathRef, orphan.sizeBytes, orphan.contentDigest],
            );
            rows.push(mapOrphanFile(inserted.rows[0]));
        }
        return { ...mapOrphanScan(scanRow), files: rows };
    });
}

/**
 * 登记孤立文件释放。
 *
 * 只处理 decision='REPORTED' 的条目；标记 RELEASED 并返回统计。
 * 服务不真的删文件：实际删除由调用方按 path_ref 执行。
 */
export async function releaseOrphanFiles(
    scanId: string,
    pathRefs: readonly string[],
    db: StorageWriteDb = pool,
    options: { actor?: string | null } = {},
): Promise<OrphanScan> {
    const id = requireText(scanId, '扫描 ID');
    const refs = (Array.isArray(pathRefs) ? pathRefs : []).map(item => requirePathRef(item));

    return withStorageTransaction(db, async client => {
        const scan = await client.query<OrphanScanRow>(
            `SELECT id, volume_key, state, dry_run, scanned_file_count, orphan_count, orphan_bytes, report,
                    started_at, finished_at, created_at, updated_at
             FROM ${ORPHAN_SCAN_TABLE} WHERE id = $1 FOR UPDATE`,
            [id],
        );
        const scanRow = scan.rows[0];
        if (!scanRow) throw new StorageGovernanceError('扫描记录不存在', 404, 'STORAGE_ORPHAN_SCAN_NOT_FOUND');
        const now = await databaseNow(client);

        let released = 0;
        let releasedBytes = 0;
        for (const pathRef of refs) {
            const updated = await client.query<{ size_bytes: string | number }>(
                `UPDATE ${ORPHAN_FILE_TABLE} SET decision = 'RELEASED', released_at = clock_timestamp()
                 WHERE scan_id = $1 AND path_ref = $2 AND decision = 'REPORTED'
                 RETURNING size_bytes`,
                [id, pathRef],
            );
            if (updated.rows[0]) {
                released += 1;
                releasedBytes += toNumber(updated.rows[0].size_bytes);
            }
        }

        const report = {
            ...(scanRow.report ?? {}),
            released,
            releasedBytes,
            releasedAt: now.toISOString(),
            actor: options.actor ?? null,
            note: '服务不执行文件系统删除；实际删除由调用方按 path_ref 执行',
        };
        const updated = await client.query<OrphanScanRow>(
            `UPDATE ${ORPHAN_SCAN_TABLE}
             SET state = 'COMPLETED', finished_at = clock_timestamp(), report = $2::jsonb, updated_at = clock_timestamp()
             WHERE id = $1
             RETURNING id, volume_key, state, dry_run, scanned_file_count, orphan_count, orphan_bytes, report,
                started_at, finished_at, created_at, updated_at`,
            [id, JSON.stringify(report)],
        );
        return mapOrphanScan(updated.rows[0]);
    });
}

/** 列出孤立扫描记录。 */
export async function listOrphanScans(
    filters: OrphanScanFilters = {},
    db: StorageReadDb = pool,
): Promise<OrphanScan[]> {
    const { limit, offset } = requireLimitOffset(filters.limit, filters.offset);
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (filters.volumeKey) {
        params.push(filters.volumeKey);
        conditions.push(`volume_key = $${params.length}`);
    }
    if (filters.state) {
        params.push(filters.state);
        conditions.push(`state = $${params.length}`);
    }
    params.push(limit, offset);
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const result = await db.query<OrphanScanRow>(
        `SELECT id, volume_key, state, dry_run, scanned_file_count, orphan_count, orphan_bytes, report,
                started_at, finished_at, created_at, updated_at
         FROM ${ORPHAN_SCAN_TABLE} ${where}
         ORDER BY created_at DESC, id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
    );
    return result.rows.map(mapOrphanScan);
}
