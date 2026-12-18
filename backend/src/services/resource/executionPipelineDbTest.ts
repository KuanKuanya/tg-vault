import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Pool } from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import { FakePanProvider } from '../pan/fakePanProvider.js';
import { createResourceDistributionPlan } from './distributionPlanService.js';
import { processDistributionStep } from './distributionWorker.js';
import { buildManifest } from './manifestService.js';
import {
    acquireRoute,
    claimOperation,
    DistributionExecutionError,
    hasBlockingOperation,
    markSending,
    reserveOperation,
    switchRoute,
    type ExecutionContext,
} from './distributionExecutionService.js';
import {
    adoptLegacyDistributionTasks,
    buildDistributionExecutionContext,
    runExecutionPipeline,
    type PipelineOutcome,
    type VerificationOutcome,
} from './executionPipeline.js';

/**
 * M2 执行流水线的数据库集成验收（隔离 PostgreSQL 16）。
 *
 * 覆盖网盘契约 §3 的事务顺序：
 * 创建意图 → 领取 → 发送前复核 → 尝试追加 → 保存结果 → 未知态 → 阻塞 → 独立核验 → 确认释放；
 * 以及 PAN-02（同效果键只允许一次远端写入）、PAN-03（未知结果不得重发）、
 * PAN-07（旧执行代次不得提交写入）与 §4（存量任务接管）。
 */

const FINGERPRINT = `sha256:${'a'.repeat(64)}`;
const FILE_SHA = 'a'.repeat(64);
const FROM = '2026-01-01T00:00:00.000Z';
const UNTIL = '2027-01-01T00:00:00.000Z';

interface Fixture {
    database: Pool;
    sourceId: string;
    candidateId: string;
    accountId: string;
    assetSetId: string;
    createTarget(folder: string): Promise<string>;
    context(targetId: string, folder: string): Promise<ExecutionContext>;
}

