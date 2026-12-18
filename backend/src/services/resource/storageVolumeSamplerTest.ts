import assert from 'node:assert/strict';
import test from 'node:test';
import { withScratchDatabaseVersions } from '../../db/scratchDatabase.js';
import type { StorageTargetSnapshot } from '../../services/storage/contracts.js';
import {
    DEFAULT_VOLUME_KEY,
    buildStorageStatsPayloadFromSample,
    resolveVolumeObservation,
    sampleStorageVolume,
    type VolumeSample,
} from './storageVolumeSampler.js';
import { getStoragePressure } from './storageGovernanceService.js';

/**
 * M3 存储治理接线：卷采样器的数据库级验收（隔离 PostgreSQL 16）。
 *
 * 覆盖：
 * - 采样结果真的写进 `resource_storage_volumes`（打破「生产零写入」）；
 * - 采样失败时不得把 usedBytes 填 0 伪装成正常：dataStatus 必须是 unknown；
 * - 云存储没有配额能力时不得用服务器磁盘冒充云盘容量；
 * - 容量口径：远端配额优先，本地磁盘只对本地存储生效。
 */

const VERSIONS = ['2026121606'];

/** 构造一个假的存储目标（只提供采样需要的字段）。 */
function fakeTarget(
    provider: { name: string; getQuota?: () => Promise<{ totalBytes: number; usedBytes: number } | null> },
    accountId: string | null = null,
): StorageTargetSnapshot {
    return { provider, accountId, providerKey: provider.name } as unknown as StorageTargetSnapshot;
}

test('M3 卷采样：采样写入卷观测，压力读模型读到真实占用率', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabaseVersions(VERSIONS, async database => {
        const sample = await sampleStorageVolume({
            db: database,
            target: fakeTarget({ name: 'local' }),
            probeDisk: async () => ({ size: 1000, free: 400 }),
            volumeKey: 'volume-sampler',
        });
        assert.equal(sample.dataStatus, 'fresh');
        assert.equal(sample.totalBytes, 1000);
        assert.equal(sample.usedBytes, 600);
        assert.equal(sample.availableBytes, 400);
        assert.equal(sample.observed, true);
        assert.equal(sample.capacitySource, 'local_disk');

        const stored = await database.query(
            `SELECT usage_ratio, used_bytes, total_bytes FROM resource_storage_volumes WHERE volume_key = $1`,
            ['volume-sampler'],
        );
        assert.equal(stored.rows.length, 1, '采样必须写入卷观测表');
        assert.equal(Number(stored.rows[0].usage_ratio), 0.6);
        assert.equal(Number(stored.rows[0].used_bytes), 600);
        assert.equal(Number(stored.rows[0].total_bytes), 1000);

        const pressure = await getStoragePressure('volume-sampler', database);
        assert.equal(pressure.dataStatus, 'fresh');
        assert.equal(pressure.usageRatio, 0.6);
        assert.equal(pressure.totalBytes, 1000);
        assert.equal(pressure.usedBytes, 600);
    });
});

test('M3 卷采样：远端不可达时状态是 unknown 而不是 0%', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabaseVersions(VERSIONS, async database => {
        const sample = await sampleStorageVolume({
            db: database,
            target: fakeTarget({
                name: 'quark',
                getQuota: async () => { throw new Error('远端配额不可达'); },
            }),
            probeDisk: async () => ({ size: 1000, free: 400 }),
            volumeKey: 'volume-unreachable',
        });
        assert.equal(sample.dataStatus, 'unknown');
        assert.equal(sample.totalBytes, null);
        assert.equal(sample.usedBytes, null);
        assert.equal(sample.usageRatio, null);
        assert.equal(sample.observed, false, '采样失败不得写卷观测');
        assert.ok(sample.failures.quota, '远端失败原因必须被记录');

        const stored = await database.query(
            `SELECT count(*)::int AS count FROM resource_storage_volumes WHERE volume_key = $1`,
            ['volume-unreachable'],
        );
        assert.equal(stored.rows[0].count, 0);

        const pressure = await getStoragePressure('volume-unreachable', database);
        assert.equal(pressure.dataStatus, 'unknown');
        assert.equal(pressure.usageRatio, null, '未知不得显示成 0%');
    });
});

test('M3 卷采样：云存储没有配额能力时不拿服务器磁盘冒充云盘容量', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabaseVersions(VERSIONS, async database => {
        const sample = await sampleStorageVolume({
            db: database,
            target: fakeTarget({ name: 'quark' }, '11111111-1111-4111-8111-111111111111'),
            probeDisk: async () => ({ size: 1000, free: 400 }),
            volumeKey: 'volume-no-quota',
        });
        assert.equal(sample.dataStatus, 'unknown');
        assert.equal(sample.capacitySource, null);
        assert.equal(sample.observed, false);
        assert.equal(sample.sources.disk?.totalBytes, 1000, '磁盘读数仍然采样，只是不能当成卷容量');
    });
});

