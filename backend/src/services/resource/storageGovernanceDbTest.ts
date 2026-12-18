import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Pool } from 'pg';
import { withScratchDatabaseVersions } from '../../db/scratchDatabase.js';
import {
    assertWriteAllowed,
    commitReservation,
    executeCleanup,
    getStorageConfig,
    getStoragePressure,
    listExecutableCleanupItems,
    listReservations,
    observeVolume,
    planCleanup,
    planOrphanScan,
    releaseOrphanFiles,
    releaseReservation,
    reserveStorage,
    resumeVolume,
    StorageGovernanceError,
    updateStorageConfig,
    type CleanupCandidate,
    type StorageWriteKind,
} from './storageGovernanceService.js';

/**
 * M3 存储治理服务的数据库集成验收（隔离 PostgreSQL 16）。
 *
 * 覆盖：
 * - 高水位只暂停新写入，撤回/下架/清理不受影响（总方案 §10.6、§16.2）；
 * - 任务预留的幂等、单任务额度、容量与总配额判定；
 * - 降回安全线以下不自动恢复，必须人工确认后 resume；
 * - 清理先 dry-run、受保护条目被跳过并记录原因、执行前重新判定保护；
 * - 孤立文件扫描只报无引用文件，释放只把 REPORTED 变成 RELEASED；
 * - 迁移表的关键 NOT NULL 与 CHECK 约束确实生效。
 *
 * 说明：使用 withScratchDatabaseVersions 只应用稳定前缀与本分支迁移，
 * 不会被其他并行任务的在途迁移干扰。
 */

const GIB = 1024 * 1024 * 1024;
const VERSIONS = ['2026121601', '2026121602', '2026121603', '2026121604', '2026121605', '2026121606'];

async function createCandidate(database: Pool, label: string): Promise<string> {
    const source = await database.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', $1) RETURNING id`, [label]);
    const candidate = await database.query(
        `INSERT INTO resource_candidates (source_id, external_key, title, resource_type)
         VALUES ($1, $2, $3, 'video') RETURNING id`,
        [source.rows[0].id, `candidate-${randomUUID()}`, label],
    );
    return String(candidate.rows[0].id);
}

async function createMasterAndEdition(database: Pool, label: string): Promise<{ masterId: string; editionId: string }> {
    const master = await database.query(
        `INSERT INTO resource_masters (master_key, title, normalized_title, resource_type)
         VALUES ($1, $2, $3, 'video') RETURNING id`,
        [`master-${randomUUID()}`, label, label],
    );
    const edition = await database.query(
        `INSERT INTO resource_editions (master_id, edition_key, label) VALUES ($1, 'default', $2) RETURNING id`,
        [master.rows[0].id, label],
    );
    return { masterId: String(master.rows[0].id), editionId: String(edition.rows[0].id) };
}

/** 创建资产集；status='READY' 时补齐完整清单。 */
async function createAssetSet(
    database: Pool,
    options: { candidateId: string; editionId?: string | null; ready?: boolean; current?: boolean },
): Promise<string> {
    const assetSet = await database.query(
        `INSERT INTO resource_asset_sets (candidate_id, kind, version, content_fingerprint, status, edition_id, content_kind)
         VALUES ($1, 'ORIGINAL', 1, $2, $3, $4, 'DOCUMENT') RETURNING id`,
        [options.candidateId, `sha256:${'a'.repeat(64)}`, options.ready ? 'BUILDING' : 'BUILDING', options.editionId ?? null],
    );
    const assetSetId = String(assetSet.rows[0].id);
    if (options.ready) {
        await database.query(
            `INSERT INTO resource_assets (asset_set_id, relative_path, file_name, size_bytes, sha256)
             VALUES ($1, '三体.mp4', '三体.mp4', 1024, $2)`,
            [assetSetId, 'b'.repeat(64)],
        );
        await database.query(`UPDATE resource_asset_sets SET status = 'READY' WHERE id = $1`, [assetSetId]);
        if (options.current) {
            await database.query(`UPDATE resource_asset_sets SET is_current = true WHERE id = $1`, [assetSetId]);
        }
    }
    return assetSetId;
}

