import assert from 'node:assert/strict';
import test from 'node:test';
import type { PoolClient } from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import { planTakedownExecution, verifyTakedownRequest } from './takedownClosureService.js';

/**
 * P0-05 投诉最小影响范围（数据库集成验收）。
 *
 * 验收标准：**单分享投诉不影响其他正常分享**。
 *
 * 场景：同一个候选下有两条正常的网盘分享（自有分享 + 分发分享链接）、
 * 多个网盘副本、成品资产集、公开预览与一个 Halo 发布绑定。
 * 投诉只针对其中一条分享时，处置清单必须只包含「冻结这一个分享」与「撤销这一个分享」。
 */

interface Fixture {
    candidateId: string;
    masterId: string;
    bindingId: string;
    cloudShareId: string;
    shareLinkId: string;
    shareLinkOtherId: string;
    distributionTargetId: string;
    distributionTargetOtherId: string;
    assetSetId: string;
}

async function insertCandidateFixture(client: PoolClient, label: string): Promise<Fixture> {
    const sourceId = (await client.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', $1) RETURNING id`,
    [`p0-05-source-${label}`])).rows[0].id;
    const candidateId = (await client.query(`INSERT INTO resource_candidates
        (source_id, external_key, title, cover_url, status)
        VALUES ($1, $2, $3, $4, 'approved') RETURNING id`,
    [sourceId, `p0-05-candidate-${label}`, `标题-${label}`, `https://cdn.example.com/cover-${label}.jpg`])).rows[0].id;
    const masterId = (await client.query(`INSERT INTO resource_masters (master_key, title, normalized_title, resource_type)
        VALUES ($1, $1, $1, 'video') RETURNING id`, [`p0-05-master-${label}`])).rows[0].id;
    const editionId = (await client.query(`INSERT INTO resource_editions (master_id, edition_key, label)
        VALUES ($1, $2, $2) RETURNING id`, [masterId, `p0-05-edition-${label}`])).rows[0].id;
    await client.query(`INSERT INTO resource_master_bindings (master_id, edition_id, candidate_id, binding_kind, state)
        VALUES ($1, $2, $3, 'PRIMARY', 'active')`, [masterId, editionId, candidateId]);
    const assetSetId = (await client.query(`INSERT INTO resource_asset_sets
        (candidate_id, edition_id, kind, version, content_fingerprint)
        VALUES ($1, $2, 'ORIGINAL', 1, $3) RETURNING id`,
    [candidateId, editionId, `sha256:${'a'.repeat(64)}`])).rows[0].id;
    await client.query(`INSERT INTO resource_assets (asset_set_id, relative_path, file_name, size_bytes, sha256)
        VALUES ($1, 'movie.mkv', 'movie.mkv', 1024, $2)`, [assetSetId, 'b'.repeat(64)]);
    await client.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [assetSetId]);

    const bindingId = (await client.query(`INSERT INTO resource_publication_bindings
        (site_key, master_id, candidate_id, external_key, publish_revision, applied_revision, state)
        VALUES ('default', $1, $2, $3, 1, 1, 'active') RETURNING id`,
    [masterId, candidateId, `tg-vault:master:${masterId}`])).rows[0].id;
    await client.query(`INSERT INTO resource_publication_items
        (binding_id, publish_revision, source_key, edition_id, asset_set_id, manifest_digest, share_ref, share_revision)
        VALUES ($1, 1, $2, $3, $4, $5, $6, 1)`,
    [bindingId, `entry-${label}`, editionId, assetSetId, `sha256:${'c'.repeat(64)}`, `verified-share-${label}-v1`]);

    const accountId = (await client.query(`INSERT INTO storage_accounts (type, name, config, is_active)
        VALUES ('pan_baidu', $1, '{}'::jsonb, true) RETURNING id`, [`p0-05-account-${label}`])).rows[0].id;
    const planId = (await client.query(`INSERT INTO resource_distribution_plans
        (candidate_id, asset_set_id, asset_kind, idempotency_key, state)
        VALUES ($1, $2, 'ORIGINAL', $3, 'QUEUED') RETURNING id`,
    [candidateId, assetSetId, `p0-05-plan-${label}`])).rows[0].id;

    const targets: string[] = [];
    const links: string[] = [];
    for (const suffix of ['a', 'b']) {
        const taskId = `p0-05-task-${label}-${suffix}`;
        await client.query(`INSERT INTO transfer_tasks (source_type, id, kind, title, status)
            VALUES ('resource_distribution', $1, 'distribution', $2, 'pending')`, [taskId, `任务 ${taskId}`]);
        const targetId = (await client.query(`INSERT INTO resource_distribution_targets
            (plan_id, asset_kind, provider, storage_account_id, target_folder, transfer_mode, transfer_task_id, state)
            VALUES ($1, 'ORIGINAL', 'baidu', $2, $3, 'REMOTE_COPY', $4, 'WAITING') RETURNING id`,
        [planId, accountId, `/p0-05-${suffix}`, taskId])).rows[0].id;
        targets.push(String(targetId));
        const linkId = (await client.query(`INSERT INTO resource_share_links
            (target_id, provider, share_id, share_url, share_revision, state, last_checked_at)
            VALUES ($1, 'baidu', $2, $3, '1', 'READY', now()) RETURNING id`,
        [targetId, `share-${label}-${suffix}`, `https://pan.baidu.com/s/share-${label}-${suffix}`])).rows[0].id;
        links.push(String(linkId));
    }

    // 自有分享按 (candidate_id, provider) 唯一：同一候选同一网盘只有一个自有分享。
    const cloudShareId = (await client.query(`INSERT INTO resource_cloud_shares
        (candidate_id, provider, account_label, folder, task_id, state)
        VALUES ($1, 'baidu', 'fixture-account', '/p0-05', $2, 'pending') RETURNING id`,
    [candidateId, `cloud-task-${label}`])).rows[0].id;

    return {
        candidateId: String(candidateId),
        masterId: String(masterId),
        bindingId: String(bindingId),
        cloudShareId: String(cloudShareId),
        shareLinkId: links[0],
        shareLinkOtherId: links[1],
        distributionTargetId: targets[0],
        distributionTargetOtherId: targets[1],
        assetSetId: String(assetSetId),
    };
}

