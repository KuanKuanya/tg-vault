import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import pg from 'pg';
import test, { after, before } from 'node:test';
import { migrateDatabase } from '../db/migrations.js';
import { EVALUATOR_VERSION } from '../services/resource/shadowEvaluator.js';
import { DriveAccounts } from '../services/pan/driveAccounts.js';
import type { Drives } from '../services/pan/cloudSave.js';
import { SessionExpired, type NativeProvider } from '../services/pan/nativeDrive.js';

const baseDatabaseUrl = process.env.DATABASE_URL;
if (!baseDatabaseUrl) throw new Error('DATABASE_URL must point to the disposable PostgreSQL 16 test service');
const parsedBaseDatabaseUrl = new URL(baseDatabaseUrl);
if (parsedBaseDatabaseUrl.hostname !== '127.0.0.1' || parsedBaseDatabaseUrl.port !== '65390' || parsedBaseDatabaseUrl.pathname !== '/postgres') {
    throw new Error('HTTP test database must be the isolated PostgreSQL service at 127.0.0.1:65390/postgres');
}

const adminPool = new pg.Pool({ connectionString: baseDatabaseUrl });
const testDatabaseName = `tgvault_http_${randomBytes(10).toString('hex')}`;
const testDatabaseUrl = new URL(baseDatabaseUrl);
testDatabaseUrl.pathname = `/${testDatabaseName}`;
let applicationPool: pg.Pool | undefined;
let server: ReturnType<ReturnType<typeof express>['listen']> | undefined;
let secretDirectory = '';
let baseUrl = '';
let authorization = '';
let otherAuthorization = '';
let accountId = 'fixture-id';
let expired = false;
let writes = 0;
/** 回放评测用的进程内假 Ollama（M7-S4）。 */
let fakeOllama: FakeOllama;
let fakeOllamaBaseUrl = '';
/**
 * 转存 worker 的模块级依赖会加载数据库连接池，连接池在模块求值时读取 DATABASE_URL。
 * 因此必须在临时库就绪、`DATABASE_URL` 指向临时库之后再动态载入，
 * 否则连接池会绑定到基础库（空库），用例就会报「relation system_settings does not exist」。
 */
let runNextSave!: (database: pg.Pool, source: Drives | DriveAccounts) => Promise<void>;
const provider: NativeProvider = {
    async start() {
        return { qrImage: 'data:image/png;base64,fixture', poll: async () => ({ status: 'confirmed', credential: 'secret-fixture' }) };
    },
    async identify(credential) {
        assert.equal(credential, 'secret-fixture');
        if (expired) throw new SessionExpired();
        return { id: accountId, name: 'Fixture' };
    },
    drive(label, credential) {
        assert.equal(credential, 'secret-fixture');
        return { label, async inspect() {
            if (expired) throw new SessionExpired();
            return { count: 1 };
        }, async save() { writes++; }, async verify() { return true; } };
    },
};
const native = { baidu: provider, quark: provider };

/** 回放评测样本（带标注）。 */
interface EvalFixture {
    id: string;
    title: string;
    summary: string;
    body: string[];
    truth: {
        title: string | null;
        description: string | null;
        resourceType: string | null;
        category: string | null;
        releaseYear: number | null;
        tags: string[];
    };
}

