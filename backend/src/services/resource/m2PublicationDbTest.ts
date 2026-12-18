import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Pool, PoolClient } from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import { HaloPublicationServiceError, submitPublishIntent } from './haloPublicationBindingService.js';

/**
 * M2 发布侧与网盘执行侧的数据库级验收用例。
 *
 * 覆盖：
 * - M2-01 发布绑定、键空间、分步台账、尝试追加、对账阻塞与下架单
 * - M2-02 Outbox 协议版本化与条件必填（旧版字段不得伪造，新版允许无候选撤回）
 * - M2-03 执行路由代次、共用外部操作与未决效果键互斥
 * - M2-04 旧领取路径不得处理新版事件
 * - M2-05~M2-07 发布意图幂等：A→B→A 三个发布版本、同一意图重试不重复下发
 */

const sha256 = (seed: string) => `sha256:${Buffer.from(seed, 'utf8').toString('hex').padEnd(64, '0').slice(0, 64)}`;

async function insertSource(client: PoolClient, name: string): Promise<string> {
    const result = await client.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', $1) RETURNING id`, [name]);
    return String(result.rows[0].id);
}

async function insertMaster(client: PoolClient, key: string): Promise<string> {
    const result = await client.query(`INSERT INTO resource_masters (master_key, title, normalized_title, resource_type)
        VALUES ($1, $1, $1, 'video') RETURNING id`, [key]);
    return String(result.rows[0].id);
}

async function insertEdition(client: PoolClient, masterId: string, key: string): Promise<string> {
    const result = await client.query(
        `INSERT INTO resource_editions (master_id, edition_key, label) VALUES ($1, $2, $3) RETURNING id`,
        [masterId, key, key]);
    return String(result.rows[0].id);
}

