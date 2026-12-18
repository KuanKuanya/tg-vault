import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Pool } from 'pg';
import { withScratchDatabaseVersions } from '../../db/scratchDatabase.js';
import { PanError } from '../pan/panErrors.js';
import type { Drives } from '../pan/cloudSave.js';
import { checkDistributionShare, type DistributionAccount } from './distributionHealth.js';
import type { DistributionProvider } from './distributionWorker.js';
import { runNextCloudShare } from './ownShareWorker.js';
import { buildShareKey, getShareHealthState, recordShareHealthCheck } from './shareHealthService.js';
import { listReconciliationFindings, runReconciliation } from './reconciliationService.js';
import { runInspectionCycle, type InspectionAccount } from './inspectionScheduler.js';

/**
 * M3 分享健康单一权威与巡检调度的数据库集成验收（隔离 PostgreSQL 16）。
 *
 * 覆盖：
 * - 分发检查结论统一写 `resource_share_health_states` / `resource_share_health_checks`；
 * - 远端明确答复失效才落终态（需要重建），检查异常只落结果未知；
 * - 自有分享写完 `ready` 后台账有一行 CLOUD 范围的 HEALTHY；
 * - 巡检推进 `next_check_at` 且重复执行不产生重复代次；
 * - 周期对账注入 checker：健康不报失效，终态失效报 critical；
 * - 台账里不出现分享链接与提取码。
 */

// 分享健康台账与周期对账台账来自 2026121607；冻结门控台账来自 2026121609；
// 运维事件台账来自 2026121610；对账真实核验的漂移类型来自 2026121623。
const MIGRATIONS = ['2026121607', '2026121609', '2026121610', '2026121623'] as const;

const SHARE_URL = 'https://pan.quark.cn/s/sharefixture';
const EXTRACTION_CODE = 'A1b2';

interface Fixture {
    sourceId: string;
    candidateId: string;
    masterId: string;
    editionId: string;
    assetSetId: string;
    accountId: string;
    planId: string;
    taskId: string;
    targetId: string;
    shareKey: string;
    shareId: string;
    provider: DistributionProvider;
    account: DistributionAccount;
    /** 当前检查行为，可按用例切换。 */
    behaviour: { state: 'HEALTHY' | 'EXPIRED' | 'REVOKED'; error: PanError | null };
}

