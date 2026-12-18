import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool } from 'pg';
import { withScratchDatabaseVersions } from '../../db/scratchDatabase.js';
import {
    acknowledgeStaleAlert,
    compareSourceCoverage,
    correctEpisodeProgress,
    EditionTrackingError,
    evaluateStaleness,
    listStaleAlerts,
    recordEpisodeUpdate,
    resolveStaleAlert,
    resolveStaleDays,
    setEditionUpdateStatus,
    upsertSourceCoverage,
    upsertTrackingConfig,
} from './editionTrackingService.js';
import { getResourceLifecycle, listResourceLifecycle } from './resourceLifecycleService.js';

/**
 * M3 连载追更与生命周期只读视图的数据库集成验收（隔离 PostgreSQL 16）。
 *
 * 覆盖：
 * - 追更事件写入与发行版本进度更新（集数、缺集、状态、版本号、审计）；
 * - 乐观并发冲突（409）与失败不落库；
 * - 状态变化必须有证据（宣告完结必须有来源声明或人工确认）；
 * - 断更提醒：生成一次、不重复开启、状态转 stale、不动发布绑定、关闭后恢复；
 * - 跨来源缺集比对（30 集 / 28 集 → 缺集可见、不冒充完整、冲突标记）；
 * - 人工修正保留历史；
 * - 生命周期只读派生视图：调用前后各表行数不变；
 * - 表约束生效（CHECK 违规被拒）。
 */

// 生命周期视图会读分享健康台账（2026121607）与权威冻结台账（2026121609），因此该隔离库需要同时带上这两段迁移。
const MIGRATIONS = ['2026121601', '2026121602', '2026121603', '2026121604', '2026121605', '2026121607', '2026121608', '2026121609'] as const;

const FINGERPRINT = `sha256:${'a'.repeat(64)}`;
const SHA = 'c'.repeat(64);

function episodeRange(from: number, to: number): number[] {
    return Array.from({ length: to - from + 1 }, (_, index) => from + index);
}

interface Fixture {
    sourceId: string;
    candidateId: string;
    masterId: string;
    editionId: string;
    assetSetId: string;
    editionVersion: number;
}

async function insertSource(database: Pool, name: string): Promise<string> {
    const result = await database.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', $1) RETURNING id`, [name]);
    return String(result.rows[0].id);
}

async function insertCandidate(database: Pool, sourceId: string, key: string, status = 'approved'): Promise<string> {
    const result = await database.query(
        `INSERT INTO resource_candidates (source_id, external_key, title, status) VALUES ($1, $2, $3, $4) RETURNING id`,
        [sourceId, key, `候选 ${key}`, status],
    );
    return String(result.rows[0].id);
}

async function insertReadyAssetSet(database: Pool, candidateId: string, editionId: string): Promise<string> {
    const set = await database.query(
        `INSERT INTO resource_asset_sets (candidate_id, kind, version, content_fingerprint, status, edition_id)
         VALUES ($1, 'ORIGINAL', 1, $2, 'BUILDING', $3) RETURNING id`,
        [candidateId, FINGERPRINT, editionId],
    );
    const setId = String(set.rows[0].id);
    await database.query(
        `INSERT INTO resource_assets (asset_set_id, relative_path, file_name, size_bytes, sha256)
         VALUES ($1, '第01集/第01集.mp4', '第01集.mp4', 4, $2)`,
        [setId, SHA],
    );
    await database.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [setId]);
    return setId;
}

