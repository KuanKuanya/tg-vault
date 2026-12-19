import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import type pg from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import {
    executeTakedownAction,
    planTakedownExecution,
    verifyTakedownRequest,
    type TakedownExecutor,
} from './takedownClosureService.js';
import { createHaloPublishEvent, type HaloPublishPayload } from './haloPublishOutbox.js';

/**
 * P0-03 分享撤销与发布联动（数据库集成验收）。
 *
 * 验收标准：**被投诉入口不再发布，其他正常入口不受影响**。
 *
 * 场景：同一个候选下有两条正常的分发分享链接（都 ready）与一条自有分享（ready）。
 * 只对其中一条分享链接走投诉下架流程（核实冻结 → 生成处置计划 → 逐项执行）：
 * - 撤销成功后必须落本地投影（`resource_share_links.state='REVOKED'` + `revoked_at`）；
 * - 发布选源不再选中被投诉的那一条，另一条分享照常可以被发布选中；
 * - 同候选的自有分享、资产集、主档与发布绑定都不受牵连；
 * - 撤销不等于解冻：share 级冻结记录仍然是 frozen。
 */

interface Fixture {
    candidateId: string;
    masterId: string;
    bindingId: string;
    assetSetId: string;
    /** 被投诉的分发分享链接。 */
    shareLinkId: string;
    /** 同一候选下的另一条正常分发分享链接。 */
    shareLinkOtherId: string;
    /** 同一候选下的自有分享。 */
    cloudShareId: string;
    /** 被投诉分享在提供方侧的标识与链接（用于断言发布载荷）。 */
    revokedShareId: string;
    revokedShareUrl: string;
    otherShareId: string;
    otherShareUrl: string;
}

/** 假执行器：只做远端动作并返回收据，不写库。 */
function fakeExecutor(): TakedownExecutor & { calls: string[] } {
    const calls: string[] = [];
    return {
        calls,
        async execute(action) {
            calls.push(`${action.actionType}:${action.targetType}:${action.targetId ?? ''}`);
            return { receiptRef: 'fake:ok' };
        },
    };
}

