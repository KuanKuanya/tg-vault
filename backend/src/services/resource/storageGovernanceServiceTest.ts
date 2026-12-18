import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
    assertWriteAllowed,
    computeUsageRatio,
    DEFAULT_STORAGE_CONFIG,
    evaluateWriteKind,
    isHighWatermark,
    StorageGovernanceError,
    type StorageReadDb,
    type StorageWriteKind,
} from './storageGovernanceService.js';

/**
 * M3 存储治理服务的纯逻辑单元测试（不依赖数据库）。
 *
 * 覆盖：
 * - 占用率计算与高水位判定的边界；
 * - 默认配置常量与迁移 DDL 的列默认值一致；
 * - 写入闸门：写入类写入会被高水位暂停，撤回/下架/清理/对账永不暂停；
 * - 没有观测记录时不伪造暂停（没有证据不等于高水位）。
 */

/** 迁移文件：默认值必须与 DDL 一致。 */
const MIGRATION_URL = new URL('../db/migrations/2026121606_storage_manager.sql', import.meta.url);

/** 构造一个只返回固定结果的假数据库句柄。 */
function fakeDb(handler: (sql: string, params?: unknown[]) => { rows: unknown[] }): StorageReadDb {
    const stub = {
        async query(sql: string, params?: unknown[]) {
            return handler(sql, params);
        },
    };
    return stub as unknown as StorageReadDb;
}

/** 高水位暂停的假数据库：返回一条处于暂停的卷。 */
function pausedDb(): StorageReadDb {
    return fakeDb(() => ({ rows: [{ volume_key: 'volume-a' }] }));
}

/** 没有观测记录的假数据库。 */
function unobservedDb(): StorageReadDb {
    return fakeDb(() => ({ rows: [] }));
}

test('computeUsageRatio：总量未知返回 0，正常占用夹在 0 与 1 之间', () => {
    assert.equal(computeUsageRatio(0, 0), 0);
    assert.equal(computeUsageRatio(100, 0), 0);
    assert.equal(computeUsageRatio(100, -1), 0);
    assert.equal(computeUsageRatio(0, 1000), 0);
    assert.equal(computeUsageRatio(500, 1000), 0.5);
    assert.equal(computeUsageRatio(1000, 1000), 1);
    assert.equal(computeUsageRatio(2000, 1000), 1, '超量占用必须夹到 1');
    assert.equal(computeUsageRatio(-100, 1000), 0, '负占用必须夹到 0');
});

test('isHighWatermark：达到阈值即判定为高水位', () => {
    assert.equal(isHighWatermark(0.8499, 0.85), false);
    assert.equal(isHighWatermark(0.85, 0.85), true, '等于阈值即高水位');
    assert.equal(isHighWatermark(0.8501, 0.85), true);
    assert.equal(isHighWatermark(1, 0.85), true);
    assert.equal(isHighWatermark(0.7, 0.75), false);
});