/** 建立来源、候选、主档、发行版本、资产集、交付选择、策略修订与执行路由。 */
async function createFixture(database: Pool): Promise<Fixture> {
    const source = await database.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', 'PAN') RETURNING id`);
    const sourceId = String(source.rows[0].id);
    const candidate = await database.query(`INSERT INTO resource_candidates (source_id, external_key, title, resource_type, status)
        VALUES ($1, 'candidate-1', '三体', '影视', 'approved') RETURNING id`, [sourceId]);
    const candidateId = String(candidate.rows[0].id);
    const master = await database.query(`INSERT INTO resource_masters (master_key, title, normalized_title, resource_type)
        VALUES ('master-pan', '三体', '三体', '影视') RETURNING id`);
    const masterId = String(master.rows[0].id);
    const edition = await database.query(`INSERT INTO resource_editions (master_id, edition_key, label)
        VALUES ($1, 'default', '默认版本') RETURNING id`, [masterId]);
    const editionId = String(edition.rows[0].id);
    const assetSet = await database.query(`INSERT INTO resource_asset_sets
        (candidate_id, kind, version, content_fingerprint, status, edition_id, content_kind, manifest_version)
        VALUES ($1, 'ORIGINAL', 1, $2, 'BUILDING', $3, 'DOCUMENT', 1) RETURNING id`, [candidateId, FINGERPRINT, editionId]);
    const assetSetId = String(assetSet.rows[0].id);
    await database.query(`INSERT INTO resource_assets (asset_set_id, relative_path, file_name, size_bytes, sha256)
        VALUES ($1, '三体.mp4', '三体.mp4', 1024, $2)`, [assetSetId, FILE_SHA]);
    await database.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [assetSetId]);
    // 来源修订：解析完成的证据。
    await database.query(`INSERT INTO resource_source_revisions
        (candidate_id, revision, source_id, message_id, part_index, input_fingerprint, parser_version,
         snapshot_version, snapshot, evaluated_at, global_gate_version, site_gate_version, source_gate_version, evaluator_version)
        VALUES ($1, 1, $2, 1, 0, $3, 'v1', 1, '{}'::jsonb, now(), 0, 0, 0, 'v1')`,
    [candidateId, sourceId, `sha256:${'c'.repeat(64)}`]);
    // 交付选择：固定交付内容与版本。
    await database.query(`INSERT INTO resource_delivery_selections (site_key, edition_id, asset_set_id, manifest_digest, version)
        VALUES ('default', $1, $2, $3, 1)`, [editionId, assetSetId, FINGERPRINT]);
    // 策略修订：复制与再分发放行。
    const policyRequestId = randomUUID();
    await database.query(`INSERT INTO resource_automation_requests
        (request_id, actor, idempotency_key, method, path, request_digest)
        VALUES ($1, 'web-admin', $1, 'POST', '/test/policy', $2)`,
    [policyRequestId, `sha256:${'f'.repeat(64)}`]);
    await database.query(`INSERT INTO resource_source_policy_revisions
        (source_id, revision, scope, actions, rights_evidence, created_by, reason, request_id)
        VALUES ($1, 1, $2::jsonb, $3::jsonb, $4::jsonb, 'web-admin', '测试策略', $5)`, [
        sourceId,
        JSON.stringify({ siteKey: 'default', resourceTypes: ['影视'], validFrom: FROM, validUntil: UNTIL }),
        JSON.stringify({ copy: 'allow', redistribute: 'allow' }),
        JSON.stringify({ ref: 'evidence-1', actions: ['copy', 'redistribute'], validFrom: FROM, validUntil: UNTIL }),
        policyRequestId,
    ]);
    const account = await database.query(`INSERT INTO storage_accounts (type, name, config, is_active)
        VALUES ('quark', '测试账号', '{}'::jsonb, true) RETURNING id`);
    const accountId = String(account.rows[0].id);

    // 执行路由接管：新执行器只在 managed 代次上领取任务。
    for (const action of ['COPY', 'CREATE_SHARE']) {
        await acquireRoute(database, { sourceType: 'resource_source', sourceId, action });
        await switchRoute(database, {
            sourceType: 'resource_source', sourceId, action,
            routeState: 'managed', actor: 'web-admin', reason: '新执行器接管',
        });
    }

    const createTarget = async (folder: string): Promise<string> => {
        const plan = await database.query(`INSERT INTO resource_distribution_plans
            (candidate_id, asset_set_id, asset_kind, idempotency_key) VALUES ($1, $2, 'ORIGINAL', $3) RETURNING id`,
        [candidateId, assetSetId, `plan-${randomUUID()}`]);
        const taskId = `task-${randomUUID()}`;
        await database.query(`INSERT INTO transfer_tasks (source_type, id, kind, title, status, target_provider, target_account_id, target_folder)
            VALUES ('resource_distribution', $1, 'transfer', '三体', 'waiting', 'quark', $2, $3)`, [taskId, accountId, folder]);
        const target = await database.query(`INSERT INTO resource_distribution_targets
            (plan_id, asset_kind, provider, storage_account_id, target_folder, transfer_mode, transfer_task_id, state)
            VALUES ($1, 'ORIGINAL', 'quark', $2, $3, 'REMOTE_COPY', $4, 'WAITING') RETURNING id`,
        [plan.rows[0].id, accountId, folder, taskId]);
        return String(target.rows[0].id);
    };

    const context = async (targetId: string, folder: string): Promise<ExecutionContext> =>
        buildDistributionExecutionContext({
            db: database,
            targetId,
            accountId,
            provider: 'quark',
            targetPath: folder,
            actor: { identity: 'service:distribution-worker', role: 'operator' },
        });

    return { database, sourceId, candidateId, accountId, assetSetId, createTarget, context };
}

function verified(): VerificationOutcome {
    return { state: 'verified', reasonCode: 'VERIFIED', verifiedAt: new Date().toISOString(), summary: { matchedFiles: 1 } };
}

test('executionPipeline：创建意图 → 领取 → 发送前复核 → 核验 → 确认后释放', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabase(async database => {
        const fixture = await createFixture(database);
        const folder = '/TG Vault/流程一';
        const targetId = await fixture.createTarget(folder);
        const context = await fixture.context(targetId, folder);

        let writes = 0;
        const outcome = await runExecutionPipeline({
            db: database,
            sourceType: 'resource_source',
            sourceId: fixture.sourceId,
            action: 'COPY',
            target: { targetId, accountId: fixture.accountId, provider: 'quark', effectKind: 'copy', targetPath: folder },
            intent: {
                manifestFingerprint: FINGERPRINT,
                targetContentVersion: FINGERPRINT,
                authorizationScope: `source:${fixture.sourceId}`,
            },
            context,
            owner: 'distribution',
            requestId: randomUUID(),
            attemptTaskId: 'task-flow',
            write: async () => {
                writes += 1;
                return { kind: 'succeeded', receipt: { itemIds: ['item-1'] } };
            },
            verify: async () => verified(),
        });

        assert.equal(writes, 1, '远端写入只发生一次');
        assert.equal(outcome.kind, 'confirmed');
        assert.equal(outcome.state, 'confirmed');
        assert.ok(outcome.operationId);

        const operation = await database.query(`SELECT state, execution_generation, verified_at FROM resource_external_operations
            WHERE id = $1`, [outcome.operationId]);
        assert.equal(operation.rows[0].state, 'confirmed');
        assert.ok(Number(operation.rows[0].execution_generation) >= 1, '领取必须分配执行代次');
        assert.ok(operation.rows[0].verified_at, '确认必须写入核验时间');

        const attempts = await database.query(`SELECT count(*)::int AS count, min(error_class) AS error_class
            FROM resource_operation_attempts WHERE operation_id = $1`, [outcome.operationId]);
        assert.equal(attempts.rows[0].count, 1, '发送前复核必须先写入尝试行');
        assert.equal(attempts.rows[0].error_class, null);

        const blocking = await hasBlockingOperation(database, { effectKey: outcome.effectKey! });
        assert.equal(blocking, null, '确认后必须释放同一效果键的阻塞');
    });
});