test('M3 卷采样：远端配额可用时以配额为准', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabaseVersions(VERSIONS, async database => {
        const sample = await sampleStorageVolume({
            db: database,
            target: fakeTarget({
                name: 'quark',
                getQuota: async () => ({ totalBytes: 2000, usedBytes: 500 }),
            }, '11111111-1111-4111-8111-111111111111'),
            probeDisk: async () => ({ size: 1000, free: 400 }),
            volumeKey: 'volume-quota',
        });
        assert.equal(sample.dataStatus, 'fresh');
        assert.equal(sample.capacitySource, 'remote_quota');
        assert.equal(sample.totalBytes, 2000);
        assert.equal(sample.usedBytes, 500);
        assert.equal(sample.observed, true);
        const pressure = await getStoragePressure('volume-quota', database);
        assert.equal(pressure.usageRatio, 0.25);
    });
});

test('M3 卷采样：容量口径判定是纯函数，缺数据就是 unknown', () => {
    assert.deepEqual(
        resolveVolumeObservation({ disk: null, indexed: null, remoteQuota: null }, 'quark'),
        { dataStatus: 'unknown', totalBytes: null, usedBytes: null, capacitySource: null },
    );
    assert.equal(
        resolveVolumeObservation({ disk: { totalBytes: 100, freeBytes: 50, usedBytes: 50 }, indexed: null, remoteQuota: null }, 'local').capacitySource,
        'local_disk',
    );
    assert.equal(
        resolveVolumeObservation({ disk: { totalBytes: 100, freeBytes: 50, usedBytes: 50 }, indexed: null, remoteQuota: null }, 'quark').capacitySource,
        null,
    );
    assert.equal(
        resolveVolumeObservation({ disk: { totalBytes: 100, freeBytes: 50, usedBytes: 50 }, indexed: null, remoteQuota: { totalBytes: 10, usedBytes: 5 } }, 'local').capacitySource,
        'remote_quota',
    );
    assert.equal(DEFAULT_VOLUME_KEY, 'default');
});

test('M3 卷采样：统计载荷保持既有字段并补出卷观测', () => {
    const sample: VolumeSample = {
        volumeKey: 'default',
        dataStatus: 'fresh',
        totalBytes: 1000,
        usedBytes: 750,
        availableBytes: 250,
        usageRatio: 0.75,
        capacitySource: 'local_disk',
        observed: true,
        providerName: 'local',
        accountId: null,
        sources: {
            disk: { totalBytes: 1000, freeBytes: 250, usedBytes: 750 },
            indexed: { usedBytes: 42, fileCount: 3 },
            remoteQuota: null,
        },
        failures: {},
    };
    const stats = buildStorageStatsPayloadFromSample(sample, {
        probeStatus: 'available',
        lastProbedAt: null,
        cooldownUntil: null,
        cooldownReason: null,
    });
    // 既有字段不能少。
    assert.equal(stats.temporary.totalBytes, 1000);
    assert.equal(stats.temporary.usedBytes, 750);
    assert.equal(stats.temporary.freeBytes, 250);
    assert.equal(stats.indexed.usedBytes, 42);
    assert.equal(stats.indexed.fileCount, 3);
    assert.equal(stats.remoteQuota, null);
    assert.equal(stats.health.probeStatus, 'available');
    assert.equal(stats.server.totalBytes, 1000);
    assert.equal(stats.tgvault.fileCount, 3);
    // 新增字段：卷占用观测。
    assert.equal(stats.volume.volumeKey, 'default');
    assert.equal(stats.volume.usageRatio, 0.75);
    assert.equal(stats.volume.dataStatus, 'fresh');
    assert.equal(stats.volume.observed, true);
});

test('M3 卷采样：采样失败时统计载荷里的卷观测是未知而不是 0%', () => {
    const sample: VolumeSample = {
        volumeKey: 'default',
        dataStatus: 'unknown',
        totalBytes: null,
        usedBytes: null,
        availableBytes: null,
        usageRatio: null,
        capacitySource: null,
        observed: false,
        providerName: 'quark',
        accountId: null,
        sources: { disk: null, indexed: null, remoteQuota: null },
        failures: { quota: '远端不可达' },
    };
    const stats = buildStorageStatsPayloadFromSample(sample, {
        probeStatus: null,
        lastProbedAt: null,
        cooldownUntil: null,
        cooldownReason: null,
    });
    assert.equal(stats.volume.dataStatus, 'unknown');
    assert.equal(stats.volume.usageRatio, null);
    assert.equal(stats.volume.totalBytes, null);
});
