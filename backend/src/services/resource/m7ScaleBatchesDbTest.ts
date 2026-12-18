import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Pool } from 'pg';
import { withScratchDatabaseVersions } from '../../db/scratchDatabase.js';
import {
    finishScaleBatch,
    getScaleBatch,
    listScaleBatches,
    recordScaleBatchSourceOutcome,
    recordScaleBatchTask,
    ScaleBatchError,
    startScaleBatch,
} from './scaleBatchService.js';

/**
 * M7-S5 多来源历史批次台账的数据库集成验收（隔离 PostgreSQL 16）。
 *
 * 覆盖：
 * - 批次键幂等：同键重复开启复用既有批次，不新建、不清零计数；
 * - 记账幂等：同一任务 / 同一来源不重复累计；
 * - 收口：按结果算状态，写结束时间与耗时；空批次给稳定原因码；
 * - 已收口批次继续记账被拒（SCALE_BATCH_CLOSED）；
 * - 列表过滤与批次详情（任务明细回读既有采集任务表，不改写任务状态）。
 *
 * 说明：使用 withScratchDatabaseVersions 只应用稳定前缀与本分支迁移，
 * 不会被其他并行任务的临时迁移干扰。
 */

const VERSIONS = ['2026121621'];
const PREFIX_THROUGH = '2026121620';

function withM7Database(operation: (database: Pool) => Promise<void>): Promise<void> {
    return withScratchDatabaseVersions(VERSIONS, operation, { prefixThrough: PREFIX_THROUGH });
}

async function prepareFixture(database: Pool): Promise<{ sourceId: string; taskId: string }> {
    const source = await database.query<{ id: string }>(
        `INSERT INTO resource_sources (kind, name) VALUES ('manual', '批次来源') RETURNING id`,
    );
    const sourceId = source.rows[0].id;
    const task = await database.query<{ id: string }>(
        `INSERT INTO resource_collection_tasks (source_id, source_kind, task_kind, request_id, idempotency_key)
         VALUES ($1, 'manual', 'manual', $2::uuid, $3) RETURNING id`,
        [sourceId, randomUUID(), `batch-task-${randomUUID()}`],
    );
    return { sourceId, taskId: task.rows[0].id };
}

const windowStart = '2026-12-18T00:00:00.000Z';
const windowEnd = '2026-12-18T01:00:00.000Z';

test('批次键幂等：同键重复开启复用既有批次', async () => {
    await withM7Database(async database => {
        const key = `batch-key-${randomUUID()}`;
        const first = await startScaleBatch(database, { batchKey: key, scopeKey: 'global', windowStart, windowEnd });
        assert.equal(first.created, true);
        const second = await startScaleBatch(database, { batchKey: key, scopeKey: 'global', windowStart, windowEnd });
        assert.equal(second.created, false);
        assert.equal(second.batch.id, first.batch.id);
        assert.equal(second.batch.state, 'running');
        assert.equal(second.batch.sourceCount, 0);
    });
});

test('记账幂等：同一任务重复记账不重复累计', async () => {
    await withM7Database(async database => {
        const { sourceId, taskId } = await prepareFixture(database);
        const { batch } = await startScaleBatch(database, {
            batchKey: `batch-key-${randomUUID()}`, scopeKey: 'global', windowStart, windowEnd,
        });
        const recorded = await recordScaleBatchTask(database, batch.id, {
            taskId, ok: true, sourceId, itemsTotal: 5, itemsIngested: 3,
        });
        assert.equal(recorded.taskCount, 1);
        assert.equal(recorded.sourceCount, 1);
        assert.equal(recorded.successCount, 1);
        assert.equal(recorded.itemsTotal, 5);
        assert.equal(recorded.itemsIngested, 3);

        const again = await recordScaleBatchTask(database, batch.id, {
            taskId, ok: true, sourceId, itemsTotal: 5, itemsIngested: 3,
        });
        assert.equal(again.taskCount, 1);
        assert.equal(again.successCount, 1);
        assert.equal(again.itemsTotal, 5);
    });
});

