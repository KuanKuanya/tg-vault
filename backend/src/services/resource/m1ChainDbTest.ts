import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Pool } from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import {
    cancelCollectionTask,
    claimCollectionTask,
    createCollectionTask,
    recoverExpiredCollectionTasks,
    runCollectionTaskWithItems,
} from './collectionScheduler.js';
import {
    DeliverySelectionError,
    readEditionDeliveryStatus,
    upsertDeliverySelection,
} from './deliverySelectionService.js';
import { backfillLegacyBaseline, readBackfillProgress } from './legacyBaselineService.js';
import { importLocalAssetBatch } from './localAssetImport.js';
import { bindCandidateToEdition, createMasterWithDefaultEdition } from './masterService.js';
import { runParseOnce } from './parseWorker.js';
import { claimParseJobs, failParseJob, readCursor, retryParseJob } from './rawRevisionService.js';
import { reviewResourceCandidate } from './resourceService.js';

/**
 * M1 真实链路集成验收（隔离 PostgreSQL 16）。
 *
 * 覆盖总方案 §5.2 统一采集管线的 8 个接管步骤：
 * 1 采集任务创建与调度；2 事务化收件；3 异步解析；4 候选晋升；
 * 5 主档管理；6 资产归属与资产指针；7 交付选择；8 存量转基线。
 *
 * 同时覆盖异常（租约失效、清单变化、解析失败）与恢复（重试解析任务、重新选版）。
 */

const payload = Buffer.from('m1 chain fixture content');
const payloadSha = createHash('sha256').update(payload).digest('hex');

function manualItems(externalKey: string, title: string, overrides: Record<string, unknown> = {}) {
    return [{
        externalKey,
        contentType: 'manual',
        title,
        body: `${title} 正文`,
        payload: {
            resources: [{
                title,
                description: `${title} 简介`,
                resourceType: '影视',
                category: '电影',
                tags: ['链路'],
                releaseYear: 2024,
                sources: [],
                confidence: 0.9,
                normalizedData: { sources: [] },
                ...overrides,
            }],
        },
        mediaRefs: [],
        sourceOrder: { sequence: 1 },
    }];
}

async function withChainFixture(operation: (database: Pool, uploadDir: string) => Promise<void>) {
    const temporary = await mkdtemp(join(tmpdir(), 'tgvault-m1-chain-'));
    const uploadDir = join(temporary, 'uploads');
    try {
        await mkdir(uploadDir);
        const path = join(uploadDir, 'stored.bin');
        await writeFile(path, payload);
        await withScratchDatabase(async database => {
            const file = await database.query(`INSERT INTO files (name, stored_name, type, size, path, mime_type)
                VALUES ('chain.txt', 'stored.bin', 'document', $1, $2, 'text/plain') RETURNING id`,
            [payload.length, path]);
            await operation(database, uploadDir);
            assert.ok(String(file.rows[0].id).length > 0, '夹具文件必须落库');
        });
    } finally {
        await rm(temporary, { recursive: true, force: true });
    }
}

