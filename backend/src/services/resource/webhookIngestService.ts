import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import {
    claimCollectionTask,
    completeCollectionTask,
    createCollectionTask,
    failCollectionTask,
} from './collectionScheduler.js';
import { ingestRawBatch, readCursor, type IngestRawItem } from './rawRevisionService.js';
import { CollectorError } from './adapters/collectorTypes.js';
import { verifyWebhookSignature } from './adapters/webhookAdapter.js';
import { decryptSourceConfig } from './sourceRegistryService.js';

/**
 * M6 Webhook 采集入口（总方案 §5.3「Webhook / 自定义 API」、§5.4）。
 *
 * 处理顺序：签名校验 → 重放窗口 → 幂等 → 复用既有收件事务（快照/修订/解析任务/游标）。
 * 幂等命中时只返回既有修订，不新增修订。
 */

export interface IngestWebhookInput {
    /** 来源标识：来源 ID 或来源配置中的 `webhookKey`。 */
    sourceKey: string;
    /** 原始请求体（必须与签名逐字节一致）。 */
    body: string;
    signature?: string | null;
    timestamp?: string | null;
    idempotencyKey?: string | null;
    requestId?: string | null;
}

export interface IngestWebhookResult {
    accepted: boolean;
    state: 'accepted' | 'duplicate';
    receiptId: string;
    revisionId: string | null;
    taskId: string;
}

type WebhookSourceRow = {
    id: string;
    kind: string;
    enabled: boolean;
    config: Record<string, unknown> | null;
};