async function insertCandidateFixture(database: pg.Pool, label: string): Promise<Fixture> {
    const sourceId = (await database.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', $1) RETURNING id`,
    [`p0-03-source-${label}`])).rows[0].id as string;
    const candidateId = (await database.query(`INSERT INTO resource_candidates
        (source_id, external_key, title, resource_type, status)
        VALUES ($1, $2, $3, 'movie', 'approved') RETURNING id`,
    [sourceId, `p0-03-candidate-${label}`, `P0-03 标题-${label}`])).rows[0].id as string;
    const masterId = (await database.query(`INSERT INTO resource_masters (master_key, title, normalized_title, resource_type)
        VALUES ($1, $1, $1, 'movie') RETURNING id`, [`p0-03-master-${label}`])).rows[0].id as string;
    const editionId = (await database.query(`INSERT INTO resource_editions (master_id, edition_key, label)
        VALUES ($1, $2, $2) RETURNING id`, [masterId, `p0-03-edition-${label}`])).rows[0].id as string;
    await database.query(`INSERT INTO resource_master_bindings (master_id, edition_id, candidate_id, binding_kind, state)
        VALUES ($1, $2, $3, 'PRIMARY', 'active')`, [masterId, editionId, candidateId]);
    const bindingId = (await database.query(`INSERT INTO resource_publication_bindings
        (site_key, master_id, candidate_id, external_key, publish_revision, applied_revision, state)
        VALUES ('default', $1, $2, $3, 1, 1, 'active') RETURNING id`,
    [masterId, candidateId, `tg-vault:master:${masterId}`])).rows[0].id as string;

    const assetSetId = (await database.query(`INSERT INTO resource_asset_sets
        (candidate_id, edition_id, kind, version, content_fingerprint, status, is_current)
        VALUES ($1, $2, 'ORIGINAL', 1, $3, 'BUILDING', false) RETURNING id`,
    [candidateId, editionId, `sha256:${'a'.repeat(64)}`])).rows[0].id as string;
    await database.query(`INSERT INTO resource_assets (asset_set_id, relative_path, file_name, size_bytes, sha256)
        VALUES ($1, 'movie.mkv', 'movie.mkv', 1024, $2)`, [assetSetId, 'b'.repeat(64)]);
    // 成品资产集必须带完整清单才能置 READY（库内触发器保护）。
    await database.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [assetSetId]);

    const accountId = (await database.query(`INSERT INTO storage_accounts (type, name, config, is_active)
        VALUES ('baidu', $1, '{}'::jsonb, true) RETURNING id`,
    [`p0-03-account-${label}`])).rows[0].id as string;
    const planId = (await database.query(`INSERT INTO resource_distribution_plans
        (candidate_id, asset_set_id, asset_kind, idempotency_key, state)
        VALUES ($1, $2, 'ORIGINAL', $3, 'READY_FOR_REVIEW') RETURNING id`,
    [candidateId, assetSetId, `p0-03-plan-${label}`])).rows[0].id as string;

    const links: Array<{ id: string; shareId: string; shareUrl: string }> = [];
    for (const suffix of ['a', 'b']) {
        const taskId = `p0-03-task-${label}-${suffix}`;
        await database.query(`INSERT INTO transfer_tasks (source_type, id, kind, title, status)
            VALUES ('resource_distribution', $1, 'distribution', $2, 'completed')`, [taskId, `任务 ${taskId}`]);
        const targetId = (await database.query(`INSERT INTO resource_distribution_targets
            (plan_id, asset_kind, provider, storage_account_id, target_folder, transfer_mode, transfer_task_id,
             state, provider_item_id, verified_at, content_fingerprint, file_count, total_size_bytes)
            VALUES ($1, 'ORIGINAL', 'baidu', $2, $3, 'REMOTE_COPY', $4, 'READY', $5, now(), $6, 1, 1024)
            RETURNING id`,
        [planId, accountId, `/p0-03-${suffix}`, taskId, `file-${suffix}`, `sha256:${'c'.repeat(64)}`])).rows[0].id as string;
        const shareId = `p0-03-share-${label}-${suffix}`;
        const shareUrl = `https://pan.baidu.com/s/${shareId}`;
        const linkId = (await database.query(`INSERT INTO resource_share_links
            (target_id, provider, share_id, share_url, share_revision, state, last_checked_at)
            VALUES ($1, 'baidu', $2, $3, '1', 'READY', now()) RETURNING id`,
        [targetId, shareId, shareUrl])).rows[0].id as string;
        links.push({ id: linkId as string, shareId, shareUrl });
    }

    // 自有分享按 (candidate_id, provider) 唯一：同一候选同一网盘只有一个自有分享。
    const cloudShareId = (await database.query(`INSERT INTO resource_cloud_shares
        (candidate_id, provider, account_label, folder, task_id, state, share_id, share_url, verified_at)
        VALUES ($1, 'quark', 'p0-03-account', '/p0-03', $2, 'ready', $3, $4, now()) RETURNING id`,
    [candidateId, `p0-03-cloud-task-${label}`, `p0-03-cloud-${label}`,
        `https://pan.quark.cn/s/p0-03-cloud-${label}`])).rows[0].id as string;

    return {
        candidateId,
        masterId,
        bindingId,
        assetSetId,
        shareLinkId: links[0].id,
        shareLinkOtherId: links[1].id,
        cloudShareId: cloudShareId as string,
        revokedShareId: links[0].shareId,
        revokedShareUrl: links[0].shareUrl,
        otherShareId: links[1].shareId,
        otherShareUrl: links[1].shareUrl,
    };
}

