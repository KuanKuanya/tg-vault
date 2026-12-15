import { createHash, randomUUID } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import type { PoolClient } from 'pg';
import { pool } from '../db/index.js';
import { transaction } from '../db/transaction.js';
import { requireAuth } from './auth.js';
import { AutomationError } from '../services/resource/automationError.js';
import { getGates, getPolicies, savePolicy, setGate, type GateInput } from '../services/resource/automationGates.js';
import { getCase, listCases, previewPolicy, replayAssessments, resolveCase } from '../services/resource/automationCases.js';
import { canAnalyzeLocal, REASON_CODES, validatePolicy } from '../services/resource/shadowEvaluator.js';
import { lockShadowGates } from '../services/resource/automationGates.js';

const router = Router();
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const scopes = ['global', 'site:default'] as const;
const decisions = ['resolve', 'dismiss', 'snooze'] as const;
router.use(requireAuth);
router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

type JsonRecord = Record<string, unknown>;
type WriteResult = { status: number; body: JsonRecord };

function invalid(message: string): never {
    throw new AutomationError('INVALID_INPUT', undefined, message);
}

function record(value: unknown, name = '请求体'): JsonRecord {
    if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(`${name}必须是 JSON 对象`);
    return value as JsonRecord;
}

function onlyKeys(value: JsonRecord, allowed: string[]) {
    if (Object.keys(value).some(key => !allowed.includes(key))) invalid('请求包含未知字段');
}

function text(value: unknown, name: string, min: number, max: number): string {
    if (typeof value !== 'string') invalid(`${name}格式无效`);
    const normalized = value.trim();
    if (normalized.length < min || normalized.length > max) invalid(`${name}长度无效`);
    return normalized;
}

function integer(value: unknown, name: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
    if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) invalid(`${name}格式无效`);
    return value as number;
}

function uuid(value: unknown, name: string): string {
    const parsed = text(value, name, 36, 36);
    if (!uuidPattern.test(parsed)) invalid(`${name}必须是 UUID`);
    return parsed.toLowerCase();
}

function reason(value: unknown): string {
    const normalized = text(value, 'reason', 1, 200);
    if (/https?:\/\/|(?:提取码|访问码|提取密码|password|passwd|token|cookie|authorization)\s*[:：=]/i.test(normalized)) {
        invalid('reason 不能包含链接或凭据');
    }
    return normalized;
}