const DEFAULT_WEBHOOK_RATE_LIMIT_PER_MINUTE = 120;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function sha256(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** 按来源标识解析来源（来源 ID 或来源配置中的 `webhookKey`）。 */
export async function resolveWebhookSource(db: Pool, sourceKey: string): Promise<WebhookSourceRow> {
    const key = typeof sourceKey === 'string' ? sourceKey.trim() : '';
    if (!key) throw new CollectorError('来源标识无效', 400, 'INVALID_INPUT');
    if (UUID_PATTERN.test(key)) {
        const byId = await db.query<WebhookSourceRow>(
            'SELECT id, kind, enabled, config FROM resource_sources WHERE id = $1::uuid',
            [key],
        );
        if (byId.rows[0]) return byId.rows[0];
    }
    const byConfig = await db.query<WebhookSourceRow>(
        `SELECT id, kind, enabled, config FROM resource_sources
          WHERE config->>'webhookKey' = $1 LIMIT 1`,
        [key],
    );
    const row = byConfig.rows[0];
    if (!row) throw new CollectorError('来源不存在', 404, 'SOURCE_NOT_FOUND');
    return row;
}

function readSecret(config: Record<string, unknown>): string {
    const secret = config.webhookSecret ?? config.secret ?? config.token;
    return typeof secret === 'string' ? secret : '';
}

/**
 * 处理一次 Webhook 推送。
 *
 * 幂等键相同时返回 `duplicate` 且不新增修订。
 */
export async function ingestWebhook(
    db: Pool,
    input: IngestWebhookInput,
): Promise<IngestWebhookResult> {
    const source = await resolveWebhookSource(db, input.sourceKey);
    if (!source.enabled) {
        throw new CollectorError('来源已禁用', 409, 'SOURCE_DISABLED');
    }
    const config = decryptSourceConfig(source.config ?? {});
    const secret = readSecret(config);
    if (!secret) {
        throw new CollectorError('来源未配置签名密钥', 400, 'WEBHOOK_SIGNATURE_INVALID');
    }

    verifyWebhookSignature({
        secret,
        body: input.body,
        signature: input.signature ?? null,
        timestamp: input.timestamp ?? null,
    });

    const payloadHash = sha256(input.body);
    const idempotencyKey = (input.idempotencyKey ?? '').trim() || payloadHash;

    // 速率门禁：同一来源每分钟最多若干次推送。
    const recent = await db.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM resource_webhook_receipts
          WHERE source_id = $1::uuid AND received_at >= now() - interval '1 minute'`,
        [source.id],
    );
    if (Number(recent.rows[0]?.count ?? 0) >= DEFAULT_WEBHOOK_RATE_LIMIT_PER_MINUTE) {
        throw new CollectorError('Webhook 推送频率超限', 429, 'WEBHOOK_RATE_LIMITED');
    }

    // 幂等：同一 (source_id, idempotency_key) 只受理一次。
    const receipt = await db.query<{ id: string; state: string; raw_revision_id: string | null }>(
        `INSERT INTO resource_webhook_receipts
            (source_id, idempotency_key, signature, payload_hash, state)
         VALUES ($1::uuid, $2, $3, $4, 'accepted')
         ON CONFLICT (source_id, idempotency_key) DO NOTHING
         RETURNING id, state, raw_revision_id`,
        [source.id, idempotencyKey, input.signature ?? null, payloadHash],
    );
    const inserted = receipt.rows[0];
    if (!inserted) {
        const existing = await db.query<{ id: string; state: string; raw_revision_id: string | null }>(
            `SELECT id, state, raw_revision_id FROM resource_webhook_receipts
              WHERE source_id = $1::uuid AND idempotency_key = $2`,
            [source.id, idempotencyKey],
        );
        const row = existing.rows[0];
        return {
            accepted: false,
            state: 'duplicate',
            receiptId: row?.id ?? '',
            revisionId: row?.raw_revision_id ?? null,
            taskId: '',
        };
    }

    // 复用既有收件事务：快照/修订/解析任务/游标同一事务提交。
    const created = await createCollectionTask(db, {
        sourceId: source.id,
        streamKey: 'default',
        taskKind: 'manual',
        requestId: input.requestId ?? undefined,
        idempotencyKey: `webhook:${source.id}:${idempotencyKey}`,
        params: { webhook: true, idempotencyKey, payloadHash },
    });
    const claimed = await claimCollectionTask(db, created.task.id);
    if (!claimed) {
        throw new CollectorError('Webhook 采集任务不可领取', 409, 'TASK_NOT_CLAIMABLE');
    }

    const item = buildWebhookItem(source.id, idempotencyKey, input.body);
    try {
        const cursor = await readCursor(db, source.id, 'default');
        const ingest = await ingestRawBatch(db, {
            sourceId: source.id,
            streamKey: 'default',
            taskId: claimed.id,
            leaseToken: claimed.leaseToken,
            executionGeneration: claimed.executionGeneration,
            expectedCursorVersion: cursor?.cursorVersion ?? 0,
            cursorAfter: cursor?.cursor ?? null,
            items: [item],
            parserVersion: 'webhook:v1',
            requestId: claimed.requestId,
            requestedBy: 'webhook',
            reason: 'Webhook 推送',
        });
        await completeCollectionTask(db, {
            taskId: claimed.id,
            leaseToken: claimed.leaseToken,
            stats: {
                itemCount: ingest.itemCount,
                revisionsCreated: ingest.revisionsCreated,
                parseJobsEnqueued: ingest.parseJobsEnqueued,
            },
        });
        const revisionId = ingest.revisionIds[0] ?? null;
        await db.query(
            'UPDATE resource_webhook_receipts SET raw_revision_id = $2::uuid WHERE id = $1::uuid',
            [inserted.id, revisionId],
        );
        return {
            accepted: true,
            state: 'accepted',
            receiptId: inserted.id,
            revisionId,
            taskId: created.task.id,
        };
    } catch (error) {
        await failCollectionTask(db, {
            taskId: claimed.id,
            leaseToken: claimed.leaseToken,
            errorCode: (error as { code?: string })?.code ?? 'WEBHOOK_INGEST_FAILED',
            errorMessage: error instanceof Error ? error.message : String(error),
        }).catch(() => undefined);
        await db.query(
            `UPDATE resource_webhook_receipts SET state = 'rejected' WHERE id = $1::uuid`,
            [inserted.id],
        );
        throw error;
    }
}

/** Webhook 正文 → 收件条目。 */
export function buildWebhookItem(sourceId: string, idempotencyKey: string, body: string): IngestRawItem {
    let parsed: Record<string, unknown> = {};
    try {
        const value = JSON.parse(body);
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            parsed = value as Record<string, unknown>;
        } else {
            parsed = { value };
        }
    } catch {
        parsed = { raw: body.slice(0, 20_000) };
    }
    const title = typeof parsed.title === 'string' ? parsed.title.slice(0, 2_000) : null;
    const text = typeof parsed.body === 'string'
        ? parsed.body
        : typeof parsed.content === 'string' ? parsed.content : body;
    return {
        externalKey: `webhook:${sourceId}:${idempotencyKey}`,
        contentType: typeof parsed.contentType === 'string' ? parsed.contentType : 'post',
        title,
        body: text.slice(0, 200_000),
        payload: parsed,
        mediaRefs: Array.isArray(parsed.media) ? parsed.media : [],
        sourceOrder: typeof parsed.timestamp === 'string' ? parsed.timestamp : null,
        capturedAt: typeof parsed.timestamp === 'string' ? parsed.timestamp : new Date().toISOString(),
        parserVersion: 'webhook:v1',
        origin: 'live',
    };
}