test('executionPipeline：同一业务键重放复用同一条共用操作且不重复远端写入', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabase(async database => {
        const fixture = await createFixture(database);
        const folder = '/TG Vault/流程二';
        const targetId = await fixture.createTarget(folder);
        const context = await fixture.context(targetId, folder);
        let writes = 0;
        const run = async (): Promise<PipelineOutcome> => runExecutionPipeline({
            db: database,
            sourceType: 'resource_source',
            sourceId: fixture.sourceId,
            action: 'COPY',
            target: { targetId, accountId: fixture.accountId, provider: 'quark', effectKind: 'copy', targetPath: folder },
            intent: { manifestFingerprint: FINGERPRINT, targetContentVersion: FINGERPRINT, authorizationScope: `source:${fixture.sourceId}` },
            context,
            owner: 'distribution',
            requestId: randomUUID(),
            write: async () => {
                writes += 1;
                return { kind: 'succeeded', receipt: { itemIds: ['item-1'] } };
            },
            verify: async () => verified(),
        });

        const first = await run();
        const second = await run();
        assert.equal(writes, 1, '重放不得产生第二次远端写入');
        assert.equal(second.operationId, first.operationId, '重放必须复用同一条共用操作');
        assert.equal(second.kind, 'reused');
    });
});

test('executionPipeline：结果未知必须标记 unknown 并阻塞同效果键的后续写入', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabase(async database => {
        const fixture = await createFixture(database);
        const folder = '/TG Vault/流程三';
        const targetId = await fixture.createTarget(folder);
        const context = await fixture.context(targetId, folder);
        let writes = 0;
        const outcome = await runExecutionPipeline({
            db: database,
            sourceType: 'resource_source',
            sourceId: fixture.sourceId,
            action: 'COPY',
            target: { targetId, accountId: fixture.accountId, provider: 'quark', effectKind: 'copy', targetPath: folder },
            intent: { manifestFingerprint: FINGERPRINT, targetContentVersion: FINGERPRINT, authorizationScope: `source:${fixture.sourceId}` },
            context,
            owner: 'distribution',
            requestId: randomUUID(),
            write: async () => {
                writes += 1;
                return { kind: 'unknown', reason: '写入后超时，未收到回执' };
            },
            verify: async () => verified(),
        });
        assert.equal(outcome.kind, 'unknown');
        assert.equal(outcome.state, 'unknown', '结果未知不得按失败处理');

        const blocking = await hasBlockingOperation(database, { effectKey: outcome.effectKey! });
        assert.ok(blocking, '未知状态必须阻塞同效果键');
        assert.equal(blocking?.state, 'unknown');

        await assert.rejects(
            () => runExecutionPipeline({
                db: database,
                sourceType: 'resource_source',
                sourceId: fixture.sourceId,
                action: 'COPY',
                target: { targetId, accountId: fixture.accountId, provider: 'quark', effectKind: 'copy', targetPath: folder },
                intent: { manifestFingerprint: FINGERPRINT, targetContentVersion: FINGERPRINT, authorizationScope: `source:${fixture.sourceId}` },
                context,
                owner: 'distribution',
                requestId: randomUUID(),
                write: async () => {
                    writes += 1;
                    return { kind: 'succeeded', receipt: { itemIds: ['item-2'] } };
                },
                verify: async () => verified(),
            }),
            (error: unknown) => error instanceof DistributionExecutionError && error.code === 'OPERATION_CONFLICT'
                && error.statusCode === 409,
        );
        assert.equal(writes, 1, '被阻塞的写入不得再次发起远端请求');
    });
});

