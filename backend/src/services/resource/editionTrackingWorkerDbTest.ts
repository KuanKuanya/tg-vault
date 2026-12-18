import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Pool } from 'pg';
import { withScratchDatabaseVersions } from '../../db/scratchDatabase.js';
import { EditionServiceError, updateEditionProgress, type EpisodeRef } from './editionService.js';
import { bindCandidateToEdition, createMasterWithDefaultEdition } from './masterService.js';
import { runEditionTrackingCycle } from './editionTrackingWorker.js';

/**
 * M3 追更事实链与断更巡检 worker 的数据库集成验收（隔离 PostgreSQL 16）。
 *
 * 覆盖：
 * - `updateEditionProgress` 改走 `recordEpisodeUpdate`：事件落库、发行版本版本号 +1、
 *   返回结构 `EditionProgress` 不变、集数列结构化形状不被压平；
 * - 乐观并发不一致仍抛 409 且不写任何数据；
 * - 上游触发点幂等：同一候选同一集数集合重复绑定只产生一条追更事件；
 * - 断更巡检登记 `EDITION_TRACKING` 运维事件，重复巡检命中 fingerprint 更新原事件。
 */

// 追更台账来自 2026121608，运维事件台账来自 2026121610。
const MIGRATIONS = ['2026121608', '2026121610'] as const;

const SHA = 'a'.repeat(64);

interface Fixture {
    sourceId: string;
    candidateId: string;
    masterId: string;
    editionId: string;
    editionVersion: number;
    masterVersion: number;
}

async function createFixture(database: Pool, options: {
    episodes?: unknown[];
    updateStatus?: string;
    lastEpisodeAt?: string | null;
} = {}): Promise<Fixture> {
    const source = await database.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', 'M3 追更接线') RETURNING id`);
    const sourceId = String(source.rows[0].id);
    const candidate = await database.query(
        `INSERT INTO resource_candidates (source_id, external_key, title, resource_type, status, normalized_data)
         VALUES ($1, $2, '三体', 'video', 'approved', $3::jsonb) RETURNING id`,
        [sourceId, `candidate-${randomUUID()}`, JSON.stringify({ episodes: [1, 2, 3] })]);
    const candidateId = String(candidate.rows[0].id);
    const master = await database.query(
        `INSERT INTO resource_masters (master_key, title, normalized_title, resource_type)
         VALUES ($1, '三体', '三体', 'video') RETURNING id, version`,
        [`master-${randomUUID()}`]);
    const masterId = String(master.rows[0].id);
    const masterVersion = Number(master.rows[0].version);
    const edition = await database.query(
        `INSERT INTO resource_editions (master_id, edition_key, label, update_status, episodes, missing_episodes, last_episode_at)
         VALUES ($1, 'default', '默认版本', $2, $3::jsonb, '[]'::jsonb, $4) RETURNING id, version`,
        [masterId, options.updateStatus ?? 'ongoing', JSON.stringify(options.episodes ?? []),
            options.lastEpisodeAt ?? null]);
    const editionId = String(edition.rows[0].id);
    const editionVersion = Number(edition.rows[0].version);
    return { sourceId, candidateId, masterId, editionId, editionVersion, masterVersion };
}

async function countUpdates(database: Pool, editionId: string): Promise<number> {
    const result = await database.query(
        `SELECT count(*)::int AS count FROM resource_edition_episode_updates WHERE edition_id = $1`, [editionId]);
    return Number(result.rows[0].count);
}

