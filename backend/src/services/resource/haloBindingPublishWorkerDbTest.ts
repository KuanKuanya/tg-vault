import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool, PoolClient } from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import {
    buildPublishPayload,
    computePayloadDigest,
    getOrCreateBinding,
} from './haloPublicationBindingService.js';
import {
    claimHaloBindingPublishEvent,
    processOneHaloBindingPublishEvent,
} from './haloBindingPublishWorker.js';
import { claimHaloPublishEvent } from './haloPublishOutbox.js';
import {
    HaloPublicationClientError,
    type HaloBindingView,
    type HaloCommandResponse,
    type HaloPublicationCapabilities,
    type HaloPublicationClient,
} from './haloPublicationClient.js';

/**
 * M2 发布绑定协议 worker 的数据库级验收（隔离 PostgreSQL 16）。
 *
 * 覆盖：
 * - M2-W01 成功且远端核对一致 → 单调推进 `applied_revision`，记录台账、尝试与回读投影；
 * - M2-W02 未知结果 → 记 `unknown` 并落持久化对账阻塞，绑定不再被领取；
 * - M2-W03 409 冲突 → 保留原因并回读，不得加版本重发；
 * - M2-W04 4xx 明确未受理 → 终止当前意图；
 * - M2-W05 能力缺失 → 停止自动写入；
 * - M2-W06 未决对账阻塞的绑定不得领取（含租约过期回收）；
 * - M2-W07 同一绑定只允许一个在途事件，按发布版本升序；
 * - M2-W08 旧候选协议领取路径不受影响；
 * - M2-W09/M2-W10 回执身份不匹配与 202 待完成 → 按未知处理并开阻塞；
 * - M2-W11 事件摘要与载荷不一致 → 拒绝下发。
 */

const CAPABILITIES: HaloPublicationCapabilities = {
    protocolVersion: 1,
    siteKey: 'default',
    operations: ['PUBLISH', 'UPDATE', 'HIDE_SOURCE', 'DISABLE_DOWNLOAD', 'UNPUBLISH', 'RESTORE'],
    supportsConditionalUpdate: true,
    supportsManualUnpublishedProtection: true,
    supportsDownloadDisable: true,
    supportsReadback: true,
    supportsSourceRemoval: true,
};

/** 每个操作的分步台账（发布契约 §5.2）。 */
const STEP_SETS: Record<string, string[]> = {
    PUBLISH: ['ENSURE_ARTICLE', 'IMPORT_RESOURCE', 'SYNC_METADATA', 'PUBLISH_ARTICLE', 'READBACK'],
    UPDATE: ['SYNC_METADATA', 'READBACK'],
    HIDE_SOURCE: ['HIDE_SOURCE', 'READBACK'],
    DISABLE_DOWNLOAD: ['DISABLE_DOWNLOAD', 'READBACK'],
    UNPUBLISH: ['UNPUBLISH', 'READBACK'],
    RESTORE: ['RESTORE', 'READBACK'],
};

async function insertMaster(client: PoolClient, key: string): Promise<string> {
    const result = await client.query(
        `INSERT INTO resource_masters (master_key, title, normalized_title, resource_type)
         VALUES ($1, $1, $1, 'video')
         ON CONFLICT (master_key) DO UPDATE SET title = EXCLUDED.title RETURNING id`, [key]);
    return String(result.rows[0].id);
}

interface Fixture {
    bindingId: string;
    masterId: string;
    publishRevision: string;
    operation: string;
    payload: Record<string, unknown>;
    payloadDigest: string;
    idempotencyKey: string;
    eventId: string;
}

