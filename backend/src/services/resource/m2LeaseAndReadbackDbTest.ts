import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Pool, PoolClient } from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import {
    claimOperation,
    DistributionExecutionError,
    reclaimExpiredOperations,
    renewOperationLease,
} from './distributionExecutionService.js';
import {
    buildPublishPayload,
    computePayloadDigest,
    getOrCreateBinding,
} from './haloPublicationBindingService.js';
import { processOneHaloBindingPublishEvent } from './haloBindingPublishWorker.js';
import {
    HaloPublicationClientError,
    type HaloBindingView,
    type HaloCommandResponse,
    type HaloPublicationCapabilities,
    type HaloPublicationClient,
} from './haloPublicationClient.js';

/**
 * M2 收尾项 11/12 的数据库级验收（隔离 PostgreSQL 16）。
 *
 * 覆盖：
 * - 矩阵 §6.2 第 11 项：外部操作租约续租与过期回收
 *   （续租成功 / 令牌不匹配被拒 / 过期租约被拒 / 过期 `reserved` 回收为可再领取 /
 *     过期 `sending` 回收为 `unknown` / `confirmed` 与 `unknown` 不受影响）；
 * - 矩阵 §6.2 第 12 项：回读失败按「结果不可信」落阻塞
 *   （回读异常落阻塞且事件不再可领取 / 回读结果不符落阻塞 / 阻塞落库失败时事件置 `dead`）。
 *
 * 外部写调用：全程只用假客户端，绝不访问真实网盘或 Halo 站点；
 * 租约续租与回收路径断言外部写调用次数为 0，回读不可信路径断言不会重复下发外部写。
 */

const DIGEST = `sha256:${'a'.repeat(64)}`;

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

/** 外部写调用计数：只统计假客户端的下发次数，真实外部写恒为 0。 */
const externalCalls = { write: 0, read: 0 };

type SeedState = 'reserved' | 'sending' | 'unknown' | 'confirmed';

interface OperationSeed {
    state: SeedState;
    owner?: string;
    leaseToken?: string | null;
    executionGeneration?: number;
    /** 租约状态：无租约、已过期、仍然有效。 */
    lease?: 'none' | 'expired' | 'active';
    /** 有效租约的剩余秒数。 */
    leaseSeconds?: number;
}

/** 直接落一条共用外部操作（租约语义测试不依赖授权判定）。 */
async function seedOperation(client: PoolClient, seed: OperationSeed): Promise<string> {
    const result = await client.query<{ id: string }>(
        `INSERT INTO resource_external_operations
            (operation_key, effect_key, action, owner, route_generation, account_id, input_digest, decision_id,
             state, execution_generation, lease_token, lease_expires_at)
         VALUES ($1, $2, 'COPY', $3, 1, gen_random_uuid(), $4, 'decision-1', $5, $6, $7::uuid,
            CASE WHEN $8 = 'expired' THEN clock_timestamp() - interval '1 minute'
                 WHEN $8 = 'active' THEN clock_timestamp() + ($9::integer * interval '1 second')
                 ELSE NULL END)
         RETURNING id`,
        [`op-${randomUUID()}`, `effect-${randomUUID()}`, seed.owner ?? 'distribution', DIGEST,
            seed.state, seed.executionGeneration ?? 1, seed.leaseToken ?? null,
            seed.lease ?? 'none', seed.leaseSeconds ?? 30]);
    return String(result.rows[0].id);
}

async function readOperation(client: PoolClient, id: string) {
    const result = await client.query(
        `SELECT state, execution_generation, lease_token, lease_expires_at, last_error_code, last_error
         FROM resource_external_operations WHERE id = $1`, [id]);
    return result.rows[0];
}

async function insertMaster(client: PoolClient, key: string): Promise<string> {
    const result = await client.query(
        `INSERT INTO resource_masters (master_key, title, normalized_title, resource_type)
         VALUES ($1, $1, $1, 'video')
         ON CONFLICT (master_key) DO UPDATE SET title = EXCLUDED.title RETURNING id`, [key]);
    return String(result.rows[0].id);
}

interface Fixture {
    bindingId: string;
    publishRevision: string;
    operation: string;
    payloadDigest: string;
    idempotencyKey: string;
    eventId: string;
}