test('M1 主链路：采集→异步解析→主档→资产指针→交付选择→存量迁移', async () => {
    if (!process.env.DATABASE_URL) return;
    await withChainFixture(async (database, uploadDir) => {
        const source = await database.query(`INSERT INTO resource_sources (kind, name) VALUES ('manual', 'M1 链路') RETURNING id`);
        const sourceId = String(source.rows[0].id);

        // ---------------------------------------------------------------- CHAIN-01 采集任务
        const created = await createCollectionTask(database, {
            sourceId,
            streamKey: 'default',
            taskKind: 'manual',
            idempotencyKey: 'chain-key-1',
            params: { items: manualItems('manual:chain-1', '链路示例') },
        });
        assert.equal(created.idempotent, false);
        assert.equal(created.task.state, 'queued');

        const replay = await createCollectionTask(database, {
            sourceId,
            streamKey: 'default',
            taskKind: 'manual',
            idempotencyKey: 'chain-key-1',
            params: { items: manualItems('manual:chain-1', '链路示例') },
        });
        assert.equal(replay.idempotent, true, '相同幂等键与相同参数必须返回原任务');
        assert.equal(replay.task.id, created.task.id);

        await test('CHAIN-01 采集任务被领取后完成收件：修订入库、解析任务入队、游标推进', async () => {
            const run = await runCollectionTaskWithItems(
                database,
                created.task.id,
                manualItems('manual:chain-1', '链路示例'),
                { messageId: 1 },
            );
            assert.equal(run.task.state, 'succeeded');
            assert.equal(run.ingest.revisionsCreated, 1);
            assert.equal(run.ingest.parseJobsEnqueued, 1);

            const cursor = await readCursor(database, sourceId, 'default');
            assert.equal(cursor?.cursorVersion, 1, '收件成功后游标版本必须加一');
            assert.deepEqual(cursor?.cursor, { messageId: 1 });

            const revisions = await database.query(
                `SELECT origin, revision FROM resource_raw_revisions WHERE source_id = $1::uuid`, [sourceId]);
            assert.equal(revisions.rows.length, 1);
            assert.equal(revisions.rows[0].origin, 'live');
            assert.equal(Number(revisions.rows[0].revision), 1);

            const heads = await database.query(
                `SELECT latest_revision, applied_revision FROM resource_raw_heads WHERE source_id = $1::uuid`, [sourceId]);
            assert.equal(Number(heads.rows[0].latest_revision), 1);
            assert.equal(Number(heads.rows[0].applied_revision), 0, '解析前应用水位不得提前推进');
        });

        // ---------------------------------------------------------------- CHAIN-02/03/04 异步解析与候选晋升
        let candidateId = '';
        let editionId = '';
        let assetSetId = '';
        let contentFingerprint = '';

        await test('CHAIN-02 解析任务被 Worker 领取并提交，候选在同一事务内晋升', async () => {
            const summary = await runParseOnce(database, { limit: 5 });
            assert.equal(summary.claimed, 1, JSON.stringify(summary.errors));
            assert.equal(summary.succeeded, 1, JSON.stringify(summary.errors));
            assert.equal(summary.createdCandidates.length, 1, JSON.stringify(summary.errors));

            const candidate = await database.query(
                `SELECT id, title, status, external_key, applied_raw_revision_id, applied_parse_generation, resource_type, category
                   FROM resource_candidates WHERE source_id = $1::uuid`, [sourceId]);
            assert.equal(candidate.rows.length, 1, '片段必须晋升为唯一候选');
            candidateId = String(candidate.rows[0].id);
            assert.equal(candidate.rows[0].external_key, 'manual:chain-1:0', '候选键按拆条序号派生');
            assert.equal(candidate.rows[0].title, '链路示例');
            assert.equal(candidate.rows[0].status, 'reviewing', '新候选必须进入待审核');
            assert.ok(candidate.rows[0].applied_raw_revision_id, '候选必须关联应用修订');

            const parts = await database.query(
                `SELECT candidate_id, mapping_state FROM resource_candidate_parts WHERE raw_revision_id = $1::uuid`,
                [candidate.rows[0].applied_raw_revision_id]);
            assert.equal(parts.rows.length, 1);
            assert.equal(parts.rows[0].mapping_state, 'created');
            assert.equal(parts.rows[0].candidate_id, candidateId);

            const heads = await database.query(
                `SELECT applied_revision, applied_parse_generation FROM resource_raw_heads WHERE source_id = $1::uuid`, [sourceId]);
            assert.equal(Number(heads.rows[0].applied_revision), 1, '提交后应用水位必须推进');
            assert.equal(Number(heads.rows[0].applied_parse_generation), 1);
        });

        await test('CHAIN-04 重复采集同一内容不产生新修订，也不重复建候选', async () => {
            const second = await createCollectionTask(database, {
                sourceId,
                streamKey: 'default',
                taskKind: 'manual',
                idempotencyKey: 'chain-key-2',
                params: { items: manualItems('manual:chain-1', '链路示例') },
            });
            const run = await runCollectionTaskWithItems(
                database, second.task.id, manualItems('manual:chain-1', '链路示例'), { messageId: 1 });
            assert.equal(run.ingest.unchanged, 1, '相同观察必须判定为未变化');
            assert.equal(run.ingest.revisionsCreated, 0);
            assert.equal(run.ingest.parseJobsEnqueued, 0);

            const candidates = await database.query(
                `SELECT count(*)::int AS count FROM resource_candidates WHERE source_id = $1::uuid`, [sourceId]);
            assert.equal(candidates.rows[0].count, 1, '不得重复建候选');
        });

        // ---------------------------------------------------------------- CHAIN-05 主档与绑定
        await test('CHAIN-05 候选可绑定到主档发行版本，绑定版本单调递增', async () => {
            const bundle = await createMasterWithDefaultEdition(database, {
                title: '链路示例',
                resourceType: '影视',
                category: '电影',
                releaseYear: 2024,
                candidateId,
                createdByType: 'manual',
                actor: 'web-admin',
            });
            assert.equal(bundle.editions.length, 1);
            assert.equal(bundle.editions[0].editionKey, 'default');
            assert.equal(bundle.master.version, 1);
            editionId = bundle.editions[0].id;

            const bound = await bindCandidateToEdition(database, {
                candidateId,
                editionId,
                masterId: bundle.master.id,
                bindingKind: 'PRIMARY',
                scopeKey: 'default',
                state: 'active',
                expectedMasterVersion: bundle.master.version,
                expectedEditionVersion: bundle.editions[0].version,
                actor: 'web-admin',
            });
            assert.equal(bound.binding.candidateId, candidateId);
            assert.equal(bound.masterVersion, 2);
            assert.equal(bound.editionVersion, 2);
        });

        // ---------------------------------------------------------------- CHAIN-06 资产归属与资产指针
        await test('CHAIN-06 导入资产后写发行版本归属并推进资产指针', async () => {
            // 资产导入的前置条件是候选已审核通过。
            await reviewResourceCandidate(candidateId, { status: 'approved' }, database);
            const file = await database.query(`SELECT id FROM files LIMIT 1`);
            const imported = await importLocalAssetBatch(
                { candidateId, files: [{ fileId: String(file.rows[0].id) }] },
                database,
                { uploadDir },
            );
            assetSetId = imported.assetSetId;
            contentFingerprint = imported.contentFingerprint;
            assert.equal(imported.editionId, editionId, '资产集必须挂到候选绑定的发行版本');

            const set = await database.query(
                `SELECT edition_id, status, is_current FROM resource_asset_sets WHERE id = $1::uuid`, [assetSetId]);
            assert.equal(set.rows[0].edition_id, editionId);
            assert.equal(set.rows[0].status, 'READY');
            assert.equal(set.rows[0].is_current, true);

            const head = await database.query(
                `SELECT asset_set_id, kind, version FROM resource_asset_heads WHERE edition_id = $1::uuid AND kind = 'ORIGINAL'`,
                [editionId]);
            assert.equal(head.rows.length, 1, '必须建立 ORIGINAL 资产指针');
            assert.equal(head.rows[0].asset_set_id, assetSetId);
            assert.equal(Number(head.rows[0].version), 1);
        });

        // ---------------------------------------------------------------- CHAIN-07 交付选择
        await test('CHAIN-07 交付选择写入后固定清单摘要，并给出交付就绪判定', async () => {
            const selection = await upsertDeliverySelection(database, {
                siteKey: 'default',
                editionId,
                assetSetId,
            });
            assert.equal(selection.manifestDigest, contentFingerprint);
            assert.equal(selection.version, 1);

            const ready = await readEditionDeliveryStatus(database, editionId);
            assert.ok(ready);
            assert.equal(ready.ready, true, '资产就绪、指针就绪且已选版时必须判定为交付就绪');
            assert.deepEqual(ready.blockers, []);
            assert.equal(ready.selections.length, 1);
            assert.equal(ready.heads.length, 1);
        });

        await test('CHAIN-07 异常：缺资产与缺选择的发行版本给出明确阻塞原因', async () => {
            const empty = await createMasterWithDefaultEdition(database, {
                title: '尚未交付的作品',
                resourceType: '影视',
                masterKey: 'chain-empty-master',
            });
            const status = await readEditionDeliveryStatus(database, empty.editions[0].id);
            assert.ok(status);
            assert.equal(status.ready, false);
            assert.ok(status.blockers.includes('ASSET_SET_NOT_READY'));
            assert.ok(status.blockers.includes('DELIVERY_SELECTION_MISSING'));
            assert.ok(status.blockers.includes('ASSET_HEAD_MISSING'));
        });

        await test('CHAIN-07 异常：清单变化与归属不符的交付选择被拒绝', async () => {
            await assert.rejects(
                () => upsertDeliverySelection(database, { siteKey: 'default', editionId, assetSetId, manifestDigest: 'sha256:deadbeef' }),
                (error: unknown) => error instanceof DeliverySelectionError && error.code === 'MANIFEST_MISMATCH',
            );
            const other = await database.query(`SELECT id FROM resource_editions LIMIT 1 OFFSET 1`);
            if (other.rows[0]) {
                await assert.rejects(
                    () => upsertDeliverySelection(database, { siteKey: 'default', editionId: String(other.rows[0].id), assetSetId }),
                    (error: unknown) => error instanceof DeliverySelectionError && error.code === 'ASSET_EDITION_MISMATCH',
                );
            }
            const selections = await database.query(
                `SELECT count(*)::int AS count FROM resource_delivery_selections WHERE site_key = 'default'`);
            assert.equal(selections.rows[0].count, 1, '被拒绝的写入不得留下交付选择');
        });

        // ---------------------------------------------------------------- 异常与恢复：解析失败与重试
        await test('异常与恢复：解析任务失败后可以重试并重新提交', async () => {
            const third = await createCollectionTask(database, {
                sourceId,
                streamKey: 'default',
                taskKind: 'manual',
                idempotencyKey: 'chain-key-3',
                params: { items: manualItems('manual:chain-2', '恢复示例') },
            });
            await runCollectionTaskWithItems(
                database, third.task.id, manualItems('manual:chain-2', '恢复示例'), { messageId: 2 });

            const claimed = await claimParseJobs(database, { limit: 5 });
            assert.equal(claimed.length, 1, '应领取到待解析任务');
            const job = claimed[0];
            const failed = await failParseJob(database, {
                jobId: job.id,
                leaseToken: job.leaseToken,
                executionGeneration: job.executionGeneration,
                errorCode: 'INJECTED_FAILURE',
                errorMessage: '注入的解析失败',
                maxAttempts: 5,
            });
            assert.equal(failed.state, 'failed');

            const retried = await retryParseJob(database, { jobId: job.id });
            assert.equal(retried.state, 'pending');

            const recovered = await runParseOnce(database, { limit: 5 });
            assert.equal(recovered.succeeded, 1, '重试后必须重新提交成功');
            const recoveredCandidate = await database.query(
                `SELECT title FROM resource_candidates WHERE source_id = $1::uuid AND external_key = 'manual:chain-2:0'`, [sourceId]);
            assert.equal(recoveredCandidate.rows.length, 1, '恢复后候选必须落库');
        });

        await test('异常与恢复：退避耗尽转 dead 的解析任务在环境修复后仍可人工重试', async () => {
            const deadTask = await createCollectionTask(database, {
                sourceId,
                streamKey: 'default',
                taskKind: 'manual',
                idempotencyKey: 'chain-key-6',
                params: { items: manualItems('manual:chain-dead', '死信示例') },
            });
            await runCollectionTaskWithItems(
                database, deadTask.task.id, manualItems('manual:chain-dead', '死信示例'), { messageId: 6 });

            const claimed = await claimParseJobs(database, { limit: 5 });
            assert.equal(claimed.length, 1, '应领取到待解析任务');
            const job = claimed[0];
            const dead = await failParseJob(database, {
                jobId: job.id,
                leaseToken: job.leaseToken,
                executionGeneration: job.executionGeneration,
                errorCode: 'INJECTED_DEAD',
                errorMessage: '注入的不可恢复失败',
                maxAttempts: 1,
            });
            assert.equal(dead.state, 'dead', '尝试次数用尽必须转入 dead');

            const retried = await retryParseJob(database, { jobId: job.id });
            assert.equal(retried.state, 'pending', '契约 §5 要求 dead 任务在环境修复后可人工重试');

            const reset = await database.query(
                `SELECT state, attempts FROM resource_parse_jobs WHERE id = $1::uuid`, [job.id]);
            assert.equal(reset.rows[0].state, 'pending');
            assert.equal(Number(reset.rows[0].attempts), 0, '人工重试必须重置尝试预算');

            const recovered = await runParseOnce(database, { limit: 5 });
            assert.equal(recovered.succeeded, 1, JSON.stringify(recovered.errors));
            const candidate = await database.query(
                `SELECT id FROM resource_candidates WHERE source_id = $1::uuid AND external_key = 'manual:chain-dead:0'`, [sourceId]);
            assert.equal(candidate.rows.length, 1, '重试后候选必须落库');
        });

        await test('异常与恢复：采集租约过期后任务可被回收并重新领取', async () => {
            const stale = await createCollectionTask(database, {
                sourceId,
                streamKey: 'default',
                taskKind: 'manual',
                idempotencyKey: 'chain-key-4',
                params: { items: manualItems('manual:chain-3', '租约示例') },
            });
            const claimed = await claimCollectionTask(database, stale.task.id);
            assert.ok(claimed?.leaseToken);
            await database.query(
                `UPDATE resource_collection_tasks SET lease_expires_at = now() - interval '1 minute' WHERE id = $1::uuid`,
                [stale.task.id]);
            const recovered = await recoverExpiredCollectionTasks(database);
            assert.ok(recovered >= 1, '过期租约必须被回收');
            const requeued = await database.query(
                `SELECT state, lease_token FROM resource_collection_tasks WHERE id = $1::uuid`, [stale.task.id]);
            assert.equal(requeued.rows[0].state, 'queued');
            assert.equal(requeued.rows[0].lease_token, null);

            await cancelCollectionTask(database, stale.task.id);
            const cancelled = await database.query(
                `SELECT state FROM resource_collection_tasks WHERE id = $1::uuid`, [stale.task.id]);
            assert.equal(cancelled.rows[0].state, 'cancelled');
        });

        // ---------------------------------------------------------------- CHAIN-08 存量转基线
        await test('CHAIN-08 存量候选转基线：建立基线修订、映射与主档绑定，重复执行不重复写入', async () => {
            const legacy = await database.query(
                `INSERT INTO resource_candidates (source_id, external_key, title, resource_type, status)
                 VALUES ($1, 'telegram:peer:900:0', '存量作品', '影视', 'approved') RETURNING id`, [sourceId]);
            const legacyId = String(legacy.rows[0].id);
            const raw = await database.query(
                `INSERT INTO resource_raw_contents (source_id, external_key, content_type, title, body, payload)
                 VALUES ($1, 'telegram:peer:900:0', 'telegram_message', '存量作品', '存量正文', $2::jsonb) RETURNING id`,
                [sourceId, JSON.stringify({ telegram: { messageId: 900 } })]);
            await database.query(`UPDATE resource_candidates SET raw_content_id = $2::uuid WHERE id = $1::uuid`,
                [legacyId, raw.rows[0].id]);

            const before = await readBackfillProgress(database);
            assert.ok(before.pending >= 1, '存量候选应处于待转基线状态');

            const dry = await backfillLegacyBaseline(database, { dryRun: true, actor: 'web-admin' });
            assert.equal(dry.dryRun, true);
            assert.equal(dry.baselineCreated, 0, '预演不得写入数据库');
            assert.ok(dry.planned >= 1, '预演必须给出预计处理数量');

            const summary = await backfillLegacyBaseline(database, { dryRun: false, actor: 'web-admin' });
            assert.ok(summary.baselineCreated >= 1, JSON.stringify(summary.errors));
            assert.ok(summary.mastersCreated >= 1, JSON.stringify(summary.errors));
            assert.ok(summary.bindingsCreated >= 1, JSON.stringify(summary.errors));
            assert.deepEqual(summary.errors, []);

            const revision = await database.query(
                `SELECT origin, revision FROM resource_raw_revisions
                  WHERE source_id = $1::uuid AND external_key = 'telegram:peer:900:0'`, [sourceId]);
            assert.equal(revision.rows.length, 1);
            assert.equal(revision.rows[0].origin, 'legacy_baseline');
            assert.equal(Number(revision.rows[0].revision), 1);

            const parts = await database.query(
                `SELECT candidate_id, mapping_state FROM resource_candidate_parts
                  WHERE raw_revision_id = (SELECT id FROM resource_raw_revisions
                    WHERE source_id = $1::uuid AND external_key = 'telegram:peer:900:0')`, [sourceId]);
            assert.equal(parts.rows.length, 1);
            assert.equal(parts.rows[0].candidate_id, legacyId);
            assert.equal(parts.rows[0].mapping_state, 'confirmed');

            const master = await database.query(
                `SELECT master_key FROM resource_masters WHERE master_key = $1`, [`legacy-candidate-${legacyId}`]);
            assert.equal(master.rows.length, 1, '存量候选必须获得基线主档');
            const binding = await database.query(
                `SELECT edition_id, state FROM resource_master_bindings WHERE candidate_id = $1::uuid`, [legacyId]);
            assert.equal(binding.rows.length, 1);
            assert.equal(binding.rows[0].state, 'active');

            const again = await backfillLegacyBaseline(database, { dryRun: false, actor: 'web-admin' });
            assert.equal(again.baselineCreated, 0, '重复执行不得重复建基线修订');
            const revisions = await database.query(
                `SELECT count(*)::int AS count FROM resource_raw_revisions
                  WHERE source_id = $1::uuid AND external_key = 'telegram:peer:900:0'`, [sourceId]);
            assert.equal(revisions.rows[0].count, 1);
            const mappings = await database.query(
                `SELECT count(*)::int AS count FROM resource_candidate_parts
                  WHERE source_id = $1::uuid AND external_key = 'telegram:peer:900:0'`, [sourceId]);
            assert.equal(mappings.rows[0].count, 1, '重复执行不得重复建映射');
        });

        await test('CHAIN-08 转基线后存量候选的审核状态与业务字段不被改写', async () => {
            const candidate = await database.query(
                `SELECT status, title, resource_type FROM resource_candidates
                  WHERE source_id = $1::uuid AND external_key = 'telegram:peer:900:0'`, [sourceId]);
            assert.equal(candidate.rows[0].status, 'approved', '转基线不得重置审核状态');
            assert.equal(candidate.rows[0].title, '存量作品');
            assert.equal(candidate.rows[0].resource_type, '影视');
        });

        // ---------------------------------------------------------------- CHAIN-09 数据库字段范围守卫
        await test('CHAIN-09 越界的年份与置信度不得打挂解析任务：按缺失写库并保留候选', async () => {
            const overflow = manualItems('manual:chain-overflow', '越界字段', {
                releaseYear: 99_999_999_999,
                confidence: 99_999,
            });
            const task = await createCollectionTask(database, {
                sourceId,
                streamKey: 'default',
                taskKind: 'manual',
                idempotencyKey: 'chain-key-5',
                params: { items: overflow },
            });
            const run = await runCollectionTaskWithItems(database, task.task.id, overflow, { messageId: 5 });
            assert.equal(run.task.state, 'succeeded', '收件阶段不得因为越界字段失败');

            const summary = await runParseOnce(database, { limit: 5 });
            assert.equal(summary.failed, 0, `解析不得失败：${JSON.stringify(summary.errors)}`);
            assert.equal(summary.succeeded, 1, JSON.stringify(summary.errors));

            const candidate = await database.query(
                `SELECT release_year, confidence FROM resource_candidates
                  WHERE source_id = $1::uuid AND external_key = 'manual:chain-overflow:0'`, [sourceId]);
            assert.equal(candidate.rows.length, 1, '越界字段不得让候选丢失');
            assert.equal(candidate.rows[0].release_year, null, '越界年份按缺失写库');
            assert.equal(candidate.rows[0].confidence, null, '越界置信度按缺失写库');

            const jobs = await database.query(
                `SELECT state, last_error_code FROM resource_parse_jobs
                  WHERE source_id = $1::uuid AND external_key = 'manual:chain-overflow'`, [sourceId]);
            assert.equal(jobs.rows[0].state, 'succeeded');
            assert.equal(jobs.rows[0].last_error_code, null);
        });
    });
});