/** 创建一条处于活跃状态的分发目标。 */
async function createActiveDistributionTarget(
    database: Pool,
    options: { candidateId: string; assetSetId: string },
): Promise<string> {
    const account = await database.query(
        `INSERT INTO storage_accounts (type, name, config, is_active) VALUES ('quark', '测试账号', '{}'::jsonb, true) RETURNING id`,
    );
    const accountId = String(account.rows[0].id);
    const plan = await database.query(
        `INSERT INTO resource_distribution_plans (candidate_id, asset_set_id, asset_kind, idempotency_key)
         VALUES ($1, $2, 'ORIGINAL', $3) RETURNING id`,
        [options.candidateId, options.assetSetId, `plan-${randomUUID()}`],
    );
    const taskId = `task-${randomUUID()}`;
    await database.query(
        `INSERT INTO transfer_tasks (source_type, id, kind, title, status, target_provider, target_account_id, target_folder)
         VALUES ('resource_distribution', $1, 'transfer', '三体', 'waiting', 'quark', $2, '/TG Vault/三体（2010）')`,
        [taskId, accountId],
    );
    const target = await database.query(
        `INSERT INTO resource_distribution_targets
            (plan_id, asset_kind, provider, storage_account_id, target_folder, transfer_mode, transfer_task_id, state)
         VALUES ($1, 'ORIGINAL', 'quark', $2, '/TG Vault/三体（2010）', 'REMOTE_COPY', $3, 'WAITING') RETURNING id`,
        [plan.rows[0].id, accountId, taskId],
    );
    return String(target.rows[0].id);
}

test('M3 存储治理：迁移表、列与约束齐备', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabaseVersions(VERSIONS, async database => {
        const tables = await database.query(
            `SELECT table_name FROM information_schema.tables
             WHERE table_schema = 'public' AND table_name LIKE 'resource_storage_%' ORDER BY table_name`,
        );
        assert.deepEqual(tables.rows.map(row => row.table_name), [
            'resource_storage_cleanup_items',
            'resource_storage_cleanup_runs',
            'resource_storage_config',
            'resource_storage_orphan_files',
            'resource_storage_orphan_scans',
            'resource_storage_reservations',
            'resource_storage_volumes',
        ]);

        // 默认配置行不存在时返回默认值且不写库。
        const config = await getStorageConfig('volume-default', database);
        assert.equal(config.tempRetentionDays, 3);
        assert.equal(config.productRetentionDays, 30);
        assert.equal(config.rawRetentionDays, 90);
        assert.equal(config.highWatermarkRatio, 0.85);
        assert.equal(config.safeWatermarkRatio, 0.75);
        assert.equal(config.totalQuotaBytes, null);
        assert.equal(config.perTaskReservationBytes, GIB);
        assert.equal(config.orphanScanIntervalDays, 7);
        assert.equal(config.enabled, true);
        const stored = await database.query(`SELECT count(*)::int AS count FROM resource_storage_config`);
        assert.equal(stored.rows[0].count, 0, '读取默认配置不得写库');

        // 更新配置写库并追加审计事件（首次写入即创建，版本为 1）。
        const updated = await updateStorageConfig('volume-default', {
            tempRetentionDays: 5, highWatermarkRatio: 0.9, safeWatermarkRatio: 0.8,
        }, database, { actor: 'operator-1', reason: '容量复核' });
        assert.equal(updated.tempRetentionDays, 5);
        assert.equal(updated.highWatermarkRatio, 0.9);
        assert.equal(updated.version, 1);
        const second = await updateStorageConfig('volume-default', {
            productRetentionDays: 45,
        }, database, { actor: 'operator-1', reason: '保留期复核' });
        assert.equal(second.version, 2, '每次配置变更都要加一版本');
        const audit = await database.query(
            `SELECT entity_type, action, actor_type, actor_id, before_summary, after_summary
             FROM resource_audit_events WHERE entity_type = 'storage_config' ORDER BY created_at`,
        );
        assert.equal(audit.rows.length, 2);
        const createAudit = audit.rows.find(row => row.after_summary.tempRetentionDays === 5);
        const updateAudit = audit.rows.find(row => row.after_summary.productRetentionDays === 45);
        assert.ok(createAudit, '首次写入也要有审计事件');
        assert.ok(updateAudit, '配置变更要有审计事件');
        assert.equal(createAudit.action, 'update_storage_config');
        assert.equal(createAudit.actor_type, 'operator');
        assert.equal(createAudit.actor_id, 'operator-1');
        assert.deepEqual(createAudit.before_summary, {}, '首次创建没有前值');
        assert.equal(updateAudit.before_summary.tempRetentionDays, 5);
        assert.equal(updateAudit.before_summary.productRetentionDays, 30);

        // 安全线不得高于高水位线。
        await assert.rejects(
            updateStorageConfig('volume-default', { highWatermarkRatio: 0.7, safeWatermarkRatio: 0.8 }, database),
            (error: unknown) => error instanceof StorageGovernanceError && error.statusCode === 400,
        );
    });
});