/** 只有自有分享的候选（没有当前资产集，发布来源落在自有分享分支）。 */
async function insertCloudShareCandidate(
    database: pg.Pool,
    label: string,
    providers: Array<'quark' | 'baidu'>,
): Promise<{ candidateId: string; shares: Array<{ id: string; url: string }> }> {
    const sourceId = (await database.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', $1) RETURNING id`,
    [`p0-03-cloud-source-${label}`])).rows[0].id as string;
    const candidateId = (await database.query(`INSERT INTO resource_candidates
        (source_id, external_key, title, resource_type, status)
        VALUES ($1, $2, $3, 'movie', 'approved') RETURNING id`,
    [sourceId, `p0-03-cloud-candidate-${label}`, `P0-03 云端标题-${label}`])).rows[0].id as string;
    const shares: Array<{ id: string; url: string }> = [];
    for (const provider of providers) {
        const key = `p0-03-${label}-${provider}`;
        const url = provider === 'baidu' ? `https://pan.baidu.com/s/${key}` : `https://pan.quark.cn/s/${key}`;
        const id = (await database.query(`INSERT INTO resource_cloud_shares
            (candidate_id, provider, account_label, folder, task_id, state, share_id, share_url, verified_at)
            VALUES ($1, $2, 'p0-03-account', '/p0-03', $3, 'ready', $4, $5, now()) RETURNING id`,
        [candidateId, provider, `p0-03-cloud-task-${label}-${provider}`, `sid-${provider}`, url])).rows[0].id as string;
        shares.push({ id: id as string, url });
    }
    return { candidateId, shares };
}

/** 走一遍完整的投诉下架流程：核实冻结 → 生成处置计划 → 逐项执行。 */
async function runShareComplaint(
    database: pg.Pool,
    scopeId: string,
    label: string,
): Promise<{ requestId: string; actions: Array<{ actionType: string; targetType: string; targetId: string | null }>; executor: TakedownExecutor }> {
    const requestId = (await database.query(
        `INSERT INTO resource_takedown_requests
            (request_no, origin, scope_type, scope_id, reason_code, evidence)
         VALUES ($1, 'rights_holder', 'share', $2, 'DMCA', '{"note":"脱敏证据摘要"}') RETURNING id`,
    [`TD-P003-${label}-${Date.now()}-${randomBytes(3).toString('hex')}`, scopeId])).rows[0].id as string;
    await verifyTakedownRequest(requestId, database, { actor: 'operator-p0' });
    const planned = await planTakedownExecution(requestId, database);
    const executor = fakeExecutor();
    for (const action of planned.actions) {
        const executed = await executeTakedownAction(action.id, database, { actor: 'operator-p0', executor });
        assert.equal(executed.state, 'succeeded', `${action.actionType} 应当执行成功`);
    }
    return { requestId, actions: planned.actions, executor };
}

