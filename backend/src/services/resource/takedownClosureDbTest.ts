import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { PoolClient } from 'pg';
import { withScratchDatabaseVersions } from '../../db/scratchDatabase.js';
import { HaloPublicationServiceError, submitPublishIntent } from './haloPublicationBindingService.js';
import {
    closeTakedownRequest,
    completeTakedownRequest,
    createTakedownRequest,
    executeTakedownAction,
    findActiveFreeze,
    freezeScope,
    getFreezeRecord,
    getTakedownClosure,
    listFreezeRecords,
    listTakedownClosure,
    listTakedownMetrics,
    planTakedownExecution,
    rejectTakedownRequest,
    releaseFreeze,
    TakedownClosureError,
    verifyTakedownRequest,
    type TakedownExecutor,
} from './takedownClosureService.js';

/**
 * M3 冻结与投诉下架闭环的数据库级验收用例。
 *
 * 覆盖：
 * - M3-01 核实工单 → 工单冻结、冻结记录、发布绑定同步冻结、指标与审计；
 * - M3-02 冻结优先：冻结后发布意图被拒（FROZEN）；
 * - M3-03 重复冻结幂等（同一范围只有一条有效冻结）；
 * - M3-04 显式解冻：必须带确认与原因，解冻后仍需更高发布版本；
 * - M3-05 下架动作清单幂等且类型齐全；
 * - M3-06 逐项处置：成功 / 失败 / 结果未知；
 * - M3-07 工单闭环：动作未完成不得置为已下架；
 * - M3-08 拒绝与关闭的状态流转；
 * - M3-09 表约束生效；
 * - M3-10 读模型不泄露联系方式原文与完整分享链接；
 * - M3-11 受理即建指标行：未核实即执行时冻结归属工单、失败码与冻结时长照样落账。
 */

const hex = (seed: string) => createHash('sha256').update(seed).digest('hex');

async function insertSource(client: PoolClient, name: string): Promise<string> {
    const result = await client.query(
        `INSERT INTO resource_sources (kind, name) VALUES ('test', $1) RETURNING id`, [name]);
    return String(result.rows[0].id);
}

async function insertCandidate(
    client: PoolClient,
    input: { sourceId: string; externalKey: string; title: string; coverUrl?: string | null },
): Promise<string> {
    const result = await client.query(
        `INSERT INTO resource_candidates (source_id, external_key, title, status, cover_url)
         VALUES ($1, $2, $3, 'approved', $4) RETURNING id`,
        [input.sourceId, input.externalKey, input.title, input.coverUrl ?? null]);
    return String(result.rows[0].id);
}

async function insertMaster(client: PoolClient, key: string): Promise<string> {
    const result = await client.query(
        `INSERT INTO resource_masters (master_key, title, normalized_title, resource_type)
         VALUES ($1, $1, $1, 'video') RETURNING id`, [key]);
    return String(result.rows[0].id);
}

async function insertEdition(client: PoolClient, masterId: string, key: string): Promise<string> {
    const result = await client.query(
        `INSERT INTO resource_editions (master_id, edition_key, label) VALUES ($1, $2, $3) RETURNING id`,
        [masterId, key, key]);
    return String(result.rows[0].id);
}

async function insertMasterBinding(
    client: PoolClient,
    input: { masterId: string; editionId: string; candidateId: string },
): Promise<string> {
    const result = await client.query(
        `INSERT INTO resource_master_bindings (master_id, edition_id, candidate_id, binding_kind, scope_key, state)
         VALUES ($1, $2, $3, 'PRIMARY', 'default', 'active') RETURNING id`,
        [input.masterId, input.editionId, input.candidateId]);
    return String(result.rows[0].id);
}

