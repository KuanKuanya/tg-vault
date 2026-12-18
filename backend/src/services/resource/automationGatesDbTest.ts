import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Pool, PoolClient } from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import { getGates, getPolicies, lockShadowGates, resolveActionGate, savePolicy, setGate } from './automationGates.js';
import { grayRolloutBucket, revokeGrayRelease, upsertGrayRelease, type GrayReleaseInput } from './grayReleaseService.js';
import type { AutomationPolicy } from './shadowEvaluator.js';

const policy: AutomationPolicy = {
    scope: {
        siteKey: 'default', resourceTypes: ['课程'],
        validFrom: '2026-12-01T00:00:00Z', validUntil: '2027-01-01T00:00:00Z',
    },
    actions: { analyzeLocal: 'allow', copy: 'allow', redistribute: 'review' },
    rightsEvidence: {
        ref: '12345678-1234-4123-8123-123456789abc', actions: ['analyzeLocal', 'copy'],
        validFrom: '2026-12-01T00:00:00Z', validUntil: '2027-01-01T00:00:00Z',
    },
};

async function request(client: PoolClient, id: string) {
    await client.query(`INSERT INTO resource_automation_requests
        (request_id, actor, idempotency_key, method, path, request_digest)
        VALUES ($1, 'web-admin', $1, 'POST', '/api/resource-automation/gates', $2)`,
    [id, `sha256:${'a'.repeat(64)}`]);
}

async function setGateRequest(database: Pool, input: Parameters<typeof setGate>[1], requestId: string) {
    const client = await database.connect();
    try {
        await client.query('BEGIN');
        await request(client, requestId);
        const result = await setGate(client, input, requestId);
        await client.query('UPDATE resource_automation_requests SET response_status = 201, response_body = $2::jsonb WHERE request_id = $1',
            [requestId, JSON.stringify(result)]);
        await client.query('COMMIT');
        return result;
    } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
    } finally { client.release(); }
}

test('policy revisions and three-level shadow gates are append-only and shareable by capture', async () => {
    await withScratchDatabase(async database => {
        const source = String((await database.query(`INSERT INTO resource_sources (kind, name)
            VALUES ('test', 'Automation') RETURNING id`)).rows[0].id);
        const initialClient = await database.connect();
        try { assert.equal(await lockShadowGates(initialClient, source), null); }
        finally { initialClient.release(); }

        const saveClient = await database.connect();
        let policyRevisionId = '';
        try {
            await saveClient.query('BEGIN');
            await request(saveClient, '00000000-0000-4000-8000-000000000001');
            const saved = await savePolicy(saveClient, source, { expectedRevision: 0, policy, reason: 'first' },
                '00000000-0000-4000-8000-000000000001');
            policyRevisionId = saved.policyRevisionId;
            await saveClient.query(`UPDATE resource_automation_requests SET response_status = 201, response_body = $2::jsonb
                WHERE request_id = $1`, ['00000000-0000-4000-8000-000000000001', JSON.stringify(saved)]);
            await saveClient.query('COMMIT');
        } catch (error) {
            await saveClient.query('ROLLBACK').catch(() => undefined);
            throw error;
        } finally { saveClient.release(); }

        for (const [index, scopeKey] of ['global', 'site:default', `source:${source}`].entries()) {
            await setGateRequest(database, {
                scopeKey, expectedGateVersion: 0, mode: 'shadow', reason: 'test gate',
                ...(scopeKey.startsWith('source:') ? { policyRevisionId, afterMessageId: 0 } : {}),
            }, `00000000-0000-4000-8000-00000000000${index + 2}`);
        }

        const client = await database.connect();
        try {
            await client.query('BEGIN');
            const locked = await lockShadowGates(client, source);
            assert.ok(locked);
            assert.equal(locked.policyRevisionId, policyRevisionId);
            assert.deepEqual(locked.policy, policy);
            assert.equal(locked.afterMessageId, 0);
            assert.equal(locked.globalVersion, 1);
            assert.equal(locked.siteVersion, 1);
            assert.equal(locked.sourceVersion, 1);
            await client.query('ROLLBACK');
        } finally { client.release(); }

        const listClient = await database.connect();
        let listing;
        try { listing = await getPolicies(listClient, source, 20, 0); }
        finally { listClient.release(); }
        assert.equal(listing.latestRevision, 1);
        assert.equal(listing.boundPolicyRevisionId, policyRevisionId);
        assert.equal(listing.items.length, 1);
        assert.equal(listing.gates.length, 3);

        const next = await setGateRequest(database, {
            scopeKey: `source:${source}`, expectedGateVersion: 1, mode: 'paused', reason: 'pause',
        }, '00000000-0000-4000-8000-000000000005');
        assert.equal(next.gateVersion, 2);
        const gatesClient = await database.connect();
        try { assert.equal((await getGates(gatesClient, `source:${source}`, 20, 0)).items.length, 2); }
        finally { gatesClient.release(); }

        await assert.rejects(database.query('UPDATE resource_source_policy_revisions SET reason = $2 WHERE id = $1',
            [policyRevisionId, 'changed']), /append-only/);
        await assert.rejects(database.query('UPDATE resource_automation_gate_events SET reason = $3 WHERE scope_key = $1 AND gate_version = $2',
            [`source:${source}`, 1, 'changed']), /append-only/);
        await assert.rejects(database.query('UPDATE resource_automation_requests SET path = $2 WHERE request_id = $1',
            ['00000000-0000-4000-8000-000000000001', '/changed']), /append-only/);
    });
});

