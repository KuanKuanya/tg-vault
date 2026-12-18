import { createHash, randomUUID } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import type { PoolClient } from 'pg';
import { pool } from '../db/index.js';
import { transaction } from '../db/transaction.js';
import { requireAuth } from './auth.js';
import { AutomationError } from '../services/resource/automationError.js';
import { getGates, getPolicies, savePolicy, setGate, GATE_MODES, type GateInput } from '../services/resource/automationGates.js';
import { getCase, listCases, previewPolicy, replayAssessments, resolveCase } from '../services/resource/automationCases.js';
import { AUTOMATION_ACTIONS, canAnalyzeLocal, REASON_CODES, validatePolicy } from '../services/resource/shadowEvaluator.js';
import { GRAY_STAGES, listGrayReleases, revokeGrayRelease, upsertGrayRelease, type GrayReleaseInput } from '../services/resource/grayReleaseService.js';
import { lockShadowGates } from '../services/resource/automationGates.js';
import {
    EVALUATION_TASKS, EVALUATION_VERDICTS, getEvaluationRun, getEvaluationRunByKey, listEvaluationRuns,
    runEvaluationReplay, type EvaluationThresholds, type EvaluationVerdict,
} from '../services/resource/evaluationReplayService.js';
import type { AiEvalChatFn, AiEvalSample } from '../services/resource/aiEvalHarness.js';
import type { AiInputSource } from '../services/resource/aiRedactionService.js';
import { readAiConfig, type AiTask } from '../services/resource/aiConfigService.js';
import { AI_PROMPT_VERSION } from '../services/resource/aiPrompts.js';
import { AI_SCHEMA_VERSION, AI_TASK_JSON_SCHEMAS } from '../services/resource/aiSchemas.js';
import { callOllamaChat, checkOllamaHealth } from '../services/resource/aiProviderService.js';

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
    const parsed = text(value, 'scopeKey', 1, 80);
    if ((scopes as readonly string[]).includes(parsed)) return parsed;
    const site = parsed.match(/^site:([a-z0-9][a-z0-9_-]{0,63})$/);
    if (site) return `site:${site[1]}`;
    const match = parsed.match(/^source:([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i);
    if (!match) invalid('scopeKey 无效');
    return `source:${match[1].toLowerCase()}`;
}

function parseAction(value: unknown): string {
    const parsed = text(value, 'action', 1, 40);
    if (!(AUTOMATION_ACTIONS as readonly string[]).includes(parsed)) invalid('action 无效');
    return parsed;
}

function uuidList(value: unknown, name: string): string[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || value.length > 200) invalid(`${name}格式无效`);
    const items = value.map((item, index) => uuid(item, `${name}[${index}]`));
    if (new Set(items).size !== items.length) invalid(`${name}不能重复`);
    return items;
}

/** 可空文本字段。 */
function optionalText(value: unknown, name: string, max = 200): string | null {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string') invalid(`${name}格式无效`);
    const normalized = value.trim();
    if (normalized.length > max) invalid(`${name}长度无效`);
    return normalized.length ? normalized : null;
}

/** 标签数组。 */
function tagList(value: unknown, name: string): string[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || value.length > 30) invalid(`${name}格式无效`);
    return value.map((item, index) => text(item, `${name}[${index}]`, 1, 64));
}

/** 评测样本的受控输入（只允许安全字段；链接与凭据由脱敏层拦截）。 */
function parseEvalInput(value: unknown, name: string): AiInputSource {
    const input = record(value, name);
    onlyKeys(input, ['title', 'summary', 'body']);
    return {
        title: optionalText(input.title, `${name}.title`, 500),
        summary: optionalText(input.summary, `${name}.summary`, 2000),
        body: optionalText(input.body, `${name}.body`, 20000),
    };
}

