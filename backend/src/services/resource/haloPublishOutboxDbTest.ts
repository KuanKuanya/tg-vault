import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import type pg from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import {
    createHaloPublishEvent, haloPublishReceipt, listHaloPublishOutbox, processOneHaloPublishEvent, retryHaloPublishEvent,
    type HaloPublishPayload, type HaloPublishResult, type HaloPublisher,
} from './haloPublishOutbox.js';
import { startHaloPublishWorker } from './haloPublishWorker.js';

const fingerprint = `sha256:${'a'.repeat(64)}`;

async function createPublishableCandidate(database: pg.Pool, providerShareId = 'share-1') {
    const sourceId = (await database.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', 'Halo outbox test') RETURNING id`)).rows[0].id as string;
    const candidateId = (await database.query(`INSERT INTO resource_candidates
        (source_id, external_key, title, description, resource_type, tags, normalized_data, status)
        VALUES ($1, 'outbox-fixture', 'Outbox fixture', 'Description', 'software', '["tool"]', '{"edition":"community"}', 'approved') RETURNING id`, [sourceId])).rows[0].id as string;
    const accountId = (await database.query(`INSERT INTO storage_accounts (type, name, config)
        VALUES ('baidu', 'outbox fixture', '{}'::jsonb) RETURNING id`)).rows[0].id as string;
    const taskId = `resource-distribution:${randomBytes(5).toString('hex')}`;
    await database.query(`INSERT INTO transfer_tasks (source_type, id, kind, title, status)
        VALUES ('resource_distribution', $1, 'resource', 'Fixture', 'completed')`, [taskId]);
    const setId = (await database.query(`INSERT INTO resource_asset_sets
        (candidate_id, kind, version, content_fingerprint, status, is_current)
        VALUES ($1, 'ORIGINAL', 1, $2, 'BUILDING', false) RETURNING id`, [candidateId, fingerprint])).rows[0].id as string;
    await database.query(`INSERT INTO resource_assets (asset_set_id, relative_path, file_name, size_bytes, sha256)
        VALUES ($1, 'fixture.txt', 'fixture.txt', 3, $2)`, [setId, 'b'.repeat(64)]);
    await database.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [setId]);
    const planId = (await database.query(`INSERT INTO resource_distribution_plans
        (candidate_id, asset_set_id, idempotency_key, state)
        VALUES ($1, $2, $3, 'READY_FOR_REVIEW') RETURNING id`, [candidateId, setId, randomBytes(8).toString('hex')])).rows[0].id as string;
    const targetId = (await database.query(`INSERT INTO resource_distribution_targets
        (plan_id, provider, storage_account_id, target_folder, transfer_mode, transfer_task_id,
         state, provider_item_id, verified_at, content_fingerprint, file_count, total_size_bytes)
        VALUES ($1, 'baidu', $2, '/fixture', 'REMOTE_COPY', $3, 'READY', 'file-1', now(), $4, 1, 3) RETURNING id`,
    [planId, accountId, taskId, fingerprint])).rows[0].id as string;
    const shareId = (await database.query(`INSERT INTO resource_share_links
        (target_id, provider, share_id, share_url, extraction_code, share_revision, state, last_checked_at)
        VALUES ($1, 'baidu', $2, $3, 'code1', 'rev1', 'READY', now()) RETURNING id`,
    [targetId, providerShareId, `https://pan.example/s/${providerShareId}`])).rows[0].id as string;
    return { candidateId, setId, shareId, planId, accountId };
}

test('outbox snapshots approved candidate, ready set and healthy sources idempotently', async () => {
    await withScratchDatabase(async database => {
        const { candidateId, shareId } = await createPublishableCandidate(database);
        const first = await createHaloPublishEvent(candidateId, database);
        const repeated = await createHaloPublishEvent(candidateId, database);
        assert.equal(first.id, repeated.id);
        assert.equal(first.idempotency_key, repeated.idempotency_key);
        const payload = first.payload as HaloPublishPayload;
        assert.match(payload.candidateVersion, /^sha256:[0-9a-f]{64}$/);
        assert.equal(payload.assetSetVersion, 1);
        assert.ok(!('normalizedData' in payload.resource));
        const receipt = haloPublishReceipt(first);
        assert.equal(receipt.id, first.id);
        for (const field of ['payload', 'lease_token', 'lease_expires_at', 'result']) assert.ok(!(field in receipt));
        assert.deepEqual(payload.sources.map(source => [source.provider, source.shareId, source.fileId, source.healthStatus]), [
            ['baidu', 'share-1', 'file-1', 'READY'],
        ]);
        await assert.rejects(database.query(`UPDATE resource_halo_publish_outbox SET payload = '{}'::jsonb WHERE id = $1`, [first.id]), /snapshots are immutable/);

        await database.query(`UPDATE resource_share_links SET share_revision = 'rev2', share_url = 'https://pan.example/s/share-2'
            WHERE id = $1`, [shareId]);
        const changed = await createHaloPublishEvent(candidateId, database);
        assert.notEqual(changed.id, first.id);
        assert.notEqual(changed.source_revision, first.source_revision);
        assert.equal((await database.query('SELECT state FROM resource_halo_publish_outbox WHERE id = $1', [first.id])).rows[0].state, 'superseded');
        assert.equal((first.payload as HaloPublishPayload).sources[0].shareUrl, 'https://pan.example/s/share-1');
    });
});