/**
 * M7-S4 前置条件：把灰度档推进到 limited / full（允许真实执行）之前，
 * 该动作对应的 AI 任务必须有一条 verdict='passed' 的回放评测（§13.7）。
 */
async function seedPassedEvaluation(database: Pool, task: string) {
    await database.query(`INSERT INTO resource_evaluation_runs
        (run_key, model_digest, model_name, prompt_version, schema_version, taxonomy_version, redaction_version,
         task, dataset_version, dataset_size, sample_count, failed_count, verdict)
        VALUES ($1, 'sha256:test-model', 'test-model', 'ai-prompt-v1', 'ai-schema-v1', 'image-taxonomy-v1',
                'ai-redact-v1', $2, 'test-dataset-v1', 10, 10, 0, 'passed')`,
    [`test-replay:${task}:${randomUUID()}`, task]);
}

async function grayReleaseRequest(database: Pool, body: GrayReleaseInput, requestId: string) {
    const client = await database.connect();
    try {
        await client.query('BEGIN');
        await request(client, requestId);
        const result = await upsertGrayRelease(client, body, requestId);
        await client.query('COMMIT');
        return result;
    } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
    } finally { client.release(); }
}

async function revokeRequest(database: Pool, id: string, requestId: string) {
    const client = await database.connect();
    try {
        await client.query('BEGIN');
        await request(client, requestId);
        const result = await revokeGrayRelease(client, id, { reason: 'revoke gray release' }, requestId);
        await client.query('COMMIT');
        return result;
    } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
    } finally { client.release(); }
}

