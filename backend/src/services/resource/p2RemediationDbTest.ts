import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import type pg from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import { FakePanProvider } from '../pan/fakePanProvider.js';
import {
    buildPublishPayload,
    computePayloadDigest,
    getOrCreateBinding,
    type HaloPublicationOperation,
} from './haloPublicationBindingService.js';
import { claimHaloBindingPublishEvent } from './haloBindingPublishWorker.js';
import { createResourceDistributionPlan } from './distributionPlanService.js';
import { processDistributionStep } from './distributionWorker.js';
import { buildManifest } from './manifestService.js';
import { DEFAULT_VOLUME_KEY, releaseReservation, reserveStorage } from './storageGovernanceService.js';
import { verifyHaloReconciliationBlock, type ReconciliationVerificationContext } from './reconciliationVerification.js';
import type { HaloBindingView, HaloCommandView, HaloPublicationClient } from './haloPublicationClient.js';

/**
 * P2 修复验收（数据库级）：安全处置放行、冻结任务不占卷空间、对账真实性三要素。
 *
 * 覆盖三条硬性验收条件：
 *
 * - **P0-05 紧急撤回**：冻结、未决写入（对账阻塞）与同绑定低版本待发事件同时存在时，
 *   只收缩曝光的安全处置（UNPUBLISH/HIDE_SOURCE/DISABLE_DOWNLOAD）仍必须被领取；
 *   常规发布（PUBLISH）继续被冻结与对账阻塞挡住。
 * - **P1-01 存储预留释放**：反复调度被冻结的分发任务不得让有效预留单调增长；
 *   同一目标的预留幂等键不含执行代数，释放后重新占用必须复用同一行。
 * - **P0-06 对账真实性**：版本、摘要、实际曝光状态三者全部符合才允许判定「远端已应用」，
 *   任一要素缺失或不符一律证据不足（保留对账阻塞）。
 *
 * 夹具沿用既有测试的写法：`withScratchDatabase` 建一次性库、断言用 `node:assert/strict`。
 */

const content = Buffer.from('p2 remediation fixture');
const sha256 = createHash('sha256').update(content).digest('hex');
const fileName = 'p2-remediation.txt';
const manifest = buildManifest([{ relativePath: fileName, sizeBytes: content.length, sha256, role: 'FILE' }]);

/** 单次分发的预留额度下限（默认存储配置 `per_task_reservation_bytes` = 1 GiB）。 */
const ONE_RESERVATION_BYTES = 1073741824;

/** 远端绑定视图的默认形状：版本达标、摘要缺省、公开可见。 */
function remoteView(overrides: Partial<HaloBindingView> = {}): HaloBindingView {
    return {
        bindingId: '11111111-1111-4111-8111-111111111111',
        siteKey: 'default',
        externalKey: 'tg-vault:master:p2',
        publishRevision: '3',
        appliedRevision: '3',
        appliedDigest: null,
        remoteVersion: 'rv-1',
        manualLockVersion: null,
        manualUnpublished: false,
        lockedFields: [],
        articleName: '文章',
        resourceName: '资源',
        slug: 'slug-1',
        canonicalUrl: null,
        visible: 'PUBLIC',
        downloadEnabled: true,
        sourceDigest: null,
        sources: [],
        ...overrides,
    };
}

/** 只回读绑定视图的假客户端：命令视图与命令下发都不该被触发。 */
function fakeClient(view: HaloBindingView): HaloPublicationClient {
    return {
        origin: 'https://halo.example.invalid',
        async getCapabilities() {
            throw new Error('未预期的能力查询');
        },
        async submitCommand() {
            throw new Error('未预期的命令下发');
        },
        async getBinding() {
            return view;
        },
        async getCommand(): Promise<HaloCommandView> {
            throw new Error('未预期的命令视图查询');
        },
    };
}