const EVAL_FIXTURES: EvalFixture[] = [
    { id: 'e01', title: '长安十二时辰', summary: '古装悬疑剧', body: ['第一集 故事开始', '2024年上映 高清 1080P'],
        truth: { title: '长安十二时辰', description: '古装悬疑剧', resourceType: '影视', category: '电视剧', releaseYear: 2024, tags: ['古装', '悬疑'] } },
    { id: 'e02', title: '星河归途', summary: '玄幻修真小说', body: ['连载中 每周更新', '2023年完结'],
        truth: { title: '星河归途', description: '玄幻修真小说', resourceType: '小说', category: '小说', releaseYear: 2023, tags: ['玄幻', '修真'] } },
    { id: 'e03', title: '数据分析实战', summary: '编程课程 附源码', body: ['共 32 讲', '2022年录制'],
        truth: { title: '数据分析实战', description: '编程课程 附源码', resourceType: '课程', category: '课程', releaseYear: 2022, tags: ['编程', '课程'] } },
    { id: 'e04', title: '独立游戏合集', summary: '解谜游戏工具包', body: ['含 12 款独立游戏', '2021年整理'],
        truth: { title: '独立游戏合集', description: '解谜游戏工具包', resourceType: '游戏', category: '游戏', releaseYear: 2021, tags: ['解谜', '游戏'] } },
    { id: 'e05', title: '桌面效率工具箱', summary: '绿色软件 免安装', body: ['Windows 版本', '2020年更新'],
        truth: { title: '桌面效率工具箱', description: '绿色软件 免安装', resourceType: '软件', category: '软件', releaseYear: 2020, tags: ['绿色软件', '工具'] } },
    { id: 'e06', title: '山河故人', summary: '剧情电影', body: ['正片 1080P', '2019年上映'],
        truth: { title: '山河故人', description: '剧情电影', resourceType: '影视', category: '电影', releaseYear: 2019, tags: ['剧情', '电影'] } },
    { id: 'e07', title: '重生之都市商战', summary: '短剧 竖屏', body: ['共 80 集', '2024年上线'],
        truth: { title: '重生之都市商战', description: '短剧 竖屏', resourceType: '影视', category: '电视剧', releaseYear: 2024, tags: ['短剧', '都市'] } },
    { id: 'e08', title: '云端档案', summary: '国创动画', body: ['正片 12 集', '2023年开播'],
        truth: { title: '云端档案', description: '国创动画', resourceType: '影视', category: '动漫', releaseYear: 2023, tags: ['动画', '国创'] } },
    { id: 'e09', title: '山海拾遗', summary: '纪录片', body: ['正片 6 集', '2022年上线'],
        truth: { title: '山海拾遗', description: '纪录片', resourceType: '影视', category: '电影', releaseYear: 2022, tags: ['纪录片'] } },
    { id: 'e10', title: '编程入门手册', summary: '电子书', body: ['共 120 页', '2021年发布'],
        truth: { title: '编程入门手册', description: '电子书', resourceType: '课程', category: '课程', releaseYear: 2021, tags: ['编程', '电子书'] } },
];

/** 从用户消息里解析出编号行（与 buildAiInput 的行号一致）。 */
function parseMaterialLines(userContent: string): string[] {
    const match = /<material>\n([\s\S]*?)\n<\/material>/.exec(userContent);
    if (!match) return [];
    return match[1].split('\n').map(line => line.replace(/^L\d+:\s*/, ''));
}

/** 为某个值找一条有效证据。 */
function evidenceFor(lines: string[], needle: string): Array<{ line: number; quote: string }> {
    const index = lines.findIndex(line => line.includes(needle));
    if (index < 0) return lines.length ? [{ line: 1, quote: lines[0] }] : [];
    return [{ line: index + 1, quote: needle }];
}

/** 构造合法的 enrich 输出。 */
function buildEnrichResponse(fixture: EvalFixture, lines: string[]): string {
    const truth = fixture.truth;
    return JSON.stringify({
        title: { value: truth.title, confidence: 0.9, evidence: evidenceFor(lines, truth.title ?? '') },
        description: { value: truth.description, confidence: 0.85, evidence: evidenceFor(lines, truth.description ?? '') },
        resourceType: { value: truth.resourceType, confidence: 0.9, evidence: evidenceFor(lines, truth.title ?? '') },
        category: { value: truth.category, confidence: 0.8, evidence: evidenceFor(lines, truth.description ?? '') },
        releaseYear: { value: truth.releaseYear, confidence: 0.9, evidence: truth.releaseYear ? evidenceFor(lines, String(truth.releaseYear)) : [] },
        tags: truth.tags.map(tag => ({ value: tag, confidence: 0.8, evidence: evidenceFor(lines, truth.title ?? '') })),
        flags: [],
        abstain: [],
    });
}

/** 进程内假 Ollama：只服务 /api/tags 与 /api/chat。 */
class FakeOllama {
    readonly server: Server;
    readonly calls: Array<{ path: string; raw: string }> = [];

    constructor() {
        this.server = createServer((req, res) => { void this.handle(req, res); });
    }

    async listen(): Promise<string> {
        this.server.listen(0, '127.0.0.1');
        await once(this.server, 'listening');
        const address = this.server.address();
        if (!address || typeof address === 'string') throw new Error('假 Ollama 未绑定端口');
        return `http://127.0.0.1:${address.port}`;
    }

    async close(): Promise<void> {
        this.server.close();
        await once(this.server, 'close');
    }

    private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const raw = Buffer.concat(chunks).toString('utf8');
        this.calls.push({ path: req.url ?? '', raw });
        if ((req.url ?? '').startsWith('/api/tags')) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                models: [{ name: 'qwen2.5:7b-instruct', size: 4_000_000_000, digest: 'sha256:fake-digest' }],
            }));
            return;
        }
        const body = raw ? JSON.parse(raw) as { messages?: Array<{ role: string; content: string }> } : {};
        const userContent = (body.messages ?? []).filter(message => message.role === 'user')
            .map(message => message.content).join('\n');
        const lines = parseMaterialLines(userContent);
        const fixture = EVAL_FIXTURES.find(item => lines.some(line => line.includes(item.title)));
        const content = fixture ? buildEnrichResponse(fixture, lines) : JSON.stringify({ abstain: ['没有匹配到样本'] });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            model: 'qwen2.5:7b-instruct',
            message: { role: 'assistant', content },
            prompt_eval_count: 100,
            eval_count: 50,
            total_duration: 1_000_000,
            done: true,
        }));
    }
}