/** 建立绑定并写入一个新版（`protocol_version = 2`）发布事件与分步台账。 */
async function seedEvent(
    database: Pool,
    client: PoolClient,
    input: { masterKey: string; publishRevision: number; operation?: string; digestOverride?: string } ,
): Promise<Fixture> {
    const masterId = await insertMaster(client, input.masterKey);
    const { binding } = await getOrCreateBinding(database, { siteKey: 'default', masterId });
    const operation = input.operation ?? 'HIDE_SOURCE';
    const publishRevision = String(input.publishRevision);
    const payload = buildPublishPayload({
        siteKey: 'default',
        bindingId: binding.id,
        externalKey: binding.externalKey,
        publishRevision,
        operation: operation as 'HIDE_SOURCE',
        expectedRemoteVersion: 'rv-31',
        manualLockVersion: '4',
        removeSourceKeys: operation === 'HIDE_SOURCE' ? ['entry-a'] : undefined,
        sources: [{ sourceKey: 'entry-b', shareRevision: '3', shareRef: 'verified-share-b-v3' }],
    }) as unknown as Record<string, unknown>;
    const payloadDigest = input.digestOverride ?? computePayloadDigest(payload);
    const idempotencyKey = `halo:default:${binding.id}:${publishRevision}:${operation}`;

    const inserted = await client.query<{ id: string }>(
        `INSERT INTO resource_halo_publish_outbox
            (candidate_id, candidate_version, asset_set_id, asset_set_version, source_revision, idempotency_key,
             payload, protocol_version, binding_id, publish_revision, operation, payload_digest, state, available_at)
         VALUES (NULL, NULL, NULL, NULL, NULL, $1, $2::jsonb, 2, $3::uuid, $4, $5, $6, 'pending', now())
         RETURNING id`,
        [idempotencyKey, JSON.stringify(payload), binding.id, input.publishRevision, operation, payloadDigest]);
    const eventId = inserted.rows[0].id;

    for (const step of STEP_SETS[operation]) {
        await client.query(
            `INSERT INTO resource_halo_publish_steps (outbox_event_id, binding_id, step, state, attempt, request_digest)
             VALUES ($1, $2, $3, 'pending', 0, $4)`,
            [eventId, binding.id, step, payloadDigest]);
    }
    await client.query(
        'UPDATE resource_publication_bindings SET publish_revision = $2, updated_at = now() WHERE id = $1',
        [binding.id, input.publishRevision]);

    return { bindingId: binding.id, masterId, publishRevision, operation, payload, payloadDigest, idempotencyKey, eventId };
}

/** 把事件挪出可领取窗口，避免后续用例抢到上一个用例遗留的事件。 */
async function parkEvent(client: PoolClient, eventId: string): Promise<void> {
    await client.query(
        `UPDATE resource_halo_publish_outbox SET available_at = now() + interval '1 day' WHERE id = $1`, [eventId]);
}

function appliedResponse(fixture: Fixture, steps: string[] = ['HIDE_SOURCE']): HaloCommandResponse {
    return {
        bindingId: fixture.bindingId,
        operation: fixture.operation,
        publishRevision: fixture.publishRevision,
        payloadDigest: fixture.payloadDigest,
        receiptId: 'receipt-1',
        status: 'applied',
        steps: steps.map(step => ({
            step, status: 'done' as const, receiptRef: `ref-${step}`, lastAttemptAt: '2026-12-16T00:00:00Z',
        })),
        errorCode: null,
        highestAcceptedRevision: fixture.publishRevision,
        appliedRevision: fixture.publishRevision,
        appliedDigest: fixture.payloadDigest,
        remoteVersion: 'rv-32',
        manualLockVersion: '4',
        manualUnpublished: false,
        lockedFields: [],
        articleName: '文章',
        resourceName: '资源',
        slug: 'slug-1',
        canonicalUrl: 'https://halo.example.invalid/s/slug-1',
        visible: 'PUBLIC',
        downloadEnabled: true,
        sourceDigest: 'sha256:abc',
        httpStatus: 200,
    };
}

