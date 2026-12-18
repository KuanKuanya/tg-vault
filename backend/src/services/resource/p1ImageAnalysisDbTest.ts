import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Pool } from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import { AiManager } from './aiManager.js';
import {
    adoptImageAnalysis,
    getImageAnalysis,
    getImageUsage,
} from './imageAssetService.js';
import { enqueueImageAnalysis } from './imageAnalysisService.js';

/**
 * P1-03 图片视觉分析闭环的数据库集成验收。
 *
 * 验收标准：**真实图片推理、结果回写、仅成功结果可采纳**。
 *
 * 覆盖：
 * - 发起分析 → 登记版本化分析记录（pending）+ AI 任务入队（服务层不发起网络请求）；
 * - AI Worker 取任务 → **把真实图片字节送进模型**（请求体带 images）→ 结论回写分析记录（succeeded）；
 * - 只有 succeeded 的分析可以被采纳；pending / failed 一律拒绝；
 * - 缺能力时明确失败（AI 未开启 / 图片分析未开启），不静默返回成功。
 *
 * 说明：本机没有真实的 Ollama 服务，模型侧用进程内假 Ollama 覆盖**真实链路契约**
 * （真实字节、真实请求体、真实校验、真实回写）。真实模型实测仍需在有 Ollama 的机器上跑。
 */

/** 1×1 PNG（真实字节，用于验证「送进模型的就是这张图」）。 */
const PNG_BYTES = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
);

const VISION_MODEL = 'qwen2.5-vl:7b';

const IMAGE_OUTPUT = {
    imageType: { value: '封面', confidence: 0.92 },
    contentCategory: { value: '影视', confidence: 0.81 },
    tags: [{ value: '古装', confidence: 0.7 }],
    ocr: { text: '测试剧集 第一集', hasPromo: false, confidence: 0.66 },
    quality: { score: 0.85, blurry: false, tooSmall: false, watermark: false },
    ad: { isAd: false, confidence: 0.95 },
    nsfw: { label: 'safe', confidence: 0.9 },
    description: { value: '一张影视封面', confidence: 0.72 },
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

interface OllamaCall {
    url: string;
    body: Record<string, unknown> | null;
}

/** 进程内假 Ollama：健康检查 + 结构化输出（可切换输出内容以模拟失败）。 */
function fakeOllama(calls: OllamaCall[], output: unknown = IMAGE_OUTPUT): typeof fetch {
    return (async (input: unknown, init?: { body?: unknown }) => {
        const url = typeof input === 'string' ? input : String((input as { url?: string })?.url ?? input);
        let body: Record<string, unknown> | null = null;
        if (init?.body) {
            try { body = JSON.parse(String(init.body)) as Record<string, unknown>; } catch { body = null; }
        }
        calls.push({ url, body });
        const json = (payload: unknown) => new Response(JSON.stringify(payload), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        });
        if (url.endsWith('/api/tags')) {
            return json({ models: [{ name: VISION_MODEL, size: 1024, digest: 'sha256:vision-digest' }] });
        }
        if (url.endsWith('/api/chat')) {
            return json({
                model: VISION_MODEL,
                message: { content: typeof output === 'string' ? output : JSON.stringify(output) },
                prompt_eval_count: 3,
                eval_count: 5,
            });
        }
        return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;
}

async function writeAiSettings(
    db: Pool,
    sourceId: string,
    overrides: Partial<typeof AI_CONFIG> = {},
): Promise<void> {
    const config = { ...AI_CONFIG, ...overrides };
    await db.query(
        `INSERT INTO system_settings (key, value) VALUES ('resource_ai_config', $1)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
        [JSON.stringify(config)],
    );
    await db.query(
        `INSERT INTO system_settings (key, value) VALUES ('resource_ai_source_settings', $1)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
        [JSON.stringify({ [sourceId]: { enabled: true } })],
    );
}

interface Fixture {
    sourceId: string;
    usageId: string;
    blobId: string;
    filePath: string;
    uploadDir: string;
}

/** 准备一条可真实推理的图片使用关系（受控文件 + blob + usage + 来源策略）。 */
async function prepareFixture(db: Pool, uploadDir: string): Promise<Fixture> {
    const sourceId = String((await db.query(
        `INSERT INTO resource_sources (kind, name, enabled) VALUES ('test', $1, true) RETURNING id`,
        [`p1-03-source-${Date.now()}-${Math.floor(Math.random() * 1e6)}`],
    )).rows[0].id);

    const requestId = crypto.randomUUID();
    await db.query(
        `INSERT INTO resource_automation_requests (request_id, actor, idempotency_key, method, path, request_digest)
         VALUES ($1, 'web-admin', $2, 'POST', '/test/p1-03-policy', $3)`,
        [requestId, crypto.randomUUID(), 'sha256:' + 'f'.repeat(64)],
    );
    const from = new Date(Date.now() - 86_400_000).toISOString();
    const until = new Date(Date.now() + 86_400_000).toISOString();
    await db.query(
        `INSERT INTO resource_source_policy_revisions
            (source_id, revision, scope, actions, rights_evidence, created_by, reason, request_id)
         VALUES ($1, 1, $2::jsonb, $3::jsonb, $4::jsonb, 'web-admin', 'P1-03 测试策略', $5)`,
        [
            sourceId,
            JSON.stringify({ siteKey: 'default', resourceTypes: ['影视'], validFrom: from, validUntil: until }),
            JSON.stringify({ analyzeLocal: 'allow', sendToModel: 'allow' }),
            JSON.stringify({ ref: 'p1-03-evidence', actions: ['sendToModel', 'analyzeLocal'], validFrom: from, validUntil: until }),
            requestId,
        ],
    );

    const sha256 = createHash('sha256').update(PNG_BYTES).digest('hex');
    const fileName = `p1-03-${Date.now()}-${Math.floor(Math.random() * 1e6)}.png`;
    const filePath = join(uploadDir, fileName);
    await writeFile(filePath, PNG_BYTES);
    const fileId = String((await db.query(
        `INSERT INTO files (name, stored_name, type, mime_type, size, path)
         VALUES ($1, $1, 'image', 'image/png', $2, $3) RETURNING id`,
        [fileName, PNG_BYTES.length, filePath],
    )).rows[0].id);

    const blobId = String((await db.query(
        `INSERT INTO resource_image_blobs (sha256, width, height, format, mime_type, size_bytes, file_id, relative_path, state, preprocess_state)
         VALUES ($1, 1, 1, 'png', 'image/png', $2, $3::uuid, $4, 'ready', 'ready') RETURNING id`,
        [sha256, PNG_BYTES.length, fileId, fileName],
    )).rows[0].id);

    const usageId = String((await db.query(
        `INSERT INTO resource_image_usages (image_id, source_id, origin, image_role, authorization_scope)
         VALUES ($1::uuid, $2::uuid, 'manual', 'GALLERY', '{"publicDisplay": true}'::jsonb) RETURNING id`,
        [blobId, sourceId],
    )).rows[0].id);

    return { sourceId, usageId, blobId, filePath, uploadDir };
}

async function withUploadDir(operation: (uploadDir: string) => Promise<void>): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), 'tgv-p1-03-'));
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