/** 评测样本（带标注）。 */
function parseEvalSample(value: unknown, index: number): AiEvalSample {
    const name = `dataset[${index}]`;
    const sample = record(value, name);
    onlyKeys(sample, ['id', 'kind', 'task', 'input', 'imageBase64', 'truth']);
    const id = text(sample.id, `${name}.id`, 1, 64);
    const kind = text(sample.kind, `${name}.kind`, 1, 10);
    if (kind !== 'text' && kind !== 'image') invalid(`${name}.kind 无效`);
    const truth = record(sample.truth, `${name}.truth`);
    if (kind === 'text') {
        onlyKeys(truth, ['title', 'description', 'resourceType', 'category', 'releaseYear', 'tags']);
        const releaseYear = truth.releaseYear === undefined || truth.releaseYear === null
            ? null : integer(truth.releaseYear, `${name}.truth.releaseYear`, 1900, 2100);
        return {
            id, kind: 'text',
            input: parseEvalInput(sample.input, `${name}.input`),
            truth: {
                title: optionalText(truth.title, `${name}.truth.title`, 500),
                description: optionalText(truth.description, `${name}.truth.description`, 2000),
                resourceType: optionalText(truth.resourceType, `${name}.truth.resourceType`, 100),
                category: optionalText(truth.category, `${name}.truth.category`, 100),
                releaseYear,
                tags: tagList(truth.tags, `${name}.truth.tags`),
            },
        };
    }
    onlyKeys(truth, ['imageType', 'contentCategory', 'tags', 'ad', 'nsfw']);
    const nsfw = text(truth.nsfw, `${name}.truth.nsfw`, 1, 20);
    if (!['safe', 'suggestive', 'explicit', 'unknown'].includes(nsfw)) invalid(`${name}.truth.nsfw 无效`);
    if (typeof truth.ad !== 'boolean') invalid(`${name}.truth.ad 无效`);
    const imageBase64 = text(sample.imageBase64, `${name}.imageBase64`, 1, 200000);
    return {
        id, kind: 'image',
        input: parseEvalInput(sample.input, `${name}.input`),
        imageBase64,
        truth: {
            imageType: text(truth.imageType, `${name}.truth.imageType`, 1, 100),
            contentCategory: text(truth.contentCategory, `${name}.truth.contentCategory`, 1, 100),
            tags: tagList(truth.tags, `${name}.truth.tags`),
            ad: truth.ad,
            nsfw: nsfw as 'safe' | 'suggestive' | 'explicit' | 'unknown',
        },
    };
}

/** 门槛覆盖项。 */
function parseThresholds(value: unknown): EvaluationThresholds | undefined {
    if (value === undefined || value === null) return undefined;
    const source = record(value, 'thresholds');
    onlyKeys(source, ['fabrication', 'severeImageError', 'classificationAccuracy', 'tagPrecision',
        'humanAdoption', 'validationFailureRate', 'minSamples']);
    const result: Record<string, number> = {};
    for (const key of ['fabrication', 'severeImageError', 'classificationAccuracy', 'tagPrecision',
        'humanAdoption', 'validationFailureRate']) {
        const item = source[key];
        if (item === undefined || item === null) continue;
        if (typeof item !== 'number' || !Number.isFinite(item) || item < 0 || item > 1) invalid(`thresholds.${key} 无效`);
        result[key] = item;
    }
    if (source.minSamples !== undefined && source.minSamples !== null) {
        if (!Number.isSafeInteger(source.minSamples) || (source.minSamples as number) < 1 || (source.minSamples as number) > 500) {
            invalid('thresholds.minSamples 无效');
        }
        result.minSamples = source.minSamples as number;
    }
    return result as EvaluationThresholds;
}

function parseEvaluationTask(value: unknown): AiTask {
    const parsed = text(value, 'task', 1, 40);
    if (!(EVALUATION_TASKS as readonly string[]).includes(parsed)) invalid('task 无效');
    return parsed as AiTask;
}

