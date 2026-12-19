import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import type pg from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import {
    claimHaloPublishEvent,
    createHaloPublishEvent,
    sendClaimedHaloPublishEvent,
    type HaloPublishPayload,
    type HaloPublisher,
} from './haloPublishOutbox.js';
import { getOrCreateBinding, submitPublishIntent } from './haloPublicationBindingService.js';
import { createResourceDistributionPlan } from './distributionPlanService.js';
import { processDistributionStep } from './distributionWorker.js';
import { releaseFreeze } from './takedownClosureService.js';
import { buildManifest } from './manifestService.js';

/**
 * P0-04 显式恢复协议（数据库集成验收）。
 *
 * 验收标准：**解冻后旧任务不得自动恢复**。
 *
 * 1. 经服务层解冻（`releaseFreeze`）后，冻结期间排队的事件与分发目标被作废（终态），
 *    不得在解冻后被领取或自动续跑；
 * 2. 重新上线必须由显式动作触发：旧协议重新入队、新协议提交更高发布版本的发布意图；
 * 3. 冻结仍未解除时，发布层拒绝新的发布意图（`FREEZE_NOT_RELEASED`）——
 *    判定只以权威台账为准，不采信客户端自报的凭据。
 */

const content = Buffer.from('p0-04 restore protocol fixture');
const sha256 = createHash('sha256').update(content).digest('hex');
const fileName = 'restore.txt';
const manifest = buildManifest([{ relativePath: fileName, sizeBytes: content.length, sha256, role: 'FILE' }]);

async function freezeScope(database: pg.Pool, scopeType: string, scopeId: string): Promise<string> {
    const result = await database.query<{ id: string }>(
        `INSERT INTO resource_freeze_records (scope_type, scope_id, state, reason_code, reason, frozen_by)
         VALUES ($1, $2, 'frozen', 'COMPLAINT', 'P0-04 恢复协议验收', 'test') RETURNING id`,
    [scopeType, scopeId]);
    return String(result.rows[0].id);
}

