import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import type pg from 'pg';
import { withScratchDatabaseVersions } from '../../db/scratchDatabase.js';
import { FakePanProvider } from '../pan/fakePanProvider.js';
import { createResourceDistributionPlan } from './distributionPlanService.js';
import { processDistributionStep } from './distributionWorker.js';
import { assertWriteAllowed, observeVolume } from './storageGovernanceService.js';
import { buildManifest } from './manifestService.js';

/**
 * M3 存储治理接线：分发工作器的存储闸门与任务预留（隔离 PostgreSQL 16）。
 *
 * 覆盖：
 * - 没有卷观测记录时闸门放行（没有证据不等于高水位），任务照常领取并留下预留记录；
 * - 高水位时任务不被领取：不发起远端写入，错误码写明是存储高水位而不是远端失败；
 * - 预留幂等键带执行代数，同一次执行不会重复占用空间。
 */

// 2026121606 存储治理；2026121610 运维事件表（高水位暂停会登记运维事件）。
const VERSIONS = ['2026121606', '2026121610'];
const bytes = Buffer.from('storage governance worker gate test file');
const sha256 = createHash('sha256').update(bytes).digest('hex');
const name = 'gate-fixture.txt';
const manifest = buildManifest([{ relativePath: name, sizeBytes: bytes.length, sha256, role: 'FILE' }]);

async function fixture(database: pg.Pool) {
    const sourceId = (await database.query(
        `INSERT INTO resource_sources (kind, name) VALUES ('test', 'worker-gate') RETURNING id`,
    )).rows[0].id;
    const candidateId = (await database.query(
        `INSERT INTO resource_candidates (source_id, external_key, title, status)
         VALUES ($1, 'worker-gate-fixture', 'Worker gate', 'approved') RETURNING id`,
        [sourceId],
    )).rows[0].id;
    const fileId = (await database.query(
        `INSERT INTO files (name, stored_name, type, size, path) VALUES ($1, $1, 'document', $2, $1) RETURNING id`,
        [name, bytes.length],
    )).rows[0].id;
    const assetSetId = (await database.query(
        `INSERT INTO resource_asset_sets (candidate_id, kind, version, content_fingerprint)
         VALUES ($1, 'ORIGINAL', 1, $2) RETURNING id`,
        [candidateId, manifest.contentFingerprint],
    )).rows[0].id;
    await database.query(
        `INSERT INTO resource_assets (asset_set_id, file_id, relative_path, file_name, size_bytes, sha256)
         VALUES ($1, $2, $3, $3, $4, $5)`,
        [assetSetId, fileId, name, bytes.length, sha256],
    );
    await database.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [assetSetId]);
    const accountId = (await database.query(
        `INSERT INTO storage_accounts (type, name, config, is_active) VALUES ('quark', 'gate', '{}', true) RETURNING id`,
    )).rows[0].id;

    const provider = new FakePanProvider('quark');
    const request = { signal: new AbortController().signal, timeoutMs: 5000, requestId: randomUUID(), accountRef: 'owner' };
    const { itemId } = await provider.uploadFile({
        ...request, name, targetFolder: '/source', sha256, sizeBytes: bytes.length,
        operationId: randomUUID(), async *readFrom(offset: number) { yield bytes.subarray(offset); },
    });
    const share = await provider.createShare({ ...request, itemIds: [itemId], operationId: randomUUID() });
    await provider.resolveShare({ ...request, accountRef: accountId, shareUrl: share.shareUrl });
    const plan = await createResourceDistributionPlan({
        candidateId, assetSetId, idempotencyKey: randomUUID(), publishPolicy: 'ANY_READY',
        sourceRef: { provider: 'quark', shareId: share.shareId, fileId: itemId },
        targets: [{ provider: 'quark', storageAccountId: accountId, targetFolder: '/gate', transferMode: 'STAGED_TRANSFER' }],
    }, database);
    async function* readFile(id: string, offset: number) {
        assert.equal(id, fileId);
        yield bytes.subarray(offset);
    }
    return { provider, targetId: plan.targets[0].targetId, readFile, planId: plan.planId };
}

test('M3 分发工作器：没有观测记录时闸门放行，任务被领取并留下预留', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabaseVersions(VERSIONS, async database => {
        const { provider, targetId, readFile } = await fixture(database);
        assert.equal((await assertWriteAllowed('distribution', database)).allowed, true, '没有观测记录不得当成高水位');

        const state = await processDistributionStep(database, targetId, provider, readFile);
        assert.notEqual(state, 'idle', '没有高水位时任务应当被领取');

        const reservations = await database.query(
            `SELECT owner_type, owner_id, idempotency_key, state FROM resource_storage_reservations
             WHERE owner_id = $1`,
            [targetId],
        );
        assert.equal(reservations.rows.length, 1, '领取后必须留下任务预留');
        assert.equal(reservations.rows[0].owner_type, 'distribution');
        assert.ok(String(reservations.rows[0].idempotency_key).startsWith(`distribution:${targetId}:`),
            '幂等键必须带目标与执行代数');
    });
});

test('M3 分发工作器：高水位时不领取任务，错误码写明是存储原因', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabaseVersions(VERSIONS, async database => {
        const { provider, targetId, readFile } = await fixture(database);
        await observeVolume({ volumeKey: 'default', totalBytes: 1000, usedBytes: 950 }, database);

        let uploads = 0;
        const originalUpload = provider.uploadFile.bind(provider);
        provider.uploadFile = async (...args: Parameters<typeof originalUpload>) => {
            uploads += 1;
            return originalUpload(...args);
        };

        const state = await processDistributionStep(database, targetId, provider, readFile);
        assert.equal(state, 'idle', '高水位时不得领取任务');
        assert.equal(uploads, 0, '高水位时不得发起远端写入');

        const task = await database.query(
            `SELECT status, error, retryable FROM transfer_tasks
             WHERE source_type = 'resource_distribution' AND id = (
                SELECT transfer_task_id FROM resource_distribution_targets WHERE id = $1)`,
            [targetId],
        );
        assert.equal(task.rows.length, 1);
        assert.equal(task.rows[0].error, 'STORAGE_HIGH_WATERMARK', '必须写明是存储高水位而不是远端失败');
        assert.equal(task.rows[0].retryable, true);

        const reservations = await database.query(
            `SELECT count(*)::int AS count FROM resource_storage_reservations WHERE owner_id = $1`,
            [targetId],
        );
        assert.equal(reservations.rows[0].count, 0, '没有领取就不该留下预留');
    });
});