test('M3 存储治理：高水位只暂停新写入，撤回/下架/清理不受影响', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabaseVersions(VERSIONS, async database => {
        const state = await observeVolume({ volumeKey: 'volume-a', totalBytes: 100 * GIB, usedBytes: 90 * GIB }, database);
        assert.equal(state.highWatermark, true);
        assert.equal(state.writePaused, true);
        assert.equal(state.pausedReason, 'HIGH_WATERMARK');
        assert.equal(state.usageRatio, 0.9);

        const pressure = await getStoragePressure('volume-a', database);
        assert.equal(pressure.dataStatus, 'fresh');
        assert.equal(pressure.highWatermark, true);
        assert.equal(pressure.writePaused, true);
        assert.equal(pressure.reservedBytes, 0);

        for (const kind of ['collection', 'processing', 'distribution', 'upload', 'transcode'] as StorageWriteKind[]) {
            const decision = await assertWriteAllowed(kind, database);
            assert.equal(decision.allowed, false, `${kind} 应被高水位拒绝`);
            assert.equal(decision.code, 'STORAGE_HIGH_WATERMARK');
        }
        for (const kind of ['withdrawal', 'takedown', 'cleanup', 'reconciliation', 'readback', 'audit'] as StorageWriteKind[]) {
            const decision = await assertWriteAllowed(kind, database);
            assert.equal(decision.allowed, true, `${kind} 不得被高水位拒绝`);
            assert.equal(decision.code, null);
        }

        // 高水位下的预留被拒绝。
        await assert.rejects(
            reserveStorage({
                volumeKey: 'volume-a', ownerType: 'processing', ownerId: 'job-1',
                estimatedInputBytes: 2 * GIB, estimatedOutputBytes: 2 * GIB,
                idempotencyKey: `reserve-${randomUUID()}`,
            }, database),
            (error: unknown) => error instanceof StorageGovernanceError
                && error.statusCode === 409 && error.code === 'STORAGE_HIGH_WATERMARK',
        );

        // 未知卷不得被当成正常，也不得显示为 0。
        const unknown = await getStoragePressure('volume-unknown', database);
        assert.equal(unknown.dataStatus, 'unknown');
        assert.equal(unknown.usageRatio, null);
        assert.equal(unknown.writePaused, false);
    });
});

