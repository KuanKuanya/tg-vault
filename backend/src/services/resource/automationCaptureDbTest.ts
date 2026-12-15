import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Pool, PoolClient } from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import { attachCases, captureAndEvaluate, previewPolicy, replayAssessments, resolveCase } from './automationCases.js';
import { createResourceCandidate, reviewResourceCandidate } from './resourceService.js';
import { AUTOMATION_ACTIONS, type AutomationPolicy, type ShadowResult } from './shadowEvaluator.js';

async function withTransaction<T>(pool: Pool, operation: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const value = await operation(client);
        await client.query('COMMIT');
        return value;
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}

async function setup(pool: Pool) {
    const source = await pool.query(`INSERT INTO resource_sources (kind, name) VALUES ('telegram', 'A1 test') RETURNING id`);
    const sourceId = String(source.rows[0].id);
    const subscription = await pool.query(`INSERT INTO telegram_channel_subscriptions
        (user_id, source, resource_collection_enabled, resource_source_id, resource_last_message_id)
        VALUES (1, 'https://t.me/a1_test', true, $1, 10) RETURNING id`, [sourceId]);
    const requestId = randomUUID();
    await pool.query(`INSERT INTO resource_automation_requests
        (request_id, actor, idempotency_key, method, path, request_digest)
        VALUES ($1, 'web-admin', $2, 'POST', '/test/gate', $3)`, [
        requestId, randomUUID(), `sha256:${'a'.repeat(64)}`,
    ]);
    const date = new Date();
    const from = new Date(date.getTime() - 86_400_000).toISOString();
    const until = new Date(date.getTime() + 86_400_000).toISOString();
    const policy = await pool.query(`INSERT INTO resource_source_policy_revisions
        (source_id, revision, scope, actions, rights_evidence, created_by, reason, request_id)
        VALUES ($1, 1, $2::jsonb, $3::jsonb, $4::jsonb, 'web-admin', 'test policy', $5) RETURNING id`, [
        sourceId,
        JSON.stringify({ siteKey: 'default', resourceTypes: ['课程'], validFrom: from, validUntil: until }),
        JSON.stringify({ analyzeLocal: 'allow', copy: 'allow' }),
        JSON.stringify({ ref: randomUUID(), actions: ['analyzeLocal', 'copy'], validFrom: from, validUntil: until }),
        requestId,
    ]);
    const policyId = String(policy.rows[0].id);
    await withTransaction(pool, async client => {
        const gates = [
            ['global', null, null], ['site:default', null, null], [`source:${sourceId}`, policyId, 10],
        ] as const;
        for (const [scope, policyRevisionId, watermark] of gates) {
            await client.query(`INSERT INTO resource_automation_gate_events
                (scope_key, gate_version, previous_version, mode, policy_revision_id, after_message_id,
                 actor, reason, request_id)
                VALUES ($1, 1, 0, 'shadow', $2, $3, 'web-admin', 'test gate', $4)`,
            [scope, policyRevisionId, watermark, requestId]);
            await client.query('INSERT INTO resource_automation_gate_heads (scope_key, gate_version) VALUES ($1, 1)', [scope]);
        }
    });
    const fingerprint = `sha256:${createHash('sha256').update('capture-fixture').digest('hex')}`;
    const candidate = await pool.query(`INSERT INTO resource_candidates (source_id, external_key, title, status, resource_type, ingest_fingerprint)
        VALUES ($1, 'telegram:test:11:0', 'Private title', 'reviewing', '课程', $2) RETURNING id`, [sourceId, fingerprint]);
    const configuredPolicy: AutomationPolicy = {
        scope: { siteKey: 'default', resourceTypes: ['课程'], validFrom: from, validUntil: until },
        actions: { analyzeLocal: 'allow', copy: 'allow' },
        rightsEvidence: { ref: String(policyId), actions: ['analyzeLocal', 'copy'], validFrom: from, validUntil: until },
    };
    return { sourceId, subscriptionId: String(subscription.rows[0].id), candidateId: String(candidate.rows[0].id), fingerprint, policy: configuredPolicy };
}