/** 生效中的冻结事实（作用域命中发布绑定）。 */
async function freezeScope(database: pg.Pool, scopeType: string, scopeId: string): Promise<void> {
    await database.query(
        `INSERT INTO resource_freeze_records (scope_type, scope_id, state, reason_code, reason, frozen_by)
         VALUES ($1, $2, 'frozen', 'COMPLAINT', 'P2 修复验收：冻结事实', 'test')`,
        [scopeType, scopeId]);
}

/** 未决对账阻塞（远端写入结果未知，必须挡住常规领取）。 */
async function openReconciliationBlock(database: pg.Pool, outboxEventId: string, bindingId: string): Promise<void> {
    await database.query(
        `INSERT INTO resource_halo_reconciliation_blocks (outbox_event_id, binding_id, reason, next_check_at)
         VALUES ($1, $2, 'TIMEOUT_UNKNOWN', now())`,
        [outboxEventId, bindingId]);
}

interface SeededEvent {
    bindingId: string;
    eventId: string;
    publishRevision: string;
    operation: HaloPublicationOperation;
    payloadDigest: string;
}

/** 建立主档 + 发布绑定，并写入一个新版（`protocol_version = 2`）绑定协议事件。 */
async function seedBindingEvent(
    database: pg.Pool,
    input: { masterKey: string; publishRevision: number; operation: HaloPublicationOperation },
): Promise<SeededEvent> {
    const masterId = String((await database.query(
        `INSERT INTO resource_masters (master_key, title, normalized_title, resource_type)
         VALUES ($1, $1, $1, 'video')
         ON CONFLICT (master_key) DO UPDATE SET title = EXCLUDED.title RETURNING id`,
    [input.masterKey])).rows[0].id);
    const { binding } = await getOrCreateBinding(database, { siteKey: 'default', masterId });
    const publishRevision = String(input.publishRevision);
    const payload = buildPublishPayload({
        siteKey: 'default',
        bindingId: binding.id,
        externalKey: binding.externalKey,
        publishRevision,
        operation: input.operation,
        expectedRemoteVersion: 'rv-31',
        manualLockVersion: '0',
    });
    const payloadDigest = computePayloadDigest(payload);
    const idempotencyKey = `halo:default:${binding.id}:${publishRevision}:${input.operation}`;
    const inserted = await database.query<{ id: string }>(
        `INSERT INTO resource_halo_publish_outbox
            (candidate_id, candidate_version, asset_set_id, asset_set_version, source_revision, idempotency_key,
             payload, protocol_version, binding_id, publish_revision, operation, payload_digest, state, available_at)
         VALUES (NULL, NULL, NULL, NULL, NULL, $1, $2::jsonb, 2, $3::uuid, $4, $5, $6, 'pending', now())
         RETURNING id`,
        [idempotencyKey, JSON.stringify(payload), binding.id, input.publishRevision, input.operation, payloadDigest]);
    await database.query(
        'UPDATE resource_publication_bindings SET publish_revision = $2, updated_at = now() WHERE id = $1',
        [binding.id, input.publishRevision]);
    return {
        bindingId: binding.id,
        eventId: String(inserted.rows[0].id),
        publishRevision,
        operation: input.operation,
        payloadDigest,
    };
}

interface DistributionFixture {
    candidateId: string;
    assetSetId: string;
    accountId: string;
    targetId: string;
    provider: FakePanProvider;
    readFile: (fileId: string, offset: number, signal: AbortSignal) => AsyncIterable<Uint8Array>;
}