test('Halo identity distinguishes identical source-local keys and remains stable on candidate changes', async () => {
    await withScratchDatabase(async database => {
        const first = await createPublishableCandidate(database);
        const second = await createPublishableCandidate(database, 'share-other');
        const original = await createHaloPublishEvent(first.candidateId.toUpperCase(), database);
        const sibling = await createHaloPublishEvent(second.candidateId, database);
        assert.equal((original.payload as HaloPublishPayload).externalKey, `tg-vault:candidate:${first.candidateId}`);
        assert.equal((sibling.payload as HaloPublishPayload).externalKey, `tg-vault:candidate:${second.candidateId}`);
        await database.query(`UPDATE resource_candidates SET title = 'New title', external_key = 'renamed' WHERE id = $1`, [first.candidateId]);
        const revision = await createHaloPublishEvent(first.candidateId, database);
        assert.equal((revision.payload as HaloPublishPayload).externalKey, (original.payload as HaloPublishPayload).externalKey);
        assert.notEqual(revision.idempotency_key, original.idempotency_key);
    });
});

test('an undelivered snapshot with a legacy source-local identity is superseded before publishing', async () => {
    await withScratchDatabase(async database => {
        const { candidateId, setId } = await createPublishableCandidate(database);
        const { rows: [legacy] } = await database.query(`INSERT INTO resource_halo_publish_outbox
            (candidate_id, candidate_version, asset_set_id, asset_set_version, source_revision, idempotency_key, payload)
            VALUES ($1, $2, $3, 1, $2, 'legacy-key', '{"externalKey":"outbox-fixture"}') RETURNING id`,
        [candidateId, fingerprint, setId]);
        const publisher: HaloPublisher = { async publish() { assert.fail('legacy identity must not reach Halo'); } };
        assert.equal(await processOneHaloPublishEvent(publisher, { db: database }), 'empty');
        const { rows: [row] } = await database.query('SELECT state FROM resource_halo_publish_outbox WHERE id = $1', [legacy.id]);
        assert.equal(row.state, 'superseded');
    });
});

test('fake Halo publisher retries with the same idempotency key and records success', async () => {
    await withScratchDatabase(async database => {
        const { candidateId } = await createPublishableCandidate(database);
        const event = await createHaloPublishEvent(candidateId, database);
        const calls: Array<{ payload: HaloPublishPayload; key: string }> = [];
        const publisher: HaloPublisher = {
            async publish(payload: HaloPublishPayload, key: string): Promise<HaloPublishResult> {
                calls.push({ payload, key });
                if (calls.length === 1) throw Object.assign(new Error('transient test failure'), { code: 'HALO_UNAVAILABLE' });
                return { resourceName: 'resource-fixture', articleName: 'article-fixture', acceptedCandidateVersion: payload.candidateVersion };
            },
        };
        assert.equal(await processOneHaloPublishEvent(publisher, { db: database, retryBaseMs: 0 }), 'retrying');
        assert.equal(await processOneHaloPublishEvent(publisher, { db: database, retryBaseMs: 0 }), 'succeeded');
        assert.equal(calls.length, 2);
        assert.equal(calls[0].key, calls[1].key);
        assert.deepEqual(calls[0].payload, calls[1].payload);
        assert.ok(!('normalizedData' in calls[0].payload.resource));
        const row = (await database.query('SELECT state, attempts, result, lease_token FROM resource_halo_publish_outbox WHERE id = $1', [event.id])).rows[0];
        assert.equal(row.state, 'succeeded');
        assert.equal(row.attempts, 2);
        assert.equal(row.lease_token, null);
        assert.equal(row.result.resourceName, 'resource-fixture');
    });
});