/** 夹具：来源 → 候选 → 主档 → 发行版本 → 候选绑定 → 就绪资产集。 */
async function createFixture(database: Pool, options: {
    masterKey: string;
    candidateKey?: string;
    candidateStatus?: string;
    updateStatus?: string;
    episodeCount?: number | null;
    episodes?: number[];
    lastEpisodeAt?: string | null;
}): Promise<Fixture> {
    const sourceId = await insertSource(database, `M3 追更 ${options.masterKey}`);
    const candidateId = await insertCandidate(database, sourceId, options.candidateKey ?? options.masterKey, options.candidateStatus ?? 'approved');
    const master = await database.query(
        `INSERT INTO resource_masters (master_key, title, normalized_title, resource_type)
         VALUES ($1, $1, $1, 'video') RETURNING id`,
        [options.masterKey],
    );
    const masterId = String(master.rows[0].id);
    const edition = await database.query(
        `INSERT INTO resource_editions (master_id, edition_key, label, update_status, episode_count, latest_episode,
                episodes, missing_episodes, last_episode_at)
         VALUES ($1, 'default', $2, $3, $4, $5, $6::jsonb, '[]'::jsonb, $7) RETURNING id, version`,
        [
            masterId,
            options.masterKey,
            options.updateStatus ?? 'ongoing',
            options.episodeCount ?? null,
            options.episodes?.length ?? null,
            JSON.stringify(options.episodes ?? []),
            options.lastEpisodeAt ?? null,
        ],
    );
    const editionId = String(edition.rows[0].id);
    const editionVersion = Number(edition.rows[0].version);
    await database.query(
        `INSERT INTO resource_master_bindings (master_id, edition_id, candidate_id, binding_kind, scope_key, state)
         VALUES ($1, $2, $3, 'PRIMARY', 'default', 'active')`,
        [masterId, editionId, candidateId],
    );
    const assetSetId = await insertReadyAssetSet(database, candidateId, editionId);
    return { sourceId, candidateId, masterId, editionId, assetSetId, editionVersion };
}

async function insertBinding(database: Pool, masterId: string, options: {
    publishRevision?: number;
    appliedRevision?: number;
    state?: string;
    readback?: Record<string, unknown> | null;
} = {}): Promise<string> {
    const result = await database.query(
        `INSERT INTO resource_publication_bindings (site_key, master_id, external_key, halo_name, publish_revision,
                applied_revision, state, last_readback_at, last_readback_result)
         VALUES ('default', $1, $2, $3, $4, $5, $6, CASE WHEN $7::text IS NULL THEN NULL ELSE now() END, $8::jsonb)
         RETURNING id`,
        [
            masterId,
            `tg-vault:master:${masterId}`,
            `文章 ${masterId}`,
            options.publishRevision ?? 1,
            options.appliedRevision ?? 0,
            options.state ?? 'pending',
            options.readback ? 'yes' : null,
            JSON.stringify(options.readback ?? {}),
        ],
    );
    return String(result.rows[0].id);
}

/** 夹具：分发计划 → 传输任务 → 分发目标（READY）。 */
async function insertReadyTarget(database: Pool, candidateId: string, assetSetId: string): Promise<string> {
    const account = await database.query(
        `INSERT INTO storage_accounts (type, name, config, is_active) VALUES ('quark', 'M3 生命周期账号', '{}'::jsonb, true)
         RETURNING id`,
    );
    const accountId = String(account.rows[0].id);
    const plan = await database.query(
        `INSERT INTO resource_distribution_plans (candidate_id, asset_set_id, asset_kind, idempotency_key)
         VALUES ($1, $2, 'ORIGINAL', $3) RETURNING id`,
        [candidateId, assetSetId, `plan-${candidateId}`],
    );
    const taskId = `task-${candidateId}`;
    await database.query(
        `INSERT INTO transfer_tasks (source_type, id, kind, title, status, target_provider, target_account_id, target_folder)
         VALUES ('resource_distribution', $1, 'transfer', 'M3 生命周期', 'waiting', 'quark', $2, '/m3')`,
        [taskId, accountId],
    );
    const target = await database.query(
        `INSERT INTO resource_distribution_targets (plan_id, asset_kind, provider, storage_account_id, target_folder,
                transfer_mode, transfer_task_id, state, provider_item_id, verified_at)
         VALUES ($1, 'ORIGINAL', 'quark', $2, '/m3', 'REMOTE_COPY', $3, 'READY', $4, now()) RETURNING id`,
        [plan.rows[0].id, accountId, taskId, `item-${candidateId}`],
    );
    return String(target.rows[0].id);
}