before(async () => {
    const version = Number((await adminPool.query('SHOW server_version_num')).rows[0].server_version_num);
    if (Math.floor(version / 10_000) !== 16) throw new Error('HTTP test service must run PostgreSQL 16');
    await adminPool.query(`CREATE DATABASE "${testDatabaseName}" TEMPLATE template0`);
    applicationPool = new pg.Pool({ connectionString: testDatabaseUrl.toString() });
    await migrateDatabase(applicationPool, { replay: true });
    await applicationPool.end();

    process.env.DATABASE_URL = testDatabaseUrl.toString();
    process.env.SESSION_SECRET = 'resource-automation-http-test-session-secret';
    process.env.STORAGE_CREDENTIALS_SECRET = 'resource-automation-http-test-credentials-secret';
    secretDirectory = await mkdtemp(path.join(os.tmpdir(), 'tgvault-automation-http-'));
    process.env.TG_VAULT_SECRET_DIR = secretDirectory;

    const [{ default: resourceAutomationRouter }, { cloudSaveRouter }, { pool }, { createInitialAdminCredentials }, { hashWebSessionToken }, { writeAiConfig }] = await Promise.all([
        import('./resourceAutomation.js'),
        import('./resourceCloudSaves.js'),
        import('../db/index.js'),
        import('../utils/authSettings.js'),
        import('../services/webSessionStore.js'),
        import('../services/resource/aiConfigService.js'),
        // 转存 worker 必须在 DATABASE_URL 指向临时库之后再载入（见 runNextSave 声明处的说明）。
        import('../services/resource/cloudSaveWorker.js').then(module => {
            runNextSave = module.runNextSave;
        }),
    ]);
    applicationPool = pool;
    // 回放评测需要可达的模型：启动进程内假 Ollama 并把 AI 指向它。
    fakeOllama = new FakeOllama();
    fakeOllamaBaseUrl = await fakeOllama.listen();
    await writeAiConfig({
        enabled: true, baseUrl: fakeOllamaBaseUrl,
        textModel: 'qwen2.5:7b-instruct', visionModel: 'qwen2.5-vl:7b', allowImageAnalysis: false,
    }, pool);
    await createInitialAdminCredentials('A1-resource-http-test-password');
    const token = 'a1-resource-automation-http-test-token';
    authorization = `Bearer ${token}`;
    const otherToken = randomUUID();
    otherAuthorization = `Bearer ${otherToken}`;
    await pool.query(`INSERT INTO web_sessions (token_hash, expires_at) VALUES ($1, NOW() + INTERVAL '1 hour')`, [hashWebSessionToken(otherToken)]);
    await pool.query('INSERT INTO web_sessions (token_hash, expires_at) VALUES ($1, NOW() + INTERVAL \'1 hour\')', [hashWebSessionToken(token)]);

    const app = express();
    app.use(express.json());
    app.use('/api', resourceAutomationRouter);
    app.use('/api/resource-cloud-saves', cloudSaveRouter(pool, new DriveAccounts(pool, {}, native)));
    app.use('/api/resource-cloud-saves-configured-test', cloudSaveRouter(pool, new DriveAccounts(pool, { quark: {
        label: 'test', inspect: async () => ({ count: 1 }), save: async () => undefined, verify: async () => true,
    } }, native)));
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('HTTP test server did not bind a TCP port');
    baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
    if (fakeOllama) await fakeOllama.close();
    if (server) {
        server.close();
        await once(server, 'close');
    }
    await applicationPool?.end();
    await adminPool.query(`DROP DATABASE IF EXISTS "${testDatabaseName}" WITH (FORCE)`);
    await adminPool.end();
    if (secretDirectory) await rm(secretDirectory, { recursive: true, force: true });
    process.env.DATABASE_URL = baseDatabaseUrl;
});