/** 候选 + 资产集 + 存储账号 + 分发目标（沿用 `distributionWorkerDbTest.ts` 的夹具形状）。 */
async function distributionFixture(database: pg.Pool, suffix: string): Promise<DistributionFixture> {
    const sourceId = String((await database.query(
        `INSERT INTO resource_sources (kind, name) VALUES ('test', $1) RETURNING id`,
    [`p2-remediation-${suffix}`])).rows[0].id);
    const candidateId = String((await database.query(
        `INSERT INTO resource_candidates (source_id, external_key, title, status)
         VALUES ($1, $2, 'P2 remediation candidate', 'approved') RETURNING id`,
    [sourceId, `p2-${suffix}-${randomBytes(4).toString('hex')}`])).rows[0].id);
    const fileId = String((await database.query(
        `INSERT INTO files (name, stored_name, type, size, path)
         VALUES ($1, $1, 'document', $2, $1) RETURNING id`,
    [fileName, content.length])).rows[0].id);
    const assetSetId = String((await database.query(
        `INSERT INTO resource_asset_sets (candidate_id, kind, version, content_fingerprint)
         VALUES ($1, 'ORIGINAL', 1, $2) RETURNING id`,
    [candidateId, manifest.contentFingerprint])).rows[0].id);
    await database.query(
        `INSERT INTO resource_assets (asset_set_id, file_id, relative_path, file_name, size_bytes, sha256)
         VALUES ($1, $2, $3, $3, $4, $5)`,
        [assetSetId, fileId, fileName, content.length, sha256]);
    await database.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [assetSetId]);
    const accountId = String((await database.query(
        `INSERT INTO storage_accounts (type, name, config, is_active)
         VALUES ('quark', $1, '{}'::jsonb, true) RETURNING id`,
    [`p2 remediation account ${randomBytes(4).toString('hex')}`])).rows[0].id);
    const plan = await createResourceDistributionPlan({
        candidateId,
        assetSetId,
        idempotencyKey: randomUUID(),
        publishPolicy: 'ANY_READY',
        targets: [{ provider: 'quark', storageAccountId: accountId, targetFolder: `/p2-${suffix}`, transferMode: 'STAGED_TRANSFER' }],
    }, database);
    const targetId = String(plan.targets[0].targetId);
    const provider = new FakePanProvider('quark');
    async function* readFile(id: string, offset: number, signal: AbortSignal) {
        assert.equal(id, fileId);
        signal.throwIfAborted();
        yield content.subarray(offset);
    }
    return { candidateId, assetSetId, accountId, targetId, provider, readFile };
}

/* -------------------------------------------------------------------------- */
/* A. P0-05 紧急撤回：冻结、暂停、未决写入存在时仍可执行收缩曝光                    */
/* -------------------------------------------------------------------------- */

test('P0-05 紧急撤回：冻结与未决写入存在时仍可领取收缩曝光事件', async () => {
    await withScratchDatabase(async database => {
        await test('P0-05 冻结 + 未决对账阻塞下 UNPUBLISH 仍被领取', async () => {
            const unpublish = await seedBindingEvent(database, {
                masterKey: 'p2-a1', publishRevision: 3, operation: 'UNPUBLISH',
            });
            await freezeScope(database, 'publication', unpublish.bindingId);
            await openReconciliationBlock(database, unpublish.eventId, unpublish.bindingId);

            const claimed = await claimHaloBindingPublishEvent(database);
            assert.ok(claimed, '冻结与未决对账阻塞不得挡住紧急撤回（改动前这里返回 null）');
            assert.equal(claimed.id, unpublish.eventId);
            assert.equal(claimed.operation, 'UNPUBLISH');
            assert.equal(claimed.publishRevision, '3');

            const row = await database.query<{ state: string }>(
                'SELECT state FROM resource_halo_publish_outbox WHERE id = $1', [unpublish.eventId]);
            assert.equal(row.rows[0].state, 'processing', '被领取的事件必须进入在途状态');
        });

        await test('P0-05 冻结 + 未决对账阻塞下 PUBLISH 领不到', async () => {
            const publish = await seedBindingEvent(database, {
                masterKey: 'p2-a2', publishRevision: 1, operation: 'PUBLISH',
            });
            await freezeScope(database, 'publication', publish.bindingId);
            await openReconciliationBlock(database, publish.eventId, publish.bindingId);

            assert.equal(await claimHaloBindingPublishEvent(database), null,
                '冻结与未决对账阻塞必须挡住常规发布');

            const row = await database.query<{ state: string }>(
                'SELECT state FROM resource_halo_publish_outbox WHERE id = $1', [publish.eventId]);
            assert.equal(row.rows[0].state, 'pending', '被挡住的常规发布必须保持排队');
        });

        await test('P0-05 安全处置不受同绑定最低版本限制', async () => {
            const publish = await seedBindingEvent(database, {
                masterKey: 'p2-a3', publishRevision: 1, operation: 'PUBLISH',
            });
            const unpublish = await seedBindingEvent(database, {
                masterKey: 'p2-a3', publishRevision: 3, operation: 'UNPUBLISH',
            });
            await freezeScope(database, 'publication', publish.bindingId);
            await openReconciliationBlock(database, publish.eventId, publish.bindingId);

            const claimed = await claimHaloBindingPublishEvent(database);
            assert.ok(claimed, '同绑定存在更低版本的待发事件时，紧急撤回仍必须被领取');
            assert.equal(claimed.id, unpublish.eventId, '必须领取 UNPUBLISH 而不是低版本的 PUBLISH');
            assert.equal(claimed.publishRevision, '3');

            const pending = await database.query<{ state: string }>(
                'SELECT state FROM resource_halo_publish_outbox WHERE id = $1', [publish.eventId]);
            assert.equal(pending.rows[0].state, 'pending', '低版本常规发布不得被顺带领取');
        });
    }, { lockTimeoutMs: 5000 });
});

