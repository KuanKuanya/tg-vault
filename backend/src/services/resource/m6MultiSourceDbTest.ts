import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool } from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import { createCollectionTask, listCollectionTasks } from './collectionScheduler.js';
import { registerCollectorAdapter } from './adapters/collectorRegistry.js';
import { rssAdapter } from './adapters/rssAdapter.js';
import type { CollectorAdapter, CollectResult } from './adapters/collectorTypes.js';
import { runSourceCollection } from './collectorRunService.js';
import { getSourceHealth } from './sourceHealthService.js';
import { listDeadLetters, retryDeadLetter } from './collectionDeadLetterService.js';
import { ingestWebhook } from './webhookIngestService.js';
import { computeWebhookSignature } from './adapters/webhookAdapter.js';
import { encryptSourceConfig } from './sourceRegistryService.js';

/**
 * M6 多来源采集数据库集成验收（隔离 PostgreSQL 16）。
 *
 * 覆盖：source_kind 回填、单来源失败不阻塞其它来源、失败条目进死信并保留原始修订、
 * 死信重试不重复产生修订、来源级熔断与游标不推进、Webhook 幂等重放。
 */

const SOURCE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SOURCE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

async function enableKind(database: Pool, kind: string): Promise<void> {
    await database.query(
        'UPDATE resource_collector_source_kinds SET enabled = true, updated_at = now() WHERE kind = $1',
        [kind]);
}

async function createSource(
    database: Pool,
    name: string,
    kind: string,
    config: Record<string, unknown> = {},
): Promise<string> {
    const result = await database.query<{ id: string }>(
        `INSERT INTO resource_sources (kind, name, enabled, config)
         VALUES ($1, $2, true, $3::jsonb) RETURNING id`,
        [kind, name, JSON.stringify(encryptSourceConfig(config))]);
    return String(result.rows[0].id);
}

function installTestAdapter(behaviour: (sourceId: string) => CollectResult | Promise<CollectResult>): CollectorAdapter {
    const adapter: CollectorAdapter = {
        kind: 'rss',
        validateConfig: () => ({ ok: true, errors: [] }),
        healthCheck: async () => ({ ok: true }),
        collect: async (_input, ctx) => behaviour(ctx.sourceId),
    };
    registerCollectorAdapter('rss', adapter);
    return adapter;
}