test('resource automation HTTP auth, idempotency, version conflicts, pagination, and validation', async () => {
    const unauthorized = await fetch(`${baseUrl}/api/resource-automation/gates`);
    assert.equal(unauthorized.status, 401);
    assert.deepEqual(await unauthorized.json(), { error: '未授权访问' });

    const listUrl = `${baseUrl}/api/resource-automation/gates?scopeKey=global&limit=1&offset=0`;
    const emptyList = await fetch(listUrl, { headers: { Authorization: authorization } });
    assert.equal(emptyList.status, 200);
    assert.deepEqual(await emptyList.json(), {
        current: { scopeKey: 'global', gateVersion: 0, mode: 'paused', policyRevisionId: null, afterMessageId: null, updatedAt: null },
        latestGateVersion: 0, items: [], total: 0, limit: 1, offset: 0,
    });

    const idempotencyKey = '00000000-0000-4000-8000-000000000001';
    const gateRequest = {
        scopeKey: 'global', expectedGateVersion: 0, mode: 'paused', reason: 'HTTP acceptance pause',
    };
    const postGate = () => fetch(`${baseUrl}/api/resource-automation/gates`, {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
        body: JSON.stringify(gateRequest),
    });
    const firstWrite = await postGate();
    assert.equal(firstWrite.status, 201);
    const firstRequestId = firstWrite.headers.get('x-request-id');
    assert.ok(firstRequestId);
    assert.equal(firstWrite.headers.get('idempotency-replayed'), null);
    const firstBody = await firstWrite.json();
    assert.equal(firstBody.gateVersion, 1);

    const replay = await postGate();
    assert.equal(replay.status, 201);
    assert.equal(replay.headers.get('idempotency-replayed'), 'true');
    assert.deepEqual(await replay.json(), firstBody);

    const conflictingReuse = await fetch(`${baseUrl}/api/resource-automation/gates`, {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
        body: JSON.stringify({ ...gateRequest, reason: 'different intent' }),
    });
    assert.equal(conflictingReuse.status, 409);
    assert.equal((await conflictingReuse.json()).code, 'IDEMPOTENCY_CONFLICT');

    const staleVersion = await fetch(`${baseUrl}/api/resource-automation/gates`, {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json', 'Idempotency-Key': '00000000-0000-4000-8000-000000000002' },
        body: JSON.stringify({ ...gateRequest, reason: 'stale version' }),
    });
    assert.equal(staleVersion.status, 409);
    assert.equal((await staleVersion.json()).code, 'GATE_VERSION_CONFLICT');

    const populatedList = await fetch(listUrl, { headers: { Authorization: authorization } });
    assert.equal(populatedList.status, 200);
    const populatedListBody = await populatedList.json();
    assert.equal(populatedListBody.current.gateVersion, 1);
    assert.equal(populatedListBody.current.mode, 'paused');
    assert.equal(populatedListBody.latestGateVersion, 1);
    assert.equal(populatedListBody.items.length, 1);
    assert.equal(populatedListBody.items[0].requestId, firstRequestId);
    assert.equal(populatedListBody.total, 1);
    assert.equal(populatedListBody.limit, 1);
    assert.equal(populatedListBody.offset, 0);

    const invalidPage = await fetch(`${baseUrl}/api/resource-automation/gates?scopeKey=global&limit=101`, {
        headers: { Authorization: authorization },
    });
    assert.equal(invalidPage.status, 400);
    assert.equal((await invalidPage.json()).code, 'INVALID_INPUT');

    const database = applicationPool!;
    const sourceId = String((await database.query(`INSERT INTO resource_sources (kind, name)
        VALUES ('http-test', 'Automation HTTP fixture') RETURNING id`)).rows[0].id);
    const now = Date.now();
    const policy = {
        scope: {
            siteKey: 'default', resourceTypes: ['课程'],
            validFrom: new Date(now - 86_400_000).toISOString(), validUntil: new Date(now + 365 * 86_400_000).toISOString(),
        },
        actions: { analyzeLocal: 'allow', copy: 'allow', redistribute: 'review' },
        rightsEvidence: {
            ref: '12345678-1234-4123-8123-123456789abc', actions: ['analyzeLocal', 'copy'],
            validFrom: new Date(now - 86_400_000).toISOString(), validUntil: new Date(now + 365 * 86_400_000).toISOString(),
        },
    };
    const savePolicy = await fetch(`${baseUrl}/api/resource-sources/${sourceId}/automation-policy`, {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json', 'Idempotency-Key': '00000000-0000-4000-8000-000000000003' },
        body: JSON.stringify({ expectedRevision: 0, policy, reason: 'HTTP preview fixture' }),
    });
    assert.equal(savePolicy.status, 201);
    const policyRevisionId = (await savePolicy.json()).policyRevisionId;
    assert.ok(policyRevisionId);

    const postGateMode = async (scopeKey: string, expectedGateVersion: number, idempotencyKey: string, extra: Record<string, unknown> = {}) => fetch(
        `${baseUrl}/api/resource-automation/gates`, {
            method: 'POST',
            headers: { Authorization: authorization, 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
            body: JSON.stringify({ scopeKey, expectedGateVersion, mode: 'shadow', reason: 'HTTP preview and replay fixture', ...extra }),
        },
    );
    const globalShadow = await postGateMode('global', 1, '00000000-0000-4000-8000-000000000004');
    assert.equal(globalShadow.status, 201);
    const siteShadow = await postGateMode('site:default', 0, '00000000-0000-4000-8000-000000000005');
    assert.equal(siteShadow.status, 201);
    const sourceShadow = await postGateMode(`source:${sourceId}`, 0, '00000000-0000-4000-8000-000000000006', {
        policyRevisionId, afterMessageId: 0,
    });
    assert.equal(sourceShadow.status, 201);

    const fingerprint = `sha256:${'b'.repeat(64)}`;
    const candidateId = String((await database.query(`INSERT INTO resource_candidates
        (source_id, external_key, title, description, resource_type, status, ingest_fingerprint)
        VALUES ($1, 'http-fixture-resource', 'Fixture course', 'Fixture description', '课程', 'reviewing', $2)
        RETURNING id`, [sourceId, fingerprint])).rows[0].id);
    const snapshot = {
        analyzed: true, resourceType: '课程', titlePresent: true, descriptionPresent: true,
        providers: ['baidu'], linkCount: 1, shareCodeConflict: false,
        fieldSources: ['candidate.resourceType', 'candidate.title', 'candidate.description', 'candidate.sources'],
    };
    const revisionId = String((await database.query(`INSERT INTO resource_source_revisions
        (candidate_id, revision, source_id, message_id, part_index, input_fingerprint, parser_version,
         snapshot_version, snapshot, evaluated_at, global_gate_version, site_gate_version, source_gate_version,
         policy_revision_id, evaluator_version)
        VALUES ($1, 1, $2, 100, 0, $3, 'http-test-parser', 1, $4::jsonb, NOW(), 2, 1, 1, $5, $6)
        RETURNING id`, [candidateId, sourceId, fingerprint, JSON.stringify(snapshot), policyRevisionId, EVALUATOR_VERSION])).rows[0].id);
    const outOfScopeRevisionId = String((await database.query(`INSERT INTO resource_source_revisions
        (candidate_id, revision, source_id, message_id, part_index, input_fingerprint, parser_version,
         snapshot_version, snapshot, evaluated_at, global_gate_version, site_gate_version, source_gate_version,
         policy_revision_id, evaluator_version)
        VALUES ($1, 2, $2, 101, 0, $3, 'http-test-parser', 1,
            jsonb_set($4::jsonb, '{resourceType}', '"影视"'::jsonb), NOW(), 2, 1, 1, $5, $6)
        RETURNING id`, [candidateId, sourceId, fingerprint, JSON.stringify(snapshot), policyRevisionId, EVALUATOR_VERSION])).rows[0].id);

    const preview = await fetch(`${baseUrl}/api/resource-sources/${sourceId}/automation-policy/preview`, {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({ policy, sourceRevisionIds: [revisionId] }),
    });
    const previewBody = await preview.json();
    assert.equal(preview.status, 200, JSON.stringify(previewBody));
    assert.equal(previewBody.sampleCount, 1);
    assert.equal(previewBody.summaryCounts.eligible_for_next_gate, 1);
    assert.equal(previewBody.insufficientCount, 0);

    const outOfScopePreview = await fetch(`${baseUrl}/api/resource-sources/${sourceId}/automation-policy/preview`, {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({ policy, sourceRevisionIds: [outOfScopeRevisionId] }),
    });
    assert.equal(outOfScopePreview.status, 403);
    assert.equal((await outOfScopePreview.json()).code, 'FORBIDDEN');

    const replayRequest = await fetch(`${baseUrl}/api/resource-shadow-assessments/replay`, {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json', 'Idempotency-Key': '00000000-0000-4000-8000-000000000007' },
        body: JSON.stringify({ sourceId, sourceRevisionIds: [revisionId], reason: 'HTTP replay fixture' }),
    });
    assert.equal(replayRequest.status, 201);
    const replayBody = await replayRequest.json();
    assert.equal(replayBody.count, 1);
    assert.equal(replayBody.assessmentIds.length, 1);
    assert.ok(replayBody.replayBatchId);

    const replayAssessments = await fetch(`${baseUrl}/api/resource-shadow-assessments?replayBatchId=${replayBody.replayBatchId}&limit=10&offset=0`, {
        headers: { Authorization: authorization },
    });
    assert.equal(replayAssessments.status, 200);
    const replayAssessmentsBody = await replayAssessments.json();
    assert.equal(replayAssessmentsBody.total, 1);
    assert.equal(replayAssessmentsBody.items.length, 1);
    assert.equal(replayAssessmentsBody.items[0].replayBatchId, replayBody.replayBatchId);

    const caseKey = `sha256:${'c'.repeat(64)}`;
    const caseId = String((await database.query(`INSERT INTO resource_review_cases
        (case_key, cycle, source_id, policy_revision_id, reason_code, action, scope_kind, scope_id, version)
        VALUES ($1, 1, $2, $3, 'REVIEW_REQUIRED', 'redistribute', 'source', $2, 4) RETURNING id`,
    [caseKey, sourceId, policyRevisionId])).rows[0].id);
    await database.query(`INSERT INTO resource_review_case_members (case_id, case_key, assessment_id, candidate_id)
        VALUES ($1, $2, $3, $4)`, [caseId, caseKey, replayBody.assessmentIds[0], candidateId]);

    const resolveCase = (expectedVersion: number, idempotencyKey: string) => fetch(`${baseUrl}/api/resource-review-cases/${caseId}/resolve`, {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
        body: JSON.stringify({ expectedVersion, decision: 'resolve', reason: 'HTTP case resolution' }),
    });
    const caseVersionConflict = await resolveCase(3, '00000000-0000-4000-8000-000000000008');
    assert.equal(caseVersionConflict.status, 409);
    const conflictBody = await caseVersionConflict.json();
    assert.equal(conflictBody.code, 'CASE_VERSION_CONFLICT');
    assert.equal(conflictBody.currentVersion, 4);

    const resolution = await resolveCase(4, '00000000-0000-4000-8000-000000000009');
    assert.equal(resolution.status, 200);
    const resolutionBody = await resolution.json();
    assert.equal(resolutionBody.id, caseId);
    assert.equal(resolutionBody.state, 'resolved');
    assert.equal(resolutionBody.version, 5);
});

test('evaluation replay gate records a run, lists it and exposes its detail', async () => {
    const unauthorized = await fetch(`${baseUrl}/api/resource-automation/evaluation-runs`);
    assert.equal(unauthorized.status, 401);

    const dataset = EVAL_FIXTURES.map(fixture => ({
        id: fixture.id, kind: 'text',
        input: { title: fixture.title, summary: fixture.summary, body: fixture.body.join('\n') },
        truth: fixture.truth,
    }));
    const runKey = `replay:http:${randomUUID()}`;
    const postReplay = () => fetch(`${baseUrl}/api/resource-automation/evaluation-runs`, {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({ task: 'enrich', runKey, dataset, reason: 'HTTP replay fixture' }),
    });

    const created = await postReplay();
    const createdText = await created.text();
    assert.equal(created.status, 201, createdText);
    const createdBody = JSON.parse(createdText) as {
        run: { id: string; runKey: string; verdict: string; blockerCode: string | null; sampleCount: number; modelDigest: string };
        reused: boolean;
    };
    assert.equal(createdBody.run.verdict, 'passed');
    assert.equal(createdBody.run.blockerCode, null);
    assert.equal(createdBody.run.sampleCount, 10);
    assert.equal(createdBody.run.runKey, runKey);
    assert.equal(createdBody.reused, false);

    // 幂等：同一 run_key 复用既有记录（不重复回放）。
    const replayed = await postReplay();
    assert.equal(replayed.status, 200);
    const replayedBody = await replayed.json();
    assert.equal(replayedBody.reused, true);
    assert.equal(replayedBody.run.id, createdBody.run.id);

    const listed = await fetch(`${baseUrl}/api/resource-automation/evaluation-runs?task=enrich&verdict=passed&limit=10&offset=0`, {
        headers: { Authorization: authorization },
    });
    assert.equal(listed.status, 200);
    const listedBody = await listed.json();
    assert.ok(listedBody.total >= 1);
    const item = listedBody.items.find((row: { runKey: string }) => row.runKey === runKey);
    assert.ok(item, '列表必须能读到刚回放的运行');
    assert.equal(item.id, createdBody.run.id);

    const detail = await fetch(`${baseUrl}/api/resource-automation/evaluation-runs/${createdBody.run.id}`, {
        headers: { Authorization: authorization },
    });
    assert.equal(detail.status, 200);
    const detailBody = await detail.json();
    assert.equal(detailBody.run.runKey, runKey);
    assert.equal(detailBody.run.verdict, 'passed');
    assert.equal(detailBody.run.modelDigest, 'sha256:fake-digest');

    const missing = await fetch(`${baseUrl}/api/resource-automation/evaluation-runs/${randomUUID()}`, {
        headers: { Authorization: authorization },
    });
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).code, 'NOT_FOUND');

    const invalid = await fetch(`${baseUrl}/api/resource-automation/evaluation-runs`, {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({ task: 'enrich', runKey, dataset: [] }),
    });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).code, 'INVALID_INPUT');

    // 写操作写审计。
    const audits = await applicationPool!.query(`SELECT action, actor_id FROM resource_audit_events
        WHERE entity_type = 'resource_evaluation_run' AND entity_id = $1`, [createdBody.run.id]);
    assert.equal(audits.rowCount, 1);
    assert.equal(audits.rows[0].action, 'evaluation_replay_run');
    assert.equal(audits.rows[0].actor_id, 'web-admin');
});

