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
import { runNextCloudShare } from './ownShareWorker.js';
import { DriveError, type CloudDrive, type OwnShare } from '../pan/cloudSave.js';
import { createServer, type RequestListener } from 'node:http';
import { once } from 'node:events';
import { publicHaloConfig, readHaloConfig, saveHaloConfig } from './haloSyncSettings.js';

const fingerprint = `sha256:${'a'.repeat(64)}`;

async function createPublishableCandidate(database: pg.Pool, providerShareId = 'share-1') {
    const sourceId = (await database.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', 'Halo outbox test') RETURNING id`)).rows[0].id as string;
    const candidateId = (await database.query(`INSERT INTO resource_candidates
        (source_id, external_key, title, description, resource_type, tags, normalized_data, status)
        VALUES ($1, 'outbox-fixture', 'Outbox fixture', 'Description', 'software', '["tool"]', '{"edition":"community"}', 'approved') RETURNING id`, [sourceId])).rows[0].id as string;
    // 存储账号 (type, name) 唯一：夹具按调用次数取唯一名称。
    const accountId = (await database.query(`INSERT INTO storage_accounts (type, name, config, is_active)
        VALUES ('baidu', $1, '{}'::jsonb, true) RETURNING id`,
    [`outbox fixture ${randomBytes(4).toString('hex')}`])).rows[0].id as string;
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

async function createCloudShareCandidate(database: pg.Pool) {
    const sourceId = (await database.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', 'Halo cloud share test') RETURNING id`)).rows[0].id as string;
    const candidateId = (await database.query(`INSERT INTO resource_candidates
        (source_id, external_key, title, description, resource_type, tags, normalized_data, status)
        VALUES ($1, 'cloud-share-fixture', 'Cloud share fixture', 'Description', 'movie', '["film"]', '{}', 'approved') RETURNING id`, [sourceId])).rows[0].id as string;
    return { candidateId };
}

async function insertReadyCloudShare(database: pg.Pool, candidateId: string, provider: 'quark' | 'baidu', key: string) {
    const url = provider === 'baidu' ? `https://pan.baidu.com/s/${key}` : `https://pan.quark.cn/s/${key}`;
    await database.query(`INSERT INTO resource_cloud_shares
        (candidate_id, provider, account_label, folder, task_id, state, share_id, share_url, extraction_code, verified_at)
        VALUES ($1, $2, $3, $4, $5, 'ready', $6, $7, NULL, now())`,
    [candidateId, provider, `${provider}-main`, '/TG Vault/fixture', `task-${provider}`, provider === 'quark' ? 'sid-1' : null, url]);
}

test('Halo outbox snapshots ready own cloud shares without an asset set and supersedes the older snapshot', async () => {
    await withScratchDatabase(async database => {
        const { candidateId } = await createCloudShareCandidate(database);
        await assert.rejects(createHaloPublishEvent(candidateId, database), { statusCode: 409, code: 'NO_HEALTHY_SHARE' });
        await insertReadyCloudShare(database, candidateId, 'quark', 'abcdef123456');
        const first = await createHaloPublishEvent(candidateId, database);
        assert.equal(first.asset_set_id, null);
        assert.equal(first.asset_set_version, 1);
        const payload = first.payload as HaloPublishPayload;
        assert.deepEqual(payload.sources.map(source => [source.provider, source.shareUrl, source.healthStatus]), [
            ['quark', 'https://pan.quark.cn/s/abcdef123456', 'READY'],
        ]);
        assert.equal((await createHaloPublishEvent(candidateId, database)).id, first.id);

        await insertReadyCloudShare(database, candidateId, 'baidu', '1BaiduKey');
        const dual = await createHaloPublishEvent(candidateId, database);
        assert.notEqual(dual.id, first.id);
        assert.equal(dual.asset_set_id, null);
        assert.deepEqual((dual.payload as HaloPublishPayload).sources.map(source => [source.provider, source.shareUrl]), [
            ['baidu', 'https://pan.baidu.com/s/1BaiduKey'],
            ['quark', 'https://pan.quark.cn/s/abcdef123456'],
        ]);
        assert.equal((await database.query('SELECT state FROM resource_halo_publish_outbox WHERE id = $1', [first.id])).rows[0].state, 'superseded');
        const claimed = await processOneHaloPublishEvent({
            async publish(eventPayload, key) {
                assert.equal(key, dual.idempotency_key);
                return { resourceName: 'resource-cloud', articleName: 'resource-article-cloud' };
            },
        }, { db: database });
        assert.equal(claimed, 'succeeded');
    });
});

test('own cloud share worker creates and verifies links once without retrying failures or unknown outcomes', async () => {
    await withScratchDatabase(async database => {
        const first = await createCloudShareCandidate(database);
        await database.query(`INSERT INTO resource_cloud_shares (candidate_id, provider, account_label, folder, task_id)
            VALUES ($1, 'quark', 'quark-main', '/TG Vault/first', 'task-1')`, [first.candidateId]);
        let creates = 0;
        let verifies = 0;
        const queued: OwnShare[] = [];
        const drive: CloudDrive = {
            label: 'quark-main',
            async inspect() { throw new Error('unused'); },
            async save() { throw new Error('unused'); },
            async verify() { return false; },
            async createOwnShare() {
                creates++;
                return { provider: 'quark', url: 'https://pan.quark.cn/s/share123', shareId: 'sid-1', extractionCode: null };
            },
            async verifyOwnShare(share) {
                verifies++;
                queued.push(share);
            },
        };
        await runNextCloudShare(database, { quark: drive });
        await runNextCloudShare(database, { quark: drive });
        const row = (await database.query(`SELECT state, share_url, share_id, verified_at, share_revision, attempts
            FROM resource_cloud_shares WHERE candidate_id = $1`, [first.candidateId])).rows[0];
        assert.equal(row.state, 'ready');
        assert.equal(row.share_url, 'https://pan.quark.cn/s/share123');
        assert.equal(row.share_id, 'sid-1');
        assert.ok(row.verified_at);
        assert.ok(row.share_revision);
        assert.equal(creates, 1);
        assert.equal(verifies, 1);
        assert.equal(queued.length, 1);
        assert.equal(Number((await database.query('SELECT count(*)::int AS count FROM resource_halo_publish_outbox')).rows[0].count), 0);

        for (const [code, expectedState] of [['share_create', 'failed'], ['share_create_unknown', 'unknown']] as const) {
            const next = await createCloudShareCandidate(database);
            await database.query(`INSERT INTO resource_cloud_shares (candidate_id, provider, account_label, folder, task_id)
                VALUES ($1, 'baidu', 'baidu-main', '/TG Vault/failing', 'task-fail')`, [next.candidateId]);
            let attempts = 0;
            const failing: CloudDrive = {
                label: 'baidu-main',
                async inspect() { throw new Error('unused'); },
                async save() { throw new Error('unused'); },
                async verify() { return false; },
                async createOwnShare() { attempts++; throw new DriveError(code, 'rejected'); },
                async verifyOwnShare() { throw new Error('unused'); },
            };
            await runNextCloudShare(database, { baidu: failing });
            await runNextCloudShare(database, { baidu: failing });
            const failed = (await database.query(`SELECT state, last_error_code, share_url FROM resource_cloud_shares
                WHERE candidate_id = $1`, [next.candidateId])).rows[0];
            assert.equal(failed.state, expectedState);
            assert.equal(failed.last_error_code, code);
            assert.equal(failed.share_url, null);
            assert.equal(attempts, 1);
        }

        const stale = await createCloudShareCandidate(database);
        await database.query(`INSERT INTO resource_cloud_shares
            (candidate_id, provider, account_label, folder, task_id, state, lease_token, lease_expires_at)
            VALUES ($1, 'quark', 'quark-main', '/TG Vault/stale', 'task-stale', 'creating', gen_random_uuid(), now() - interval '1 minute')`,
        [stale.candidateId]);
        await runNextCloudShare(database, {});
        const recovered = (await database.query(`SELECT state, last_error_code FROM resource_cloud_shares
            WHERE candidate_id = $1`, [stale.candidateId])).rows[0];
        assert.deepEqual(recovered, { state: 'unknown', last_error_code: 'receipt' });
    });
});

async function withHaloServer(listener: RequestListener, run: (origin: string) => Promise<void>) {
    const server = createServer(listener);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
        const address = server.address();
        assert.ok(address && typeof address === 'object');
        await run(`http://127.0.0.1:${address.port}`);
    } finally {
        server.close();
        server.closeAllConnections();
        await once(server, 'close');
    }
}

test('Halo settings encrypt credentials, initialize the plugin Secret and ConfigMap, and verify import', async () => {
    process.env.STORAGE_CREDENTIALS_SECRET ||= 'halo-test-storage-secret-0123456789abcdef0123456789abcdef';
    process.env.SESSION_SECRET ||= 'halo-test-session-secret-0123456789abcdef0123456789abcdef';
    await withScratchDatabase(async database => {
        const calls: string[] = [];
        let secret: Record<string, unknown> | null = null;
        let configMap: Record<string, unknown> | null = null;
        let probeStatus = 400;
        const storedToken = () => {
            const stringData = secret?.stringData as Record<string, unknown> | undefined;
            const data = secret?.data as Record<string, unknown> | undefined;
            if (typeof stringData?.token === 'string') return stringData.token;
            return typeof data?.token === 'string' ? Buffer.from(data.token, 'base64').toString('utf8') : '';
        };
        await withHaloServer(async (request, response) => {
            const chunks: Buffer[] = [];
            for await (const chunk of request) chunks.push(Buffer.from(chunk));
            const body = Buffer.concat(chunks).toString('utf8');
            const url = request.url ?? '';
            calls.push(`${request.method} ${url}`);
            if (url === '/apis/api.console.halo.run/v1alpha1/users/-') {
                if (request.headers.authorization !== 'Bearer halo-admin-pat') {
                    response.writeHead(401).end();
                    return;
                }
                response.writeHead(200, { 'Content-Type': 'application/json' });
                response.end(JSON.stringify({ user: { metadata: { name: 'admin' } } }));
                return;
            }
            const json = (status: number, value?: unknown) => {
                response.writeHead(status, { 'Content-Type': 'application/json' });
                response.end(value === undefined ? undefined : JSON.stringify(value));
            };
            if (url === '/api/v1alpha1/secrets/resource-download-import-credential') {
                if (request.method === 'GET') {
                    if (!secret) response.writeHead(404).end();
                    else json(200, secret);
                    return;
                }
                if (request.method === 'PUT') {
                    secret = JSON.parse(body);
                    json(200, secret);
                    return;
                }
            }
            if (url === '/api/v1alpha1/secrets' && request.method === 'POST') {
                secret = JSON.parse(body);
                json(201, secret);
                return;
            }
            if (url === '/api/v1alpha1/configmaps/resource-download-config') {
                if (request.method === 'GET') {
                    if (!configMap) response.writeHead(404).end();
                    else json(200, configMap);
                    return;
                }
                if (request.method === 'PUT') {
                    configMap = JSON.parse(body);
                    json(200, configMap);
                    return;
                }
            }
            if (url === '/api/v1alpha1/configmaps' && request.method === 'POST') {
                configMap = JSON.parse(body);
                json(201, configMap);
                return;
            }
            if (url === '/apis/api.resource.halo.run/v1alpha1/resources/import' && request.method === 'POST') {
                if (request.headers['x-resource-download-import-token'] !== storedToken()) response.writeHead(401).end();
                else json(probeStatus, { message: 'fixture' });
                return;
            }
            response.writeHead(500).end();
        }, async origin => {
            const saved = await saveHaloConfig({
                origin, platformToken: 'halo-admin-pat', enabled: true, autoArticle: true,
            }, database);
            assert.equal(saved.importToken.length, 64);
            assert.notEqual(saved.platformToken, saved.importToken);
            assert.equal((secret?.stringData as Record<string, unknown> | undefined)?.token, saved.importToken);
            assert.equal((secret?.data as Record<string, unknown> | undefined)?.token,
                Buffer.from(saved.importToken, 'utf8').toString('base64'));
            assert.equal((configMap?.data as Record<string, unknown> | undefined)?.import,
                '{"credentialSecretName":"resource-download-import-credential"}');
            assert.deepEqual(calls.slice(0, 6), [
                'GET /apis/api.console.halo.run/v1alpha1/users/-',
                'GET /api/v1alpha1/secrets/resource-download-import-credential',
                'POST /api/v1alpha1/secrets',
                'GET /api/v1alpha1/configmaps/resource-download-config',
                'POST /api/v1alpha1/configmaps',
                'POST /apis/api.resource.halo.run/v1alpha1/resources/import',
            ]);
            const stored = (await database.query(`SELECT value FROM system_settings WHERE key = 'halo_sync_config'`)).rows[0].value as string;
            assert.ok(stored.startsWith('enc:v1:'));
            assert.ok(!stored.includes('halo-admin-pat'));
            assert.ok(!stored.includes(saved.importToken));
            const config = await readHaloConfig(database);
            assert.deepEqual(config, saved);
            const publicView = JSON.stringify(publicHaloConfig(config));
            assert.ok(!publicView.includes('halo-admin-pat'));
            assert.ok(!publicView.includes(saved.importToken));
            assert.equal(publicHaloConfig(config).hasPlatformToken, true);

            calls.length = 0;
            const updated = await saveHaloConfig({ origin, enabled: true, autoArticle: false }, database);
            assert.equal(updated.platformToken, 'halo-admin-pat');
            assert.equal(updated.importToken, saved.importToken);
            assert.equal(updated.autoArticle, false);
            assert.deepEqual(calls.slice(0, 6), [
                'GET /apis/api.console.halo.run/v1alpha1/users/-',
                'GET /api/v1alpha1/secrets/resource-download-import-credential',
                'PUT /api/v1alpha1/secrets/resource-download-import-credential',
                'GET /api/v1alpha1/configmaps/resource-download-config',
                'PUT /api/v1alpha1/configmaps/resource-download-config',
                'POST /apis/api.resource.halo.run/v1alpha1/resources/import',
            ]);

            await assert.rejects(saveHaloConfig({ origin, platformToken: 'wrong-pat', enabled: true }, database), { code: 'HALO_AUTH_FAILED' });
            assert.equal((await readHaloConfig(database))?.platformToken, 'halo-admin-pat');
            probeStatus = 401;
            await assert.rejects(saveHaloConfig({ origin, enabled: true }, database), { code: 'HALO_IMPORT_TOKEN_REJECTED' });
            await assert.rejects(saveHaloConfig({ origin: 'http://example.invalid', enabled: true }, database), { code: 'HALO_INSECURE_ORIGIN' });
        });
    });
});
