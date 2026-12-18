import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Pool } from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import { AiManager } from './aiManager.js';
import { enqueueImageAnalysis } from './imageAnalysisService.js';
import { ingestImages } from './imageIngestService.js';
import { listCostEntries } from './costAccountingService.js';
import { readCostRates } from './costRateService.js';

/**
 * P1-07 真实成本与配额的数据库集成验收。
 *
 * 验收标准：**真实业务产生流水，预算到限能够阻断**。
 *
 * 覆盖：
 * - 真实模型推理 → 成本台账出现 `ai_inference` 流水（数量=真实 token，金额按内部核算单价计算）；
 * - 真实图片入库 → 成本台账出现 `storage` 流水；
 * - 预算到限 → 可暂停的写入路径明确失败（AI 任务取消、图片入库拒绝），**模型不被调用**；
 * - 幂等：同一事实重复记账不重复累加预算消耗。
 */

const PNG_BYTES = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
);

const VISION_MODEL = 'qwen2.5-vl:7b';

const IMAGE_OUTPUT = {
    imageType: { value: '封面', confidence: 0.92 },
    contentCategory: { value: '影视', confidence: 0.81 },
    tags: [],
    ocr: { text: '', hasPromo: false, confidence: 0.6 },
    quality: { score: 0.8, blurry: false, tooSmall: false, watermark: false },
    ad: { isAd: false, confidence: 0.9 },
    nsfw: { label: 'safe', confidence: 0.9 },
    description: { value: '一张封面', confidence: 0.7 },
    abstain: [],
};

const AI_CONFIG = {
    enabled: true,
    provider: 'ollama',
    baseUrl: 'http://127.0.0.1:11434',
    textModel: 'qwen2.5:7b-instruct',
    visionModel: VISION_MODEL,
    embeddingModel: '',
    autoEnqueueNewCandidates: false,
    timeoutMs: 30000,
    concurrency: 1,
    maxInputChars: 6000,
    maxOutputTokens: 1200,
    temperature: 0.1,
    dailyJobLimit: 200,
    maxAttempts: 3,
    keepAlive: '10m',
    allowImageAnalysis: true,
    redactionVersion: 'ai-redact-v1',
    taxonomyVersion: 'image-taxonomy-v1',
};

interface OllamaCall { url: string; }

