import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool } from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import { createResourceCandidate, reviewResourceCandidate } from './resourceService.js';

async function sampleInput(database: Pool) {
    const source = await database.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', 'Reimport') RETURNING id`);
    return {
        sourceId: String(source.rows[0].id), externalKey: 'item-1', title: 'Original', coverUrl: '/cover.webp',
        normalizedData: { sources: [{ url: 'https://example.test/first', kind: 'test' }] },
        rawContent: {
            contentType: 'telegram_message', body: 'Source text', capturedAt: '2026-12-01T00:00:00Z',
            payload: { telegram: { messageId: 1, views: 4, comments: 2, forwards: 1, capturedAt: '2026-12-01' } },
        },
    };
}

async function seedOutputs(database: Pool, candidateId: string) {
    const fingerprint = `sha256:${'a'.repeat(64)}`;
    const assetSet = await database.query(`INSERT INTO resource_asset_sets (candidate_id, kind, version, content_fingerprint)
        VALUES ($1, 'ORIGINAL', 1, $2) RETURNING id`, [candidateId, fingerprint]);
    const assetSetId = assetSet.rows[0].id;
    await database.query(`INSERT INTO resource_assets (asset_set_id, relative_path, file_name, size_bytes, sha256)
        VALUES ($1, 'sample', 'sample', 1, repeat('a', 64))`, [assetSetId]);
    await database.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [assetSetId]);
    await database.query(`INSERT INTO resource_halo_publish_outbox
        (candidate_id, candidate_version, asset_set_id, asset_set_version, source_revision, idempotency_key, payload, state, finished_at)
        SELECT $1, $2, $3, 1, $2, state, '{}', state, CASE WHEN state = 'succeeded' THEN now() END
        FROM unnest(ARRAY['pending', 'failed', 'succeeded']) AS events(state)`, [candidateId, fingerprint, assetSetId]);
}

async function assertOutputsInvalidated(database: Pool) {
    const assets = await database.query('SELECT status, is_current FROM resource_asset_sets');
    assert.deepEqual(assets.rows, [{ status: 'READY', is_current: false }]);
    const events = await database.query('SELECT idempotency_key, state FROM resource_halo_publish_outbox ORDER BY idempotency_key');
    assert.deepEqual(events.rows, [
        { idempotency_key: 'failed', state: 'superseded' },
        { idempotency_key: 'pending', state: 'superseded' },
        { idempotency_key: 'succeeded', state: 'succeeded' },
    ]);
}

test('concurrent replays preserve manual review and current assets; a changed source invalidates them once', async () => {
    await withScratchDatabase(async database => {
        const input = await sampleInput(database);
        const created = await Promise.all(Array.from({ length: 12 }, () => createResourceCandidate(input, database)));
        assert.equal(created.filter(result => result.inserted).length, 1);
        assert.equal(created.filter(result => result.idempotent).length, 11);
        assert.equal(new Set(created.map(result => result.candidate.id)).size, 1);
        assert.equal(new Set(created.map(result => result.candidate.reviewVersion)).size, 1);
        const candidateId = String(created[0].candidate.id);
        const reviewed = await reviewResourceCandidate(candidateId, {
            status: 'approved', title: 'Manually corrected', normalizedData: { edited: true },
            expectedReviewVersion: String(created[0].candidate.reviewVersion),
        }, database);
        assert.notEqual(reviewed.reviewVersion, created[0].candidate.reviewVersion);
        await seedOutputs(database, candidateId);
        const replay = await createResourceCandidate({
            ...input, normalizedData: { sources: [{ kind: 'test', url: 'https://example.test/first' }] },
            rawContent: {
                ...input.rawContent, capturedAt: '2026-12-02T00:00:00Z',
                payload: { telegram: { capturedAt: '2026-12-02', views: 43, messageId: 1, comments: 5, forwards: 12 } },
            },
        }, database);
        assert.equal(replay.inserted, false);
        assert.equal(replay.idempotent, true);
        assert.equal(replay.candidate.reviewVersion, reviewed.reviewVersion);
        assert.equal(replay.candidate.status, 'approved');
        assert.equal(replay.candidate.title, 'Manually corrected');
        assert.deepEqual(replay.candidate.normalizedData, { edited: true });
        assert.deepEqual(replay.candidate.reviewedAt, reviewed.reviewedAt);
        assert.deepEqual(replay.candidate.updatedAt, reviewed.updatedAt);
        assert.equal((await database.query('SELECT id FROM resource_asset_sets WHERE is_current')).rowCount, 1);
        assert.equal((await database.query(`SELECT id FROM resource_halo_publish_outbox WHERE state = 'superseded'`)).rowCount, 0);
        const changed = { ...input, normalizedData: { sources: [{ kind: 'test', url: 'https://example.test/second' }] } };
        const results = await Promise.all(Array.from({ length: 3 }, () => createResourceCandidate(changed, database)));
        assert.equal(results.filter(result => !result.idempotent).length, 1);
        for (const result of results) {
            assert.equal(result.inserted, false);
            assert.equal(result.candidate.status, 'reviewing');
            assert.equal(result.candidate.reviewedAt, null);
            assert.equal(result.candidate.title, 'Original');
            assert.deepEqual(result.candidate.normalizedData, changed.normalizedData);
        }
        await assertOutputsInvalidated(database);
        await assert.rejects(reviewResourceCandidate(candidateId, {
            status: 'approved', expectedReviewVersion: String(reviewed.reviewVersion),
        }, database), { statusCode: 409 });
        const freshReview = await reviewResourceCandidate(candidateId, {
            status: 'approved', expectedReviewVersion: String(results[0].candidate.reviewVersion),
        }, database);
        assert.equal(freshReview.status, 'approved');
        const history = await database.query(`SELECT from_status, to_status FROM resource_reviews WHERE action = 'source_changed'`);
        assert.deepEqual(history.rows, [{ from_status: 'approved', to_status: 'reviewing' }]);
    });
});

