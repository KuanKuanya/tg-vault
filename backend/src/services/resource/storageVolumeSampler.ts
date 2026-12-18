import os from 'node:os';
import path from 'node:path';
import checkDiskSpaceModule from 'check-disk-space';
import { pool } from '../../db/index.js';
import { storageManager } from '../../services/storage.js';
import type { StorageTargetSnapshot } from '../../services/storage/contracts.js';
import { formatBytes } from '../../utils/fileMetadata.js';
import {
    buildStorageScopeForTarget,
    buildStorageStatsPayload,
    type StorageHealthContract,
} from '../../utils/storageProductContract.js';
import {
    computeUsageRatio,
    DEFAULT_VOLUME_KEY,
    observeVolume,
    type StorageWriteDb,
} from './storageGovernanceService.js';

/**
 * M3 存储治理接线：卷采样器。
 *
 * 对应[总方案](../../../../docs/automated-resource-operations-platform-plan.md) §10.6「磁盘高水位」与
 * §16.2「磁盘高水位」行：高水位判定必须建立在真实观测上，而不是估算值。
 *
 * 职责边界：
 * - 本模块是**采样适配层**：负责把真实数据源（本地磁盘、远端配额、已索引占用）读成数字，
 *   并把数字交给治理服务（`observeVolume`）落库；
 * - 治理判定（占用率、高水位、写入闸门、预留）仍然全部在 `storageGovernanceService` 里，
 *   治理服务本身不做网络请求、不删文件；
 * - 采样失败**不得**把 usedBytes 填 0 伪装成「正常」：拿不到真实占用时跳过观测落库，
 *   并把 `dataStatus` 标成 `unknown`，让调用方与读模型都能看见「不知道」。
 *
 * 数据来源（全部复用既有真实来源，不臆造）：
 * - 本地磁盘：`checkDiskSpace(diskPath)`，Windows 用盘符根目录，非 Windows 用上传目录；
 * - 远端配额：`storageManager.getActiveTarget().provider.getQuota?.()`（provider 没有该能力即为 null）；
 * - 已索引占用：`files` 表 `SUM(size)`，沿用 `buildStorageScopeForTarget` 的目标范围过滤并排除 `.folder`。
 */

/** 默认卷标识：与运营工作台 `GET /storage` 的默认 volumeKey 保持一致（定义在治理服务里）。 */
export { DEFAULT_VOLUME_KEY };

/** 上传目录：与 `GET /api/storage/stats` 保持同一份配置。 */
const UPLOAD_DIR = process.env.UPLOAD_DIR || './data/uploads';

// ESM compatibility
const checkDiskSpace = (checkDiskSpaceModule as any).default || checkDiskSpaceModule;

/** 本地磁盘采样结果。 */
export interface VolumeSampleDisk {
    totalBytes: number;
    freeBytes: number;
    usedBytes: number;
}

/** 已索引占用采样结果。 */
export interface VolumeSampleIndexed {
    usedBytes: number;
    fileCount: number;
}

/** 远端配额采样结果。 */
export interface VolumeSampleRemoteQuota {
    totalBytes: number;
    usedBytes: number;
}

/** 一次采样的全部来源（任何一项都可能缺失，缺失即表示「不知道」）。 */
export interface VolumeSampleSources {
    disk: VolumeSampleDisk | null;
    indexed: VolumeSampleIndexed | null;
    remoteQuota: VolumeSampleRemoteQuota | null;
}

/** 采样失败原因（只保留简短描述，不含凭据、真实路径与远端响应体）。 */
export interface VolumeSampleFailures {
    disk?: string;
    indexed?: string;
    quota?: string;
}

/** 卷采样结果。 */
export interface VolumeSample {
    volumeKey: string;
    /** fresh：拿到真实占用；unknown：拿不到（不得显示成 0% 或「正常」）。 */
    dataStatus: 'fresh' | 'unknown';
    totalBytes: number | null;
    usedBytes: number | null;
    availableBytes: number | null;
    usageRatio: number | null;
    /** 容量口径来源：远端配额 / 本地磁盘 / 无（未知）。 */
    capacitySource: 'remote_quota' | 'local_disk' | null;
    /** 是否已经把这次观测写进 `resource_storage_volumes`。 */
    observed: boolean;
    providerName: string;
    accountId: string | null;
    sources: VolumeSampleSources;
    failures: VolumeSampleFailures;
}