/* -------------------------------------------------------------------------- */
/* B. P1-01 存储预留释放：反复调度冻结任务不增加有效预留                          */
/* -------------------------------------------------------------------------- */

test('P1-01 反复调度冻结的分发任务不增加有效预留', async context => {
    await withScratchDatabase(async database => {
        const fixture = await distributionFixture(database, 'freeze');
        const upload = context.mock.method(fixture.provider, 'uploadFile');
        const transfer = context.mock.method(fixture.provider, 'remoteTransfer');
        const share = context.mock.method(fixture.provider, 'createShare');

        await freezeScope(database, 'candidate', fixture.candidateId);

        for (let index = 0; index < 3; index += 1) {
            assert.equal(await processDistributionStep(database, fixture.targetId, fixture.provider, fixture.readFile),
                'idle', '冻结候选的分发目标必须保持 idle');
        }

        const effective = await database.query<{ count: string; bytes: string }>(
            `SELECT COUNT(*)::text AS count, COALESCE(SUM(reserved_bytes), 0)::text AS bytes
             FROM resource_storage_reservations
             WHERE owner_type = 'distribution' AND owner_id = $1 AND state = 'reserved'
               AND expires_at > clock_timestamp()`,
            [fixture.targetId]);
        assert.ok(Number(effective.rows[0].count) <= 1,
            `反复调度不得留下多行有效预留，实际 ${effective.rows[0].count}`);
        assert.ok(Number(effective.rows[0].bytes) <= ONE_RESERVATION_BYTES,
            `有效预留总量不得超过一次预留量，实际 ${effective.rows[0].bytes}`);

        const all = await database.query<{ count: string }>(
            `SELECT COUNT(*)::text AS count FROM resource_storage_reservations
             WHERE owner_type = 'distribution' AND owner_id = $1`,
            [fixture.targetId]);
        assert.ok(Number(all.rows[0].count) <= 1,
            `同一目标不得因为反复调度新建预留行，实际 ${all.rows[0].count}`);

        const target = await database.query<{ last_error_code: string | null }>(
            'SELECT last_error_code FROM resource_distribution_targets WHERE id = $1', [fixture.targetId]);
        assert.equal(target.rows[0].last_error_code, 'FROZEN_BLOCKED', '必须记录冻结原因');

        assert.equal(upload.mock.callCount(), 0, '冻结后不得发生上传写入');
        assert.equal(transfer.mock.callCount(), 0, '冻结后不得发生转存写入');
        assert.equal(share.mock.callCount(), 0, '冻结后不得建分享');
    }, { lockTimeoutMs: 5000 });
});