function candidateInput(sourceId: string, label: string, changed = false) {
    return {
        sourceId,
        externalKey: `telegram:a1-side-effect:${label}`,
        title: changed ? 'Updated title' : 'Stable title',
        description: 'Stable description',
        resourceType: '课程',
        category: '综合课程',
        tags: ['fixture'],
        normalizedData: { sources: [{ type: 'quark', url: 'https://pan.quark.cn/s/fixture?pwd=secret', extractionCode: 'secret' }] },
        rawContent: {
            contentType: 'telegram_message', title: changed ? 'Updated title' : 'Stable title',
            body: changed ? 'updated fixture body' : 'stable fixture body',
            payload: { telegram: { messageId: 12, views: changed ? 99 : 1 } },
        },
    };
}

async function createOutboxAudit(pool: Pool) {
    await pool.query(`CREATE TABLE test_outbox_write_audit (
        operation text NOT NULL, candidate_id uuid NOT NULL, idempotency_key text NOT NULL,
        old_state text, new_state text
    )`);
    await pool.query(`CREATE FUNCTION test_capture_outbox_write() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            INSERT INTO test_outbox_write_audit(operation, candidate_id, idempotency_key, old_state, new_state)
            VALUES (TG_OP, COALESCE(NEW.candidate_id, OLD.candidate_id), COALESCE(NEW.idempotency_key, OLD.idempotency_key),
                CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD.state END,
                CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE NEW.state END);
            RETURN COALESCE(NEW, OLD);
        END;
    $$`);
    await pool.query(`CREATE TRIGGER test_resource_halo_publish_outbox_audit
        BEFORE INSERT OR UPDATE OR DELETE ON resource_halo_publish_outbox
        FOR EACH ROW EXECUTE FUNCTION test_capture_outbox_write()`);
}

async function seedPublishOutputs(pool: Pool, candidateId: string, label: string) {
    const fingerprint = `sha256:${'c'.repeat(64)}`;
    const assetSet = await pool.query(`INSERT INTO resource_asset_sets (candidate_id, kind, version, content_fingerprint)
        VALUES ($1, 'ORIGINAL', 1, $2) RETURNING id`, [candidateId, fingerprint]);
    const assetSetId = String(assetSet.rows[0].id);
    await pool.query(`INSERT INTO resource_assets (asset_set_id, relative_path, file_name, size_bytes, sha256)
        VALUES ($1, 'fixture.bin', 'fixture.bin', 1, repeat('c', 64))`, [assetSetId]);
    await pool.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [assetSetId]);
    await pool.query(`INSERT INTO resource_halo_publish_outbox
        (candidate_id, candidate_version, asset_set_id, asset_set_version, source_revision, idempotency_key, payload, state, finished_at)
        SELECT $1, $2, $3, 1, $2, $4 || '-' || state, '{}'::jsonb, state,
            CASE WHEN state = 'succeeded' THEN now() END
        FROM unnest(ARRAY['pending', 'failed', 'succeeded']) AS events(state)`, [candidateId, fingerprint, assetSetId, label]);
}

async function candidateBusinessSnapshot(pool: Pool, candidateId: string) {
    const candidate = await pool.query(`SELECT title, description, resource_type, category, tags, release_year,
        resource_version, platform, cover_url, confidence, status, normalized_data, ingest_fingerprint
        FROM resource_candidates WHERE id = $1`, [candidateId]);
    const raw = await pool.query(`SELECT r.content_type, r.title, r.body, r.payload FROM resource_raw_contents r
        JOIN resource_candidates c ON c.raw_content_id = r.id WHERE c.id = $1`, [candidateId]);
    const reviews = await pool.query(`SELECT action, from_status, to_status, changes, reason FROM resource_reviews
        WHERE candidate_id = $1 ORDER BY action, from_status, to_status, reason`, [candidateId]);
    const assets = await pool.query(`SELECT s.kind, s.version, s.status, s.is_current, s.content_fingerprint,
        a.relative_path, a.file_name, a.size_bytes, a.sha256
        FROM resource_asset_sets s LEFT JOIN resource_assets a ON a.asset_set_id = s.id
        WHERE s.candidate_id = $1 ORDER BY s.version, a.relative_path`, [candidateId]);
    const outbox = await pool.query(`SELECT state FROM resource_halo_publish_outbox
        WHERE candidate_id = $1 ORDER BY idempotency_key`, [candidateId]);
    return { candidate: candidate.rows[0], raw: raw.rows, reviews: reviews.rows, assets: assets.rows, outbox: outbox.rows };
}