test('M3 存储治理：预留幂等、单任务额度、容量与总配额', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabaseVersions(VERSIONS, async database => {
        await observeVolume({ volumeKey: 'volume-b', totalBytes: 100 * GIB, usedBytes: 10 * GIB }, database);

        // 估算低于单任务预留额度。
        await assert.rejects(
            reserveStorage({
                volumeKey: 'volume-b', ownerType: 'processing', ownerId: 'job-small',
                estimatedInputBytes: 1024, estimatedOutputBytes: 1024,
                idempotencyKey: `reserve-${randomUUID()}`,
            }, database),
            (error: unknown) => error instanceof StorageGovernanceError
                && error.statusCode === 400 && error.code === 'STORAGE_RESERVATION_TOO_SMALL',
        );

        // 超出可用容量。
        await assert.rejects(
            reserveStorage({
                volumeKey: 'volume-b', ownerType: 'processing', ownerId: 'job-huge',
                estimatedInputBytes: 95 * GIB, estimatedOutputBytes: 10 * GIB,
                idempotencyKey: `reserve-${randomUUID()}`,
            }, database),
            (error: unknown) => error instanceof StorageGovernanceError
                && error.statusCode === 409 && error.code === 'STORAGE_RESERVATION_DENIED',
        );

        // 正常预留：幂等键只占一次。
        const idempotencyKey = `reserve-${randomUUID()}`;
        const first = await reserveStorage({
            volumeKey: 'volume-b', ownerType: 'processing', ownerId: 'job-1',
            estimatedInputBytes: 2 * GIB, estimatedOutputBytes: 3 * GIB,
            idempotencyKey,
        }, database);
        assert.equal(first.state, 'reserved');
        assert.equal(first.reservedBytes, 5 * GIB);
        const second = await reserveStorage({
            volumeKey: 'volume-b', ownerType: 'processing', ownerId: 'job-1',
            estimatedInputBytes: 2 * GIB, estimatedOutputBytes: 3 * GIB,
            idempotencyKey,
        }, database);
        assert.equal(second.id, first.id, '相同幂等键必须返回既有预留');
        const rows = await database.query(
            `SELECT count(*)::int AS count FROM resource_storage_reservations WHERE idempotency_key = $1`,
            [idempotencyKey],
        );
        assert.equal(rows.rows[0].count, 1);
        const pressure = await getStoragePressure('volume-b', database);
        assert.equal(pressure.reservedBytes, 5 * GIB);
        assert.equal(pressure.freeAfterReservation, 85 * GIB);

        // 已提交的预留不允许释放。
        const committed = await commitReservation(first.id, database);
        assert.equal(committed.state, 'committed');
        await assert.rejects(
            releaseReservation(first.id, database, { reason: '测试' }),
            (error: unknown) => error instanceof StorageGovernanceError
                && error.statusCode === 409 && error.code === 'STORAGE_RESERVATION_NOT_RELEASABLE',
        );

        // 释放后空间归还。
        const releasable = await reserveStorage({
            volumeKey: 'volume-b', ownerType: 'distribution', ownerId: 'job-2',
            estimatedInputBytes: 1 * GIB, estimatedOutputBytes: 1 * GIB,
            idempotencyKey: `reserve-${randomUUID()}`,
        }, database);
        const released = await releaseReservation(releasable.id, database, { reason: '任务取消' });
        assert.equal(released.state, 'released');
        assert.ok(released.releasedAt);

        // 总配额：容量够但超出总配额。
        await updateStorageConfig('volume-quota', {
            highWatermarkRatio: 0.99, safeWatermarkRatio: 0.95, totalQuotaBytes: 95 * GIB,
        }, database, { actor: 'operator-1', reason: '配额复核' });
        await observeVolume({ volumeKey: 'volume-quota', totalBytes: 100 * GIB, usedBytes: 94 * GIB }, database);
        await assert.rejects(
            reserveStorage({
                volumeKey: 'volume-quota', ownerType: 'processing', ownerId: 'job-3',
                estimatedInputBytes: 1 * GIB, estimatedOutputBytes: 1 * GIB,
                idempotencyKey: `reserve-${randomUUID()}`,
            }, database),
            (error: unknown) => error instanceof StorageGovernanceError
                && error.statusCode === 409 && error.code === 'STORAGE_QUOTA_EXCEEDED',
        );

        // 治理开关关闭后拒绝新的预留。
        await updateStorageConfig('volume-b', { enabled: false }, database, { actor: 'operator-1' });
        await assert.rejects(
            reserveStorage({
                volumeKey: 'volume-b', ownerType: 'processing', ownerId: 'job-4',
                estimatedInputBytes: 2 * GIB, estimatedOutputBytes: 2 * GIB,
                idempotencyKey: `reserve-${randomUUID()}`,
            }, database),
            (error: unknown) => error instanceof StorageGovernanceError
                && error.statusCode === 409 && error.code === 'STORAGE_GOVERNANCE_DISABLED',
        );

        // 分页参数越界拒绝。
        await assert.rejects(
            listReservations({ limit: 0 }, database),
            (error: unknown) => error instanceof StorageGovernanceError
                && error.statusCode === 400 && error.code === 'INVALID_REQUEST',
        );
        await assert.rejects(
            listReservations({ limit: 101 }, database),
            (error: unknown) => error instanceof StorageGovernanceError
                && error.statusCode === 400 && error.code === 'INVALID_REQUEST',
        );
        await assert.rejects(
            listReservations({ offset: -1 }, database),
            (error: unknown) => error instanceof StorageGovernanceError
                && error.statusCode === 400 && error.code === 'INVALID_REQUEST',
        );
    });
});