test('P1-01 预留幂等键不含执行代数，释放后复用同一行', async context => {
    await withScratchDatabase(async database => {
        const fixture = await distributionFixture(database, 'reserve');
        context.mock.method(fixture.provider, 'uploadFile');

        // 完整跑通一次分发：成功路径会提交预留。
        let state = 'idle';
        for (let index = 0; index < 16 && state !== 'READY'; index += 1) {
            state = await processDistributionStep(database, fixture.targetId, fixture.provider, fixture.readFile);
        }
        assert.equal(state, 'READY', `分发应当完成写入，实际 ${state}`);

        const rows = await database.query<{ id: string; idempotency_key: string; state: string; reserved_bytes: string }>(
            `SELECT id, idempotency_key, state, reserved_bytes::text AS reserved_bytes
             FROM resource_storage_reservations
             WHERE owner_type = 'distribution' AND owner_id = $1`,
            [fixture.targetId]);
        assert.equal(rows.rows.length, 1, '同一目标只允许占用一行预留');
        assert.equal(rows.rows[0].idempotency_key, `distribution:${fixture.targetId}`,
            '预留幂等键不得包含执行代数');
        assert.equal(rows.rows[0].state, 'committed');
        assert.ok(Number(rows.rows[0].reserved_bytes) <= ONE_RESERVATION_BYTES,
            '单次预留不得超过配置额度');

        // 释放后重新占用：必须重新激活同一行，而不是新建行。
        const ownerId = randomUUID();
        const idempotencyKey = `distribution:${ownerId}`;
        const estimate = {
            volumeKey: DEFAULT_VOLUME_KEY,
            ownerType: 'distribution',
            ownerId,
            estimatedInputBytes: 1024,
            estimatedOutputBytes: ONE_RESERVATION_BYTES - 1024,
            idempotencyKey,
        } as const;
        const first = await reserveStorage(estimate, database);
        assert.equal(first.state, 'reserved');
        assert.equal(first.reservedBytes, ONE_RESERVATION_BYTES, '单次预留量按配置额度占用');
        await releaseReservation(first.id, database, { reason: 'frozen_blocked' });

        const second = await reserveStorage(estimate, database);
        assert.equal(second.id, first.id, '释放后必须重新激活同一行预留');
        assert.equal(second.state, 'reserved');
        assert.equal(second.reservedBytes, ONE_RESERVATION_BYTES);

        const reactivated = await database.query<{ count: string; reserved_bytes: string }>(
            `SELECT COUNT(*)::text AS count, COALESCE(SUM(reserved_bytes), 0)::text AS reserved_bytes
             FROM resource_storage_reservations
             WHERE idempotency_key = $1 AND state = 'reserved' AND expires_at > clock_timestamp()`,
            [idempotencyKey]);
        assert.equal(Number(reactivated.rows[0].count), 1, '同一幂等键只允许占用一行');
        assert.equal(Number(reactivated.rows[0].reserved_bytes), ONE_RESERVATION_BYTES,
            '有效预留总量不得超过一次预留量');
    }, { lockTimeoutMs: 5000 });
});

/* -------------------------------------------------------------------------- */
/* C. P0-06 对账真实性：版本、摘要、实际曝光状态全部符合才允许确认成功              */
/* -------------------------------------------------------------------------- */

