import assert from 'node:assert/strict';
import test from 'node:test';
import type pg from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import { confirmPersistedAdScan, createPersistedAdScan, getPersistedAdScan } from './adScanPersistenceService.js';
import { queueDistributionOutputs } from './distributionOutputFixture.js';

const fingerprint = `sha256:${'a'.repeat(64)}`;
const policySnapshot = {
    allowlist: [{ mode: 'contains', value: 'trusted' }] as const,
    rules: [{ id: 'ad-name', mode: 'contains', value: 'promo', action: 'REVIEW' }] as const,
    allowedExtensions: ['txt'],
    maxDepth: 2,
};

async function createReadySet(database: pg.Pool) {
    const sourceId = (await database.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', 'ad scan test') RETURNING id`)).rows[0].id;
    const candidateId = (await database.query(`INSERT INTO resource_candidates (source_id, external_key, title, status)
        VALUES ($1, 'scan', 'Scan fixture', 'approved') RETURNING id`, [sourceId])).rows[0].id;
    const setId = (await database.query(`INSERT INTO resource_asset_sets
        (candidate_id, kind, version, content_fingerprint, status)
        VALUES ($1, 'ORIGINAL', 1, $2, 'BUILDING') RETURNING id`, [candidateId, fingerprint])).rows[0].id;
    await database.query(`INSERT INTO resource_assets
        (asset_set_id, relative_path, file_name, size_bytes, sha256, role) VALUES
        ($1, 'promo.txt', 'promo.txt', 4, $2, 'FILE'),
        ($1, 'trusted.txt', 'trusted.txt', 7, $3, 'FILE'),
        ($1, 'movie.txt', 'movie.txt', 8, $4, 'FILE')`,
    [setId, 'b'.repeat(64), 'c'.repeat(64), 'd'.repeat(64)]);
    await database.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [setId]);
    return { candidateId: String(candidateId), setId: String(setId) };
}

test('an explicit KEEP_ALL produces a complete cleaned version without a quarantine match', async () => {
    await withScratchDatabase(async database => {
        const { setId } = await createReadySet(database);
        const scan = await createPersistedAdScan({ assetSetId: setId, policySnapshot: {
            ...policySnapshot, rules: [{ id: 'unused', mode: 'exact', value: 'missing.txt' }],
        } }, database);
        const input = { taskId: scan.processingTaskId, scanVersion: scan.scanVersion, action: 'KEEP_ALL' };
        await assert.rejects(confirmPersistedAdScan({ ...input, selectedAssetIds: [scan.items[0].assetId] }, database), { statusCode: 400 });
        const result = await confirmPersistedAdScan({ ...input, selectedAssetIds: [] }, database);
        assert.equal(result.manifest.fileCount, 3);
        assert.deepEqual(result.quarantinedAssetIds, []);
        await assert.rejects(confirmPersistedAdScan({ ...input, selectedAssetIds: [] }, database), { statusCode: 409 });
    });
});

test('scan persists an immutable snapshot and confirmation creates a retained versioned derivative', async () => {
    await withScratchDatabase(async database => {
        const { setId, candidateId } = await createReadySet(database);
        const scan = await createPersistedAdScan({ assetSetId: setId, policySnapshot }, database);
        const olderScan = await createPersistedAdScan({ assetSetId: setId, policySnapshot }, database);
        assert.equal(scan.items.length, 3);
        const match = scan.items.find(item => item.relativePath === 'promo.txt');
        assert.equal(match?.suggestedAction, 'REVIEW');
        assert.equal(match?.disposition, 'QUARANTINE');
        assert.equal((await getPersistedAdScan(scan.processingTaskId, database)).scanVersion, scan.scanVersion);

        const assertOutputs = await queueDistributionOutputs(database, setId);
        const confirmation = await confirmPersistedAdScan({
            taskId: scan.processingTaskId,
            scanVersion: scan.scanVersion,
            selectedAssetIds: [match!.assetId],
            action: 'QUARANTINE',
        }, database);
        assert.equal(confirmation.outputVersion, 2);
        await assertOutputs(true);
        await assert.rejects(confirmPersistedAdScan({
            taskId: olderScan.processingTaskId, scanVersion: olderScan.scanVersion,
            selectedAssetIds: [match!.assetId], action: 'QUARANTINE',
        }, database), { statusCode: 409 });
        assert.deepEqual(confirmation.quarantinedAssetIds, [match!.assetId]);
        const sets = await database.query(`SELECT kind, status, version, is_current FROM resource_asset_sets
            WHERE candidate_id = $1 ORDER BY version`, [candidateId]);
        assert.deepEqual(sets.rows.map(row => [row.kind, row.status, row.version, row.is_current]), [
            ['ORIGINAL', 'READY', 1, false], ['CLEANED', 'READY', 2, true],
        ]);
        const outputs = await database.query('SELECT relative_path FROM resource_assets WHERE asset_set_id = $1 ORDER BY relative_path',
            [confirmation.outputAssetSetId]);
        assert.deepEqual(outputs.rows.map(row => row.relative_path), ['movie.txt', 'trusted.txt']);
        const job = await database.query('SELECT state FROM resource_processing_jobs WHERE id = $1', [scan.processingTaskId]);
        assert.equal(job.rows[0].state, 'READY');
        const task = await database.query(`SELECT status FROM transfer_tasks
            WHERE source_type = 'resource_processing' AND id = $1`, [`resource-processing:${scan.processingTaskId}`]);
        assert.equal(task.rows[0].status, 'completed');
        await assert.rejects(confirmPersistedAdScan({
            taskId: scan.processingTaskId,
            scanVersion: scan.scanVersion,
            selectedAssetIds: [match!.assetId],
            action: 'QUARANTINE',
        }, database), { statusCode: 409 });
    });
});

test('confirmation rejects stale versions, unscanned IDs and destructive actions without changing the source', async () => {
    await withScratchDatabase(async database => {
        const { setId } = await createReadySet(database);
        const scan = await createPersistedAdScan({ assetSetId: setId, policySnapshot }, database);
        const match = scan.items.find(item => item.relativePath === 'promo.txt')!;
        await assert.rejects(confirmPersistedAdScan({
            taskId: scan.processingTaskId,
            scanVersion: `sha256:${'f'.repeat(64)}`,
            selectedAssetIds: [match.assetId], action: 'QUARANTINE',
        }, database), { statusCode: 409 });
        await assert.rejects(confirmPersistedAdScan({
            taskId: scan.processingTaskId,
            scanVersion: scan.scanVersion,
            selectedAssetIds: [scan.items.find(item => item.relativePath === 'movie.txt')!.assetId], action: 'QUARANTINE',
        }, database), /not a quarantine match/);
        await assert.rejects(confirmPersistedAdScan({
            taskId: scan.processingTaskId,
            scanVersion: scan.scanVersion,
            selectedAssetIds: [match.assetId], action: 'DELETE',
        }, database), /Only quarantine or keeping all assets/);
        const assets = await database.query('SELECT relative_path FROM resource_assets WHERE asset_set_id = $1 ORDER BY relative_path', [setId]);
        assert.deepEqual(assets.rows.map(row => row.relative_path), ['movie.txt', 'promo.txt', 'trusted.txt']);
        const sets = await database.query(`SELECT count(*)::int AS count FROM resource_asset_sets WHERE candidate_id = (
            SELECT candidate_id FROM resource_asset_sets WHERE id = $1)`, [setId]);
        assert.equal(sets.rows[0].count, 1);
    });
});