async function snapshotUnrelatedQueues(pool: Pool) {
    const result: Record<string, unknown[]> = {};
    for (const table of ['resource_publish_queue', 'resource_distribution_plans', 'resource_distribution_targets', 'transfer_tasks']) {
        result[table] = (await pool.query(`SELECT to_jsonb(row_data)::text AS row FROM ${table} AS row_data ORDER BY 1`)).rows.map(row => row.row);
    }
    return result;
}

async function snapshotProtectedBusinessTables(pool: Pool) {
    const result: Record<string, unknown[]> = {};
    const tables = [
        'resource_sources', 'resource_candidates', 'resource_raw_contents', 'resource_reviews', 'resource_asset_sets', 'resource_assets',
        'resource_publish_queue', 'resource_distribution_plans', 'resource_distribution_targets', 'transfer_tasks',
        'resource_halo_publish_outbox',
    ];
    for (const table of tables) {
        result[table] = (await pool.query(`SELECT to_jsonb(row_data)::text AS row FROM ${table} AS row_data ORDER BY 1`))
            .rows.map(row => row.row);
    }
    return result;
}

async function withRoleTransaction<T>(pool: Pool, role: string, operation: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query(`SET LOCAL ROLE "${role}"`);
        const value = await operation(client);
        await client.query('COMMIT');
        return value;
    } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
    } finally { client.release(); }
}

async function insertRequest(pool: Pool, requestId: string, idempotencyKey: string, path: string) {
    await pool.query(`INSERT INTO resource_automation_requests
        (request_id, actor, idempotency_key, method, path, request_digest)
        VALUES ($1, 'web-admin', $2, 'POST', $3, $4)`, [requestId, idempotencyKey, path, `sha256:${'d'.repeat(64)}`]);
}

test('capture persists one redacted revision, assessment and cases under the locked shadow gates', async () => {
    await withScratchDatabase(async pool => {
        const fixture = await setup(pool);
        await withTransaction(pool, client => captureAndEvaluate(client, {
            candidateId: fixture.candidateId, sourceId: fixture.sourceId, subscriptionId: fixture.subscriptionId,
            inputFingerprint: fixture.fingerprint, messageId: 11, partIndex: 0, parserVersion: 'telegram-parser-1',
            candidate: {
                resourceType: '课程', title: 'Private title', description: null,
                sources: [{ type: 'quark', url: 'https://pan.quark.cn/s/private?pwd=secret', extractionCode: 'secret' }],
                body: 'source text secret and private-user',
            },
        }));
        const revisions = await pool.query('SELECT snapshot, revision FROM resource_source_revisions WHERE candidate_id = $1', [fixture.candidateId]);
        assert.equal(revisions.rowCount, 1);
        assert.equal(revisions.rows[0].revision, 1);
        const stored = JSON.stringify(revisions.rows[0].snapshot);
        assert.equal(stored.includes('private'), false);
        assert.equal(stored.includes('secret'), false);
        const assessments = await pool.query('SELECT summary, action_results FROM resource_shadow_assessments WHERE candidate_id = $1', [fixture.candidateId]);
        assert.equal(assessments.rowCount, 1);
        assert.equal(assessments.rows[0].summary, 'eligible_for_next_gate');
        const sourceRevision = String((await pool.query('SELECT id FROM resource_source_revisions WHERE candidate_id = $1', [fixture.candidateId])).rows[0].id);
        const preview = await withTransaction(pool, client => previewPolicy(client, {
            sourceId: fixture.sourceId, policy: fixture.policy, sourceRevisionIds: [sourceRevision],
        }));
        assert.deepEqual(preview, {
            sampleCount: 1, summaryCounts: { blocked: 0, needs_review: 0, eligible_for_next_gate: 1 },
            reasonCounts: {}, insufficientCount: 0,
        });
        const replayRequestId = randomUUID();
        await pool.query(`INSERT INTO resource_automation_requests
            (request_id, actor, idempotency_key, method, path, request_digest)
            VALUES ($1, 'web-admin', $2, 'POST', '/api/resource-shadow-assessments/replay', $3)`, [
            replayRequestId, randomUUID(), `sha256:${'b'.repeat(64)}`,
        ]);
        const replay = await withTransaction(pool, client => replayAssessments(client, {
            sourceId: fixture.sourceId, sourceRevisionIds: [sourceRevision], actor: 'web-admin',
            reason: '验证回放', requestId: replayRequestId,
        }));
        assert.equal(replay.assessmentIds.length, 1);
        const replayed = await pool.query('SELECT replay_batch_id FROM resource_shadow_assessments WHERE id = $1', [replay.assessmentIds[0]]);
        assert.equal(String(replayed.rows[0].replay_batch_id), replay.replayBatchId);
        const duplicate = await withTransaction(pool, client => captureAndEvaluate(client, {
            candidateId: fixture.candidateId, sourceId: fixture.sourceId, subscriptionId: fixture.subscriptionId,
            inputFingerprint: fixture.fingerprint, messageId: 11, partIndex: 0, parserVersion: 'telegram-parser-1',
            candidate: {
                resourceType: '课程', title: 'Private title', description: null,
                sources: [{ type: 'quark', url: 'https://pan.quark.cn/s/private?pwd=secret', extractionCode: 'secret' }],
                body: 'source text secret and private-user',
            },
        }));
        assert.equal(duplicate, undefined);
        assert.equal((await pool.query('SELECT id FROM resource_source_revisions WHERE candidate_id = $1', [fixture.candidateId])).rowCount, 1);
        assert.equal((await pool.query('SELECT id FROM resource_review_cases WHERE source_id = $1', [fixture.sourceId])).rowCount, 0);
    });
});

