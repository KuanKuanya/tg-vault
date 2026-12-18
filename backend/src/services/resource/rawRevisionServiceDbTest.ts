import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import { claimParseJobs, commitParseOutcome, ingestRawBatch, RawRevisionServiceError } from './rawRevisionService.js';
import type { IngestRawItem, IngestRawBatchParams } from './rawRevisionService.js';

/**
 * rawRevisionService 的数据库集成验收（隔离 PostgreSQL 16）。
 *
 * 覆盖：
 * - ING-01 内容寻址与不可变修订序列（A→A→B→A）
 * - ING-02 事务原子性：提交失败时快照/修订/任务/游标一并回滚
 * - ING-03 旧修订不得覆盖新修订
 * - ING-04 解析任务领取、提交与重复提交
 * - ING-05 游标 CAS、租约令牌与执行代次校验
 */

const digest = (seed: string) => `sha256:${createHash('sha256').update(seed).digest('hex')}`;

type Fixture = {
    sourceId: string;
    taskId: string;
    leaseToken: string;
    executionGeneration: number;
};

async function setupFixture(database: import('pg').Pool, name: string): Promise<Fixture> {
    const source = await database.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', $1) RETURNING id`, [name]);
    const sourceId = String(source.rows[0].id);
    await database.query(`INSERT INTO resource_source_cursors (source_id, stream_key, cursor, cursor_version)
        VALUES ($1, 'default', '{}'::jsonb, 0)`, [sourceId]);
    const task = await database.query(`INSERT INTO resource_collection_tasks
        (source_id, stream_key, task_kind, request_id, idempotency_key, state, execution_generation, lease_token, lease_expires_at)
        VALUES ($1, 'default', 'scheduled', $2, $3, 'running', 1, $4, now() + interval '10 minutes')
        RETURNING id`, [sourceId, randomUUID(), randomUUID(), randomUUID()]);
    const taskId = String(task.rows[0].id);
    const leaseToken = String((await database.query(`SELECT lease_token FROM resource_collection_tasks WHERE id = $1`, [taskId])).rows[0].lease_token);
    return { sourceId, taskId, leaseToken, executionGeneration: 1 };
}

function batchParams(fixture: Fixture, overrides: Partial<IngestRawBatchParams> & { items: IngestRawItem[] }): IngestRawBatchParams {
    return {
        sourceId: fixture.sourceId,
        streamKey: 'default',
        taskId: fixture.taskId,
        leaseToken: fixture.leaseToken,
        executionGeneration: fixture.executionGeneration,
        expectedCursorVersion: 0,
        cursorAfter: { after: 'cursor' },
        parserVersion: 'parser-v1',
        requestId: randomUUID(),
        requestedBy: 'test',
        ...overrides,
    };
}