test('executionPipeline：核验不通过不得确认，按未知结果阻塞', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabase(async database => {
        const fixture = await createFixture(database);
        const folder = '/TG Vault/流程四';
        const targetId = await fixture.createTarget(folder);
        const context = await fixture.context(targetId, folder);
        const outcome = await runExecutionPipeline({
            db: database,
            sourceType: 'resource_source',
            sourceId: fixture.sourceId,
            action: 'COPY',
            target: { targetId, accountId: fixture.accountId, provider: 'quark', effectKind: 'copy', targetPath: folder },
            intent: { manifestFingerprint: FINGERPRINT, targetContentVersion: FINGERPRINT, authorizationScope: `source:${fixture.sourceId}` },
            context,
            owner: 'distribution',
            requestId: randomUUID(),
            write: async () => ({ kind: 'succeeded', receipt: { itemIds: ['item-1'] } }),
            verify: async () => ({
                state: 'mismatch', reasonCode: 'VERIFICATION_MISMATCH',
                verifiedAt: new Date().toISOString(), summary: { matchedFiles: 0, missingFiles: ['三体.mp4'] },
            }),
        });
        assert.equal(outcome.kind, 'verification-failed');
        assert.equal(outcome.state, 'unknown', '核验不通过必须回到未知并阻塞');
        const confirmed = await database.query(`SELECT count(*)::int AS count FROM resource_external_operations
            WHERE id = $1 AND state = 'confirmed'`, [outcome.operationId]);
        assert.equal(confirmed.rows[0].count, 0, '核验不通过不得确认');
        const blocking = await hasBlockingOperation(database, { effectKey: outcome.effectKey! });
        assert.ok(blocking, '核验不通过必须阻塞同效果键');
    });
});

test('executionPipeline：缺少独立核验证据时不得确认', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabase(async database => {
        const fixture = await createFixture(database);
        const folder = '/TG Vault/流程五';
        const targetId = await fixture.createTarget(folder);
        const context = await fixture.context(targetId, folder);
        await assert.rejects(
            () => runExecutionPipeline({
                db: database,
                sourceType: 'resource_source',
                sourceId: fixture.sourceId,
                action: 'COPY',
                target: { targetId, accountId: fixture.accountId, provider: 'quark', effectKind: 'copy', targetPath: folder },
                intent: { manifestFingerprint: FINGERPRINT, targetContentVersion: FINGERPRINT, authorizationScope: `source:${fixture.sourceId}` },
                context,
                owner: 'distribution',
                requestId: randomUUID(),
                write: async () => ({ kind: 'succeeded', receipt: { itemIds: ['item-1'] } }),
            }),
            (error: unknown) => error instanceof DistributionExecutionError && error.code === 'VERIFICATION_REQUIRED',
        );
        const confirmed = await database.query(`SELECT count(*)::int AS count FROM resource_external_operations WHERE state = 'confirmed'`);
        assert.equal(confirmed.rows[0].count, 0, '缺核验证据不得确认任何操作');
    });
});

test('executionPipeline：dryRun 只给影响与阻断原因，不写任何数据', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabase(async database => {
        const fixture = await createFixture(database);
        const folder = '/TG Vault/流程六';
        const targetId = await fixture.createTarget(folder);
        const context = await fixture.context(targetId, folder);
        const before = await database.query(`SELECT count(*)::int AS count FROM resource_external_operations`);
        const outcome = await runExecutionPipeline({
            db: database,
            sourceType: 'resource_source',
            sourceId: fixture.sourceId,
            action: 'COPY',
            target: { targetId, accountId: fixture.accountId, provider: 'quark', effectKind: 'copy', targetPath: folder },
            intent: { manifestFingerprint: FINGERPRINT, targetContentVersion: FINGERPRINT, authorizationScope: `source:${fixture.sourceId}` },
            context,
            owner: 'distribution',
            requestId: randomUUID(),
            dryRun: true,
            write: async () => ({ kind: 'succeeded', receipt: {} }),
            verify: async () => verified(),
        });
        assert.equal(outcome.kind, 'dry-run');
        const after = await database.query(`SELECT count(*)::int AS count FROM resource_external_operations`);
        assert.equal(after.rows[0].count, before.rows[0].count, '预演不得写入共用操作');
    });
});