function parseEvaluationVerdict(value: unknown): EvaluationVerdict {
    const parsed = text(value, 'verdict', 1, 20);
    if (!(EVALUATION_VERDICTS as readonly string[]).includes(parsed)) invalid('verdict 无效');
    return parsed as EvaluationVerdict;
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
        if (typeof body.mode !== 'string' || !(GATE_MODES as readonly string[]).includes(body.mode)) invalid('mode 无效');
        const gate: GateInput = { scopeKey, expectedGateVersion: integer(body.expectedGateVersion, 'expectedGateVersion'),
            mode: body.mode as GateInput['mode'], reason: reason(body.reason) };
        if (scopeKey.startsWith('source:') && gate.mode !== 'paused') {
            gate.policyRevisionId = body.policyRevisionId === null ? null : uuid(body.policyRevisionId, 'policyRevisionId');
            gate.afterMessageId = integer(body.afterMessageId, 'afterMessageId');
        } else if (body.policyRevisionId !== undefined || body.afterMessageId !== undefined) invalid('非来源闸门不能设置来源策略或水位');
        return executeWrite(req, res, gate as unknown as JsonRecord, '/api/resource-automation/gates',
            async (client, requestId) => ({ status: 201, body: await setGate(client, gate, requestId) as unknown as JsonRecord }));
    } catch (error) { return listError(res, error); }
});

router.get('/resource-automation/gray-releases', async (req, res) => {
    try {
        const { limit, offset } = page(req.query);
        const scopeKey = req.query.scopeKey === undefined ? undefined : parseScopeKey(req.query.scopeKey);
        const action = req.query.action === undefined ? undefined : parseAction(req.query.action);
        res.json(await transaction(pool, client => listGrayReleases(client, { scopeKey, action }, limit, offset)));
    } catch (error) { listError(res, error); }
});

router.post('/resource-automation/gray-releases', async (req, res) => {
    try {
        const body = record(req.body);
        onlyKeys(body, ['scopeKey', 'action', 'stage', 'rolloutPercent', 'allowList', 'denyList',
            'policyRevisionId', 'effectiveFrom', 'effectiveUntil', 'reason', 'modelDigest', 'promptVersion']);
        const stage = text(body.stage, 'stage', 1, 20);
        if (!(GRAY_STAGES as readonly string[]).includes(stage)) invalid('stage 无效');
        const parsed: GrayReleaseInput = {
            scopeKey: parseScopeKey(body.scopeKey),
            action: parseAction(body.action) as GrayReleaseInput['action'],
            stage: stage as GrayReleaseInput['stage'],
            rolloutPercent: body.rolloutPercent === undefined ? 0 : integer(body.rolloutPercent, 'rolloutPercent', 0, 100),
            allowList: uuidList(body.allowList, 'allowList'),
            denyList: uuidList(body.denyList, 'denyList'),
            policyRevisionId: body.policyRevisionId === undefined || body.policyRevisionId === null
                ? null : uuid(body.policyRevisionId, 'policyRevisionId'),
            effectiveFrom: body.effectiveFrom === undefined ? null : utcTimestamp(body.effectiveFrom, 'effectiveFrom'),
            effectiveUntil: body.effectiveUntil === undefined ? null : utcTimestamp(body.effectiveUntil, 'effectiveUntil'),
            reason: reason(body.reason),
            // 回放门槛绑定的 (模型, 提示词) 组合：给出时按该组合校验回放评测。
            modelDigest: body.modelDigest === undefined ? null : text(body.modelDigest, 'modelDigest', 1, 300),
            promptVersion: body.promptVersion === undefined ? null : text(body.promptVersion, 'promptVersion', 1, 100),
        };
        return executeWrite(req, res, parsed as unknown as JsonRecord, '/api/resource-automation/gray-releases',
            async (client, requestId) => ({ status: 201, body: await upsertGrayRelease(client, parsed, requestId) as unknown as JsonRecord }));
    } catch (error) { return listError(res, error); }
});

