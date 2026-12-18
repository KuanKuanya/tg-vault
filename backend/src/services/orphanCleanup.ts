/**
 * 孤儿文件清理服务
 *
 * 以异步流式方式扫描 uploads，删除未被数据库索引且超过保护期的文件。
 */

import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { pool, query } from '../db/index.js';
import { getRelativeStoragePath, safeUnlink } from '../utils/localPath.js';
import { formatBytes } from '../utils/fileMetadata.js';
import { getSetting } from '../utils/settings.js';
import { cleanupPreviewOrphans } from '../utils/previewMaintenance.js';
import { isTemporaryUploadFileActive } from '../utils/temporaryUploadFiles.js';
import {
    DEFAULT_VOLUME_KEY,
    hasReference,
    planOrphanScan,
    releaseOrphanFiles,
} from './resource/storageGovernanceService.js';

const UPLOAD_DIR = path.resolve(process.env.UPLOAD_DIR || './data/uploads');
const ORPHAN_MIN_AGE_MS = Math.max(60_000, parseInt(process.env.ORPHAN_CLEANUP_MIN_AGE_MS || '600000', 10) || 600_000);
const YIELD_EVERY = Math.max(25, parseInt(process.env.ORPHAN_CLEANUP_YIELD_EVERY || '250', 10) || 250);

export interface ScannedFile {
    name: string;
    path: string;
    size: number;
    mtimeMs: number;
}

export function isReservedTransientUploadPath(filePath: string, reservedDirs: string[] = []): boolean {
    const resolvedPath = path.resolve(filePath);
    return reservedDirs.some(directory => {
        const resolvedDirectory = path.resolve(directory);
        return resolvedPath === resolvedDirectory || resolvedPath.startsWith(`${resolvedDirectory}${path.sep}`);
    });
}

export function isAutoCleanupEnabled(): boolean {
    return ['1', 'true', 'yes', 'on'].includes((process.env.AUTO_CLEANUP_ORPHANS || 'true').toLowerCase());
}

export async function applyPersistedOrphanCleanupSetting(): Promise<boolean> {
    const configured = await getSetting('auto_cleanup_orphans', process.env.AUTO_CLEANUP_ORPHANS || 'true');
    const enabled = ['1', 'true', 'yes', 'on'].includes(String(configured ?? 'true').toLowerCase());
    process.env.AUTO_CLEANUP_ORPHANS = String(enabled);
    return enabled;
}

export interface CleanupStats {
    deletedCount: number;
    /** 因仍有引用或无法证明无引用而跳过的文件数（不静默丢弃）。 */
    skippedCount: number;
    freedBytes: number;
    freedSpace: string;
    deletedFiles: string[];
}

/** 待判定的孤儿候选（真实路径只在本进程内使用，不入库、不进日志）。 */
interface OrphanCandidate {
    absolutePath: string;
    relativePath: string;
    sizeBytes: number;
}

/** 受限引用解析结果：只用 `file:<id>` 或 `sha256:<64hex>` 表达文件。 */
interface RestrictedRef {
    pathRef: string;
    contentDigest: string | null;
}

/** 内容摘要：用于把文件表达成受限引用（不泄露真实路径）。 */
async function digestFile(absolutePath: string): Promise<string | null> {
    try {
        const hash = createHash('sha256');
        const stream = createReadStream(absolutePath);
        for await (const chunk of stream) hash.update(chunk as Buffer);
        return hash.digest('hex');
    } catch {
        return null;
    }
}

/**
 * 把磁盘文件解析成受限引用。
 *
 * 优先用 `files` 表里的真实主键（`file:<id>`），这样引用判定才有意义；
 * 查不到主键时退回内容摘要（`sha256:<64hex>`）；两者都拿不到就返回 null——
 * 无法用受限引用表达的文件不参与判定，也绝不写进治理表（总方案 §12.1）。
 */
async function resolveRestrictedRef(candidate: OrphanCandidate): Promise<RestrictedRef | null> {
    const segments = candidate.relativePath.split('/');
    const storedName = segments[segments.length - 1];
    const folder = segments.slice(0, -1).join('/');
    const absolute = path.resolve(UPLOAD_DIR, candidate.relativePath);
    const indexed = await query(
        `SELECT id::text AS id FROM files
         WHERE (stored_name = $1 AND COALESCE(folder, '') = $2) OR path = $3 OR path = $4
         LIMIT 1`,
        [storedName, folder, absolute, candidate.relativePath],
    );
    const fileId = indexed.rows[0]?.id ? String(indexed.rows[0].id) : null;
    if (fileId) return { pathRef: `file:${fileId}`, contentDigest: null };

    const digest = await digestFile(candidate.absolutePath);
    if (!digest) return null;
    return { pathRef: `sha256:${digest}`, contentDigest: digest };
}

async function yieldToEventLoop(): Promise<void> {
    await new Promise<void>(resolve => setImmediate(resolve));
}

/**
 * Streams files without following symlinks or entering reserved transient workspaces.
 * Read/stat races are logged and skipped rather than aborting the maintenance run.
 */