test('DEFAULT_STORAGE_CONFIG：与迁移 DDL 的列默认值一致', async () => {
    assert.equal(DEFAULT_STORAGE_CONFIG.tempRetentionDays, 3);
    assert.equal(DEFAULT_STORAGE_CONFIG.productRetentionDays, 30);
    assert.equal(DEFAULT_STORAGE_CONFIG.rawRetentionDays, 90);
    assert.equal(DEFAULT_STORAGE_CONFIG.highWatermarkRatio, 0.85);
    assert.equal(DEFAULT_STORAGE_CONFIG.safeWatermarkRatio, 0.75);
    assert.equal(DEFAULT_STORAGE_CONFIG.totalQuotaBytes, null);
    assert.equal(DEFAULT_STORAGE_CONFIG.perTaskReservationBytes, 1073741824);
    assert.equal(DEFAULT_STORAGE_CONFIG.cleanupWindowStart, '03:00');
    assert.equal(DEFAULT_STORAGE_CONFIG.cleanupWindowEnd, '05:00');
    assert.equal(DEFAULT_STORAGE_CONFIG.orphanScanIntervalDays, 7);
    assert.equal(DEFAULT_STORAGE_CONFIG.enabled, true);
    assert.equal(DEFAULT_STORAGE_CONFIG.version, 1);
    assert.ok(DEFAULT_STORAGE_CONFIG.safeWatermarkRatio < DEFAULT_STORAGE_CONFIG.highWatermarkRatio);

    let ddl = '';
    try {
        ddl = await readFile(MIGRATION_URL, 'utf8');
    } catch {
        // 迁移文件不可读（例如从编译产物目录运行）时只校验常量本身。
        return;
    }
    const expected: Array<[string, string]> = [
        ['temp_retention_days', 'DEFAULT 3'],
        ['product_retention_days', 'DEFAULT 30'],
        ['raw_retention_days', 'DEFAULT 90'],
        ['high_watermark_ratio', 'DEFAULT 0.8500'],
        ['safe_watermark_ratio', 'DEFAULT 0.7500'],
        ['per_task_reservation_bytes', 'DEFAULT 1073741824'],
        ['cleanup_window_start', "DEFAULT '03:00'"],
        ['cleanup_window_end', "DEFAULT '05:00'"],
        ['orphan_scan_interval_days', 'DEFAULT 7'],
        ['enabled', 'DEFAULT true'],
        ['version', 'DEFAULT 1'],
    ];
    for (const [column, fragment] of expected) {
        const line = ddl.split('\n').find(item => item.includes(column));
        assert.ok(line, `迁移缺少列 ${column}`);
        assert.ok(line.includes(fragment), `迁移列 ${column} 的默认值与常量不一致：${line.trim()}`);
    }
});

test('evaluateWriteKind：只有新写入类被高水位暂停', () => {
    const pausable: StorageWriteKind[] = ['collection', 'processing', 'distribution', 'upload', 'transcode'];
    const neverPaused: StorageWriteKind[] = ['withdrawal', 'takedown', 'cleanup', 'reconciliation', 'readback', 'audit'];
    for (const kind of pausable) {
        const denied = evaluateWriteKind(kind, true);
        assert.equal(denied.allowed, false, `${kind} 应在高水位被暂停`);
        assert.equal(denied.reason, 'HIGH_WATERMARK');
        assert.equal(denied.code, 'STORAGE_HIGH_WATERMARK');
        assert.equal(evaluateWriteKind(kind, false).allowed, true);
    }
    for (const kind of neverPaused) {
        const allowed = evaluateWriteKind(kind, true);
        assert.equal(allowed.allowed, true, `${kind} 不得因高水位被暂停`);
        assert.equal(allowed.reason, null);
        assert.equal(allowed.code, null);
    }
});

test('assertWriteAllowed：写入类在暂停卷上被拒，撤回与清理类放行', async () => {
    const denied = await assertWriteAllowed('processing', pausedDb());
    assert.equal(denied.allowed, false);
    assert.equal(denied.reason, 'HIGH_WATERMARK');
    assert.equal(denied.code, 'STORAGE_HIGH_WATERMARK');

    for (const kind of ['withdrawal', 'takedown', 'cleanup', 'reconciliation'] as StorageWriteKind[]) {
        const allowed = await assertWriteAllowed(kind, pausedDb());
        assert.equal(allowed.allowed, true, `${kind} 不得因高水位被暂停`);
        assert.equal(allowed.code, null);
    }
});

test('assertWriteAllowed：没有观测记录时放行，不得凭空判为高水位', async () => {
    const allowed = await assertWriteAllowed('upload', unobservedDb());
    assert.equal(allowed.allowed, true);
    assert.equal(allowed.reason, null);
    assert.equal(allowed.code, null);
});

test('StorageGovernanceError：默认 400 / INVALID_REQUEST，并保留自定义状态码与错误码', () => {
    const fallback = new StorageGovernanceError('分页参数无效');
    assert.equal(fallback.statusCode, 400);
    assert.equal(fallback.code, 'INVALID_REQUEST');
    assert.equal(fallback.name, 'StorageGovernanceError');
    const explicit = new StorageGovernanceError('磁盘处于高水位，已暂停新写入', 409, 'STORAGE_HIGH_WATERMARK');
    assert.equal(explicit.statusCode, 409);
    assert.equal(explicit.code, 'STORAGE_HIGH_WATERMARK');
    assert.equal(explicit.message, '磁盘处于高水位，已暂停新写入');
});
