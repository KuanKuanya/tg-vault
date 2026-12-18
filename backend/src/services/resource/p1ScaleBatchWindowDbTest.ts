import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Pool } from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import {
    registerCollectorAdapter,
    unregisterCollectorAdapter,
} from './adapters/collectorRegistry.js';
import type {
    CollectInput,
    CollectResult,
    CollectorAdapter,
    CollectorContext,
    CollectedRawItem,
} from './adapters/collectorTypes.js';
import { runScheduledScaleBatch } from './collectorRunService.js';

/**
 * P1-04 历史批次与幂等的数据库集成验收。
 *
 * 验收标准：
 * - **时间范围实际生效**：窗口外的条目不进入收件与入库（不是只写在台账上的装饰字段）；
 * - **重复请求不重复采集**：同一时间窗重复触发命中同一批次，不再产生新的采集任务。
 *
 * 覆盖实现：collectionScheduler（采集期时间窗过滤）+ collectorRunService（批次键幂等）。
 */

/** 固定时间窗：2026-12-18 00:00:00Z（不含）— 01:00:00Z。 */
const WINDOW_START = '2026-12-18T00:00:00.000Z';
const WINDOW_END = '2026-12-18T01:00:00.000Z';

function buildCollectedItems(): CollectedRawItem[] {
    return [
        {
            externalKey: 'api:in-window',
            contentType: 'post',
            title: '窗口内条目',
            capturedAt: '2026-12-18T00:40:00.000Z',
            payload: { publishedAt: '2026-12-18T00:30:00.000Z' },
            media: [],
            rawHash: 'a'.repeat(64),
        },
        {
            externalKey: 'api:before-window',
            contentType: 'post',
            title: '窗口前条目',
            capturedAt: '2026-12-18T00:40:00.000Z',
            payload: { publishedAt: '2026-12-17T23:30:00.000Z' },
            media: [],
            rawHash: 'b'.repeat(64),
        },
        {
            externalKey: 'api:after-window',
            contentType: 'post',
            title: '窗口后条目',
            capturedAt: '2026-12-18T00:40:00.000Z',
            payload: { publishedAt: '2026-12-18T01:30:00.000Z' },
            media: [],
            rawHash: 'c'.repeat(64),
        },
        {
            externalKey: 'api:no-published-at',
            contentType: 'post',
            title: '没有发布时间的条目',
            capturedAt: '2026-12-18T00:40:00.000Z',
            payload: {},
            media: [],
            rawHash: 'd'.repeat(64),
        },
    ];
}

/** 测试适配器：api 类型（生产上是显式失败占位，测试里替换为可控实现）。 */
const testAdapter: CollectorAdapter = {
    kind: 'api',
    validateConfig: () => ({ ok: true, errors: [] }),
    healthCheck: async (): Promise<{ ok: boolean }> => ({ ok: true }),
    collect: async (_input: CollectInput, _ctx: CollectorContext): Promise<CollectResult> => ({
        items: buildCollectedItems(),
        cursorAfter: null,
    }),
};

async function prepareSource(db: Pool): Promise<string> {
    await db.query(
        `INSERT INTO resource_collector_source_kinds (kind, adapter_key, display_name, enabled)
         VALUES ('api', 'api', '测试 API 来源', true)
         ON CONFLICT (kind) DO UPDATE SET enabled = true`,
    );
    const source = await db.query<{ id: string }>(
        `INSERT INTO resource_sources (kind, name, enabled) VALUES ('api', $1, true) RETURNING id`,
        [`p1-04-source-${randomUUID()}`],
    );
    return source.rows[0].id;
}

async function countRows(db: Pool, sql: string, params: unknown[]): Promise<number> {
    const result = await db.query<{ count: string }>(sql, params as never[]);
    return Number(result.rows[0]?.count ?? 0);
}

