import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import type pg from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import { FakePanProvider } from '../pan/fakePanProvider.js';
import {
    claimHaloPublishEvent,
    createHaloPublishEvent,
    processOneHaloPublishEvent,
    retryHaloPublishEvent,
    sendClaimedHaloPublishEvent,
    type HaloPublishPayload,
    type HaloPublisher,
} from './haloPublishOutbox.js';
import { claimHaloBindingPublishEvent } from './haloBindingPublishWorker.js';
import { getOrCreateBinding, buildPublishPayload, computePayloadDigest } from './haloPublicationBindingService.js';
import { createResourceDistributionPlan } from './distributionPlanService.js';
import { processDistributionStep } from './distributionWorker.js';
import { buildManifest } from './manifestService.js';

/**
 * P0-02 冻结阻断新旧发布路径（数据库集成验收）。
 *
 * 验收标准：**已排队的发布也不能继续发送**。
 *
 * 覆盖三条写入路径：
 * 1. 旧协议候选发布（`resource_halo_publish_outbox` protocol_version = 1）；
 * 2. 新协议发布绑定（protocol_version >= 2）；
 * 3. 网盘分发写入（`resource_distribution_targets`）。
 *
 * 每条路径都验证：冻结后已排队的事件不再被领取、不再发起远端写入。
 *
 * P0-04 显式恢复协议：**解冻不等于自动恢复**。经服务层解冻（`releaseFreeze`）的旧排队任务
 * 会被作废（终态），不得在解冻后续跑；重新上线必须由显式动作触发。
 * 冻结事实的**台账直改**（`releaseFreezeRecord`）只用于构造「领取之后被冻结」这一时序，
 * 不代表恢复协议。
 */

const content = Buffer.from('p0-02 freeze gate fixture');
const sha256 = createHash('sha256').update(content).digest('hex');
const fileName = 'freeze.txt';
const manifest = buildManifest([{ relativePath: fileName, sizeBytes: content.length, sha256, role: 'FILE' }]);

async function freezeScope(database: pg.Pool, scopeType: string, scopeId: string) {
    const result = await database.query<{ id: string }>(
        `INSERT INTO resource_freeze_records (scope_type, scope_id, state, reason_code, reason, frozen_by)
         VALUES ($1, $2, 'frozen', 'COMPLAINT', 'P0-02 冻结验收', 'test') RETURNING id`,
    [scopeType, scopeId]);
    return String(result.rows[0].id);
}

async function releaseFreezeRecord(database: pg.Pool, id: string) {
    await database.query(
        `UPDATE resource_freeze_records SET state = 'released', released_by = 'test', released_at = now(),
            release_reason = 'P0-02 恢复验收' WHERE id = $1`, [id]);
}

/** 建立一个可发布的候选（沿用旧协议发布所需的资产集、目标与分享）。 */
async function publishableCandidate(database: pg.Pool) {
    const sourceId = (await database.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', 'p0-02') RETURNING id`)).rows[0].id;
    const candidateId = (await database.query(`INSERT INTO resource_candidates
        (source_id, external_key, title, description, resource_type, tags, normalized_data, status)
        VALUES ($1, 'p0-02-fixture', 'P0-02 fixture', 'Description', 'software', '["tool"]', '{"edition":"community"}', 'approved') RETURNING id`,
    [sourceId])).rows[0].id;
    const accountId = (await database.query(`INSERT INTO storage_accounts (type, name, config, is_active)
        VALUES ('baidu', $1, '{}'::jsonb, true) RETURNING id`,
    [`p0-02 account ${randomBytes(4).toString('hex')}`])).rows[0].id;
    const taskId = `resource-distribution:${randomBytes(5).toString('hex')}`;
    await database.query(`INSERT INTO transfer_tasks (source_type, id, kind, title, status)
        VALUES ('resource_distribution', $1, 'resource', 'Fixture', 'completed')`, [taskId]);
    const setId = (await database.query(`INSERT INTO resource_asset_sets
        (candidate_id, kind, version, content_fingerprint, status, is_current)
        VALUES ($1, 'ORIGINAL', 1, $2, 'BUILDING', false) RETURNING id`, [candidateId, `sha256:${'a'.repeat(64)}`])).rows[0].id;
    await database.query(`INSERT INTO resource_assets (asset_set_id, relative_path, file_name, size_bytes, sha256)
        VALUES ($1, 'fixture.txt', 'fixture.txt', 3, $2)`, [setId, 'b'.repeat(64)]);
    await database.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [setId]);
    const planId = (await database.query(`INSERT INTO resource_distribution_plans
        (candidate_id, asset_set_id, idempotency_key, state)
        VALUES ($1, $2, $3, 'READY_FOR_REVIEW') RETURNING id`, [candidateId, setId, randomBytes(8).toString('hex')])).rows[0].id;
    const targetId = (await database.query(`INSERT INTO resource_distribution_targets
        (plan_id, provider, storage_account_id, target_folder, transfer_mode, transfer_task_id,
         state, provider_item_id, verified_at, content_fingerprint, file_count, total_size_bytes)
        VALUES ($1, 'baidu', $2, '/fixture', 'REMOTE_COPY', $3, 'READY', 'file-1', now(), $4, 1, 3) RETURNING id`,
    [planId, accountId, taskId, `sha256:${'a'.repeat(64)}`])).rows[0].id;
    await database.query(`INSERT INTO resource_share_links
        (target_id, provider, share_id, share_url, extraction_code, share_revision, state, last_checked_at)
        VALUES ($1, 'baidu', 'share-1', 'https://pan.example/s/share-1', 'code1', 'rev1', 'READY', now())`, [targetId]);
    return { candidateId, setId, planId, accountId };
}

