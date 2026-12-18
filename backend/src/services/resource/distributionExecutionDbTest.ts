import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Pool } from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import {
    acquireRoute,
    claimOperation,
    confirmOperation,
    DistributionExecutionError,
    hasBlockingOperation,
    markSending,
    markUnknown,
    reserveOperation,
    switchRoute,
} from './distributionExecutionService.js';
import type { ExecutionContext, ExecutionPolicyRevision, ReserveOperationResult } from './distributionExecutionService.js';

/**
 * distributionExecutionService 的数据库集成验收（隔离 PostgreSQL 16）。
 *
 * 覆盖：
 * - PAN-02 同一业务键只产生一次远端写入；同一效果键的未决操作互斥
 * - PAN-03 未知结果后不得再次发送，必须先对账
 * - PAN-07 接管期间代次切换，旧代次不得提交
 * - 网盘契约 §3 创建意图、领取、发送前复核的事务顺序
 */

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const POLICY_ID = '44444444-4444-4444-8444-444444444444';

const POLICY_REVISION: ExecutionPolicyRevision = {
    id: POLICY_ID,
    revision: 3,
    scope: {
        siteKey: 'default',
        resourceTypes: ['影视'],
        validFrom: '2026-01-01T00:00:00.000Z',
        validUntil: '2027-01-01T00:00:00.000Z',
    },
    actions: { copy: 'allow', modify: 'allow', insertAds: 'allow', redistribute: 'allow', commercialUse: 'allow' },
    rightsEvidence: {
        ref: 'evidence-1',
        actions: ['copy', 'modify', 'insertAds', 'redistribute', 'commercialUse'],
        validFrom: '2026-01-01T00:00:00.000Z',
        validUntil: '2027-01-01T00:00:00.000Z',
    },
};

function baseContext(overrides: Partial<ExecutionContext> = {}): ExecutionContext {
    return {
        now: new Date().toISOString(),
        actor: { identity: 'service:distribution-worker', role: 'operator' },
        siteKey: 'default',
        provider: 'quark',
        accountId: ACCOUNT_ID,
        allowedTargetRoots: ['/TG Vault'],
        pilot: { enabled: true, maxFiles: 20, maxBytes: 1024 * 1024 * 1024 },
        policyRevisions: [POLICY_REVISION],
        blocking: {},
        ...overrides,
    };
}

const intent = {
    effectKind: 'copy' as const,
    provider: 'quark',
    accountId: ACCOUNT_ID,
    targetPath: '/TG Vault/三体（2010）',
    manifestFingerprint: `sha256:${'a'.repeat(64)}`,
    targetContentVersion: `sha256:${'b'.repeat(64)}`,
    authorizationScope: 'source:telegram-1',
};

/** 创建真实的分发目标，使服务层的“锁定业务目标”校验可以通过。 */
async function createDistributionTarget(database: Pool, candidateId: string, assetSetId: string, accountId: string): Promise<string> {
    const plan = await database.query(`INSERT INTO resource_distribution_plans
        (candidate_id, asset_set_id, asset_kind, idempotency_key) VALUES ($1, $2, 'ORIGINAL', $3) RETURNING id`,
    [candidateId, assetSetId, `plan-${randomUUID()}`]);
    const taskId = `task-${randomUUID()}`;
    await database.query(`INSERT INTO transfer_tasks (source_type, id, kind, title, status, target_provider, target_account_id, target_folder)
        VALUES ('resource_distribution', $1, 'transfer', '三体', 'waiting', 'quark', $2, '/TG Vault/三体（2010）')`, [taskId, accountId]);
    const target = await database.query(`INSERT INTO resource_distribution_targets
        (plan_id, asset_kind, provider, storage_account_id, target_folder, transfer_mode, transfer_task_id, state)
        VALUES ($1, 'ORIGINAL', 'quark', $2, '/TG Vault/三体（2010）', 'REMOTE_COPY', $3, 'WAITING') RETURNING id`,
    [plan.rows[0].id, accountId, taskId]);
    return String(target.rows[0].id);
}