test('P0-03 撤销被投诉的分享链接后落本地投影，发布选源排除它但保留其它分享', async () => {
    await withScratchDatabase(async database => {
        const fixture = await insertCandidateFixture(database, 'link');
        const { actions } = await runShareComplaint(database, fixture.shareLinkId, 'link');

        // 处置清单只含「冻结这一个分享」与「撤销这一个分享」。
        assert.deepEqual(actions.map(action => [action.actionType, action.targetType, action.targetId]), [
            ['FREEZE', 'share', fixture.shareLinkId],
            ['REVOKE_SHARE', 'share_link', fixture.shareLinkId],
        ]);

        // 投影：被撤销的分享落 REVOKED + revoked_at。
        const revoked = (await database.query(`SELECT state, revoked_at FROM resource_share_links WHERE id = $1`,
        [fixture.shareLinkId])).rows[0];
        assert.equal(revoked.state, 'REVOKED');
        assert.ok(revoked.revoked_at, '撤销必须落 revoked_at');

        // 同一候选下的另一条分享链接不得被牵连。
        const other = (await database.query(`SELECT state, revoked_at FROM resource_share_links WHERE id = $1`,
        [fixture.shareLinkOtherId])).rows[0];
        assert.equal(other.state, 'READY');
        assert.equal(other.revoked_at, null);
        // 自有分享不得被牵连。
        const cloud = (await database.query(`SELECT state FROM resource_cloud_shares WHERE id = $1`,
        [fixture.cloudShareId])).rows[0];
        assert.equal(cloud.state, 'ready', '自有分享不得被牵连');

        // 资产集与发布绑定不得被牵连（撤销一个分享不等于下架整篇）。
        const assetSet = (await database.query(`SELECT status, is_current FROM resource_asset_sets WHERE id = $1`,
        [fixture.assetSetId])).rows[0];
        assert.deepEqual(assetSet, { status: 'READY', is_current: true });
        const binding = (await database.query(`SELECT state, frozen_at FROM resource_publication_bindings WHERE id = $1`,
        [fixture.bindingId])).rows[0];
        assert.equal(binding.state, 'active');
        assert.equal(binding.frozen_at, null);

        // 撤销 ≠ 解冻：share 级冻结记录仍然是 frozen。
        const freeze = (await database.query(`SELECT state, scope_type, scope_id FROM resource_freeze_records
            WHERE scope_type = 'share' AND scope_id = $1`, [fixture.shareLinkId])).rows[0];
        assert.ok(freeze, '必须存在 share 级冻结记录');
        assert.equal(freeze.state, 'frozen');
        assert.equal(freeze.scope_id, fixture.shareLinkId);

        // 发布选源：被投诉的分享不再入选，另一条分享照常入选。
        const event = await createHaloPublishEvent(fixture.candidateId, database);
        const payload = event.payload as HaloPublishPayload;
        const shareIds = payload.sources.map(source => source.shareId);
        const shareUrls = payload.sources.map(source => source.shareUrl);
        assert.ok(!shareIds.includes(fixture.revokedShareId), '被投诉的分享不得再被发布');
        assert.ok(!shareUrls.includes(fixture.revokedShareUrl), '被投诉的分享链接不得再被发布');
        assert.ok(shareIds.includes(fixture.otherShareId), '同候选的其它分享必须仍可发布');
        assert.ok(shareUrls.includes(fixture.otherShareUrl));
    }, { lockTimeoutMs: 5000 });
});

test('P0-03 撤销自有分享后落 removed 投影，且不再被选为发布来源', async () => {
    await withScratchDatabase(async database => {
        const { candidateId, shares } = await insertCloudShareCandidate(database, 'cloud', ['quark', 'baidu']);
        const revokedShareId = shares[1].id;
        const { actions } = await runShareComplaint(database, revokedShareId, 'cloud');

        assert.deepEqual(actions.map(action => [action.actionType, action.targetType, action.targetId]), [
            ['FREEZE', 'share', revokedShareId],
            ['REVOKE_SHARE', 'cloud_share', revokedShareId],
        ]);

        // 投影：自有分享落 removed；另一条自有分享不受牵连。
        const revoked = (await database.query(`SELECT state FROM resource_cloud_shares WHERE id = $1`,
        [revokedShareId])).rows[0];
        assert.equal(revoked.state, 'removed');
        const other = (await database.query(`SELECT state FROM resource_cloud_shares WHERE id = $1`,
        [shares[0].id])).rows[0];
        assert.equal(other.state, 'ready');

        // 发布选源：被撤销的自有分享不再入选，另一条照常入选。
        const event = await createHaloPublishEvent(candidateId, database);
        const payload = event.payload as HaloPublishPayload;
        const shareUrls = payload.sources.map(source => source.shareUrl);
        assert.ok(!shareUrls.includes(shares[1].url), '被撤销的自有分享不得再被发布');
        assert.ok(shareUrls.includes(shares[0].url), '另一条自有分享必须仍可发布');
    }, { lockTimeoutMs: 5000 });
});

test('P0-03 唯一被撤销的自有分享让候选失去发布来源', async () => {
    await withScratchDatabase(async database => {
        const { candidateId, shares } = await insertCloudShareCandidate(database, 'only', ['quark']);
        await runShareComplaint(database, shares[0].id, 'only');
        await assert.rejects(createHaloPublishEvent(candidateId, database), { statusCode: 409, code: 'NO_HEALTHY_SHARE' });
        const count = (await database.query('SELECT count(*)::int AS count FROM resource_halo_publish_outbox')).rows[0].count;
        assert.equal(count, 0, '没有可发布来源时不得产生发布事件');
    }, { lockTimeoutMs: 5000 });
});