test('P0-02 旧协议：冻结后已排队的发布事件不得被领取，也不得下发', async () => {
    await withScratchDatabase(async database => {
        const { candidateId } = await publishableCandidate(database);
        const event = await createHaloPublishEvent(candidateId, database);
        assert.equal(event.state, 'pending');

        const freezeId = await freezeScope(database, 'candidate', candidateId);

        // 领取阶段就被挡住。
        assert.equal(await claimHaloPublishEvent(database), null, '冻结候选的发布事件不得被领取');

        // 调度入口同样不得下发。
        let published = 0;
        const publisher: HaloPublisher = {
            async publish(payload: HaloPublishPayload) {
                published += 1;
                return { resourceName: 'r', articleName: 'a', acceptedCandidateVersion: payload.candidateVersion };
            },
        };
        const outcome = await processOneHaloPublishEvent(publisher, { db: database });
        assert.equal(published, 0, '冻结后不得向 Halo 下发');
        assert.equal(outcome, 'empty', '冻结事件不得被领取');
        const pending = (await database.query('SELECT state FROM resource_halo_publish_outbox WHERE id = $1', [event.id])).rows[0];
        assert.equal(pending.state, 'pending', '冻结事件保持排队，不得进入终态');

        // 「领取之后、发送之前」被冻结：发送前的复核必须挡住这一次下发。
        await releaseFreezeRecord(database, freezeId);
        const claimed = await claimHaloPublishEvent(database);
        assert.ok(claimed, '解冻后必须能够领取事件');
        await freezeScope(database, 'candidate', candidateId);
        const blocked = await sendClaimedHaloPublishEvent(claimed!, publisher, { db: database });
        assert.equal(published, 0, '领取之后被冻结的发布同样不得下发');
        assert.equal(blocked, 'dead');
        const row = (await database.query('SELECT state, last_error_code FROM resource_halo_publish_outbox WHERE id = $1', [event.id])).rows[0];
        assert.equal(row.state, 'dead', '冻结事件必须终止，不得继续排队');
        assert.equal(row.last_error_code, 'FROZEN_BLOCKED');

        // 解冻后可以重新排队（恢复路径）。
        const freezes = await database.query<{ id: string }>(
            `SELECT id FROM resource_freeze_records WHERE scope_type = 'candidate' AND scope_id = $1 AND state = 'frozen'`,
        [candidateId]);
        for (const row of freezes.rows) await releaseFreezeRecord(database, row.id);
        const requeued = await retryHaloPublishEvent(event.id, database);
        assert.equal(requeued.state, 'pending', '解冻后必须能够重新排队发布');
        const claimedAfter = await claimHaloPublishEvent(database);
        assert.ok(claimedAfter, '解冻后必须能够再次领取');
        const sent = await sendClaimedHaloPublishEvent(claimedAfter!, publisher, { db: database });
        assert.equal(sent, 'succeeded', '解冻后必须能够正常下发');
        assert.equal(published, 1, '解冻后必须恰好下发一次');
    }, { lockTimeoutMs: 5000 });
});

