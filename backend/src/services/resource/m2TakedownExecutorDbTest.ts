import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { PoolClient } from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import type { PanProvider, PanProviderName } from '../pan/panProvider.js';
import type { HaloCommandResponse, HaloPublicationClient } from './haloPublicationClient.js';
import {
    listPublicationKeys,
    listPublishStepAttempts,
    listPublishSteps,
} from './publicationConsoleService.js';
import {
    completeTakedownRequest,
    createTakedownRequest,
    executeTakedownAction,
    planTakedownExecution,
    TakedownClosureError,
    verifyTakedownRequest,
    type TakedownExecutor,
} from './takedownClosureService.js';
import { createTakedownExecutor } from './takedownExecutor.js';

/**
 * M2 下架工单创建入口与真实执行器的数据库级验收。
 *
 * 覆盖：
 * - 创建工单成功、工单号格式、审计写入；
 * - 同一范围 + 同一原因重复投诉幂等（复用未关闭工单）；
 * - 非法 scopeType / origin / scopeId 被拒；
 * - plan → execute → complete 全链路（假执行器）；
 * - 真实执行器：Halo 与网盘写调用次数可计数，库内 ID 不被当作提供方 shareId；
 * - `DELETE_PAN_COPY` 明确失败，不静默成功；
 * - 执行器明确失败落 `failed`，结果不可信落 `unknown`；
 * - 键空间、分步台账与步骤尝试的读取出口返回正确且已脱敏。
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
        `INSERT INTO resource_editions (master_id, edition_key, label) VALUES ($1, $2, $2) RETURNING id`,
        [masterId, key]);
    return String(result.rows[0].id);
}

async function insertMasterBinding(
    client: PoolClient,
    input: { masterId: string; editionId: string; candidateId: string },
): Promise<void> {
    await client.query(
        `INSERT INTO resource_master_bindings (master_id, edition_id, candidate_id, binding_kind, scope_key, state)
         VALUES ($1, $2, $3, 'PRIMARY', 'default', 'active')`,
        [input.masterId, input.editionId, input.candidateId]);
}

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
    await client.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [assetSetId]);
    return assetSetId;
}

async function insertPublicationBinding(
    client: PoolClient,
    input: { siteKey: string; masterId: string; candidateId: string; publishRevision: number },
): Promise<string> {
    const result = await client.query(
        `INSERT INTO resource_publication_bindings
            (site_key, master_id, candidate_id, external_key, publish_revision, applied_revision, state)
         VALUES ($1, $2, $3, $4, $5, $5, 'active') RETURNING id`,
        [input.siteKey, input.masterId, input.candidateId, `tg-vault:master:${input.masterId}`, input.publishRevision]);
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
    input: { candidateId: string; taskId: string; shareId?: string | null },
): Promise<string> {
    // state='ready' 要求 share_url 与 verified_at 都存在；夹具只关心撤销映射，故用 'unverified'。
    const result = await client.query(
        `INSERT INTO resource_cloud_shares (candidate_id, provider, account_label, folder, task_id, state, share_id)
         VALUES ($1, 'baidu', 'fixture-account', '/takedown-fixture', $2, 'unverified', $3) RETURNING id`,
        [input.candidateId, input.taskId, input.shareId ?? null]);
    return String(result.rows[0].id);
}

/** 一套完整的可处置场景。 */
interface Scenario {
    candidateId: string;
    masterId: string;
    editionId: string;
    assetSetId: string;
    bindingId: string;
    storageAccountId: string;
    distributionTargetId: string;
    shareLinkId: string;
    cloudShareId: string;
    sourceKey: string;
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
        siteKey: 'default', masterId, candidateId, publishRevision: 1,
    });
    const sourceKey = `entry-${label}`;
    await insertPublicationItem(client, {
        bindingId, publishRevision: 1, sourceKey, editionId, assetSetId,
    });
    const storageAccountId = await insertStorageAccount(client, `account-${label}`);
    const planId = await insertDistributionPlan(client, {
        candidateId, assetSetId, idempotencyKey: `plan-${label}`,
    });
    const distributionTargetId = await insertDistributionTarget(client, {
        planId, storageAccountId, transferTaskId: `task-${label}`,
    });
    const shareLinkId = await insertShareLink(client, {
        targetId: distributionTargetId,
        shareId: `share${label.replace(/[^a-z0-9]/gi, '')}`,
    });
    const cloudShareId = await insertCloudShare(client, {
        candidateId, taskId: `cloud-task-${label}`, shareId: `ownshare${label.replace(/[^a-z0-9]/gi, '')}`,
    });
    return {
        candidateId, masterId, editionId, assetSetId, bindingId, storageAccountId,
        distributionTargetId, shareLinkId, cloudShareId, sourceKey,
    };
}