test('P1-03：发起分析 → 真实图片推理 → 结果回写 → 成功结果可采纳', async () => {
    await withUploadDir(async uploadDir => {
        await withScratchDatabase(async db => {
            const fixture = await prepareFixture(db, uploadDir);
            await writeAiSettings(db, fixture.sourceId);

            // 1) 发起分析：只记账与入队，不发网络请求。
            const enqueued = await enqueueImageAnalysis({ db, usageId: fixture.usageId });
            assert.equal(enqueued.analysis.state, 'pending');
            assert.equal(enqueued.job.task, 'image_analyze');
            assert.equal(enqueued.job.targetType, 'image_usage');
            assert.equal(enqueued.job.status, 'queued');
            assert.equal(enqueued.analysisCreated, true);
            assert.equal(enqueued.jobCreated, true);

            // 重复发起：复用同一条分析记录与同一条任务（不产生第二份结论）。
            const again = await enqueueImageAnalysis({ db, usageId: fixture.usageId });
            assert.equal(again.analysis.id, enqueued.analysis.id);
            assert.equal(again.job.id, enqueued.job.id);
            assert.equal(again.analysisCreated, false);
            assert.equal(again.jobCreated, false);

            // 2) Worker 执行：真实图片字节送进模型，结论回写。
            const calls: OllamaCall[] = [];
            const manager = new AiManager({ database: db, fetchImpl: fakeOllama(calls) });
            const tick = await manager.runOnce();
            assert.equal(tick.outcome, 'succeeded', `AI 执行未成功：${tick.reason}`);

            const chatCall = calls.find(call => call.url.endsWith('/api/chat'));
            assert.ok(chatCall, '必须真实调用视觉模型');
            const images = (chatCall.body?.images ?? []) as string[];
            assert.equal(images.length, 1, '请求体必须带受控图片字节');
            assert.equal(images[0], PNG_BYTES.toString('base64'), '送进模型的必须是这张图的真实字节');

            const analysis = await getImageAnalysis(db, enqueued.analysis.id);
            assert.ok(analysis);
            assert.equal(analysis.state, 'succeeded');
            assert.equal(Number(analysis.qualityScore), 0.85);
            assert.equal(analysis.nsfwLabel, 'safe');
            assert.equal(analysis.watermarkFlag, false);
            assert.equal(analysis.ocrText, '测试剧集 第一集');
            assert.equal((analysis.labels as Record<string, { value?: string }>).imageType?.value, '封面');
            assert.equal((analysis.tags as Array<{ value?: string }>)[0]?.value, '古装');

            // 3) 只有成功结果可以采纳。
            const usage = await adoptImageAnalysis(db, enqueued.analysis.id, fixture.usageId);
            assert.equal(usage.approvedAnalysisId, enqueued.analysis.id);
        });
    });
});