test('P0-06 对账真实性：三要素全部符合才允许确认远端已应用', async () => {
    await withScratchDatabase(async database => {
        const unpublish = await seedBindingEvent(database, {
            masterKey: 'p2-c1', publishRevision: 3, operation: 'UNPUBLISH',
        });
        const context: ReconciliationVerificationContext = {
            outboxEventId: unpublish.eventId,
            bindingId: unpublish.bindingId,
            siteKey: 'default',
            publishRevision: unpublish.publishRevision,
            operation: unpublish.operation,
            payloadDigest: unpublish.payloadDigest,
        };
        const otherDigest = `sha256:${'b'.repeat(64)}`;

        await test('P0-06 版本达标但摘要不同 → 证据不足（REMOTE_DIGEST_UNVERIFIED）', async () => {
            const check = await verifyHaloReconciliationBlock(fakeClient(remoteView({
                appliedRevision: '3',
                appliedDigest: otherDigest,
                visible: 'HIDDEN',
                downloadEnabled: false,
            })), context);
            assert.equal(check.conclusive, false);
            assert.equal(check.applied, null);
            assert.equal(check.reasonCode, 'REMOTE_DIGEST_UNVERIFIED');
            assert.equal(check.detail.versionSatisfied, true);
            assert.equal(check.detail.digestSatisfied, false);
        });

        await test('P0-06 版本摘要达标但远端仍公开 → 证据不足（REMOTE_VISIBILITY_UNVERIFIED）', async () => {
            const check = await verifyHaloReconciliationBlock(fakeClient(remoteView({
                appliedRevision: '3',
                appliedDigest: unpublish.payloadDigest,
                visible: 'PUBLIC',
                downloadEnabled: true,
            })), context);
            assert.equal(check.conclusive, false);
            assert.equal(check.applied, null);
            assert.equal(check.reasonCode, 'REMOTE_VISIBILITY_UNVERIFIED');
            assert.equal(check.detail.versionSatisfied, true);
            assert.equal(check.detail.digestSatisfied, true);
            assert.equal(check.detail.visibilitySatisfied, false);
        });

        await test('P0-06 三要素全部达标 → 判定远端已应用', async () => {
            const hidden = await verifyHaloReconciliationBlock(fakeClient(remoteView({
                appliedRevision: '3',
                appliedDigest: unpublish.payloadDigest,
                visible: 'HIDDEN',
                downloadEnabled: true,
            })), context);
            assert.equal(hidden.conclusive, true);
            assert.equal(hidden.applied, true);
            assert.equal(hidden.detail.versionSatisfied, true);
            assert.equal(hidden.detail.digestSatisfied, true);
            assert.equal(hidden.detail.visibilitySatisfied, true);

            const downloadClosed = await verifyHaloReconciliationBlock(fakeClient(remoteView({
                appliedRevision: '3',
                appliedDigest: unpublish.payloadDigest,
                visible: 'PUBLIC',
                downloadEnabled: false,
            })), context);
            assert.equal(downloadClosed.conclusive, true);
            assert.equal(downloadClosed.applied, true);
        });

        await test('P0-06 远端不回报摘要 → 不得判成功', async () => {
            const check = await verifyHaloReconciliationBlock(fakeClient(remoteView({
                appliedRevision: '3',
                appliedDigest: null,
                visible: 'HIDDEN',
                downloadEnabled: false,
            })), context);
            assert.equal(check.conclusive, false);
            assert.equal(check.applied, null);
            assert.equal(check.reasonCode, 'REMOTE_DIGEST_UNVERIFIED');
            assert.equal(check.detail.digestSatisfied, false);
        });

        await test('P0-06 常规发布要求远端明确可见', async () => {
            const publish = await seedBindingEvent(database, {
                masterKey: 'p2-c2', publishRevision: 1, operation: 'PUBLISH',
            });
            const publishContext: ReconciliationVerificationContext = {
                outboxEventId: publish.eventId,
                bindingId: publish.bindingId,
                siteKey: 'default',
                publishRevision: publish.publishRevision,
                operation: publish.operation,
                payloadDigest: publish.payloadDigest,
            };
            const hidden = await verifyHaloReconciliationBlock(fakeClient(remoteView({
                appliedRevision: '1',
                appliedDigest: publish.payloadDigest,
                visible: 'HIDDEN',
                downloadEnabled: true,
            })), publishContext);
            assert.equal(hidden.conclusive, false);
            assert.equal(hidden.applied, null);
            assert.equal(hidden.reasonCode, 'REMOTE_VISIBILITY_UNVERIFIED');

            const visible = await verifyHaloReconciliationBlock(fakeClient(remoteView({
                appliedRevision: '1',
                appliedDigest: publish.payloadDigest,
                visible: 'PUBLIC',
                downloadEnabled: true,
            })), publishContext);
            assert.equal(visible.conclusive, true);
            assert.equal(visible.applied, true);
        });
    }, { lockTimeoutMs: 5000 });
});