test('M3 存储治理：降回安全线以下不自动恢复，人工确认后才恢复写入', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabaseVersions(VERSIONS, async database => {
        await observeVolume({ volumeKey: 'volume-c', totalBytes: 100 * GIB, usedBytes: 90 * GIB }, database);
        assert.equal((await assertWriteAllowed('processing', database)).allowed, false);

        // 降到安全线以下：不自动恢复，只把高水位标记清掉。
        const lowered = await observeVolume({ volumeKey: 'volume-c', totalBytes: 100 * GIB, usedBytes: 50 * GIB }, database);
        assert.equal(lowered.highWatermark, false);
        assert.equal(lowered.writePaused, true, '降回安全线以下不得自动恢复写入');
        assert.equal(lowered.pausedReason, 'HIGH_WATERMARK');
        assert.equal((await assertWriteAllowed('processing', database)).allowed, false);

        // 未人工确认的恢复被拒绝。
        await assert.rejects(
            resumeVolume('volume-c', database, { actor: 'operator-1' }),
            (error: unknown) => error instanceof StorageGovernanceError
                && error.statusCode === 409 && error.code === 'STORAGE_RESUME_NOT_CONFIRMED',
        );

        // 仍高于安全线时即使确认也拒绝恢复。
        await observeVolume({ volumeKey: 'volume-c', totalBytes: 100 * GIB, usedBytes: 80 * GIB }, database);
        await assert.rejects(
            resumeVolume('volume-c', database, { actor: 'operator-1', confirmed: true }),
            (error: unknown) => error instanceof StorageGovernanceError
                && error.statusCode === 409 && error.code === 'STORAGE_STILL_HIGH',
        );

        // 降到安全线以下并确认后恢复写入。
        await observeVolume({ volumeKey: 'volume-c', totalBytes: 100 * GIB, usedBytes: 60 * GIB }, database);
        const resumed = await resumeVolume('volume-c', database, { actor: 'operator-1', confirmed: true });
        assert.equal(resumed.writePaused, false);
        assert.equal(resumed.pausedReason, null);
        assert.equal((await assertWriteAllowed('processing', database)).allowed, true);
        const audit = await database.query(
            `SELECT action, actor_id FROM resource_audit_events WHERE entity_type = 'storage_volume'`,
        );
        assert.equal(audit.rows.length, 1);
        assert.equal(audit.rows[0].action, 'resume_storage_writes');
    });
});

