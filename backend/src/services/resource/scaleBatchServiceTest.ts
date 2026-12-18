import assert from 'node:assert/strict';
import test from 'node:test';
import {
    applyScaleBatchOutcome,
    buildScaleBatchKey,
    deriveScaleBatchState,
    EMPTY_BATCH_REASON_CODE,
    hasSourceOutcome,
    hasTaskOutcome,
    nextFailureSummary,
    ScaleBatchError,
    type ScaleBatchAggregate,
} from './scaleBatchService.js';

/**
 * M7-S5 多来源历史批次台账（总方案 §15.1「多来源历史批次」、§12.3「按来源统计采集产出与来源质量」、
 * §15.2「批次失败不阻塞新采集」）。
 *
 * 覆盖纯函数口径：
 * - 批次状态推导（全成功 / 部分失败 / 全失败 / 空批次）；
 * - 失败原因码聚合；
 * - 记账幂等（同一任务 / 同一来源不重复累计）；
 * - 成功结论必须绑定真实采集任务（没有证据不是好证据）。
 */

const emptyAggregate = (): ScaleBatchAggregate => ({
    taskIds: [],
    sourceIds: [],
    sourceCount: 0,
    taskCount: 0,
    successCount: 0,
    failureCount: 0,
    skippedCount: 0,
    itemsTotal: 0,
    itemsIngested: 0,
    failureSummary: {},
});

test('状态推导：全成功为 succeeded', () => {
    assert.equal(deriveScaleBatchState({ sourceCount: 2, successCount: 2, failureCount: 0, skippedCount: 0 }), 'succeeded');
});

test('状态推导：有成功也有失败为 partial', () => {
    assert.equal(deriveScaleBatchState({ sourceCount: 2, successCount: 1, failureCount: 1, skippedCount: 0 }), 'partial');
    assert.equal(deriveScaleBatchState({ sourceCount: 2, successCount: 1, failureCount: 0, skippedCount: 1 }), 'partial');
});

test('状态推导：没有成功结论一律不是 succeeded', () => {
    assert.equal(deriveScaleBatchState({ sourceCount: 1, successCount: 0, failureCount: 1, skippedCount: 0 }), 'failed');
    assert.equal(deriveScaleBatchState({ sourceCount: 1, successCount: 0, failureCount: 0, skippedCount: 1 }), 'failed');
});

test('状态推导：空批次判 failed（没有采集证据不谎报成功）', () => {
    assert.equal(deriveScaleBatchState({ sourceCount: 0, successCount: 0, failureCount: 0, skippedCount: 0 }), 'failed');
    assert.equal(EMPTY_BATCH_REASON_CODE, 'BATCH_NO_SOURCE');
});

test('失败原因码聚合：同码计数加一，不同码分开累计', () => {
    let summary = nextFailureSummary({}, 'SOURCE_RATE_LIMITED');
    summary = nextFailureSummary(summary, 'SOURCE_RATE_LIMITED');
    summary = nextFailureSummary(summary, 'SOURCE_FAILED');
    assert.deepEqual(summary, { SOURCE_RATE_LIMITED: 2, SOURCE_FAILED: 1 });
});

test('失败原因码聚合：空白原因码回落稳定默认码', () => {
    assert.deepEqual(nextFailureSummary({}, '   '), { SOURCE_FAILED: 1 });
});

test('记账：任务结论累计计数与失败摘要', () => {
    const applied = applyScaleBatchOutcome(emptyAggregate(), {
        taskId: 'task-1',
        sourceId: 'source-1',
        status: 'failed',
        itemsTotal: 10,
        itemsIngested: 4,
        reasonCode: 'SOURCE_RATE_LIMITED',
    });
    assert.equal(applied.changed, true);
    assert.equal(applied.next.taskCount, 1);
    assert.equal(applied.next.sourceCount, 1);
    assert.equal(applied.next.failureCount, 1);
    assert.equal(applied.next.successCount, 0);
    assert.equal(applied.next.itemsTotal, 10);
    assert.equal(applied.next.itemsIngested, 4);
    assert.deepEqual(applied.next.failureSummary, { SOURCE_RATE_LIMITED: 1 });
});

test('记账：同一任务重复记账不重复累计', () => {
    const first = applyScaleBatchOutcome(emptyAggregate(), {
        taskId: 'task-1', sourceId: 'source-1', status: 'succeeded', itemsTotal: 3, itemsIngested: 3,
    });
    const second = applyScaleBatchOutcome(first.next, {
        taskId: 'task-1', sourceId: 'source-1', status: 'succeeded', itemsTotal: 3, itemsIngested: 3,
    });
    assert.equal(second.changed, false);
    assert.equal(second.next.taskCount, 1);
    assert.equal(second.next.successCount, 1);
    assert.equal(second.next.itemsTotal, 3);
});

test('记账：来源级结论同一来源只记一条', () => {
    const first = applyScaleBatchOutcome(emptyAggregate(), {
        taskId: null, sourceId: 'source-1', status: 'skipped', reasonCode: 'SOURCE_DISABLED',
    });
    const second = applyScaleBatchOutcome(first.next, {
        taskId: null, sourceId: 'source-1', status: 'skipped', reasonCode: 'SOURCE_DISABLED',
    });
    assert.equal(second.changed, false);
    assert.equal(second.next.sourceCount, 1);
    assert.equal(second.next.skippedCount, 1);
});

test('记账：成功结论必须绑定采集任务，否则拒绝', () => {
    assert.throws(
        () => applyScaleBatchOutcome(emptyAggregate(), {
            taskId: null, sourceId: 'source-1', status: 'succeeded',
        }),
        (error: unknown) => error instanceof ScaleBatchError && error.code === 'INVALID_REQUEST',
    );
});

test('记账：跳过结论没有原因码时回落 SOURCE_SKIPPED', () => {
    const applied = applyScaleBatchOutcome(emptyAggregate(), {
        taskId: null, sourceId: 'source-1', status: 'skipped',
    });
    assert.deepEqual(applied.next.failureSummary, { SOURCE_SKIPPED: 1 });
});

test('记账：负数条目数按 0 计', () => {
    const applied = applyScaleBatchOutcome(emptyAggregate(), {
        taskId: 'task-1', sourceId: 'source-1', status: 'succeeded', itemsTotal: -5, itemsIngested: -1,
    });
    assert.equal(applied.next.itemsTotal, 0);
    assert.equal(applied.next.itemsIngested, 0);
});

test('幂等判定辅助函数', () => {
    assert.equal(hasTaskOutcome(['a', 'b'], 'b'), true);
    assert.equal(hasTaskOutcome(['a', 'b'], 'c'), false);
    assert.equal(hasSourceOutcome(['a'], 'a'), true);
    assert.equal(hasSourceOutcome(['a'], 'b'), false);
});

test('批次键：同一 scope 与时间窗得到同一键，不同 scope 得到不同键', () => {
    const start = '2026-12-18T00:00:00.000Z';
    const end = '2026-12-18T01:00:00.000Z';
    const first = buildScaleBatchKey('global', start, end);
    assert.equal(first, buildScaleBatchKey('global', start, end));
    assert.notEqual(first, buildScaleBatchKey('source-1', start, end));
    assert.notEqual(first, buildScaleBatchKey('global', start, '2026-12-18T02:00:00.000Z'));
});