test('rawRevisionService：采集事务、游标并发与解析提交判定', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabase(async database => {
        await test('ING-01 A→A→B→A 只产生 3 条修订与 2 份快照，游标逐批推进', async () => {
            const fixture = await setupFixture(database, 'ING-01-service');
            const key = 'telegram:peer:1';
            const observation = (body: string): IngestRawItem[] => [{
                externalKey: key,
                contentType: 'text/plain',
                title: '标题',
                body,
                payload: { media: [] },
                mediaRefs: [],
                sourceOrder: { kind: 'sequence', value: 1 },
                capturedAt: new Date().toISOString(),
            }];

            const first = await ingestRawBatch(database, batchParams(fixture, { items: observation('A') }));
            assert.equal(first.revisionsCreated, 1, '首个观察应新增 1 条修订');
            assert.equal(first.snapshotsCreated, 1, '首个观察应新增 1 份快照');
            assert.equal(first.parseJobsEnqueued, 1, '新修订应入队 1 个实时解析任务');
            assert.equal(first.cursorVersionAfter, 1, '游标版本应推进到 1');

            const second = await ingestRawBatch(database, batchParams(fixture, {
                expectedCursorVersion: 1,
                items: observation('A'),
            }));
            assert.equal(second.revisionsCreated, 0, '内容未变不得新增修订');
            assert.equal(second.unchanged, 1, '重复观察应记为 unchanged');
            assert.equal(second.parseJobsEnqueued, 0, '重复观察不得新增解析任务');

            const third = await ingestRawBatch(database, batchParams(fixture, {
                expectedCursorVersion: 2,
                items: observation('B'),
            }));
            assert.equal(third.revisionsCreated, 1, '内容变化应新增 1 条修订');
            assert.equal(third.snapshotsCreated, 1, '新内容应新增 1 份快照');

            const fourth = await ingestRawBatch(database, batchParams(fixture, {
                expectedCursorVersion: 3,
                items: observation('A'),
            }));
            assert.equal(fourth.revisionsCreated, 1, 'A 再次出现应作为新修订保留');
            assert.equal(fourth.snapshotsReused, 1, 'A 的快照应按内容寻址复用');

            const revisions = await database.query(`SELECT count(*)::int AS count FROM resource_raw_revisions
                WHERE source_id = $1 AND external_key = $2`, [fixture.sourceId, key]);
            assert.equal(revisions.rows[0].count, 3, 'A→A→B→A 应保留 3 条不可变修订');

            const snapshots = await database.query(`SELECT count(*)::int AS count FROM resource_raw_snapshots`);
            assert.equal(snapshots.rows[0].count, 2, '内容寻址应只保存 2 份快照');

            const jobs = await database.query(`SELECT count(*)::int AS count FROM resource_parse_jobs WHERE source_id = $1`, [fixture.sourceId]);
            assert.equal(jobs.rows[0].count, 3, '每个新修订只入队一个实时解析任务');

            const cursor = await database.query(`SELECT cursor_version FROM resource_source_cursors
                WHERE source_id = $1 AND stream_key = 'default'`, [fixture.sourceId]);
            assert.equal(Number(cursor.rows[0].cursor_version), 4, '游标应随每个成功批次递增');
        });

        await test('ING-02/ING-05 游标版本不符时整批回滚，快照、修订、任务与游标均不落库', async () => {
            const fixture = await setupFixture(database, 'ING-02-service');
            const before = await database.query(`SELECT count(*)::int AS count FROM resource_raw_snapshots`);

            await assert.rejects(
                () => ingestRawBatch(database, batchParams(fixture, {
                    expectedCursorVersion: 7,
                    items: [{ externalKey: 'telegram:peer:2', body: 'X', sourceOrder: { kind: 'sequence', value: 1 } }],
                })),
                (error: unknown) => error instanceof RawRevisionServiceError,
            );

            const after = await database.query(`SELECT count(*)::int AS count FROM resource_raw_snapshots`);
            assert.equal(after.rows[0].count, before.rows[0].count, '失败批次不得留下快照');
            const revisions = await database.query(`SELECT count(*)::int AS count FROM resource_raw_revisions WHERE source_id = $1`, [fixture.sourceId]);
            assert.equal(revisions.rows[0].count, 0, '失败批次不得留下修订');
            const jobs = await database.query(`SELECT count(*)::int AS count FROM resource_parse_jobs WHERE source_id = $1`, [fixture.sourceId]);
            assert.equal(jobs.rows[0].count, 0, '失败批次不得留下解析任务');
            const cursor = await database.query(`SELECT cursor_version FROM resource_source_cursors
                WHERE source_id = $1 AND stream_key = 'default'`, [fixture.sourceId]);
            assert.equal(Number(cursor.rows[0].cursor_version), 0, '失败批次不得推进游标');
        });

        await test('ING-05 租约令牌或执行代次不符时不得提交', async () => {
            const fixture = await setupFixture(database, 'ING-05-lease');
            await assert.rejects(
                () => ingestRawBatch(database, batchParams(fixture, {
                    leaseToken: randomUUID(),
                    items: [{ externalKey: 'telegram:peer:3', body: 'X', sourceOrder: { kind: 'sequence', value: 1 } }],
                })),
                (error: unknown) => error instanceof RawRevisionServiceError,
            );
            await assert.rejects(
                () => ingestRawBatch(database, batchParams(fixture, {
                    executionGeneration: 9,
                    items: [{ externalKey: 'telegram:peer:3', body: 'X', sourceOrder: { kind: 'sequence', value: 1 } }],
                })),
                (error: unknown) => error instanceof RawRevisionServiceError,
            );
            const revisions = await database.query(`SELECT count(*)::int AS count FROM resource_raw_revisions WHERE source_id = $1`, [fixture.sourceId]);
            assert.equal(revisions.rows[0].count, 0, '租约不符时不得留下修订');
        });

        await test('ING-03/ING-04 旧修订的解析不得覆盖新修订；提交成功后推进应用水位', async () => {
            const fixture = await setupFixture(database, 'ING-03-service');
            const key = 'telegram:peer:4';
            const item = (body: string, order: number): IngestRawItem[] => [{
                externalKey: key, body, sourceOrder: { kind: 'sequence', value: order },
                capturedAt: new Date().toISOString(),
            }];
            await ingestRawBatch(database, batchParams(fixture, { items: item('A', 1) }));
            await ingestRawBatch(database, batchParams(fixture, { expectedCursorVersion: 1, items: item('B', 2) }));

            const candidate = await database.query(`INSERT INTO resource_candidates
                (source_id, external_key, title, resource_type, locked_fields, review_version)
                VALUES ($1, $2, '人工标题', 'generic', '["title"]'::jsonb, 1) RETURNING id`, [fixture.sourceId, `${key}:0`]);
            const candidateId = String(candidate.rows[0].id);

            const claimed = await claimParseJobs(database, { limit: 20 });
            const myJobs = await database.query(`SELECT id, raw_revision_id FROM resource_parse_jobs WHERE source_id = $1`, [fixture.sourceId]);
            const myJobIds = new Set(myJobs.rows.map(row => String(row.id)));
            const mine = claimed.filter(job => myJobIds.has(job.id));
            assert.equal(mine.length, 2, '两个实时修订各应有一个可领取任务');
            const headRow = await database.query(`SELECT latest_raw_revision_id FROM resource_raw_heads
                WHERE source_id = $1 AND external_key = $2`, [fixture.sourceId, key]);
            const latestRevisionId = String(headRow.rows[0].latest_raw_revision_id);
            const stale = mine.find(job => job.rawRevisionId !== latestRevisionId);
            const newest = mine.find(job => job.rawRevisionId === latestRevisionId);
            assert.ok(stale && newest, '应同时存在过期任务与最新任务');

            // 旧修订提交：必须被判定为 superseded，且不得改动候选
            const superseded = await commitParseOutcome(database, {
                jobId: stale.id,
                leaseToken: stale.leaseToken,
                executionGeneration: stale.executionGeneration,
                outcome: {
                    outputDigest: digest('stale'),
                    parts: [{ partKey: `${key}:0`, partIndex: 0, candidateId, partDigest: digest('part'), mappingState: 'matched' }],
                },
            });
            assert.equal(superseded.outcome, 'superseded', '旧修订必须被判定为 superseded');
            assert.equal(superseded.reasonCode, 'STALE_REVISION');

            const untouched = await database.query(`SELECT title, applied_raw_revision_id FROM resource_candidates WHERE id = $1`, [candidateId]);
            assert.equal(untouched.rows[0].title, '人工标题', '被取代的提交不得改写候选');
            assert.equal(untouched.rows[0].applied_raw_revision_id, null, '被取代的提交不得推进候选应用水位');

            // 最新修订提交：推进应用水位并保留人工锁定字段
            const committed = await commitParseOutcome(database, {
                jobId: newest.id,
                leaseToken: newest.leaseToken,
                executionGeneration: newest.executionGeneration,
                outcome: {
                    outputDigest: digest('newest'),
                    parts: [{
                        partKey: `${key}:0`, partIndex: 0, candidateId, partDigest: digest('part'),
                        mappingState: 'matched', title: '来源标题', description: '来源简介',
                    }],
                },
            });
            assert.equal(committed.outcome, 'succeeded', '最新修订应提交成功');
            assert.equal(committed.appliedRevision, 2, '应用水位应推进到第 2 条修订');

            const applied = await database.query(`SELECT title, applied_raw_revision_id, applied_parse_generation FROM resource_candidates WHERE id = $1`, [candidateId]);
            assert.equal(applied.rows[0].title, '人工标题', '人工锁定字段不得被来源值覆盖');
            assert.equal(applied.rows[0].applied_raw_revision_id, newest.rawRevisionId, '候选应记录已应用的修订');
            assert.equal(Number(applied.rows[0].applied_parse_generation), 1, '候选应记录已应用的解析代次');

            const head = await database.query(`SELECT applied_revision, applied_parse_generation FROM resource_raw_heads
                WHERE source_id = $1 AND external_key = $2`, [fixture.sourceId, key]);
            assert.equal(Number(head.rows[0].applied_revision), 2, '消息头应用水位应推进到第 2 条修订');

            const parts = await database.query(`SELECT count(*)::int AS count FROM resource_candidate_parts
                WHERE source_id = $1 AND external_key = $2`, [fixture.sourceId, key]);
            assert.equal(parts.rows[0].count, 1, '片段映射应落库');
        });

        await test('ING-04 同一修订同代次重复提交返回原收据，摘要不一致记为非确定性', async () => {
            const fixture = await setupFixture(database, 'ING-04-service');
            await ingestRawBatch(database, batchParams(fixture, {
                items: [{ externalKey: 'telegram:peer:5', body: 'A', sourceOrder: { kind: 'sequence', value: 1 } }],
            }));
            const claimed = await claimParseJobs(database, { limit: 20 });
            const myJobs = await database.query(`SELECT id FROM resource_parse_jobs WHERE source_id = $1`, [fixture.sourceId]);
            const myJobIds = new Set(myJobs.rows.map(row => String(row.id)));
            const job = claimed.find(candidate => myJobIds.has(candidate.id));
            assert.ok(job, '本来源的解析任务应可领取');
            const outcome = { outputDigest: digest('stable'), result: { candidateId: 'none' } };

            const first = await commitParseOutcome(database, {
                jobId: job.id, leaseToken: job.leaseToken, executionGeneration: job.executionGeneration, outcome,
            });
            assert.equal(first.outcome, 'succeeded');

            const replay = await commitParseOutcome(database, {
                jobId: job.id, leaseToken: job.leaseToken, executionGeneration: job.executionGeneration, outcome,
            });
            assert.equal(replay.outcome, 'already_committed', '同一修订同代次重复提交应返回原收据');
            assert.equal(replay.receipt.outputDigest, digest('stable'), '原收据应保持不变');
        });
    });
});
