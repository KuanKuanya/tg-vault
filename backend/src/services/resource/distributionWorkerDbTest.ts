import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import type pg from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import { FakePanProvider } from '../pan/fakePanProvider.js';
import { createResourceDistributionPlan, getResourceDistributionPlan } from './distributionPlanService.js';
import { processDistributionStep, updatePlanState } from './distributionWorker.js';
import { runDistributionTick } from './distributionScheduler.js';
import { checkDistributionShare, queueShareRepair } from './distributionHealth.js';
import { createHaloPublishEvent, processOneHaloPublishEvent, type HaloPublishPayload } from './haloPublishOutbox.js';
import { buildManifest } from './manifestService.js';

const bytes = Buffer.from('single distribution test file');
const sha256 = createHash('sha256').update(bytes).digest('hex');
const name = 'fixture.txt';
const targetFolder = '/resources';
const manifest = buildManifest([{ relativePath: name, sizeBytes: bytes.length, sha256, role: 'FILE' }]);

async function fixture(database: pg.Pool) {
    const sourceId = (await database.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', 'worker') RETURNING id`)).rows[0].id;
    const candidateId: string = (await database.query(`INSERT INTO resource_candidates (source_id, external_key, title, status)
        VALUES ($1, 'worker-fixture', 'Worker fixture', 'approved') RETURNING id`, [sourceId])).rows[0].id;
    const fileId: string = (await database.query(`INSERT INTO files (name, stored_name, type, size, path)
        VALUES ($1, $1, 'document', $2, $1) RETURNING id`, [name, bytes.length])).rows[0].id;
    const assetSetId = (await database.query(`INSERT INTO resource_asset_sets (candidate_id, kind, version, content_fingerprint)
        VALUES ($1, 'ORIGINAL', 1, $2) RETURNING id`, [candidateId, manifest.contentFingerprint])).rows[0].id;
    await database.query(`INSERT INTO resource_assets (asset_set_id, file_id, relative_path, file_name, size_bytes, sha256)
        VALUES ($1, $2, $3, $3, $4, $5)`, [assetSetId, fileId, name, bytes.length, sha256]);
    await database.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [assetSetId]);
    const accounts = await database.query(`INSERT INTO storage_accounts (type, name, config, is_active)
        VALUES ('baidu', 'Baidu fake', '{}', true), ('quark', 'Quark fake', '{}', true) RETURNING id, type`);
    const accountIds = Object.fromEntries(accounts.rows.map(row => [row.type, row.id]));
    const baidu = new FakePanProvider('baidu');
    const quark = new FakePanProvider('quark');
    const request = { signal: new AbortController().signal, timeoutMs: 5000, requestId: randomUUID(), accountRef: 'owner' };
    const { itemId } = await baidu.uploadFile({ ...request, name, targetFolder: '/source', sha256, sizeBytes: bytes.length,
        operationId: randomUUID(), async *readFrom(offset) { yield bytes.subarray(offset); } });
    const share = await baidu.createShare({ ...request, itemIds: [itemId], operationId: randomUUID() });
    await baidu.resolveShare({ ...request, accountRef: accountIds.baidu, shareUrl: share.shareUrl });
    const plan = await createResourceDistributionPlan({ candidateId, assetSetId, idempotencyKey: randomUUID(), publishPolicy: 'ANY_READY',
        sourceRef: { provider: 'baidu', shareId: share.shareId, fileId: itemId }, targets: [
            { provider: 'baidu', storageAccountId: accountIds.baidu, targetFolder, transferMode: 'REMOTE_COPY' },
            { provider: 'quark', storageAccountId: accountIds.quark, targetFolder, transferMode: 'STAGED_TRANSFER' },
        ] }, database);
    const reads: number[] = [];
    async function* readFile(id: string, offset: number, signal: AbortSignal) {
        assert.equal(id, fileId);
        signal.throwIfAborted();
        reads.push(offset);
        yield bytes.subarray(offset);
    }
    function worker(provider: FakePanProvider) {
        const target = plan.targets.find(entry => entry.provider === provider.name)!;
        const targetId = String(target.targetId);
        const step = () => processDistributionStep(database, targetId, provider, readFile);
        async function until(expected: string) {
            const states: string[] = [];
            for (let count = 0; count < 16; count++) {
                const state = await step();
                states.push(state);
                if (state === expected) return;
                if (['idle', 'lease_lost', 'READY', 'FAILED_FINAL', 'FAILED_RETRYABLE'].includes(state)) break;
            }
            assert.fail(`${provider.name} expected ${expected}, received ${states.join(' -> ')}`);
        }
        const listFiles = () => provider.listTargetFiles({ ...request, accountRef: accountIds[provider.name], targetFolder });
        const account = { id: String(accountIds[provider.name]), name: provider.name, provider };
        const tick = () => runDistributionTick(database, account, readFile);
        return { step, until, targetId, listFiles, provider, account, tick, taskId: String(target.transferTaskId) };
    }
    return { database, candidateId, planId: String(plan.planId), reads, baidu: worker(baidu), quark: worker(quark) };
}