test('M3 存储治理：清理先 dry-run，受保护条目被跳过并记录原因', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabaseVersions(VERSIONS, async database => {
        const { masterId, editionId } = await createMasterAndEdition(database, '三体');

        // 当前版本
        const currentCandidate = await createCandidate(database, '当前版本');
        const currentSet = await createAssetSet(database, {
            candidateId: currentCandidate, editionId, ready: true, current: true,
        });
        // 活跃分发
        const activeCandidate = await createCandidate(database, '活跃分发');
        const activeSet = await createAssetSet(database, { candidateId: activeCandidate, editionId, ready: true });
        await createActiveDistributionTarget(database, { candidateId: activeCandidate, assetSetId: activeSet });
        // 已上线
        const publishedCandidate = await createCandidate(database, '已上线');
        const publishedSet = await createAssetSet(database, { candidateId: publishedCandidate, editionId, ready: true });
        const binding = await database.query(
            `INSERT INTO resource_publication_bindings
                (site_key, master_id, external_key, candidate_id, state, publish_revision, applied_revision)
             VALUES ('default', $1, $2, $3, 'active', 2, 2) RETURNING id`,
            [masterId, `tg-vault:master:${masterId}`, publishedCandidate],
        );
        await database.query(
            `INSERT INTO resource_publication_items (binding_id, publish_revision, source_key, edition_id, asset_set_id)
             VALUES ($1, 2, 'default', $2, $3)`,
            [binding.rows[0].id, editionId, publishedSet],
        );
        // 争议下架
        const disputedCandidate = await createCandidate(database, '争议');
        const disputedSet = await createAssetSet(database, { candidateId: disputedCandidate, editionId, ready: true });
        await database.query(
            `INSERT INTO resource_takedown_requests (request_no, origin, scope_type, scope_id, reason_code, state)
             VALUES ($1, 'rights_holder', 'asset_set', $2, 'COPYRIGHT', 'open')`,
            [`TD-${randomUUID()}`, disputedSet],
        );
        // 资产集未就绪
        const buildingCandidate = await createCandidate(database, '未就绪');
        const buildingSet = await createAssetSet(database, { candidateId: buildingCandidate, editionId });
        // 资产集不存在
        const missingCandidate = await createCandidate(database, '资产集缺失');
        const missingSetId = '00000000-0000-4000-8000-000000000009';
        // 保留期内
        const freshCandidate = await createCandidate(database, '保留期内');
        const freshSet = await createAssetSet(database, { candidateId: freshCandidate, editionId, ready: true });
        // 可删除：已过期、无引用
        const staleCandidate = await createCandidate(database, '可删除');
        const staleSet = await createAssetSet(database, { candidateId: staleCandidate, editionId, ready: true });

        const old = new Date(Date.now() - 40 * 86400000).toISOString();
        const now = new Date().toISOString();
        const candidates: CleanupCandidate[] = [
            { pathRef: `sha256:${'1'.repeat(64)}`, sizeBytes: 100, kind: 'TEMP', assetSetId: currentSet, candidateId: currentCandidate, createdAt: old },
            { pathRef: `sha256:${'2'.repeat(64)}`, sizeBytes: 200, kind: 'TEMP', assetSetId: activeSet, candidateId: activeCandidate, createdAt: old },
            { pathRef: `sha256:${'3'.repeat(64)}`, sizeBytes: 300, kind: 'TEMP', assetSetId: publishedSet, candidateId: publishedCandidate, createdAt: old },
            { pathRef: `sha256:${'4'.repeat(64)}`, sizeBytes: 400, kind: 'TEMP', assetSetId: disputedSet, candidateId: disputedCandidate, createdAt: old },
            { pathRef: `sha256:${'5'.repeat(64)}`, sizeBytes: 500, kind: 'TEMP', assetSetId: buildingSet, candidateId: buildingCandidate, createdAt: old },
            { pathRef: `sha256:${'6'.repeat(64)}`, sizeBytes: 600, kind: 'TEMP', assetSetId: missingSetId, candidateId: missingCandidate, createdAt: old },
            { pathRef: `sha256:${'7'.repeat(64)}`, sizeBytes: 700, kind: 'TEMP', assetSetId: freshSet, candidateId: freshCandidate, createdAt: now },
            { pathRef: `sha256:${'8'.repeat(64)}`, sizeBytes: 800, kind: 'TEMP', assetSetId: staleSet, candidateId: staleCandidate, createdAt: old },
        ];

        const dryRun = await planCleanup({ scope: 'TEMP', volumeKey: 'volume-clean', dryRun: true, candidates }, database,
            { actor: 'operator-1', reason: '清理预览' });
        assert.equal(dryRun.dryRun, true);
        assert.equal(dryRun.state, 'PLANNED');
        assert.equal(dryRun.candidateCount, 8);
        assert.equal(dryRun.candidateBytes, 3600);
        assert.equal(dryRun.deletedCount, 0);
        assert.equal(dryRun.deletedBytes, 0);
        assert.equal(dryRun.skippedCount, 7);
        assert.deepEqual(dryRun.skippedReasons, {
            CURRENT_VERSION: 1,
            ACTIVE_DISTRIBUTION: 1,
            PUBLISHED_OR_PUBLISHING: 1,
            DISPUTED: 1,
            ASSET_SET_NOT_READY: 1,
            ASSET_SET_NOT_FOUND: 1,
            WITHIN_RETENTION: 1,
        });
        const reasons = new Map(dryRun.items.map(item => [item.pathRef, item.skipReason]));
        assert.equal(reasons.get(`sha256:${'1'.repeat(64)}`), 'CURRENT_VERSION');
        assert.equal(reasons.get(`sha256:${'2'.repeat(64)}`), 'ACTIVE_DISTRIBUTION');
        assert.equal(reasons.get(`sha256:${'3'.repeat(64)}`), 'PUBLISHED_OR_PUBLISHING');
        assert.equal(reasons.get(`sha256:${'4'.repeat(64)}`), 'DISPUTED');
        assert.equal(reasons.get(`sha256:${'5'.repeat(64)}`), 'ASSET_SET_NOT_READY');
        assert.equal(reasons.get(`sha256:${'6'.repeat(64)}`), 'ASSET_SET_NOT_FOUND');
        assert.equal(reasons.get(`sha256:${'7'.repeat(64)}`), 'WITHIN_RETENTION');
        assert.equal(reasons.get(`sha256:${'8'.repeat(64)}`), null);

        // dry-run 不执行任何删除动作。
        const executed = await database.query(
            `SELECT count(*)::int AS count FROM resource_storage_cleanup_items WHERE run_id = $1 AND executed_at IS NOT NULL`,
            [dryRun.id],
        );
        assert.equal(executed.rows[0].count, 0);

        // dry-run 批次不可执行。
        await assert.rejects(
            executeCleanup(dryRun.id, database, { actor: 'operator-1' }),
            (error: unknown) => error instanceof StorageGovernanceError
                && error.statusCode === 409 && error.code === 'CLEANUP_DRY_RUN_NOT_EXECUTABLE',
        );

        // 可删清单只包含未被保护的条目。
        const executable = await listExecutableCleanupItems(dryRun.id, database);
        assert.equal(executable.length, 1);
        assert.equal(executable[0].pathRef, `sha256:${'8'.repeat(64)}`);

        // 真实执行：受保护条目被跳过，只有可删条目被标记。
        const realRun = await planCleanup({ scope: 'TEMP', volumeKey: 'volume-clean', dryRun: false, candidates }, database,
            { actor: 'operator-1', reason: '清理执行' });
        assert.equal(realRun.dryRun, false);
        const finished = await executeCleanup(realRun.id, database, { actor: 'operator-1' });
        assert.equal(finished.state, 'COMPLETED');
        assert.equal(finished.deletedCount, 1);
        assert.equal(finished.deletedBytes, 800);
        assert.equal(finished.skippedCount, 7);
        assert.ok(finished.finishedAt);
        const marked = await database.query(
            `SELECT path_ref, decision, executed_at FROM resource_storage_cleanup_items
             WHERE run_id = $1 AND executed_at IS NOT NULL`,
            [realRun.id],
        );
        assert.equal(marked.rows.length, 1);
        assert.equal(marked.rows[0].path_ref, `sha256:${'8'.repeat(64)}`);

        // 执行前新出现的保护：候选变为当前版本后必须跳过。
        const lateCandidate = await createCandidate(database, '执行前受保护');
        const lateSet = await createAssetSet(database, { candidateId: lateCandidate, editionId, ready: true });
        const latePathRef = `sha256:${'9'.repeat(64)}`;
        const lateRun = await planCleanup({
            scope: 'TEMP', volumeKey: 'volume-clean', dryRun: false,
            candidates: [{ pathRef: latePathRef, sizeBytes: 900, kind: 'TEMP', assetSetId: lateSet, candidateId: lateCandidate, createdAt: old }],
        }, database, { actor: 'operator-1' });
        await database.query(`UPDATE resource_asset_sets SET is_current = true WHERE id = $1`, [lateSet]);
        const lateFinished = await executeCleanup(lateRun.id, database, { actor: 'operator-1' });
        assert.equal(lateFinished.deletedCount, 0);
        assert.equal(lateFinished.skippedCount, 1);
        assert.equal(lateFinished.skippedReasons.CURRENT_VERSION, 1);
    });
});