export async function* walkFiles(
    dirPath: string,
    reservedDirs: string[] = [],
    state: { visited: number } = { visited: 0 },
): AsyncGenerator<ScannedFile> {
    if (isReservedTransientUploadPath(dirPath, reservedDirs)) return;

    let directory;
    try {
        directory = await fs.opendir(dirPath);
    } catch (error: any) {
        if (error?.code !== 'ENOENT') console.warn(`🧹 无法读取目录: ${dirPath}`, error);
        return;
    }

    try {
        for await (const entry of directory) {
            const fullPath = path.join(dirPath, entry.name);
            if (isReservedTransientUploadPath(fullPath, reservedDirs)) continue;
            try {
                const stat = await fs.lstat(fullPath);
                if (stat.isSymbolicLink()) continue;
                if (stat.isDirectory()) {
                    yield* walkFiles(fullPath, reservedDirs, state);
                } else if (stat.isFile()) {
                    yield { name: entry.name, path: fullPath, size: stat.size, mtimeMs: stat.mtimeMs };
                }
            } catch (error: any) {
                if (error?.code !== 'ENOENT') console.warn(`🧹 无法读取文件状态: ${fullPath}`, error);
            }
            state.visited += 1;
            if (state.visited % YIELD_EVERY === 0) await yieldToEventLoop();
        }
    } catch (error: any) {
        if (error?.code !== 'ENOENT') console.warn(`🧹 扫描目录失败: ${dirPath}`, error);
    }
}

/** Compatibility helper for callers/tests that need a materialized snapshot. */
export async function getAllFiles(dirPath: string, reservedDirs: string[] = []): Promise<ScannedFile[]> {
    const files: ScannedFile[] = [];
    for await (const file of walkFiles(dirPath, reservedDirs)) files.push(file);
    return files;
}

async function removeEmptyDirectories(dirPath: string, reservedDirs: string[] = []): Promise<void> {
    if (isReservedTransientUploadPath(dirPath, reservedDirs)) return;
    let entries;
    try {
        entries = await fs.readdir(dirPath, { withFileTypes: true });
    } catch (error: any) {
        if (error?.code !== 'ENOENT') console.warn(`🧹 无法读取待清理目录: ${dirPath}`, error);
        return;
    }

    for (const entry of entries) {
        const fullPath = path.join(dirPath, entry.name);
        if (isReservedTransientUploadPath(fullPath, reservedDirs) || entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) await removeEmptyDirectories(fullPath, reservedDirs);
    }

    if (path.resolve(dirPath) === UPLOAD_DIR) return;
    try {
        const remaining = await fs.readdir(dirPath);
        if (remaining.length === 0) {
            await fs.rmdir(dirPath);
            console.log(`🧹 删除空文件夹: ${dirPath}`);
        }
    } catch (error: any) {
        if (!['ENOENT', 'ENOTEMPTY'].includes(error?.code)) console.warn(`🧹 删除空文件夹失败: ${dirPath}`, error);
    }
}