test('动作级灰度分档在真实数据库上按来源生效、撤销后失效，且新来源不继承全局许可', async () => {
    await withScratchDatabase(async database => {
        const source = String((await database.query(`INSERT INTO resource_sources (kind, name)
            VALUES ('test', 'Gray release') RETURNING id`)).rows[0].id);
        const other = String((await database.query(`INSERT INTO resource_sources (kind, name)
            VALUES ('test', 'Gray release other') RETURNING id`)).rows[0].id);

        const saveClient = await database.connect();
        let policyRevisionId = '';
        try {
            await saveClient.query('BEGIN');
            await request(saveClient, '00000000-0000-4000-8000-000000000021');
            const saved = await savePolicy(saveClient, source, { expectedRevision: 0, policy, reason: 'gray policy' },
                '00000000-0000-4000-8000-000000000021');
            policyRevisionId = saved.policyRevisionId;
            await saveClient.query('COMMIT');
        } catch (error) {
            await saveClient.query('ROLLBACK').catch(() => undefined);
            throw error;
        } finally { saveClient.release(); }

        // 三级闸门开到 full：global → site:default → source。
        for (const [index, scopeKey] of ['global', 'site:default', `source:${source}`].entries()) {
            await setGateRequest(database, {
                scopeKey, expectedGateVersion: 0, mode: 'full', reason: 'gray gate',
                ...(scopeKey.startsWith('source:') ? { policyRevisionId, afterMessageId: 0 } : {}),
            }, `00000000-0000-4000-8000-0000000000${22 + index}`);
        }

        // 全局档位只作用于 global 作用域本身。
        // 前置条件：copy 动作依赖 enrich 任务，必须先有已通过的回放评测。
        await seedPassedEvaluation(database, 'enrich');
        const globalRelease = await grayReleaseRequest(database, {
            scopeKey: 'global', action: 'copy', stage: 'full', reason: 'global copy full',
        }, '00000000-0000-4000-8000-000000000025');
        assert.equal(globalRelease.stage, 'full');

        const client = await database.connect();
        try {
            const globalDecision = await resolveActionGate(client, { scopeKey: 'global', action: 'copy', targetId: source });
            assert.equal(globalDecision.decision, 'allow');
            assert.equal(globalDecision.reason, 'GRAY_STAGE_FULL');

            // 新来源没有自己的灰度记录 → 不继承全局许可。
            const inherited = await resolveActionGate(client, { scopeKey: `source:${source}`, action: 'copy', targetId: source });
            assert.equal(inherited.decision, 'review');
            assert.equal(inherited.reason, 'NEW_SOURCE_NOT_INHERITED');
            assert.equal(inherited.stage, 'shadow');
            assert.equal(inherited.newSource, true);

            // 来源自己的灰度记录存在时才可能放行。
            const ownRelease = await grayReleaseRequest(database, {
                scopeKey: `source:${source}`, action: 'copy', stage: 'full', reason: 'source copy full',
            }, '00000000-0000-4000-8000-000000000026');
            const allowed = await resolveActionGate(client, { scopeKey: `source:${source}`, action: 'copy', targetId: source });
            assert.equal(allowed.decision, 'allow');
            assert.equal(allowed.reason, 'GRAY_STAGE_FULL');
            assert.equal(allowed.inherited, false);

            // 黑名单优先：同一来源即使在 limited 百分比内也被拒绝。
            await grayReleaseRequest(database, {
                scopeKey: `source:${source}`, action: 'copy', stage: 'limited', rolloutPercent: 100,
                allowList: [source], denyList: [source], reason: 'deny list wins',
            }, '00000000-0000-4000-8000-000000000027');
            const denied = await resolveActionGate(client, { scopeKey: `source:${source}`, action: 'copy', targetId: source });
            assert.equal(denied.decision, 'deny');
            assert.equal(denied.reason, 'GRAY_DENY_LIST');

            // 百分比确定性：同一 targetId 反复判定落在同一侧。
            const bucket = grayRolloutBucket(`source:${source}`, 'copy', source);
            await grayReleaseRequest(database, {
                scopeKey: `source:${source}`, action: 'copy', stage: 'limited', rolloutPercent: bucket + 1,
                reason: 'limited rollout',
            }, '00000000-0000-4000-8000-000000000028');
            const inside = await resolveActionGate(client, { scopeKey: `source:${source}`, action: 'copy', targetId: source });
            assert.equal(inside.decision, 'allow');
            assert.equal(inside.reason, 'GRAY_STAGE_LIMITED');
            assert.equal(inside.bucket, bucket);
            const again = await resolveActionGate(client, { scopeKey: `source:${source}`, action: 'copy', targetId: source });
            assert.deepEqual(again, inside);

            // 撤销后不再放行（退回新来源默认的只读建议）。
            await revokeRequest(database, ownRelease.id, '00000000-0000-4000-8000-000000000029');
            const revoked = await resolveActionGate(client, { scopeKey: `source:${source}`, action: 'copy', targetId: source });
            assert.equal(revoked.decision, 'review');
            assert.equal(revoked.reason, 'NEW_SOURCE_NOT_INHERITED');

            const audits = await client.query(`SELECT action, count(*)::integer AS count FROM resource_audit_events
                WHERE entity_type = 'resource_action_gray_release' GROUP BY action ORDER BY action`);
            assert.deepEqual(audits.rows, [
                { action: 'gray_release_created', count: 2 },
                { action: 'gray_release_revoked', count: 1 },
                { action: 'gray_release_updated', count: 2 },
            ]);

            // 放宽 mode CHECK 之后，既有的 paused / shadow 闸门记录依然可读。
            const modes = await client.query('SELECT mode FROM resource_automation_gate_events ORDER BY scope_key, gate_version');
            assert.deepEqual(modes.rows.map(row => row.mode), ['full', 'full', 'full']);
        } finally { client.release(); }

        // 其他来源即使共用同一站点也拿不到许可。
        const otherClient = await database.connect();
        try {
            const otherDecision = await resolveActionGate(otherClient, { scopeKey: `source:${other}`, action: 'copy', targetId: other });
            assert.equal(otherDecision.decision, 'deny');
            assert.equal(otherDecision.reason, 'GATE_PAUSED');
        } finally { otherClient.release(); }
    });
});

test('闸门模式 CHECK 放宽后既有的 paused 与 shadow 记录仍然可读', async () => {
    await withScratchDatabase(async database => {
        await setGateRequest(database, { scopeKey: 'global', expectedGateVersion: 0, mode: 'paused', reason: 'paused' },
            '00000000-0000-4000-8000-000000000031');
        await setGateRequest(database, { scopeKey: 'site:default', expectedGateVersion: 0, mode: 'shadow', reason: 'shadow' },
            '00000000-0000-4000-8000-000000000032');
        const rows = await database.query(`SELECT scope_key, mode FROM resource_automation_gate_events ORDER BY scope_key`);
        assert.deepEqual(rows.rows, [{ scope_key: 'global', mode: 'paused' }, { scope_key: 'site:default', mode: 'shadow' }]);
        const gates = await database.query(`SELECT scope_key FROM resource_automation_gate_heads ORDER BY scope_key`);
        assert.deepEqual(gates.rows.map(row => row.scope_key), ['global', 'site:default']);
        // 多站点作用域键同样可用。
        await setGateRequest(database, { scopeKey: 'site:site-a', expectedGateVersion: 0, mode: 'paused', reason: 'multi site' },
            '00000000-0000-4000-8000-000000000033');
        const multiSite = await database.query(`SELECT scope_key FROM resource_automation_gate_heads WHERE scope_key = 'site:site-a'`);
        assert.equal(multiSite.rowCount, 1);
    });
});