router.delete('/resource-automation/gray-releases/:id', async (req, res) => {
    try {
        const body = record(req.body ?? {});
        onlyKeys(body, ['reason']);
        const id = uuid(req.params.id, '灰度档 ID');
        const parsed = { id, reason: reason(body.reason) };
        return executeWrite(req, res, parsed as unknown as JsonRecord, `/api/resource-automation/gray-releases/${id}`,
            async (client, requestId) => ({ status: 200, body: await revokeGrayRelease(client, id, parsed, requestId) as unknown as JsonRecord }));
    } catch (error) { return listError(res, error); }
});

/** 回放评测运行台账（总方案 §13.7）：列表。 */
router.get('/resource-automation/evaluation-runs', async (req, res) => {
    try {
        const { limit, offset } = page(req.query);
        const task = req.query.task === undefined ? undefined : parseEvaluationTask(req.query.task);
        const verdict = req.query.verdict === undefined ? undefined : parseEvaluationVerdict(req.query.verdict);
        const from = req.query.from === undefined ? undefined : utcTimestamp(req.query.from, 'from');
        const to = req.query.to === undefined ? undefined : utcTimestamp(req.query.to, 'to');
        if (from && to && Date.parse(from) >= Date.parse(to)) invalid('to 必须晚于 from');
        const modelDigest = req.query.modelDigest === undefined ? undefined : text(req.query.modelDigest, 'modelDigest', 1, 300);
        const promptVersion = req.query.promptVersion === undefined ? undefined : text(req.query.promptVersion, 'promptVersion', 1, 100);
        const runKey = req.query.runKey === undefined ? undefined : text(req.query.runKey, 'runKey', 1, 300);
        const sourceScope = req.query.sourceScope === undefined ? undefined : text(req.query.sourceScope, 'sourceScope', 1, 120);
        res.json(await transaction(pool, client => listEvaluationRuns(client, {
            task, verdict, from, to, modelDigest, promptVersion, runKey, sourceScope, limit, offset,
        })));
    } catch (error) { listError(res, error); }
});

/** 回放评测运行详情。 */
router.get('/resource-automation/evaluation-runs/:id', async (req, res) => {
    try {
        const id = uuid(req.params.id, '评测运行 ID');
        const run = await transaction(pool, client => getEvaluationRun(client, id));
        if (!run) throw new AutomationError('NOT_FOUND');
        res.json({ run });
    } catch (error) { listError(res, error); }
});

/**
 * 触发一次离线回放评测。
 *
 * 边界：
 * - **模型调用不在数据库事务内**：回放跑完后才落台账；
 * - 幂等键是 run_key：已存在时复用既有运行记录（不重复回放）；
 * - AI 开关关闭 / 模型不可用 ⇒ 明确失败并给稳定错误码，绝不返回 passed；
 * - 写操作写审计（只记录结论，不记录样本素材）。
 */