/** 假 Halo 客户端：记录每次命令调用，便于断言外部写调用次数。 */
function fakeHaloClient(options: { status?: HaloCommandResponse['status']; httpStatus?: number } = {}) {
    const calls: Array<{ operation: string; bindingId: string; removeSourceKeys?: string[] }> = [];
    const client: HaloPublicationClient = {
        origin: 'https://halo.invalid',
        async getCapabilities() {
            throw new Error('未使用');
        },
        async getBinding() {
            throw new Error('未使用');
        },
        async getCommand() {
            throw new Error('未使用');
        },
        async submitCommand(input) {
            const payload = input.payload as Record<string, unknown>;
            calls.push({
                operation: String(payload.operation),
                bindingId: String(payload.bindingId),
                removeSourceKeys: Array.isArray(payload.removeSourceKeys)
                    ? (payload.removeSourceKeys as string[])
                    : undefined,
            });
            return {
                bindingId: String(payload.bindingId),
                operation: String(payload.operation),
                publishRevision: String(payload.publishRevision),
                payloadDigest: `sha256:${hex(String(payload.bindingId))}`,
                receiptId: `receipt-${calls.length}`,
                status: options.status ?? 'applied',
                steps: [],
                errorCode: null,
                highestAcceptedRevision: String(payload.publishRevision),
                appliedRevision: String(payload.publishRevision),
                appliedDigest: null,
                remoteVersion: null,
                manualLockVersion: String(payload.manualLockVersion),
                manualUnpublished: false,
                lockedFields: [],
                articleName: null,
                resourceName: null,
                slug: null,
                canonicalUrl: null,
                visible: null,
                downloadEnabled: null,
                sourceDigest: null,
                httpStatus: options.httpStatus ?? 200,
            };
        },
    };
    return { client, calls };
}

/** 假网盘提供方：记录撤销分享调用与参数。 */
function fakePanProvider(name: PanProviderName) {
    const calls: Array<{ accountRef: string; shareId: string }> = [];
    const provider = {
        name,
        capabilities: {
            remoteCopy: true, multipartUpload: true, resumeUpload: true, share: true,
            sharePassword: true, shareExpiration: true, providerHash: true,
        },
        async revokeShare(input: { accountRef: string; shareId: string }) {
            calls.push({ accountRef: input.accountRef, shareId: input.shareId });
        },
    } as unknown as PanProvider;
    return { provider, calls };
}