/** 造一份完整的分发夹具：来源 → 候选 → 主档 → 发行版本 → 资产集 → 计划 → 任务 → 目标 → 分享链接。 */
async function createFixture(database: Pool): Promise<Fixture> {
    const source = await database.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', 'M3 分享接线') RETURNING id`);
    const sourceId = String(source.rows[0].id);
    const candidate = await database.query(
        `INSERT INTO resource_candidates (source_id, external_key, title, resource_type)
         VALUES ($1, $2, '三体', 'video') RETURNING id`,
        [sourceId, `candidate-${randomUUID()}`]);
    const candidateId = String(candidate.rows[0].id);
    const master = await database.query(
        `INSERT INTO resource_masters (master_key, title, normalized_title, resource_type)
         VALUES ($1, '三体', '三体', 'video') RETURNING id`,
        [`master-${randomUUID()}`]);
    const masterId = String(master.rows[0].id);
    const edition = await database.query(
        `INSERT INTO resource_editions (master_id, edition_key, label) VALUES ($1, 'default', '默认版本') RETURNING id`,
        [masterId]);
    const editionId = String(edition.rows[0].id);
    const assetSet = await database.query(
        `INSERT INTO resource_asset_sets (candidate_id, kind, version, content_fingerprint, status, edition_id, content_kind)
         VALUES ($1, 'ORIGINAL', 1, $2, 'BUILDING', $3, 'DOCUMENT') RETURNING id`,
        [candidateId, `sha256:${'a'.repeat(64)}`, editionId]);
    const assetSetId = String(assetSet.rows[0].id);
    await database.query(
        `INSERT INTO resource_assets (asset_set_id, relative_path, file_name, size_bytes, sha256)
         VALUES ($1, '三体.mp4', '三体.mp4', 1024, $2)`,
        [assetSetId, 'a'.repeat(64)]);
    await database.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [assetSetId]);
    await database.query(`UPDATE resource_candidates SET status = 'approved' WHERE id = $1`, [candidateId]);

    const account = await database.query(
        `INSERT INTO storage_accounts (type, name, config, is_active) VALUES ('quark', '测试账号', '{}'::jsonb, true) RETURNING id`);
    const accountId = String(account.rows[0].id);

    const plan = await database.query(
        `INSERT INTO resource_distribution_plans (candidate_id, asset_set_id, asset_kind, idempotency_key)
         VALUES ($1, $2, 'ORIGINAL', $3) RETURNING id`,
        [candidateId, assetSetId, `plan-${randomUUID()}`]);
    const planId = String(plan.rows[0].id);
    const taskId = `task-${randomUUID()}`;
    await database.query(
        `INSERT INTO transfer_tasks (source_type, id, kind, title, status, target_provider, target_account_id, target_folder)
         VALUES ('resource_distribution', $1, 'transfer', '三体', 'waiting', 'quark', $2, '/TG Vault/三体')`,
        [taskId, accountId]);
    const target = await database.query(
        `INSERT INTO resource_distribution_targets
            (plan_id, asset_kind, provider, storage_account_id, target_folder, transfer_mode, transfer_task_id, state,
             provider_item_id, verified_at, content_fingerprint)
         VALUES ($1, 'ORIGINAL', 'quark', $2, '/TG Vault/三体', 'REMOTE_COPY', $3, 'READY', $4, now(), $5) RETURNING id`,
        [planId, accountId, taskId, `provider-item-${randomUUID()}`, `sha256:${'a'.repeat(64)}`]);
    const targetId = String(target.rows[0].id);

    const shareId = `share-${randomUUID()}`;
    await database.query(
        `INSERT INTO resource_share_links (target_id, provider, share_id, share_url, extraction_code, state, last_checked_at)
         VALUES ($1, 'quark', $2, $3, $4, 'READY', now())`,
        [targetId, shareId, SHARE_URL, EXTRACTION_CODE]);

    const behaviour: Fixture['behaviour'] = { state: 'HEALTHY', error: null };
    const provider = {
        name: 'quark',
        async checkShare(input: { shareId: string }) {
            if (behaviour.error) throw behaviour.error;
            return {
                state: behaviour.state,
                receipt: { shareId: input.shareId, shareUrl: SHARE_URL, extractionCode: EXTRACTION_CODE, revision: null },
            };
        },
    } as unknown as DistributionProvider;

    return {
        sourceId, candidateId, masterId, editionId, assetSetId, accountId, planId, taskId, targetId,
        shareKey: buildShareKey({ scope: 'DISTRIBUTION', provider: 'quark', targetId }),
        shareId,
        provider,
        account: { id: accountId, name: 'quark', provider },
        behaviour,
    };
}

/** 只要求 checkShare 的巡检账号。 */
function inspectionAccount(fixture: Fixture, state: 'HEALTHY' | 'EXPIRED' | 'REVOKED' = 'HEALTHY'): InspectionAccount {
    return {
        id: fixture.accountId,
        name: 'quark',
        provider: {
            name: 'quark',
            async checkShare() { return { state }; },
        },
    };
}

/**
 * 带远端清单能力的巡检账号。
 *
 * `files` 是远端目录清单；`revision` 是远端分享收据版本；`providerHash` 决定能否比对摘要。
 */
function listingAccount(fixture: Fixture, input: {
    revision: string | null;
    files: Array<{ itemId: string; providerHash: string | null }>;
    providerHash: boolean;
}): InspectionAccount {
    return {
        id: fixture.accountId,
        name: 'quark',
        provider: {
            name: 'quark',
            capabilities: { providerHash: input.providerHash },
            async checkShare() {
                return { state: 'HEALTHY', receipt: { revision: input.revision } };
            },
            async listTargetFiles() {
                return input.files.map(file => ({
                    itemId: file.itemId,
                    providerHash: file.providerHash,
                    revision: '1',
                }));
            },
        },
    };
}