async function withFixture(operation: (context: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
    await withScratchDatabase(async database => operation(await fixture(database)), { lockTimeoutMs: 5000 });
}

async function batchFixture(database: pg.Pool) {
    const input = [
        { relativePath: 'first/fixture.txt', content: Buffer.from('one') },
        { relativePath: 'other/child/fixture.txt', content: Buffer.from('second') },
    ];
    const batch = buildManifest(input.map(entry => ({ relativePath: entry.relativePath, sizeBytes: entry.content.length,
        sha256: createHash('sha256').update(entry.content).digest('hex'), role: 'FILE' })));
    const { rows: [candidate] } = await database.query(`WITH source AS (
        INSERT INTO resource_sources (kind, name) VALUES ('test', 'batch') RETURNING id
    ) INSERT INTO resource_candidates (source_id, external_key, title, status)
        SELECT id, 'batch', 'batch', 'approved' FROM source RETURNING id`);
    const { rows: [account] } = await database.query(`INSERT INTO storage_accounts (type, name, config, is_active)
        VALUES ('quark', 'batch', '{}', true) RETURNING id`);
    const { rows: [assets] } = await database.query(`INSERT INTO resource_asset_sets (candidate_id, kind, version, content_fingerprint)
        VALUES ($1, 'ORIGINAL', 1, $2) RETURNING id`, [candidate.id, batch.contentFingerprint]);
    const local = new Map<string, Buffer>();
    for (const [index, entry] of batch.entries.entries()) {
        const { rows: [file] } = await database.query(`INSERT INTO files (name, stored_name, type, size, path)
            VALUES ($1, $2, 'document', $3, $2) RETURNING id`, [name, entry.relativePath, entry.sizeBytes]);
        local.set(file.id, input[index].content);
        await database.query(`INSERT INTO resource_assets (asset_set_id, file_id, relative_path, file_name, size_bytes, sha256)
            VALUES ($1, $2, $3, $4, $5, $6)`, [assets.id, file.id, entry.relativePath, name, entry.sizeBytes, entry.sha256]);
    }
    await database.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [assets.id]);
    const request = { candidateId: candidate.id, assetSetId: assets.id, idempotencyKey: randomUUID(),
        targets: [{ provider: 'quark' as const, storageAccountId: account.id, targetFolder: '/', transferMode: 'STAGED_TRANSFER' as const }] };
    const plan = await createResourceDistributionPlan(request, database);
    const targetId = plan.targets[0].targetId;
    assert.equal((await createResourceDistributionPlan(request, database)).targets[0].targetId, targetId);
    const provider = new FakePanProvider('quark');
    async function* readFile(fileId: string, offset: number) {
        const content = local.get(fileId);
        assert.ok(content);
        yield content.subarray(offset);
    }
    return {
        targetId, provider, planId: plan.planId, candidateId: candidate.id,
        step: () => processDistributionStep(database, targetId, provider, readFile),
        detail: async () => (await getResourceDistributionPlan(plan.planId, database)).targets[0],
    };
}