/** READY 夹具：先建 BUILDING 资产集，补齐清单后转 READY。 */
async function insertReadyAssetSet(
    client: PoolClient,
    input: { candidateId: string; editionId: string; seed: string },
): Promise<string> {
    const set = await client.query(
        `INSERT INTO resource_asset_sets (candidate_id, edition_id, kind, version, content_fingerprint, status)
         VALUES ($1, $2, 'ORIGINAL', 1, $3, 'BUILDING') RETURNING id`,
        [input.candidateId, input.editionId, `sha256:${hex(input.seed)}`]);
    const assetSetId = String(set.rows[0].id);
    await client.query(
        `INSERT INTO resource_assets (asset_set_id, relative_path, file_name, size_bytes, sha256)
         VALUES ($1, 'demo/第01集.mp4', '第01集.mp4', 1024, $2)`,
        [assetSetId, hex(`${input.seed}-file`)]);
    await client.query(
        `UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [assetSetId]);
    return assetSetId;
}

async function insertPublicationBinding(
    client: PoolClient,
    input: {
        siteKey: string;
        masterId: string;
        candidateId: string;
        publishRevision: number;
        appliedRevision: number;
        state: string;
    },
): Promise<string> {
    const result = await client.query(
        `INSERT INTO resource_publication_bindings
            (site_key, master_id, candidate_id, external_key, publish_revision, applied_revision, state)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [input.siteKey, input.masterId, input.candidateId, `tg-vault:master:${input.masterId}`,
            input.publishRevision, input.appliedRevision, input.state]);
    return String(result.rows[0].id);
}

async function insertPublicationItem(
    client: PoolClient,
    input: { bindingId: string; publishRevision: number; sourceKey: string; editionId: string; assetSetId: string },
): Promise<void> {
    await client.query(
        `INSERT INTO resource_publication_items
            (binding_id, publish_revision, source_key, edition_id, asset_set_id, manifest_digest, share_ref, share_revision)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 1)`,
        [input.bindingId, input.publishRevision, input.sourceKey, input.editionId, input.assetSetId,
            `sha256:${hex(input.sourceKey)}`, `verified-share-${input.sourceKey}-v1`]);
}

async function insertStorageAccount(client: PoolClient, name: string): Promise<string> {
    const result = await client.query(
        `INSERT INTO storage_accounts (type, name, config, is_active) VALUES ('pan_baidu', $1, '{}'::jsonb, true) RETURNING id`, [name]);
    return String(result.rows[0].id);
}

async function insertTransferTask(client: PoolClient, id: string): Promise<void> {
    await client.query(
        `INSERT INTO transfer_tasks (source_type, id, kind, title, status)
         VALUES ('resource_distribution', $1::varchar, 'distribution', $2::text, 'pending')`, [id, `转存任务 ${id}`]);
}

async function insertDistributionPlan(
    client: PoolClient,
    input: { candidateId: string; assetSetId: string; idempotencyKey: string },
): Promise<string> {
    const result = await client.query(
        `INSERT INTO resource_distribution_plans (candidate_id, asset_set_id, asset_kind, idempotency_key, state)
         VALUES ($1, $2, 'ORIGINAL', $3, 'QUEUED') RETURNING id`,
        [input.candidateId, input.assetSetId, input.idempotencyKey]);
    return String(result.rows[0].id);
}

async function insertDistributionTarget(
    client: PoolClient,
    input: { planId: string; storageAccountId: string; transferTaskId: string },
): Promise<string> {
    await insertTransferTask(client, input.transferTaskId);
    const result = await client.query(
        `INSERT INTO resource_distribution_targets
            (plan_id, asset_kind, provider, storage_account_id, target_folder, transfer_mode, transfer_task_id, state)
         VALUES ($1, 'ORIGINAL', 'baidu', $2, '/takedown-fixture', 'REMOTE_COPY', $3, 'WAITING') RETURNING id`,
        [input.planId, input.storageAccountId, input.transferTaskId]);
    return String(result.rows[0].id);
}

async function insertShareLink(
    client: PoolClient,
    input: { targetId: string; shareId: string },
): Promise<string> {
    const result = await client.query(
        `INSERT INTO resource_share_links (target_id, provider, share_id, share_url, share_revision, state, last_checked_at)
         VALUES ($1, 'baidu', $2, $3, '1', 'READY', now()) RETURNING id`,
        [input.targetId, input.shareId, `https://pan.baidu.com/s/${input.shareId}`]);
    return String(result.rows[0].id);
}

async function insertCloudShare(
    client: PoolClient,
    input: { candidateId: string; taskId: string },
): Promise<string> {
    const result = await client.query(
        `INSERT INTO resource_cloud_shares (candidate_id, provider, account_label, folder, task_id, state)
         VALUES ($1, 'baidu', 'fixture-account', '/takedown-fixture', $2, 'pending') RETURNING id`,
        [input.candidateId, input.taskId]);
    return String(result.rows[0].id);
}