router.post('/resource-automation/evaluation-runs', async (req, res) => {
    const requestId = randomUUID();
    try {
        const body = record(req.body);
        onlyKeys(body, ['task', 'runKey', 'dataset', 'datasetVersion', 'thresholds', 'sourceScope', 'reason',
            'modelDigest', 'modelName', 'promptVersion', 'schemaVersion', 'taxonomyVersion', 'redactionVersion']);
        const task = parseEvaluationTask(body.task);
        const runKey = text(body.runKey, 'runKey', 1, 300);
        if (!Array.isArray(body.dataset) || body.dataset.length < 1 || body.dataset.length > 500) invalid('dataset 数量必须为 1–500');
        const dataset = body.dataset.map((item, index) => parseEvalSample(item, index));
        const thresholds = parseThresholds(body.thresholds);
        const datasetVersion = body.datasetVersion === undefined ? null : text(body.datasetVersion, 'datasetVersion', 1, 100);
        const sourceScope = body.sourceScope === undefined ? null : text(body.sourceScope, 'sourceScope', 1, 120);
        const note = body.reason === undefined ? null : reason(body.reason);

        // 幂等：run_key 已存在 ⇒ 直接复用既有记录，绝不重复回放。
        const existing = await getEvaluationRunByKey(pool, runKey);
        if (existing) {
            res.setHeader('X-Request-Id', requestId);
            return res.status(200).json({ run: existing, reused: true, gates: [] });
        }

        const config = await readAiConfig(pool);
        if (!config.enabled) {
            throw new AutomationError('EVALUATION_AI_DISABLED', undefined, 'AI 全局开关未开启，无法回放评测');
        }
        const model = task === 'image_analyze' ? config.visionModel
            : task === 'embedding' ? config.embeddingModel : config.textModel;
        const health = await checkOllamaHealth({
            baseUrl: config.baseUrl, textModel: config.textModel, visionModel: config.visionModel,
            timeoutMs: Math.min(config.timeoutMs, 20_000),
        });
        const digest = health.reachable
            ? (health.models.find(item => item.name === model)?.digest
                ?? health.models.find(item => item.name.split(':')[0] === model.split(':')[0])?.digest)
            : undefined;
        const unavailable = !health.reachable
            ? { code: 'AI_PROVIDER_UNREACHABLE', message: health.errorMessage ?? '无法连接 Ollama 服务' }
            : (!digest ? { code: 'AI_MODEL_NOT_FOUND', message: 'Ollama 中不存在配置的模型' } : null);

        // 模型不可用时也必须留下明确的失败证据（绝不静默当作通过）。
        const chat: AiEvalChatFn = unavailable
            ? async () => { throw Object.assign(new Error(unavailable.message), { code: unavailable.code }); }
            : async (request) => {
                const result = await callOllamaChat({
                    baseUrl: config.baseUrl, model, messages: request.messages,
                    schema: request.schema ?? AI_TASK_JSON_SCHEMAS[request.task],
                    timeoutMs: config.timeoutMs, temperature: config.temperature,
                    maxOutputTokens: config.maxOutputTokens, task: request.task,
                });
                return { content: result.content };
            };

        const result = await runEvaluationReplay(pool, {
            task,
            dataset,
            modelDigest: body.modelDigest === undefined ? (digest ?? 'unavailable') : text(body.modelDigest, 'modelDigest', 1, 300),
            modelName: body.modelName === undefined ? (model || 'unknown') : text(body.modelName, 'modelName', 1, 300),
            promptVersion: body.promptVersion === undefined ? AI_PROMPT_VERSION : text(body.promptVersion, 'promptVersion', 1, 100),
            schemaVersion: body.schemaVersion === undefined ? AI_SCHEMA_VERSION : text(body.schemaVersion, 'schemaVersion', 1, 100),
            taxonomyVersion: body.taxonomyVersion === undefined ? config.taxonomyVersion : text(body.taxonomyVersion, 'taxonomyVersion', 1, 100),
            redactionVersion: body.redactionVersion === undefined ? config.redactionVersion : text(body.redactionVersion, 'redactionVersion', 1, 100),
            thresholds,
            runKey,
            datasetVersion,
            sourceScope,
            actor: 'web-admin',
            requestId,
            chat,
        });

        if (!result.reused) {
            await pool.query(`INSERT INTO resource_audit_events
                    (entity_type, entity_id, action, actor_type, actor_id, request_id, before_summary, after_summary, reason)
                VALUES ('resource_evaluation_run', $1, 'evaluation_replay_run', 'operator', 'web-admin', $2, '{}'::jsonb, $3::jsonb, $4)`,
            [result.run.id, requestId, JSON.stringify({
                runKey: result.run.runKey, task: result.run.task, verdict: result.run.verdict,
                blockerCode: result.run.blockerCode, sampleCount: result.run.sampleCount,
                datasetSize: result.run.datasetSize, modelDigest: result.run.modelDigest,
            }), note ?? '回放评测']);
        }
        res.setHeader('X-Request-Id', requestId);
        return res.status(result.reused ? 200 : 201).json({ run: result.run, reused: result.reused, gates: result.gates });
    } catch (error) { return parseError(res, error, requestId); }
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