test('multi-file staging resumes the correct operation, preserves directories and shares only after all verifications', async context => {
    await withScratchDatabase(async database => {
        const { step, detail, provider, targetId, planId, candidateId } = await batchFixture(database);
        const upload = context.mock.method(provider, 'uploadFile');
        const status = context.mock.method(provider, 'getTransferStatus');
        const share = context.mock.method(provider, 'createShare');
        assert.equal(await step(), 'TRANSFERRED');
        assert.equal(await step(), 'WAITING');
        const halfway = await detail();
        assert.equal(halfway.completedItems, 1);
        assert.equal(halfway.transferredBytes, String(upload.mock.calls[0].arguments[0].sizeBytes));
        assert.equal(halfway.verifiedAt, null);
        await assert.rejects(createHaloPublishEvent(candidateId, database), { statusCode: 409 });
        provider.failNext('uploadFile', 'UNKNOWN_REMOTE_STATE');
        assert.equal(await step(), 'UNKNOWN_REQUIRES_RECONCILIATION');
        assert.equal(await step(), 'TRANSFERRED');
        assert.equal(status.mock.calls[0].arguments[0].operationId, upload.mock.calls[1].arguments[0].operationId);
        provider.failNext('verifyTarget', 'RATE_LIMITED');
        assert.equal(await step(), 'FAILED_RETRYABLE');
        assert.equal(await step(), 'CREATING_SHARE');
        assert.equal(share.mock.callCount(), 0);
        assert.equal(await step(), 'READY');
        assert.equal(upload.mock.callCount(), 2);
        const uploads = upload.mock.calls.map(call => call.arguments[0]);
        assert.deepEqual(uploads.map(item => `${item.targetFolder}/${item.name}`).sort(), ['/first/fixture.txt', '/other/child/fixture.txt']);
        assert.notEqual(uploads[0].operationId, uploads[1].operationId);
        const settled = await detail();
        assert.equal(settled.completedItems, 2);
        assert.equal(settled.transferredBytes, '9');
        assert.equal(settled.progress, 100);
        const verified = await database.query(`SELECT provider_item_id FROM resource_distribution_files
            WHERE target_id = $1 AND verified_at IS NOT NULL ORDER BY asset_id`, [targetId]);
        assert.equal(verified.rowCount, 2);
        assert.equal(share.mock.callCount(), 1);
        assert.deepEqual(share.mock.calls[0].arguments[0].itemIds, verified.rows.map(row => row.provider_item_id));
        await database.query(`UPDATE resource_distribution_targets SET state = 'BROKEN' WHERE id = $1`, [targetId]);
        const client = await database.connect();
        try {
            await updatePlanState(client, planId);
            assert.equal((await getResourceDistributionPlan(planId, database)).state, 'FAILED');
            await client.query(`UPDATE resource_distribution_targets SET state = 'CREATING_SHARE', share_operation_id = gen_random_uuid()
                WHERE id = $1`, [targetId]);
            await updatePlanState(client, planId);
            await client.query(`UPDATE transfer_tasks SET status = 'pending' WHERE source_type = 'resource_distribution' AND id = $1`,
                [settled.transferTaskId]);
        } finally {
            client.release();
        }
        assert.equal(await step(), 'READY');
        assert.equal(upload.mock.callCount(), 2);
        assert.deepEqual(share.mock.calls[1].arguments[0].itemIds, share.mock.calls[0].arguments[0].itemIds);
    });
});

test('duplicate provider item IDs cannot mark two distinct files as verified', async () => {
    await withScratchDatabase(async database => {
        const { step, detail, provider, targetId } = await batchFixture(database);
        assert.equal(await step(), 'TRANSFERRED');
        assert.equal(await step(), 'WAITING');
        const { rows: [verified] } = await database.query(`SELECT provider_item_id FROM resource_distribution_files
            WHERE target_id = $1 AND verified_at IS NOT NULL`, [targetId]);
        provider.uploadFile = async input => ({ operationId: input.operationId, itemId: verified.provider_item_id });
        assert.equal(await step(), 'FAILED_FINAL');
        const failed = await detail();
        assert.equal(failed.lastErrorCode, 'CONFLICT');
        assert.equal(failed.completedItems, 1);
        assert.equal(failed.shareHealth, null);
    });
});