test('shadow capture leaves the ordinary candidate, asset and publication effects unchanged', async () => {
    await withScratchDatabase(async pool => {
        const fixture = await setup(pool);
        await createOutboxAudit(pool);
        const ordinary = await createResourceCandidate(candidateInput(fixture.sourceId, 'ordinary'), pool);
        assert.equal((await pool.query('SELECT id FROM resource_source_revisions WHERE candidate_id = $1', [ordinary.candidate.id])).rowCount, 0);
        const shadow = await createResourceCandidate(candidateInput(fixture.sourceId, 'shadow'), pool, {
            subscriptionId: fixture.subscriptionId, messageId: 12, partIndex: 0, parserVersion: 'telegram-parser-1',
        });
        assert.equal((await pool.query('SELECT id FROM resource_source_revisions WHERE candidate_id = $1', [shadow.candidate.id])).rowCount, 1);
        assert.equal((await pool.query('SELECT id FROM resource_shadow_assessments WHERE candidate_id = $1', [shadow.candidate.id])).rowCount, 1);
        assert.equal((await pool.query('SELECT count(*)::int AS count FROM test_outbox_write_audit')).rows[0].count, 0);

        for (const candidate of [ordinary.candidate, shadow.candidate]) {
            const reviewed = await reviewResourceCandidate(String(candidate.id), {
                status: 'approved', expectedReviewVersion: String(candidate.reviewVersion),
            }, pool);
            await seedPublishOutputs(pool, String(candidate.id), candidate.id === ordinary.candidate.id ? 'ordinary' : 'shadow');
            assert.equal(reviewed.status, 'approved');
        }

        await pool.query('TRUNCATE test_outbox_write_audit');
        const queueSnapshot = await snapshotUnrelatedQueues(pool);
        const ordinaryAfter = await createResourceCandidate(candidateInput(fixture.sourceId, 'ordinary', true), pool);
        const shadowAfter = await createResourceCandidate(candidateInput(fixture.sourceId, 'shadow', true), pool, {
            subscriptionId: fixture.subscriptionId, messageId: 12, partIndex: 0, parserVersion: 'telegram-parser-1',
        });

        assert.equal(ordinaryAfter.candidate.status, 'reviewing');
        assert.equal(shadowAfter.candidate.status, 'reviewing');
        assert.deepEqual(await candidateBusinessSnapshot(pool, String(ordinary.candidate.id)),
            await candidateBusinessSnapshot(pool, String(shadow.candidate.id)));
        assert.deepEqual(await snapshotUnrelatedQueues(pool), queueSnapshot);

        const revisions = await pool.query(`SELECT selected.id AS candidate_id, count(revision.id)::int AS count
            FROM unnest($1::uuid[]) AS selected(id)
            LEFT JOIN resource_source_revisions revision ON revision.candidate_id = selected.id
            GROUP BY selected.id`, [[ordinary.candidate.id, shadow.candidate.id]]);
        assert.deepEqual(revisions.rows.map(row => [String(row.candidate_id), row.count]).sort(), [
            [String(ordinary.candidate.id), 0], [String(shadow.candidate.id), 2],
        ].sort());

        const audit = await pool.query(`SELECT operation, candidate_id, idempotency_key, old_state, new_state
            FROM test_outbox_write_audit ORDER BY candidate_id, idempotency_key`);
        const normalizeAudit = (candidateId: string, label: string) => audit.rows
            .filter(row => String(row.candidate_id) === candidateId)
            .map(row => ({ operation: row.operation, key: String(row.idempotency_key).replace(`${label}-`, ''),
                oldState: row.old_state, newState: row.new_state }));
        const expectedWrites = [
            { operation: 'UPDATE', key: 'failed', oldState: 'failed', newState: 'superseded' },
            { operation: 'UPDATE', key: 'pending', oldState: 'pending', newState: 'superseded' },
        ];
        assert.deepEqual(normalizeAudit(String(ordinary.candidate.id), 'ordinary'), expectedWrites);
        assert.deepEqual(normalizeAudit(String(shadow.candidate.id), 'shadow'), expectedWrites);
        assert.equal(audit.rows.length, 4);
    });
});