test('editing approved metadata supersedes unsent snapshots without discarding the approved file', async () => {
    await withScratchDatabase(async database => {
        const input = await sampleInput(database);
        const { candidate } = await createResourceCandidate(input, database);
        const candidateId = String(candidate.id);
        await reviewResourceCandidate(candidateId, { status: 'approved' }, database);
        await seedOutputs(database, candidateId);
        await reviewResourceCandidate(candidateId, { status: 'approved', title: input.title }, database);
        assert.equal((await database.query(`SELECT id FROM resource_halo_publish_outbox WHERE state = 'pending'`)).rowCount, 1);
        await reviewResourceCandidate(candidateId, { status: 'approved', title: 'Corrected' }, database);
        assert.equal((await database.query(`SELECT id FROM resource_halo_publish_outbox WHERE state = 'superseded'`)).rowCount, 2);
        assert.equal((await database.query(`SELECT id FROM resource_asset_sets WHERE is_current`)).rowCount, 1);
    });
});

test('missing legacy fingerprints, raw edits, title edits and removed covers require fresh review', async () => {
    await withScratchDatabase(async database => {
        const input = await sampleInput(database);
        const legacy = await database.query(`INSERT INTO resource_candidates (source_id, external_key, title, status)
            VALUES ($1, $2, $3, 'approved') RETURNING id`, [input.sourceId, input.externalKey, input.title]);
        const candidateId = legacy.rows[0].id;
        const updated = { ...input, rawContent: { ...input.rawContent, body: 'New text' } };
        const renamed = { ...updated, title: 'Renamed' };
        for (const revision of [input, updated, renamed, { ...renamed, coverUrl: null }]) {
            const { candidate } = await createResourceCandidate(revision, database);
            assert.equal(candidate.status, 'reviewing');
            assert.equal(candidate.reviewedAt, null);
            assert.equal(candidate.coverUrl, revision.coverUrl);
            await reviewResourceCandidate(candidateId, { status: 'approved' }, database);
            assert.equal((await createResourceCandidate(revision, database)).candidate.status, 'approved');
        }
    });
});

test('busy current assets roll back the whole reimport; manual revocation invalidates unpublished work', async () => {
    await withScratchDatabase(async database => {
        const input = await sampleInput(database);
        const { candidate } = await createResourceCandidate(input, database);
        const candidateId = String(candidate.id);
        await reviewResourceCandidate(candidateId, { status: 'approved' }, database);
        await seedOutputs(database, candidateId);
        const competing = await database.connect();
        try {
            await competing.query('BEGIN');
            await competing.query('SELECT id FROM resource_asset_sets WHERE is_current FOR UPDATE');
            const edited = { ...input, rawContent: { ...input.rawContent, body: 'Competing edit' } };
            await assert.rejects(createResourceCandidate(edited, database), { statusCode: 409 });
        } finally {
            await competing.query('ROLLBACK');
            competing.release();
        }
        const saved = await database.query(`SELECT status, body FROM resource_candidates candidate
            JOIN resource_raw_contents raw ON raw.id = candidate.raw_content_id WHERE candidate.id = $1`, [candidateId]);
        assert.deepEqual(saved.rows, [{ status: 'approved', body: 'Source text' }]);
        await reviewResourceCandidate(candidateId, { status: 'reviewing' }, database);
        await assertOutputsInvalidated(database);
    }, { lockTimeoutMs: 2_000 });
});
