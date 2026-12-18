import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Pool } from 'pg';
import { withScratchDatabaseVersions } from '../../db/scratchDatabase.js';
import {
    buildShareKey,
    getShareHealthState,
    hideShareEntry,
    listDueShareHealthChecks,
    listShareHealthStates,
    markRebuildRequired,
    planShareRebuild,
    recordShareHealthCheck,
    restoreShareEntry,
    ShareHealthError,
    summarizeEntryAvailability,
} from './shareHealthService.js';
import {
    listReconciliationFindings,
    listReconciliationRuns,
    resolveReconciliationFinding,
    runReconciliation,
} from './reconciliationService.js';

/**
 * M3 分享健康检查与周期对账的数据库集成验收（隔离 PostgreSQL 16）。
 *
 * 覆盖：
 * - 健康检查追加流水与状态迁移（UNKNOWN→HEALTHY→DEGRADED→BROKEN/EXPIRED）
 * - 临时不可用只降级不隐藏入口；终态失效置重建标记
 * - 同一 (share_key, check_generation) 重复提交不重复累计失败
 * - 隐藏入口只隐藏入口，不改分发目标状态、不删发布入口记录；恢复入口必须实测验证
 * - 失败退避随连续失败次数指数增长并以七天封顶
 * - 周期对账产出漂移与补偿建议，且不改写既有业务表的历史状态
 * - 新表 CHECK 约束生效
 */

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
    shareLinkId: string;
    bindingId: string;
}

/** 造一份完整的分发夹具：来源 → 候选 → 主档 → 发行版本 → 资产集 → 计划 → 任务 → 目标 → 分享链接。 */
async function createFixture(database: Pool): Promise<Fixture> {
    const source = await database.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', 'M3 分享健康') RETURNING id`);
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
    // 资产集必须先补齐清单才能置为 READY 当前版本。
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
         VALUES ('resource_distribution', $1, 'transfer', '三体', 'waiting', 'quark', $2, '/TG Vault/三体（2010）')`,
        [taskId, accountId]);
    const target = await database.query(
        `INSERT INTO resource_distribution_targets
            (plan_id, asset_kind, provider, storage_account_id, target_folder, transfer_mode, transfer_task_id, state,
             provider_item_id, verified_at, content_fingerprint)
         VALUES ($1, 'ORIGINAL', 'quark', $2, '/TG Vault/三体（2010）', 'REMOTE_COPY', $3, 'READY', $4, now(), $5) RETURNING id`,
        [planId, accountId, taskId, `provider-item-${randomUUID()}`, `sha256:${'a'.repeat(64)}`]);
    const targetId = String(target.rows[0].id);

    const shareLink = await database.query(
        `INSERT INTO resource_share_links (target_id, provider, share_id, share_url, extraction_code, state, last_checked_at)
         VALUES ($1, 'quark', $2, $3, $4, 'READY', now()) RETURNING id`,
        [targetId, `share-${randomUUID()}`, `https://pan.quark.cn/s/${randomUUID().replace(/-/g, '')}`, 'A1b2']);
    const shareLinkId = String(shareLink.rows[0].id);

    const binding = await database.query(
        `INSERT INTO resource_publication_bindings (site_key, master_id, external_key, publish_revision, applied_revision, state)
         VALUES ('default', $1, $2, 1, 1, 'active') RETURNING id`,
        [masterId, `tg-vault:master:${masterId}`]);
    const bindingId = String(binding.rows[0].id);
    await database.query(
        `INSERT INTO resource_publication_items (binding_id, publish_revision, source_key, edition_id, asset_set_id, share_ref, share_revision)
         VALUES ($1, 1, $2, $3, $4, $5, 1)`,
        [bindingId, buildShareKey({ scope: 'DISTRIBUTION', provider: 'quark', targetId }), editionId, assetSetId,
            `verified-share-${randomUUID()}`]);

    return {
        sourceId, candidateId, masterId, editionId, assetSetId, accountId, planId, taskId, targetId,
        shareKey: buildShareKey({ scope: 'DISTRIBUTION', provider: 'quark', targetId }),
        shareLinkId, bindingId,
    };
}

function hoursBetween(from: string | null, to: string | null): number {
    if (!from || !to) return Number.NaN;
    return (new Date(to).getTime() - new Date(from).getTime()) / 3_600_000;
}