/** 建立绑定并写入一个新版（`protocol_version = 2`）发布事件与分步台账。 */
async function seedEvent(
    database: Pool,
    client: PoolClient,
    input: { masterKey: string; publishRevision: number },
): Promise<Fixture> {
    const masterId = await insertMaster(client, input.masterKey);
    const { binding } = await getOrCreateBinding(database, { siteKey: 'default', masterId });
    const operation = 'HIDE_SOURCE';
    const publishRevision = String(input.publishRevision);
    const payload = buildPublishPayload({
        siteKey: 'default',
        bindingId: binding.id,
        externalKey: binding.externalKey,
        publishRevision,
        operation: operation as 'HIDE_SOURCE',
        expectedRemoteVersion: 'rv-31',
        manualLockVersion: '4',
        removeSourceKeys: ['entry-a'],
        sources: [{ sourceKey: 'entry-b', shareRevision: '3', shareRef: 'verified-share-b-v3' }],
    }) as unknown as Record<string, unknown>;
    const payloadDigest = computePayloadDigest(payload);
    const idempotencyKey = `halo:default:${binding.id}:${publishRevision}:${operation}`;
    const inserted = await client.query<{ id: string }>(
        `INSERT INTO resource_halo_publish_outbox
            (candidate_id, candidate_version, asset_set_id, asset_set_version, source_revision, idempotency_key,
             payload, protocol_version, binding_id, publish_revision, operation, payload_digest, state, available_at)
         VALUES (NULL, NULL, NULL, NULL, NULL, $1, $2::jsonb, 2, $3::uuid, $4, $5, $6, 'pending', now())
         RETURNING id`,
        [idempotencyKey, JSON.stringify(payload), binding.id, input.publishRevision, operation, payloadDigest]);
    const eventId = inserted.rows[0].id;
    for (const step of ['HIDE_SOURCE', 'READBACK']) {
        await client.query(
            `INSERT INTO resource_halo_publish_steps (outbox_event_id, binding_id, step, state, attempt, request_digest)
             VALUES ($1, $2, $3, 'pending', 0, $4)`,
            [eventId, binding.id, step, payloadDigest]);
    }
    await client.query(
        'UPDATE resource_publication_bindings SET publish_revision = $2, updated_at = now() WHERE id = $1',
        [binding.id, input.publishRevision]);
    return { bindingId: binding.id, publishRevision, operation, payloadDigest, idempotencyKey, eventId };
}