function bindingView(fixture: Fixture, overrides: Partial<HaloBindingView> = {}): HaloBindingView {
    return {
        bindingId: fixture.bindingId,
        siteKey: 'default',
        externalKey: 'tg-vault:master:fixture',
        publishRevision: fixture.publishRevision,
        appliedRevision: fixture.publishRevision,
        appliedDigest: fixture.payloadDigest,
        remoteVersion: 'rv-32',
        manualLockVersion: '4',
        manualUnpublished: false,
        lockedFields: [],
        articleName: '文章',
        resourceName: '资源',
        slug: 'slug-1',
        canonicalUrl: 'https://halo.example.invalid/s/slug-1',
        visible: 'PUBLIC',
        downloadEnabled: true,
        sourceDigest: 'sha256:abc',
        sources: [{ sourceKey: 'entry-b', shareRevision: '3', shareRef: 'verified-share-b-v3' }],
        ...overrides,
    };
}

interface FakeClient {
    client: HaloPublicationClient;
    calls: { capabilities: number; submit: number; binding: string[] };
}

function createFakeClient(overrides: {
    capabilities?: HaloPublicationCapabilities;
    submit?: (input: {
        payload: unknown;
        payloadDigest?: string | null;
        requestId?: string | null;
        idempotencyKey?: string | null;
    }) => Promise<HaloCommandResponse>;
    binding?: (bindingId: string) => Promise<HaloBindingView>;
} = {}): FakeClient {
    const calls = { capabilities: 0, submit: 0, binding: [] as string[] };
    const client: HaloPublicationClient = {
        origin: 'https://halo.example.invalid',
        async getCapabilities() {
            calls.capabilities += 1;
            return overrides.capabilities === undefined ? CAPABILITIES : overrides.capabilities;
        },
        async submitCommand(input) {
            calls.submit += 1;
            if (!overrides.submit) throw new Error('未预期的命令下发');
            return overrides.submit(input);
        },
        async getBinding(bindingId) {
            calls.binding.push(bindingId);
            if (!overrides.binding) throw new Error('未预期的绑定回读');
            return overrides.binding(bindingId);
        },
        async getCommand() {
            throw new Error('未预期的命令视图查询');
        },
    };
    return { client, calls };
}

/** 每个用例独立的能力缓存，避免用例之间共享站点能力。 */
function run(client: HaloPublicationClient, database: Pool) {
    return processOneHaloBindingPublishEvent(client, { db: database, capabilityCache: new Map() });
}