test('M3 追更事实链与断更巡检 worker：数据库集成验收', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabaseVersions(MIGRATIONS, async database => {
        await test('发行版本进度变更走追更事实链：事件落库、版本递增、返回结构不变', async () => {
            const fixture = await createFixture(database, {
                episodes: [{ key: '1', index: 1, label: '第一集' }, { key: '2', index: 2, label: '第二集' }],
            });
            const progress = await updateEditionProgress(database, {
                editionId: fixture.editionId,
                expectedVersion: fixture.editionVersion,
                episodeCount: 3,
                latestEpisode: 3,
                episodes: [
                    { key: '1', index: 1, label: '第一集' },
                    { key: '2', index: 2, label: '第二集' },
                    { key: '3', index: 3, label: null },
                ],
                missingEpisodes: [],
                actor: 'web-admin',
                reason: '来源新增第三集',
            });

            assert.equal(await countUpdates(database, fixture.editionId), 1, '必须写一条追更事件');
            const update = await database.query(
                `SELECT update_kind, evidence_type, episode_count, latest_episode FROM resource_edition_episode_updates
                 WHERE edition_id = $1`, [fixture.editionId]);
            assert.equal(update.rows[0].update_kind, 'EPISODE_ADDED');
            assert.equal(update.rows[0].evidence_type, 'SOURCE_RECORD');
            assert.equal(update.rows[0].episode_count, 3);
            assert.equal(update.rows[0].latest_episode, 3);

            const edition = await database.query(
                `SELECT version, episodes FROM resource_editions WHERE id = $1`, [fixture.editionId]);
            assert.equal(Number(edition.rows[0].version), fixture.editionVersion + 1, '发行版本版本号必须 +1');

            // 返回结构保持不变：episodes 仍是 EpisodeRef[]。
            assert.equal(progress.editionId, fixture.editionId);
            assert.equal(progress.masterId, fixture.masterId);
            assert.equal(progress.editionKey, 'default');
            assert.equal(progress.version, fixture.editionVersion + 1);
            assert.equal(progress.updateStatus, 'ongoing');
            assert.equal(progress.episodeCount, 3);
            assert.equal(progress.latestEpisode, 3);
            assert.deepEqual(progress.missingEpisodes, []);
            assert.equal(progress.masterVersion, fixture.masterVersion + 1, '主档版本必须同步递增');
            const refs: EpisodeRef[] = progress.episodes;
            assert.equal(refs.length, 3);
            assert.deepEqual(refs.map(ref => ref.key), ['1', '2', '3']);
            assert.equal(refs[0].label, '第一集', 'M1 的结构化展示名必须保留');
            assert.equal(refs[2].label, null, '新集没有来源展示名时为 null');
        });

        await test('集数列保留结构化形状，数字数组形状同样可读', async () => {
            const structured = await createFixture(database, {
                episodes: [{ key: '1', index: 1, label: '第一集' }],
            });
            await updateEditionProgress(database, {
                editionId: structured.editionId,
                expectedVersion: structured.editionVersion,
                episodes: [{ key: '1', index: 1, label: '第一集' }, { key: '2', index: 2, label: null }],
            });
            const row = await database.query(`SELECT episodes FROM resource_editions WHERE id = $1`, [structured.editionId]);
            const written = row.rows[0].episodes as Array<{ key: string; index: number; label: string | null }>;
            assert.equal(Array.isArray(written), true);
            assert.equal(typeof written[0], 'object', '结构化形状不得被压平成数字数组');
            assert.equal(written[0].key, '1');
            assert.equal(written[0].label, '第一集');
            assert.equal(written[1].label, null);

            const numeric = await createFixture(database, { episodes: [1, 2] });
            const progress = await updateEditionProgress(database, {
                editionId: numeric.editionId,
                expectedVersion: numeric.editionVersion,
                episodes: [1, 2, 3],
            });
            const numericRow = await database.query(`SELECT episodes FROM resource_editions WHERE id = $1`, [numeric.editionId]);
            assert.deepEqual(numericRow.rows[0].episodes, [1, 2, 3], '数字数组形状原样保留');
            assert.deepEqual(progress.episodes.map(ref => ref.key), ['1', '2', '3']);
        });

        await test('状态变更按事件语义映射：状态变化必须有证据', async () => {
            const fixture = await createFixture(database);
            const cases: Array<{ status: string; kind: string; evidence: string }> = [
                { status: 'paused', kind: 'PAUSED', evidence: 'MANUAL_CONFIRMATION' },
                { status: 'completed', kind: 'COMPLETION_DECLARED', evidence: 'MANUAL_CONFIRMATION' },
                { status: 'stale', kind: 'MANUAL_CORRECTION', evidence: 'MANUAL_CONFIRMATION' },
                { status: 'ongoing', kind: 'RESUMED', evidence: 'MANUAL_CONFIRMATION' },
            ];
            let version = fixture.editionVersion;
            for (const item of cases) {
                const progress = await updateEditionProgress(database, {
                    editionId: fixture.editionId,
                    expectedVersion: version,
                    updateStatus: item.status as 'paused' | 'completed' | 'stale' | 'ongoing',
                    actor: 'web-admin',
                    reason: `标记为 ${item.status}`,
                });
                assert.equal(progress.updateStatus, item.status, '状态必须落库');
                version = progress.version;
                const update = await database.query(
                    `SELECT update_kind, evidence_type, update_status FROM resource_edition_episode_updates
                     WHERE edition_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`, [fixture.editionId]);
                assert.equal(update.rows[0].update_kind, item.kind, `状态 ${item.status} 的事件类型`);
                assert.equal(update.rows[0].evidence_type, item.evidence, `状态 ${item.status} 的证据类型`);
                assert.equal(update.rows[0].update_status, item.status);
            }
            assert.equal(await countUpdates(database, fixture.editionId), cases.length, '每次状态变更都留一条事实');
        });

        await test('乐观并发不一致仍抛 409 且不写任何数据', async () => {
            const fixture = await createFixture(database, { episodes: [1] });
            await assert.rejects(
                () => updateEditionProgress(database, {
                    editionId: fixture.editionId,
                    expectedVersion: fixture.editionVersion + 5,
                    episodes: [1, 2],
                }),
                (error: unknown) => error instanceof EditionServiceError
                    && error.statusCode === 409
                    && error.code === 'EDITION_VERSION_CONFLICT',
            );
            assert.equal(await countUpdates(database, fixture.editionId), 0, '冲突时不得写追更事件');
            const edition = await database.query(`SELECT version FROM resource_editions WHERE id = $1`, [fixture.editionId]);
            assert.equal(Number(edition.rows[0].version), fixture.editionVersion, '冲突时不得递增版本号');
        });

        await test('上游触发点幂等：同一候选同一集数集合重复绑定只产生一条事件', async () => {
            const fixture = await createFixture(database);
            const bound = await bindCandidateToEdition(database, {
                candidateId: fixture.candidateId,
                editionId: fixture.editionId,
                masterId: fixture.masterId,
                bindingKind: 'PRIMARY',
                state: 'active',
                expectedMasterVersion: fixture.masterVersion,
                expectedEditionVersion: fixture.editionVersion,
                actor: 'web-admin',
            });
            assert.equal(bound.binding.state, 'active');
            assert.equal(await countUpdates(database, fixture.editionId), 1, '首次绑定必须产生一条追更事件');
            const update = await database.query(
                `SELECT update_kind, evidence_type, candidate_id FROM resource_edition_episode_updates
                 WHERE edition_id = $1`, [fixture.editionId]);
            assert.equal(update.rows[0].update_kind, 'EPISODE_ADDED');
            assert.equal(update.rows[0].evidence_type, 'SOURCE_RECORD');
            assert.equal(update.rows[0].candidate_id, fixture.candidateId);

            const current = await database.query(
                `SELECT version AS master_version FROM resource_masters WHERE id = $1`, [fixture.masterId]);
            const edition = await database.query(`SELECT version FROM resource_editions WHERE id = $1`, [fixture.editionId]);
            await bindCandidateToEdition(database, {
                candidateId: fixture.candidateId,
                editionId: fixture.editionId,
                masterId: fixture.masterId,
                bindingKind: 'PRIMARY',
                state: 'active',
                expectedMasterVersion: Number(current.rows[0].master_version),
                expectedEditionVersion: Number(edition.rows[0].version),
                actor: 'web-admin',
            });
            assert.equal(await countUpdates(database, fixture.editionId), 1, '重复绑定不得产生重复事件');
        });

        await test('断更巡检登记 EDITION_TRACKING 事件，重复巡检更新原事件', async () => {
            const fixture = await createFixture(database, {
                updateStatus: 'ongoing',
                lastEpisodeAt: new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString(),
            });
            const cycle = await runEditionTrackingCycle(database, { staleDays: 30 });
            assert.ok(cycle.checked >= 1, '巡检必须扫描连载中的发行版本');
            assert.equal(cycle.stale, 1, '只有超过阈值的发行版本判定为断更');
            assert.equal(cycle.incidents, 1);

            const incidents = await database.query(
                `SELECT id, stage, category, reason_code, occurrences, state FROM resource_operation_incidents
                 WHERE stage = 'EDITION_TRACKING'`);
            assert.equal(incidents.rowCount, 1, '必须登记一条断更事件');
            assert.equal(incidents.rows[0].category, 'STALE_UPDATE');
            assert.equal(incidents.rows[0].reason_code, 'EDITION_STALE');
            assert.equal(incidents.rows[0].state, 'open');

            const members = await database.query(
                `SELECT scope_type, scope_id, scope_ref FROM resource_operation_incident_members WHERE incident_id = $1`,
                [incidents.rows[0].id]);
            assert.equal(members.rowCount, 1);
            assert.equal(members.rows[0].scope_type, 'edition', '断更核验器按 scopeType=edition 取成员');
            assert.equal(members.rows[0].scope_id, fixture.editionId);
            assert.equal(members.rows[0].scope_ref, fixture.editionId);

            // 再次巡检：发行版本已转 stale，不再重复开事件。
            const again = await runEditionTrackingCycle(database, { staleDays: 30 });
            assert.equal(again.stale, 0);
            const after = await database.query(
                `SELECT count(*)::int AS count FROM resource_operation_incidents WHERE stage = 'EDITION_TRACKING'`);
            assert.equal(after.rows[0].count, 1, '不得重复开新事件');

            // 状态被回退成连载中时再次巡检：fingerprint 命中未关闭周期 → 更新原事件。
            await database.query(`UPDATE resource_editions SET update_status = 'ongoing' WHERE id = $1`, [fixture.editionId]);
            const third = await runEditionTrackingCycle(database, { staleDays: 30 });
            assert.equal(third.stale, 1);
            const updated = await database.query(
                `SELECT count(*)::int AS count, max(occurrences)::int AS occurrences FROM resource_operation_incidents
                 WHERE stage = 'EDITION_TRACKING'`);
            assert.equal(updated.rows[0].count, 1, '同一根因只保留一条事件');
            assert.equal(updated.rows[0].occurrences, 2, '同一根因重复发现只更新原事件');
        });

        await test('断更巡检不写凭据与分享链接', async () => {
            const fixture = await createFixture(database, {
                updateStatus: 'ongoing',
                lastEpisodeAt: new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString(),
            });
            await runEditionTrackingCycle(database, { staleDays: 30 });
            const incidents = await database.query(
                `SELECT title, reason_detail, impact_summary FROM resource_operation_incidents WHERE stage = 'EDITION_TRACKING'`);
            const dumped = JSON.stringify(incidents.rows);
            assert.equal(dumped.includes('https://'), false, '事件里不得出现分享链接');
            assert.equal(dumped.includes('extractionCode'), false, '事件里不得出现提取码');
            assert.equal(dumped.includes(fixture.editionId), false, '事件标题里不得带内部标识以外的敏感内容');
        });
    });
});