test('M6 多来源：source_kind 回填、单来源失败隔离、死信与重试、熔断、Webhook 幂等', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabase(async database => {
        await enableKind(database, 'rss');
        await enableKind(database, 'webhook');

        // --- 1) 存量任务回填 source_kind -----------------------------------
        const legacySourceId = await createSource(database, '回填来源', 'manual');
        const legacyTaskId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
        await database.query(
            `INSERT INTO resource_collection_tasks
                (id, source_id, stream_key, task_kind, request_id, idempotency_key, params, state, created_at, updated_at)
             VALUES ($1::uuid, $2::uuid, 'default', 'manual', gen_random_uuid(), 'legacy-task', '{}'::jsonb, 'queued', now(), now())`,
            [legacyTaskId, legacySourceId]);
        await database.query(
            `UPDATE resource_collection_tasks t
                SET source_kind = s.kind
               FROM resource_sources s
              WHERE s.id = t.source_id
                AND t.source_kind IS NULL
                AND EXISTS (SELECT 1 FROM resource_collector_source_kinds k WHERE k.kind = s.kind)`);
        const backfilled = await database.query<{ source_kind: string | null }>(
            'SELECT source_kind FROM resource_collection_tasks WHERE id = $1::uuid', [legacyTaskId]);
        assert.equal(backfilled.rows[0].source_kind, 'manual');

        const created = await createCollectionTask(database, {
            sourceId: legacySourceId,
            taskKind: 'manual',
            idempotencyKey: 'm6-source-kind-check',
        });
        assert.equal(created.task.sourceKind, 'manual');

        // --- 2) 来源 A 失败不阻塞来源 B --------------------------------------
        const sourceA = await createSource(database, '来源A', 'rss', { feedUrl: 'https://example.com/a.xml' });
        const sourceB = await createSource(database, '来源B', 'rss', { feedUrl: 'https://example.com/b.xml' });
        installTestAdapter(sourceId => {
            if (sourceId === sourceA) throw new Error('来源 A 抓取失败');
            return {
                items: [{
                    externalKey: `feed:${sourceB}:b-1`,
                    contentType: 'post',
                    title: '来源 B 条目',
                    body: '正文',
                    capturedAt: '2026-01-01T00:00:00.000Z',
                    payload: {},
                    media: [],
                    rawHash: 'a'.repeat(64),
                    sourceOrder: '2026-01-01T00:00:00.000Z',
                }],
            };
        });

        await assert.rejects(
            () => runSourceCollection(database, sourceA, { mode: 'manual', limit: 5 }),
            /来源 A 抓取失败/,
        );
        const healthA = await getSourceHealth(database, sourceA);
        assert.ok(healthA);
        assert.equal(healthA.healthState, 'degraded');
        assert.equal(healthA.consecutiveFailures, 1);

        const resultB = await runSourceCollection(database, sourceB, { mode: 'manual', limit: 5 });
        assert.equal(resultB.task.state, 'succeeded');
        assert.equal(resultB.ingest.revisionsCreated, 1);
        const revisionsB = await database.query<{ count: number }>(
            'SELECT count(*)::int AS count FROM resource_raw_revisions WHERE source_id = $1::uuid', [sourceB]);
        assert.equal(Number(revisionsB.rows[0].count), 1);

        // --- 3) 失败条目进死信并保留原始修订 ---------------------------------
        installTestAdapter(sourceId => {
            if (sourceId !== sourceA) return { items: [] };
            return {
                items: [],
                failures: [{
                    externalKey: `feed:${sourceA}:broken-1`,
                    reasonCode: 'SOURCE_ITEM_FAILED',
                    message: '条目解析失败',
                }],
            };
        });
        const runA = await runSourceCollection(database, sourceA, { mode: 'manual', limit: 5 });
        assert.equal(runA.task.state, 'succeeded');
        const deadLetters = await listDeadLetters(database, { sourceId: sourceA });
        const itemDeadLetter = deadLetters.items.find(item => item.externalKey === `feed:${sourceA}:broken-1`);
        assert.ok(itemDeadLetter, '失败条目必须落死信');
        assert.equal(itemDeadLetter.reasonCode, 'SOURCE_ITEM_FAILED');
        assert.equal(itemDeadLetter.state, 'open');

        // 先产生一条原始修订，再让同一条目失败：死信必须保留修订引用。
        installTestAdapter(sourceId => {
            if (sourceId !== sourceA) return { items: [] };
            return {
                items: [{
                    externalKey: `feed:${sourceA}:broken-1`,
                    contentType: 'post',
                    title: '先成功一次',
                    body: '正文',
                    capturedAt: '2026-01-02T00:00:00.000Z',
                    payload: {},
                    media: [],
                    rawHash: 'b'.repeat(64),
                    sourceOrder: '2026-01-02T00:00:00.000Z',
                }],
            };
        });
        await runSourceCollection(database, sourceA, { mode: 'manual', limit: 5 });
        installTestAdapter(sourceId => {
            if (sourceId !== sourceA) return { items: [] };
            return {
                items: [],
                failures: [{
                    externalKey: `feed:${sourceA}:broken-1`,
                    reasonCode: 'SOURCE_ITEM_FAILED',
                    message: '条目解析失败',
                }],
            };
        });
        await runSourceCollection(database, sourceA, { mode: 'manual', limit: 5 });
        const deadLetters2 = await listDeadLetters(database, { sourceId: sourceA });
        const preserved = deadLetters2.items.find(item => item.externalKey === `feed:${sourceA}:broken-1`);
        assert.ok(preserved);
        assert.ok(preserved.rawRevisionId, '死信必须保留原始修订引用');
        const revision = await database.query<{ id: string }>(
            'SELECT id FROM resource_raw_revisions WHERE id = $1::uuid', [preserved.rawRevisionId]);
        assert.equal(revision.rows.length, 1);

        // --- 4) 重试死信：新建任务且不重复产生修订 ---------------------------
        const revisionsBefore = await database.query<{ count: number }>(
            'SELECT count(*)::int AS count FROM resource_raw_revisions WHERE source_id = $1::uuid', [sourceA]);
        const retried = await retryDeadLetter(database, preserved.id, { actor: 'test' });
        assert.ok(retried.task.id);
        const tasks = await listCollectionTasks(database, { sourceId: sourceA, limit: 50 });
        assert.ok(tasks.items.some(task => task.id === retried.task.id));

        // 重试任务再次采集同一内容：观察摘要未变 → 不新增修订。
        installTestAdapter(sourceId => {
            if (sourceId !== sourceA) return { items: [] };
            return {
                items: [{
                    externalKey: `feed:${sourceA}:broken-1`,
                    contentType: 'post',
                    title: '先成功一次',
                    body: '正文',
                    capturedAt: '2026-01-02T00:00:00.000Z',
                    payload: {},
                    media: [],
                    rawHash: 'b'.repeat(64),
                    sourceOrder: '2026-01-02T00:00:00.000Z',
                }],
            };
        });
        const { runCollectionTask } = await import('./collectionScheduler.js');
        const rerun = await runCollectionTask(database, retried.task.id);
        assert.equal(rerun.ingest.revisionsCreated, 0);
        assert.equal(rerun.ingest.unchanged, 1);
        const revisionsAfter = await database.query<{ count: number }>(
            'SELECT count(*)::int AS count FROM resource_raw_revisions WHERE source_id = $1::uuid', [sourceA]);
        assert.equal(Number(revisionsAfter.rows[0].count), Number(revisionsBefore.rows[0].count));

        // --- 5) 熔断：连续失败后 circuit_open，且游标不推进 ------------------
        installTestAdapter(sourceId => {
            if (sourceId !== sourceA) return { items: [] };
            throw new Error('来源 A 持续失败');
        });
        await database.query(
            'UPDATE resource_sources SET max_retries = 2, backoff_seconds = 300 WHERE id = $1::uuid', [sourceA]);
        const cursorBefore = await database.query<{ cursor_version: string; cursor: unknown }>(
            'SELECT cursor_version, cursor FROM resource_source_cursors WHERE source_id = $1::uuid AND stream_key = $2',
            [sourceA, 'default']);
        await assert.rejects(() => runSourceCollection(database, sourceA, { mode: 'manual', limit: 5 }));
        await assert.rejects(() => runSourceCollection(database, sourceA, { mode: 'manual', limit: 5 }));
        const brokenHealth = await getSourceHealth(database, sourceA);
        assert.ok(brokenHealth);
        assert.equal(brokenHealth.healthState, 'circuit_open');
        assert.ok(brokenHealth.circuitOpenUntil);
        assert.equal(brokenHealth.circuitOpen, true);

        await assert.rejects(
            () => runSourceCollection(database, sourceA, { mode: 'manual', limit: 5 }),
            (error: unknown) => (error as { code?: string }).code === 'CIRCUIT_OPEN',
        );
        const cursorAfter = await database.query<{ cursor_version: string }>(
            'SELECT cursor_version FROM resource_source_cursors WHERE source_id = $1::uuid AND stream_key = $2',
            [sourceA, 'default']);
        assert.equal(
            String(cursorAfter.rows[0]?.cursor_version ?? '0'),
            String(cursorBefore.rows[0]?.cursor_version ?? '0'),
            '熔断期间游标不得推进',
        );

        // --- 6) Webhook 幂等：重放返回 duplicate 且不新增修订 ---------------
        const webhookSource = await createSource(database, 'Webhook 来源', 'webhook', {
            webhookKey: 'hook-1',
            webhookSecret: 'super-secret',
        });
        const body = JSON.stringify({ title: '推送标题', body: '推送正文', timestamp: '2026-01-03T00:00:00.000Z' });
        const timestamp = String(Math.floor(Date.now() / 1000));
        const signature = computeWebhookSignature('super-secret', timestamp, body);
        const first = await ingestWebhook(database, {
            sourceKey: 'hook-1',
            body,
            signature,
            timestamp,
            idempotencyKey: 'payload-1',
        });
        assert.equal(first.state, 'accepted');
        assert.ok(first.revisionId);

        const replay = await ingestWebhook(database, {
            sourceKey: 'hook-1',
            body,
            signature,
            timestamp,
            idempotencyKey: 'payload-1',
        });
        assert.equal(replay.state, 'duplicate');
        assert.equal(replay.revisionId, first.revisionId);
        const webhookRevisions = await database.query<{ count: number }>(
            'SELECT count(*)::int AS count FROM resource_raw_revisions WHERE source_id = $1::uuid', [webhookSource]);
        assert.equal(Number(webhookRevisions.rows[0].count), 1);

        // 恢复默认 RSS 适配器，避免影响其它用例。
        registerCollectorAdapter('rss', rssAdapter);
    });
});
