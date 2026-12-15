import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import type pg from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import { approvePersistedAdInsertionPlan, createPersistedAdInsertionPlan, getPersistedAdInsertionPlan } from './adInsertionPersistenceService.js';
import { queueDistributionOutputs } from './distributionOutputFixture.js';
import { buildManifest } from './manifestService.js';

async function createFixture(database: pg.Pool) {
    const sourceId = (await database.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', 'ad insertion test') RETURNING id`)).rows[0].id;
    const candidateId = (await database.query(`INSERT INTO resource_candidates (source_id, external_key, title, status)
        VALUES ($1, 'ad-insertion', 'Insertion fixture', 'approved') RETURNING id`, [sourceId])).rows[0].id;
    const sourceAssets = [
        { relativePath: 'movie.mkv', sizeBytes: 100, sha256: 'a'.repeat(64), role: 'FILE' as const },
        { relativePath: 'notice.txt', sizeBytes: 12, sha256: 'b'.repeat(64), role: 'AD_INSERT' as const },
    ];
    const originalManifest = buildManifest(sourceAssets);
    const originalId = (await database.query(`INSERT INTO resource_asset_sets
        (candidate_id, kind, version, content_fingerprint, status) VALUES ($1, 'ORIGINAL', 1, $2, 'BUILDING') RETURNING id`,
    [candidateId, originalManifest.contentFingerprint])).rows[0].id;
    const fileId = (await database.query(`INSERT INTO files (name, stored_name, type, size, path)
        VALUES ('notice.txt', 'notice.txt', 'document', 12, 'notice.txt') RETURNING id`)).rows[0].id;
    await database.query(`INSERT INTO resource_assets (asset_set_id, relative_path, file_name, size_bytes, sha256, role, file_id, source_ref)
        VALUES ($1, 'movie.mkv', 'movie.mkv', 100, $2, 'FILE', NULL, '{}'),
               ($1, 'notice.txt', 'notice.txt', 12, $3, 'AD_INSERT', $4, '{"asset":"notice"}')`,
    [originalId, 'a'.repeat(64), 'b'.repeat(64), fileId]);
    await database.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [originalId]);
    const cleanAssets = [{ relativePath: 'movie.mkv', sizeBytes: 100, sha256: 'a'.repeat(64), role: 'FILE' as const }];
    const cleanManifest = buildManifest(cleanAssets);
    const cleanId = (await database.query(`INSERT INTO resource_asset_sets
        (candidate_id, parent_set_id, kind, version, content_fingerprint, status)
        VALUES ($1, $2, 'CLEANED', 2, $3, 'BUILDING') RETURNING id`,
    [candidateId, originalId, cleanManifest.contentFingerprint])).rows[0].id;
    await database.query(`INSERT INTO resource_assets (asset_set_id, relative_path, file_name, size_bytes, sha256, role)
        VALUES ($1, 'movie.mkv', 'movie.mkv', 100, $2, 'FILE')`, [cleanId, 'a'.repeat(64)]);
    await database.query('UPDATE resource_asset_sets SET is_current = false WHERE id = $1', [originalId]);
    await database.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [cleanId]);
    return { candidateId: String(candidateId), originalId: String(originalId), cleanId: String(cleanId), fileId, originalManifest };
}

const request = (fixture: { candidateId: string; originalId: string; cleanId: string }, idempotencyKey: string) => ({
    candidateId: fixture.candidateId,
    assetSetId: fixture.cleanId,
    adAssetSetId: fixture.originalId,
    idempotencyKey,
    targetDirectory: '',
    maxDepth: 2,
    selection: 'ALL',
    conflictPolicy: 'SKIP',
});