/** 采样入参：全部可注入，便于测试与复用。 */
export interface VolumeSampleOptions {
    /** 卷标识，缺省为 `default`。 */
    volumeKey?: string;
    /** 数据库句柄，缺省为全局连接池。 */
    db?: StorageWriteDb;
    /** 存储目标，缺省为当前活动目标。 */
    target?: StorageTargetSnapshot;
    /** 磁盘探测实现（测试可注入）。 */
    probeDisk?: (diskPath: string) => Promise<{ size: number; free: number }>;
    /** 是否把观测写进 `resource_storage_volumes`（默认 true）。 */
    persist?: boolean;
    /** 上传目录（缺省取环境变量）。 */
    uploadDir?: string;
}

function failureMessage(error: unknown): string {
    if (error instanceof Error) return error.message.slice(0, 200);
    return String(error).slice(0, 200);
}

function clampBytes(value: unknown, total: number): number {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) return 0;
    return Math.min(Math.trunc(parsed), total);
}

/**
 * 读取一次真实采样的全部来源。
 *
 * 每一项单独捕获失败：远端配额不可达不应该让本地磁盘与索引占用一起丢失。
 */
export async function collectVolumeSources(options: VolumeSampleOptions = {}): Promise<{
    sources: VolumeSampleSources;
    failures: VolumeSampleFailures;
    target: StorageTargetSnapshot;
}> {
    const target = options.target ?? storageManager.getActiveTarget();
    const provider = target.provider;
    const db = options.db ?? pool;
    const failures: VolumeSampleFailures = {};

    // 本地磁盘：Windows 用盘符根目录，其它平台用上传目录（与既有统计端点一致）。
    const uploadDir = options.uploadDir ?? UPLOAD_DIR;
    const diskPath = os.platform() === 'win32' ? 'C:' : path.resolve(uploadDir);
    const probe = options.probeDisk ?? (async (targetPath: string) => checkDiskSpace(targetPath));
    let disk: VolumeSampleDisk | null = null;
    try {
        const space = await probe(diskPath);
        const totalBytes = Math.max(0, Math.trunc(Number(space?.size) || 0));
        const freeBytes = Math.max(0, Math.trunc(Number(space?.free) || 0));
        disk = { totalBytes, freeBytes: Math.min(freeBytes, totalBytes), usedBytes: Math.max(0, totalBytes - freeBytes) };
    } catch (error) {
        failures.disk = failureMessage(error);
    }

    // 远端配额：provider 没有该能力时就是 null（可选能力，不是失败）。
    let remoteQuota: VolumeSampleRemoteQuota | null = null;
    if (provider.getQuota) {
        try {
            const quota = await provider.getQuota();
            if (quota && Number.isFinite(Number(quota.totalBytes))) {
                remoteQuota = {
                    totalBytes: Math.max(0, Math.trunc(Number(quota.totalBytes))),
                    usedBytes: Math.max(0, Math.trunc(Number(quota.usedBytes) || 0)),
                };
            }
        } catch (error) {
            failures.quota = failureMessage(error);
        }
    }

    // 已索引占用：沿用既有存储范围口径，排除目录占位行。
    let indexed: VolumeSampleIndexed | null = null;
    try {
        const scope = buildStorageScopeForTarget({ providerName: provider.name, accountId: target.accountId });
        const result = await db.query(
            `SELECT COUNT(*) AS file_count, COALESCE(SUM(size), 0) AS total_size
             FROM files WHERE ${scope.clause} AND name <> '.folder'`,
            scope.params,
        );
        indexed = {
            usedBytes: Math.max(0, Math.trunc(Number(result.rows[0]?.total_size) || 0)),
            fileCount: Math.max(0, Math.trunc(Number(result.rows[0]?.file_count) || 0)),
        };
    } catch (error) {
        failures.indexed = failureMessage(error);
    }

    return { sources: { disk, indexed, remoteQuota }, failures, target };
}

/**
 * 由采样来源推导卷容量口径（纯函数，便于单测）。
 *
 * - 远端配额可用时以配额为准：它就是当前存储目标的卷容量与占用；
 * - 只有本地存储才用本地磁盘兜底：云盘账号的卷容量不能用服务器磁盘冒充；
 * - 两者都拿不到时返回 unknown：不填 0，也不据此判定高水位。
 */