test('M2 发布绑定协议 worker 的数据库级验收', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabase(async database => {
        const client = await database.connect();
        try {
            await test('M2-W01 远端核对一致后单调推进 applied_revision 并留下台账与回读', async () => {
                const fixture = await seedEvent(database, client, { masterKey: 'm2-w01', publishRevision: 1 });
                const fake = createFakeClient({
                    submit: async () => appliedResponse(fixture),
                    binding: async () => bindingView(fixture),
                });

                const outcome = await run(fake.client, database);
                assert.equal(outcome, 'succeeded');

                const event = await client.query(
                    `SELECT state, lease_token, lease_expires_at, finished_at, last_error_code
                     FROM resource_halo_publish_outbox WHERE id = $1`, [fixture.eventId]);
                assert.equal(event.rows[0].state, 'succeeded');
                assert.equal(event.rows[0].lease_token, null);
                assert.ok(event.rows[0].finished_at, '成功事件必须写完成时间');
                assert.equal(event.rows[0].last_error_code, null);

                const binding = await client.query(
                    `SELECT applied_revision, applied_digest, publish_revision FROM resource_publication_bindings WHERE id = $1`,
                    [fixture.bindingId]);
                assert.equal(String(binding.rows[0].applied_revision), '1');
                assert.equal(binding.rows[0].applied_digest, fixture.payloadDigest);

                const steps = await client.query(
                    'SELECT step, state FROM resource_halo_publish_steps WHERE outbox_event_id = $1 ORDER BY id',
                    [fixture.eventId]);
                const byStep = new Map(steps.rows.map(row => [row.step, row.state]));
                assert.equal(byStep.get('HIDE_SOURCE'), 'succeeded');
                assert.equal(byStep.get('READBACK'), 'succeeded');

                const attempts = await client.query(
                    `SELECT a.state, a.execution_generation, a.attempt FROM resource_halo_publish_step_attempts a
                     JOIN resource_halo_publish_steps s ON s.id = a.step_id
                     WHERE a.outbox_event_id = $1 ORDER BY a.id`, [fixture.eventId]);
                assert.ok(attempts.rows.length >= 2, '每个执行过的步骤都要有尝试记录');
                assert.ok(attempts.rows.every(row => Number(row.execution_generation) >= 1));
                assert.ok(attempts.rows.every(row => Number(row.attempt) >= 1));

                const readback = await client.query(
                    'SELECT last_readback_at, last_readback_result FROM resource_publication_bindings WHERE id = $1',
                    [fixture.bindingId]);
                assert.ok(readback.rows[0].last_readback_at, '成功路径必须留下回读投影');
                const projection = readback.rows[0].last_readback_result;
                assert.equal(projection.scope, 'admin');
                assert.equal(projection.userPath, null, '管理回读与用户路径结果必须分开记录');
                assert.deepEqual(projection.sourceKeys, ['entry-b']);
                assert.equal(JSON.stringify(projection).includes('pan.quark.cn'), false);
            });

            await test('M2-W02 未知结果记 unknown 并落对账阻塞，绑定不再被领取', async () => {
                const fixture = await seedEvent(database, client, { masterKey: 'm2-w02', publishRevision: 1 });
                const fake = createFakeClient({
                    submit: async () => {
                        throw new HaloPublicationClientError('HALO_TIMEOUT', 'TIMEOUT', 0, 'unknown');
                    },
                });

                const outcome = await run(fake.client, database);
                assert.equal(outcome, 'unknown');

                const event = await client.query(
                    'SELECT state, last_error_code FROM resource_halo_publish_outbox WHERE id = $1', [fixture.eventId]);
                assert.equal(event.rows[0].state, 'failed');
                assert.equal(event.rows[0].last_error_code, 'TIMEOUT');

                const step = await client.query(
                    `SELECT state FROM resource_halo_publish_steps WHERE outbox_event_id = $1 AND step = 'HIDE_SOURCE'`,
                    [fixture.eventId]);
                assert.equal(step.rows[0].state, 'unknown', '未知结果不得记为普通失败');

                const block = await client.query(
                    `SELECT state, reason FROM resource_halo_reconciliation_blocks WHERE outbox_event_id = $1`,
                    [fixture.eventId]);
                assert.equal(block.rows.length, 1);
                assert.equal(block.rows[0].state, 'open');
                assert.equal(block.rows[0].reason, 'TIMEOUT');

                const binding = await client.query(
                    'SELECT applied_revision FROM resource_publication_bindings WHERE id = $1', [fixture.bindingId]);
                assert.equal(String(binding.rows[0].applied_revision), '0', '未知结果不得推进水位');

                // 阻塞未解除前，同一绑定不得再次被领取。
                assert.equal(await run(fake.client, database), 'empty');
            });

            await test('M2-W03 409 冲突保留原因并回读，不得加版本重发', async () => {
                const fixture = await seedEvent(database, client, { masterKey: 'm2-w03', publishRevision: 1 });
                const fake = createFakeClient({
                    submit: async () => {
                        throw new HaloPublicationClientError(
                            'HALO_PUBLICATION_REQUEST_FAILED:STALE_REVISION', 'STALE_REVISION', 409, 'conflict');
                    },
                    binding: async () => bindingView(fixture, { appliedRevision: '2' }),
                });

                const outcome = await run(fake.client, database);
                assert.equal(outcome, 'conflict');

                const event = await client.query(
                    `SELECT state, last_error_code, publish_revision, idempotency_key FROM resource_halo_publish_outbox
                     WHERE id = $1`, [fixture.eventId]);
                assert.equal(event.rows[0].state, 'failed');
                assert.equal(event.rows[0].last_error_code, 'STALE_REVISION');
                assert.equal(String(event.rows[0].publish_revision), '1', '冲突不得抬升发布版本');
                assert.equal(event.rows[0].idempotency_key, fixture.idempotencyKey, '冲突不得更换幂等键');

                const readback = await client.query(
                    'SELECT last_readback_at FROM resource_publication_bindings WHERE id = $1', [fixture.bindingId]);
                assert.ok(readback.rows[0].last_readback_at, '冲突后必须回读保留远端事实');

                const binding = await client.query(
                    'SELECT applied_revision FROM resource_publication_bindings WHERE id = $1', [fixture.bindingId]);
                assert.equal(String(binding.rows[0].applied_revision), '0');

                const blocks = await client.query(
                    'SELECT id FROM resource_halo_reconciliation_blocks WHERE outbox_event_id = $1', [fixture.eventId]);
                assert.equal(blocks.rows.length, 0, '冲突不是未知写入，不落对账阻塞');

                await parkEvent(client, fixture.eventId);
            });

            await test('M2-W04 明确未受理终止当前意图，不落对账阻塞', async () => {
                const fixture = await seedEvent(database, client, { masterKey: 'm2-w04', publishRevision: 1 });
                const fake = createFakeClient({
                    submit: async () => {
                        throw new HaloPublicationClientError(
                            'HALO_PUBLICATION_REQUEST_FAILED:MANUAL_UNPUBLISHED', 'MANUAL_UNPUBLISHED', 400, 'rejected');
                    },
                });

                const outcome = await run(fake.client, database);
                assert.equal(outcome, 'rejected');

                const event = await client.query(
                    'SELECT state, last_error_code FROM resource_halo_publish_outbox WHERE id = $1', [fixture.eventId]);
                assert.equal(event.rows[0].state, 'dead');
                assert.equal(event.rows[0].last_error_code, 'MANUAL_UNPUBLISHED');

                const blocks = await client.query(
                    'SELECT id FROM resource_halo_reconciliation_blocks WHERE outbox_event_id = $1', [fixture.eventId]);
                assert.equal(blocks.rows.length, 0);
            });

            await test('M2-W05 能力缺失时停止自动写入', async () => {
                const fixture = await seedEvent(database, client, { masterKey: 'm2-w05', publishRevision: 1 });
                const fake = createFakeClient({
                    capabilities: { ...CAPABILITIES, supportsManualUnpublishedProtection: false },
                });

                const outcome = await run(fake.client, database);
                assert.equal(outcome, 'rejected');
                assert.equal(fake.calls.submit, 0, '能力缺失时不得下发任何写入');

                const event = await client.query(
                    'SELECT state, last_error_code FROM resource_halo_publish_outbox WHERE id = $1', [fixture.eventId]);
                assert.equal(event.rows[0].state, 'failed');
                assert.equal(event.rows[0].last_error_code, 'MANUAL_UNPUBLISHED_PROTECTION_UNSUPPORTED');

                await parkEvent(client, fixture.eventId);
            });

            await test('M2-W06 未决对账阻塞的绑定不得被领取', async () => {
                const fixture = await seedEvent(database, client, { masterKey: 'm2-w06', publishRevision: 1 });
                await client.query(
                    `INSERT INTO resource_halo_reconciliation_blocks (outbox_event_id, binding_id, reason, next_check_at)
                     VALUES ($1, $2, 'TIMEOUT_UNKNOWN', now())`, [fixture.eventId, fixture.bindingId]);

                assert.equal(await claimHaloBindingPublishEvent(database), null);
                const fake = createFakeClient();
                assert.equal(await run(fake.client, database), 'empty');
                assert.equal(fake.calls.submit, 0);
            });

            await test('M2-W07 同一绑定只允许一个在途事件，按发布版本升序', async () => {
                const first = await seedEvent(database, client, { masterKey: 'm2-w07', publishRevision: 1 });
                const second = await seedEvent(database, client, { masterKey: 'm2-w07', publishRevision: 2 });

                const claimed = await claimHaloBindingPublishEvent(database);
                assert.ok(claimed);
                assert.equal(claimed.bindingId, first.bindingId);
                assert.equal(claimed.publishRevision, '1');

                // 在途期间同一绑定的更高版本不得被领取。
                assert.equal(await claimHaloBindingPublishEvent(database), null);
                await parkEvent(client, second.eventId);
            });

            await test('M2-W08 旧候选协议领取路径不处理新版事件', async () => {
                const fixture = await seedEvent(database, client, { masterKey: 'm2-w08', publishRevision: 1 });
                assert.equal(await claimHaloPublishEvent(database), null);
                const legacy = await client.query(
                    `SELECT count(*)::int AS count FROM resource_halo_publish_outbox WHERE protocol_version = 1`);
                assert.equal(legacy.rows[0].count, 0);
                await parkEvent(client, fixture.eventId);
            });

            await test('M2-W09 远端回执身份不匹配时按未知处理', async () => {
                const fixture = await seedEvent(database, client, { masterKey: 'm2-w09', publishRevision: 1 });
                const mismatched = { ...appliedResponse(fixture), payloadDigest: `sha256:${'a'.repeat(64)}` };
                const fake = createFakeClient({ submit: async () => mismatched });

                const outcome = await run(fake.client, database);
                assert.equal(outcome, 'unknown');
                const blocks = await client.query(
                    `SELECT reason FROM resource_halo_reconciliation_blocks WHERE outbox_event_id = $1`, [fixture.eventId]);
                assert.equal(blocks.rows.length, 1);
                assert.equal(blocks.rows[0].reason, 'RECEIPT_IDENTITY_MISMATCH');
            });

            await test('M2-W10 202 已登记待完成按未知处理并开阻塞', async () => {
                const fixture = await seedEvent(database, client, { masterKey: 'm2-w10', publishRevision: 1 });
                const pending = { ...appliedResponse(fixture), status: 'accepted' as const, httpStatus: 202 };
                const fake = createFakeClient({ submit: async () => pending });

                const outcome = await run(fake.client, database);
                assert.equal(outcome, 'unknown');
                const blocks = await client.query(
                    `SELECT reason FROM resource_halo_reconciliation_blocks WHERE outbox_event_id = $1`, [fixture.eventId]);
                assert.equal(blocks.rows.length, 1);
                assert.equal(blocks.rows[0].reason, 'COMMAND_PENDING');
                const binding = await client.query(
                    'SELECT applied_revision FROM resource_publication_bindings WHERE id = $1', [fixture.bindingId]);
                assert.equal(String(binding.rows[0].applied_revision), '0');
            });

            await test('M2-W11 事件摘要与载荷不一致时拒绝下发', async () => {
                const fixture = await seedEvent(database, client, {
                    masterKey: 'm2-w11', publishRevision: 1, digestOverride: `sha256:${'b'.repeat(64)}`,
                });
                const fake = createFakeClient();
                const outcome = await run(fake.client, database);
                assert.equal(outcome, 'rejected');
                assert.equal(fake.calls.submit, 0, '摘要不一致时不得下发');

                const event = await client.query(
                    'SELECT state, last_error_code FROM resource_halo_publish_outbox WHERE id = $1', [fixture.eventId]);
                assert.equal(event.rows[0].state, 'dead');
                assert.equal(event.rows[0].last_error_code, 'PAYLOAD_DIGEST_MISMATCH');
            });
        } finally {
            client.release();
        }
    });
});