test('insertion plan persists deterministic decisions, idempotency, and explicit confirmation', async () => {
    await withScratchDatabase(async database => {
        const fixture = await createFixture(database);
        const input = request(fixture, `insert-${randomBytes(8).toString('hex')}`);
        const attempts = await Promise.all([createPersistedAdInsertionPlan(input, database), createPersistedAdInsertionPlan(input, database)]);
        const created = attempts.find(plan => !plan.idempotent)!;
        assert.equal(created.state, 'WAITING_APPROVAL');
        assert.equal(created.idempotent, false);
        assert.deepEqual(created.result.additions.map((item: { relativePath: string }) => item.relativePath), ['notice.txt']);
        const repeated = attempts.find(plan => plan.idempotent)!;
        assert.equal(repeated.insertionPlanId, created.insertionPlanId);
        assert.equal(repeated.processingTaskId, created.processingTaskId);
        assert.equal(repeated.idempotent, true);
        await assert.rejects(createPersistedAdInsertionPlan({ ...input, conflictPolicy: 'REPLACE' }, database), { statusCode: 409 });
        const stored = await getPersistedAdInsertionPlan(created.insertionPlanId, database);
        assert.equal(stored.planVersion, created.planVersion);
        const items = await database.query('SELECT action, destination_path FROM resource_ad_insertion_items WHERE plan_id = $1',
            [created.insertionPlanId]);
        assert.deepEqual(items.rows.map(row => [row.action, row.destination_path]), [['INSERT', 'notice.txt']]);
        const confirmation = { planId: created.insertionPlanId, planVersion: created.planVersion };
        const assertOutputs = await queueDistributionOutputs(database, fixture.cleanId);
        const results = await Promise.all([approvePersistedAdInsertionPlan(confirmation, database), approvePersistedAdInsertionPlan(confirmation, database)]);
        const approved = results.find(result => !result.idempotent)!;
        const retried = results.find(result => result.idempotent)!;
        assert.equal(approved.state, 'APPROVED');
        assert.equal(approved.outputVersion, 3);
        await assertOutputs(true);
        assert.deepEqual(approved.manifest, fixture.originalManifest);
        assert.equal(retried.outputAssetSetId, approved.outputAssetSetId);
        assert.deepEqual(retried.manifest, approved.manifest);
        assert.equal((await getPersistedAdInsertionPlan(created.insertionPlanId, database)).outputAssetSetId, approved.outputAssetSetId);
        await assert.rejects(approvePersistedAdInsertionPlan({ ...confirmation, planVersion: 'stale' }, database), { statusCode: 409 });
        const sets = await database.query(`SELECT kind, status, is_current, parent_set_id FROM resource_asset_sets
            WHERE candidate_id = $1 ORDER BY version`, [fixture.candidateId]);
        assert.deepEqual(sets.rows.map(row => [row.kind, row.status, row.is_current, row.parent_set_id]), [
            ['ORIGINAL', 'READY', false, null], ['CLEANED', 'READY', false, fixture.originalId], ['BRANDED', 'READY', true, fixture.cleanId],
        ]);
        const outputAd = await database.query(`SELECT file_id, source_ref FROM resource_assets
            WHERE asset_set_id = $1 AND role = 'AD_INSERT'`, [approved.outputAssetSetId]);
        assert.deepEqual(outputAd.rows, [{ file_id: fixture.fileId, source_ref: { asset: 'notice' } }]);
        const tasks = await database.query(`SELECT j.state, t.status, j.output_set_id FROM resource_processing_jobs j
            JOIN transfer_tasks t ON j.transfer_task_source_type = t.source_type AND j.transfer_task_id = t.id`);
        assert.deepEqual(tasks.rows, [{ state: 'READY', status: 'completed', output_set_id: approved.outputAssetSetId }]);
        const sourceCount = await database.query('SELECT count(*)::int AS count FROM resource_assets WHERE asset_set_id = $1', [fixture.cleanId]);
        assert.equal(sourceCount.rows[0].count, 1);
    });
});