test('P0-02 新协议：冻结绑定后已排队的发布事件不得被领取', async () => {
    await withScratchDatabase(async database => {
        const client = await database.connect();
        try {
            const masterId = (await client.query(`INSERT INTO resource_masters (master_key, title, normalized_title, resource_type)
                VALUES ('p0-02-master', 'P0-02 master', 'P0-02 master', 'video') RETURNING id`)).rows[0].id;
            const { binding } = await getOrCreateBinding(database, { siteKey: 'default', masterId });
            const publishRevision = '1';
            const payload = buildPublishPayload({
                siteKey: 'default',
                bindingId: binding.id,
                externalKey: binding.externalKey,
                publishRevision,
                operation: 'PUBLISH',
                expectedRemoteVersion: 'rv-31',
                manualLockVersion: '0',
                sources: [{ sourceKey: 'entry-b', shareRevision: '3', shareRef: 'verified-share-b-v3' }],
            }) as unknown as Record<string, unknown>;
            const payloadDigest = computePayloadDigest(payload);
            const inserted = await client.query<{ id: string }>(
                `INSERT INTO resource_halo_publish_outbox
                    (candidate_id, candidate_version, asset_set_id, asset_set_version, source_revision, idempotency_key,
                     payload, protocol_version, binding_id, publish_revision, operation, payload_digest, state, available_at)
                 VALUES (NULL, NULL, NULL, NULL, NULL, $1, $2::jsonb, 2, $3::uuid, $4, 'PUBLISH', $5, 'pending', now())
                 RETURNING id`,
            [`halo:default:${binding.id}:${publishRevision}:PUBLISH`, JSON.stringify(payload), binding.id, publishRevision, payloadDigest]);
            const eventId = String(inserted.rows[0].id);

            const freezeId = await freezeScope(database, 'publication', binding.id);
            assert.equal(await claimHaloBindingPublishEvent(database), null, '冻结绑定的发布事件不得被领取');

            // 解冻后必须能够继续被领取（恢复路径）。
            await releaseFreezeRecord(database, freezeId);
            const claimed = await claimHaloBindingPublishEvent(database);
            assert.ok(claimed, '解冻后必须能够领取同一事件');
            assert.equal(claimed!.id, eventId);
        } finally {
            client.release();
        }
    }, { lockTimeoutMs: 5000 });
});

test('P0-02 分发：冻结候选后已排队的分发目标不得发起远端写入', async context => {
    await withScratchDatabase(async database => {
        const sourceId = (await database.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', 'p0-02-dist') RETURNING id`)).rows[0].id;
        const candidateId = (await database.query(`INSERT INTO resource_candidates (source_id, external_key, title, status)
            VALUES ($1, 'p0-02-dist', 'P0-02 dist', 'approved') RETURNING id`, [sourceId])).rows[0].id;
        const fileId = (await database.query(`INSERT INTO files (name, stored_name, type, size, path)
            VALUES ($1, $1, 'document', $2, $1) RETURNING id`, [fileName, content.length])).rows[0].id;
        const assetSetId = (await database.query(`INSERT INTO resource_asset_sets (candidate_id, kind, version, content_fingerprint)
            VALUES ($1, 'ORIGINAL', 1, $2) RETURNING id`, [candidateId, manifest.contentFingerprint])).rows[0].id;
        await database.query(`INSERT INTO resource_assets (asset_set_id, file_id, relative_path, file_name, size_bytes, sha256)
            VALUES ($1, $2, $3, $3, $4, $5)`, [assetSetId, fileId, fileName, content.length, sha256]);
        await database.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [assetSetId]);
        const accountId = (await database.query(`INSERT INTO storage_accounts (type, name, config, is_active)
            VALUES ('quark', $1, '{}'::jsonb, true) RETURNING id`,
        [`p0-02 dist account ${randomBytes(4).toString('hex')}`])).rows[0].id;

        const plan = await createResourceDistributionPlan({
            candidateId, assetSetId, idempotencyKey: randomUUID(), publishPolicy: 'ANY_READY',
            targets: [{ provider: 'quark', storageAccountId: accountId, targetFolder: '/frozen', transferMode: 'STAGED_TRANSFER' }],
        }, database);
        const targetId = String(plan.targets[0].targetId);
        const provider = new FakePanProvider('quark');
        const upload = context.mock.method(provider, 'uploadFile');
        async function* readFile(id: string, offset: number, signal: AbortSignal) {
            assert.equal(id, fileId);
            signal.throwIfAborted();
            yield content.subarray(offset);
        }

        const freezeId = await freezeScope(database, 'candidate', candidateId);
        for (let index = 0; index < 3; index += 1) {
            assert.equal(await processDistributionStep(database, targetId, provider, readFile), 'idle',
                '冻结候选的分发目标必须保持 idle');
        }
        assert.equal(upload.mock.callCount(), 0, '冻结后远端写入次数必须为零');
        const blocked = await database.query(`SELECT last_error_code FROM resource_distribution_targets WHERE id = $1`, [targetId]);
        assert.equal(blocked.rows[0]?.last_error_code, 'FROZEN_BLOCKED', '必须记录冻结原因');

        // 冻结期间不得再新建分发计划。
        await assert.rejects(createResourceDistributionPlan({
            candidateId, assetSetId, idempotencyKey: randomUUID(), publishPolicy: 'ANY_READY',
            targets: [{ provider: 'quark', storageAccountId: accountId, targetFolder: '/frozen-2', transferMode: 'STAGED_TRANSFER' }],
        }, database), { code: 'FROZEN_BLOCKED' });

        // 解冻后必须能够继续写入（恢复路径）。
        await releaseFreezeRecord(database, freezeId);
        let state = 'idle';
        for (let index = 0; index < 12 && state !== 'READY'; index += 1) {
            state = await processDistributionStep(database, targetId, provider, readFile);
        }
        assert.equal(state, 'READY', `解冻后应当完成写入，实际 ${state}`);
        assert.ok(upload.mock.callCount() > 0, '解冻后必须发生远端写入');
    }, { lockTimeoutMs: 5000 });
});