/** 建立一个可发布的候选（沿用旧协议发布所需的资产集与目标）。 */
async function publishableCandidate(database: pg.Pool): Promise<{ candidateId: string }> {
    const sourceId = (await database.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', 'p0-04') RETURNING id`)).rows[0].id;
    const candidateId = (await database.query(`INSERT INTO resource_candidates
        (source_id, external_key, title, description, resource_type, tags, normalized_data, status)
        VALUES ($1, 'p0-04-fixture', 'P0-04 fixture', 'Description', 'software', '["tool"]', '{"edition":"community"}', 'approved') RETURNING id`,
    [sourceId])).rows[0].id;
    const accountId = (await database.query(`INSERT INTO storage_accounts (type, name, config, is_active)
        VALUES ('baidu', $1, '{}'::jsonb, true) RETURNING id`,
    [`p0-04 account ${randomBytes(4).toString('hex')}`])).rows[0].id;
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
    return { candidateId };
}

test('P0-04 解冻后旧排队发布事件不得自动恢复，必须显式重新发布', async () => {
    await withScratchDatabase(async database => {
        const { candidateId } = await publishableCandidate(database);
        const event = await createHaloPublishEvent(candidateId, database);
        assert.equal(event.state, 'pending');

        const freezeId = await freezeScope(database, 'candidate', candidateId);
        assert.equal(await claimHaloPublishEvent(database), null, '冻结期间不得领取');

        await releaseFreeze(freezeId, database, { actor: 'operator-p0-04', reason: '误判投诉', confirmed: true });

        // 解冻后旧事件被作废：不得再被领取（不得自动恢复）。
        const row = (await database.query(
            'SELECT state, last_error_code FROM resource_halo_publish_outbox WHERE id = $1', [event.id])).rows[0];
        assert.equal(row.state, 'dead', '解冻后旧排队事件必须被作废');
        assert.equal(row.last_error_code, 'FROZEN_SUPERSEDED');
        assert.equal(await claimHaloPublishEvent(database), null, '作废事件不得被领取');

        // 显式重新发布（新的发布意图）才可恢复。
        const publisher: HaloPublisher = {
            async publish(payload: HaloPublishPayload) {
                return { resourceName: 'r', articleName: 'a', acceptedCandidateVersion: payload.candidateVersion };
            },
        };
        const republished = await createHaloPublishEvent(candidateId, database);
        assert.equal(republished.state, 'pending', '显式重新发布必须重新入队');
        const claimed = await claimHaloPublishEvent(database);
        assert.ok(claimed, '显式重新发布的事件必须可领取');
        assert.equal(await sendClaimedHaloPublishEvent(claimed!, publisher, { db: database }), 'succeeded');
    }, { lockTimeoutMs: 5000 });
});

test('P0-04 解冻后旧分发目标不得自动续跑，必须显式重新计划', async () => {
    await withScratchDatabase(async database => {
        const sourceId = (await database.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', 'p0-04-dist') RETURNING id`)).rows[0].id;
        const candidateId = (await database.query(`INSERT INTO resource_candidates (source_id, external_key, title, status)
            VALUES ($1, 'p0-04-dist', 'P0-04 dist', 'approved') RETURNING id`, [sourceId])).rows[0].id;
        const fileId = (await database.query(`INSERT INTO files (name, stored_name, type, size, path)
            VALUES ($1, $1, 'document', $2, $1) RETURNING id`, [fileName, content.length])).rows[0].id;
        const assetSetId = (await database.query(`INSERT INTO resource_asset_sets (candidate_id, kind, version, content_fingerprint)
            VALUES ($1, 'ORIGINAL', 1, $2) RETURNING id`, [candidateId, manifest.contentFingerprint])).rows[0].id;
        await database.query(`INSERT INTO resource_assets (asset_set_id, file_id, relative_path, file_name, size_bytes, sha256)
            VALUES ($1, $2, $3, $3, $4, $5)`, [assetSetId, fileId, fileName, content.length, sha256]);
        await database.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [assetSetId]);
        const accountId = (await database.query(`INSERT INTO storage_accounts (type, name, config, is_active)
            VALUES ('quark', $1, '{}'::jsonb, true) RETURNING id`,
        [`p0-04 dist account ${randomBytes(4).toString('hex')}`])).rows[0].id;

        const plan = await createResourceDistributionPlan({
            candidateId, assetSetId, idempotencyKey: randomUUID(), publishPolicy: 'ANY_READY',
            targets: [{ provider: 'quark', storageAccountId: accountId, targetFolder: '/restore', transferMode: 'STAGED_TRANSFER' }],
        }, database);
        const targetId = String(plan.targets[0].targetId);
        // 目标回到等待态（模拟冻结前排队但尚未开始）。
        await database.query(`UPDATE resource_distribution_targets SET state = 'WAITING' WHERE id = $1`, [targetId]);

        const freezeId = await freezeScope(database, 'candidate', candidateId);
        await releaseFreeze(freezeId, database, { actor: 'operator-p0-04', reason: '误判投诉', confirmed: true });

        const target = (await database.query(
            'SELECT state, last_error_code FROM resource_distribution_targets WHERE id = $1', [targetId])).rows[0];
        assert.equal(target.state, 'FAILED_FINAL', '解冻后旧分发目标必须被作废');
        assert.equal(target.last_error_code, 'FROZEN_SUPERSEDED');

        // 显式重新计划才可重新分发。
        const replan = await createResourceDistributionPlan({
            candidateId, assetSetId, idempotencyKey: randomUUID(), publishPolicy: 'ANY_READY',
            targets: [{ provider: 'quark', storageAccountId: accountId, targetFolder: '/restore-2', transferMode: 'STAGED_TRANSFER' }],
        }, database);
        assert.notEqual(String(replan.targets[0].targetId), targetId, '必须新建分发目标');
        const fresh = (await database.query(
            'SELECT state FROM resource_distribution_targets WHERE id = $1', [String(replan.targets[0].targetId)])).rows[0];
        assert.equal(fresh.state, 'WAITING', '显式重新计划的目标回到等待态');
    }, { lockTimeoutMs: 5000 });
});

test('P0-04 冻结未解除时发布层拒绝新的发布意图', async () => {
    await withScratchDatabase(async database => {
        const masterId = (await database.query(`INSERT INTO resource_masters (master_key, title, normalized_title, resource_type)
            VALUES ('p0-04-master', 'P0-04 master', 'P0-04 master', 'video') RETURNING id`)).rows[0].id;
        const { binding } = await getOrCreateBinding(database, { siteKey: 'default', masterId });
        await freezeScope(database, 'publication', binding.id);

        await assert.rejects(submitPublishIntent(database, {
            siteKey: 'default',
            bindingId: binding.id,
            operation: 'PUBLISH',
            sources: [{ sourceKey: 'entry-b', shareRevision: '3', shareRef: 'verified-share-b-v3' }],
        } as never), (error: unknown) => (error as { code?: string })?.code === 'FREEZE_NOT_RELEASED');
    }, { lockTimeoutMs: 5000 });
});