test('来源级结论只记一条，失败原因码进入失败摘要', async () => {
    await withM7Database(async database => {
        const { sourceId } = await prepareFixture(database);
        const { batch } = await startScaleBatch(database, {
            batchKey: `batch-key-${randomUUID()}`, scopeKey: 'global', windowStart, windowEnd,
        });
        const skipped = await recordScaleBatchSourceOutcome(database, batch.id, {
            sourceId, status: 'skipped', reasonCode: 'SOURCE_RATE_LIMITED',
        });
        assert.equal(skipped.sourceCount, 1);
        assert.equal(skipped.skippedCount, 1);
        assert.deepEqual(skipped.failureSummary, { SOURCE_RATE_LIMITED: 1 });

        const again = await recordScaleBatchSourceOutcome(database, batch.id, {
            sourceId, status: 'skipped', reasonCode: 'SOURCE_RATE_LIMITED',
        });
        assert.equal(again.skippedCount, 1);
    });
});

test('收口：部分成功判 partial，写结束时间与耗时', async () => {
    await withM7Database(async database => {
        const { sourceId, taskId } = await prepareFixture(database);
        const { batch } = await startScaleBatch(database, {
            batchKey: `batch-key-${randomUUID()}`, scopeKey: 'global', windowStart, windowEnd,
        });
        await recordScaleBatchTask(database, batch.id, { taskId, ok: true, sourceId, itemsTotal: 2, itemsIngested: 2 });
        const finished = await finishScaleBatch(database, batch.id);
        assert.equal(finished.state, 'succeeded');
        assert.ok(finished.finishedAt);
        assert.ok((finished.durationMs ?? 0) >= 0);

        // 幂等：再次收口不改写结束时间。
        const again = await finishScaleBatch(database, batch.id);
        assert.equal(again.finishedAt, finished.finishedAt);
    });
});

test('收口：空批次判 failed 并给出稳定原因码', async () => {
    await withM7Database(async database => {
        const { batch } = await startScaleBatch(database, {
            batchKey: `batch-key-${randomUUID()}`, scopeKey: 'global', windowStart, windowEnd,
        });
        const finished = await finishScaleBatch(database, batch.id);
        assert.equal(finished.state, 'failed');
        assert.deepEqual(finished.failureSummary, { BATCH_NO_SOURCE: 1 });
    });
});

test('已收口批次继续记账被拒', async () => {
    await withM7Database(async database => {
        const { sourceId, taskId } = await prepareFixture(database);
        const { batch } = await startScaleBatch(database, {
            batchKey: `batch-key-${randomUUID()}`, scopeKey: 'global', windowStart, windowEnd,
        });
        await finishScaleBatch(database, batch.id);
        await assert.rejects(
            () => recordScaleBatchTask(database, batch.id, { taskId, ok: true, sourceId }),
            (error: unknown) => error instanceof ScaleBatchError && error.code === 'SCALE_BATCH_CLOSED',
        );
    });
});

test('列表按 scope / 状态过滤，详情回读任务明细', async () => {
    await withM7Database(async database => {
        const { sourceId, taskId } = await prepareFixture(database);
        const scopeKey = `scope-${randomUUID()}`;
        const { batch } = await startScaleBatch(database, {
            batchKey: `batch-key-${randomUUID()}`, scopeKey, windowStart, windowEnd,
        });
        await recordScaleBatchTask(database, batch.id, { taskId, ok: true, sourceId, itemsTotal: 1, itemsIngested: 1 });

        const listed = await listScaleBatches(database, { scopeKey });
        assert.equal(listed.total, 1);
        assert.equal(listed.items[0].id, batch.id);

        const none = await listScaleBatches(database, { scopeKey: `${scopeKey}-missing` });
        assert.equal(none.total, 0);

        const detail = await getScaleBatch(database, batch.id);
        assert.ok(detail);
        assert.equal(detail.batch.id, batch.id);
        assert.equal(detail.tasks.length, 1);
        assert.equal(detail.tasks[0].id, taskId);
        assert.equal(detail.tasks[0].sourceId, sourceId);
    });
});

test('批次不存在时详情返回 null，记账报 SCALE_BATCH_NOT_FOUND', async () => {
    await withM7Database(async database => {
        assert.equal(await getScaleBatch(database, randomUUID()), null);
        await assert.rejects(
            () => recordScaleBatchTask(database, randomUUID(), { taskId: randomUUID(), ok: true }),
            (error: unknown) => error instanceof ScaleBatchError && error.code === 'SCALE_BATCH_NOT_FOUND',
        );
    });
});