test('P1-04：时间范围实际生效，窗口外条目不进入收件与入库', async () => {
    registerCollectorAdapter('api', testAdapter);
    try {
        await withScratchDatabase(async db => {
            const sourceId = await prepareSource(db);
            const result = await runScheduledScaleBatch(db, {
                scopeKey: `source:${sourceId}`,
                windowStart: WINDOW_START,
                windowEnd: WINDOW_END,
            });

            assert.equal(result.created, true);
            assert.equal(result.failed, 0);
            assert.equal(result.succeeded, 1);

            // 只有落在窗口内的条目入库。
            const revisions = await db.query<{ external_key: string }>(
                'SELECT external_key FROM resource_raw_revisions WHERE source_id = $1::uuid ORDER BY external_key',
                [sourceId],
            );
            assert.deepEqual(revisions.rows.map(row => row.external_key), ['api:in-window']);

            // 时间窗过滤是可观测的统计，不静默丢弃。
            const tasks = await db.query<{ stats: Record<string, unknown> | null }>(
                'SELECT stats FROM resource_collection_tasks WHERE source_id = $1::uuid',
                [sourceId],
            );
            const stats = tasks.rows[0]?.stats ?? {};
            assert.equal(stats.itemCount, 1);
            assert.equal(stats.windowFilteredOut, 2);
            assert.equal(stats.windowUnresolved, 1);
            assert.equal(stats.windowStart, WINDOW_START);
            assert.equal(stats.windowEnd, WINDOW_END);
        });
    } finally {
        unregisterCollectorAdapter('api');
    }
});

test('P1-04：重复请求不重复采集，同一时间窗复用同一批次', async () => {
    registerCollectorAdapter('api', testAdapter);
    try {
        await withScratchDatabase(async db => {
            const sourceId = await prepareSource(db);
            const scopeKey = `source:${sourceId}`;

            const first = await runScheduledScaleBatch(db, {
                scopeKey,
                windowStart: WINDOW_START,
                windowEnd: WINDOW_END,
            });
            assert.equal(first.created, true);
            const tasksAfterFirst = await countRows(
                db,
                'SELECT count(*) FROM resource_collection_tasks WHERE source_id = $1::uuid',
                [sourceId],
            );
            const revisionsAfterFirst = await countRows(
                db,
                'SELECT count(*) FROM resource_raw_revisions WHERE source_id = $1::uuid',
                [sourceId],
            );
            assert.equal(tasksAfterFirst, 1);
            assert.equal(revisionsAfterFirst, 1);

            const second = await runScheduledScaleBatch(db, {
                scopeKey,
                windowStart: WINDOW_START,
                windowEnd: WINDOW_END,
            });

            // 复用既有批次：不新建批次、不产生新的采集任务、不重复入库。
            assert.equal(second.created, false);
            assert.equal(second.batch?.id, first.batch?.id);
            assert.equal(
                await countRows(
                    db,
                    'SELECT count(*) FROM resource_collection_tasks WHERE source_id = $1::uuid',
                    [sourceId],
                ),
                tasksAfterFirst,
            );
            assert.equal(
                await countRows(
                    db,
                    'SELECT count(*) FROM resource_raw_revisions WHERE source_id = $1::uuid',
                    [sourceId],
                ),
                revisionsAfterFirst,
            );
            assert.equal(
                await countRows(
                    db,
                    'SELECT count(*) FROM resource_scale_batches WHERE scope_key = $1',
                    [scopeKey],
                ),
                1,
            );
        });
    } finally {
        unregisterCollectorAdapter('api');
    }
});

test('P1-04：缺省时间窗按整点对齐，同一小时内重复触发复用同一批次', async () => {
    registerCollectorAdapter('api', testAdapter);
    try {
        await withScratchDatabase(async db => {
            const sourceId = await prepareSource(db);
            const scopeKey = `source:${sourceId}`;

            const first = await runScheduledScaleBatch(db, { scopeKey });
            assert.equal(first.created, true);
            const tasksAfterFirst = await countRows(
                db,
                'SELECT count(*) FROM resource_collection_tasks WHERE source_id = $1::uuid',
                [sourceId],
            );

            const second = await runScheduledScaleBatch(db, { scopeKey });
            assert.equal(second.created, false);
            assert.equal(second.batch?.id, first.batch?.id);
            assert.equal(
                await countRows(
                    db,
                    'SELECT count(*) FROM resource_collection_tasks WHERE source_id = $1::uuid',
                    [sourceId],
                ),
                tasksAfterFirst,
            );
        });
    } finally {
        unregisterCollectorAdapter('api');
    }
});