test('preview, replay, and case resolution succeed with business writes and outbox access denied', async () => {
    await withScratchDatabase(async pool => {
        const fixture = await setup(pool);
        const candidate = await createResourceCandidate(candidateInput(fixture.sourceId, 'restricted'), pool, {
            subscriptionId: fixture.subscriptionId, messageId: 12, partIndex: 0, parserVersion: 'telegram-parser-1',
        });
        const revisionId = String((await pool.query(`SELECT id FROM resource_source_revisions
            WHERE candidate_id = $1 AND revision = 1`, [candidate.candidate.id])).rows[0].id);
        const assessmentId = String((await pool.query(`SELECT id FROM resource_shadow_assessments
            WHERE candidate_id = $1 AND replay_batch_id IS NULL`, [candidate.candidate.id])).rows[0].id);
        const actionResults = Object.fromEntries(AUTOMATION_ACTIONS.map(action => [action, {
            decision: 'not_applicable', reasons: [],
        }])) as unknown as ShadowResult['actionResults'];
        actionResults.analyzeLocal = { decision: 'review', reasons: ['EVIDENCE_MISSING'] };
        const policyRevisionId = String((await pool.query(`SELECT policy_revision_id FROM resource_source_revisions WHERE id = $1`, [revisionId])).rows[0].policy_revision_id);
        await withTransaction(pool, client => attachCases(client, {
            assessmentId, candidateId: String(candidate.candidate.id), sourceId: fixture.sourceId,
            policyRevisionId,
            result: { summary: 'needs_review', actionResults, evidence: [] },
        }));
        const caseId = String((await pool.query(`SELECT id FROM resource_review_cases
            WHERE source_id = $1 AND reason_code = 'EVIDENCE_MISSING'`, [fixture.sourceId])).rows[0].id);

        const replayRequestId = randomUUID();
        const resolveRequestId = randomUUID();
        await insertRequest(pool, replayRequestId, randomUUID(), '/test/replay');
        await insertRequest(pool, resolveRequestId, randomUUID(), '/test/resolve');
        await createOutboxAudit(pool);

        const role = `a1_readonly_${randomUUID().replace(/-/g, '')}`;
        const protectedTables = [
            'resource_sources', 'resource_candidates', 'resource_raw_contents', 'resource_reviews', 'resource_asset_sets', 'resource_assets',
            'resource_publish_queue', 'resource_distribution_plans', 'resource_distribution_targets', 'transfer_tasks',
        ];
        const escapedRole = `"${role}"`;
        await pool.query(`CREATE ROLE ${escapedRole} NOLOGIN`);
        try {
            await pool.query(`GRANT SELECT ON resource_sources, resource_candidates, resource_source_revisions,
                resource_source_policy_revisions, resource_automation_gate_events, resource_automation_gate_heads,
                resource_shadow_replay_batches, resource_shadow_assessments, resource_review_cases,
                resource_review_case_members, resource_review_case_events
                TO ${escapedRole}`);
            await pool.query(`GRANT INSERT ON resource_shadow_replay_batches, resource_shadow_assessments,
                resource_review_cases, resource_review_case_members, resource_review_case_events TO ${escapedRole}`);
            await pool.query(`GRANT UPDATE ON resource_review_cases TO ${escapedRole}`);
            await pool.query(`GRANT UPDATE (id) ON resource_sources TO ${escapedRole}`);
            await pool.query(`GRANT UPDATE (id) ON resource_source_policy_revisions TO ${escapedRole}`);
            await pool.query(`GRANT UPDATE (gate_version) ON resource_automation_gate_heads TO ${escapedRole}`);
            const sourceLockPrivileges = await pool.query(`SELECT
                    has_table_privilege($1, 'resource_sources', 'UPDATE') AS table_update,
                    has_column_privilege($1, 'resource_sources', 'id', 'UPDATE') AS id_update,
                    has_column_privilege($1, 'resource_sources', 'name', 'UPDATE') AS name_update`, [role]);
            assert.equal(sourceLockPrivileges.rows[0].table_update, false);
            assert.equal(sourceLockPrivileges.rows[0].id_update, true);
            assert.equal(sourceLockPrivileges.rows[0].name_update, false);
            const gateHeadUpdatePrivilege = await pool.query(`SELECT has_table_privilege($1, 'resource_automation_gate_heads', 'UPDATE') AS table_update,
                has_column_privilege($1, 'resource_automation_gate_heads', 'gate_version', 'UPDATE') AS version_update`, [role]);
            assert.equal(gateHeadUpdatePrivilege.rows[0].table_update, false);
            assert.equal(gateHeadUpdatePrivilege.rows[0].version_update, true);
            const permissions = await pool.query(`SELECT table_name,
                    has_table_privilege($1, table_name, 'INSERT') AS can_insert,
                    has_table_privilege($1, table_name, 'UPDATE') AS can_update,
                    has_table_privilege($1, table_name, 'DELETE') AS can_delete,
                    has_table_privilege($1, table_name, 'SELECT') AS can_select
                FROM unnest($2::text[]) AS table_name`, [role, [...protectedTables, 'resource_halo_publish_outbox']]);
            for (const permission of permissions.rows) {
                assert.equal(permission.can_insert || permission.can_update || permission.can_delete, false, `${permission.table_name} must be write-protected`);
                if (permission.table_name === 'resource_halo_publish_outbox') assert.equal(permission.can_select, false);
            }

            const businessBefore = await snapshotProtectedBusinessTables(pool);
            const preview = await withRoleTransaction(pool, role, client => previewPolicy(client, {
                sourceId: fixture.sourceId, policy: fixture.policy, sourceRevisionIds: [revisionId],
            }));
            assert.equal(preview.sampleCount, 1);
            const replay = await withRoleTransaction(pool, role, client => replayAssessments(client, {
                sourceId: fixture.sourceId, sourceRevisionIds: [revisionId], actor: 'web-admin',
                reason: 'restricted database role test', requestId: replayRequestId,
            }));
            assert.equal(replay.assessmentIds.length, 1);
            assert.equal((await pool.query('SELECT count(*)::int AS count FROM resource_shadow_replay_batches')).rows[0].count, 1);

            const currentCase = (await pool.query('SELECT version FROM resource_review_cases WHERE id = $1', [caseId])).rows[0];
            const resolved = await withRoleTransaction(pool, role, client => resolveCase(client, caseId, {
                expectedVersion: Number(currentCase.version), decision: 'resolve', reason: 'restricted database role test',
            }, resolveRequestId));
            assert.equal(resolved.state, 'resolved');
            assert.deepEqual(await snapshotProtectedBusinessTables(pool), businessBefore);
            assert.equal((await pool.query('SELECT count(*)::int AS count FROM test_outbox_write_audit')).rows[0].count, 0);
        } finally {
            await pool.query(`DROP OWNED BY ${escapedRole}`).catch(() => undefined);
            await pool.query(`DROP ROLE IF EXISTS ${escapedRole}`).catch(() => undefined);
        }
    });
});