async function insertTakedownRequest(
    client: PoolClient,
    input: { requestNo: string; scopeType: string; scopeId: string; reasonCode?: string },
): Promise<string> {
    const result = await client.query(
        `INSERT INTO resource_takedown_requests
            (request_no, origin, scope_type, scope_id, reason_code, evidence, contact_ciphertext, deadline_at)
         VALUES ($1, 'rights_holder', $2, $3, $4, '{"note":"脱敏证据摘要"}', 'fixture-cipher-text', now() + interval '3 days')
         RETURNING id`,
        [input.requestNo, input.scopeType, input.scopeId, input.reasonCode ?? 'DMCA']);
    return String(result.rows[0].id);
}

/** 一套完整的可处置场景：来源 → 候选 → 主档 → 发行版本 → 资产集 → 发布绑定 → 分享与副本。 */
interface Scenario {
    sourceId: string;
    candidateId: string;
    masterId: string;
    editionId: string;
    assetSetId: string;
    bindingId: string;
    cloudShareId: string;
    shareLinkId: string;
    distributionTargetId: string;
}

async function createScenario(client: PoolClient, label: string): Promise<Scenario> {
    const sourceId = await insertSource(client, `source-${label}`);
    const candidateId = await insertCandidate(client, {
        sourceId,
        externalKey: `candidate-${label}`,
        title: `标题-${label}`,
        coverUrl: `https://cdn.example.com/cover-${label}.jpg`,
    });
    const masterId = await insertMaster(client, `master-${label}`);
    const editionId = await insertEdition(client, masterId, `edition-${label}`);
    await insertMasterBinding(client, { masterId, editionId, candidateId });
    const assetSetId = await insertReadyAssetSet(client, { candidateId, editionId, seed: label });
    const bindingId = await insertPublicationBinding(client, {
        siteKey: 'default',
        masterId,
        candidateId,
        publishRevision: 1,
        appliedRevision: 1,
        state: 'active',
    });
    await insertPublicationItem(client, {
        bindingId,
        publishRevision: 1,
        sourceKey: `entry-${label}`,
        editionId,
        assetSetId,
    });
    const storageAccountId = await insertStorageAccount(client, `account-${label}`);
    const planId = await insertDistributionPlan(client, {
        candidateId,
        assetSetId,
        idempotencyKey: `plan-${label}`,
    });
    const distributionTargetId = await insertDistributionTarget(client, {
        planId,
        storageAccountId,
        transferTaskId: `task-${label}`,
    });
    const shareLinkId = await insertShareLink(client, {
        targetId: distributionTargetId,
        shareId: `share${label.replace(/[^a-z0-9]/gi, '')}`,
    });
    const cloudShareId = await insertCloudShare(client, { candidateId, taskId: `cloud-task-${label}` });
    return {
        sourceId, candidateId, masterId, editionId, assetSetId, bindingId,
        cloudShareId, shareLinkId, distributionTargetId,
    };
}

const succeedingExecutor: TakedownExecutor = {
    execute: async () => ({ receiptRef: 'receipt-ok' }),
};
const failingExecutor: TakedownExecutor = {
    execute: async () => {
        throw Object.assign(new Error('远端拒绝下线'), { code: 'E_REMOTE_REJECT' });
    },
};
const unknownExecutor: TakedownExecutor = {
    execute: async () => {
        throw Object.assign(new Error('写请求超时，远端结果未知'), { code: 'ETIMEDOUT' });
    },
};