async function insertShareScopeRequest(client: PoolClient, label: string, scopeId: string): Promise<string> {
    const result = await client.query(
        `INSERT INTO resource_takedown_requests
            (request_no, origin, scope_type, scope_id, reason_code, evidence)
         VALUES ($1, 'rights_holder', 'share', $2, 'DMCA', '{"note":"脱敏证据摘要"}') RETURNING id`,
    [`TD-P005-${label}-${Date.now()}`, scopeId]);
    return String(result.rows[0].id);
}

test('P0-05 单分享投诉只影响被投诉的那一个分享', async () => {
    await withScratchDatabase(async database => {
        const client = await database.connect();
        try {
            const fixture = await insertCandidateFixture(client, 'share');
            const requestId = await insertShareScopeRequest(client, 'share', fixture.shareLinkId);

            const planned = await planTakedownExecution(requestId, database);
            const actions = planned.actions.map(action => ({
                type: action.actionType,
                actionType: action.actionType,
                targetType: action.targetType,
                targetId: action.targetId,
            }));

            // 只允许：冻结这一个分享 + 撤销这一个分享。
            assert.equal(actions.length, 2, `单分享投诉只能有 2 项动作，实际 ${JSON.stringify(actions)}`);
            assert.deepEqual(actions, [
                { type: 'FREEZE', actionType: 'FREEZE', targetType: 'share', targetId: fixture.shareLinkId },
                { type: 'REVOKE_SHARE', actionType: 'REVOKE_SHARE', targetType: 'share_link', targetId: fixture.shareLinkId },
            ]);

            // 其它正常分享不得被牵连。
            assert.ok(!actions.some(action => action.targetId === fixture.shareLinkOtherId),
                '同候选的其它分享链接不得被撤销');
            assert.ok(!actions.some(action => action.targetId === fixture.cloudShareId),
                '同候选的其它自有分享不得被撤销');
            // 网盘副本、成品资产集、公开预览与发布绑定同样不在影响面内。
            assert.ok(!actions.some(action => action.actionType === 'DELETE_PAN_COPY'), '不得删除网盘副本');
            assert.ok(!actions.some(action => action.actionType === 'QUARANTINE_ASSET'), '不得隔离成品资产集');
            assert.ok(!actions.some(action => action.actionType === 'CLEAR_PUBLIC_PREVIEW'), '不得清理公开预览');
            assert.ok(!actions.some(action => action.actionType === 'HIDE_HALO_ARTICLE'), '不得隐藏 Halo 文章');
            assert.ok(!actions.some(action => action.actionType === 'WITHDRAW_HALO_SOURCE'), '不得撤回 Halo 下载入口');
            assert.ok(!actions.some(action => action.actionType === 'DISABLE_DOWNLOAD'), '不得关闭 Halo 下载');

            // 冻结只落在被投诉的分享上，发布绑定不得被冻结。
            const verified = await verifyTakedownRequest(requestId, database, {
                actor: 'operator-a',
                note: '已核对权利证据',
            });
            assert.equal(verified.freeze.scopeType, 'share');
            assert.equal(verified.freeze.scopeId, fixture.shareLinkId);
            const binding = (await client.query(
                `SELECT frozen_at, state FROM resource_publication_bindings WHERE id = $1`, [fixture.bindingId])).rows[0];
            assert.equal(binding.frozen_at, null, '单分享投诉不得冻结发布绑定');
            assert.equal(binding.state, 'active', '单分享投诉不得改变发布绑定状态');
        } finally {
            client.release();
        }
    }, { lockTimeoutMs: 5000 });
});