test('unapproved candidates and candidates without a READY current set or share cannot publish', async () => {
    await withScratchDatabase(async database => {
        const { candidateId, setId, shareId } = await createPublishableCandidate(database);
        await database.query(`UPDATE resource_candidates SET status = 'reviewing' WHERE id = $1`, [candidateId]);
        await assert.rejects(createHaloPublishEvent(candidateId, database), { statusCode: 409 });
        await database.query(`UPDATE resource_candidates SET status = 'approved' WHERE id = $1`, [candidateId]);
        await database.query(`UPDATE resource_asset_sets SET is_current = false WHERE id = $1`, [setId]);
        await assert.rejects(createHaloPublishEvent(candidateId, database), { statusCode: 409 });
        await database.query(`UPDATE resource_asset_sets SET is_current = true WHERE id = $1`, [setId]);
        await database.query(`UPDATE resource_share_links SET state = 'BROKEN' WHERE id = $1`, [shareId]);
        await assert.rejects(createHaloPublishEvent(candidateId, database), { statusCode: 409 });
        assert.equal(Number((await database.query('SELECT count(*)::int AS count FROM resource_halo_publish_outbox')).rows[0].count), 0);
    });
});

test('ALL_READY requires every target and healthy share in its own plan, independent of other plans', async () => {
    await withScratchDatabase(async database => {
        const { candidateId, setId, planId, accountId } = await createPublishableCandidate(database);
        await database.query(`UPDATE resource_distribution_plans SET publish_policy = 'ALL_READY' WHERE id = $1`, [planId]);
        await database.query(`INSERT INTO transfer_tasks (source_type, id, kind, title, status)
            VALUES ('resource_distribution', 'extra-task', 'resource', 'Extra target', 'completed')`);
        const { rows: [target] } = await database.query(`INSERT INTO resource_distribution_targets
            (plan_id, provider, storage_account_id, target_folder, transfer_mode, transfer_task_id)
            VALUES ($1, 'baidu', $2, '/second', 'REMOTE_COPY', 'extra-task') RETURNING id`, [planId, accountId]);
        await assert.rejects(createHaloPublishEvent(candidateId, database), { statusCode: 409 });
        await database.query(`UPDATE resource_distribution_targets SET state = 'READY', verified_at = now(),
            provider_item_id = 'file-2' WHERE id = $1`, [target.id]);
        await assert.rejects(createHaloPublishEvent(candidateId, database), { statusCode: 409 });
        await database.query(`INSERT INTO resource_share_links
            (target_id, provider, share_id, share_url, state, last_checked_at)
            VALUES ($1, 'baidu', 'share-2', 'https://pan.example/s/share-2', 'READY', now())`, [target.id]);
        const both = await createHaloPublishEvent(candidateId, database);
        assert.equal((both.payload as HaloPublishPayload).sources.length, 2);
        const { rows: [other] } = await database.query(`INSERT INTO resource_distribution_plans
            (candidate_id, asset_set_id, idempotency_key, state)
            VALUES ($1, $2, 'other', 'READY_FOR_REVIEW') RETURNING id`, [candidateId, setId]);
        await database.query(`UPDATE resource_distribution_targets SET plan_id = $2 WHERE id = $1`, [target.id, other.id]);
        for (const state of ['PAUSED', 'CANCELLED']) {
            await database.query('UPDATE resource_distribution_plans SET state = $2 WHERE id = $1', [other.id, state]);
            const eligible = await createHaloPublishEvent(candidateId, database);
            assert.deepEqual((eligible.payload as HaloPublishPayload).sources.map(source => source.shareId), ['share-1']);
        }
    });
});

test('claim supersedes stale approval, content and share snapshots without calling Halo', async () => {
    await withScratchDatabase(async database => {
        const { candidateId, shareId } = await createPublishableCandidate(database);
        let calls = 0;
        const publisher: HaloPublisher = { async publish() { calls++; return { resourceName: 'unexpected' }; } };
        for (const [statement, id] of [
            [`UPDATE resource_candidates SET status = 'reviewing' WHERE id = $1`, candidateId],
            [`UPDATE resource_candidates SET title = 'Updated' WHERE id = $1`, candidateId],
            [`UPDATE resource_share_links SET share_revision = 'changed' WHERE id = $1`, shareId],
            [`UPDATE resource_share_links SET state = 'BROKEN' WHERE id = $1`, shareId],
        ]) {
            const event = await createHaloPublishEvent(candidateId, database);
            assert.equal(event.state, 'pending');
            await database.query(statement, [id]);
            assert.equal(await processOneHaloPublishEvent(publisher, { db: database }), 'empty');
            const { rows: [row] } = await database.query(`SELECT state FROM resource_halo_publish_outbox WHERE id = $1`, [event.id]);
            assert.equal(row.state, 'superseded');
            await database.query(`UPDATE resource_candidates SET status = 'approved' WHERE id = $1`, [candidateId]);
        }
        assert.equal(calls, 0);
    });
});