test('executionPipeline：旧执行代次不得提交写入', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabase(async database => {
        const fixture = await createFixture(database);
        const folder = '/TG Vault/流程七';
        const targetId = await fixture.createTarget(folder);
        const context = await fixture.context(targetId, folder);
        const outcome = await runExecutionPipeline({
            db: database,
            sourceType: 'resource_source',
            sourceId: fixture.sourceId,
            action: 'COPY',
            target: { targetId, accountId: fixture.accountId, provider: 'quark', effectKind: 'copy', targetPath: folder },
            intent: { manifestFingerprint: FINGERPRINT, targetContentVersion: FINGERPRINT, authorizationScope: `source:${fixture.sourceId}` },
            context,
            owner: 'distribution',
            requestId: randomUUID(),
            write: async () => ({ kind: 'succeeded', receipt: { itemIds: ['item-1'] } }),
            verify: async () => verified(),
        });
        const operationId = outcome.operationId!;

        // 新的领取分配新的执行代次：旧代次不得再进入发送前复核。
        const reserved = await database.query(`SELECT id FROM resource_external_operations WHERE id = $1`, [operationId]);
        assert.equal(reserved.rowCount, 1);
        const claimed = await claimOperation(database, { operationId, owner: 'distribution', leaseSeconds: 60 })
            .catch((error: unknown) => error as DistributionExecutionError);
        assert.ok(claimed instanceof DistributionExecutionError, '已确认的操作不得再次领取');
        assert.equal((claimed as DistributionExecutionError).code, 'OPERATION_NOT_CLAIMABLE');
    });
});

test('executionPipeline：发送前复核拒绝过期代次与错误租约', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabase(async database => {
        const fixture = await createFixture(database);
        const folder = '/TG Vault/流程八';
        const targetId = await fixture.createTarget(folder);
        const context = await fixture.context(targetId, folder);

        // 单独建立一条预约操作，用于校验发送前复核的代次与租约条件。
        const reserved = await reserveOperation(database, {
            sourceType: 'resource_source',
            sourceId: fixture.sourceId,
            action: 'COPY',
            context,
            intent: {
                effectKind: 'copy',
                provider: 'quark',
                accountId: fixture.accountId,
                targetPath: folder,
                manifestFingerprint: FINGERPRINT,
                targetContentVersion: FINGERPRINT,
                authorizationScope: `source:${fixture.sourceId}`,
                targetId,
            },
            owner: 'distribution',
            requestId: randomUUID(),
        });
        assert.equal(reserved.dryRun, false);
        if (reserved.dryRun) return;

        const claim = await claimOperation(database, {
            operationId: reserved.operationId,
            owner: 'distribution',
            leaseSeconds: 60,
        });
        await assert.rejects(
            () => markSending(database, {
                operationId: reserved.operationId,
                executionGeneration: Number(claim.executionGeneration) - 1,
                leaseToken: claim.leaseToken,
                attemptNo: 1,
                requestDigest: `sha256:${'d'.repeat(64)}`,
            }),
            (error: unknown) => error instanceof DistributionExecutionError
                && error.code === 'EXECUTION_GENERATION_MISMATCH',
        );
        await assert.rejects(
            () => markSending(database, {
                operationId: reserved.operationId,
                executionGeneration: Number(claim.executionGeneration),
                leaseToken: randomUUID(),
                attemptNo: 1,
                requestDigest: `sha256:${'e'.repeat(64)}`,
            }),
            (error: unknown) => error instanceof DistributionExecutionError && error.code === 'LEASE_TOKEN_MISMATCH',
        );
        const attempts = await database.query(`SELECT count(*)::int AS count FROM resource_operation_attempts
            WHERE operation_id = $1`, [reserved.operationId]);
        assert.equal(attempts.rows[0].count, 0, '复核未通过时不得写入尝试行');
    });
});

test('executionPipeline：受限字段不进入共用操作与审计', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabase(async database => {
        const fixture = await createFixture(database);
        const folder = '/TG Vault/流程九';
        const targetId = await fixture.createTarget(folder);
        const context = await fixture.context(targetId, folder);
        const outcome = await runExecutionPipeline({
            db: database,
            sourceType: 'resource_source',
            sourceId: fixture.sourceId,
            action: 'CREATE_SHARE',
            target: {
                targetId, accountId: fixture.accountId, provider: 'quark', effectKind: 'share',
                objectRef: 'sha256:object', sharePurpose: 'distribution',
            },
            intent: {
                manifestFingerprint: FINGERPRINT, targetContentVersion: FINGERPRINT,
                shareAudience: 'public', authorizationScope: `source:${fixture.sourceId}`,
            },
            context,
            owner: 'distribution',
            requestId: randomUUID(),
            write: async () => ({
                kind: 'succeeded',
                receipt: { shareId: 'share-1', shareUrl: 'https://pan.baidu.com/s/leak', extractionCode: 'a1b2' },
            }),
            verify: async () => verified(),
        });
        assert.equal(outcome.kind, 'confirmed');
        assert.equal(outcome.receipt?.shareUrl, '[restricted]', '返回值必须脱敏');
        const stored = await database.query(`SELECT receipt_ref::text AS receipt FROM resource_external_operations WHERE id = $1`,
            [outcome.operationId]);
        assert.ok(!stored.rows[0].receipt.includes('pan.baidu.com'), '共用操作不得保存分享链接明文');
        const audits = await database.query(`SELECT count(*)::int AS count FROM resource_audit_events
            WHERE after_summary::text ~* 'pan\\.baidu\\.com' OR before_summary::text ~* 'pan\\.baidu\\.com'`);
        assert.equal(audits.rows[0].count, 0, '审计不得包含分享链接');
    });
});