test('P0-05 投诉自有分享时同样只影响那一个分享', async () => {
    await withScratchDatabase(async database => {
        const client = await database.connect();
        try {
            const fixture = await insertCandidateFixture(client, 'cloud');
            const requestId = await insertShareScopeRequest(client, 'cloud', fixture.cloudShareId);
            const planned = await planTakedownExecution(requestId, database);
            const actions = planned.actions.map(action => ({
                type: action.actionType,
                actionType: action.actionType,
                targetType: action.targetType,
                targetId: action.targetId,
            }));
            assert.deepEqual(actions, [
                { type: 'FREEZE', actionType: 'FREEZE', targetType: 'share', targetId: fixture.cloudShareId },
                { type: 'REVOKE_SHARE', actionType: 'REVOKE_SHARE', targetType: 'cloud_share', targetId: fixture.cloudShareId },
            ]);
            assert.ok(!actions.some(action => action.targetId === fixture.shareLinkId),
                '同候选的其它分享链接不得被撤销');
            assert.ok(!actions.some(action => action.targetId === fixture.shareLinkOtherId),
                '同候选的其它分享链接不得被撤销');
        } finally {
            client.release();
        }
    }, { lockTimeoutMs: 5000 });
});

test('P0-05 候选级投诉仍然覆盖该候选的全部分享（范围类型决定影响面）', async () => {
    await withScratchDatabase(async database => {
        const client = await database.connect();
        try {
            const fixture = await insertCandidateFixture(client, 'candidate');
            const requestId = (await client.query(
                `INSERT INTO resource_takedown_requests
                    (request_no, origin, scope_type, scope_id, reason_code, evidence)
                 VALUES ($1, 'rights_holder', 'candidate', $2, 'DMCA', '{"note":"脱敏证据摘要"}') RETURNING id`,
            [`TD-P005-candidate-${Date.now()}`, fixture.candidateId])).rows[0].id;
            const planned = await planTakedownExecution(requestId, database);
            const revoked = planned.actions.filter(action => action.actionType === 'REVOKE_SHARE').length;
            assert.equal(revoked, 3, '候选级投诉必须覆盖该候选的全部分享（1 个自有分享 + 2 条分享链接）');
            assert.ok(planned.actions.some(action => action.actionType === 'HIDE_HALO_ARTICLE'),
                '候选级投诉仍然覆盖 Halo 发布绑定');
        } finally {
            client.release();
        }
    }, { lockTimeoutMs: 5000 });
});