test('M3 存储治理：孤立扫描只报无引用文件，释放只把 REPORTED 变成 RELEASED', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabaseVersions(VERSIONS, async database => {
        const { editionId } = await createMasterAndEdition(database, '三体');
        const candidateId = await createCandidate(database, '引用样本');
        const file = await database.query(
            `INSERT INTO files (name, stored_name, type, size, path) VALUES ('三体.mp4', '三体.mp4', 'other', 1024, $1) RETURNING id`,
            ['2026/01/三体.mp4'],
        );
        const fileId = String(file.rows[0].id);
        // 资产集必须先补齐清单再置为 READY（READY 资产集的成员不可再变更）。
        const assetSetId = await createAssetSet(database, { candidateId, editionId });
        await database.query(
            `INSERT INTO resource_assets (asset_set_id, relative_path, file_name, file_id, size_bytes, sha256)
             VALUES ($1, '三体.mp4', '三体.mp4', $2, 1024, $3)`,
            [assetSetId, fileId, 'c'.repeat(64)],
        );
        await database.query(`UPDATE resource_asset_sets SET status = 'READY' WHERE id = $1`, [assetSetId]);

        const referencedRef = `file:${fileId}`;
        const orphanRef = `sha256:${'d'.repeat(64)}`;
        const missingFileRef = `file:${randomUUID()}`;

        const scan = await planOrphanScan({
            volumeKey: 'volume-orphan',
            files: [
                { pathRef: referencedRef, sizeBytes: 1024 },
                { pathRef: orphanRef, sizeBytes: 2048 },
                { pathRef: missingFileRef, sizeBytes: 4096 },
            ],
        }, database);
        assert.equal(scan.dryRun, true);
        assert.equal(scan.scannedFileCount, 3);
        assert.equal(scan.orphanCount, 2);
        assert.equal(scan.orphanBytes, 6144);
        assert.deepEqual(scan.report, { scanned: 3, orphaned: 2, bytes: 6144 });
        const orphans = scan.files.map(file => file.pathRef).sort();
        assert.deepEqual(orphans, [orphanRef, missingFileRef].sort());
        assert.ok(scan.files.every(file => file.decision === 'REPORTED'));
        assert.ok(scan.files.every(file => file.reason === 'NO_REFERENCE'));

        // 释放只处理 REPORTED 条目；被引用的文件不在孤立列表内，不受影响。
        const released = await releaseOrphanFiles(scan.id, [orphanRef, referencedRef], database, { actor: 'operator-1' });
        assert.equal(released.state, 'COMPLETED');
        assert.equal(released.report.released, 1);
        assert.equal(released.report.releasedBytes, 2048);
        const rows = await database.query(
            `SELECT path_ref, decision, released_at FROM resource_storage_orphan_files WHERE scan_id = $1 ORDER BY path_ref`,
            [scan.id],
        );
        const decisions = new Map(rows.rows.map(row => [row.path_ref, row.decision]));
        assert.equal(decisions.get(orphanRef), 'RELEASED');
        assert.equal(decisions.get(missingFileRef), 'REPORTED');

        // 重复释放不改变已释放条目。
        await releaseOrphanFiles(scan.id, [orphanRef], database, { actor: 'operator-1' });
        const again = await database.query(
            `SELECT decision FROM resource_storage_orphan_files WHERE scan_id = $1 AND path_ref = $2`,
            [scan.id, orphanRef],
        );
        assert.equal(again.rows[0].decision, 'RELEASED');
    });
});

