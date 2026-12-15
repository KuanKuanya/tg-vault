import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool, PoolClient } from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import { getGates, getPolicies, lockShadowGates, savePolicy, setGate } from './automationGates.js';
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