async function countRows(database: Pool, table: string): Promise<number> {
    const result = await database.query(`SELECT count(*)::int AS count FROM ${table}`);
    return Number(result.rows[0].count);
}

test('M3 连载追更与生命周期只读视图：数据库集成验收', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabaseVersions(MIGRATIONS, async database => {
        await test('追更：写入事件并更新发行版本集数、缺集、状态与版本号', async () => {
            const fixture = await createFixture(database, { masterKey: 'm3-track-1' });
            const result = await recordEpisodeUpdate({
                editionId: fixture.editionId,
                updateKind: 'EPISODE_ADDED',
                evidenceType: 'SOURCE_RECORD',
                evidenceRef: { listing: 'source-listing-1' },
                episodeCount: 30,
                latestEpisode: 28,
                episodes: episodeRange(1, 28),
                files: ['第01集/第01集.mp4', '第29集/第29集.mp4'],
                previousFiles: ['第01集/第01集.mp4'],
                actor: 'web-admin',
                reason: '来源新增集数',
                expectedVersion: fixture.editionVersion,
            }, database);

            assert.equal(result.update.updateKind, 'EPISODE_ADDED');
            assert.equal(result.update.evidenceType, 'SOURCE_RECORD');
            assert.equal(result.update.previousUpdateStatus, 'ongoing');
            assert.equal(result.edition.episodeCount, 30);
            assert.deepEqual(result.edition.missingEpisodes, [29, 30], '缺集必须显式给出');
            assert.equal(result.edition.version, fixture.editionVersion + 1, '版本号必须递增');
            assert.equal(result.edition.updateStatus, 'ongoing');
            assert.deepEqual(result.changedFiles.added, ['第29集/第29集.mp4'], '只更新变化文件');
            assert.deepEqual(result.changedFiles.removed, []);

            const events = await database.query(
                `SELECT update_kind, evidence_type, previous_update_status, update_status, episode_count,
                        previous_episode_count, changed_files
                 FROM resource_edition_episode_updates WHERE edition_id = $1`,
                [fixture.editionId],
            );
            assert.equal(events.rowCount, 1);
            assert.equal(events.rows[0].update_kind, 'EPISODE_ADDED');
            assert.equal(events.rows[0].previous_update_status, 'ongoing');
            assert.equal(events.rows[0].episode_count, 30);
            assert.equal(events.rows[0].previous_episode_count, null);
            assert.deepEqual(events.rows[0].changed_files, ['第29集/第29集.mp4']);

            const audits = await database.query(
                `SELECT action, actor_type FROM resource_audit_events WHERE entity_type = 'resource_edition' AND entity_id = $1`,
                [fixture.editionId],
            );
            assert.equal(audits.rowCount, 1, '追更写入必须有审计');
            assert.equal(audits.rows[0].action, 'record_episode_update');
            assert.equal(audits.rows[0].actor_type, 'operator');
        });

        await test('追更：预期版本不匹配时拒绝写入且不留下痕迹', async () => {
            const fixture = await createFixture(database, { masterKey: 'm3-track-2' });
            await assert.rejects(
                () => recordEpisodeUpdate({
                    editionId: fixture.editionId,
                    updateKind: 'EPISODE_ADDED',
                    evidenceType: 'SOURCE_RECORD',
                    episodeCount: 12,
                    episodes: episodeRange(1, 3),
                    expectedVersion: fixture.editionVersion + 5,
                }, database),
                (error: unknown) => error instanceof EditionTrackingError
                    && error.statusCode === 409
                    && error.code === 'EDITION_VERSION_CONFLICT',
            );
            const events = await database.query(
                'SELECT count(*)::int AS count FROM resource_edition_episode_updates WHERE edition_id = $1',
                [fixture.editionId],
            );
            assert.equal(events.rows[0].count, 0, '冲突时不得写入事件');
            const edition = await database.query('SELECT version, episode_count FROM resource_editions WHERE id = $1', [fixture.editionId]);
            assert.equal(Number(edition.rows[0].version), fixture.editionVersion, '冲突时版本号不得变化');
            assert.equal(edition.rows[0].episode_count, null);
        });

        await test('追更：没有来源声明或人工确认时不得宣告完结', async () => {
            const fixture = await createFixture(database, { masterKey: 'm3-track-3' });
            await assert.rejects(
                () => recordEpisodeUpdate({
                    editionId: fixture.editionId,
                    updateKind: 'COMPLETION_DECLARED',
                    evidenceType: 'SOURCE_RECORD',
                }, database),
                (error: unknown) => error instanceof EditionTrackingError
                    && error.statusCode === 400
                    && error.code === 'EDITION_EVIDENCE_REQUIRED',
            );
            const rejected = await database.query('SELECT update_status FROM resource_editions WHERE id = $1', [fixture.editionId]);
            assert.equal(rejected.rows[0].update_status, 'ongoing', '被拒后状态不得变化');

            const completed = await setEditionUpdateStatus(fixture.editionId, 'completed', database, {
                evidenceType: 'SOURCE_DECLARATION',
                actor: 'web-admin',
                reason: '来源声明已完结',
                expectedVersion: fixture.editionVersion,
            });
            assert.equal(completed.edition.updateStatus, 'completed');
            assert.equal(completed.update.updateKind, 'COMPLETION_DECLARED');
        });

        await test('追更：断更标记后来源恢复更新回到连载中', async () => {
            const fixture = await createFixture(database, {
                masterKey: 'm3-track-4',
                updateStatus: 'stale',
                lastEpisodeAt: new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString(),
            });
            const result = await recordEpisodeUpdate({
                editionId: fixture.editionId,
                updateKind: 'EPISODE_ADDED',
                evidenceType: 'SOURCE_RECORD',
                episodeCount: 3,
                latestEpisode: 3,
                episodes: episodeRange(1, 3),
            }, database);
            assert.equal(result.edition.updateStatus, 'ongoing', '来源恢复更新后必须回到连载中');
        });

        await test('追更：跨来源缺集比对给出缺集、冲突与完成度', async () => {
            const fixture = await createFixture(database, { masterKey: 'm3-track-5' });
            const otherSourceId = await insertSource(database, 'M3 追更第二来源');
            const otherCandidateId = await insertCandidate(database, otherSourceId, 'm3-track-5-2');
            await database.query(
                `INSERT INTO resource_master_bindings (master_id, edition_id, candidate_id, binding_kind, scope_key, state)
                 VALUES ($1, $2, $3, 'VARIANT', 'default', 'active')`,
                [fixture.masterId, fixture.editionId, otherCandidateId],
            );

            const baidu = await upsertSourceCoverage({
                editionId: fixture.editionId,
                candidateId: fixture.candidateId,
                sourceId: fixture.sourceId,
                episodeCount: 30,
                latestEpisode: 30,
                episodes: episodeRange(1, 30),
            }, database);
            assert.equal(baidu.isComplete, true);
            assert.deepEqual(baidu.missingEpisodes, []);
            assert.equal(baidu.coverageRatio, 1);

            const quark = await upsertSourceCoverage({
                editionId: fixture.editionId,
                candidateId: otherCandidateId,
                sourceId: otherSourceId,
                episodeCount: 28,
                latestEpisode: 28,
                episodes: episodeRange(1, 28),
            }, database);
            assert.equal(quark.isComplete, true, '相对自身声明的 28 集是完整的');

            const comparison = await compareSourceCoverage(fixture.editionId, database);
            assert.equal(comparison.completeEpisodeCount, 30);
            assert.equal(comparison.hasConflict, true, '30 集与 28 集必须标记冲突');
            assert.deepEqual(comparison.missingEpisodes, [29, 30], '跨来源缺集必须显式给出');
            const quarkRow = comparison.sources.find(source => source.candidateId === otherCandidateId);
            assert.deepEqual(quarkRow?.missingEpisodes, [29, 30]);
            assert.equal(quarkRow?.isComplete, false, '缺少 29、30 集的来源不得冒充完整');
            const baiduRow = comparison.sources.find(source => source.candidateId === fixture.candidateId);
            assert.equal(baiduRow?.isComplete, true);
        });

        await test('追更：断更提醒生成一次、不重复开启、且不动发布绑定', async () => {
            const fixture = await createFixture(database, {
                masterKey: 'm3-track-6',
                lastEpisodeAt: new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString(),
            });
            const bindingId = await insertBinding(database, fixture.masterId, { publishRevision: 2, appliedRevision: 2, state: 'active' });
            const before = await database.query(
                'SELECT publish_revision, applied_revision, state, updated_at FROM resource_publication_bindings WHERE id = $1',
                [bindingId],
            );

            const evaluation = await evaluateStaleness(fixture.editionId, database, { now: new Date() });
            assert.equal(evaluation.stale, true);
            assert.equal(evaluation.thresholdDays, 30);
            assert.ok(evaluation.alert, '必须生成断更提醒');
            assert.equal(evaluation.alert?.alertKind, 'STALE_UPDATE');
            assert.equal(evaluation.alert?.state, 'open');

            const edition = await database.query('SELECT update_status FROM resource_editions WHERE id = $1', [fixture.editionId]);
            assert.equal(edition.rows[0].update_status, 'stale', '断更后状态改为 stale');

            const again = await evaluateStaleness(fixture.editionId, database, { now: new Date() });
            const alerts = await database.query(
                'SELECT count(*)::int AS count FROM resource_stale_episode_alerts WHERE edition_id = $1',
                [fixture.editionId],
            );
            assert.equal(alerts.rows[0].count, 1, '重复评估不得重复开启提醒');
            assert.equal(again.alert?.id, evaluation.alert?.id);

            const after = await database.query(
                'SELECT publish_revision, applied_revision, state, updated_at FROM resource_publication_bindings WHERE id = $1',
                [bindingId],
            );
            assert.equal(Number(after.rows[0].publish_revision), Number(before.rows[0].publish_revision));
            assert.equal(Number(after.rows[0].applied_revision), Number(before.rows[0].applied_revision));
            assert.equal(after.rows[0].state, before.rows[0].state);
            assert.equal(String(after.rows[0].updated_at), String(before.rows[0].updated_at), '断更提醒不得改动发布绑定');

            const listed = await listStaleAlerts({ editionId: fixture.editionId }, database);
            assert.equal(listed.length, 1);

            const acknowledged = await acknowledgeStaleAlert(evaluation.alert!.id, database, { actor: 'web-admin', note: '已联系来源' });
            assert.equal(acknowledged.state, 'acknowledged');
            const resolved = await resolveStaleAlert(evaluation.alert!.id, database, { actor: 'web-admin', note: '来源已恢复' });
            assert.equal(resolved.state, 'resolved');
            const restored = await database.query('SELECT update_status FROM resource_editions WHERE id = $1', [fixture.editionId]);
            assert.equal(restored.rows[0].update_status, 'ongoing', '关闭提醒后恢复连载中');

            const resumed = await recordEpisodeUpdate({
                editionId: fixture.editionId,
                updateKind: 'EPISODE_ADDED',
                evidenceType: 'SOURCE_RECORD',
                episodeCount: 5,
                latestEpisode: 5,
                episodes: episodeRange(1, 5),
            }, database);
            assert.equal(resumed.edition.updateStatus, 'ongoing', '来源恢复更新后回到连载中');
        });

        await test('追更：人工修正保留历史并要求填写原因', async () => {
            const fixture = await createFixture(database, { masterKey: 'm3-track-7' });
            await assert.rejects(
                () => correctEpisodeProgress({
                    editionId: fixture.editionId,
                    episodeCount: 30,
                    actor: 'web-admin',
                    reason: '   ',
                }, database),
                (error: unknown) => error instanceof EditionTrackingError && error.code === 'EDITION_REASON_REQUIRED',
            );

            const first = await correctEpisodeProgress({
                editionId: fixture.editionId,
                episodeCount: 30,
                latestEpisode: 30,
                episodes: episodeRange(1, 30),
                actor: 'web-admin',
                reason: '人工核对后修正集数',
                expectedVersion: fixture.editionVersion,
            }, database);
            assert.equal(first.edition.episodeCount, 30);
            assert.deepEqual(first.edition.missingEpisodes, []);

            const second = await correctEpisodeProgress({
                editionId: fixture.editionId,
                updateStatus: 'completed',
                actor: 'web-admin',
                reason: '人工确认完结',
                expectedVersion: first.edition.version,
            }, database);
            assert.equal(second.edition.updateStatus, 'completed');

            const events = await database.query(
                `SELECT update_kind, evidence_type, reason FROM resource_edition_episode_updates
                 WHERE edition_id = $1 ORDER BY created_at, id`,
                [fixture.editionId],
            );
            assert.equal(events.rowCount, 2, '修正只作用于当前版本并保留历史');
            assert.equal(events.rows[0].update_kind, 'MANUAL_CORRECTION');
            assert.equal(events.rows[0].evidence_type, 'MANUAL_CONFIRMATION');
            assert.equal(events.rows[1].update_kind, 'MANUAL_CORRECTION');
        });

        await test('追更：断更阈值按发行版本、来源、全局顺序解析', async () => {
            await upsertTrackingConfig({
                scopeKey: 'global', scopeType: 'GLOBAL', staleDays: 45, enabled: true,
                actor: 'web-admin', reason: '全局断更阈值',
            }, database);
            const fixture = await createFixture(database, {
                masterKey: 'm3-track-8',
                lastEpisodeAt: new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString(),
            });
            await upsertTrackingConfig({
                scopeKey: `edition:${fixture.editionId}`, scopeType: 'EDITION', scopeId: fixture.editionId,
                staleDays: 7, enabled: true, actor: 'web-admin', reason: '发行版本断更阈值',
            }, database);

            assert.equal(await resolveStaleDays({ editionId: fixture.editionId }, database), 7, '发行版本配置优先');
            assert.equal(await resolveStaleDays({}, database), 45, '全局配置兜底');

            const evaluation = await evaluateStaleness(fixture.editionId, database, { now: new Date() });
            assert.equal(evaluation.thresholdDays, 7);
            assert.equal(evaluation.stale, true, '20 天未更新超过 7 天阈值');
        });

        await test('追更：同路径不同摘要记为变化文件', async () => {
            const fixture = await createFixture(database, { masterKey: 'm3-track-9' });
            await recordEpisodeUpdate({
                editionId: fixture.editionId,
                updateKind: 'MANUAL_CORRECTION',
                evidenceType: 'MANUAL_CONFIRMATION',
                episodeCount: 1,
                latestEpisode: 1,
                episodes: [1],
                files: ['第01集/第01集.mp4#bbbbbbbb'],
                previousFiles: ['第01集/第01集.mp4#aaaaaaaa'],
                actor: 'web-admin',
                reason: '同路径内容变化',
            }, database);
            const events = await database.query(
                'SELECT changed_files FROM resource_edition_episode_updates WHERE edition_id = $1',
                [fixture.editionId],
            );
            assert.deepEqual(events.rows[0].changed_files, ['第01集/第01集.mp4'], '同路径不同摘要必须记为变化文件');
        });

        await test('生命周期：只读派生视图不写任何领域表', async () => {
            const fixture = await createFixture(database, { masterKey: 'm3-lifecycle-1', episodeCount: 30, episodes: episodeRange(1, 30) });
            // 尚未发布（没有生效版本），但已有 READY 目标 → 可发布。
            await insertBinding(database, fixture.masterId, { publishRevision: 1, appliedRevision: 0, state: 'pending' });
            await insertReadyTarget(database, fixture.candidateId, fixture.assetSetId);

            // 已发布并回读确认 → 已上线。
            const published = await createFixture(database, { masterKey: 'm3-lifecycle-2' });
            await insertBinding(database, published.masterId, {
                publishRevision: 2, appliedRevision: 2, state: 'active',
                readback: { downloadEnabled: true, visible: 'public' },
            });
            await insertReadyTarget(database, published.candidateId, published.assetSetId);

            const tables = [
                'resource_masters',
                'resource_editions',
                'resource_candidates',
                'resource_master_bindings',
                'resource_audit_events',
                'resource_publication_bindings',
                'resource_distribution_plans',
                'resource_distribution_targets',
                'resource_edition_episode_updates',
                'resource_edition_source_coverage',
                'resource_stale_episode_alerts',
            ];
            const before: Record<string, number> = {};
            for (const table of tables) before[table] = await countRows(database, table);

            const items = await listResourceLifecycle({}, database);
            const detail = await getResourceLifecycle(fixture.masterId, database);

            const after: Record<string, number> = {};
            for (const table of tables) after[table] = await countRows(database, table);
            assert.deepEqual(after, before, '生命周期视图必须是只读派生，不得写入任何表');

            const item = items.find(entry => entry.editionId === fixture.editionId);
            assert.ok(item, '列表必须给出该发行版本');
            assert.equal(item?.masterId, fixture.masterId);
            assert.equal(item?.editionKey, 'default');
            assert.equal(item?.stage, 'READY_TO_PUBLISH', '有 READY 目标但尚未上线');
            assert.ok(item?.reasonCodes.includes('READY_NOT_PUBLISHED'));
            assert.equal(item?.candidateCount, 1);
            assert.equal(item?.distributionSummary.ready, 1);
            assert.equal(item?.appliedRevision, 0);
            assert.equal(item?.publishRevision, 1);
            assert.equal(item?.readbackVerified, null, '未回读不得当成成功');
            assert.equal(item?.dataStatus, 'unknown');
            assert.equal(item?.masterStage, item?.stage);
            assert.equal(item?.episodeCount, 30);
            assert.deepEqual(item?.missingEpisodes, []);

            const publishedItem = items.find(entry => entry.editionId === published.editionId);
            assert.equal(publishedItem?.stage, 'PUBLISHED');
            assert.ok(publishedItem?.reasonCodes.includes('PUBLISHED_CURRENT'));
            assert.equal(publishedItem?.readbackVerified, true);
            assert.equal(publishedItem?.dataStatus, 'fresh');
            assert.equal(publishedItem?.onlineRevision, 2);
            assert.equal(publishedItem?.pendingRevision, null);

            assert.equal(detail.masterId, fixture.masterId);
            assert.equal(detail.editions.length, 1);
            assert.equal(detail.online?.appliedRevision, 0);
            assert.equal(detail.online?.publishRevision, 1);
            assert.equal(detail.online?.readbackVerified, null);
            assert.equal(detail.dataStatus, 'unknown');
            assert.equal(detail.taskRefs.distributionTargetIds.length, 1);
            assert.ok(detail.taskRefs.bindingId);
            assert.equal(JSON.stringify(detail).includes('extractionCode'), false, '不得下发提取码字段');
            assert.equal(JSON.stringify(detail).includes('share_url'), false, '不得下发完整分享链接字段');
        });

        await test('生命周期：以分享健康台账为准判定可用入口、隐藏入口与需要修复', async () => {
            const fixture = await createFixture(database, { masterKey: 'm3-lifecycle-share' });
            await insertBinding(database, fixture.masterId, {
                publishRevision: 2, appliedRevision: 2, state: 'active',
                readback: { downloadEnabled: true, visible: 'public' },
            });
            await insertReadyTarget(database, fixture.candidateId, fixture.assetSetId);
            // 一个入口正常、一个入口链接失效且已隐藏并需要重建。
            await database.query(
                `INSERT INTO resource_share_health_states
                    (share_key, share_scope, provider, candidate_id, edition_id, state, entry_hidden, rebuild_required)
                 VALUES ('dist:quark:ok', 'DISTRIBUTION', 'quark', $1, $2, 'HEALTHY', false, false),
                        ('dist:quark:bad', 'DISTRIBUTION', 'quark', $1, $2, 'EXPIRED', true, true)`,
                [fixture.candidateId, fixture.editionId],
            );

            const items = await listResourceLifecycle({}, database);
            const item = items.find(entry => entry.editionId === fixture.editionId);
            assert.ok(item, '列表必须给出该发行版本');
            assert.equal(item?.shareSummary.total, 2);
            assert.equal(item?.shareSummary.healthy, 1);
            assert.equal(item?.shareSummary.broken, 1);
            assert.equal(item?.shareSummary.hidden, 1, '入口隐藏必须来自健康台账');
            // 失效入口需要重建 → 归入「修复/下架/归档」，并带上失效与隐藏的原因码。
            assert.equal(item?.stage, 'REPAIR_TAKEDOWN_ARCHIVED');
            assert.ok(item?.reasonCodes.includes('REPAIR_REQUIRED'));
            assert.ok(item?.reasonCodes.includes('SHARE_BROKEN'));
            assert.ok(item?.reasonCodes.includes('ENTRY_HIDDEN'));
        });

        await test('追更：表约束拒绝非法枚举与非法结构', async () => {
            const fixture = await createFixture(database, { masterKey: 'm3-constraint-1' });
            await assert.rejects(
                () => database.query(
                    `INSERT INTO resource_edition_episode_updates (edition_id, master_id, update_kind, evidence_type, update_status)
                     VALUES ($1, $2, 'EPISODE_ADDED', 'GUESSED', 'completed')`,
                    [fixture.editionId, fixture.masterId],
                ),
                (error: unknown) => (error as { code?: string }).code === '23514',
                '非法证据枚举必须被 CHECK 拒绝',
            );
            await assert.rejects(
                () => database.query(
                    `INSERT INTO resource_edition_episode_updates (edition_id, master_id, update_kind, evidence_type, update_status)
                     VALUES ($1, $2, 'COMPLETION_DECLARED', 'SOURCE_RECORD', 'unknown_state')`,
                    [fixture.editionId, fixture.masterId],
                ),
                (error: unknown) => (error as { code?: string }).code === '23514',
                '非法更新状态必须被 CHECK 拒绝',
            );
            await assert.rejects(
                () => database.query(
                    `INSERT INTO resource_edition_source_coverage (edition_id, candidate_id, episodes) VALUES ($1, $2, '{"1": 1}')`,
                    [fixture.editionId, fixture.candidateId],
                ),
                (error: unknown) => (error as { code?: string }).code === '23514',
                '集集合必须是数组',
            );
            await assert.rejects(
                () => database.query(
                    `INSERT INTO resource_edition_tracking_config (scope_key, scope_type, stale_days) VALUES ('global', 'GLOBAL', 0)`,
                ),
                (error: unknown) => (error as { code?: string }).code === '23514',
                '断更天数必须为正数',
            );
            await assert.rejects(
                () => database.query(
                    `INSERT INTO resource_stale_episode_alerts (edition_id, master_id, threshold_days) VALUES ($1, $2, -1)`,
                    [fixture.editionId, fixture.masterId],
                ),
                (error: unknown) => (error as { code?: string }).code === '23514',
                '提醒阈值必须为正数',
            );
        });
    });
});