async function insertBinding(client: PoolClient, input: {
    siteKey: string; masterId: string; externalKey: string; legacyExternalKey?: string | null;
    haloName?: string | null; resourceName?: string | null; slug?: string | null;
}): Promise<string> {
    const result = await client.query(`INSERT INTO resource_publication_bindings
        (site_key, master_id, external_key, legacy_external_key, halo_name, resource_name, slug)
        VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [input.siteKey, input.masterId, input.externalKey, input.legacyExternalKey ?? null,
        input.haloName ?? null, input.resourceName ?? null, input.slug ?? null]);
    return String(result.rows[0].id);
}

async function insertOutbox(client: PoolClient, input: {
    candidateId?: string | null; candidateVersion?: string | null; assetSetId?: string | null;
    assetSetVersion?: number | null; sourceRevision?: string | null; idempotencyKey: string;
    protocolVersion?: number; bindingId?: string | null; publishRevision?: number | null;
    operation?: string | null; payloadDigest?: string | null;
}): Promise<string> {
    const result = await client.query(`INSERT INTO resource_halo_publish_outbox
        (candidate_id, candidate_version, asset_set_id, asset_set_version, source_revision, idempotency_key, payload,
         protocol_version, binding_id, publish_revision, operation, payload_digest)
        VALUES ($1, $2, $3, $4, $5, $6, '{}'::jsonb, $7, $8, $9, $10, $11) RETURNING id`,
    [input.candidateId ?? null, input.candidateVersion ?? null, input.assetSetId ?? null,
        input.assetSetVersion ?? null, input.sourceRevision ?? null, input.idempotencyKey,
        input.protocolVersion ?? 1, input.bindingId ?? null, input.publishRevision ?? null,
        input.operation ?? null, input.payloadDigest ?? null]);
    return String(result.rows[0].id);
}

/** 可提交发布意图的绑定场景：主档 → 发行版本 → 发布绑定。 */
async function createPublicationScenario(
    client: PoolClient,
    label: string,
): Promise<{ masterId: string; editionId: string; bindingId: string }> {
    const masterId = await insertMaster(client, `master-${label}`);
    const editionId = await insertEdition(client, masterId, `edition-${label}`);
    const bindingId = await insertBinding(client, {
        siteKey: 'default', masterId, externalKey: 'tg-vault:master:' + masterId,
    });
    return { masterId, editionId, bindingId };
}

/** 一条 PUBLISH 意图：入口修订不同即代表内容不同（A / B）。 */
function publishIntent(bindingId: string, editionId: string, shareRevision: string) {
    return {
        siteKey: 'default',
        bindingId,
        operation: 'PUBLISH' as const,
        sources: [{
            sourceKey: 'entry-a',
            shareRevision,
            shareRef: `verified-share-entry-a-v${shareRevision}`,
            editionId,
        }],
    };
}

test('M2 发布与执行数据库结构：绑定、键空间、台账、协议版本与未决互斥', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabase(async database => {
        const client = await database.connect();
        try {
            await test('M2-01 新表与关键约束齐备', async () => {
                const expected: Array<[string, string]> = [
                    ['resource_publication_bindings', 'resource_publication_bindings_site_key_master_id_key'],
                    ['resource_publication_bindings', 'resource_publication_bindings_site_key_id_key'],
                    ['resource_publication_keys', 'resource_publication_keys_pkey'],
                    ['resource_halo_publish_steps', 'resource_halo_publish_steps_outbox_event_id_step_key'],
                    ['resource_halo_publish_steps', 'resource_halo_publish_steps_outbox_event_id_id_key'],
                    ['resource_halo_publish_step_attempts', 'resource_halo_publish_step_attempts_outbox_event_id_step_id_execution_generation_attempt_key'],
                    ['resource_halo_reconciliation_blocks', 'resource_halo_reconciliation_blocks_pkey'],
                    ['resource_takedown_requests', 'resource_takedown_requests_request_no_key'],
                    ['resource_execution_routes', 'resource_execution_routes_pkey'],
                    ['resource_external_operations', 'resource_external_operations_operation_key_key'],
                    ['resource_operation_attempts', 'resource_operation_attempts_operation_id_execution_generation_attempt_no_key'],
                ];
                for (const [table, pattern] of expected) {
                    const result = await client.query(`SELECT count(*)::int AS count FROM pg_constraint
                        WHERE conrelid = $1::regclass AND conname LIKE $2`, [table, `${pattern.slice(0, 40)}%`]);
                    assert.ok(result.rows[0].count >= 1, `缺少约束 ${table}.${pattern}`);
                }
            });

            await test('M2-01 同一站点同一主档只允许一条绑定，键空间唯一', async () => {
                const sourceId = await insertSource(client, 'M2-01');
                const masterId = await insertMaster(client, 'master-m2');
                const otherMasterId = await insertMaster(client, 'master-m2-other');
                await insertBinding(client, { siteKey: 'default', masterId, externalKey: 'tg-vault:master:' + masterId });

                await assert.rejects(() => insertBinding(client, {
                    siteKey: 'default', masterId, externalKey: 'tg-vault:master:other',
                }), /resource_publication_bindings_site_key_master_id_key/);

                await assert.rejects(() => insertBinding(client, {
                    siteKey: 'default', masterId: otherMasterId, externalKey: 'tg-vault:master:' + masterId,
                }), /resource_publication_bindings_external_key_idx/);

                // 键空间：同一站点的同一个键只能被一条绑定占用
                const bindingId = await insertBinding(client, {
                    siteKey: 'default', masterId: otherMasterId, externalKey: 'tg-vault:master:second',
                });
                await client.query(`INSERT INTO resource_publication_keys (site_key, key, binding_id, role)
                    VALUES ('default', $1, $2, 'EXTERNAL_KEY')`, ['tg-vault:master:' + masterId, bindingId]);
                await assert.rejects(() => client.query(`INSERT INTO resource_publication_keys (site_key, key, binding_id, role)
                    VALUES ('default', $1, $2, 'ALIAS')`, ['tg-vault:master:' + masterId, bindingId]),
                /resource_publication_keys_pkey/);
                await assert.rejects(() => client.query(`INSERT INTO resource_publication_keys (site_key, key, binding_id, role)
                    VALUES ('default', $1, $2, 'EXTERNAL_KEY')`, ['another-key', bindingId]),
                /resource_publication_keys_external_role_idx/);
                void sourceId;
            });

            await test('M2-02 新版 Outbox 事件必须带绑定与版本；旧版字段可空但不得伪造', async () => {
                const sourceId = await insertSource(client, 'M2-02');
                const masterId = await insertMaster(client, 'master-outbox');
                const bindingId = await insertBinding(client, {
                    siteKey: 'default', masterId, externalKey: 'tg-vault:master:' + masterId,
                });

                // 新版事件：无候选、无资产集也可以表达撤回
                const eventId = await insertOutbox(client, {
                    idempotencyKey: 'halo:default:' + bindingId + ':1:UNPUBLISH',
                    protocolVersion: 2,
                    bindingId,
                    publishRevision: 1,
                    operation: 'UNPUBLISH',
                    payloadDigest: sha256('unpublish'),
                });
                assert.ok(eventId, '新版无候选事件应可写入');

                await assert.rejects(() => insertOutbox(client, {
                    idempotencyKey: 'halo:default:' + bindingId + ':2:PUBLISH',
                    protocolVersion: 2,
                    publishRevision: 2,
                    operation: 'PUBLISH',
                    payloadDigest: sha256('publish'),
                }), /resource_halo_publish_outbox_.*check/);

                // 同一绑定同一版本不得重复
                await assert.rejects(() => insertOutbox(client, {
                    idempotencyKey: 'halo:default:' + bindingId + ':1:PUBLISH',
                    protocolVersion: 2,
                    bindingId,
                    publishRevision: 1,
                    operation: 'PUBLISH',
                    payloadDigest: sha256('publish'),
                }), /resource_halo_publish_outbox_binding_revision/);

                // 旧版事件仍要求候选形状
                await assert.rejects(() => insertOutbox(client, {
                    idempotencyKey: 'legacy-without-candidate',
                    protocolVersion: 1,
                }), /resource_halo_publish_outbox_.*check/);
                void sourceId;
            });

            await test('M2-01 分步台账按事件与步骤唯一，尝试记录只追加', async () => {
                const sourceId = await insertSource(client, 'M2-01-steps');
                const masterId = await insertMaster(client, 'master-steps');
                const bindingId = await insertBinding(client, {
                    siteKey: 'default', masterId, externalKey: 'tg-vault:master:' + masterId,
                });
                const eventId = await insertOutbox(client, {
                    idempotencyKey: 'halo:default:' + bindingId + ':1:PUBLISH',
                    protocolVersion: 2, bindingId, publishRevision: 1, operation: 'PUBLISH', payloadDigest: sha256('p'),
                });

                const step = await client.query(`INSERT INTO resource_halo_publish_steps
                    (outbox_event_id, binding_id, step, state) VALUES ($1, $2, 'ENSURE_ARTICLE', 'running') RETURNING id`,
                [eventId, bindingId]);
                const stepId = String(step.rows[0].id);

                await assert.rejects(() => client.query(`INSERT INTO resource_halo_publish_steps
                    (outbox_event_id, binding_id, step, state) VALUES ($1, $2, 'ENSURE_ARTICLE', 'pending')`, [eventId, bindingId]),
                /resource_halo_publish_steps_outbox_event_id_step_key/);

                await assert.rejects(() => client.query(`INSERT INTO resource_halo_publish_steps
                    (outbox_event_id, binding_id, step, state) VALUES ($1, $2, 'NOT_A_STEP', 'pending')`, [eventId, bindingId]),
                /resource_halo_publish_steps_step_check/);

                const attempt = await client.query(`INSERT INTO resource_halo_publish_step_attempts
                    (outbox_event_id, step_id, execution_generation, attempt, request_id, state)
                    VALUES ($1, $2, 1, 1, gen_random_uuid(), 'unknown') RETURNING id`, [eventId, stepId]);
                assert.ok(attempt.rows[0].id);

                await assert.rejects(() => client.query(`INSERT INTO resource_halo_publish_step_attempts
                    (outbox_event_id, step_id, execution_generation, attempt, request_id, state)
                    VALUES ($1, $2, 1, 1, gen_random_uuid(), 'unknown')`, [eventId, stepId]),
                /resource_halo_publish_step_attempts_outbox_event_id_step_id_exe/);

                await assert.rejects(() => client.query(`INSERT INTO resource_halo_publish_step_attempts
                    (outbox_event_id, step_id, execution_generation, attempt, request_id, state)
                    VALUES ($1, $2, 1, 1, gen_random_uuid(), 'nonsense')`, [eventId, stepId]),
                /resource_halo_publish_step_attempts_state_check/);
                void sourceId;
            });

            await test('M2-01 未知写入的持久化阻塞：同一事件只允许一个未决阻塞', async () => {
                const sourceId = await insertSource(client, 'M2-01-blocks');
                const masterId = await insertMaster(client, 'master-blocks');
                const bindingId = await insertBinding(client, {
                    siteKey: 'default', masterId, externalKey: 'tg-vault:master:' + masterId,
                });
                const eventId = await insertOutbox(client, {
                    idempotencyKey: 'halo:default:' + bindingId + ':1:PUBLISH',
                    protocolVersion: 2, bindingId, publishRevision: 1, operation: 'PUBLISH', payloadDigest: sha256('p'),
                });

                await client.query(`INSERT INTO resource_halo_reconciliation_blocks
                    (outbox_event_id, binding_id, reason, next_check_at) VALUES ($1, $2, 'TIMEOUT_UNKNOWN', now())`,
                [eventId, bindingId]);
                await assert.rejects(() => client.query(`INSERT INTO resource_halo_reconciliation_blocks
                    (outbox_event_id, binding_id, reason) VALUES ($1, $2, 'TIMEOUT_UNKNOWN')`, [eventId, bindingId]),
                /resource_halo_reconciliation_blocks_open_idx/);
                void sourceId;
            });

            await test('M2-03 执行路由代次单调，未决效果键只允许一项', async () => {
                const sourceId = await insertSource(client, 'M2-03');
                const route = await client.query(`INSERT INTO resource_execution_routes
                    (source_type, source_id, action, route_state, generation, updated_by, reason)
                    VALUES ('resource_source', $1, 'COPY', 'legacy', 1, 'test', '初始接管') RETURNING generation`, [sourceId]);
                assert.equal(Number(route.rows[0].generation), 1);

                await assert.rejects(() => client.query(`INSERT INTO resource_execution_routes
                    (source_type, source_id, action, route_state, generation) VALUES ('resource_source', $1, 'COPY', 'legacy', 1)`, [sourceId]),
                /resource_execution_routes_pkey/);

                const operation = await client.query(`INSERT INTO resource_external_operations
                    (operation_key, effect_key, action, owner, route_generation, account_id, target_id, input_digest, state)
                    VALUES ('op-key-1', 'effect-1', 'COPY', 'distribution', 1, gen_random_uuid(), gen_random_uuid(), $1, 'reserved')
                    RETURNING id`, [sha256('manifest')]);
                const operationId = String(operation.rows[0].id);

                // 同一 effect_key 的未决操作只允许一项（reserved 无需租约）
                await assert.rejects(() => client.query(`INSERT INTO resource_external_operations
                    (operation_key, effect_key, action, owner, route_generation, input_digest, state)
                    VALUES ('op-key-2', 'effect-1', 'COPY', 'cloud_save', 1, $1, 'reserved')`, [sha256('manifest')]),
                /resource_external_operations_.*effect/);

                // sending 必须持有租约
                await assert.rejects(() => client.query(`INSERT INTO resource_external_operations
                    (operation_key, effect_key, action, owner, route_generation, input_digest, state)
                    VALUES ('op-key-3', 'effect-3', 'COPY', 'cloud_save', 1, $1, 'sending')`, [sha256('m')]),
                /resource_external_operations_check/);

                // 已确认的操作不再占用效果键互斥
                await client.query(`UPDATE resource_external_operations SET state = 'confirmed', verified_at = now()
                    WHERE id = $1`, [operationId]);
                const second = await client.query(`INSERT INTO resource_external_operations
                    (operation_key, effect_key, action, owner, route_generation, input_digest, state)
                    VALUES ('op-key-4', 'effect-1', 'COPY', 'cloud_save', 1, $1, 'reserved') RETURNING id`, [sha256('manifest')]);
                assert.ok(second.rows[0].id, '已确认操作不应继续阻塞同一效果键');

                const attempt = await client.query(`INSERT INTO resource_operation_attempts
                    (operation_id, execution_generation, attempt_no, source_type, task_id, request_digest)
                    VALUES ($1, 1, 1, 'resource_distribution', 'task-1', $2) RETURNING id`, [second.rows[0].id, sha256('req')]);
                assert.ok(attempt.rows[0].id);
                await assert.rejects(() => client.query(`INSERT INTO resource_operation_attempts
                    (operation_id, execution_generation, attempt_no, source_type, task_id, request_digest)
                    VALUES ($1, 1, 1, 'resource_distribution', 'task-1', $2)`, [second.rows[0].id, sha256('req')]),
                /resource_operation_attempts_operation_id_execution_generati/);
            });

            await test('M2-04 旧领取路径不得领取新版事件', async () => {
                const sourceId = await insertSource(client, 'M2-04');
                const masterId = await insertMaster(client, 'master-claim');
                const bindingId = await insertBinding(client, {
                    siteKey: 'default', masterId, externalKey: 'tg-vault:master:' + masterId,
                });
                await insertOutbox(client, {
                    idempotencyKey: 'halo:default:' + bindingId + ':1:PUBLISH',
                    protocolVersion: 2, bindingId, publishRevision: 1, operation: 'PUBLISH', payloadDigest: sha256('p'),
                });

                const legacyClaim = await client.query(`SELECT event.id FROM resource_halo_publish_outbox event
                    JOIN resource_candidates candidate ON candidate.id = event.candidate_id
                    WHERE event.state IN ('pending','failed') AND event.available_at <= now()`);
                assert.equal(legacyClaim.rows.length, 0, '新版事件不得进入旧领取路径');

                const explicitClaim = await client.query(`SELECT id FROM resource_halo_publish_outbox
                    WHERE state IN ('pending','failed') AND protocol_version = 1`);
                assert.equal(explicitClaim.rows.length, 0, '显式排除新版后旧路径不得领取任何事件');
                void sourceId;
            });

            await test('M2-01 下架单号唯一且状态受约束', async () => {
                await client.query(`INSERT INTO resource_takedown_requests
                    (request_no, origin, scope_type, scope_id, reason_code) VALUES ('TD-1', 'rights_holder', 'master', gen_random_uuid(), 'DMCA')`);
                await assert.rejects(() => client.query(`INSERT INTO resource_takedown_requests
                    (request_no, origin, scope_type, scope_id, reason_code) VALUES ('TD-1', 'operator', 'master', gen_random_uuid(), 'DMCA')`),
                /resource_takedown_requests_request_no_key/);
                await assert.rejects(() => client.query(`INSERT INTO resource_takedown_requests
                    (request_no, origin, scope_type, scope_id, reason_code) VALUES ('TD-2', 'unknown_origin', 'master', gen_random_uuid(), 'DMCA')`),
                /resource_takedown_requests_origin_check/);
                await assert.rejects(() => client.query(`INSERT INTO resource_takedown_requests
                    (request_no, origin, scope_type, scope_id, reason_code) VALUES ('TD-3', 'operator', 'unknown_scope', gen_random_uuid(), 'DMCA')`),
                /resource_takedown_requests_scope_type_check/);
            });

            await test('M2-05 A→B→A 三次发布意图产生三个独立发布版本（不得被意图指纹折叠）', async () => {
                const scenario = await createPublicationScenario(client, 'm205');
                const intentA = publishIntent(scenario.bindingId, scenario.editionId, '1');
                const intentB = publishIntent(scenario.bindingId, scenario.editionId, '2');

                const first = await submitPublishIntent(database, intentA);
                const second = await submitPublishIntent(database, intentB);
                const third = await submitPublishIntent(database, intentA);

                assert.equal(first.replayed, false);
                assert.equal(second.replayed, false);
                assert.equal(third.replayed, false, '内容回到 A 必须产生新事件，不得被意图指纹折叠');
                assert.deepEqual(
                    [first.publishRevision, second.publishRevision, third.publishRevision],
                    ['1', '2', '3'],
                    'A→B→A 必须分配三个单调发布版本');
                assert.equal(new Set([first.receiptId, second.receiptId, third.receiptId]).size, 3);

                const events = await client.query(
                    `SELECT publish_revision, payload FROM resource_halo_publish_outbox
                     WHERE binding_id = $1 ORDER BY publish_revision`, [scenario.bindingId]);
                assert.equal(events.rows.length, 3, 'A→B→A 必须写出三条发布事件');
                assert.deepEqual(events.rows.map(row => row.publish_revision), ['1', '2', '3']);
                // 事件载荷的入口修订依次是 A→B→A，证明第三次确实是回到旧内容的新发布。
                assert.deepEqual(
                    events.rows.map(row => row.payload?.sources?.[0]?.shareRevision),
                    ['1', '2', '1']);

                const binding = await client.query(
                    `SELECT publish_revision FROM resource_publication_bindings WHERE id = $1`, [scenario.bindingId]);
                assert.equal(binding.rows[0].publish_revision, '3');

                const items = await client.query(
                    `SELECT publish_revision, share_revision FROM resource_publication_items
                     WHERE binding_id = $1 ORDER BY publish_revision`, [scenario.bindingId]);
                assert.equal(items.rows.length, 3, '每个发布版本都要保存完整入口集合');
            });

            await test('M2-06 同一意图重试仍然幂等（不得重复下发）', async () => {
                const scenario = await createPublicationScenario(client, 'm206');
                const intent = publishIntent(scenario.bindingId, scenario.editionId, '1');

                const first = await submitPublishIntent(database, { ...intent, expectedPublishRevision: '0' });
                // 网络重试：同一请求原样重发（仍带创建时的预期版本），必须返回同一条事件。
                const retry = await submitPublishIntent(database, { ...intent, expectedPublishRevision: '0' });
                // 不带预期版本的重试同样必须幂等。
                const retryWithoutVersion = await submitPublishIntent(database, { ...intent });

                assert.equal(first.replayed, false);
                assert.equal(retry.replayed, true);
                assert.equal(retry.receiptId, first.receiptId);
                assert.equal(retry.publishRevision, first.publishRevision);
                assert.equal(retryWithoutVersion.replayed, true);
                assert.equal(retryWithoutVersion.receiptId, first.receiptId);

                const events = await client.query(
                    `SELECT publish_revision FROM resource_halo_publish_outbox
                     WHERE binding_id = $1 ORDER BY publish_revision`, [scenario.bindingId]);
                assert.equal(events.rows.length, 1, '重试不得重复下发事件');

                const binding = await client.query(
                    `SELECT publish_revision FROM resource_publication_bindings WHERE id = $1`, [scenario.bindingId]);
                assert.equal(binding.rows[0].publish_revision, '1', '重试不得推进发布版本');

                const audits = await client.query(
                    `SELECT count(*)::int AS count FROM resource_audit_events
                     WHERE entity_type = 'publication_binding' AND entity_id = $1 AND action = 'halo_publish_submit'`,
                    [scenario.bindingId]);
                assert.equal(audits.rows[0].count, 1, '重试不得重复记账');
            });

            await test('M2-07 客户端自带递增幂等键时 A→B→A 仍产生三个版本，同一键重复提交幂等', async () => {
                const scenario = await createPublicationScenario(client, 'm207');
                const keyOf = (revision: string) => `halo:default:${scenario.bindingId}:${revision}:PUBLISH`;
                const intentA = publishIntent(scenario.bindingId, scenario.editionId, '1');
                const intentB = publishIntent(scenario.bindingId, scenario.editionId, '2');

                const first = await submitPublishIntent(database, {
                    ...intentA, expectedPublishRevision: '0', idempotencyKey: keyOf('1'),
                });
                const second = await submitPublishIntent(database, {
                    ...intentB, expectedPublishRevision: '1', idempotencyKey: keyOf('2'),
                });
                const third = await submitPublishIntent(database, {
                    ...intentA, expectedPublishRevision: '2', idempotencyKey: keyOf('3'),
                });

                assert.equal(first.replayed, false);
                assert.equal(second.replayed, false);
                assert.equal(third.replayed, false, '自带幂等键时 A→B→A 也不得被折叠');
                assert.deepEqual(
                    [first.publishRevision, second.publishRevision, third.publishRevision],
                    ['1', '2', '3']);
                assert.equal(third.idempotencyKey, keyOf('3'));

                // 同一个幂等键重复提交：仍是同一条事件，不得重复下发。
                const repeat = await submitPublishIntent(database, {
                    ...intentA, expectedPublishRevision: '2', idempotencyKey: keyOf('3'),
                });
                assert.equal(repeat.replayed, true);
                assert.equal(repeat.receiptId, third.receiptId);
                assert.equal(repeat.publishRevision, third.publishRevision);

                const events = await client.query(
                    `SELECT publish_revision FROM resource_halo_publish_outbox
                     WHERE binding_id = $1 ORDER BY publish_revision`, [scenario.bindingId]);
                assert.equal(events.rows.length, 3, '自带幂等键时同样只写三条事件');

                const binding = await client.query(
                    `SELECT publish_revision FROM resource_publication_bindings WHERE id = $1`, [scenario.bindingId]);
                assert.equal(binding.rows[0].publish_revision, '3');

                // 同一个幂等键换载荷 → 幂等冲突（稳定错误码），不得新建事件。
                await assert.rejects(
                    () => submitPublishIntent(database, {
                        ...intentB, expectedPublishRevision: '3', idempotencyKey: keyOf('3'),
                    }),
                    (error: unknown) => error instanceof HaloPublicationServiceError
                        && error.statusCode === 409
                        && error.code === 'IDEMPOTENCY_CONFLICT');

                // 目标版本低于当前水位 → 版本冲突（稳定错误码），不得占用旧版本槽位。
                await submitPublishIntent(database, {
                    ...intentA, expectedPublishRevision: '3', idempotencyKey: keyOf('9'),
                });
                await assert.rejects(
                    () => submitPublishIntent(database, {
                        ...intentB, expectedPublishRevision: '9', idempotencyKey: keyOf('5'),
                    }),
                    (error: unknown) => error instanceof HaloPublicationServiceError
                        && error.statusCode === 409
                        && error.code === 'VERSION_CONFLICT');
            });
        } finally {
            client.release();
        }
    });
});