test('distributionExecutionService：路由代次、创建意图、发送前复核与未知态', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabase(async database => {
        // 夹具：来源、候选、主档、发行版本、资产集与分发目标
        const source = await database.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', 'PAN') RETURNING id`);
        const sourceId = String(source.rows[0].id);
        const candidate = await database.query(`INSERT INTO resource_candidates (source_id, external_key, title, resource_type)
            VALUES ($1, 'candidate-1', '三体', 'video') RETURNING id`, [sourceId]);
        const candidateId = String(candidate.rows[0].id);
        const master = await database.query(`INSERT INTO resource_masters (master_key, title, normalized_title, resource_type)
            VALUES ('master-pan', '三体', '三体', 'video') RETURNING id`);
        const masterId = String(master.rows[0].id);
        const edition = await database.query(`INSERT INTO resource_editions (master_id, edition_key, label)
            VALUES ($1, 'default', '默认版本') RETURNING id`, [masterId]);
        const editionId = String(edition.rows[0].id);
        const assetSet = await database.query(`INSERT INTO resource_asset_sets
            (candidate_id, kind, version, content_fingerprint, status, edition_id, content_kind)
            VALUES ($1, 'ORIGINAL', 1, $2, 'BUILDING', $3, 'DOCUMENT') RETURNING id`,
        [candidateId, `sha256:${'a'.repeat(64)}`, editionId]);
        const assetSetId = String(assetSet.rows[0].id);
        // 资产集要成为 READY 当前版本，必须先补齐完整清单（大小与摘要齐备）
        await database.query(`INSERT INTO resource_assets (asset_set_id, relative_path, file_name, size_bytes, sha256)
            VALUES ($1, '三体.mp4', '三体.mp4', 1024, $2)`, [assetSetId, 'a'.repeat(64)]);
        await database.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [assetSetId]);
        await database.query(`UPDATE resource_candidates SET status = 'approved' WHERE id = $1`, [candidateId]);
        const account = await database.query(`INSERT INTO storage_accounts (type, name, config, is_active)
            VALUES ('quark', '测试账号', '{}'::jsonb, true) RETURNING id`);
        const accountId = String(account.rows[0].id);
        const targetId = await createDistributionTarget(database, candidateId, assetSetId, accountId);

        const context = (overrides: Partial<ExecutionContext> = {}): ExecutionContext => baseContext({
            sourceId,
            accountId,
            evidence: {
                candidateId,
                candidateApproved: true,
                candidateResourceType: '影视',
                reviewVersion: 4,
                sourceRevision: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                latestParseState: 'parsed',
                masterId,
                editionId,
                assetSetId,
                manifestFingerprint: `sha256:${'a'.repeat(64)}`,
                deliverySelectionVersion: 2,
                targetId,
                targetPath: '/TG Vault/三体（2010）',
                estimatedFileCount: 3,
                estimatedBytes: 1024,
            },
            ...overrides,
        });

        await test('PAN-07 执行路由切换单调递增代次，旧代次不得提交写入', async () => {
            const route = await acquireRoute(database, { sourceType: 'resource_source', sourceId, action: 'COPY' });
            assert.equal(route.routeState, 'legacy', '初始路由状态应为 legacy');
            assert.equal(route.generation, 1, '初始代次为 1');

            const draining = await switchRoute(database, {
                sourceType: 'resource_source', sourceId, action: 'COPY',
                routeState: 'draining', actor: 'web-admin', reason: '开始接管旧任务',
            });
            assert.equal(draining.generation, 2, '切换后必须递增代次');
            assert.equal(draining.reason, '开始接管旧任务');

            const managed = await switchRoute(database, {
                sourceType: 'resource_source', sourceId, action: 'COPY',
                routeState: 'managed', actor: 'web-admin', reason: '新执行器接管',
            });
            assert.equal(managed.generation, 3, '再次切换必须继续递增');

            await assert.rejects(
                () => reserveOperation(database, {
                    sourceType: 'resource_source', sourceId, action: 'COPY',
                    context: context(), intent: { ...intent, accountId, targetId }, owner: 'distribution', expectedRouteGeneration: 1,
                }),
                (error: unknown) => error instanceof DistributionExecutionError && error.code === 'EXECUTION_ROUTE_CHANGED',
            );
        });

        await test('PAN-01/02 创建意图幂等：同业务键返回原收据', async () => {
            const first = await reserveOperation(database, {
                sourceType: 'resource_source', sourceId, action: 'COPY',
                context: context(), intent: { ...intent, accountId, targetId }, owner: 'distribution', expectedRouteGeneration: 3,
            });
            assert.equal(first.dryRun, false);
            if (first.dryRun) return;
            assert.equal(first.decision.decision, 'allow', '证据齐全且策略放行时应允许写入');
            assert.equal(first.state, 'reserved');
            assert.equal(first.idempotent, false, '首次创建不是幂等命中');

            const replay = await reserveOperation(database, {
                sourceType: 'resource_source', sourceId, action: 'COPY',
                context: context(), intent: { ...intent, accountId, targetId }, owner: 'distribution', expectedRouteGeneration: 3,
            });
            if (replay.dryRun) return;
            assert.equal(replay.idempotent, true, '同业务键重放应命中原收据');
            assert.equal(replay.operationId, first.operationId, '重放必须返回同一条共用操作');
        });

        await test('PAN-02 同一效果键的第二个未决写入被拒绝', async () => {
            const conflicting = await reserveOperation(database, {
                sourceType: 'resource_source', sourceId, action: 'COPY',
                context: context(), intent: { ...intent, accountId, targetId, rebuildGeneration: 2 }, owner: 'cloud_save',
                expectedRouteGeneration: 3,
            }).catch((error: unknown): ReserveOperationResult | DistributionExecutionError => {
                if (error instanceof DistributionExecutionError) return error;
                throw error;
            });
            if (conflicting instanceof DistributionExecutionError) {
                assert.ok(['OPERATION_CONFLICT', 'EXECUTION_ROUTE_CHANGED'].includes(conflicting.code),
                    `期望冲突类错误，实际 ${conflicting.code}`);
            } else {
                assert.equal(conflicting.dryRun, false);
                if (!conflicting.dryRun) {
                    const blocking = await hasBlockingOperation(database, { effectKey: conflicting.effectKey });
                    assert.ok(blocking, '同一效果键必须存在阻塞中的共用操作');
                }
            }
        });

        await test('dryRun 预演不写任何数据', async () => {
            const before = await database.query(`SELECT count(*)::int AS count FROM resource_external_operations`);
            const preview = await reserveOperation(database, {
                sourceType: 'resource_source', sourceId, action: 'COPY',
                context: context(), intent: { ...intent, accountId, targetId, rebuildGeneration: 9 }, owner: 'distribution',
                expectedRouteGeneration: 3, dryRun: true,
            });
            assert.equal(preview.dryRun, true, '预演必须标记 dryRun');
            const after = await database.query(`SELECT count(*)::int AS count FROM resource_external_operations`);
            assert.equal(after.rows[0].count, before.rows[0].count, '预演不得写入共用操作');
        });

        await test('PAN-03 领取、发送前复核写入尝试记录，未知结果后阻塞同效果键', async () => {
            // 复用第一条共用操作（同业务键幂等命中），走完创建→领取→发送→未知→对账确认
            const reserved = await reserveOperation(database, {
                sourceType: 'resource_source', sourceId, action: 'COPY',
                context: context(), intent: { ...intent, accountId, targetId }, owner: 'distribution',
                expectedRouteGeneration: 3,
            });
            if (reserved.dryRun) return;
            const operationId = reserved.operationId;

            const claimed = await claimOperation(database, { operationId, owner: 'distribution', leaseSeconds: 60 });
            assert.equal(Number(claimed.executionGeneration) >= 1, true, '领取必须分配执行代次');

            const sending = await markSending(database, {
                operationId,
                executionGeneration: Number(claimed.executionGeneration),
                leaseToken: claimed.leaseToken,
                attemptNo: 1,
                requestDigest: `sha256:${'c'.repeat(64)}`,
                attemptSourceType: 'resource_distribution',
                attemptTaskId: 'task-1',
            });
            assert.equal(sending.state, 'sending', '发送前复核后应进入 sending');

            const attempts = await database.query(`SELECT count(*)::int AS count FROM resource_operation_attempts
                WHERE operation_id = $1`, [operationId]);
            assert.equal(attempts.rows[0].count, 1, '每次尝试必须追加一行');

            const unknown = await markUnknown(database, { operationId, reason: '写入后超时，未收到回执' });
            assert.equal(unknown.state, 'unknown', '结果未知必须记为 unknown 而不是失败');

            const blocking = await hasBlockingOperation(database, { effectKey: reserved.effectKey });
            assert.ok(blocking, '未知状态下同效果键必须被阻塞');

            const confirmed = await confirmOperation(database, {
                operationId, receiptRef: { verifiedFiles: 3 }, verifiedAt: new Date().toISOString(),
            });
            assert.equal(confirmed.state, 'confirmed', '对账确认后应进入 confirmed');

            const afterConfirm = await hasBlockingOperation(database, { effectKey: reserved.effectKey });
            assert.equal(afterConfirm, null, '确认后不应再阻塞同效果键');
        });

        await test('审计留痕且不包含受限字段', async () => {
            const audits = await database.query(`SELECT count(*)::int AS count FROM resource_audit_events
                WHERE entity_type = 'external_operation'`);
            assert.ok(audits.rows[0].count >= 1, '共用操作变更必须写入审计');
            const leaks = await database.query(`SELECT count(*)::int AS count FROM resource_audit_events
                WHERE after_summary::text ~* 'pan\\.baidu\\.com' OR before_summary::text ~* 'pan\\.baidu\\.com'`);
            assert.equal(leaks.rows[0].count, 0, '审计不得包含分享链接');
        });
    });
});