test('M3 存储治理：迁移表的 NOT NULL 与 CHECK 约束生效', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabaseVersions(VERSIONS, async database => {
        // volume_key 必填。
        await assert.rejects(
            database.query(`INSERT INTO resource_storage_config DEFAULT VALUES`),
            (error: unknown) => (error as { code?: string }).code === '23502',
        );
        // 安全线必须低于高水位线。
        await assert.rejects(
            database.query(
                `INSERT INTO resource_storage_config (volume_key, high_watermark_ratio, safe_watermark_ratio)
                 VALUES ('volume-check', 0.5, 0.9)`,
            ),
            (error: unknown) => (error as { code?: string }).code === '23514',
        );
        // 预留归属类别受枚举约束。
        await assert.rejects(
            database.query(
                `INSERT INTO resource_storage_reservations
                    (volume_key, owner_type, owner_id, reserved_bytes, estimated_input_bytes, estimated_output_bytes,
                     idempotency_key, expires_at)
                 VALUES ('volume-check', 'unknown-kind', 'owner', 0, 0, 0, $1, now())`,
                [`key-${randomUUID()}`],
            ),
            (error: unknown) => (error as { code?: string }).code === '23514',
        );
        // 预留量不得超过估算输入与输出之和。
        await assert.rejects(
            database.query(
                `INSERT INTO resource_storage_reservations
                    (volume_key, owner_type, owner_id, reserved_bytes, estimated_input_bytes, estimated_output_bytes,
                     idempotency_key, expires_at)
                 VALUES ('volume-check', 'processing', 'owner', 100, 10, 10, $1, now())`,
                [`key-${randomUUID()}`],
            ),
            (error: unknown) => (error as { code?: string }).code === '23514',
        );
        // 占用量与可用量之和不得超过总量。
        await assert.rejects(
            database.query(
                `INSERT INTO resource_storage_volumes
                    (volume_key, total_bytes, used_bytes, available_bytes, usage_ratio)
                 VALUES ('volume-check', 100, 80, 30, 0.8)`,
            ),
            (error: unknown) => (error as { code?: string }).code === '23514',
        );
        // COMPLETED 的清理批次必须带结束时间。
        await assert.rejects(
            database.query(
                `INSERT INTO resource_storage_cleanup_runs (scope, volume_key, state, dry_run)
                 VALUES ('TEMP', 'volume-check', 'COMPLETED', false)`,
            ),
            (error: unknown) => (error as { code?: string }).code === '23514',
        );
    });
});