function appliedResponse(fixture: Fixture): HaloCommandResponse {
    return {
        bindingId: fixture.bindingId,
        operation: fixture.operation,
        publishRevision: fixture.publishRevision,
        payloadDigest: fixture.payloadDigest,
        receiptId: 'receipt-1',
        status: 'applied',
        steps: [{
            step: 'HIDE_SOURCE', status: 'done', receiptRef: 'ref-HIDE_SOURCE', lastAttemptAt: '2026-12-16T00:00:00Z',
        }],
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
    calls: { capabilities: number; submit: number; binding: number };
}

/** 假客户端：统计外部写调用次数，绝不访问真实站点。 */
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
    const calls = { capabilities: 0, submit: 0, binding: 0 };
    const client: HaloPublicationClient = {
        origin: 'https://halo.example.invalid',
        async getCapabilities() {
            calls.capabilities += 1;
            return overrides.capabilities === undefined ? CAPABILITIES : overrides.capabilities;
        },
        async submitCommand(input) {
            calls.submit += 1;
            externalCalls.write += 1;
            if (!overrides.submit) throw new Error('未预期的命令下发');
            return overrides.submit(input);
        },
        async getBinding(bindingId) {
            calls.binding += 1;
            externalCalls.read += 1;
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

test('M2 租约续租与回读不可信落阻塞的数据库级验收', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabase(async database => {
        const client = await database.connect();
        try {
            // 租约相关用例不得发起任何外部写：以进入该组时的基线核对。
            const leaseBaselineWrites = externalCalls.write;

            await test('矩阵 11-1 续租成功：租约到期时间后延，状态与代次不变', async () => {
                const leaseToken = randomUUID();
                const id = await seedOperation(client, {
                    state: 'sending', owner: 'lease-renew', leaseToken, executionGeneration: 3, lease: 'active', leaseSeconds: 30,
                });
                const before = await readOperation(client, id);

                const renewed = await renewOperationLease(database, {
                    operationId: id, leaseToken, executionGeneration: 3, leaseSeconds: 600,
                });
                assert.equal(renewed.state, 'sending', '续租后状态仍是 sending');
                assert.equal(renewed.leaseToken, leaseToken, '续租不得更换租约令牌');
                assert.equal(renewed.executionGeneration, 3, '续租不得改变执行代次');
                assert.ok(
                    new Date(renewed.leaseExpiresAt as string).getTime() > new Date(before.lease_expires_at).getTime(),
                    '续租必须把租约到期时间后延',
                );

                const after = await readOperation(client, id);
                assert.equal(after.state, 'sending');
                assert.equal(Number(after.execution_generation), 3, '续租不得改变执行代次');

                // 缺省租约时长与 `claimOperation` 同口径（120 秒）；时长按数据库时钟核对。
                const defaulted = await renewOperationLease(database, {
                    operationId: id, leaseToken, executionGeneration: 3,
                });
                const clock = await client.query(`SELECT clock_timestamp() AS at`);
                const dbNow = new Date(clock.rows[0].at).getTime();
                const remaining = (new Date(defaulted.leaseExpiresAt as string).getTime() - dbNow) / 1000;
                assert.ok(remaining > 100 && remaining <= 120, `缺省续租时长应为 120 秒，实际 ${remaining}`);

                assert.equal(externalCalls.write, leaseBaselineWrites, '租约续租不得发起任何外部写');
            });

            await test('矩阵 11-2 续租令牌不匹配被拒，业务行不得改动', async () => {
                const leaseToken = randomUUID();
                const id = await seedOperation(client, {
                    state: 'sending', owner: 'lease-token-mismatch', leaseToken, executionGeneration: 1, lease: 'active', leaseSeconds: 300,
                });
                const before = await readOperation(client, id);

                await assert.rejects(
                    () => renewOperationLease(database, {
                        operationId: id, leaseToken: randomUUID(), executionGeneration: 1,
                    }),
                    (error: unknown) => error instanceof DistributionExecutionError && error.code === 'LEASE_LOST',
                );

                const after = await readOperation(client, id);
                assert.equal(after.state, 'sending');
                assert.equal(after.lease_token, leaseToken, '被拒后不得改动租约令牌');
                assert.equal(new Date(after.lease_expires_at).getTime(), new Date(before.lease_expires_at).getTime(),
                    '被拒后不得改动租约到期时间');
            });

            await test('矩阵 11-3 续租过期租约被拒，业务行不得改动', async () => {
                const leaseToken = randomUUID();
                const id = await seedOperation(client, {
                    state: 'sending', owner: 'lease-expired', leaseToken, executionGeneration: 1, lease: 'expired',
                });
                const before = await readOperation(client, id);

                await assert.rejects(
                    () => renewOperationLease(database, { operationId: id, leaseToken, executionGeneration: 1 }),
                    (error: unknown) => error instanceof DistributionExecutionError && error.code === 'LEASE_EXPIRED',
                );

                const after = await readOperation(client, id);
                assert.equal(after.state, 'sending');
                assert.equal(new Date(after.lease_expires_at).getTime(), new Date(before.lease_expires_at).getTime(),
                    '被拒后不得改动租约到期时间');
                assert.equal(externalCalls.write, leaseBaselineWrites, '续租被拒不发起任何外部写');
            });

            await test('矩阵 11-4 过期 reserved 回收为可再次领取，并递增执行代次', async () => {
                const id = await seedOperation(client, {
                    state: 'reserved', owner: 'lease-reclaim-reserved', leaseToken: randomUUID(), executionGeneration: 2, lease: 'expired',
                });

                const result = await reclaimExpiredOperations(database, { owner: 'lease-reclaim-reserved', limit: 10 });
                assert.equal(result.reclaimedReserved, 1, '过期的 reserved 必须被回收');
                assert.equal(result.markedUnknown, 0, 'reserved 回收不得算作结果未知');
                assert.ok(result.operationIds.includes(id), '回收结果必须给出操作 ID');

                const row = await readOperation(client, id);
                assert.equal(row.state, 'reserved', '回收后仍是 reserved，可再次领取');
                assert.equal(row.lease_token, null, '回收后必须清空租约令牌');
                assert.equal(row.lease_expires_at, null, '回收后必须清空租约到期时间');
                assert.equal(Number(row.execution_generation), 3, '回收必须递增执行代次，使旧 Worker 的迟到结果失效');

                const claimed = await claimOperation(database, { operationId: id, owner: 'distribution', leaseSeconds: 60 });
                assert.equal(claimed.state, 'reserved');
                assert.ok(claimed.leaseToken, '回收后的操作必须能再次领取');
                assert.equal(externalCalls.write, leaseBaselineWrites, '回收不得发起任何外部写');
            });

            await test('矩阵 11-5 过期 sending 回收为 unknown，不得回到 reserved', async () => {
                const id = await seedOperation(client, {
                    state: 'sending', owner: 'lease-reclaim-sending', leaseToken: randomUUID(), executionGeneration: 1, lease: 'expired',
                });

                const result = await reclaimExpiredOperations(database, { owner: 'lease-reclaim-sending', limit: 10 });
                assert.equal(result.markedUnknown, 1, '过期的 sending 必须按结果未知处理');
                assert.equal(result.reclaimedReserved, 0, 'sending 回收不得算作可再领取');
                assert.ok(result.operationIds.includes(id));

                const row = await readOperation(client, id);
                assert.equal(row.state, 'unknown', '已记 sending 的过期操作必须置为 unknown');
                assert.notEqual(row.state, 'reserved', '结果不可信的操作绝不得回到 reserved');
                assert.equal(row.last_error_code, 'OPERATION_LEASE_EXPIRED');
                assert.ok(row.last_error, '必须写入脱敏的错误说明');
                assert.equal(/pan\.(quark|baidu)\.com/.test(String(row.last_error)), false, '错误说明不得含分享链接');
                assert.equal(row.lease_token, null, '回收后必须清空租约令牌');
                assert.equal(row.lease_expires_at, null, '回收后必须清空租约到期时间');
            });

            await test('矩阵 11-6 回收不动 confirmed 与 unknown', async () => {
                const confirmed = await seedOperation(client, {
                    state: 'confirmed', owner: 'lease-reclaim-terminal', leaseToken: randomUUID(), executionGeneration: 1, lease: 'expired',
                });
                const unknown = await seedOperation(client, {
                    state: 'unknown', owner: 'lease-reclaim-terminal', leaseToken: randomUUID(), executionGeneration: 1, lease: 'expired',
                });
                const confirmedBefore = await readOperation(client, confirmed);
                const unknownBefore = await readOperation(client, unknown);

                const result = await reclaimExpiredOperations(database, { owner: 'lease-reclaim-terminal', limit: 10 });
                assert.equal(result.reclaimedReserved, 0);
                assert.equal(result.markedUnknown, 0);
                assert.deepEqual(result.operationIds, [], '终态与未知态都不得被回收');

                const confirmedAfter = await readOperation(client, confirmed);
                const unknownAfter = await readOperation(client, unknown);
                assert.equal(confirmedAfter.state, 'confirmed');
                assert.equal(unknownAfter.state, 'unknown');
                assert.equal(new Date(confirmedAfter.lease_expires_at).getTime(),
                    new Date(confirmedBefore.lease_expires_at).getTime(), 'confirmed 不得被改动');
                assert.equal(new Date(unknownAfter.lease_expires_at).getTime(),
                    new Date(unknownBefore.lease_expires_at).getTime(), 'unknown 不得被改动');
            });

            await test('矩阵 12-1 回读异常落对账阻塞，事件不再可领取也不重复下发', async () => {
                const fixture = await seedEvent(database, client, { masterKey: 'm2-readback-failed', publishRevision: 1 });
                const fake = createFakeClient({
                    submit: async () => appliedResponse(fixture),
                    binding: async () => {
                        throw new HaloPublicationClientError('HALO_TIMEOUT', 'HALO_TIMEOUT', 504, 'unknown');
                    },
                });

                const outcome = await run(fake.client, database);
                assert.equal(outcome, 'unknown', '回读异常必须按结果不可信处理');

                const step = await client.query(
                    `SELECT state FROM resource_halo_publish_steps WHERE outbox_event_id = $1 AND step = 'READBACK'`,
                    [fixture.eventId]);
                assert.equal(step.rows[0].state, 'unknown', '回读异常不得记为普通失败');

                const blocks = await client.query(
                    `SELECT state, reason FROM resource_halo_reconciliation_blocks WHERE outbox_event_id = $1`,
                    [fixture.eventId]);
                assert.equal(blocks.rows.length, 1, '回读异常必须落持久化对账阻塞');
                assert.equal(blocks.rows[0].state, 'open');
                assert.equal(blocks.rows[0].reason, 'READBACK_FAILED', '阻塞原因必须是可区分的稳定码');

                const event = await client.query(
                    `SELECT state, last_error_code FROM resource_halo_publish_outbox WHERE id = $1`, [fixture.eventId]);
                assert.equal(event.rows[0].state, 'failed', '阻塞落库后事件不得回到可领取队列');
                assert.equal(event.rows[0].last_error_code, 'HALO_TIMEOUT', '必须保留真实失败原因');

                const binding = await client.query(
                    'SELECT applied_revision FROM resource_publication_bindings WHERE id = $1', [fixture.bindingId]);
                assert.equal(String(binding.rows[0].applied_revision), '0', '结果不可信不得推进水位');

                // 阻塞未解除前不得再次领取，也不得重复下发远端写。
                const writesBefore = externalCalls.write;
                assert.equal(await run(fake.client, database), 'empty', '有未决阻塞时不得再次领取');
                assert.equal(externalCalls.write, writesBefore, '回读失败后不得重复下发外部写');
                assert.equal(fake.calls.submit, 1, '命令只应下发过一次');
            });

            await test('矩阵 12-2 回读结果不符同样落对账阻塞，不得按普通失败重发', async () => {
                const fixture = await seedEvent(database, client, { masterKey: 'm2-readback-mismatch', publishRevision: 1 });
                const fake = createFakeClient({
                    submit: async () => appliedResponse(fixture),
                    // 远端已应用但实际版本落后：核对不通过。
                    binding: async () => bindingView(fixture, { appliedRevision: '0' }),
                });

                const outcome = await run(fake.client, database);
                assert.equal(outcome, 'unknown', '回读结果不符必须按结果不可信处理');

                const step = await client.query(
                    `SELECT state FROM resource_halo_publish_steps WHERE outbox_event_id = $1 AND step = 'READBACK'`,
                    [fixture.eventId]);
                assert.equal(step.rows[0].state, 'unknown', '回读结果不符不得记为普通失败');

                const blocks = await client.query(
                    `SELECT state, reason FROM resource_halo_reconciliation_blocks WHERE outbox_event_id = $1`,
                    [fixture.eventId]);
                assert.equal(blocks.rows.length, 1, '回读结果不符必须落持久化对账阻塞');
                assert.equal(blocks.rows[0].reason, 'READBACK_MISMATCH');

                const event = await client.query(
                    `SELECT state, last_error_code FROM resource_halo_publish_outbox WHERE id = $1`, [fixture.eventId]);
                assert.equal(event.rows[0].state, 'failed', '阻塞落库后事件不得回到可领取队列');

                const writesBefore = externalCalls.write;
                assert.equal(await run(fake.client, database), 'empty');
                assert.equal(externalCalls.write, writesBefore, '回读不符后不得重复下发外部写');
            });

            await test('矩阵 12-3 阻塞落库失败时事件置 dead，不得回到可领取队列', async () => {
                const fixture = await seedEvent(database, client, { masterKey: 'm2-readback-block-fail', publishRevision: 1 });
                // 模拟对账阻塞落库失败：阻塞写不进去时事件必须置终态。
                await client.query(`CREATE OR REPLACE FUNCTION m2_fail_reconciliation_block() RETURNS trigger AS $$
                    BEGIN RAISE EXCEPTION '模拟对账阻塞落库失败'; END;
                $$ LANGUAGE plpgsql`);
                await client.query(`CREATE TRIGGER m2_readback_block_fail
                    BEFORE INSERT ON resource_halo_reconciliation_blocks
                    FOR EACH ROW EXECUTE FUNCTION m2_fail_reconciliation_block()`);
                try {
                    const fake = createFakeClient({
                        submit: async () => appliedResponse(fixture),
                        binding: async () => {
                            throw new HaloPublicationClientError('HALO_TIMEOUT', 'HALO_TIMEOUT', 504, 'unknown');
                        },
                    });

                    const outcome = await run(fake.client, database);
                    assert.equal(outcome, 'unknown');

                    const event = await client.query(
                        `SELECT state, last_error_code FROM resource_halo_publish_outbox WHERE id = $1`, [fixture.eventId]);
                    assert.equal(event.rows[0].state, 'dead', '阻塞落库失败时事件必须置终态 dead');
                    assert.equal(event.rows[0].last_error_code, 'HALO_TIMEOUT');

                    const blocks = await client.query(
                        `SELECT id FROM resource_halo_reconciliation_blocks WHERE outbox_event_id = $1`, [fixture.eventId]);
                    assert.equal(blocks.rows.length, 0);

                    const writesBefore = externalCalls.write;
                    assert.equal(await run(fake.client, database), 'empty', 'dead 事件不得重新进入可领取队列');
                    assert.equal(externalCalls.write, writesBefore, '不得重复下发外部写');
                } finally {
                    await client.query(`DROP TRIGGER IF EXISTS m2_readback_block_fail ON resource_halo_reconciliation_blocks`);
                    await client.query(`DROP FUNCTION IF EXISTS m2_fail_reconciliation_block()`);
                }
            });
        } finally {
            client.release();
        }
    });
});
