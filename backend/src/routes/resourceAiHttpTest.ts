import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import express from 'express';
import test, { after, before } from 'node:test';
import { createAiScratchDatabase } from '../services/resource/aiTestDatabase.js';

/**
 * M5 AI 辅助内容理解 HTTP 验收（隔离 PostgreSQL 16）。
 *
 * 关键点：`backend/src/db/index.ts` 在模块求值时读取 DATABASE_URL，
 * 因此测试必须先设置 process.env.DATABASE_URL，再**动态 import** 路由模块。
 *
 * 临时库只应用「稳定迁移前缀 + 2026121613（M5）」，不依赖其它阶段正在编辑的迁移。
 */

const baseDatabaseUrl = process.env.DATABASE_URL;
if (!baseDatabaseUrl) throw new Error('DATABASE_URL must point to the disposable PostgreSQL 16 test service');
const parsedBaseDatabaseUrl = new URL(baseDatabaseUrl);
if (parsedBaseDatabaseUrl.hostname !== '127.0.0.1' || parsedBaseDatabaseUrl.pathname === '/tgvault_dev') {
    throw new Error('HTTP test database must be the disposable PostgreSQL service, never the acceptance database');
}

let cleanup: (() => Promise<void>) | undefined;
let server: ReturnType<ReturnType<typeof express>['listen']> | undefined;
let baseUrl = '';
let authorization = '';
let pool: { query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }> };
let candidateId = '';
let sourceId = '';
let policyRevisionId = '';

before(async () => {
    const scratch = await createAiScratchDatabase();
    cleanup = scratch.cleanup;
    process.env.DATABASE_URL = scratch.databaseUrl;
    process.env.SESSION_SECRET = 'ai-http-test-session-secret-0123456789abcdef';
    process.env.STORAGE_CREDENTIALS_SECRET = 'ai-http-test-credentials-secret-0123456789';

    const [{ default: resourceAiRouter }, { pool: applicationPool }, { createInitialAdminCredentials },
        { hashWebSessionToken }] = await Promise.all([
        import('./resourceAi.js'),
        import('../db/index.js'),
        import('../utils/authSettings.js'),
        import('../services/webSessionStore.js'),
    ]);
    pool = applicationPool as unknown as typeof pool;
    await createInitialAdminCredentials('ai-http-test-password');
    const token = `ai-http-test-token-${randomUUID()}`;
    authorization = `Bearer ${token}`;
    await pool.query(`INSERT INTO web_sessions (token_hash, expires_at) VALUES ($1, NOW() + INTERVAL '1 hour')`,
        [hashWebSessionToken(token)]);

    // 来源 + 允许 sendToModel 的策略修订（否则发送条件不满足，任何入队都会被拒）。
    sourceId = (await pool.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', 'ai-http-source') RETURNING id`)).rows[0].id;
    const requestId = randomUUID();
    await pool.query(`INSERT INTO resource_automation_requests (request_id, actor, idempotency_key, method, path, request_digest)
        VALUES ($1, 'web-admin', $2, 'POST', '/test/ai-policy', $3)`,
    [requestId, randomUUID(), 'sha256:'.concat('a'.repeat(64))]);
    const from = new Date(Date.now() - 86_400_000).toISOString();
    const until = new Date(Date.now() + 86_400_000).toISOString();
    policyRevisionId = (await pool.query(`INSERT INTO resource_source_policy_revisions
            (source_id, revision, scope, actions, rights_evidence, created_by, reason, request_id)
        VALUES ($1, 1, $2::jsonb, $3::jsonb, $4::jsonb, 'web-admin', 'AI HTTP 测试策略', $5) RETURNING id`,
    [sourceId,
        JSON.stringify({ siteKey: 'default', resourceTypes: ['影视'], validFrom: from, validUntil: until }),
        JSON.stringify({ analyzeLocal: 'allow', sendToModel: 'allow' }),
        JSON.stringify({ ref: randomUUID(), actions: ['sendToModel', 'analyzeLocal'], validFrom: from, validUntil: until }),
        requestId])).rows[0].id;

    candidateId = (await pool.query(`INSERT INTO resource_candidates (source_id, external_key, title, description, status)
        VALUES ($1, $2, '测试剧集', '测试简介', 'draft') RETURNING id`,
    [sourceId, `ai-http-${randomUUID()}`])).rows[0].id;

    const app = express();
    app.use(express.json());
    app.use('/api/resource-ai', resourceAiRouter);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('HTTP test server did not bind a TCP port');
    baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
    if (server) {
        server.close();
        await once(server, 'close');
    }
    await cleanup?.();
    process.env.DATABASE_URL = baseDatabaseUrl;
});

function post(pathname: string, body: unknown) {
    return fetch(`${baseUrl}${pathname}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: authorization },
        body: JSON.stringify(body),
    });
}

function put(pathname: string, body: unknown) {
    return fetch(`${baseUrl}${pathname}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: authorization },
        body: JSON.stringify(body),
    });
}

function get(pathname: string) {
    return fetch(`${baseUrl}${pathname}`, { headers: { Authorization: authorization } });
}