test('cloud-save API requires the web-admin session and keeps preview available without external accounts', async () => {
    const unauthorized = await fetch(`${baseUrl}/api/resource-cloud-saves`);
    assert.equal(unauthorized.status, 401);
    const request = (path: string, body?: object) => fetch(`${baseUrl}/api/resource-cloud-saves${path}`, {
        method: body ? 'POST' : 'GET', headers: { authorization, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
    });
    const overviewResponse = await request('');
    assert.equal(overviewResponse.status, 200);
    const overview = await overviewResponse.json() as { accounts: object; tasks: unknown[] };
    assert.deepEqual(overview.accounts, {});
    assert.deepEqual(overview.tasks, []);
    const input = { ids: [randomUUID()], provider: 'quark', folder: '/Private Test' };
    const previewResponse = await request('/preview', input);
    assert.equal(previewResponse.status, 200);
    const preview = await previewResponse.json() as { queued: number; token: string; items: unknown[] };
    assert.equal(preview.queued, 0);
    assert.deepEqual(preview.items, []);
    assert.match(preview.token, /^[a-f0-9]{64}$/);
    assert.equal((await request('/preview', { ...input, token: preview.token })).status, 400);
    assert.equal((await request('/submit', { ...input, token: preview.token })).status, 409);

    const completedId = randomBytes(32).toString('hex');
    await applicationPool!.query(`INSERT INTO transfer_tasks (source_type,id,kind,title,status,stage,target_provider,target_folder,payload)
        VALUES ('resource_cloud_save',$1,'private_copy','Manual check','unknown','unknown','quark','/private', $2::jsonb)`,
    [completedId, JSON.stringify({ account: 'test', candidateId: randomUUID(), shareHash: 'a'.repeat(64) })]);
    assert.equal((await request(`/${completedId}/complete`, {})).status, 200);
    const marked = await applicationPool!.query(`SELECT status,progress,error FROM transfer_tasks WHERE source_type='resource_cloud_save' AND id=$1`, [completedId]);
    assert.deepEqual(marked.rows[0], { status: 'completed', progress: '100.00', error: null });

    const retriedId = randomBytes(32).toString('hex');
    await applicationPool!.query(`INSERT INTO transfer_tasks (source_type,id,kind,title,status,stage,target_provider,target_folder,payload)
        VALUES ('resource_cloud_save',$1,'private_copy','Empty check','unknown','unknown','quark','/private', $2::jsonb)`,
    [retriedId, JSON.stringify({ account: 'test', candidateId: randomUUID(), shareHash: 'b'.repeat(64) })]);
    assert.equal((await request(`/${retriedId}/retry`, {})).status, 200);
    const retried = await applicationPool!.query(`SELECT status,stage,target_folder FROM transfer_tasks WHERE source_type='resource_cloud_save' AND id=$1`, [retriedId]);
    assert.equal(retried.rows[0].status, 'pending');
    assert.equal(retried.rows[0].stage, 'waiting');
    assert.match(retried.rows[0].target_folder, /^\/private\/retry-[0-9a-f]{8}$/);
    assert.equal((await request(`/${retriedId}/cancel`, {})).status, 200);
    assert.equal((await applicationPool!.query(`SELECT status FROM transfer_tasks WHERE source_type='resource_cloud_save' AND id=$1`, [retriedId])).rows[0].status, 'cancelled');
});

test('changing an automatic save folder cancels only queued tasks from that source', async () => {
    const request = (body: object) => fetch(`${baseUrl}/api/resource-cloud-saves-configured-test/rules`, {
        method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const database = applicationPool!;
    const sourceId = String((await database.query(`INSERT INTO resource_sources (kind, name, enabled)
        VALUES ('telegram', 'Cloud save rule fixture', true) RETURNING id`)).rows[0].id);
    const candidateId = String((await database.query(`INSERT INTO resource_candidates (source_id, external_key, title)
        VALUES ($1, 'cloud-save-rule-fixture', 'Cloud save rule fixture') RETURNING id`, [sourceId])).rows[0].id);

    const enable = await request({ sourceId, provider: 'quark', account: 'test', folder: '/Private One' });
    assert.equal(enable.status, 201);
    const firstRule = String((await database.query(`SELECT revision FROM resource_cloud_save_rules WHERE source_id=$1 AND provider='quark'`, [sourceId])).rows[0].revision);
    const taskId = randomBytes(32).toString('hex');
    await database.query(`INSERT INTO transfer_tasks (source_type,id,kind,title,status,stage,target_provider,target_folder,payload)
        VALUES ('resource_cloud_save',$1,'private_copy','Queued fixture','pending','waiting','quark','/Private One/item',$2::jsonb)`,
    [taskId, JSON.stringify({ account: 'test', candidateId, shareHash: 'c'.repeat(64), rule: firstRule })]);

    const update = await request({ sourceId, provider: 'quark', account: 'test', folder: '/Private Two' });
    assert.equal(update.status, 201);
    const task = (await database.query(`SELECT status,stage FROM transfer_tasks WHERE source_type='resource_cloud_save' AND id=$1`, [taskId])).rows[0];
    assert.deepEqual(task, { status: 'cancelled', stage: 'cancelled' });
    assert.equal((await database.query(`SELECT folder FROM resource_cloud_save_rules WHERE source_id=$1 AND provider='quark'`, [sourceId])).rows[0].folder, '/Private Two');
});

test('QR login is session-bound, encrypted, reconnectable and drives the private copy worker without a restart', async () => {
    const database = applicationPool!;
    const url = `${baseUrl}/api/resource-cloud-saves`;
    const post = (path: string, body: object, auth = authorization) => fetch(url + path, {
        method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const overview = async () => {
        const response = await fetch(url, { headers: { authorization } });
        const text = await response.text();
        assert.doesNotMatch(text, /secret-fixture|fixture-id|enc:v1:/);
        return JSON.parse(text);
    };
    const start = async () => {
        const response = await post('/login/start', { provider: 'baidu' });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        const { flowId } = await response.json() as { flowId: string };
        return { flowId };
    };
    assert.equal((await post('/login/start', { provider: 'baidu' }, '')).status, 401);
    const cancelled = await start();
    assert.equal((await post('/login/poll', cancelled, otherAuthorization)).status, 409);
    assert.equal((await post('/login/cancel', cancelled)).status, 200);
    assert.equal((await post('/login/poll', cancelled)).status, 409);
    const login = await start();
    assert.deepEqual(await (await post('/login/poll', login)).json(), { status: 'connected' });
    assert.equal((await post('/login/poll', login)).status, 409);
    const label = (await overview()).accounts.baidu;
    assert.match(label, /^Fixture · /);
    const stored = await database.query(`SELECT value FROM system_settings WHERE key='resource_cloud_account_baidu'`);
    assert.match(stored.rows[0].value, /enc:v1:/);
    assert.doesNotMatch(stored.rows[0].value, /secret-fixture/);
    const input = { provider: 'baidu', label };
    assert.equal((await post('/connection/probe', input)).status, 200);
    accountId = 'different-id';
    assert.deepEqual(await (await post('/login/poll', await start())).json(), { code: 'ACCOUNT_CHANGED' });
    accountId = 'fixture-id';
    const sourceId = (await database.query(`INSERT INTO resource_sources (kind,name) VALUES ('telegram','QR') RETURNING id`)).rows[0].id;
    const candidate = await database.query(`INSERT INTO resource_candidates (source_id, external_key, title, normalized_data)
        VALUES ($1, 'qr', 'QR', $2) RETURNING id`, [sourceId, { sources: [{ url: 'https://pan.baidu.com/s/1abcd?pwd=1234' }] }]);
    const selection = { provider: 'baidu', ids: [candidate.rows[0].id], folder: '/QR' };
    const preview = await (await post('/preview', selection)).json() as { token: string };
    const submitted = await (await post('/submit', { ...selection, token: preview.token })).json() as { queued: number };
    assert.equal(submitted.queued, 1);
    const worker = new DriveAccounts(database, {}, native);
    expired = true;
    await runNextSave(database, worker);
    assert.equal(writes, 0);
    assert.equal((await overview()).connections.baidu.status, 'expired');
    assert.equal((await overview()).accounts.baidu, undefined);
    expired = false;
    assert.equal((await post('/login/poll', await start())).status, 200);
    assert.equal((await overview()).accounts.baidu, label);
    await runNextSave(database, worker);
    assert.equal(writes, 1);
    assert.equal((await overview()).tasks.find((task: { provider: string }) => task.provider === 'baidu').status, 'completed');
    assert.equal((await post('/rules', { provider: 'baidu', account: label, folder: '/QR', sourceId })).status, 201);
    const stale = await start();
    assert.equal((await post('/connection/disconnect', input)).status, 200);
    assert.equal((await post('/login/poll', stale)).status, 409);
    assert.equal((await overview()).connections.baidu, undefined);
    assert.equal((await database.query(`SELECT 1 FROM resource_cloud_save_rules WHERE provider='baidu'`)).rowCount, 0);
});