test('M3 分享健康与周期对账：状态迁移、失效处置、退避节奏与对账结论', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabaseVersions(
        ['2026121601', '2026121602', '2026121603', '2026121604', '2026121605', '2026121607', '2026121623'],
        async database => {
            await test('健康检查追加流水，状态从 UNKNOWN 迁到 HEALTHY，失败分类落库正确', async () => {
                const fixture = await createFixture(database);
                const before = await getShareHealthState(fixture.shareKey, database);
                assert.equal(before, null, '检查前不应存在健康状态');

                const healthy = await recordShareHealthCheck({
                    shareKey: fixture.shareKey,
                    shareScope: 'DISTRIBUTION',
                    provider: 'quark',
                    accountId: fixture.accountId,
                    targetId: fixture.targetId,
                    candidateId: fixture.candidateId,
                    masterId: fixture.masterId,
                    editionId: fixture.editionId,
                    result: 'HEALTHY',
                    retryable: false,
                    failureClass: 'NONE',
                    errorCode: null,
                    receiptRef: 'receipt-healthy-1',
                    actor: 'service:share-health',
                }, database);
                assert.equal(healthy.state.state, 'HEALTHY');
                assert.equal(healthy.state.consecutiveFailures, 0);
                assert.equal(healthy.state.entryHidden, false);
                assert.equal(healthy.check.checkGeneration, 1, '首次检查代次为 1');
                assert.equal(healthy.check.result, 'HEALTHY');
                assert.equal(healthy.check.failureClass, 'NONE');
                assert.equal(healthy.check.detail.code, 'HEALTHY');
                assert.ok(!JSON.stringify(healthy.check.detail).includes('A1b2'), '结论里不得带出提取码');

                const checks = await database.query(
                    `SELECT result, retryable, failure_class FROM resource_share_health_checks WHERE share_key = $1`,
                    [fixture.shareKey]);
                assert.equal(checks.rowCount, 1, '每次检查只追加一行流水');

                const degraded = await recordShareHealthCheck({
                    shareKey: fixture.shareKey,
                    shareScope: 'DISTRIBUTION',
                    provider: 'quark',
                    accountId: fixture.accountId,
                    targetId: fixture.targetId,
                    result: 'TEMP_UNAVAILABLE',
                    retryable: true,
                    failureClass: 'RETRYABLE',
                    errorCode: 'rate_limit_429',
                }, database);
                assert.equal(degraded.state.state, 'DEGRADED', '临时不可用只降级，不算失效');
                assert.equal(degraded.state.consecutiveFailures, 1);
                assert.equal(degraded.state.entryHidden, false, '临时不可用不得隐藏入口');
                assert.equal(degraded.state.rebuildRequired, false);
                assert.equal(degraded.check.result, 'TEMP_UNAVAILABLE');
                assert.equal(degraded.check.failureClass, 'RETRYABLE');
                assert.equal(degraded.check.retryable, true);
            });

            await test('终态失效置重建标记并降级入口状态，临时不可用不置重建', async () => {
                const cases: Array<[string, string]> = [
                    ['LINK_EXPIRED', 'EXPIRED'],
                    ['FILE_DELETED', 'BROKEN'],
                    ['CODE_INVALID', 'BROKEN'],
                    ['SESSION_EXPIRED', 'BROKEN'],
                ];
                for (const [result, expectedState] of cases) {
                    const fixture = await createFixture(database);
                    const recorded = await recordShareHealthCheck({
                        shareKey: fixture.shareKey,
                        shareScope: 'DISTRIBUTION',
                        provider: 'quark',
                        accountId: fixture.accountId,
                        targetId: fixture.targetId,
                        result: result as 'LINK_EXPIRED',
                        retryable: false,
                        failureClass: 'FINAL',
                        errorCode: `${result.toLowerCase()}_error`,
                    }, database);
                    assert.equal(recorded.state.state, expectedState, `${result} 应落到 ${expectedState}`);
                    assert.equal(recorded.state.rebuildRequired, true, `${result} 必须置重建标记`);
                    assert.equal(recorded.state.entryHidden, false, '失效本身不自动隐藏入口，隐藏由显式处置完成');
                    assert.equal(recorded.state.consecutiveFailures, 1);
                }

                const degradedFixture = await createFixture(database);
                const degraded = await recordShareHealthCheck({
                    shareKey: degradedFixture.shareKey,
                    shareScope: 'DISTRIBUTION',
                    provider: 'quark',
                    accountId: degradedFixture.accountId,
                    targetId: degradedFixture.targetId,
                    result: 'TEMP_UNAVAILABLE',
                    retryable: true,
                    failureClass: 'RETRYABLE',
                }, database);
                assert.equal(degraded.state.state, 'DEGRADED');
                assert.equal(degraded.state.rebuildRequired, false, '结果不确定不置重建标记');
                assert.equal(degraded.state.entryHidden, false);
            });

            await test('幂等：同一分享同一代次重复提交不重复累计失败次数', async () => {
                const fixture = await createFixture(database);
                const input = {
                    shareKey: fixture.shareKey,
                    shareScope: 'DISTRIBUTION' as const,
                    provider: 'quark',
                    accountId: fixture.accountId,
                    targetId: fixture.targetId,
                    result: 'LINK_EXPIRED' as const,
                    retryable: false,
                    failureClass: 'FINAL' as const,
                    errorCode: 'link_expired',
                };
                const first = await recordShareHealthCheck(input, database);
                assert.equal(first.check.checkGeneration, 1);
                assert.equal(first.state.consecutiveFailures, 1);

                const replay = await recordShareHealthCheck(input, database);
                assert.equal(replay.check.id, first.check.id, '重复提交必须返回既有检查记录');
                assert.equal(replay.check.checkGeneration, 1);
                assert.equal(replay.state.consecutiveFailures, 1, '重复提交不得重复累计失败次数');

                const rows = await database.query(
                    `SELECT count(*)::int AS count FROM resource_share_health_checks WHERE share_key = $1`,
                    [fixture.shareKey]);
                assert.equal(rows.rows[0].count, 1, '重复提交不得追加新的流水行');

                // 显式固定代次时按 (share_key, 代次) 精确幂等。
                const pinned = await recordShareHealthCheck({ ...input, checkGeneration: 7 }, database);
                assert.equal(pinned.check.checkGeneration, 7);
                const pinnedReplay = await recordShareHealthCheck({ ...input, checkGeneration: 7 }, database);
                assert.equal(pinnedReplay.check.id, pinned.check.id);
                assert.equal(pinnedReplay.state.consecutiveFailures, 2, '固定代次重复提交同样不重复累计');
            });

            await test('隐藏入口只隐藏入口，不改分发目标状态也不删发布入口记录；恢复入口需要实测验证', async () => {
                const fixture = await createFixture(database);
                await recordShareHealthCheck({
                    shareKey: fixture.shareKey,
                    shareScope: 'DISTRIBUTION',
                    provider: 'quark',
                    accountId: fixture.accountId,
                    targetId: fixture.targetId,
                    result: 'HEALTHY',
                    retryable: false,
                    failureClass: 'NONE',
                }, database);

                const targetBefore = await database.query(
                    `SELECT state, provider_item_id FROM resource_distribution_targets WHERE id = $1`, [fixture.targetId]);
                const itemsBefore = await database.query(
                    `SELECT count(*)::int AS count FROM resource_publication_items WHERE binding_id = $1`, [fixture.bindingId]);

                const hidden = await hideShareEntry(fixture.shareKey, database, {
                    reason: '下载链接失效，隐藏对应入口', actor: 'web-admin',
                });
                assert.equal(hidden.entryHidden, true);
                assert.ok(hidden.hiddenAt, '隐藏时间必须落库');
                assert.equal(hidden.hiddenReason, '下载链接失效，隐藏对应入口');
                assert.equal(hidden.version, 2, '隐藏必须推进版本号');

                const targetAfter = await database.query(
                    `SELECT state, provider_item_id FROM resource_distribution_targets WHERE id = $1`, [fixture.targetId]);
                assert.deepEqual(targetAfter.rows[0], targetBefore.rows[0], '隐藏入口不得改动分发目标状态');
                const itemsAfter = await database.query(
                    `SELECT count(*)::int AS count FROM resource_publication_items WHERE binding_id = $1`, [fixture.bindingId]);
                assert.equal(itemsAfter.rows[0].count, itemsBefore.rows[0].count, '隐藏入口不得删除发布入口记录');

                const audits = await database.query(
                    `SELECT entity_type, entity_id, action, actor_type FROM resource_audit_events WHERE action = 'share_entry_hidden'`);
                assert.equal(audits.rowCount, 1, '隐藏入口必须写审计');
                assert.equal(audits.rows[0].entity_type, 'share_health_state');
                assert.match(audits.rows[0].entity_id, /^[0-9a-f-]{36}$/i, '审计定位键必须是合法 UUID');

                await assert.rejects(
                    () => restoreShareEntry(fixture.shareKey, database, { reason: '手动恢复', verified: false }),
                    (error: unknown) => error instanceof ShareHealthError
                        && error.code === 'SHARE_RESTORE_NOT_VERIFIED' && error.statusCode === 409,
                );

                const restored = await restoreShareEntry(fixture.shareKey, database, {
                    reason: '已实测下载可用', verified: true, actor: 'web-admin',
                });
                assert.equal(restored.entryHidden, false);
                assert.equal(restored.hiddenAt, null);
                assert.equal(restored.hiddenReason, null);
                assert.equal(restored.state, 'HEALTHY');
                assert.equal(restored.consecutiveFailures, 0);
                assert.equal(restored.rebuildRequired, false);

                const listed = await listShareHealthStates({ hiddenOnly: true }, database);
                assert.equal(listed.filter(item => item.shareKey === fixture.shareKey).length, 0, '恢复后不再出现在隐藏列表');
            });

            await test('退避：next_check_at 随连续失败次数指数增长并以七天封顶', async () => {
                const fixture = await createFixture(database);
                const record = () => recordShareHealthCheck({
                    shareKey: fixture.shareKey,
                    shareScope: 'DISTRIBUTION',
                    provider: 'quark',
                    accountId: fixture.accountId,
                    targetId: fixture.targetId,
                    result: 'LINK_EXPIRED',
                    retryable: false,
                    failureClass: 'FINAL',
                    errorCode: 'link_expired',
                }, database);

                const first = await record();
                assert.equal(first.state.consecutiveFailures, 1);
                assert.ok(Math.abs(hoursBetween(first.check.checkedAt, first.check.nextCheckAt) - 24) < 0.05);

                // 模拟下一个检查周期到期后再次发现同样的失效。
                await database.query(
                    `UPDATE resource_share_health_states SET next_check_at = now() - interval '1 minute' WHERE share_key = $1`,
                    [fixture.shareKey]);
                const second = await record();
                assert.equal(second.state.consecutiveFailures, 2);
                assert.ok(Math.abs(hoursBetween(second.check.checkedAt, second.check.nextCheckAt) - 48) < 0.05);

                await database.query(
                    `UPDATE resource_share_health_states SET next_check_at = now() - interval '1 minute' WHERE share_key = $1`,
                    [fixture.shareKey]);
                const third = await record();
                assert.equal(third.state.consecutiveFailures, 3);
                assert.ok(Math.abs(hoursBetween(third.check.checkedAt, third.check.nextCheckAt) - 96) < 0.05);

                await database.query(
                    `UPDATE resource_share_health_states SET next_check_at = now() - interval '1 minute' WHERE share_key = $1`,
                    [fixture.shareKey]);
                const fourth = await record();
                assert.equal(fourth.state.consecutiveFailures, 4);
                assert.ok(Math.abs(hoursBetween(fourth.check.checkedAt, fourth.check.nextCheckAt) - 168) < 0.05,
                    '退避上限为 168 小时');

                const due = await listDueShareHealthChecks(database, { limit: 10 });
                assert.equal(due.filter(item => item.shareKey === fixture.shareKey).length, 0, '未到期不应出现在待检查列表');
            });

            await test('重建意图只产出计划，不发请求；标记重建后计划带出原因', async () => {
                const fixture = await createFixture(database);
                await recordShareHealthCheck({
                    shareKey: fixture.shareKey,
                    shareScope: 'DISTRIBUTION',
                    provider: 'quark',
                    accountId: fixture.accountId,
                    targetId: fixture.targetId,
                    result: 'LINK_EXPIRED',
                    retryable: false,
                    failureClass: 'FINAL',
                    errorCode: 'link_expired',
                }, database);
                const plan = await planShareRebuild(fixture.shareKey, database);
                assert.equal(plan.action, 'REBUILD_SHARE');
                assert.equal(plan.targetId, fixture.targetId);
                assert.equal(plan.hidden, false);
                assert.ok(plan.reason.includes('LINK_EXPIRED'));
                assert.ok(!plan.reason.includes('A1b2'), '重建意图不得带出提取码');

                await markRebuildRequired(fixture.shareKey, database, { reason: '运营要求重建', actor: 'web-admin' });
                const state = await getShareHealthState(fixture.shareKey, database);
                assert.equal(state?.rebuildRequired, true);

                await assert.rejects(
                    () => planShareRebuild('dist:quark:00000000-0000-4000-8000-000000000000', database),
                    (error: unknown) => error instanceof ShareHealthError && error.code === 'SHARE_NOT_FOUND',
                );
            });

            await test('周期对账产出漂移与补偿建议，且不改写既有业务表的历史状态', async () => {
                // 漂移一：分享失效。
                const broken = await createFixture(database);
                await recordShareHealthCheck({
                    shareKey: broken.shareKey,
                    shareScope: 'DISTRIBUTION',
                    provider: 'quark',
                    accountId: broken.accountId,
                    targetId: broken.targetId,
                    result: 'LINK_EXPIRED',
                    retryable: false,
                    failureClass: 'FINAL',
                    errorCode: 'link_expired',
                }, database);

                // 漂移二：入口已恢复可用但仍处于隐藏。
                const hidden = await createFixture(database);
                await recordShareHealthCheck({
                    shareKey: hidden.shareKey,
                    shareScope: 'DISTRIBUTION',
                    provider: 'quark',
                    accountId: hidden.accountId,
                    targetId: hidden.targetId,
                    result: 'HEALTHY',
                    retryable: false,
                    failureClass: 'NONE',
                }, database);
                await hideShareEntry(hidden.shareKey, database, { reason: '链接失效，隐藏入口', actor: 'web-admin' });
                // 入口隐藏后新的健康结论仍为健康：形成「已恢复可用但入口仍隐藏」的漂移。

                // 漂移三：发布版本不一致（applied_revision 落后于入口快照的最新版本）。
                const published = await createFixture(database);
                await database.query(
                    `UPDATE resource_publication_bindings SET publish_revision = 2, applied_revision = 1 WHERE id = $1`,
                    [published.bindingId]);
                await database.query(
                    `INSERT INTO resource_publication_items (binding_id, publish_revision, source_key, edition_id, asset_set_id, share_ref, share_revision)
                     VALUES ($1, 2, $2, $3, $4, $5, 2)`,
                    [published.bindingId, published.shareKey, published.editionId, published.assetSetId,
                        `verified-share-${randomUUID()}`]);

                const targetsBefore = await database.query(`SELECT id, state FROM resource_distribution_targets ORDER BY id`);
                const bindingsBefore = await database.query(
                    `SELECT id, publish_revision, applied_revision, state FROM resource_publication_bindings ORDER BY id`);
                const linksBefore = await database.query(`SELECT id, state FROM resource_share_links ORDER BY id`);

                const run = await runReconciliation({ scope: 'ALL', actor: 'service:reconciliation' }, database);
                assert.equal(run.state, 'COMPLETED');
                assert.ok(run.driftCount >= 3, '至少要发现三类漂移');
                assert.equal(run.compensatedCount, 0);

                const findings = await listReconciliationFindings({ runId: run.runId }, database);
                const byType = new Map<string, typeof findings>();
                for (const finding of findings) {
                    const list = byType.get(finding.driftType) ?? [];
                    list.push(finding);
                    byType.set(finding.driftType, list);
                }
                const missing = byType.get('SHARE_MISSING') ?? [];
                assert.ok(missing.length >= 1, '失效分享必须产出 SHARE_MISSING');
                assert.equal(missing[0].severity, 'critical');
                assert.equal(missing[0].compensation, 'REBUILD_SHARE');

                const hiddenMismatch = byType.get('ENTRY_HIDDEN_MISMATCH') ?? [];
                assert.ok(hiddenMismatch.length >= 1, '入口隐藏但已恢复必须产出 ENTRY_HIDDEN_MISMATCH');
                assert.equal(hiddenMismatch[0].severity, 'warn');
                assert.equal(hiddenMismatch[0].compensation, 'HIDE_ENTRY');

                const publication = byType.get('PUBLICATION_MISMATCH') ?? [];
                assert.ok(publication.length >= 1, '发布版本不一致必须产出 PUBLICATION_MISMATCH');
                const publishedMismatch = publication.find(finding => finding.scopeId === published.bindingId);
                assert.ok(publishedMismatch, '发布版本不一致必须定位到对应绑定');
                assert.equal(publishedMismatch.severity, 'critical');
                assert.equal(publishedMismatch.compensation, 'RESYNC_PUBLICATION');

                const targetsAfter = await database.query(`SELECT id, state FROM resource_distribution_targets ORDER BY id`);
                assert.deepEqual(targetsAfter.rows, targetsBefore.rows, '对账不得修改分发目标历史状态');
                const bindingsAfter = await database.query(
                    `SELECT id, publish_revision, applied_revision, state FROM resource_publication_bindings ORDER BY id`);
                assert.deepEqual(bindingsAfter.rows, bindingsBefore.rows, '对账不得修改发布绑定历史状态');
                const linksAfter = await database.query(`SELECT id, state FROM resource_share_links ORDER BY id`);
                assert.deepEqual(linksAfter.rows, linksBefore.rows, '对账不得删除或改写分享链接');

                const runs = await listReconciliationRuns({ scope: 'ALL' }, database);
                assert.equal(runs.length, 1);
                assert.equal(runs[0].state, 'COMPLETED');

                const resolved = await resolveReconciliationFinding(missing[0].id, database, {
                    note: '已安排重建分享', actor: 'web-admin',
                });
                assert.equal(resolved.state, 'resolved');
                assert.equal(resolved.resolutionNote, '已安排重建分享');
                const resolvedAgain = await resolveReconciliationFinding(missing[0].id, database, {
                    note: '已安排重建分享', actor: 'web-admin',
                });
                assert.equal(resolvedAgain.id, resolved.id, '重复关闭必须幂等');
                assert.equal(resolvedAgain.state, 'resolved');
            });

            await test('对账探针可用时按 provider 清单判定目标缺失', async () => {
                const fixture = await createFixture(database);
                const run = await runReconciliation({
                    scope: 'TARGETS',
                    actor: 'service:reconciliation',
                    checker: {
                        checkShare: async () => ({ healthy: true }),
                        listProviderTargets: async () => ({
                            entries: [],
                            capabilityAvailable: true,
                            digestComparable: false,
                            reasonCode: null,
                        }),
                    },
                }, database);
                assert.equal(run.state, 'COMPLETED');
                const findings = await listReconciliationFindings({ runId: run.runId }, database);
                const missing = findings.filter(finding => finding.driftType === 'TARGET_MISSING');
                assert.ok(missing.length >= 1, 'provider 清单里没有的目标必须产出 TARGET_MISSING');
                assert.equal(missing[0].severity, 'critical');
                assert.equal(missing[0].compensation, 'CREATE_TARGET');
                assert.equal(missing[0].scopeId, fixture.targetId);
            });

            await test('对账必须比对远端分享版本与本地 share_revision', async () => {
                const fixture = await createFixture(database);
                await database.query(
                    `UPDATE resource_share_links SET share_revision = 'local-rev-1' WHERE target_id = $1`,
                    [fixture.targetId]);

                const run = await runReconciliation({
                    scope: 'SHARES',
                    actor: 'service:reconciliation',
                    checker: {
                        async checkShare() {
                            return { healthy: true, remoteState: 'HEALTHY', remoteRevision: 'remote-rev-9' };
                        },
                    },
                }, database);
                assert.equal(run.state, 'COMPLETED');
                const findings = await listReconciliationFindings({ runId: run.runId }, database);
                const mismatch = findings.filter(finding =>
                    finding.driftType === 'SHARE_REVISION_MISMATCH' && finding.scopeId === fixture.targetId);
                assert.equal(mismatch.length, 1, '远端版本与本地 share_revision 不一致必须产出差异');
                assert.equal(mismatch[0].severity, 'warn');
                assert.equal(mismatch[0].scopeId, fixture.targetId);
                assert.equal(mismatch[0].expected.shareRevision, 'local-rev-1');
                assert.equal(mismatch[0].actual.remoteRevision, 'remote-rev-9');
                assert.equal(mismatch[0].remoteRevision, 'remote-rev-9', '远端版本必须落到 remote_revision 列');

                const rows = await database.query(
                    `SELECT remote_revision FROM resource_reconciliation_findings
                     WHERE run_id = $1 AND drift_type = 'SHARE_REVISION_MISMATCH'`, [run.runId]);
                assert.equal(rows.rows[0].remote_revision, 'remote-rev-9');

                // 版本一致时不得产出差异。
                const same = await runReconciliation({
                    scope: 'SHARES',
                    actor: 'service:reconciliation',
                    checker: {
                        async checkShare() {
                            return { healthy: true, remoteState: 'HEALTHY', remoteRevision: 'local-rev-1' };
                        },
                    },
                }, database);
                const sameFindings = await listReconciliationFindings({ runId: same.runId }, database);
                assert.equal(sameFindings.filter(finding =>
                    finding.driftType === 'SHARE_REVISION_MISMATCH' && finding.scopeId === fixture.targetId).length, 0,
                    '版本一致不得产出差异');
            });

            await test('对账必须比对远端内容摘要与本地 content_fingerprint', async () => {
                const fixture = await createFixture(database);
                const providerItemId = await database.query(
                    `SELECT provider_item_id FROM resource_distribution_targets WHERE id = $1`, [fixture.targetId]);
                const remoteDigest = `sha256:${'b'.repeat(64)}`;

                const run = await runReconciliation({
                    scope: 'TARGETS',
                    actor: 'service:reconciliation',
                    checker: {
                        checkShare: async () => ({ healthy: true }),
                        listProviderTargets: async () => ({
                            entries: [{
                                targetId: String(providerItemId.rows[0].provider_item_id),
                                fingerprint: remoteDigest,
                                revision: '1',
                            }],
                            capabilityAvailable: true,
                            digestComparable: true,
                            reasonCode: null,
                        }),
                    },
                }, database);
                assert.equal(run.state, 'COMPLETED');
                const findings = await listReconciliationFindings({ runId: run.runId }, database);
                const mismatch = findings.filter(finding =>
                    finding.driftType === 'TARGET_DIGEST_MISMATCH' && finding.scopeId === fixture.targetId);
                assert.equal(mismatch.length, 1, '远端摘要与本地 content_fingerprint 不一致必须产出差异');
                assert.equal(mismatch[0].scopeId, fixture.targetId);
                assert.equal(mismatch[0].expected.fingerprint, `sha256:${'a'.repeat(64)}`);
                assert.equal(mismatch[0].actual.fingerprint, remoteDigest);
                assert.equal(mismatch[0].remoteDigest, remoteDigest, '远端摘要必须落到 remote_digest 列');

                // 摘要一致时不得产出差异。
                const same = await runReconciliation({
                    scope: 'TARGETS',
                    actor: 'service:reconciliation',
                    checker: {
                        checkShare: async () => ({ healthy: true }),
                        listProviderTargets: async () => ({
                            entries: [{
                                targetId: String(providerItemId.rows[0].provider_item_id),
                                fingerprint: 'a'.repeat(64),
                                revision: '1',
                            }],
                            capabilityAvailable: true,
                            digestComparable: true,
                            reasonCode: null,
                        }),
                    },
                }, database);
                const sameFindings = await listReconciliationFindings({ runId: same.runId }, database);
                assert.equal(sameFindings.filter(finding =>
                    finding.driftType === 'TARGET_DIGEST_MISMATCH' && finding.scopeId === fixture.targetId).length, 0,
                    '摘要一致不得产出差异');
            });

            await test('拿不到远端摘要时如实记为本轮未核对，不得判为无漂移', async () => {
                const fixture = await createFixture(database);
                const run = await runReconciliation({
                    scope: 'TARGETS',
                    actor: 'service:reconciliation',
                    checker: {
                        checkShare: async () => ({ healthy: true }),
                        listProviderTargets: async () => ({
                            entries: [],
                            capabilityAvailable: false,
                            digestComparable: false,
                            reasonCode: 'PROVIDER_NO_LIST_CAPABILITY',
                        }),
                    },
                }, database);
                assert.equal(run.state, 'COMPLETED');
                const findings = await listReconciliationFindings({ runId: run.runId }, database);
                assert.equal(findings.filter(finding => finding.driftType === 'TARGET_MISSING').length, 0,
                    '没有清单能力不得判目标缺失');
                assert.equal(findings.filter(finding => finding.driftType === 'TARGET_DIGEST_MISMATCH').length, 0,
                    '没有清单能力不得判摘要一致或不一致');
                const summary = run.summary.unverified as { targets: number };
                assert.ok(summary.targets >= 1, '未核对的目标必须记进 unverified');
                const notes = run.summary.notes as string[];
                assert.ok(notes.some(note => note.includes('PROVIDER_NO_LIST_CAPABILITY')),
                    '未核对原因必须写进本轮说明');
                assert.ok(fixture.targetId);
            });

            await test('远端健康但本地投影失效必须产出差异', async () => {
                const fixture = await createFixture(database);
                // 本地投影：分享链接记失效，健康台账也记失效。
                await database.query(
                    `UPDATE resource_share_links SET state = 'BROKEN' WHERE target_id = $1`, [fixture.targetId]);
                await recordShareHealthCheck({
                    shareKey: fixture.shareKey,
                    shareScope: 'DISTRIBUTION',
                    provider: 'quark',
                    accountId: fixture.accountId,
                    targetId: fixture.targetId,
                    candidateId: fixture.candidateId,
                    result: 'FILE_DELETED',
                    retryable: false,
                    failureClass: 'FINAL',
                    errorCode: 'file_not_found',
                }, database);

                const run = await runReconciliation({
                    scope: 'SHARES',
                    actor: 'service:reconciliation',
                    checker: {
                        async checkShare() {
                            return { healthy: true, remoteState: 'HEALTHY', remoteRevision: null };
                        },
                    },
                }, database);
                assert.equal(run.state, 'COMPLETED');
                const findings = await listReconciliationFindings({ runId: run.runId }, database);
                assert.equal(findings.filter(finding =>
                    finding.driftType === 'SHARE_MISSING' && finding.scopeId === fixture.targetId).length, 0,
                    '远端健康不得判成分享失效');
                const mismatch = findings.filter(finding =>
                    finding.driftType === 'SHARE_INVALID'
                    && finding.scopeId === fixture.targetId
                    && finding.actual.reasonCode === 'LOCAL_STATE_MISMATCH');
                assert.equal(mismatch.length, 1, '远端健康但本地投影失效必须产出差异');
                assert.equal(mismatch[0].severity, 'warn');
                assert.equal(mismatch[0].compensation, 'NONE', '远端健康时不得建议重建分享');
                assert.equal(mismatch[0].actual.remoteState, 'HEALTHY');
                assert.equal(mismatch[0].actual.linkState, 'BROKEN');
                assert.equal(mismatch[0].actual.healthState, 'BROKEN');
            });

            await test('新表约束生效：非法状态、非法结论与非法漂移类型都被拒绝', async () => {
                await assert.rejects(
                    () => database.query(
                        `INSERT INTO resource_share_health_states (share_key, share_scope, state)
                         VALUES ('dist:quark:bad', 'DISTRIBUTION', 'NOT_A_STATE')`),
                    (error: unknown) => (error as { code?: string }).code === '23514',
                );
                await assert.rejects(
                    () => database.query(
                        `INSERT INTO resource_share_health_checks (share_key, result) VALUES ('dist:quark:bad', 'NOT_A_RESULT')`),
                    (error: unknown) => (error as { code?: string }).code === '23514',
                );
                await assert.rejects(
                    () => database.query(
                        `INSERT INTO resource_share_health_checks (share_key, result, detail) VALUES ('dist:quark:bad', 'HEALTHY', '[]'::jsonb)`),
                    (error: unknown) => (error as { code?: string }).code === '23514',
                );
                await assert.rejects(
                    () => database.query(
                        `INSERT INTO resource_reconciliation_runs (scope) VALUES ('NOT_A_SCOPE')`),
                    (error: unknown) => (error as { code?: string }).code === '23514',
                );
                await assert.rejects(
                    () => database.query(
                        `INSERT INTO resource_reconciliation_findings (run_id, drift_type, scope_type)
                         SELECT id, 'NOT_A_DRIFT', 'share' FROM resource_reconciliation_runs LIMIT 1`),
                    (error: unknown) => (error as { code?: string }).code === '23514',
                );
            });

            await test('入口可用性统计可从库内状态直接得出', async () => {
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
                await hideShareEntry(fixture.shareKey, database, { reason: '演练隐藏', actor: 'web-admin' });
                const states = await listShareHealthStates({ candidateId: fixture.candidateId }, database);
                const summary = summarizeEntryAvailability(states);
                assert.equal(summary.total, 1);
                assert.equal(summary.hidden, 1);
                assert.equal(summary.available, 0, '隐藏入口不计入可用');
            });
        },
    );
});