export function resolveVolumeObservation(
    sources: VolumeSampleSources,
    providerName: string,
): { dataStatus: 'fresh' | 'unknown'; totalBytes: number | null; usedBytes: number | null; capacitySource: 'remote_quota' | 'local_disk' | null } {
    const quota = sources.remoteQuota;
    if (quota && quota.totalBytes > 0) {
        return {
            dataStatus: 'fresh',
            totalBytes: quota.totalBytes,
            usedBytes: clampBytes(quota.usedBytes, quota.totalBytes),
            capacitySource: 'remote_quota',
        };
    }
    const disk = sources.disk;
    if (providerName === 'local' && disk && disk.totalBytes > 0) {
        return {
            dataStatus: 'fresh',
            totalBytes: disk.totalBytes,
            usedBytes: clampBytes(disk.usedBytes, disk.totalBytes),
            capacitySource: 'local_disk',
        };
    }
    return { dataStatus: 'unknown', totalBytes: null, usedBytes: null, capacitySource: null };
}

/**
 * 用同一份采样结果拼出存储统计载荷。
 *
 * 字段与既有 `GET /api/storage/stats` 保持一致（temporary / indexed / remoteQuota / health /
 * server / tgvault 全部保留），额外给出卷占用观测 `volume`；治理读模型由路由另行补 `governance`。
 */
export function buildStorageStatsPayloadFromSample(sample: VolumeSample, health: StorageHealthContract) {
    const disk = sample.sources.disk;
    const payload = buildStorageStatsPayload({
        disk: { totalBytes: disk?.totalBytes ?? 0, freeBytes: disk?.freeBytes ?? 0 },
        indexed: {
            usedBytes: sample.sources.indexed?.usedBytes ?? 0,
            fileCount: sample.sources.indexed?.fileCount ?? 0,
        },
        remoteQuota: sample.sources.remoteQuota,
        health: { ...health },
    });
    return {
        ...payload,
        // 卷占用观测：未知就是 unknown，不得伪装成 0%。
        volume: {
            volumeKey: sample.volumeKey,
            totalBytes: sample.totalBytes,
            usedBytes: sample.usedBytes,
            availableBytes: sample.availableBytes,
            usageRatio: sample.usageRatio,
            dataStatus: sample.dataStatus,
            capacitySource: sample.capacitySource,
            observed: sample.observed,
        },
        // Transitional aliases for already-deployed clients. Indexed usage has no fake percentage.
        server: {
            total: formatBytes(payload.temporary.totalBytes), totalBytes: payload.temporary.totalBytes,
            used: formatBytes(payload.temporary.usedBytes), usedBytes: payload.temporary.usedBytes,
            free: formatBytes(payload.temporary.freeBytes), freeBytes: payload.temporary.freeBytes,
            usedPercent: payload.temporary.usedPercent,
        },
        tgvault: {
            used: formatBytes(payload.indexed.usedBytes), usedBytes: payload.indexed.usedBytes,
            fileCount: payload.indexed.fileCount,
        },
    };
}

/**
 * 采样一个卷，并把观测写进 `resource_storage_volumes`。
 *
 * - 采样成功：调用 `observeVolume` 落库，高水位闸门随之生效（这正是「卷观测生产零写入」要打破的点）；
 * - 采样失败（远端不可达等）：跳过落库，`dataStatus='unknown'`，调用方据此显示「未知」而不是 0%。
 */
export async function sampleStorageVolume(options: VolumeSampleOptions = {}): Promise<VolumeSample> {
    const volumeKey = options.volumeKey?.trim() || DEFAULT_VOLUME_KEY;
    const db = options.db ?? pool;
    const { sources, failures, target } = await collectVolumeSources(options);
    const observation = resolveVolumeObservation(sources, target.provider.name);

    const totalBytes = observation.totalBytes;
    const usedBytes = observation.usedBytes;
    const availableBytes = totalBytes === null || usedBytes === null ? null : Math.max(0, totalBytes - usedBytes);
    const usageRatio = totalBytes === null || usedBytes === null ? null : computeUsageRatio(usedBytes, totalBytes);

    let observed = false;
    if (observation.dataStatus === 'fresh' && totalBytes !== null && usedBytes !== null && options.persist !== false) {
        await observeVolume({ volumeKey, totalBytes, usedBytes, availableBytes: availableBytes ?? undefined }, db);
        observed = true;
    }

    return {
        volumeKey,
        dataStatus: observation.dataStatus,
        totalBytes,
        usedBytes,
        availableBytes,
        usageRatio,
        capacitySource: observation.capacitySource,
        observed,
        providerName: target.provider.name,
        accountId: target.accountId,
        sources,
        failures,
    };
}