test('M2 下架工单创建与真实执行器：数据库级验收', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabase(async database => {
        const client = await database.connect();
        try {
            await test('创建工单成功：工单号可追溯、证据脱敏、审计齐备', async () => {
                const scenario = await createScenario(client, 'm2-create');
                const created = await createTakedownRequest({
                    scopeType: 'master',
                    scopeId: scenario.masterId,
                    origin: 'rights_holder',
                    reasonCode: 'DMCA',
                    evidence: { note: '权利证据', shareUrl: 'https://pan.baidu.com/s/secret', extractionCode: 'a8Bd' },
                    assignedTo: 'operator-a',
                    deadlineAt: new Date(Date.now() + 86_400_000).toISOString(),
                    actor: 'operator-a',
                }, database);

                assert.equal(created.created, true);
                assert.match(created.request.requestNo, /^TD-\d{8}-[0-9A-F]{8}$/);
                assert.equal(created.request.state, 'open');
                assert.equal(created.request.origin, 'rights_holder');
                assert.equal(created.request.assignedTo, 'operator-a');
                // 证据里的受限字段必须脱敏，联系方式列从不写入。
                assert.equal(created.request.evidenceSummary?.shareUrl, '[restricted]');
                assert.equal(created.request.evidenceSummary?.extractionCode, '[restricted]');
                assert.equal(created.request.evidenceSummary?.note, '权利证据');

                const stored = await client.query(
                    `SELECT contact_ciphertext, evidence FROM resource_takedown_requests WHERE id = $1`,
                    [created.request.id]);
                assert.equal(stored.rows[0].contact_ciphertext, null, '创建入口不得写入联系方式密文');
                assert.equal(stored.rows[0].evidence.shareUrl, '[restricted]');

                const audit = await client.query(
                    `SELECT action, actor_type FROM resource_audit_events
                     WHERE entity_type = 'resource_takedown_request' AND entity_id = $1`, [created.request.id]);
                assert.ok(audit.rows.some(row => row.action === 'create_takedown_request' && row.actor_type === 'operator'));
            });

            await test('重复投诉幂等：未关闭的同指纹工单直接复用', async () => {
                const scenario = await createScenario(client, 'm2-idem');
                const first = await createTakedownRequest({
                    scopeType: 'master', scopeId: scenario.masterId, origin: 'rights_holder',
                    reasonCode: 'DMCA', actor: 'operator-b',
                }, database);
                const second = await createTakedownRequest({
                    scopeType: 'master', scopeId: scenario.masterId, origin: 'operator',
                    reasonCode: 'DMCA', actor: 'operator-b',
                }, database);
                assert.equal(second.created, false);
                assert.equal(second.request.id, first.request.id);
                assert.equal(second.request.requestNo, first.request.requestNo);

                const count = await client.query(
                    `SELECT count(*)::int AS count FROM resource_takedown_requests
                     WHERE scope_type = 'master' AND scope_id = $1`, [scenario.masterId]);
                assert.equal(count.rows[0].count, 1, '重复投诉不得重复建单');
            });

            await test('非法 scopeType / origin / scopeId 被拒', async () => {
                const scenario = await createScenario(client, 'm2-invalid');
                await assert.rejects(
                    () => createTakedownRequest({
                        scopeType: 'unknown_scope', scopeId: scenario.masterId, origin: 'rights_holder',
                        reasonCode: 'DMCA', actor: 'operator-c',
                    }, database),
                    (error: unknown) => error instanceof TakedownClosureError && error.code === 'INVALID_INPUT',
                );
                await assert.rejects(
                    () => createTakedownRequest({
                        scopeType: 'master', scopeId: scenario.masterId, origin: 'unknown_origin',
                        reasonCode: 'DMCA', actor: 'operator-c',
                    }, database),
                    (error: unknown) => error instanceof TakedownClosureError && error.code === 'INVALID_INPUT',
                );
                await assert.rejects(
                    () => createTakedownRequest({
                        scopeType: 'master', scopeId: 'not-a-uuid', origin: 'rights_holder',
                        reasonCode: 'DMCA', actor: 'operator-c',
                    }, database),
                    (error: unknown) => error instanceof TakedownClosureError && error.code === 'INVALID_INPUT',
                );
                await assert.rejects(
                    () => createTakedownRequest({
                        scopeType: 'master', scopeId: scenario.masterId, origin: 'rights_holder',
                        reasonCode: '  ', actor: 'operator-c',
                    }, database),
                    (error: unknown) => error instanceof TakedownClosureError && error.code === 'INVALID_INPUT',
                );
                const count = await client.query(
                    `SELECT count(*)::int AS count FROM resource_takedown_requests WHERE reason_code = 'DMCA'
                     AND scope_id = $1`, [scenario.masterId]);
                assert.equal(count.rows[0].count, 0, '非法输入不得留下工单行');
            });

            await test('plan → execute → complete 全链路（假执行器）', async () => {
                const scenario = await createScenario(client, 'm2-chain');
                const created = await createTakedownRequest({
                    scopeType: 'master', scopeId: scenario.masterId, origin: 'platform',
                    reasonCode: 'DMCA', actor: 'operator-d',
                }, database);
                const verified = await verifyTakedownRequest(created.request.id, database, { actor: 'operator-d' });
                assert.equal(verified.request.state, 'frozen');

                const plan = await planTakedownExecution(created.request.id, database);
                const types = plan.actions.map(action => action.actionType);
                for (const expected of ['FREEZE', 'HIDE_HALO_ARTICLE', 'WITHDRAW_HALO_SOURCE', 'DISABLE_DOWNLOAD',
                    'REVOKE_SHARE', 'DELETE_PAN_COPY', 'QUARANTINE_ASSET', 'CLEAR_PUBLIC_PREVIEW']) {
                    assert.ok(types.includes(expected as never), `处置计划必须包含 ${expected}`);
                }

                let executed = 0;
                const succeedingExecutor: TakedownExecutor = {
                    async execute() {
                        executed += 1;
                        return { receiptRef: 'receipt-ok' };
                    },
                };
                for (const action of plan.actions) {
                    const result = await executeTakedownAction(action.id, database, {
                        actor: 'operator-d', executor: succeedingExecutor,
                    });
                    assert.equal(result.state, 'succeeded');
                }
                assert.equal(executed, plan.actions.length);

                const completed = await completeTakedownRequest(created.request.id, database, { actor: 'operator-d' });
                assert.equal(completed.request.state, 'taken_down');
                assert.ok(completed.metrics?.takedownCompletedAt);
            });

            await test('真实执行器：Halo 与网盘写调用次数可计数，库内 ID 不当作 shareId', async () => {
                const scenario = await createScenario(client, 'm2-real');
                const created = await createTakedownRequest({
                    scopeType: 'master', scopeId: scenario.masterId, origin: 'rights_holder',
                    reasonCode: 'DMCA', actor: 'operator-e',
                }, database);
                await verifyTakedownRequest(created.request.id, database, { actor: 'operator-e' });
                const plan = await planTakedownExecution(created.request.id, database);

                const halo = fakeHaloClient();
                const pan = fakePanProvider('baidu');
                const executor = createTakedownExecutor({
                    db: database,
                    resolveHaloClient: async () => halo.client,
                    resolvePanProvider: async () => pan.provider,
                    resolveCloudShareAccountRef: async () => scenario.storageAccountId,
                });
                for (const action of plan.actions) {
                    await executeTakedownAction(action.id, database, { actor: 'operator-e', executor });
                }

                // Halo 侧：隐藏文章、撤回来源、关闭下载各一条命令。
                assert.equal(halo.calls.length, 3, 'Halo 写调用次数必须可计数');
                assert.deepEqual(halo.calls.map(call => call.operation).sort(),
                    ['DISABLE_DOWNLOAD', 'HIDE_SOURCE', 'UNPUBLISH']);
                assert.ok(halo.calls.every(call => call.bindingId === scenario.bindingId));
                const sourceCall = halo.calls.find(call => call.operation === 'HIDE_SOURCE');
                assert.deepEqual(sourceCall?.removeSourceKeys, [scenario.sourceKey], '撤回来源必须带上入口键');

                // 网盘侧：两条 REVOKE_SHARE 都要调用提供方，且传的是提供方 shareId。
                assert.equal(pan.calls.length, 2, '网盘写调用次数必须可计数');
                assert.deepEqual(pan.calls.map(call => call.shareId).sort(),
                    [`ownshare${'m2real'}`, `share${'m2real'}`].sort());
                assert.ok(pan.calls.every(call => call.accountRef === scenario.storageAccountId));
                assert.ok(pan.calls.every(call => call.shareId !== scenario.shareLinkId),
                    '绝不允许把库内分享 ID 当作提供方 shareId');

                // DELETE_PAN_COPY 没有提供方能力：必须明确失败，不得静默成功。
                const deleteCopy = (await client.query(
                    `SELECT state, error_code, error_message FROM resource_takedown_actions
                     WHERE takedown_request_id = $1 AND action_type = 'DELETE_PAN_COPY'`,
                    [created.request.id])).rows[0];
                assert.equal(deleteCopy.state, 'failed');
                assert.equal(deleteCopy.error_code, 'PAN_COPY_DELETE_UNSUPPORTED');
                assert.match(String(deleteCopy.error_message), /人工处置/);

                // 其余动作全部成功，唯独删副本失败：工单不能被判为已下架。
                await assert.rejects(
                    () => completeTakedownRequest(created.request.id, database, { actor: 'operator-e' }),
                    (error: unknown) => error instanceof TakedownClosureError && error.code === 'TAKEDOWN_ACTIONS_INCOMPLETE',
                );
            });

            await test('执行器失败落 failed，结果不可信落 unknown', async () => {
                const scenario = await createScenario(client, 'm2-fail');
                const created = await createTakedownRequest({
                    scopeType: 'master', scopeId: scenario.masterId, origin: 'operator',
                    reasonCode: 'DMCA', actor: 'operator-f',
                }, database);
                await verifyTakedownRequest(created.request.id, database, { actor: 'operator-f' });
                const plan = await planTakedownExecution(created.request.id, database);

                const failingExecutor: TakedownExecutor = {
                    async execute() {
                        throw Object.assign(new Error('远端拒绝下线'), { code: 'E_REMOTE_REJECT' });
                    },
                };
                const unknownExecutor: TakedownExecutor = {
                    async execute() {
                        throw Object.assign(new Error('写请求超时，远端结果未知'), { code: 'ETIMEDOUT' });
                    },
                };
                const first = plan.actions[0];
                const second = plan.actions[1];
                const failed = await executeTakedownAction(first.id, database, { actor: 'operator-f', executor: failingExecutor });
                assert.equal(failed.state, 'failed');
                assert.equal(failed.errorCode, 'E_REMOTE_REJECT');

                const unknown = await executeTakedownAction(second.id, database, { actor: 'operator-f', executor: unknownExecutor });
                assert.equal(unknown.state, 'unknown', '结果不可信必须落 unknown');
                assert.equal(unknown.errorCode, 'ETIMEDOUT');

                // 结果未知的动作不允许直接重发。
                await assert.rejects(
                    () => executeTakedownAction(second.id, database, { actor: 'operator-f', executor: failingExecutor }),
                    (error: unknown) => error instanceof TakedownClosureError
                        && error.code === 'TAKEDOWN_ACTION_UNKNOWN_REQUIRES_REVIEW',
                );
            });

            await test('键空间、分步台账与步骤尝试读取出口返回正确且已脱敏', async () => {
                const scenario = await createScenario(client, 'm2-read');
                await client.query(
                    `INSERT INTO resource_publication_keys (site_key, key, binding_id, role)
                     VALUES ('default', $1, $2, 'EXTERNAL_KEY'), ('default', $3, $2, 'LEGACY_KEY')`,
                    [`tg-vault:master:${scenario.masterId}`, scenario.bindingId,
                        `tg-vault:candidate:${scenario.masterId}`]);

                const outboxId = (await client.query(
                    `INSERT INTO resource_halo_publish_outbox
                        (idempotency_key, payload, protocol_version, binding_id, publish_revision, operation, payload_digest)
                     VALUES ($1, '{}'::jsonb, 2, $2, 1, 'PUBLISH', $3) RETURNING id`,
                    [`halo:default:${scenario.bindingId}:1:PUBLISH`, scenario.bindingId, `sha256:${hex('digest')}`]))
                    .rows[0].id;
                const stepId = (await client.query(
                    `INSERT INTO resource_halo_publish_steps
                        (outbox_event_id, binding_id, step, state, attempt, remote_ref, response_summary, last_error)
                     VALUES ($1, $2, 'PUBLISH_ARTICLE', 'unknown', 2, $3::jsonb, $4::jsonb, $5) RETURNING id`,
                    [outboxId, scenario.bindingId,
                        JSON.stringify({ shareUrl: 'https://pan.baidu.com/s/secret' }),
                        JSON.stringify({ extractionCode: 'a8Bd' }),
                        '远端超时 https://pan.quark.cn/s/abc']))
                    .rows[0].id;
                await client.query(
                    `INSERT INTO resource_halo_publish_step_attempts
                        (outbox_event_id, step_id, execution_generation, attempt, request_id, receipt_ref, response_summary, state)
                     VALUES ($1, $2, 1, 1, gen_random_uuid(), $3::jsonb, $4::jsonb, 'unknown')`,
                    [outboxId, stepId,
                        JSON.stringify({ shareUrl: 'https://pan.baidu.com/s/secret', shareRef: 'verified-share-1' }),
                        JSON.stringify({ extractionCode: 'a8Bd' })]);

                const keys = await listPublicationKeys({ siteKey: 'default' }, database);
                assert.equal(keys.length, 2);
                assert.ok(keys.every(key => key.bindingId === scenario.bindingId));

                const prefixKeys = await listPublicationKeys({ key: 'tg-vault:master' }, database);
                assert.equal(prefixKeys.length, 1, '键前缀过滤必须生效');
                const exactKeys = await listPublicationKeys({ key: 'tg-vault:master', keyExact: true }, database);
                assert.equal(exactKeys.length, 0, '精确匹配不得命中前缀');
                const exactHit = await listPublicationKeys({
                    key: `tg-vault:master:${scenario.masterId}`, keyExact: true,
                }, database);
                assert.equal(exactHit.length, 1, '精确匹配必须命中既有键');
                const roleKeys = await listPublicationKeys({ role: 'LEGACY_KEY' }, database);
                assert.equal(roleKeys.length, 1, '角色过滤必须生效');

                const steps = await listPublishSteps({ bindingId: scenario.bindingId }, database);
                assert.equal(steps.length, 1);
                assert.equal(steps[0].state, 'unknown');
                assert.equal(steps[0].attempt, 2);
                assert.equal(steps[0].remoteRef.shareUrl, '[redacted]', '远端引用里的分享链接必须脱敏');
                assert.equal(steps[0].responseSummary.extractionCode, '[redacted]');
                assert.match(String(steps[0].lastError), /\[redacted\]/);

                const attempts = await listPublishStepAttempts({ outboxEventId: outboxId }, database);
                assert.equal(attempts.length, 1);
                assert.equal(attempts[0].state, 'unknown');
                assert.equal(attempts[0].attempt, 1);
                assert.equal(attempts[0].receiptRef.shareUrl, '[redacted]');
                assert.equal(attempts[0].receiptRef.shareRef, 'verified-share-1', '受限引用照常展示');
                assert.equal(attempts[0].responseSummary.extractionCode, '[redacted]');

                const filtered = await listPublishStepAttempts({ stepId: String(stepId), state: 'succeeded' }, database);
                assert.equal(filtered.length, 0, '状态过滤必须生效');
            });
        } finally {
            client.release();
        }
    });
});