async function runCleanup(): Promise<CleanupStats> {
    const stats: CleanupStats = { deletedCount: 0, skippedCount: 0, freedBytes: 0, freedSpace: '0 B', deletedFiles: [] };
    console.log('🧹 开始扫描孤儿文件...');

    const dbResult = await query(`
        SELECT stored_name, folder, path
        FROM files
        WHERE storage_account_id IS NULL
          AND mime_type IS DISTINCT FROM 'application/x-directory'
    `);
    const dbFileSet = new Set<string>();
    for (const row of dbResult.rows) {
        if (row.path) {
            const relativePath = getRelativeStoragePath(UPLOAD_DIR, row.path);
            if (relativePath) dbFileSet.add(relativePath);
        }
        if (row.stored_name) {
            const key = [row.folder, row.stored_name].filter(Boolean).join('/');
            if (key) dbFileSet.add(key);
        }
    }
    console.log(`🧹 数据库中已注册文件数: ${dbFileSet.size}`);

    let scannedCount = 0;
    const now = Date.now();
    const candidates: OrphanCandidate[] = [];
    for await (const file of walkFiles(UPLOAD_DIR)) {
        scannedCount += 1;
        const relativePath = getRelativeStoragePath(UPLOAD_DIR, file.path);
        if (!relativePath || dbFileSet.has(relativePath) || now - file.mtimeMs < ORPHAN_MIN_AGE_MS || isTemporaryUploadFileActive(file.path)) continue;
        candidates.push({ absolutePath: file.path, relativePath, sizeBytes: file.size });
    }
    console.log(`🧹 磁盘上文件数: ${scannedCount}`);

    // 删除前引用判定：仍有引用的文件一律跳过删除，并计入跳过统计（总方案 §10.6、§16.2）。
    const orphans: Array<RestrictedRef & { absolutePath: string; relativePath: string; sizeBytes: number }> = [];
    for (const candidate of candidates) {
        const restricted = await resolveRestrictedRef(candidate);
        if (!restricted) {
            stats.skippedCount += 1;
            console.warn('🧹 跳过无法表达为受限引用的文件');
            continue;
        }
        let referenced = false;
        try {
            referenced = await hasReference(pool, restricted.pathRef);
        } catch (error) {
            // 无法证明没有引用就不删：判断失败按「有引用」处理。
            stats.skippedCount += 1;
            console.error('🧹 引用判定失败，跳过删除:', restricted.pathRef, error);
            continue;
        }
        if (referenced) {
            stats.skippedCount += 1;
            console.log(`🧹 跳过仍被引用的文件: ${restricted.pathRef}`);
            continue;
        }
        orphans.push({ ...restricted, absolutePath: candidate.absolutePath, relativePath: candidate.relativePath, sizeBytes: candidate.sizeBytes });
    }

    // 扫描结果落库：先出 dry-run 报告，实际删除由本调用方执行，随后登记释放（服务层不删文件）。
    let scanId: string | null = null;
    if (orphans.length) {
        try {
            const scan = await planOrphanScan({
                volumeKey: DEFAULT_VOLUME_KEY,
                files: orphans.map(item => ({
                    pathRef: item.pathRef,
                    sizeBytes: item.sizeBytes,
                    contentDigest: item.contentDigest,
                })),
            }, pool);
            scanId = scan.id;
        } catch (error) {
            console.error('🧹 孤立文件扫描落库失败:', error);
        }
    }

    const releasedRefs: string[] = [];
    for (const orphan of orphans) {
        try {
            await safeUnlink(orphan.absolutePath, UPLOAD_DIR);
            stats.deletedCount += 1;
            stats.freedBytes += orphan.sizeBytes;
            stats.deletedFiles.push(orphan.relativePath);
            releasedRefs.push(orphan.pathRef);
            console.log(`🧹 删除孤儿文件: ${orphan.pathRef} (${formatBytes(orphan.sizeBytes)})`);
        } catch (error) {
            console.error(`🧹 删除文件失败: ${orphan.pathRef}`, error);
        }
    }

    if (scanId && releasedRefs.length) {
        try {
            await releaseOrphanFiles(scanId, releasedRefs, pool);
        } catch (error) {
            console.error('🧹 孤立文件释放登记失败:', error);
        }
    }

    await removeEmptyDirectories(UPLOAD_DIR);
    const previews = await cleanupPreviewOrphans(
        path.resolve(process.env.PREVIEW_DIR || './data/previews'),
        async name => {
            const referenced = await query(
                `SELECT 1 FROM files WHERE preview_path = $1
                 OR regexp_replace(preview_path, '^.*/', '') = $1
                 OR regexp_replace(path, '^.*/', '') = $1
                 OR regexp_replace(derivative_source_path, '^.*/', '') = $1 LIMIT 1`, [name],
            );
            return Boolean(referenced.rowCount);
        },
    );
    stats.deletedCount += previews.deletedCount;
    stats.freedBytes += previews.freedBytes;
    stats.deletedFiles.push(...previews.deletedFiles);
    stats.freedSpace = formatBytes(stats.freedBytes);
    console.log(stats.deletedCount > 0
        ? `🧹 清理完成: 删除 ${stats.deletedCount} 个孤儿文件，跳过 ${stats.skippedCount} 个，释放 ${stats.freedSpace}`
        : `🧹 扫描完成: 没有发现孤儿文件（跳过 ${stats.skippedCount} 个）`);
    return stats;
}

let cleanupInFlight: Promise<CleanupStats> | null = null;

/** Concurrent triggers share one run so periodic/manual cleanup never overlaps. */
export function cleanupOrphanFiles(): Promise<CleanupStats> {
    if (cleanupInFlight) return cleanupInFlight;
    cleanupInFlight = runCleanup()
        .catch(error => {
            console.error('🧹 孤儿文件清理失败:', error);
            throw error;
        })
        .finally(() => { cleanupInFlight = null; });
    return cleanupInFlight;
}

let cleanupInterval: NodeJS.Timeout | null = null;

export function startPeriodicCleanup(intervalMs: number = 60 * 60 * 1000): void {
    if (!isAutoCleanupEnabled()) {
        console.log('🧹 自动孤儿文件清理已关闭 (AUTO_CLEANUP_ORPHANS=false)');
        return;
    }
    if (cleanupInterval) clearInterval(cleanupInterval);
    cleanupInterval = setInterval(() => {
        console.log('🧹 执行定期孤儿文件清理...');
        void cleanupOrphanFiles().then(stats => {
            if (stats.deletedCount > 0) console.log(`🧹 定期清理完成: 删除 ${stats.deletedCount} 个文件，释放 ${stats.freedSpace}`);
        }).catch(error => console.error('🧹 定期清理失败:', error));
    }, intervalMs);
    cleanupInterval.unref?.();
    console.log(`🧹 已启动定期清理任务 (间隔: ${intervalMs / 1000 / 60} 分钟)`);
}

export function stopPeriodicCleanup(): void {
    if (!cleanupInterval) return;
    clearInterval(cleanupInterval);
    cleanupInterval = null;
    console.log('🧹 已停止定期清理任务');
}
