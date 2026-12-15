import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { AutomationError } from './automationError.js';
import { buildSnapshot, canAnalyzeLocal, EVALUATOR_VERSION, evaluateShadow, type AutomationPolicy, type ShadowResult, type ShadowSnapshot } from './shadowEvaluator.js';
import { lockShadowGates } from './automationGates.js';

interface CaseReason {
    reasonCode: string;
    action: string;
    scopeKind: 'source' | 'candidate';
    scopeId: string;
}

function reasonsForResult(result: ShadowResult, sourceId: string, candidateId: string): CaseReason[] {
    const rows: CaseReason[] = [];
    for (const [action, outcome] of Object.entries(result.actionResults)) {
        for (const reasonCode of outcome.reasons) {
            if (reasonCode === 'POLICY_MISSING') {
                rows.push({ reasonCode, action: 'all', scopeKind: 'source', scopeId: sourceId });
            } else if (['ACTION_UNSET', 'REVIEW_REQUIRED', 'EVIDENCE_MISSING', 'EVIDENCE_EXPIRED'].includes(reasonCode)) {
                rows.push({ reasonCode, action, scopeKind: 'source', scopeId: sourceId });
            } else if (reasonCode === 'SHARE_CODE_CONFLICT') {
                rows.push({ reasonCode, action: 'copy', scopeKind: 'candidate', scopeId: candidateId });
            }
        }
    }
    return rows;
}