test('M3 冻结与投诉下架闭环：数据库级验收', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabaseVersions(
        // 2026121610 提供运维事件表：下架失败会登记运维事件。
        ['2026121601', '2026121602', '2026121603', '2026121604', '2026121605', '2026121609', '2026121610'],
        async database => {
            const client = await database.connect();
            try {
                await test('M3-01 核实工单：工单冻结、冻结记录写入、发布绑定同步冻结、指标与审计齐备', async () => {
                    const scenario = await createScenario(client, 'm301');
                    const requestId = await insertTakedownRequest(client, {
                        requestNo: 'TD-M301',
                        scopeType: 'master',
                        scopeId: scenario.masterId,
                    });

                    const result = await verifyTakedownRequest(requestId, database, {
                        actor: 'operator-a',
                        note: '已核对权利证据',
                    });

                    assert.equal(result.request.state, 'frozen');
                    assert.equal(result.freeze.state, 'frozen');
                    assert.equal(result.freeze.scopeType, 'master');
                    assert.equal(result.freeze.scopeId, scenario.masterId);
                    assert.equal(result.freeze.takedownRequestId, requestId);
                    assert.equal(result.freeze.frozenBy, 'operator-a');
                    assert.equal(result.freeze.restorationRequired, true);
                    assert.equal(result.request.evidenceSummary?.note, '脱敏证据摘要');

                    // 工单摘要只记录脱敏信息，不得包含联系方式原文。
                    const summary = JSON.stringify(result.request.actionSummaries);
                    assert.ok(!summary.includes('contact_ciphertext'));
                    assert.ok(!summary.includes('fixture-cipher-text'));

                    const bindings = await client.query(
                        `SELECT frozen_at, frozen_reason, state FROM resource_publication_bindings WHERE id = $1`,
                        [scenario.bindingId]);
                    assert.ok(bindings.rows[0].frozen_at, '发布绑定的 frozen_at 必须写入');
                    assert.equal(bindings.rows[0].frozen_reason, 'DMCA');
                    assert.equal(bindings.rows[0].state, 'frozen');

                    const metrics = await client.query(
                        `SELECT frozen_at, minutes_to_freeze, minutes_to_takedown FROM resource_takedown_metrics
                         WHERE takedown_request_id = $1`, [requestId]);
                    assert.equal(metrics.rows.length, 1);
                    assert.ok(metrics.rows[0].frozen_at);
                    assert.ok(Number(metrics.rows[0].minutes_to_freeze) >= 0);
                    assert.equal(metrics.rows[0].minutes_to_takedown, null);

                    const audit = await client.query(
                        `SELECT action, actor_type FROM resource_audit_events
                         WHERE entity_type = 'resource_takedown_request' AND entity_id = $1`, [requestId]);
                    assert.ok(audit.rows.some(row => row.action === 'verify_and_freeze' && row.actor_type === 'operator'));
                });

                await test('M3-02 冻结优先：冻结主档后发布意图被拒（FROZEN）', async () => {
                    const scenario = await createScenario(client, 'm302');
                    const requestId = await insertTakedownRequest(client, {
                        requestNo: 'TD-M302',
                        scopeType: 'master',
                        scopeId: scenario.masterId,
                    });
                    await verifyTakedownRequest(requestId, database, { actor: 'operator-b' });

                    await assert.rejects(
                        () => submitPublishIntent(database, {
                            siteKey: 'default',
                            bindingId: scenario.bindingId,
                            operation: 'PUBLISH',
                            actor: 'operator-b',
                            sources: [{ sourceKey: `entry-m302`, shareRevision: '1', shareRef: 'verified-share-entry-m302-v1' }],
                        }),
                        (error: unknown) => {
                            assert.ok(error instanceof HaloPublicationServiceError);
                            assert.equal(error.statusCode, 409);
                            assert.ok(error.reasonCodes.includes('FROZEN'));
                            return true;
                        },
                    );

                    // 被拒的发布不得推进发布版本。
                    const bindings = await client.query(
                        `SELECT publish_revision FROM resource_publication_bindings WHERE id = $1`, [scenario.bindingId]);
                    assert.equal(Number(bindings.rows[0].publish_revision), 1);
                });

                await test('M3-03 重复冻结幂等：同一范围只保留一条有效冻结', async () => {
                    const scenario = await createScenario(client, 'm303');
                    const requestId = await insertTakedownRequest(client, {
                        requestNo: 'TD-M303',
                        scopeType: 'master',
                        scopeId: scenario.masterId,
                    });
                    const first = await verifyTakedownRequest(requestId, database, { actor: 'operator-c' });
                    const second = await verifyTakedownRequest(requestId, database, { actor: 'operator-c' });
                    assert.equal(second.freeze.id, first.freeze.id);

                    const records = await client.query(
                        `SELECT count(*)::int AS count FROM resource_freeze_records
                         WHERE scope_type = 'master' AND scope_id = $1 AND state = 'frozen'`, [scenario.masterId]);
                    assert.equal(records.rows[0].count, 1);

                    // 独立冻结入口同样幂等。
                    const standalone = await freezeScope({
                        scopeType: 'master',
                        scopeId: scenario.masterId,
                        reasonCode: 'DMCA',
                    }, database, { actor: 'operator-c' });
                    assert.equal(standalone.id, first.freeze.id);

                    await assert.rejects(() => client.query(
                        `INSERT INTO resource_freeze_records (scope_type, scope_id, state, reason_code, frozen_by)
                         VALUES ('master', $1, 'frozen', 'DMCA', 'operator-c')`, [scenario.masterId]),
                    /resource_freeze_records_active_scope_idx/);
                });

                await test('M3-04 显式解冻：必须带确认与原因；解冻后仍需更高发布版本', async () => {
                    const scenario = await createScenario(client, 'm304');
                    const requestId = await insertTakedownRequest(client, {
                        requestNo: 'TD-M304',
                        scopeType: 'master',
                        scopeId: scenario.masterId,
                    });
                    const verified = await verifyTakedownRequest(requestId, database, { actor: 'operator-d' });

                    await assert.rejects(
                        () => releaseFreeze(verified.freeze.id, database, { actor: 'operator-d', reason: '误判', confirmed: false }),
                        (error: unknown) => error instanceof TakedownClosureError && error.code === 'FREEZE_RELEASE_NOT_CONFIRMED',
                    );
                    await assert.rejects(
                        () => releaseFreeze(verified.freeze.id, database, { actor: 'operator-d', reason: '  ', confirmed: true }),
                        (error: unknown) => error instanceof TakedownClosureError && error.code === 'FREEZE_RELEASE_REASON_REQUIRED',
                    );

                    const released = await releaseFreeze(verified.freeze.id, database, {
                        actor: 'operator-d',
                        reason: '权利证据不成立',
                        confirmed: true,
                    });
                    assert.equal(released.state, 'released');
                    assert.equal(released.releasedBy, 'operator-d');
                    assert.equal(released.restorationRequired, true, '解除冻结不等于可以自动重新上线');

                    const bindings = await client.query(
                        `SELECT frozen_at, frozen_reason, state, applied_revision FROM resource_publication_bindings WHERE id = $1`,
                        [scenario.bindingId]);
                    assert.equal(bindings.rows[0].frozen_at, null);
                    assert.equal(bindings.rows[0].frozen_reason, null);
                    assert.equal(bindings.rows[0].state, 'active');

                    const active = await findActiveFreeze('master', scenario.masterId, database);
                    assert.equal(active, null);
                });

                await test('M3-05 下架动作清单幂等且类型齐全', async () => {
                    const scenario = await createScenario(client, 'm305');
                    const requestId = await insertTakedownRequest(client, {
                        requestNo: 'TD-M305',
                        scopeType: 'master',
                        scopeId: scenario.masterId,
                    });
                    await verifyTakedownRequest(requestId, database, { actor: 'operator-e' });

                    const planned = await planTakedownExecution(requestId, database);
                    const again = await planTakedownExecution(requestId, database);
                    assert.equal(planned.actions.length, again.actions.length, '重复规划不得重复创建动作');

                    const types = new Set(planned.actions.map(action => action.actionType));
                    for (const expected of [
                        'FREEZE', 'HIDE_HALO_ARTICLE', 'WITHDRAW_HALO_SOURCE', 'DISABLE_DOWNLOAD',
                        'REVOKE_SHARE', 'DELETE_PAN_COPY', 'QUARANTINE_ASSET', 'CLEAR_PUBLIC_PREVIEW',
                    ]) {
                        assert.ok(types.has(expected), `缺少动作类型 ${expected}`);
                    }
                    assert.ok(planned.actions.every(action => action.state === 'pending'));
                    assert.ok(planned.actions.every(action => action.attemptNo === 1));
                    assert.ok(planned.actions.every(action => action.targetId !== null));
                });

                await test('M3-06 逐项处置：成功 / 失败 / 结果未知分别落库', async () => {
                    const scenario = await createScenario(client, 'm306');
                    const requestId = await insertTakedownRequest(client, {
                        requestNo: 'TD-M306',
                        scopeType: 'master',
                        scopeId: scenario.masterId,
                    });
                    await verifyTakedownRequest(requestId, database, { actor: 'operator-f' });
                    const planned = await planTakedownExecution(requestId, database);

                    const succeeded = await executeTakedownAction(planned.actions[0].id, database, {
                        actor: 'operator-f',
                        executor: succeedingExecutor,
                    });
                    assert.equal(succeeded.state, 'succeeded');
                    assert.equal(succeeded.receiptRef, 'receipt-ok');
                    assert.equal(succeeded.attemptNo, 2);

                    const failed = await executeTakedownAction(planned.actions[1].id, database, {
                        actor: 'operator-f',
                        executor: failingExecutor,
                    });
                    assert.equal(failed.state, 'failed');
                    assert.equal(failed.errorCode, 'E_REMOTE_REJECT');
                    assert.ok(failed.finishedAt);

                    const unknown = await executeTakedownAction(planned.actions[2].id, database, {
                        actor: 'operator-f',
                        executor: unknownExecutor,
                    });
                    assert.equal(unknown.state, 'unknown');
                    assert.ok(unknown.finishedAt);

                    // 明确失败才进失败码；结果未知单列，不算成功。
                    const metrics = await client.query(
                        `SELECT failure_codes FROM resource_takedown_metrics WHERE takedown_request_id = $1`, [requestId]);
                    const codes = metrics.rows[0].failure_codes as string[];
                    assert.ok(codes.includes('E_REMOTE_REJECT'));
                    assert.ok(!codes.includes('ETIMEDOUT'));

                    // 结果未知的动作不得直接重发。
                    await assert.rejects(
                        () => executeTakedownAction(planned.actions[2].id, database, {
                            actor: 'operator-f',
                            executor: succeedingExecutor,
                        }),
                        (error: unknown) => error instanceof TakedownClosureError
                            && error.code === 'TAKEDOWN_ACTION_UNKNOWN_REQUIRES_REVIEW',
                    );
                });

                await test('M3-07 工单闭环：动作未完成不得置为已下架', async () => {
                    const scenario = await createScenario(client, 'm307');
                    const requestId = await insertTakedownRequest(client, {
                        requestNo: 'TD-M307',
                        scopeType: 'master',
                        scopeId: scenario.masterId,
                    });
                    await verifyTakedownRequest(requestId, database, { actor: 'operator-g' });
                    const planned = await planTakedownExecution(requestId, database);

                    await assert.rejects(
                        () => completeTakedownRequest(requestId, database, { actor: 'operator-g' }),
                        (error: unknown) => {
                            assert.ok(error instanceof TakedownClosureError);
                            assert.equal(error.code, 'TAKEDOWN_ACTIONS_INCOMPLETE');
                            assert.equal(error.statusCode, 409);
                            assert.ok(error.incompleteActions && error.incompleteActions.length === planned.actions.length);
                            return true;
                        },
                    );

                    for (const action of planned.actions) {
                        await executeTakedownAction(action.id, database, {
                            actor: 'operator-g',
                            executor: succeedingExecutor,
                        });
                    }

                    const completed = await completeTakedownRequest(requestId, database, { actor: 'operator-g' });
                    assert.equal(completed.request.state, 'taken_down');
                    assert.ok(completed.request.resolvedAt);
                    assert.ok(completed.metrics);
                    assert.ok(Number(completed.metrics.minutesToTakedown) >= 0);
                    assert.ok(completed.metrics.takedownCompletedAt);
                });

                await test('M3-08 拒绝与关闭：状态流转合法且拒绝会释放冻结', async () => {
                    const scenario = await createScenario(client, 'm308');
                    const requestId = await insertTakedownRequest(client, {
                        requestNo: 'TD-M308',
                        scopeType: 'master',
                        scopeId: scenario.masterId,
                    });
                    const verified = await verifyTakedownRequest(requestId, database, { actor: 'operator-h' });

                    await assert.rejects(
                        () => closeTakedownRequest(requestId, database, { actor: 'operator-h' }),
                        (error: unknown) => error instanceof TakedownClosureError && error.code === 'TAKEDOWN_NOT_CLOSABLE',
                    );
                    await assert.rejects(
                        () => rejectTakedownRequest(requestId, database, { actor: 'operator-h', note: '   ' }),
                        (error: unknown) => error instanceof TakedownClosureError && error.code === 'INVALID_INPUT',
                    );

                    const rejected = await rejectTakedownRequest(requestId, database, {
                        actor: 'operator-h',
                        note: '证据不成立',
                    });
                    assert.equal(rejected.state, 'rejected');
                    assert.ok(rejected.resolvedAt);

                    // 拒绝必须同时释放本次冻结。
                    const freeze = await getFreezeRecord(verified.freeze.id, database);
                    assert.equal(freeze.state, 'released');
                    assert.equal(freeze.releasedBy, 'operator-h');
                    assert.equal(freeze.restorationRequired, true);
                    const bindings = await client.query(
                        `SELECT frozen_at, state FROM resource_publication_bindings WHERE id = $1`, [scenario.bindingId]);
                    assert.equal(bindings.rows[0].frozen_at, null);
                    assert.equal(bindings.rows[0].state, 'active');

                    const closed = await closeTakedownRequest(requestId, database, { actor: 'operator-h', note: '归档' });
                    assert.equal(closed.state, 'closed');
                    assert.ok(closed.resolvedAt);

                    await assert.rejects(
                        () => closeTakedownRequest(requestId, database, { actor: 'operator-h' }),
                        (error: unknown) => error instanceof TakedownClosureError && error.code === 'TAKEDOWN_NOT_CLOSABLE',
                    );
                });

                await test('M3-09 表约束生效：非法状态与非法枚举被拒绝', async () => {
                    const requestId = await insertTakedownRequest(client, {
                        requestNo: 'TD-M309',
                        scopeType: 'master',
                        scopeId: '00000000-0000-4000-8000-000000000009',
                    });
                    await assert.rejects(() => client.query(
                        `INSERT INTO resource_freeze_records (scope_type, scope_id, state, reason_code, frozen_by)
                         VALUES ('unknown_scope', gen_random_uuid(), 'frozen', 'DMCA', 'operator')`),
                    /resource_freeze_records_scope_type_check/);
                    await assert.rejects(() => client.query(
                        `INSERT INTO resource_freeze_records (scope_type, scope_id, state, reason_code, frozen_by)
                         VALUES ('master', gen_random_uuid(), 'unfrozen', 'DMCA', 'operator')`),
                    /resource_freeze_records_state_check/);
                    await assert.rejects(() => client.query(
                        `INSERT INTO resource_takedown_actions (takedown_request_id, action_type, target_type, target_id, state)
                         VALUES ($1, 'NOT_AN_ACTION', 'master', gen_random_uuid(), 'pending')`, [requestId]),
                    /resource_takedown_actions_action_type_check/);
                    await assert.rejects(() => client.query(
                        `INSERT INTO resource_takedown_actions (takedown_request_id, action_type, target_type, target_id, state)
                         VALUES ($1, 'FREEZE', 'master', gen_random_uuid(), 'nonsense')`, [requestId]),
                    /resource_takedown_actions_state_check/);
                    await assert.rejects(() => client.query(
                        `INSERT INTO resource_takedown_metrics (takedown_request_id, minutes_to_freeze)
                         VALUES ($1, -1)`, [requestId]),
                    /resource_takedown_metrics_minutes_to_freeze_check/);
                    await assert.rejects(() => client.query(
                        `INSERT INTO resource_takedown_metrics (takedown_request_id, notification_refs)
                         VALUES ($1, '{"not":"an-array"}'::jsonb)`, [requestId]),
                    /resource_takedown_metrics_notification_refs_check/);
                });

                await test('M3-10 读模型：只给脱敏摘要，不下发联系方式原文与完整分享链接', async () => {
                    const scenario = await createScenario(client, 'm310');
                    const requestId = await insertTakedownRequest(client, {
                        requestNo: 'TD-M310',
                        scopeType: 'master',
                        scopeId: scenario.masterId,
                    });
                    await verifyTakedownRequest(requestId, database, { actor: 'operator-i' });
                    await planTakedownExecution(requestId, database);

                    const detail = await getTakedownClosure(requestId, database);
                    const detailText = JSON.stringify(detail);
                    assert.ok(!detailText.includes('contact_ciphertext'));
                    assert.ok(!detailText.includes('fixture-cipher-text'));
                    assert.ok(!detailText.includes('pan.baidu.com'));
                    assert.ok(!detailText.includes('extraction_code'));
                    assert.equal(detail.freezeRecords.length, 1);
                    assert.ok(detail.actions.length > 0);

                    const list = await listTakedownClosure({ state: 'frozen' }, database);
                    const item = list.find(entry => entry.requestId === requestId);
                    assert.ok(item, '工作台列表应包含该工单');
                    assert.ok(item.actionProgress.length > 0);
                    assert.equal(item.freezeState, 'frozen');
                    assert.ok(item.minutesToFreeze !== null);

                    const freezes = await listFreezeRecords({ scopeType: 'master', scopeId: scenario.masterId }, database);
                    assert.equal(freezes.length, 1);

                    const metrics = await listTakedownMetrics({}, database);
                    assert.ok(metrics.length >= 1);
                    assert.ok(metrics.every(entry => !JSON.stringify(entry).includes('fixture-cipher-text')));
                });

                await test('M3-11 受理即建指标行：未核实即执行时冻结归属工单、失败码与冻结时长照样落账', async () => {
                    const scenario = await createScenario(client, 'm311');

                    // 受理（生产写入口）：指标行当场建立。
                    const created = await createTakedownRequest({
                        scopeType: 'master',
                        scopeId: scenario.masterId,
                        origin: 'rights_holder',
                        reasonCode: 'DMCA',
                        evidence: { note: '脱敏证据摘要' },
                        actor: 'operator-k',
                    }, database);
                    assert.equal(created.created, true);
                    const requestId = created.request.id;

                    const accepted = await client.query(
                        `SELECT accepted_at, frozen_at, minutes_to_freeze FROM resource_takedown_metrics
                         WHERE takedown_request_id = $1`, [requestId]);
                    assert.equal(accepted.rows.length, 1, '受理即建立闭环指标行');
                    assert.ok(accepted.rows[0].accepted_at);
                    assert.equal(accepted.rows[0].frozen_at, null);
                    assert.equal(accepted.rows[0].minutes_to_freeze, null);

                    // 未核实即执行：FREEZE 动作成功后冻结必须归属工单，且受理→冻结时长落账。
                    // 执行器按生产实现的动作语义冻结范围（冻结是纯库内动作）。
                    const freezingExecutor: TakedownExecutor = {
                        execute: async action => {
                            const record = await freezeScope({
                                scopeType: action.targetType as never,
                                scopeId: action.targetId as string,
                                reasonCode: 'DMCA',
                            }, database);
                            return { receiptRef: `freeze:${record.id}` };
                        },
                    };
                    const plan = await planTakedownExecution(requestId, database);
                    const freezeAction = plan.actions.find(action => action.actionType === 'FREEZE');
                    assert.ok(freezeAction, '处置计划必须含冻结动作');
                    const executed = await executeTakedownAction(freezeAction.id, database, {
                        actor: 'operator-k',
                        executor: freezingExecutor,
                    });
                    assert.equal(executed.state, 'succeeded');

                    const frozen = await client.query(
                        `SELECT takedown_request_id, state FROM resource_freeze_records
                         WHERE scope_type = 'master' AND scope_id = $1`, [scenario.masterId]);
                    assert.equal(frozen.rows.length, 1);
                    assert.equal(frozen.rows[0].takedown_request_id, requestId, '执行器冻结的记录必须归属到工单');
                    assert.equal(frozen.rows[0].state, 'frozen');

                    const afterFreeze = await client.query(
                        `SELECT frozen_at, minutes_to_freeze FROM resource_takedown_metrics
                         WHERE takedown_request_id = $1`, [requestId]);
                    assert.ok(afterFreeze.rows[0].frozen_at, '冻结真实发生才记冻结时间');
                    assert.ok(Number(afterFreeze.rows[0].minutes_to_freeze) >= 0);

                    // 明确失败：失败码进入闭环指标（指标行已在，失败码不得丢失）。
                    const failing = plan.actions.find(action => action.actionType !== 'FREEZE');
                    assert.ok(failing, '处置计划必须含外部动作');
                    const failed = await executeTakedownAction(failing.id, database, {
                        actor: 'operator-k',
                        executor: failingExecutor,
                    });
                    assert.equal(failed.state, 'failed');
                    assert.equal(failed.errorCode, 'E_REMOTE_REJECT');

                    const codes = await client.query(
                        `SELECT failure_codes FROM resource_takedown_metrics WHERE takedown_request_id = $1`, [requestId]);
                    const recorded = codes.rows[0].failure_codes as string[];
                    assert.ok(recorded.includes('E_REMOTE_REJECT'), '失败码必须落账');

                    // 工作台读模型必须能看到冻结状态与冻结时长。
                    const closure = await listTakedownClosure({ scopeType: 'master' }, database);
                    const item = closure.find(entry => entry.requestId === requestId);
                    assert.ok(item);
                    assert.equal(item.freezeState, 'frozen');
                    assert.ok(item.minutesToFreeze !== null);
                });
            } finally {
                client.release();
            }
        },
    );
});