test('manual retry checks the current snapshot and serializes simultaneous requests', async () => {
    await withScratchDatabase(async database => {
        const { candidateId, shareId } = await createPublishableCandidate(database);
        const events = await Promise.all(Array.from({ length: 4 }, () => createHaloPublishEvent(candidateId, database)));
        const [event] = events;
        assert.ok(events.every(item => item.id === event.id));
        const reject: HaloPublisher = { async publish() { throw Object.assign(new Error(), { retryable: false }); } };
        assert.equal(await processOneHaloPublishEvent(reject, { db: database }), 'dead');
        const retries = await Promise.allSettled([retryHaloPublishEvent(event.id, database), retryHaloPublishEvent(event.id, database)]);
        const fulfilled = retries.filter(result => result.status === 'fulfilled');
        assert.equal(fulfilled.length, 1);
        assert.equal(fulfilled[0].value.state, 'pending');
        assert.equal(fulfilled[0].value.attempts, 0);
        assert.equal(fulfilled[0].value.last_error_code, null);
        assert.equal(retries.find(result => result.status === 'rejected')?.reason.code, 'NOT_RETRYABLE');
        const transient: HaloPublisher = { async publish() { throw new Error(); } };
        assert.equal(await processOneHaloPublishEvent(transient, { db: database }), 'retrying');
        assert.equal((await retryHaloPublishEvent(event.id, database)).idempotency_key, event.idempotency_key);
        assert.equal(await processOneHaloPublishEvent(reject, { db: database }), 'dead');
        await database.query(`UPDATE resource_share_links SET state = 'BROKEN' WHERE id = $1`, [shareId]);
        await assert.rejects(retryHaloPublishEvent(event.id, database), { code: 'STALE_EVENT', statusCode: 409 });
        await assert.rejects(retryHaloPublishEvent('invalid', database), { statusCode: 400 });
        await assert.rejects(listHaloPublishOutbox({ state: ['pending'], limit: 1, offset: 0 }, database), { statusCode: 400 });
    });
});

test('worker drains in-flight requests and an older receipt cannot hide the latest pending version', async () => {
    await withScratchDatabase(async database => {
        const { candidateId } = await createPublishableCandidate(database);
        const original = await createHaloPublishEvent(candidateId, database);
        const started = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const worker = startHaloPublishWorker({ async publish() {
            started.resolve();
            await release.promise;
            return { resourceName: 'first' };
        } }, database);
        try {
            const deadline = AbortSignal.timeout(10_000);
            deadline.addEventListener('abort', () => started.reject(new Error('Worker did not claim the event')), { once: true });
            await started.promise;
            await database.query(`UPDATE resource_candidates SET title = 'Second' WHERE id = $1`, [candidateId]);
            const current = await createHaloPublishEvent(candidateId, database);
            const publisher = { async publish() { return { resourceName: 'second' }; } };
            assert.equal(await processOneHaloPublishEvent(publisher, { db: database }), 'empty');
            const stopped = worker.stop();
            release.resolve();
            await stopped;
            const filters = { candidateIds: [candidateId], limit: 100, offset: 0 };
            const receipts = await listHaloPublishOutbox(filters, database);
            assert.deepEqual(receipts, [haloPublishReceipt(current)]);
            await assert.rejects(retryHaloPublishEvent(original.id, database), { code: 'NOT_RETRYABLE' });
            assert.equal(await processOneHaloPublishEvent(publisher, { db: database }), 'succeeded');
            assert.equal((await listHaloPublishOutbox(filters, database))[0].state, 'succeeded');
        } finally {
            release.resolve();
            await worker.stop();
        }
    });
});

test('expired leases cannot settle a success or failure and are reclaimable under the original key', async () => {
    await withScratchDatabase(async database => {
        const { candidateId } = await createPublishableCandidate(database);
        const event = await createHaloPublishEvent(candidateId, database);
        for (const fail of [false, true]) {
            const publisher: HaloPublisher = {
                async publish() {
                    await database.query(`UPDATE resource_halo_publish_outbox SET lease_expires_at = now() - interval '1 second'
                        WHERE id = $1`, [event.id]);
                    if (fail) throw Object.assign(new Error('rejected'), { retryable: false });
                    return { resourceName: 'late' };
                },
            };
            assert.equal(await processOneHaloPublishEvent(publisher, { db: database }), 'lease_lost');
            const { rows: [row] } = await database.query(`SELECT state, result, last_error_code FROM resource_halo_publish_outbox
                WHERE id = $1`, [event.id]);
            assert.deepEqual(row, { state: 'processing', result: null, last_error_code: null });
        }
        assert.equal(await processOneHaloPublishEvent({ async publish(_payload, key) {
            assert.equal(key, event.idempotency_key);
            return { resourceName: 'current' };
        } }, { db: database }), 'succeeded');
    });
});