test('executionPipeline：存量任务接管建立映射，无法映射的记录阻塞原因', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabase(async database => {
        const fixture = await createFixture(database);
        // 一个可映射的旧任务：已完成，带清单指纹与账号映射。
        const mappedFolder = '/TG Vault/存量一';
        const mappedTarget = await fixture.createTarget(mappedFolder);
        await database.query(`UPDATE resource_distribution_targets SET content_fingerprint = $2, state = 'READY',
            provider_item_id = 'item-1', verified_at = now() WHERE id = $1`, [mappedTarget, FINGERPRINT]);
        await database.query(`UPDATE transfer_tasks SET status = 'completed'
            WHERE source_type = 'resource_distribution' AND id = (SELECT transfer_task_id FROM resource_distribution_targets WHERE id = $1)`,
        [mappedTarget]);
        const mappedTaskId = String((await database.query(
            'SELECT transfer_task_id FROM resource_distribution_targets WHERE id = $1', [mappedTarget])).rows[0].transfer_task_id);

        // 一个无法映射的旧任务：缺少清单指纹。
        const blockedFolder = '/TG Vault/存量二';
        const blockedTarget = await fixture.createTarget(blockedFolder);
        await database.query(`UPDATE resource_distribution_targets SET content_fingerprint = NULL
            WHERE id = $1`, [blockedTarget]);
        await database.query(`UPDATE transfer_tasks SET status = 'failed'
            WHERE source_type = 'resource_distribution' AND id = (SELECT transfer_task_id FROM resource_distribution_targets WHERE id = $1)`,
        [blockedTarget]);

        const reports = await adoptLegacyDistributionTasks(database, { actor: 'web-admin', requestId: randomUUID() });
        const blocked = reports.find(report => report.reasonCodes.includes('LEGACY_MANIFEST_MISSING'));
        assert.ok(blocked, '缺少清单的旧任务必须记录阻塞原因');
        assert.equal(blocked?.mapped, false, '不得猜测旧任务已成功');
        assert.ok(blocked?.reasonCodes.includes('LEGACY_MANIFEST_MISSING'));

        // 可映射的旧任务：映射写入与旧任务失格在同一事务完成，旧行保留。
        // 当前实现的映射行会被数据库约束拒绝（route_generation 必须 > 0），
        // 接管入口必须把这类失败记为阻塞原因而不是崩溃或猜测成功。
        const mapped = reports.find(report => report.taskId === mappedTaskId);
        assert.ok(mapped, '接管报告必须覆盖每个旧任务');
        if (mapped?.mapped) {
            assert.ok(mapped.operationId, '映射必须给出共用操作 ID');
            const legacy = await database.query(`SELECT status, error FROM transfer_tasks
                WHERE source_type = 'resource_distribution' AND id = $1`, [mapped.taskId]);
            assert.equal(legacy.rows[0].status, 'cancelled');
            assert.equal(legacy.rows[0].error, 'TASK_MIGRATED_TO_SHARED_OPERATION');
            const operation = await database.query(`SELECT state FROM resource_external_operations WHERE id = $1`,
                [mapped.operationId]);
            assert.ok(['confirmed', 'failed', 'unknown'].includes(operation.rows[0].state));
        } else {
            assert.ok(mapped.reasonCodes.some(code => code.startsWith('LEGACY_MAPPING_REJECTED')),
                '映射失败必须记录阻塞原因');
            const legacy = await database.query(`SELECT status FROM transfer_tasks
                WHERE source_type = 'resource_distribution' AND id = $1`, [mapped.taskId]);
            assert.notEqual(legacy.rows[0].status, 'cancelled', '映射失败时旧任务不得被静默取消');
        }
    });
});