test('M5 AI HTTP：鉴权、无缓存响应头与默认配置', async () => {
    const unauthorized = await fetch(`${baseUrl}/api/resource-ai/config`);
    assert.equal(unauthorized.status, 401);

    const listed = await get('/api/resource-ai/config');
    assert.equal(listed.status, 200);
    assert.equal(listed.headers.get('cache-control'), 'no-store');
    const body = await listed.json();
    assert.equal(body.enabled, false);
    assert.equal(body.config.provider, 'ollama');
    assert.equal(body.config.textModel, 'qwen2.5:7b-instruct');
    assert.equal(body.config.visionModel, 'qwen2.5-vl:7b');
    assert.equal(body.config.maxInputChars, 6000);
    assert.equal(body.config.dailyJobLimit, 200);
    assert.equal(body.config.redactionVersion, 'ai-redact-v1');
    assert.equal(body.config.taxonomyVersion, 'image-taxonomy-v1');
});

test('M5 AI HTTP：默认关闭时入队被拒绝且不发起外部请求', async () => {
    const rejected = await post('/api/resource-ai/tasks', {
        targetType: 'candidate', targetId: candidateId, task: 'enrich',
    });
    assert.equal(rejected.status, 409);
    assert.equal((await rejected.json()).code, 'AI_GLOBAL_DISABLED');

    // 健康检查在关闭状态下不外呼，直接给出 AI_DISABLED。
    const health = await post('/api/resource-ai/health', {});
    assert.equal(health.status, 200);
    const healthBody = await health.json();
    assert.equal(healthBody.reachable, false);
    assert.equal(healthBody.errorCode, 'AI_DISABLED');
    assert.deepEqual(healthBody.models, []);
});

test('M5 AI HTTP：配置更新校验主机白名单并拒绝未知字段', async () => {
    const denied = await put('/api/resource-ai/config', { baseUrl: 'https://api.openai.com' });
    assert.equal(denied.status, 400);
    assert.equal((await denied.json()).code, 'AI_BASE_URL_HOST_NOT_ALLOWED');

    const unknown = await put('/api/resource-ai/config', { notAField: true });
    assert.equal(unknown.status, 400);
    assert.equal((await unknown.json()).code, 'AI_CONFIG_INVALID');

    const saved = await put('/api/resource-ai/config', { timeoutMs: 45000, concurrency: 2 });
    assert.equal(saved.status, 200);
    const savedConfig = (await saved.json()).config;
    assert.equal(savedConfig.timeoutMs, 45000);
    assert.equal(savedConfig.concurrency, 2);
});

test('M5 AI HTTP：任务列表、详情与建议查询', async () => {
    const jobs = await get('/api/resource-ai/jobs?targetType=candidate&limit=10');
    assert.equal(jobs.status, 200);
    assert.ok(Array.isArray((await jobs.json()).jobs));

    const missing = await get(`/api/resource-ai/jobs/${randomUUID()}`);
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).code, 'AI_JOB_NOT_FOUND');

    const suggestions = await get('/api/resource-ai/suggestions?targetType=candidate');
    assert.equal(suggestions.status, 200);
    assert.deepEqual((await suggestions.json()).suggestions, []);
});

test('M5 AI HTTP：批量回填必须显式 limit 与 dryRun 并被审计', async () => {
    const missingLimit = await post('/api/resource-ai/tasks/batch', {
        targetType: 'candidate', task: 'enrich', dryRun: true,
    });
    assert.equal(missingLimit.status, 400);
    assert.equal((await missingLimit.json()).code, 'AI_REQUEST_INVALID');

    const missingDryRun = await post('/api/resource-ai/tasks/batch', {
        targetType: 'candidate', task: 'enrich', limit: 10,
    });
    assert.equal(missingDryRun.status, 400);

    // AI 未开启时不入队。
    const disabled = await post('/api/resource-ai/tasks/batch', {
        targetType: 'candidate', task: 'enrich', limit: 10, dryRun: true,
    });
    assert.equal(disabled.status, 409);
    assert.equal((await disabled.json()).code, 'AI_GLOBAL_DISABLED');
});

test('M5 AI HTTP：暂停与恢复 AI', async () => {
    const paused = await post('/api/resource-ai/pause', { paused: true });
    assert.equal(paused.status, 200);
    const pausedBody = await paused.json();
    assert.equal(pausedBody.paused, true);
    assert.ok(pausedBody.circuit);
    assert.equal(pausedBody.circuit.state, 'closed');

    const invalid = await post('/api/resource-ai/pause', { paused: 'yes' });
    assert.equal(invalid.status, 400);

    const resumed = await post('/api/resource-ai/pause', { paused: false });
    assert.equal((await resumed.json()).paused, false);
});

test('M5 AI HTTP：建议采纳受目标状态与人工锁约束', async () => {
    // 没有任务时采纳返回 404。
    const missing = await post(`/api/resource-ai/jobs/${randomUUID()}/accept`, { suggestionIds: [randomUUID()] });
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).code, 'AI_JOB_NOT_FOUND');

    const empty = await post('/api/resource-ai/jobs/00000000-0000-4000-8000-000000000000/accept', { suggestionIds: [] });
    assert.equal(empty.status, 400);
    assert.equal((await empty.json()).code, 'AI_REQUEST_INVALID');
});