test('insertion confirmation rechecks approval, current versions and cancellation before committing', async () => {
    await withScratchDatabase(async database => {
        const fixture = await createFixture(database);
        const input = request(fixture, 'approval-check');
        const created = await createPersistedAdInsertionPlan(input, database);
        const confirmation = { planId: created.insertionPlanId, planVersion: created.planVersion };
        await database.query(`UPDATE resource_candidates SET status = 'rejected' WHERE id = $1`, [fixture.candidateId]);
        await assert.rejects(approvePersistedAdInsertionPlan(confirmation, database), { statusCode: 409 });
        await database.query(`UPDATE resource_candidates SET status = 'approved' WHERE id = $1`, [fixture.candidateId]);
        await database.query('UPDATE resource_asset_sets SET is_current = false WHERE id = $1', [fixture.cleanId]);
        await assert.rejects(approvePersistedAdInsertionPlan(confirmation, database), { statusCode: 409 });
        await assert.rejects(createPersistedAdInsertionPlan({ ...input, idempotencyKey: 'stale-input' }, database), { statusCode: 409 });
        await database.query('UPDATE resource_asset_sets SET is_current = true WHERE id = $1', [fixture.cleanId]);
        const assertOutputs = await queueDistributionOutputs(database, fixture.cleanId);
        await database.query(`UPDATE transfer_tasks SET cancel_requested = true WHERE source_type = 'resource_processing'`);
        await assert.rejects(approvePersistedAdInsertionPlan(confirmation, database), { statusCode: 409 });
        await assertOutputs(false);
        const stored = await getPersistedAdInsertionPlan(created.insertionPlanId, database);
        assert.equal(stored.state, 'WAITING_APPROVAL');
        assert.equal(stored.outputAssetSetId, null);
        assert.equal((await database.query(`SELECT id FROM resource_asset_sets WHERE kind = 'BRANDED'`)).rowCount, 0);
        assert.equal((await database.query('SELECT id FROM resource_asset_sets WHERE is_current')).rows[0].id, fixture.cleanId);
        await database.query(`UPDATE transfer_tasks SET cancel_requested = false WHERE source_type = 'resource_processing'`);
        await database.query(`UPDATE resource_asset_sets SET status = 'RETIRED' WHERE id = $1`, [fixture.originalId]);
        await assert.rejects(approvePersistedAdInsertionPlan(confirmation, database), { statusCode: 409 });
    });
});

test('two plans cannot advance the same parent and replacements require the exact asset IDs', async () => {
    await withScratchDatabase(async database => {
        const fixture = await createFixture(database);
        const first = await createPersistedAdInsertionPlan(request(fixture, 'first'), database);
        const other = await createPersistedAdInsertionPlan(request(fixture, 'other'), database);
        const base = await approvePersistedAdInsertionPlan({ planId: first.insertionPlanId, planVersion: first.planVersion }, database);
        await assert.rejects(approvePersistedAdInsertionPlan({ planId: other.insertionPlanId, planVersion: other.planVersion }, database),
            { statusCode: 409 });
        const replacement = await createPersistedAdInsertionPlan({ ...request(fixture, 'replace'),
            assetSetId: base.outputAssetSetId, conflictPolicy: 'REPLACE' }, database);
        const confirmation = { planId: replacement.insertionPlanId, planVersion: replacement.planVersion };
        assert.equal(replacement.result.replacedAssetIds.length, 1);
        await assert.rejects(approvePersistedAdInsertionPlan(confirmation, database), { statusCode: 409 });
        await assert.rejects(approvePersistedAdInsertionPlan({ ...confirmation, confirmedReplacementAssetIds: [fixture.originalId] }, database),
            { statusCode: 409 });
        const replaced = await approvePersistedAdInsertionPlan({ ...confirmation,
            confirmedReplacementAssetIds: replacement.result.replacedAssetIds }, database);
        assert.equal(replaced.outputVersion, 4);
        assert.deepEqual(replaced.manifest, base.manifest);
    });
});