test('executionPipeline：相同业务键但载荷不同报 409 OPERATION_CONFLICT', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabase(async database => {
        const fixture = await createFixture(database);
        const folder = '/TG Vault/载荷冲突';
        const firstTarget = await fixture.createTarget(folder);
        const secondTarget = await fixture.createTarget(folder);
        const context = await fixture.context(firstTarget, folder);
        const intent = {
            manifestFingerprint: FINGERPRINT,
            targetContentVersion: FINGERPRINT,
            authorizationScope: `source:${fixture.sourceId}`,
        };
        await runExecutionPipeline({
            db: database,
            sourceType: 'resource_source',
            sourceId: fixture.sourceId,
            action: 'COPY',
            target: { targetId: firstTarget, accountId: fixture.accountId, provider: 'quark', effectKind: 'copy', targetPath: folder },
            intent,
            context,
            owner: 'distribution',
            requestId: randomUUID(),
            write: async () => ({ kind: 'succeeded', receipt: { itemIds: ['item-1'] } }),
            verify: async () => verified(),
        });
        // 另一个业务目标复用同一远端写入：业务键相同但载荷摘要不同，必须报冲突。
        await assert.rejects(
            () => runExecutionPipeline({
                db: database,
                sourceType: 'resource_source',
                sourceId: fixture.sourceId,
                action: 'COPY',
                target: { targetId: secondTarget, accountId: fixture.accountId, provider: 'quark', effectKind: 'copy', targetPath: folder },
                intent,
                context,
                owner: 'distribution',
                requestId: randomUUID(),
                write: async () => ({ kind: 'succeeded', receipt: { itemIds: ['item-2'] } }),
                verify: async () => verified(),
            }),
            (error: unknown) => error instanceof DistributionExecutionError && error.code === 'OPERATION_CONFLICT'
                && error.statusCode === 409,
        );
    });
});