test('two concurrent targets produce verified shares and a single versioned Halo delivery', async () => {
    await withFixture(async ({ database, candidateId, planId, baidu, quark, reads }) => {
        await assert.rejects(createHaloPublishEvent(candidateId, database), { statusCode: 409 });
        await Promise.all([baidu.until('READY'), quark.until('READY')]);
        assert.deepEqual(reads, [0]);
        const plan = await getResourceDistributionPlan(planId, database);
        assert.equal(plan.contentFingerprint, manifest.contentFingerprint);
        assert.equal(plan.targets.length, 2);
        for (const target of plan.targets) {
            assert.equal(target.state, 'READY');
            assert.ok(target.verifiedAt);
            assert.equal(target.shareHealth?.state, 'READY');
            assert.ok(target.shareHealth?.lastCheckedAt);
        }
        const event = await createHaloPublishEvent(candidateId, database);
        assert.equal((await createHaloPublishEvent(candidateId, database)).id, event.id);
        const delivered: HaloPublishPayload[] = [];
        const publisher = { async publish(payload: HaloPublishPayload) {
            delivered.push(payload);
            return { resourceName: 'worker-fixture', acceptedCandidateVersion: payload.candidateVersion };
        } };
        assert.equal(await processOneHaloPublishEvent(publisher, { db: database }), 'succeeded');
        assert.equal(await processOneHaloPublishEvent(publisher, { db: database }), 'empty');
        assert.deepEqual(delivered, [event.payload]);
        assert.deepEqual(delivered[0].sources.map(source => source.provider).sort(), ['baidu', 'quark']);
        for (const worker of [baidu, quark]) {
            const source = delivered[0].sources.find(entry => entry.provider === worker.provider.name)!;
            const files = await worker.listFiles();
            assert.equal(files.length, 1);
            assert.equal(files[0].providerHash, sha256);
            assert.equal(source.fileId, files[0].itemId);
            assert.equal(source.healthStatus, 'READY');
            assert.ok(source.shareId && source.shareUrl);
            assert.equal(await worker.step(), 'idle');
        }
    });
});

test('ANY_READY publishes only the healthy target after a permanent failure of its sibling', async () => {
    await withFixture(async ({ database, candidateId, baidu, quark, planId }) => {
        quark.provider.failNext('uploadFile', 'QUOTA_EXCEEDED');
        await quark.until('FAILED_FINAL');
        await assert.rejects(createHaloPublishEvent(candidateId, database), { statusCode: 409 });
        await baidu.until('READY');
        const plan = await getResourceDistributionPlan(planId, database);
        const byProvider = new Map(plan.targets.map(target => [target.provider, target]));
        assert.equal(byProvider.get('baidu')?.state, 'READY');
        assert.equal(byProvider.get('quark')?.state, 'FAILED_FINAL');
        assert.equal(byProvider.get('quark')?.lastErrorCode, 'QUOTA_EXCEEDED');
        const event = await createHaloPublishEvent(candidateId, database);
        assert.deepEqual((event.payload as HaloPublishPayload).sources.map(source => source.provider), ['baidu']);
        assert.deepEqual(await quark.listFiles(), []);
    });
});

test('scheduler fences a busy account, honors rate limits and recovers expired leases', async () => {
    await withFixture(async ({ database, quark, reads }) => {
        quark.provider.failNext('uploadFile', 'RATE_LIMITED');
        assert.equal(await quark.tick(), 'FAILED_RETRYABLE');
        assert.equal(await quark.tick(), 'busy');
        await database.query(`UPDATE resource_distribution_schedule SET available_at = now()`);
        assert.equal(await quark.tick(), 'idle');
        await database.query(`UPDATE resource_distribution_targets SET next_attempt_at = now()`);
        await database.query(`UPDATE resource_distribution_schedule SET lease_token = gen_random_uuid(),
            lease_expires_at = now() - interval '1 second'`);
        assert.equal(await quark.tick(), 'TRANSFERRED');
        assert.equal(await quark.tick(), 'CREATING_SHARE');
        assert.equal(await quark.tick(), 'READY');
        assert.deepEqual(reads, [0]);
    });
});