function parseScopeKey(value: unknown): string {
    const parsed = text(value, 'scopeKey', 1, 60);
    if ((scopes as readonly string[]).includes(parsed)) return parsed;
    const match = parsed.match(/^source:([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i);
    if (!match) invalid('scopeKey 无效');
    return `source:${match[1].toLowerCase()}`;
}

function utcTimestamp(value: unknown, name: string): string {
    const timestamp = text(value, name, 20, 24);
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(timestamp) || !Number.isFinite(Date.parse(timestamp))) {
        invalid(`${name} 必须是 UTC RFC 3339 时间`);
    }
    return new Date(timestamp).toISOString();
}

function page(query: Request['query']) {
    const limit = query.limit === undefined ? 20 : integer(Number(query.limit), 'limit', 1, 100);
    const offset = query.offset === undefined ? 0 : integer(Number(query.offset), 'offset', 0, 1_000_000);
    return { limit, offset };
}

function canonical(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonical).sort().join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.entries(value as JsonRecord).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
            .map(([key, item]) => `${JSON.stringify(key)}:${['validFrom', 'validUntil', 'until'].includes(key)
                && typeof item === 'string' && Number.isFinite(Date.parse(item))
                ? JSON.stringify(new Date(item).toISOString()) : canonical(item)}`).join(',')}}`;
    }
    return JSON.stringify(value);
}

function digest(method: string, path: string, body: JsonRecord): string {
    return `sha256:${createHash('sha256').update(canonical([method, path, body])).digest('hex')}`;
}

async function idempotent(client: PoolClient, req: Request, method: string, path: string, body: JsonRecord,
    perform: (requestId: string) => Promise<WriteResult>): Promise<{ result: WriteResult; requestId: string; replayed: boolean }> {
    const idempotencyKey = req.get('Idempotency-Key');
    if (!idempotencyKey || !uuidPattern.test(idempotencyKey)) invalid('Idempotency-Key 必须是 UUID');
    const actor = 'web-admin';
    const requestDigest = digest(method, path, body);
    const requestId = randomUUID();
    const inserted = await client.query(`INSERT INTO resource_automation_requests
        (request_id, actor, idempotency_key, method, path, request_digest)
        VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (actor, idempotency_key) DO NOTHING RETURNING request_id`,
    [requestId, actor, idempotencyKey.toLowerCase(), method, path, requestDigest]);
    if (!inserted.rowCount) {
        const previous = (await client.query(`SELECT request_id, method, path, request_digest, response_status, response_body
            FROM resource_automation_requests WHERE actor = $1 AND idempotency_key = $2 FOR UPDATE`,
        [actor, idempotencyKey.toLowerCase()])).rows[0];
        if (!previous || previous.method !== method || previous.path !== path || previous.request_digest !== requestDigest) {
            throw new AutomationError('IDEMPOTENCY_CONFLICT');
        }
        if (previous.response_status === null || previous.response_body === null) throw new AutomationError('LOCK_TIMEOUT');
        return { result: { status: previous.response_status, body: previous.response_body }, requestId, replayed: true };
    }
    const result = await perform(requestId);
    await client.query(`UPDATE resource_automation_requests SET response_status = $2, response_body = $3::jsonb
        WHERE request_id = $1`, [requestId, result.status, JSON.stringify(result.body)]);
    return { result, requestId, replayed: false };
}

function parseError(res: Response, error: unknown, requestId = randomUUID()) {
    if (error instanceof AutomationError) {
        const body: JsonRecord = { error: error.message, code: error.code, requestId, retryable: error.code === 'LOCK_TIMEOUT' };
        if (error.currentVersion !== undefined) body.currentVersion = error.currentVersion;
        return res.status(error.statusCode).json(body);
    }
    if (['55P03', '57014', '40P01'].includes((error as { code?: string })?.code || '')) {
        return res.status(503).json({ error: '操作暂时繁忙，请使用原幂等键重试', code: 'LOCK_TIMEOUT', requestId, retryable: true });
    }
    if ((error as { code?: string })?.code === '23503') {
        return res.status(404).json({ error: '自动运营记录不存在', code: 'NOT_FOUND', requestId, retryable: false });
    }
    console.error('自动运营接口失败:', error);
    return res.status(500).json({ error: '自动运营操作失败', code: 'INTERNAL_ERROR', requestId, retryable: false });
}

async function write(res: Response, operation: (client: PoolClient) => Promise<{ result: WriteResult; requestId: string; replayed: boolean }>, status?: number) {
    const requestId = randomUUID();
    try {
        const receipt = await transaction(pool, client => operation(client));
        res.setHeader('X-Request-Id', receipt.requestId);
        if (receipt.replayed) res.setHeader('Idempotency-Replayed', 'true');
        return res.status(status ?? receipt.result.status).json(receipt.result.body);
    } catch (error) { return parseError(res, error, requestId); }
}

async function executeWrite(req: Request, res: Response, body: JsonRecord, path: string,
    perform: (client: PoolClient, requestId: string) => Promise<WriteResult>) {
    return write(res, async client => idempotent(client, req, req.method, path, body, requestId => perform(client, requestId)));
}

function listError(res: Response, error: unknown) { return parseError(res, error); }

router.get('/resource-sources/:id/automation-policy', async (req, res) => {
    try {
        const { limit, offset } = page(req.query);
        res.json(await transaction(pool, client => getPolicies(client, uuid(req.params.id, '来源 ID'), limit, offset)));
    } catch (error) { listError(res, error); }
});

router.get('/resource-automation/gates', async (req, res) => {
    try {
        const { limit, offset } = page(req.query);
        const key = parseScopeKey(req.query.scopeKey);
        res.json(await transaction(pool, client => getGates(client, key, limit, offset)));
    } catch (error) { listError(res, error); }
});

router.get('/resource-shadow-assessments', async (req, res) => {
    try {
        const { limit, offset } = page(req.query);
        const sourceId = req.query.sourceId === undefined ? undefined : uuid(req.query.sourceId, 'sourceId');
        const candidateId = req.query.candidateId === undefined ? undefined : uuid(req.query.candidateId, 'candidateId');
        const replayBatchId = req.query.replayBatchId === undefined ? undefined : uuid(req.query.replayBatchId, 'replayBatchId');
        const summary = req.query.summary === undefined ? undefined : text(req.query.summary, 'summary', 1, 40);
        if (summary && !['blocked', 'needs_review', 'eligible_for_next_gate'].includes(summary)) invalid('summary 无效');
        const reasonCode = req.query.reasonCode === undefined ? undefined : text(req.query.reasonCode, 'reasonCode', 1, 80);
        if (reasonCode && !(REASON_CODES as readonly string[]).includes(reasonCode)) invalid('reasonCode 无效');
        const from = req.query.from === undefined ? undefined : utcTimestamp(req.query.from, 'from');
        const to = req.query.to === undefined ? undefined : utcTimestamp(req.query.to, 'to');
        if (from && to && Date.parse(from) >= Date.parse(to)) invalid('to 必须晚于 from');
        const result = await transaction(pool, async client => {
            const [rows, count] = await Promise.all([client.query(`WITH filtered AS (
            SELECT a.id, a.source_revision_id AS "sourceRevisionId", a.candidate_id AS "candidateId", r.source_id AS "sourceId",
                   r.revision, a.policy_revision_id AS "policyRevisionId", a.evaluator_version AS "evaluatorVersion",
                   a.summary, a.action_results AS "actionResults", a.evidence, a.replay_batch_id AS "replayBatchId", a.created_at AS "createdAt",
                   (a.replay_batch_id IS NULL AND a.source_revision_id = latest.id
                    AND a.input_fingerprint = c.ingest_fingerprint
                    AND r.global_gate_version = global_head.gate_version
                    AND r.site_gate_version = site_head.gate_version
                    AND r.source_gate_version = source_head.gate_version
                    AND global_event.mode = 'shadow'
                    AND site_event.mode = 'shadow'
                    AND source_event.mode = 'shadow'
                    AND r.policy_revision_id IS NOT DISTINCT FROM source_event.policy_revision_id) AS "isCurrent"
            FROM resource_shadow_assessments a JOIN resource_source_revisions r ON r.id = a.source_revision_id
            JOIN resource_candidates c ON c.id = a.candidate_id
            LEFT JOIN LATERAL (SELECT sr.id FROM resource_source_revisions sr WHERE sr.candidate_id = a.candidate_id
                ORDER BY sr.revision DESC LIMIT 1) latest ON true
            LEFT JOIN resource_automation_gate_heads global_head ON global_head.scope_key = 'global'
            LEFT JOIN resource_automation_gate_heads site_head ON site_head.scope_key = 'site:default'
            LEFT JOIN resource_automation_gate_heads source_head ON source_head.scope_key = 'source:' || r.source_id::text
            LEFT JOIN resource_automation_gate_events global_event
                ON global_event.scope_key = global_head.scope_key AND global_event.gate_version = global_head.gate_version
            LEFT JOIN resource_automation_gate_events site_event
                ON site_event.scope_key = site_head.scope_key AND site_event.gate_version = site_head.gate_version
            LEFT JOIN resource_automation_gate_events source_event
                ON source_event.scope_key = source_head.scope_key AND source_event.gate_version = source_head.gate_version
            WHERE ($1::uuid IS NULL OR r.source_id = $1) AND ($2::uuid IS NULL OR a.candidate_id = $2)
              AND ($3::text IS NULL OR a.summary = $3)
              AND ($5::timestamptz IS NULL OR a.created_at >= $5) AND ($6::timestamptz IS NULL OR a.created_at < $6)
              AND ($7::text IS NULL OR EXISTS (
                    SELECT 1 FROM jsonb_each(a.action_results) action
                    CROSS JOIN LATERAL jsonb_array_elements_text(action.value->'reasons') reason
                    WHERE reason.value = $7))
              AND (($4::uuid IS NULL AND a.replay_batch_id IS NULL) OR a.replay_batch_id = $4)
        ) SELECT *, count(*) OVER()::int AS total FROM filtered
          ORDER BY "createdAt" DESC, id DESC LIMIT $8 OFFSET $9`,
        [sourceId || null, candidateId || null, summary || null, replayBatchId || null, from || null, to || null,
            reasonCode || null, limit, offset]),
            client.query(`SELECT count(*)::int AS count FROM resource_shadow_assessments a
                JOIN resource_source_revisions r ON r.id = a.source_revision_id
                WHERE ($1::uuid IS NULL OR r.source_id = $1) AND ($2::uuid IS NULL OR a.candidate_id = $2)
                  AND ($3::text IS NULL OR a.summary = $3)
                  AND ($5::timestamptz IS NULL OR a.created_at >= $5) AND ($6::timestamptz IS NULL OR a.created_at < $6)
                  AND ($7::text IS NULL OR EXISTS (
                        SELECT 1 FROM jsonb_each(a.action_results) action
                        CROSS JOIN LATERAL jsonb_array_elements_text(action.value->'reasons') reason
                        WHERE reason.value = $7))
                  AND (($4::uuid IS NULL AND a.replay_batch_id IS NULL) OR a.replay_batch_id = $4)`,
            [sourceId || null, candidateId || null, summary || null, replayBatchId || null, from || null, to || null, reasonCode || null])]);
            return { items: rows.rows, total: Number(count.rows[0].count), limit, offset };
        });
        res.json(result);
    } catch (error) { listError(res, error); }
});

router.get('/resource-review-cases', async (req, res) => {
    try {
        const { limit, offset } = page(req.query);
        const sourceId = req.query.sourceId === undefined ? undefined : uuid(req.query.sourceId, 'sourceId');
        const reasonCode = req.query.reasonCode === undefined ? undefined : text(req.query.reasonCode, 'reasonCode', 1, 80);
        const state = req.query.state === undefined ? undefined : text(req.query.state, 'state', 1, 20);
        if (state && !['open', 'snoozed', 'resolved', 'dismissed'].includes(state)) invalid('state 无效');
        const currentOnly = req.query.currentOnly === undefined ? true : req.query.currentOnly === 'true';
        if (req.query.currentOnly !== undefined && !['true', 'false'].includes(String(req.query.currentOnly))) invalid('currentOnly 无效');
        res.json(await transaction(pool, client => listCases(client, { sourceId, reasonCode, state, currentOnly, limit, offset })));
    } catch (error) { listError(res, error); }
});

router.get('/resource-review-cases/:id', async (req, res) => {
    try {
        const { limit, offset } = page(req.query);
        const result = await transaction(pool, client => getCase(client, uuid(req.params.id, '案例 ID'), limit, offset));
        if (!result) throw new AutomationError('NOT_FOUND');
        const { members, total, limit: pageLimit, offset: pageOffset, events, ...item } = result;
        res.json({ item, members: { items: members, total, limit: pageLimit, offset: pageOffset }, history: events });
    } catch (error) { listError(res, error); }
});

router.post('/resource-sources/:id/automation-policy/preview', async (req, res) => {
    const requestId = randomUUID();
    try {
        const body = record(req.body);
        onlyKeys(body, ['policy', 'sourceRevisionIds']);
        if (!Array.isArray(body.sourceRevisionIds) || body.sourceRevisionIds.length > 50) invalid('sourceRevisionIds 数量必须为 0–50');
        const sourceId = uuid(req.params.id, '来源 ID');
        const ids = body.sourceRevisionIds.map((value, index) => uuid(value, `sourceRevisionIds[${index}]`));
        if (new Set(ids).size !== ids.length) invalid('sourceRevisionIds 不能重复');
        const policy = validatePolicy(body.policy);
        const summary = await transaction(pool, async client => {
            const gate = await lockShadowGates(client, sourceId);
            if (!gate) throw new AutomationError('GATE_PAUSED');
            if (!gate.policy?.scope.resourceTypes.some(type => canAnalyzeLocal(gate.policy, gate.now, type))) {
                throw new AutomationError('FORBIDDEN');
            }
            return previewPolicy(client, { sourceId, policy, sourceRevisionIds: ids });
        });
        res.setHeader('X-Request-Id', requestId);
        res.json(summary);
    } catch (error) { parseError(res, error, requestId); }
});

router.post('/resource-sources/:id/automation-policy', async (req, res) => {
    try {
        const body = record(req.body);
        onlyKeys(body, ['expectedRevision', 'policy', 'reason']);
        const parsed = { expectedRevision: integer(body.expectedRevision, 'expectedRevision'), policy: validatePolicy(body.policy), reason: reason(body.reason) };
        return executeWrite(req, res, parsed as unknown as JsonRecord, `/api/resource-sources/${uuid(req.params.id, '来源 ID')}/automation-policy`,
            async (client, requestId) => ({ status: 201, body: await savePolicy(client, uuid(req.params.id, '来源 ID'), parsed, requestId) as unknown as JsonRecord }));
    } catch (error) { return listError(res, error); }
});

router.post('/resource-automation/gates', async (req, res) => {
    try {
        const body = record(req.body);
        onlyKeys(body, ['scopeKey', 'expectedGateVersion', 'mode', 'reason', 'policyRevisionId', 'afterMessageId']);
        const scopeKey = parseScopeKey(body.scopeKey);
        if (body.mode !== 'paused' && body.mode !== 'shadow') invalid('mode 无效');
        const gate: GateInput = { scopeKey, expectedGateVersion: integer(body.expectedGateVersion, 'expectedGateVersion'),
            mode: body.mode, reason: reason(body.reason) };
        if (scopeKey.startsWith('source:') && gate.mode === 'shadow') {
            gate.policyRevisionId = body.policyRevisionId === null ? null : uuid(body.policyRevisionId, 'policyRevisionId');
            gate.afterMessageId = integer(body.afterMessageId, 'afterMessageId');
        } else if (body.policyRevisionId !== undefined || body.afterMessageId !== undefined) invalid('非来源影子开关不能设置来源策略或水位');
        return executeWrite(req, res, gate as unknown as JsonRecord, '/api/resource-automation/gates',
            async (client, requestId) => ({ status: 201, body: await setGate(client, gate, requestId) as unknown as JsonRecord }));
    } catch (error) { return listError(res, error); }
});

router.post('/resource-shadow-assessments/replay', async (req, res) => {
    try {
        const body = record(req.body);
        onlyKeys(body, ['sourceId', 'sourceRevisionIds', 'reason']);
        if (!Array.isArray(body.sourceRevisionIds) || body.sourceRevisionIds.length < 1 || body.sourceRevisionIds.length > 50) invalid('sourceRevisionIds 数量必须为 1–50');
        const parsed = { sourceId: uuid(body.sourceId, 'sourceId'), sourceRevisionIds: body.sourceRevisionIds.map((value, index) => uuid(value, `sourceRevisionIds[${index}]`)).sort(), reason: reason(body.reason) };
        if (new Set(parsed.sourceRevisionIds).size !== parsed.sourceRevisionIds.length) invalid('sourceRevisionIds 不能重复');
        return executeWrite(req, res, parsed as unknown as JsonRecord, '/api/resource-shadow-assessments/replay', async (client, requestId) => {
            const result = await replayAssessments(client, { ...parsed, actor: 'web-admin', requestId });
            return { status: 201, body: { ...result, count: result.assessmentIds.length } };
        });
    } catch (error) { return listError(res, error); }
});

router.post('/resource-review-cases/:id/resolve', async (req, res) => {
    try {
        const body = record(req.body);
        onlyKeys(body, ['expectedVersion', 'decision', 'reason', 'until']);
        if (typeof body.decision !== 'string' || !(decisions as readonly string[]).includes(body.decision)) invalid('decision 无效');
        const parsed: { expectedVersion: number; decision: 'resolve' | 'dismiss' | 'snooze'; reason: string; until?: string } = {
            expectedVersion: integer(body.expectedVersion, 'expectedVersion'), decision: body.decision as 'resolve' | 'dismiss' | 'snooze', reason: reason(body.reason),
        };
        if (parsed.decision === 'snooze') {
            parsed.until = text(body.until, 'until', 20, 24);
            if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(parsed.until) || !Number.isFinite(Date.parse(parsed.until))) invalid('until 必须是 UTC RFC 3339 时间');
            const snoozeUntil = Date.parse(parsed.until);
            if (snoozeUntil <= Date.now() || snoozeUntil > Date.now() + 30 * 24 * 60 * 60 * 1000) invalid('暂缓时间必须在未来 30 天内');
        } else if (body.until !== undefined) invalid('只有 snooze 可以设置 until');
        const id = uuid(req.params.id, '案例 ID');
        return executeWrite(req, res, parsed as unknown as JsonRecord, `/api/resource-review-cases/${id}/resolve`, async (client, requestId) => ({
            status: 200, body: await resolveCase(client, id, parsed, requestId) as unknown as JsonRecord,
        }));
    } catch (error) { return listError(res, error); }
});

export default router;
