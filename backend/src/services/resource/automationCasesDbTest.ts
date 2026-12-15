import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { Pool, PoolClient } from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import { AutomationError } from './automationError.js';
import { attachCases, getCase, listCases, resolveCase } from './automationCases.js';
import { AUTOMATION_ACTIONS, type ShadowResult } from './shadowEvaluator.js';

function resultWithMissingEvidence(): ShadowResult {
    const actionResults = Object.fromEntries(AUTOMATION_ACTIONS.map(action => [action, {
        decision: 'not_applicable', reasons: [],
    }])) as unknown as ShadowResult['actionResults'];
    actionResults.analyzeLocal = { decision: 'review', reasons: ['EVIDENCE_MISSING'] };
    return { summary: 'needs_review', actionResults, evidence: [{ field: 'analysis', value: 'withheld' }] };
}

async function addCandidate(client: PoolClient, sourceId: string, suffix: string) {
    const candidate = await client.query(`INSERT INTO resource_candidates (source_id, external_key, title, status)
        VALUES ($1, $2, $2, 'reviewing') RETURNING id`, [sourceId, suffix]);
    const candidateId = String(candidate.rows[0].id);
    const revision = await client.query(`INSERT INTO resource_source_revisions
        (candidate_id, revision, source_id, message_id, part_index, input_fingerprint, parser_version,
         snapshot_version, snapshot, evaluated_at, global_gate_version, site_gate_version, source_gate_version,
         policy_revision_id, evaluator_version)
        VALUES ($1, 1, $2, 100, 0, $3, 'test-parser', 1, '{"analyzed":false,"reason":"EVIDENCE_MISSING"}',
            clock_timestamp(), 0, 0, 0, NULL, 'shadow-v1') RETURNING id`,
    [candidateId, sourceId, `sha256:${createHash('sha256').update(suffix).digest('hex')}`]);
    const assessment = await client.query(`INSERT INTO resource_shadow_assessments
        (candidate_id, source_revision_id, input_fingerprint, policy_revision_id, evaluator_version,
         action_results, evidence, summary)
        SELECT candidate_id, id, input_fingerprint, NULL, 'shadow-v1', '{}', '[]', 'needs_review'
        FROM resource_source_revisions WHERE id = $1 RETURNING id`, [revision.rows[0].id]);
    return { candidateId, assessmentId: String(assessment.rows[0].id) };
}

async function withClient<T>(pool: Pool, action: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
        return await action(client);
    } finally {
        client.release();
    }
}

async function withTransaction<T>(pool: Pool, action: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await action(client);
        await client.query('COMMIT');
        return result;
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}

test('cases aggregate distinct candidates, enforce versions, and preserve reopen cycles', async () => {
    await withScratchDatabase(async pool => {
        const source = await pool.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', 'A1 cases') RETURNING id`);
        const sourceId = String(source.rows[0].id);
        const first = await withClient(pool, client => addCandidate(client, sourceId, 'case-candidate-a'));
        const second = await withClient(pool, client => addCandidate(client, sourceId, 'case-candidate-b'));
        const result = resultWithMissingEvidence();
        await Promise.all([first, second].map(input => withTransaction(pool, client => attachCases(client, {
            assessmentId: input.assessmentId, candidateId: input.candidateId, sourceId, policyRevisionId: null, result,
        }))));
        const list = await withClient(pool, client => listCases(client, { currentOnly: false, limit: 20, offset: 0 }));
        assert.equal(list.total, 1);
        assert.equal(list.items[0].affectedCount, 2);
        assert.equal(list.items[0].version, 2);

        const caseId = String(list.items[0].id);
        const staleRequestId = '11111111-1111-4111-8111-111111111111';
        const resolveRequestId = '22222222-2222-4222-8222-222222222222';
        await pool.query(`INSERT INTO resource_automation_requests
            (request_id, actor, idempotency_key, method, path, request_digest) VALUES
            ($1, 'web-admin', '33333333-3333-4333-8333-333333333333', 'POST', '/test/resolve', $3),
            ($2, 'web-admin', '44444444-4444-4444-8444-444444444444', 'POST', '/test/resolve', $3)`,
        [staleRequestId, resolveRequestId, `sha256:${'a'.repeat(64)}`]);
        await assert.rejects(withTransaction(pool, client => resolveCase(client, caseId,
            { expectedVersion: 1, decision: 'resolve', reason: '完成核对' }, staleRequestId)),
        (error: unknown) => error instanceof AutomationError && error.code === 'CASE_VERSION_CONFLICT' && error.currentVersion === 2);
        const resolved = await withTransaction(pool, client => resolveCase(client, caseId,
            { expectedVersion: 2, decision: 'resolve', reason: '完成核对' }, resolveRequestId));
        assert.equal(resolved.state, 'resolved');
        assert.equal(resolved.version, 3);

        const third = await withClient(pool, client => addCandidate(client, sourceId, 'case-candidate-c'));
        await withTransaction(pool, client => attachCases(client, {
            assessmentId: third.assessmentId, candidateId: third.candidateId, sourceId, policyRevisionId: null, result,
        }));
        const reopened = await withClient(pool, client => listCases(client, { currentOnly: false, limit: 20, offset: 0 }));
        assert.equal(reopened.total, 2);
        assert.equal(reopened.items[0].cycle, 2);
        assert.equal(reopened.items[0].reopenedFromId, caseId);
        assert.equal(reopened.items[0].affectedCount, 1);
        const detail = await withClient(pool, client => getCase(client, caseId, 20, 0));
        assert.equal(detail.events.length, 1);
        assert.equal(detail.members.length, 2);
    });
});