test('P1-03：未成功的分析结果不可采纳', async () => {
    await withUploadDir(async uploadDir => {
        await withScratchDatabase(async db => {
            const fixture = await prepareFixture(db, uploadDir);
            for (const [index, state] of ['pending', 'failed'].entries()) {
                const analysisId = String((await db.query(
                    `INSERT INTO resource_image_analyses
                        (image_id, model, model_version, input_hash, reuse_scope_hash, prompt_version,
                            schema_version, taxonomy_version, analysis_version, state)
                     VALUES ($1::uuid, 'test-model', 'v1', $2, $3, 'p1', 's1', 't1', 1, $4) RETURNING id`,
                    [fixture.blobId, String(index).repeat(64), 'b'.repeat(64), state],
                )).rows[0].id);
                await assert.rejects(
                    () => adoptImageAnalysis(db, analysisId, fixture.usageId),
                    (error: unknown) => (error as { code?: string }).code === 'IMAGE_ANALYSIS_NOT_ADOPTABLE',
                    `${state} 状态的分析不得被采纳`,
                );
            }
        });
    });
});

test('P1-03：推理失败时分析记录标记 failed，仍不可采纳', async () => {
    await withUploadDir(async uploadDir => {
        await withScratchDatabase(async db => {
            const fixture = await prepareFixture(db, uploadDir);
            await writeAiSettings(db, fixture.sourceId);
            const enqueued = await enqueueImageAnalysis({ db, usageId: fixture.usageId });

            // 模型返回不合法 JSON → 校验失败 → 分析记录标记 failed。
            const calls: OllamaCall[] = [];
            const manager = new AiManager({ database: db, fetchImpl: fakeOllama(calls, 'not-json') });
            const tick = await manager.runOnce();
            assert.equal(tick.outcome, 'failed');

            const analysis = await getImageAnalysis(db, enqueued.analysis.id);
            assert.equal(analysis?.state, 'failed');
            await assert.rejects(
                () => adoptImageAnalysis(db, enqueued.analysis.id, fixture.usageId),
                (error: unknown) => (error as { code?: string }).code === 'IMAGE_ANALYSIS_NOT_ADOPTABLE',
            );
        });
    });
});

test('P1-03：缺能力时明确失败，不静默返回成功', async () => {
    await withUploadDir(async uploadDir => {
        await withScratchDatabase(async db => {
            const fixture = await prepareFixture(db, uploadDir);

            await writeAiSettings(db, fixture.sourceId, { enabled: false });
            await assert.rejects(
                () => enqueueImageAnalysis({ db, usageId: fixture.usageId }),
                (error: unknown) => (error as { code?: string }).code === 'AI_GLOBAL_DISABLED',
            );

            await writeAiSettings(db, fixture.sourceId, { allowImageAnalysis: false });
            await assert.rejects(
                () => enqueueImageAnalysis({ db, usageId: fixture.usageId }),
                (error: unknown) => (error as { code?: string }).code === 'AI_CAPABILITY_DISABLED',
            );

            await writeAiSettings(db, fixture.sourceId, { visionModel: '' });
            await assert.rejects(
                () => enqueueImageAnalysis({ db, usageId: fixture.usageId }),
                (error: unknown) => (error as { code?: string }).code === 'AI_MODEL_NOT_CONFIGURED',
            );

            // 一次都没有入队：缺能力时不产生任何任务。
            const jobs = await db.query<{ count: string }>('SELECT count(*) FROM resource_ai_jobs');
            assert.equal(Number(jobs.rows[0].count), 0);
        });
    });
});