function caseKey(sourceId: string, policyRevisionId: string | null, reason: CaseReason): string {
    const value = JSON.stringify([
        'v1', 'default', sourceId.toLowerCase(), policyRevisionId?.toLowerCase() ?? null,
        reason.reasonCode, reason.action, reason.scopeKind, reason.scopeId.toLowerCase(),
    ]);
    return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

async function advisoryLock(client: PoolClient, key: string): Promise<void> {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
}

export async function attachCases(
    client: PoolClient,
    input: { assessmentId: string; candidateId: string; sourceId: string; policyRevisionId: string | null; result: ShadowResult },
): Promise<void> {
    for (const reason of reasonsForResult(input.result, input.sourceId, input.candidateId)
        .sort((left, right) => caseKey(input.sourceId, input.policyRevisionId, left).localeCompare(caseKey(input.sourceId, input.policyRevisionId, right)))) {
        const key = caseKey(input.sourceId, input.policyRevisionId, reason);
        await advisoryLock(client, key);
        const priorMember = await client.query('SELECT 1 FROM resource_review_case_members WHERE case_key = $1 AND assessment_id = $2', [
            key, input.assessmentId,
        ]);
        if (priorMember.rowCount) continue;
        let current = (await client.query(`SELECT id, cycle, state, until, version,
                (state = 'snoozed' AND until <= clock_timestamp()) AS expired_snooze
            FROM resource_review_cases
            WHERE case_key = $1 AND state IN ('open', 'snoozed') FOR UPDATE`, [key])).rows[0];
        let caseId: string;
        if (!current) {
            const previous = (await client.query(`SELECT id, cycle FROM resource_review_cases
                WHERE case_key = $1 ORDER BY cycle DESC LIMIT 1`, [key])).rows[0];
            const inserted = await client.query(`INSERT INTO resource_review_cases
                (case_key, cycle, source_id, policy_revision_id, reason_code, action, scope_kind, scope_id, reopened_from_id)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`, [
                key, Number(previous?.cycle || 0) + 1, input.sourceId, input.policyRevisionId,
                reason.reasonCode, reason.action, reason.scopeKind, reason.scopeId, previous?.id || null,
            ]);
            caseId = String(inserted.rows[0].id);
        } else {
            caseId = String(current.id);
        }
        const member = await client.query(`INSERT INTO resource_review_case_members (case_id, case_key, assessment_id, candidate_id)
            VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING assessment_id`, [
            caseId, key, input.assessmentId, input.candidateId,
        ]);
        if (!member.rowCount || !current) continue;
        const expired = Boolean(current.expired_snooze);
        await client.query(`UPDATE resource_review_cases
            SET last_seen_at = clock_timestamp(), version = version + 1,
                state = CASE WHEN $2 THEN 'open' ELSE state END,
                until = CASE WHEN $2 THEN NULL ELSE until END
            WHERE id = $1`, [caseId, Boolean(expired)]);
    }
}

export async function resolveCase(
    client: PoolClient,
    id: string,
    body: { expectedVersion: number; decision: 'resolve' | 'dismiss' | 'snooze'; reason: string; until?: string },
    requestId: string,
) {
    const initial = (await client.query('SELECT case_key FROM resource_review_cases WHERE id = $1', [id])).rows[0];
    if (!initial) throw new AutomationError('NOT_FOUND');
    await advisoryLock(client, String(initial.case_key));
    const current = (await client.query(`SELECT id, state, version, until,
            (state = 'snoozed' AND until <= clock_timestamp()) AS expired_snooze
        FROM resource_review_cases WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!current) throw new AutomationError('NOT_FOUND');
    const currentVersion = Number(current.version);
    if (currentVersion !== body.expectedVersion) throw new AutomationError('CASE_VERSION_CONFLICT', currentVersion);
    const expiredSnooze = Boolean(current.expired_snooze);
    if (['resolved', 'dismissed'].includes(String(current.state))) throw new AutomationError('CASE_CLOSED', currentVersion);
    const nextState = body.decision === 'resolve' ? 'resolved' : body.decision === 'dismiss' ? 'dismissed' : 'snoozed';
    const until = nextState === 'snoozed' ? body.until : null;
    const updated = await client.query(`UPDATE resource_review_cases SET state = $2, until = $3, version = version + 1
        WHERE id = $1 RETURNING id, cycle, state, version, until`, [id, nextState, until]);
    await client.query(`INSERT INTO resource_review_case_events
        (case_id, from_state, to_state, version, actor, reason, until, request_id)
        VALUES ($1, $2, $3, $4, 'web-admin', $5, $6, $7)`, [
        id, expiredSnooze ? 'open' : current.state, nextState, Number(updated.rows[0].version), body.reason, until, requestId,
    ]);
    const row = updated.rows[0];
    return { id: String(row.id), cycle: Number(row.cycle), state: String(row.state), version: Number(row.version), until: row.until };
}

export async function listCases(
    client: PoolClient,
    filters: { sourceId?: string; reasonCode?: string; state?: string; currentOnly: boolean; limit: number; offset: number },
) {
    const params = [filters.sourceId || null, filters.reasonCode || null, filters.state || null, filters.currentOnly];
    const join = `FROM resource_review_cases c
        LEFT JOIN resource_automation_gate_heads gh ON gh.scope_key = 'source:' || c.source_id::text
        LEFT JOIN resource_automation_gate_events ge ON ge.scope_key = gh.scope_key AND ge.gate_version = gh.gate_version
        LEFT JOIN resource_automation_gate_heads global_h ON global_h.scope_key = 'global'
        LEFT JOIN resource_automation_gate_events global_e ON global_e.scope_key = global_h.scope_key AND global_e.gate_version = global_h.gate_version
        LEFT JOIN resource_automation_gate_heads site_h ON site_h.scope_key = 'site:default'
        LEFT JOIN resource_automation_gate_events site_e ON site_e.scope_key = site_h.scope_key AND site_e.gate_version = site_h.gate_version`;
    const where = `WHERE ($1::uuid IS NULL OR c.source_id = $1)
        AND ($2::text IS NULL OR c.reason_code = $2)
        AND ($3::text IS NULL OR (c.state = $3 AND NOT (c.state = 'snoozed' AND c.until <= clock_timestamp())))
        AND ($3::text IS DISTINCT FROM 'open' OR c.state = 'open' OR (c.state = 'snoozed' AND c.until <= clock_timestamp()))
        AND (c.state <> 'snoozed' OR c.until > clock_timestamp() OR $3::text IS NULL OR $3::text = 'open')
        AND (NOT $4::boolean OR (
            c.state IN ('open', 'snoozed')
            AND ge.mode = 'shadow' AND global_e.mode = 'shadow' AND site_e.mode = 'shadow'
            AND c.policy_revision_id IS NOT DISTINCT FROM ge.policy_revision_id
        ))`;
    const items = await client.query(`SELECT c.id, c.case_key, c.cycle, c.source_id AS "sourceId", c.policy_revision_id AS "policyRevisionId",
                c.reason_code AS "reasonCode", c.action, c.scope_kind AS "scopeKind", c.scope_id AS "scopeId",
                CASE WHEN c.state = 'snoozed' AND c.until <= clock_timestamp() THEN 'open' ELSE c.state END AS state,
                c.version, c.first_seen_at AS "firstSeenAt", c.last_seen_at AS "lastSeenAt", c.until,
                c.reopened_from_id AS "reopenedFromId", COUNT(DISTINCT m.candidate_id)::int AS "affectedCount"
            ${join} LEFT JOIN resource_review_case_members m ON m.case_id = c.id
            ${where} GROUP BY c.id ORDER BY c.last_seen_at DESC, c.id DESC LIMIT $5 OFFSET $6`, [...params, filters.limit, filters.offset]);
    const total = await client.query(`SELECT COUNT(*)::int AS count ${join} ${where}`, params);
    return { items: items.rows, total: Number(total.rows[0].count), limit: filters.limit, offset: filters.offset };
}

export async function getCase(client: PoolClient, id: string, limit: number, offset: number) {
    const cases = await client.query(`SELECT c.id, c.case_key, c.cycle, c.source_id AS "sourceId", c.policy_revision_id AS "policyRevisionId",
            c.reason_code AS "reasonCode", c.action, c.scope_kind AS "scopeKind", c.scope_id AS "scopeId",
            CASE WHEN c.state = 'snoozed' AND c.until <= clock_timestamp() THEN 'open' ELSE c.state END AS state,
            c.version, c.first_seen_at AS "firstSeenAt", c.last_seen_at AS "lastSeenAt", c.until,
            c.reopened_from_id AS "reopenedFromId"
        FROM resource_review_cases c WHERE c.id = $1`, [id]);
    if (!cases.rows[0]) throw new AutomationError('NOT_FOUND');
    const members = await client.query(`SELECT m.candidate_id AS "candidateId", a.id AS "assessmentId", a.summary,
                a.input_fingerprint AS "inputFingerprint", a.evidence,
                (a.input_fingerprint IS DISTINCT FROM latest.input_fingerprint) AS "inputChanged", m.created_at AS "createdAt"
            FROM resource_review_case_members m
            JOIN resource_shadow_assessments a ON a.id = m.assessment_id
            LEFT JOIN LATERAL (SELECT r.input_fingerprint FROM resource_source_revisions r
                WHERE r.candidate_id = m.candidate_id ORDER BY r.revision DESC LIMIT 1) latest ON true
            WHERE m.case_id = $1 ORDER BY m.created_at DESC, m.candidate_id LIMIT $2 OFFSET $3`, [id, limit, offset]);
    const total = await client.query('SELECT COUNT(DISTINCT candidate_id)::int AS count FROM resource_review_case_members WHERE case_id = $1', [id]);
    const events = await client.query(`SELECT id, from_state AS "fromState", to_state AS "toState", version, actor, reason, until, created_at AS "createdAt"
        FROM resource_review_case_events WHERE case_id = $1 ORDER BY version DESC`, [id]);
    return { ...cases.rows[0], members: members.rows, total: Number(total.rows[0].count), limit, offset, events: events.rows };
}

export async function captureAndEvaluate(
    client: PoolClient,
    input: {
        candidateId: string; sourceId: string; subscriptionId: string; messageId: number; partIndex: number;
        parserVersion: string; inputFingerprint: string; candidate: {
            resourceType: string; title: string; description: string | null; sources: unknown; body: string | null;
        };
    },
): Promise<void> {
    const subscription = (await client.query(`SELECT resource_source_id AS "sourceId", resource_collection_enabled AS enabled
        FROM telegram_channel_subscriptions WHERE id = $1 FOR SHARE`, [input.subscriptionId])).rows[0];
    if (!subscription || !subscription.enabled || String(subscription.sourceId) !== input.sourceId) return;
    const gates = await lockShadowGates(client, input.sourceId);
    if (!gates) return;
    if (input.messageId <= gates.afterMessageId) return;
    const candidate = (await client.query(`SELECT source_id AS "sourceId", ingest_fingerprint AS "inputFingerprint"
        FROM resource_candidates WHERE id = $1 FOR UPDATE`, [input.candidateId])).rows[0];
    if (!candidate || String(candidate.sourceId) !== input.sourceId || candidate.inputFingerprint !== input.inputFingerprint) return;
    const previous = (await client.query(`SELECT revision, input_fingerprint AS "inputFingerprint" FROM resource_source_revisions
        WHERE candidate_id = $1 ORDER BY revision DESC LIMIT 1`, [input.candidateId])).rows[0];
    if (previous?.inputFingerprint === input.inputFingerprint) return;
    const evaluatedAt = gates.now;
    const snapshot = buildSnapshot(gates.policy, evaluatedAt, input.candidate);
    const result = evaluateShadow(gates.policy, evaluatedAt, snapshot);
    const revision = Number(previous?.revision || 0) + 1;
    const saved = await client.query(`INSERT INTO resource_source_revisions
        (candidate_id, revision, source_id, message_id, part_index, input_fingerprint, parser_version,
         snapshot_version, snapshot, evaluated_at, global_gate_version, site_gate_version, source_gate_version,
         policy_revision_id, evaluator_version)
        VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8::jsonb, $9, $10, $11, $12, $13, $14) RETURNING id`, [
        input.candidateId, revision, input.sourceId, input.messageId, input.partIndex, input.inputFingerprint,
        input.parserVersion, JSON.stringify(snapshot), evaluatedAt, gates.globalVersion, gates.siteVersion,
        gates.sourceVersion, gates.policyRevisionId, EVALUATOR_VERSION,
    ]);
    const assessment = await client.query(`INSERT INTO resource_shadow_assessments
        (candidate_id, source_revision_id, input_fingerprint, policy_revision_id, evaluator_version, action_results, evidence, summary)
        VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8) RETURNING id`, [
        input.candidateId, saved.rows[0].id, input.inputFingerprint, gates.policyRevisionId, EVALUATOR_VERSION,
        JSON.stringify(result.actionResults), JSON.stringify(result.evidence), result.summary,
    ]);
    await attachCases(client, {
        assessmentId: String(assessment.rows[0].id), candidateId: input.candidateId, sourceId: input.sourceId,
        policyRevisionId: gates.policyRevisionId, result,
    });
}

function parseSnapshot(value: unknown): ShadowSnapshot | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const snapshot = value as Record<string, unknown>;
    if (snapshot.analyzed === false && typeof snapshot.reason === 'string') return { analyzed: false, reason: snapshot.reason };
    if (snapshot.analyzed !== true || typeof snapshot.resourceType !== 'string' || typeof snapshot.titlePresent !== 'boolean'
        || typeof snapshot.descriptionPresent !== 'boolean' || !Array.isArray(snapshot.providers)
        || !snapshot.providers.every(provider => provider === 'baidu' || provider === 'quark')
        || !Number.isSafeInteger(snapshot.linkCount) || typeof snapshot.shareCodeConflict !== 'boolean'
        || !Array.isArray(snapshot.fieldSources) || !snapshot.fieldSources.every(field => typeof field === 'string')) return null;
    return snapshot as unknown as ShadowSnapshot;
}

function isCurrentLocalAnalysisAllowed(policy: AutomationPolicy | null, now: string, snapshots: ShadowSnapshot[]): boolean {
    return policy !== null && snapshots.length > 0 && snapshots.every(snapshot => snapshot.analyzed
        && canAnalyzeLocal(policy, now, snapshot.resourceType));
}

export async function replayAssessments(
    client: PoolClient,
    input: { sourceId: string; sourceRevisionIds: string[]; actor: string; reason: string; requestId: string },
): Promise<{ replayBatchId: string; assessmentIds: string[] }> {
    const gates = await lockShadowGates(client, input.sourceId);
    if (!gates) throw new AutomationError('GATE_PAUSED');
    const revisions = await client.query(`SELECT r.id, r.candidate_id AS "candidateId", r.source_id AS "sourceId",
            r.input_fingerprint AS "inputFingerprint", r.policy_revision_id AS "policyRevisionId",
            r.evaluator_version AS "evaluatorVersion", r.evaluated_at AS "evaluatedAt", r.snapshot,
            p.scope, p.actions, p.rights_evidence AS "rightsEvidence"
        FROM resource_source_revisions r
        LEFT JOIN resource_source_policy_revisions p ON p.id = r.policy_revision_id
        WHERE r.id = ANY($1::uuid[]) ORDER BY r.id`, [input.sourceRevisionIds]);
    if (revisions.rowCount !== input.sourceRevisionIds.length || revisions.rows.some(row => String(row.sourceId) !== input.sourceId)) {
        throw new AutomationError('NOT_FOUND');
    }
    const snapshots = revisions.rows.map(row => parseSnapshot(row.snapshot));
    if (snapshots.some(snapshot => snapshot === null)) throw new AutomationError('REPLAY_UNAVAILABLE');
    const completeSnapshots = snapshots as ShadowSnapshot[];
    if (!isCurrentLocalAnalysisAllowed(gates.policy, gates.now, completeSnapshots)) throw new AutomationError('FORBIDDEN');
    if (revisions.rows.some(row => String(row.evaluatorVersion) !== EVALUATOR_VERSION)) throw new AutomationError('REPLAY_UNAVAILABLE');
    const batch = await client.query(`INSERT INTO resource_shadow_replay_batches
        (request_id, source_id, actor, reason, source_revision_ids) VALUES ($1, $2, $3, $4, $5::uuid[]) RETURNING id`, [
        input.requestId, input.sourceId, input.actor, input.reason, input.sourceRevisionIds,
    ]);
    const batchId = String(batch.rows[0].id);
    const assessmentIds: string[] = [];
    for (let index = 0; index < revisions.rows.length; index += 1) {
        const row = revisions.rows[index];
        const snapshot = completeSnapshots[index];
        const policy: AutomationPolicy | null = row.policyRevisionId ? {
            scope: row.scope, actions: row.actions, rightsEvidence: row.rightsEvidence,
        } : null;
        const evaluatedAt = new Date(row.evaluatedAt).toISOString();
        const result = evaluateShadow(policy, evaluatedAt, snapshot);
        const assessment = await client.query(`INSERT INTO resource_shadow_assessments
            (candidate_id, source_revision_id, input_fingerprint, policy_revision_id, evaluator_version,
             action_results, evidence, summary, replay_batch_id)
            VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9) RETURNING id`, [
            row.candidateId, row.id, row.inputFingerprint, row.policyRevisionId, EVALUATOR_VERSION,
            JSON.stringify(result.actionResults), JSON.stringify(result.evidence), result.summary, batchId,
        ]);
        assessmentIds.push(String(assessment.rows[0].id));
    }
    return { replayBatchId: batchId, assessmentIds };
}

export async function previewPolicy(
    client: PoolClient,
    input: { sourceId: string; policy: AutomationPolicy; sourceRevisionIds: string[] },
): Promise<{ sampleCount: number; summaryCounts: Record<string, number>; reasonCounts: Record<string, number>; insufficientCount: number }> {
    const gates = await lockShadowGates(client, input.sourceId);
    if (!gates) throw new AutomationError('GATE_PAUSED');
    if (!gates.policy || !gates.policy.scope.resourceTypes.some(type => canAnalyzeLocal(gates.policy, gates.now, type))) {
        throw new AutomationError('FORBIDDEN');
    }
    const revisions = await client.query(`SELECT r.id, r.source_id AS "sourceId", r.evaluated_at AS "evaluatedAt", r.snapshot
        FROM resource_source_revisions r WHERE r.id = ANY($1::uuid[]) ORDER BY r.id`, [input.sourceRevisionIds]);
    if (revisions.rowCount !== input.sourceRevisionIds.length || revisions.rows.some(row => String(row.sourceId) !== input.sourceId)) {
        throw new AutomationError('NOT_FOUND');
    }
    const summaryCounts: Record<string, number> = { blocked: 0, needs_review: 0, eligible_for_next_gate: 0 };
    const reasonCounts: Record<string, number> = {};
    let insufficientCount = 0;
    for (const row of revisions.rows) {
        const snapshot = parseSnapshot(row.snapshot);
        if (!snapshot?.analyzed) {
            insufficientCount += 1;
            continue;
        }
        if (!canAnalyzeLocal(gates.policy, gates.now, snapshot.resourceType)) throw new AutomationError('FORBIDDEN');
        const result = evaluateShadow(input.policy, new Date().toISOString(), snapshot);
        summaryCounts[result.summary] = (summaryCounts[result.summary] || 0) + 1;
        for (const outcome of Object.values(result.actionResults)) {
            for (const code of outcome.reasons) reasonCounts[code] = (reasonCounts[code] || 0) + 1;
        }
    }
    return { sampleCount: revisions.rowCount, summaryCounts, reasonCounts, insufficientCount };
}