test('expired shares are repaired from verified IDs without auto-restoring revocations', async context => {
    await withFixture(async ({ database, candidateId, quark, reads }) => {
        await quark.until('READY');
        const old = await createHaloPublishEvent(candidateId, database);
        const check = () => checkDistributionShare(database, quark.account, quark.targetId);
        quark.provider.failNext('checkShare', 'NETWORK_TIMEOUT');
        assert.equal((await check()).state, 'CHECK_FAILED');
        await assert.rejects(createHaloPublishEvent(candidateId, database), { code: 'NO_HEALTHY_SHARE' });
        await assert.rejects(queueShareRepair(database, quark.account, quark.targetId), { statusCode: 409 });
        assert.equal((await check()).state, 'READY');
        const original = quark.provider.checkShare.bind(quark.provider);
        context.mock.method(quark.provider, 'checkShare', async (input: Parameters<typeof original>[0]) => ({
            ...await original(input), state: 'EXPIRED' as const,
        }), { times: 1 });
        await database.query(`UPDATE resource_share_links SET last_checked_at = now() - interval '7 hours'`);
        assert.equal(await quark.tick(), 'EXPIRED');
        assert.equal((await database.query(`SELECT state FROM resource_halo_publish_outbox WHERE id=$1`, [old.id])).rows[0].state, 'superseded');
        assert.equal(await quark.tick(), 'CREATING_SHARE');
        assert.equal(await quark.tick(), 'READY');
        const repaired = await createHaloPublishEvent(candidateId, database);
        assert.notEqual(repaired.id, old.id);
        assert.equal(repaired.payload.sources[0].healthStatus, 'READY');
        await quark.provider.revokeShare({ accountRef: quark.account.id, shareId: repaired.payload.sources[0].shareId,
            requestId: randomUUID(), signal: AbortSignal.timeout(5000), timeoutMs: 5000 });
        assert.equal((await check()).state, 'REVOKED');
        assert.equal(await quark.tick(), 'idle');
        const repairs = await Promise.allSettled([queueShareRepair(database, quark.account, quark.targetId),
            queueShareRepair(database, quark.account, quark.targetId)]);
        assert.equal(repairs.filter(result => result.status === 'fulfilled').length, 1);
        assert.equal(await quark.tick(), 'READY');
        assert.deepEqual(reads, [0]);
    });
});

test('lost transfer and share receipts trigger read-only reconciliation without repeating provider writes', async context => {
    await withFixture(async ({ quark, reads }) => {
        const upload = context.mock.method(quark.provider, 'uploadFile');
        const status = context.mock.method(quark.provider, 'getTransferStatus');
        const create = context.mock.method(quark.provider, 'createShare');
        const check = context.mock.method(quark.provider, 'checkShare');
        quark.provider.failNext('uploadFile', 'UNKNOWN_REMOTE_STATE');
        await quark.until('UNKNOWN_REQUIRES_RECONCILIATION');
        assert.equal((await quark.listFiles()).length, 1);
        const previousReads = status.mock.callCount();
        await quark.step();
        assert.equal(status.mock.callCount(), previousReads + 1);
        assert.equal(status.mock.calls.at(-1)!.arguments[0].operationId, upload.mock.calls[0].arguments[0].operationId);
        quark.provider.failNext('createShare', 'UNKNOWN_REMOTE_STATE');
        await quark.until('UNKNOWN_REQUIRES_RECONCILIATION');
        const previousChecks = check.mock.callCount();
        const reconciled = await quark.step();
        assert.equal(check.mock.callCount(), previousChecks + 1);
        const lookup = check.mock.calls.at(-1)!.arguments[0];
        assert.ok('operationId' in lookup);
        assert.equal(lookup.operationId, create.mock.calls[0].arguments[0].operationId);
        if (reconciled !== 'READY') await quark.until('READY');
        assert.equal(upload.mock.callCount(), 1);
        assert.equal(create.mock.callCount(), 1);
        assert.deepEqual(reads, [0]);
    });
});

test('concurrent workers cancel obsolete plans and all pending targets before any provider writes', async () => {
    await withFixture(async ({ database, candidateId, planId, baidu, quark, reads }) => {
        await database.query('UPDATE resource_asset_sets SET is_current = false WHERE candidate_id = $1', [candidateId]);
        assert.deepEqual(await Promise.all([baidu.step(), quark.step()]), ['idle', 'idle']);
        const plan = await getResourceDistributionPlan(planId, database);
        assert.equal(plan.state, 'CANCELLED');
        for (const target of plan.targets) {
            assert.equal(target.state, 'FAILED_FINAL');
            assert.equal(target.lastErrorCode, 'ASSET_SET_NOT_CURRENT');
        }
        const cancelled = await database.query(`SELECT id FROM transfer_tasks WHERE source_type = 'resource_distribution'
            AND status = 'cancelled' AND cancel_requested AND lease_token IS NULL AND finished_at IS NOT NULL`);
        assert.equal(cancelled.rowCount, 2);
        assert.deepEqual(reads, []);
        assert.deepEqual(await baidu.listFiles(), []);
        assert.deepEqual(await quark.listFiles(), []);
    });
});