test('M3 分享健康单一权威与巡检调度：数据库集成验收', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabaseVersions(MIGRATIONS, async database => {
        await test('分发分享检查后健康台账有一行 HEALTHY，检查流水同步落库', async () => {
            const fixture = await createFixture(database);
            assert.equal(await getShareHealthState(fixture.shareKey, database), null, '检查前不应存在健康状态');

            const checked = await checkDistributionShare(database, fixture.account, fixture.targetId);
            assert.equal(checked.state, 'READY');

            const state = await getShareHealthState(fixture.shareKey, database);
            assert.ok(state, '健康台账必须有一行');
            assert.equal(state?.shareScope, 'DISTRIBUTION');
            assert.equal(state?.state, 'HEALTHY');
            assert.equal(state?.lastResult, 'HEALTHY');
            assert.equal(state?.provider, 'quark');
            assert.equal(state?.accountId, fixture.accountId);
            assert.equal(state?.targetId, fixture.targetId);
            assert.equal(state?.candidateId, fixture.candidateId);
            assert.equal(state?.rebuildRequired, false);

            const checks = await database.query(
                `SELECT result, retryable, failure_class, error_code, detail FROM resource_share_health_checks
                 WHERE share_key = $1 ORDER BY check_generation`, [fixture.shareKey]);
            assert.equal(checks.rowCount, 1, '检查流水必须有一行');
            assert.equal(checks.rows[0].result, 'HEALTHY');
            assert.equal(checks.rows[0].retryable, false);
            assert.equal(checks.rows[0].failure_class, 'NONE');

            const dumped = JSON.stringify(checks.rows[0].detail);
            assert.equal(dumped.includes(SHARE_URL), false, '台账不得出现完整分享链接');
            assert.equal(dumped.includes(EXTRACTION_CODE), false, '台账不得出现提取码');
        });

        await test('远端明确答复失效：健康台账落终态并标记需要重建', async () => {
            const fixture = await createFixture(database);
            fixture.behaviour.state = 'EXPIRED';

            const checked = await checkDistributionShare(database, fixture.account, fixture.targetId);
            assert.equal(checked.state, 'EXPIRED');

            const state = await getShareHealthState(fixture.shareKey, database);
            assert.equal(state?.lastResult, 'LINK_EXPIRED', '远端明确答复失效必须落终态');
            assert.equal(state?.state, 'EXPIRED');
            assert.equal(state?.rebuildRequired, true, '终态失效必须标记需要重建');
            assert.equal(state?.consecutiveFailures, 1);

            const check = await database.query(
                `SELECT result, failure_class, retryable FROM resource_share_health_checks
                 WHERE share_key = $1 ORDER BY check_generation DESC LIMIT 1`, [fixture.shareKey]);
            assert.equal(check.rows[0].result, 'LINK_EXPIRED');
            assert.equal(check.rows[0].failure_class, 'FINAL');
            assert.equal(check.rows[0].retryable, false);
        });

        await test('提供方不可达：健康台账落结果未知，不得判成终态失效', async () => {
            const fixture = await createFixture(database);
            fixture.behaviour.error = new PanError('NETWORK_TIMEOUT', randomUUID());

            const checked = await checkDistributionShare(database, fixture.account, fixture.targetId);
            assert.equal(checked.state, 'CHECK_FAILED');

            const state = await getShareHealthState(fixture.shareKey, database);
            assert.ok(state, '检查失败也要有健康结论');
            assert.equal(state?.lastResult, 'TEMP_UNAVAILABLE', '检查失败只能落结果未知');
            assert.equal(state?.state, 'DEGRADED');
            assert.equal(state?.rebuildRequired, false, '结果未知不得标记需要重建');
        });

        await test('自有分享写完 ready 后健康台账有一行 CLOUD 范围的 HEALTHY', async () => {
            const fixture = await createFixture(database);
            await database.query(
                `INSERT INTO resource_cloud_shares (candidate_id, provider, account_label, folder, task_id, state)
                 VALUES ($1, 'quark', '测试网盘', '/TG Vault/三体', $2, 'pending')`,
                [fixture.candidateId, `cloud-task-${randomUUID()}`]);
            const drive = {
                label: '测试网盘',
                async createOwnShare() {
                    return {
                        provider: 'quark' as const,
                        url: 'https://pan.quark.cn/s/ownsharefixture',
                        shareId: 'own-share-fixture',
                        extractionCode: 'C3d4',
                    };
                },
                async verifyOwnShare() { /* 校验通过 */ },
            };
            await runNextCloudShare(database, { quark: drive } as unknown as Drives);

            const share = await database.query(
                `SELECT state FROM resource_cloud_shares WHERE candidate_id = $1`, [fixture.candidateId]);
            assert.equal(share.rows[0].state, 'ready');

            const shareKey = buildShareKey({ scope: 'CLOUD', provider: 'quark', candidateId: fixture.candidateId });
            const state = await getShareHealthState(shareKey, database);
            assert.ok(state, '自有分享必须写健康台账');
            assert.equal(state?.shareScope, 'CLOUD');
            assert.equal(state?.state, 'HEALTHY');
            assert.equal(state?.lastResult, 'HEALTHY');
            assert.equal(state?.candidateId, fixture.candidateId);
            assert.equal(state?.provider, 'quark');
        });

        await test('巡检推进 next_check_at 并按退避安排下次检查，重复执行不产生重复代次', async () => {
            const fixture = await createFixture(database);
            await recordShareHealthCheck({
                shareKey: fixture.shareKey,
                shareScope: 'DISTRIBUTION',
                provider: 'quark',
                accountId: fixture.accountId,
                targetId: fixture.targetId,
                candidateId: fixture.candidateId,
                result: 'HEALTHY',
                retryable: false,
                failureClass: 'NONE',
            }, database);
            // 让这条分享到期，模拟时间流逝。
            await database.query(
                `UPDATE resource_share_health_states SET next_check_at = now() - interval '1 hour' WHERE share_key = $1`,
                [fixture.shareKey]);

            const cycle = await runInspectionCycle(database, { accounts: [inspectionAccount(fixture)], limit: 10 });
            assert.equal(cycle.checked, 1, '到期分享必须被巡检');
            assert.equal(cycle.written, 1);
            assert.ok(cycle.reconciliationRunId, '巡检必须同时跑一轮周期对账');

            const state = await getShareHealthState(fixture.shareKey, database);
            assert.ok(state?.nextCheckAt, '下次检查时间必须被推进');
            assert.equal(state?.state, 'HEALTHY');

            const checks = await database.query(
                `SELECT check_generation FROM resource_share_health_checks WHERE share_key = $1 ORDER BY check_generation`,
                [fixture.shareKey]);
            assert.equal(checks.rowCount, 2, '初次检查 + 一次巡检');
            assert.equal(String(checks.rows[1].check_generation), '2');

            const again = await runInspectionCycle(database, { accounts: [inspectionAccount(fixture)], limit: 10 });
            assert.equal(again.checked, 0, '未到期的分享不再巡检');
            const after = await database.query(
                `SELECT count(*)::int AS count FROM resource_share_health_checks WHERE share_key = $1`, [fixture.shareKey]);
            assert.equal(after.rows[0].count, 2, '重复执行不得产生重复代次');
        });

        await test('巡检在没有可用能力时落结果未知，不判成健康也不判成终态失效', async () => {
            const fixture = await createFixture(database);
            await recordShareHealthCheck({
                shareKey: fixture.shareKey,
                shareScope: 'DISTRIBUTION',
                provider: 'quark',
                accountId: fixture.accountId,
                targetId: fixture.targetId,
                candidateId: fixture.candidateId,
                result: 'HEALTHY',
                retryable: false,
                failureClass: 'NONE',
            }, database);
            await database.query(
                `UPDATE resource_share_health_states SET next_check_at = now() - interval '1 hour' WHERE share_key = $1`,
                [fixture.shareKey]);

            // 不注入任何账号与网盘：没有能力可查。
            const cycle = await runInspectionCycle(database, { limit: 10 });
            assert.equal(cycle.checked, 1);
            const state = await getShareHealthState(fixture.shareKey, database);
            assert.equal(state?.lastResult, 'UNKNOWN', '没有能力时只能是结果未知');
            assert.equal(state?.state, 'DEGRADED');
            assert.equal(state?.rebuildRequired, false);
        });

        await test('人工分享按 expires_at 与数据库时钟判定到期', async () => {
            const fixture = await createFixture(database);
            await database.query(
                `INSERT INTO resource_manual_shares (asset_set_id, candidate_id, shares, verified_at, expires_at)
                 VALUES ($1, $2, $3::jsonb, now() - interval '2 days', now() - interval '1 day')`,
                [fixture.assetSetId, fixture.candidateId,
                    JSON.stringify([{ provider: 'quark', url: 'https://pan.quark.cn/s/manualfixture', extractionCode: null }])]);
            const shareKey = buildShareKey({ scope: 'MANUAL', candidateId: fixture.candidateId });
            await recordShareHealthCheck({
                shareKey,
                shareScope: 'MANUAL',
                provider: 'quark',
                candidateId: fixture.candidateId,
                result: 'HEALTHY',
                retryable: false,
                failureClass: 'NONE',
            }, database);
            await database.query(
                `UPDATE resource_share_health_states SET next_check_at = now() - interval '1 hour' WHERE share_key = $1`,
                [shareKey]);

            const cycle = await runInspectionCycle(database, { limit: 10 });
            assert.ok(cycle.checked >= 1);
            const state = await getShareHealthState(shareKey, database);
            assert.equal(state?.lastResult, 'LINK_EXPIRED', '人工分享到期是可验证的本地事实');
            assert.equal(state?.rebuildRequired, true);
        });

        await test('周期对账注入 checker：健康不报失效，终态失效报 critical', async () => {
            const fixture = await createFixture(database);
            const healthy = await runReconciliation({
                scope: 'SHARES',
                actor: 'test:checker',
                checker: { async checkShare() { return { healthy: true }; } },
            }, database);
            const healthyFindings = await listReconciliationFindings(
                { runId: healthy.runId, driftType: 'SHARE_MISSING' }, database);
            assert.equal(healthyFindings.length, 0, '健康分享不得报失效');

            const broken = await runReconciliation({
                scope: 'SHARES',
                actor: 'test:checker',
                checker: { async checkShare() { return { healthy: false, errorCode: 'SHARE_EXPIRED' }; } },
            }, database);
            const critical = await listReconciliationFindings(
                { runId: broken.runId, driftType: 'SHARE_MISSING' }, database);
            assert.ok(critical.length >= 1, '终态失效必须产出发现');
            for (const finding of critical) {
                assert.equal(finding.severity, 'critical');
                assert.equal(finding.compensation, 'REBUILD_SHARE');
            }
        });

        await test('生产巡检没有目标清单探针时不得判为无漂移', async () => {
            const fixture = await createFixture(database);
            // 提供方没有目录清单能力：巡检必须如实标记「本轮未核对」。
            const cycle = await runInspectionCycle(database, { accounts: [inspectionAccount(fixture)], limit: 10 });
            assert.ok(cycle.reconciliationRunId, '巡检必须同时跑一轮周期对账');

            const findings = await listReconciliationFindings(
                { runId: cycle.reconciliationRunId as string }, database);
            assert.equal(findings.filter(finding =>
                finding.driftType === 'TARGET_MISSING' && finding.scopeId === fixture.targetId).length, 0,
                '没有清单能力不得判目标缺失');
            assert.equal(findings.filter(finding =>
                finding.driftType === 'TARGET_DIGEST_MISMATCH' && finding.scopeId === fixture.targetId).length, 0,
                '没有清单能力不得判摘要一致');

            const run = await database.query(
                `SELECT summary FROM resource_reconciliation_runs WHERE id = $1`, [cycle.reconciliationRunId]);
            const summary = run.rows[0].summary as { unverified?: { targets?: number }; notes?: string[] };
            assert.ok((summary.unverified?.targets ?? 0) >= 1, '未核对的目标必须记进 unverified');
            assert.ok((summary.notes ?? []).some(note => note.includes('PROVIDER_NO_LIST_CAPABILITY')),
                '未核对原因必须写进本轮说明');
        });

        await test('生产巡检注入清单探针后必须比对远端摘要与远端分享版本', async () => {
            const fixture = await createFixture(database);
            await database.query(
                `UPDATE resource_share_links SET share_revision = 'local-rev-1' WHERE target_id = $1`,
                [fixture.targetId]);
            const providerItemId = await database.query(
                `SELECT provider_item_id FROM resource_distribution_targets WHERE id = $1`, [fixture.targetId]);
            const remoteDigest = `sha256:${'c'.repeat(64)}`;

            const cycle = await runInspectionCycle(database, {
                accounts: [listingAccount(fixture, {
                    revision: 'remote-rev-2',
                    files: [{
                        itemId: String(providerItemId.rows[0].provider_item_id),
                        providerHash: remoteDigest,
                    }],
                    providerHash: true,
                })],
                limit: 10,
            });
            const findings = await listReconciliationFindings(
                { runId: cycle.reconciliationRunId as string }, database);

            const revision = findings.filter(finding =>
                finding.driftType === 'SHARE_REVISION_MISMATCH' && finding.scopeId === fixture.targetId);
            assert.equal(revision.length, 1, '巡检必须比对远端分享版本与本地 share_revision');
            assert.equal(revision[0].actual.remoteRevision, 'remote-rev-2');

            const digest = findings.filter(finding =>
                finding.driftType === 'TARGET_DIGEST_MISMATCH' && finding.scopeId === fixture.targetId);
            assert.equal(digest.length, 1, '巡检必须比对远端内容摘要与本地 content_fingerprint');
            assert.equal(digest[0].actual.fingerprint, remoteDigest);
            assert.equal(digest[0].remoteDigest, remoteDigest);
        });
    });
});