function fakeOllama(calls: OllamaCall[]): typeof fetch {
    return (async (input: unknown) => {
        const url = typeof input === 'string' ? input : String((input as { url?: string })?.url ?? input);
        calls.push({ url });
        const json = (payload: unknown) => new Response(JSON.stringify(payload), {
            status: 200, headers: { 'Content-Type': 'application/json' },
        });
        if (url.endsWith('/api/tags')) {
            return json({ models: [{ name: VISION_MODEL, size: 1024, digest: 'sha256:vision' }] });
        }
        if (url.endsWith('/api/chat')) {
            return json({
                model: VISION_MODEL,
                message: { content: JSON.stringify(IMAGE_OUTPUT) },
                prompt_eval_count: 3,
                eval_count: 5,
            });
        }
        return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;
}

async function prepareSource(db: Pool): Promise<string> {
    const sourceId = String((await db.query(
        `INSERT INTO resource_sources (kind, name, enabled) VALUES ('test', $1, true) RETURNING id`,
        [`p1-07-source-${randomUUID()}`],
    )).rows[0].id);
    const requestId = randomUUID();
    await db.query(
        `INSERT INTO resource_automation_requests (request_id, actor, idempotency_key, method, path, request_digest)
         VALUES ($1, 'web-admin', $2, 'POST', '/test/p1-07-policy', $3)`,
        [requestId, randomUUID(), 'sha256:' + 'a'.repeat(64)],
    );
    const from = new Date(Date.now() - 86_400_000).toISOString();
    const until = new Date(Date.now() + 86_400_000).toISOString();
    await db.query(
        `INSERT INTO resource_source_policy_revisions
            (source_id, revision, scope, actions, rights_evidence, created_by, reason, request_id)
         VALUES ($1, 1, $2::jsonb, $3::jsonb, $4::jsonb, 'web-admin', 'P1-07 测试策略', $5)`,
        [
            sourceId,
            JSON.stringify({ siteKey: 'default', validFrom: from, validUntil: until }),
            JSON.stringify({ analyzeLocal: 'allow', sendToModel: 'allow' }),
            JSON.stringify({ ref: 'p1-07-evidence', actions: ['sendToModel'], validFrom: from, validUntil: until }),
            requestId,
        ],
    );
    await db.query(
        `INSERT INTO system_settings (key, value) VALUES ('resource_ai_config', $1)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
        [JSON.stringify(AI_CONFIG)],
    );
    await db.query(
        `INSERT INTO system_settings (key, value) VALUES ('resource_ai_source_settings', $1)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
        [JSON.stringify({ [sourceId]: { enabled: true } })],
    );
    return sourceId;
}

async function prepareImageFixture(db: Pool, uploadDir: string, sourceId: string): Promise<{ usageId: string; fileId: string }> {
    const storedName = `${randomUUID()}.png`;
    const absolutePath = path.join(uploadDir, storedName);
    await writeFile(absolutePath, PNG_BYTES);
    const fileId = String((await db.query(
        `INSERT INTO files (name, stored_name, type, mime_type, size, path)
         VALUES ($1, $1, 'image', 'image/png', $2, $3) RETURNING id`,
        [storedName, PNG_BYTES.length, absolutePath],
    )).rows[0].id);
    const blobId = String((await db.query(
        `INSERT INTO resource_image_blobs (sha256, width, height, format, mime_type, size_bytes, file_id, relative_path, state, preprocess_state)
         VALUES ($1, 1, 1, 'png', 'image/png', $2, $3::uuid, $4, 'ready', 'ready') RETURNING id`,
        [createHash('sha256').update(PNG_BYTES).digest('hex'), PNG_BYTES.length, fileId, storedName],
    )).rows[0].id);
    const usageId = String((await db.query(
        `INSERT INTO resource_image_usages (image_id, source_id, origin, image_role, authorization_scope)
         VALUES ($1::uuid, $2::uuid, 'manual', 'GALLERY', '{}'::jsonb) RETURNING id`,
        [blobId, sourceId],
    )).rows[0].id);
    return { usageId, fileId };
}

async function withUploadDir(operation: (uploadDir: string) => Promise<void>): Promise<void> {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tgv-p1-07-'));
    const previous = process.env.UPLOAD_DIR;
    process.env.UPLOAD_DIR = dir;
    try {
        await operation(dir);
    } finally {
        if (previous === undefined) delete process.env.UPLOAD_DIR;
        else process.env.UPLOAD_DIR = previous;
        await rm(dir, { recursive: true, force: true });
    }
}

test('P1-07：真实模型推理产生成本流水（幂等，不重复累加）', async () => {
    await withUploadDir(async uploadDir => {
        await withScratchDatabase(async db => {
            const sourceId = await prepareSource(db);
            const { usageId } = await prepareImageFixture(db, uploadDir, sourceId);
            const enqueued = await enqueueImageAnalysis({ db, usageId });

            const calls: OllamaCall[] = [];
            const manager = new AiManager({ database: db, fetchImpl: fakeOllama(calls) });
            const tick = await manager.runOnce();
            assert.equal(tick.outcome, 'succeeded', `AI 执行未成功：${tick.reason}`);

            const entries = await listCostEntries(db, { scopeType: 'global', scopeKey: 'global', costKind: 'ai_inference' });
            assert.equal(entries.total, 1, '真实推理必须产生一条成本流水');
            const entry = entries.items[0];
            assert.equal(entry.quantity, 8, '数量必须是真实 token 数（prompt 3 + eval 5）');
            assert.equal(entry.unit, 'tokens');
            const rates = await readCostRates(db);
            const expected = rates.ai_inference?.unitPrice ?? 0;
            assert.equal(Number(entry.amount), Number((8 * expected).toFixed(6)));

            // 幂等：同一任务重复记账不重复累加。
            await db.query(`UPDATE resource_ai_jobs SET status = 'queued', completed_at = NULL WHERE id = $1`, [enqueued.job.id]);
            await manager.runOnce();
            const again = await listCostEntries(db, { scopeType: 'global', scopeKey: 'global', costKind: 'ai_inference' });
            assert.equal(again.total, 1, '同一任务的成本流水不得重复累加');
        });
    });
});

test('P1-07：预算到限后模型推理被阻断（不发送请求）', async () => {
    await withUploadDir(async uploadDir => {
        await withScratchDatabase(async db => {
            const sourceId = await prepareSource(db);
            const { usageId } = await prepareImageFixture(db, uploadDir, sourceId);
            const enqueued = await enqueueImageAnalysis({ db, usageId });

            // 上限 0 = 显式止损：该 scope 一律停写。
            await db.query(
                `INSERT INTO resource_scale_budgets (scope_type, scope_key, cost_kind, period, limit_amount, warn_ratio, state)
                 VALUES ('global', 'global', 'ai_inference', 'monthly', 0, 0.8, 'active')`,
            );

            const calls: OllamaCall[] = [];
            const manager = new AiManager({ database: db, fetchImpl: fakeOllama(calls) });
            const tick = await manager.runOnce();
            assert.equal(tick.outcome, 'cancelled');
            assert.equal(tick.reason, 'BUDGET_EXHAUSTED');
            assert.equal(calls.length, 0, '预算到限后不得再调用模型');

            const job = await db.query<{ status: string; error_code: string | null }>(
                'SELECT status, error_code FROM resource_ai_jobs WHERE id = $1', [enqueued.job.id]);
            assert.equal(job.rows[0].status, 'cancelled');
            assert.equal(job.rows[0].error_code, 'BUDGET_EXHAUSTED');

            // 预算阻断不影响撤回/对账类路径：这里只验证没有产生成本流水。
            const entries = await listCostEntries(db, { scopeType: 'global', scopeKey: 'global', costKind: 'ai_inference' });
            assert.equal(entries.total, 0);
        });
    });
});

test('P1-07：真实图片入库产生存储成本流水；预算到限时明确失败', async () => {
    await withUploadDir(async uploadDir => {
        await withScratchDatabase(async db => {
            const sourceId = await prepareSource(db);
            const { fileId } = await prepareImageFixture(db, uploadDir, sourceId);

            const result = await ingestImages({
                db,
                sourceId,
                uploadDir,
                media: [{ ref: fileId, role: 'cover', kind: 'image' }],
            });
            assert.equal(result.failures.length, 0);
            assert.equal(result.items.length, 1);

            const entries = await listCostEntries(db, { scopeType: 'global', scopeKey: 'global', costKind: 'storage' });
            assert.equal(entries.total, 1, '真实入库必须产生一条存储成本流水');
            assert.equal(entries.items[0].quantity, PNG_BYTES.length);
            assert.equal(entries.items[0].unit, 'bytes');

            // 预算到限：图片入库（可暂停的写入路径）明确失败，不静默继续。
            await db.query(
                `INSERT INTO resource_scale_budgets (scope_type, scope_key, cost_kind, period, limit_amount, warn_ratio, state)
                 VALUES ('global', 'global', 'storage', 'monthly', 0, 0.8, 'active')`,
            );
            await assert.rejects(
                () => ingestImages({
                    db,
                    sourceId,
                    uploadDir,
                    media: [{ ref: fileId, role: 'cover', kind: 'image' }],
                }),
                (error: unknown) => (error as { code?: string }).code === 'BUDGET_EXHAUSTED',
            );
        });
    });
});