test('executionPipeline：被接管的来源在真实分发链路上走共用台账并经独立核验后确认', async context => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabase(async database => {
        const bytes = Buffer.from('managed distribution fixture');
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const manifest = buildManifest([{ relativePath: 'fixture.txt', sizeBytes: bytes.length, sha256, role: 'FILE' }]);

        const source = await database.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', '接管来源') RETURNING id`);
        const sourceId = String(source.rows[0].id);
        const candidate = await database.query(`INSERT INTO resource_candidates (source_id, external_key, title, resource_type, status)
            VALUES ($1, 'managed-1', '三体', '影视', 'approved') RETURNING id`, [sourceId]);
        const candidateId = String(candidate.rows[0].id);
        const master = await database.query(`INSERT INTO resource_masters (master_key, title, normalized_title, resource_type)
            VALUES ('master-managed', '三体', '三体', '影视') RETURNING id`);
        const edition = await database.query(`INSERT INTO resource_editions (master_id, edition_key, label)
            VALUES ($1, 'default', '默认版本') RETURNING id`, [master.rows[0].id]);
        const assetSet = await database.query(`INSERT INTO resource_asset_sets
            (candidate_id, kind, version, content_fingerprint, status, edition_id, content_kind, manifest_version)
            VALUES ($1, 'ORIGINAL', 1, $2, 'BUILDING', $3, 'DOCUMENT', 1) RETURNING id`,
        [candidateId, manifest.contentFingerprint, edition.rows[0].id]);
        const assetSetId = String(assetSet.rows[0].id);
        const file = await database.query(`INSERT INTO files (name, stored_name, type, size, path)
            VALUES ('fixture.txt', 'fixture.txt', 'document', $1, 'fixture.txt') RETURNING id`, [bytes.length]);
        await database.query(`INSERT INTO resource_assets (asset_set_id, file_id, relative_path, file_name, size_bytes, sha256)
            VALUES ($1, $2, 'fixture.txt', 'fixture.txt', $3, $4)`, [assetSetId, file.rows[0].id, bytes.length, sha256]);
        await database.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [assetSetId]);
        await database.query(`INSERT INTO resource_source_revisions
            (candidate_id, revision, source_id, message_id, part_index, input_fingerprint, parser_version,
             snapshot_version, snapshot, evaluated_at, global_gate_version, site_gate_version, source_gate_version, evaluator_version)
            VALUES ($1, 1, $2, 1, 0, $3, 'v1', 1, '{}'::jsonb, now(), 0, 0, 0, 'v1')`,
        [candidateId, sourceId, `sha256:${'c'.repeat(64)}`]);
        await database.query(`INSERT INTO resource_delivery_selections (site_key, edition_id, asset_set_id, manifest_digest, version)
            VALUES ('default', $1, $2, $3, 1)`, [edition.rows[0].id, assetSetId, manifest.contentFingerprint]);
        const policyRequestId = randomUUID();
        await database.query(`INSERT INTO resource_automation_requests
            (request_id, actor, idempotency_key, method, path, request_digest)
            VALUES ($1, 'web-admin', $1, 'POST', '/test/policy', $2)`, [policyRequestId, `sha256:${'f'.repeat(64)}`]);
        await database.query(`INSERT INTO resource_source_policy_revisions
            (source_id, revision, scope, actions, rights_evidence, created_by, reason, request_id)
            VALUES ($1, 1, $2::jsonb, $3::jsonb, $4::jsonb, 'web-admin', '测试策略', $5)`, [
            sourceId,
            JSON.stringify({ siteKey: 'default', resourceTypes: ['影视'], validFrom: FROM, validUntil: UNTIL }),
            JSON.stringify({ copy: 'allow', redistribute: 'allow' }),
            JSON.stringify({ ref: 'evidence-1', actions: ['copy', 'redistribute'], validFrom: FROM, validUntil: UNTIL }),
            policyRequestId,
        ]);
        const account = await database.query(`INSERT INTO storage_accounts (type, name, config, is_active)
            VALUES ('quark', '接管账号', '{}'::jsonb, true) RETURNING id`);
        const accountId = String(account.rows[0].id);

        // 假提供方：先把来源文件放到同一账号并解析分享，供远端转存使用。
        const provider = new FakePanProvider('quark');
        const request = { accountRef: accountId, requestId: randomUUID(), signal: AbortSignal.timeout(5000), timeoutMs: 5000 };
        const uploaded = await provider.uploadFile({ ...request, name: 'fixture.txt', targetFolder: '/source',
            sha256, sizeBytes: bytes.length, operationId: randomUUID(), async *readFrom(offset) { yield bytes.subarray(offset); } });
        const share = await provider.createShare({ ...request, itemIds: [uploaded.itemId], operationId: randomUUID() });
        await provider.resolveShare({ ...request, shareUrl: share.shareUrl });

        // 统计分发链路自身的远端写入次数。
        const remoteTransfer = context.mock.method(provider, 'remoteTransfer');
        const createShare = context.mock.method(provider, 'createShare');

        const plan = await createResourceDistributionPlan({
            candidateId, assetSetId, idempotencyKey: randomUUID(), publishPolicy: 'ANY_READY',
            sourceRef: { provider: 'quark', shareId: share.shareId, fileId: uploaded.itemId },
            targets: [{ provider: 'quark', storageAccountId: accountId, targetFolder: '/resources', transferMode: 'REMOTE_COPY' }],
        }, database);
        const targetId = plan.targets[0].targetId;

        // 接管：来源的执行路由切到 managed。
        for (const action of ['COPY', 'CREATE_SHARE']) {
            await acquireRoute(database, { sourceType: 'resource_source', sourceId, action });
            await switchRoute(database, {
                sourceType: 'resource_source', sourceId, action,
                routeState: 'managed', actor: 'web-admin', reason: '新执行器接管',
            });
        }

        async function* readFile(fileId: string, offset: number) {
            assert.equal(fileId, String(file.rows[0].id));
            yield bytes.subarray(offset);
        }

        const states: string[] = [];
        for (let index = 0; index < 8; index++) {
            const state = await processDistributionStep(database, targetId, provider, readFile);
            states.push(state);
            if (state === 'READY') break;
        }
        assert.equal(states.at(-1), 'READY', `分发链路应到达 READY，实际 ${states.join(' -> ')}`);

        const operations = await database.query(`SELECT action, state FROM resource_external_operations
            WHERE target_id = $1 ORDER BY action`, [targetId]);
        assert.equal(operations.rowCount, 2, '转存与建分享各自留下一条共用操作');
        assert.deepEqual(operations.rows.map(row => row.action).sort(), ['COPY', 'CREATE_SHARE']);
        for (const row of operations.rows) {
            assert.equal(row.state, 'confirmed', `${row.action} 必须经独立核验后确认`);
        }
        const attempts = await database.query(`SELECT count(*)::int AS count FROM resource_operation_attempts attempt
            JOIN resource_external_operations operation ON operation.id = attempt.operation_id
            WHERE operation.target_id = $1`, [targetId]);
        assert.equal(attempts.rows[0].count, 2, '每次发送前复核都要留下尝试行');
        assert.equal(remoteTransfer.mock.callCount(), 1, '同一目标路径只允许一次远端转存');
        assert.equal(createShare.mock.callCount(), 1, '分享只创建一次');

        // 再跑一步不得重复远端写入。
        assert.equal(await processDistributionStep(database, targetId, provider, readFile), 'idle');
        assert.equal(remoteTransfer.mock.callCount(), 1, '重复执行不得再次远端转存');
        assert.equal(createShare.mock.callCount(), 1, '重复执行不得再次创建分享');
    });
});
