import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import pg from 'pg';
import test, { after, before } from 'node:test';
import { migrateDatabase } from '../db/migrations.js';
import { EVALUATOR_VERSION } from '../services/resource/shadowEvaluator.js';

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

    const [{ default: resourceAutomationRouter }, { pool }, { createInitialAdminCredentials }, { hashWebSessionToken }] = await Promise.all([
        import('./resourceAutomation.js'),
        import('../db/index.js'),
        import('../utils/authSettings.js'),
        import('../services/webSessionStore.js'),
    ]);
    applicationPool = pool;
    await createInitialAdminCredentials('A1-resource-http-test-password');
    const token = 'a1-resource-automation-http-test-token';
    authorization = `Bearer ${token}`;
    await pool.query('INSERT INTO web_sessions (token_hash, expires_at) VALUES ($1, NOW() + INTERVAL \'1 hour\')', [hashWebSessionToken(token)]);

    const app = express();
    app.use(express.json());
    app.use('/api', resourceAutomationRouter);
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