test('cancelling a queued target leaves the other target eligible', async () => {
    await withFixture(async ({ database, planId, baidu, quark, reads }) => {
        await database.query(`UPDATE transfer_tasks SET status = 'cancelled' WHERE source_type = 'resource_distribution' AND id = $1`, [quark.taskId]);
        assert.equal(await quark.step(), 'idle');
        await baidu.until('READY');
        const plan = await getResourceDistributionPlan(planId, database);
        assert.equal(plan.state, 'PARTIAL_READY');
        assert.equal(plan.targets.find(target => target.provider === 'quark')?.lastErrorCode, 'TASK_CANCELLED');
        assert.deepEqual(reads, []);
    });
});

test('approval revoked during upload discards its receipt while retaining previously verified shares', async () => {
    await withFixture(async ({ database, candidateId, planId, baidu, quark }) => {
        await baidu.until('READY');
        const upload = quark.provider.uploadFile.bind(quark.provider);
        quark.provider.uploadFile = async input => {
            const receipt = await upload(input);
            await database.query(`UPDATE resource_candidates SET status = 'reviewing' WHERE id = $1`, [candidateId]);
            return receipt;
        };
        assert.equal(await quark.step(), 'lease_lost');
        assert.equal(await quark.step(), 'idle');
        const plan = await getResourceDistributionPlan(planId, database);
        assert.equal(plan.state, 'CANCELLED');
        assert.equal(plan.targets.find(target => target.provider === 'baidu')?.shareHealth?.state, 'READY');
        assert.equal(plan.targets.find(target => target.provider === 'quark')?.lastErrorCode, 'CANDIDATE_NOT_APPROVED');
        const pending = await database.query(`SELECT provider_item_id, verified_at FROM resource_distribution_targets WHERE id = $1`, [quark.targetId]);
        assert.deepEqual(pending.rows, [{ provider_item_id: null, verified_at: null }]);
        await assert.rejects(createHaloPublishEvent(candidateId, database), { statusCode: 409 });
    });
});

for (const interruption of ['cancel', 'expire'] as const) {
    test(`${interruption} during upload fences out the previous lease before settlement`, async () => {
        await withFixture(async ({ database, quark, reads }) => {
            const upload = quark.provider.uploadFile.bind(quark.provider);
            let generation = -1;
            quark.provider.uploadFile = async input => {
                const receipt = await upload(input);
                const change = interruption === 'cancel' ? 'cancel_requested = true' : `lease_expires_at = now() - interval '1 second'`;
                const interrupted = await database.query(`UPDATE transfer_tasks SET ${change}
                    WHERE source_type = 'resource_distribution' AND id = $1 AND lease_token IS NOT NULL RETURNING execution_generation`,
                [quark.taskId]);
                generation = Number(interrupted.rows[0].execution_generation);
                return receipt;
            };
            await quark.until('lease_lost');
            assert.ok(generation >= 0);
            quark.provider.uploadFile = upload;
            const pending = await database.query(`SELECT provider_item_id, verified_at FROM resource_distribution_targets WHERE id = $1`,
                [quark.targetId]);
            assert.deepEqual(pending.rows, [{ provider_item_id: null, verified_at: null }]);
            assert.equal((await quark.listFiles()).length, 1);
            if (interruption === 'cancel') {
                assert.equal(await quark.step(), 'idle');
                const cancelled = await database.query(`SELECT status, lease_token, retryable FROM transfer_tasks
                    WHERE source_type = 'resource_distribution' AND id = $1`, [quark.taskId]);
                assert.deepEqual(cancelled.rows, [{ status: 'cancelled', lease_token: null, retryable: false }]);
                assert.equal((await database.query('SELECT id FROM resource_share_links WHERE target_id = $1', [quark.targetId])).rowCount, 0);
            } else {
                await quark.until('READY');
                const settled = await database.query(`SELECT execution_generation, lease_token, status FROM transfer_tasks
                    WHERE source_type = 'resource_distribution' AND id = $1`, [quark.taskId]);
                assert.ok(Number(settled.rows[0].execution_generation) > generation);
                assert.equal(settled.rows[0].lease_token, null);
                assert.equal(settled.rows[0].status, 'completed');
                assert.equal((await quark.listFiles()).length, 1);
            }
            assert.deepEqual(reads, [0]);
        });
    });
}
