import { Router, type Request, type Response } from 'express';
import { randomUUID } from 'node:crypto';
import { getAuthToken, requireAuth } from './auth.js';
import { pool } from '../db/index.js';
import { hashWebSessionToken } from '../services/webSessionStore.js';
import {
    AI_TARGET_TYPES,
    AI_TASKS,
    readAiConfig,
    readAiSourceSettings,
    writeAiConfig,
    writeAiSourceSettings,
    type AiTargetType,
    type AiTask,
} from '../services/resource/aiConfigService.js';
import { AiHostPolicyError, assertAllowedAiBaseUrl } from '../services/resource/aiHostPolicy.js';
import { buildAiInput } from '../services/resource/aiRedactionService.js';
import { buildAiCacheKey } from '../services/resource/aiCacheService.js';
import { AI_PROMPT_VERSION } from '../services/resource/aiPrompts.js';
import { AI_SCHEMA_VERSION } from '../services/resource/aiSchemas.js';
import { checkOllamaHealth } from '../services/resource/aiProviderService.js';
import {
    countAiJobsToday,
    evaluateAiSendConditions,
    loadAiPolicySnapshot,
    loadAiTargetContext,
} from '../services/resource/aiPolicyGate.js';
import {
    computeAiTargetRevision,
    enqueueAiJob,
    getAiJob,
    listAiJobs,
    loadAiTargetRevision,
    type AiJobRecord,
} from '../services/resource/aiJobService.js';
import {
    acceptAiSuggestions,
    listAiJobSuggestions,
    listAiSuggestions,
    rejectAiSuggestions,
    AiAdoptionError,
} from '../services/resource/aiSuggestionService.js';
import { aiManager } from '../services/resource/aiManager.js';
import { enqueueImageAnalysis } from '../services/resource/imageAnalysisService.js';

/**
 * M5 AI 辅助内容理解 HTTP 入口（总方案 §13.2、§13.6、§13.8）。
 *
 * 边界：
 * - 全部接口使用既有认证（requireAuth 即管理员会话）；响应带 `Cache-Control: no-store`；
 * - AI 开关关闭时不入队、不发起任何外部请求（健康检查也返回 AI_DISABLED 且不外呼）；
 * - 模型只产出建议，采纳只允许 draft/reviewing 候选，人工锁定字段不会被覆盖；
 * - 错误统一使用 `{ error, code }` 信封，并带正确的 HTTP 状态码。
 */

const router = Router();
router.use(requireAuth);
router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function actorOf(req: Request): string {
    const token = getAuthToken(req);
    return token ? `web:${hashWebSessionToken(token)}` : 'web:anonymous';
}

function sendError(res: Response, error: unknown) {
    if (error instanceof AiAdoptionError) {
        return res.status(error.statusCode).json({ error: error.message, code: error.code });
    }
    if (error instanceof AiHostPolicyError) {
        return res.status(error.statusCode).json({ error: error.message, code: error.code });
    }
    if (error && typeof error === 'object' && 'statusCode' in error && 'code' in error) {
        const typed = error as { statusCode: number; code: string; message: string };
        return res.status(typed.statusCode).json({ error: typed.message, code: typed.code });
    }
    console.error('AI 资源操作失败');
    return res.status(500).json({ error: 'AI 资源操作失败', code: 'AI_INTERNAL_ERROR' });
}

function readString(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** 读取候选的受控输入素材（不含任何链接、提取码与凭据）。 */
async function loadCandidateSource(candidateId: string) {
    const result = await pool.query(`SELECT c.id, c.source_id, c.title, c.description, c.resource_type, c.category,
            c.tags, c.release_year, c.normalized_data, c.review_version, c.applied_raw_revision_id,
            c.created_at, c.updated_at, rc.body AS body
        FROM resource_candidates c
        LEFT JOIN resource_raw_contents rc ON rc.id = c.raw_content_id
        WHERE c.id = $1`, [candidateId]);
    const row = result.rows[0];
    if (!row) return null;
    return {
        id: String(row.id),
        sourceId: row.source_id ? String(row.source_id) : null,
        title: row.title ? String(row.title) : null,
        description: row.description ? String(row.description) : null,
        body: row.body ? String(row.body) : null,
        resourceType: row.resource_type ? String(row.resource_type) : null,
        category: row.category ? String(row.category) : null,
        tags: Array.isArray(row.tags) ? row.tags : [],
        releaseYear: row.release_year === null || row.release_year === undefined ? null : Number(row.release_year),
        normalizedData: (row.normalized_data ?? {}) as Record<string, unknown>,
        reviewVersion: Number(row.review_version ?? 1),
        appliedRawRevisionId: row.applied_raw_revision_id ? String(row.applied_raw_revision_id) : null,
        createdAt: new Date(row.created_at as string).toISOString(),
    };
}

/** 规则提示（只取安全字段）。 */
function ruleHintsOf(source: {
    resourceType: string | null;
    category: string | null;
    tags: string[];
    releaseYear: number | null;
    normalizedData: Record<string, unknown>;
}) {
    const normalized = source.normalizedData ?? {};
    return {
        resourceType: source.resourceType ?? undefined,
        category: source.category ?? undefined,
        tags: source.tags.length ? source.tags : undefined,
        releaseYear: source.releaseYear ?? undefined,
        panType: typeof normalized.panType === 'string' ? normalized.panType : undefined,
        platform: typeof normalized.platform === 'string' ? normalized.platform : undefined,
        fileCount: typeof normalized.fileCount === 'number' ? normalized.fileCount : undefined,
    };
}

/** 解析任务的模型（未配置时返回空串）。 */
function modelForTask(config: { textModel: string; visionModel: string; embeddingModel: string }, task: AiTask): string {
    if (task === 'image_analyze') return config.visionModel;
    if (task === 'embedding') return config.embeddingModel;
    return config.textModel;
}

/** 读取当前配置；配置损坏时返回明确错误。 */
async function currentConfig() {
    return await readAiConfig(pool);
}

/** AI 全局配置。 */
router.get('/config', async (_req: Request, res: Response) => {
    try {
        const config = await currentConfig();
        return res.json({ config, enabled: config.enabled });
    } catch (error) { return sendError(res, error); }
});

/** 更新 AI 全局配置（部分配置；开启时校验主机白名单与模型配置）。 */
router.put('/config', async (req: Request, res: Response) => {
    try {
        const config = await writeAiConfig(req.body, pool);
        return res.json({ config });
    } catch (error) { return sendError(res, error); }
});

/**
 * 来源级 AI 开关（P1-02 完整调用链）。
 *
 * 来源级开关只能收紧：缺省视为未开启，没有配置就不产生任何外部请求。
 * 读取接口是唯一的写入口缺口补齐——此前 `writeAiSourceSettings` 无路由调用方，
 * 导致来源级开关永远无法打开，AI 链路在来源维度上恒为 409。
 */
router.get('/source-settings', async (_req: Request, res: Response) => {
    try {
        return res.json({ settings: await readAiSourceSettings(pool) });
    } catch (error) { return sendError(res, error); }
});

/** 更新来源级 AI 开关（整体覆盖；键必须是来源 UUID，值只含 enabled / reuseScope）。 */
router.put('/source-settings', async (req: Request, res: Response) => {
    try {
        const settings = await writeAiSourceSettings(req.body?.settings ?? req.body, pool);
        return res.json({ settings });
    } catch (error) { return sendError(res, error); }
});

/**
 * Ollama 健康检查。
 *
 * AI 开关关闭时不发起任何外部请求，直接返回 `AI_DISABLED`，保持「默认关闭零请求」。
 */
router.post('/health', async (req: Request, res: Response) => {
    try {
        const config = await currentConfig();
        const baseUrl = readString(req.body?.baseUrl) ?? config.baseUrl;
        const textModel = readString(req.body?.textModel) ?? config.textModel;
        const visionModel = readString(req.body?.visionModel) ?? config.visionModel;
        assertAllowedAiBaseUrl(baseUrl, config.extraAllowedHosts ?? []);
        if (!config.enabled) {
            return res.json({
                reachable: false,
                models: [],
                textModel: null,
                visionModel: null,
                errorCode: 'AI_DISABLED',
                errorMessage: 'AI 功能未开启，未发起任何外部请求',
            });
        }
        const health = await checkOllamaHealth({
            baseUrl,
            textModel,
            visionModel,
            timeoutMs: Math.min(config.timeoutMs, 20_000),
        });
        return res.json(health);
    } catch (error) { return sendError(res, error); }
});

/** 单个目标入队一个 AI 任务（幂等）。 */
router.post('/tasks', async (req: Request, res: Response) => {
    try {
        const targetType = req.body?.targetType as AiTargetType | undefined;
        const task = req.body?.task as AiTask | undefined;
        const targetId = readString(req.body?.targetId);
        if (!targetType || !AI_TARGET_TYPES.includes(targetType)) {
            return res.status(400).json({ error: 'targetType 无效', code: 'AI_REQUEST_INVALID' });
        }
        if (!task || !AI_TASKS.includes(task)) {
            return res.status(400).json({ error: 'task 无效', code: 'AI_REQUEST_INVALID' });
        }
        if (!targetId || !UUID_PATTERN.test(targetId)) {
            return res.status(400).json({ error: 'targetId 无效', code: 'AI_REQUEST_INVALID' });
        }
        const config = await currentConfig();
        if (!config.enabled) {
            return res.status(409).json({ error: 'AI 全局开关未开启，不入队', code: 'AI_GLOBAL_DISABLED' });
        }
        const target = await loadAiTargetContext(targetType, targetId, pool);
        if (!target) {
            return res.status(404).json({ error: '目标不存在', code: 'AI_TARGET_NOT_FOUND' });
        }
        const sourceSettings = (await readAiSourceSettings(pool))[target.sourceId ?? ''];
        const policy = target.sourceId ? await loadAiPolicySnapshot(target.sourceId, pool) : null;
        const decision = evaluateAiSendConditions({
            config, task, target, sourceSettings, policy, dailyUsage: await countAiJobsToday(pool),
        });
        if (!decision.allowed) {
            return res.status(409).json({ error: decision.reason, code: decision.code });
        }

        const source = targetType === 'candidate' ? await loadCandidateSource(targetId) : null;
        if (targetType === 'candidate' && !source) {
            return res.status(404).json({ error: '候选不存在', code: 'AI_TARGET_NOT_FOUND' });
        }

        // P1-03：图片分析必须走图片域专用的入队入口。
        //
        // 通用入队路径只准备**文本**快照，而图片任务需要的是受控图片快照
        // （analysisId / imageId / sha256 / 文件引用）。走通用路径入队的图片任务
        // 会被 worker 以 AI_INPUT_SNAPSHOT_MISSING 判死——页面上的「发起分析」
        // 按钮看得见却点不通。这里显式分流到 enqueueImageAnalysis。
        if (targetType === 'image_usage' && task === 'image_analyze') {
            const health = await checkOllamaHealth({
                baseUrl: config.baseUrl,
                textModel: config.textModel,
                visionModel: config.visionModel,
                timeoutMs: Math.min(config.timeoutMs, 20_000),
            });
            if (!health.reachable) {
                return res.status(502).json({
                    error: health.errorMessage ?? '无法连接 Ollama 服务',
                    code: health.errorCode ?? 'AI_PROVIDER_UNREACHABLE',
                });
            }
            const visionAvailable = health.models.some(item => item.name === config.visionModel
                || item.name.split(':')[0] === config.visionModel.split(':')[0]);
            if (!visionAvailable) {
                return res.status(409).json({ error: 'Ollama 中不存在配置的视觉模型', code: 'AI_MODEL_NOT_FOUND' });
            }
            const result = await enqueueImageAnalysis({ db: pool, usageId: targetId });
            return res.status(201).json({ job: result.job, analysis: result.analysis });
        }
        // P1-02：目标修订号以**服务端权威读数**为准（与 worker 发送前的二次校验同源）。
        // 不采信客户端自报的版本号：非 candidate 目标（image_usage）此前用候选口径算出
        // `v1:raw:none`，与真实修订不一致，入队后立刻被判 superseded。
        const targetRevision = await loadAiTargetRevision(targetType, targetId, pool);
        if (!targetRevision) {
            return res.status(409).json({ error: '目标修订不可判定，不入队', code: 'AI_TARGET_REVISION_UNAVAILABLE' });
        }

        const model = modelForTask(config, task);
        const health = await checkOllamaHealth({
            baseUrl: config.baseUrl,
            textModel: config.textModel,
            visionModel: config.visionModel,
            timeoutMs: Math.min(config.timeoutMs, 20_000),
        });
        if (!health.reachable) {
            return res.status(502).json({ error: health.errorMessage ?? '无法连接 Ollama 服务', code: health.errorCode ?? 'AI_PROVIDER_UNREACHABLE' });
        }
        const digest = health.models.find(item => item.name === model)?.digest
            ?? health.models.find(item => item.name.split(':')[0] === model.split(':')[0])?.digest;
        if (!digest) {
            return res.status(409).json({ error: 'Ollama 中不存在配置的模型', code: 'AI_MODEL_NOT_FOUND' });
        }

        const input = buildAiInput({
            title: source?.title ?? null,
            summary: source?.description ?? null,
            body: source?.body ?? null,
            ruleHints: source ? ruleHintsOf(source) : null,
        }, { maxInputChars: config.maxInputChars, redactionVersion: config.redactionVersion });

        const reuseScope = sourceSettings?.reuseScope
            ?? (target.sourceId ? `source:${target.sourceId}` : `target:${targetType}:${targetId}`);
        const cacheKey = buildAiCacheKey({
            modelDigest: digest,
            task,
            promptVersion: AI_PROMPT_VERSION,
            schemaVersion: AI_SCHEMA_VERSION,
            redactionVersion: config.redactionVersion,
            taxonomyVersion: config.taxonomyVersion,
            inputHash: input.inputHash,
            reuseScope,
        });

        const { job } = await enqueueAiJob({
            targetType,
            targetId,
            targetRevision,
            task,
            cacheKey,
            inputHash: input.inputHash,
            inputSnapshot: {
                text: input.text,
                lines: input.lines,
                truncated: input.truncated,
                totalLines: input.totalLines,
                includedLines: input.includedLines,
                redactionVersion: input.redactionVersion,
                inputHash: input.inputHash,
            },
            modelDigest: digest,
            promptVersion: AI_PROMPT_VERSION,
            schemaVersion: AI_SCHEMA_VERSION,
            redactionVersion: config.redactionVersion,
            taxonomyVersion: config.taxonomyVersion,
            maxAttempts: config.maxAttempts,
        }, pool);
        return res.status(201).json({ job });
    } catch (error) { return sendError(res, error); }
});

/**
 * 批量回填（管理员）。
 *
 * 约束：必须给 limit（禁止一次入队全库）、必须显式 dryRun；按来源/时间过滤；整批审计。
 */
router.post('/tasks/batch', async (req: Request, res: Response) => {
    try {
        const targetType = req.body?.targetType as AiTargetType | undefined;
        const task = req.body?.task as AiTask | undefined;
        const limit = Number(req.body?.limit);
        const dryRun = req.body?.dryRun;
        if (!targetType || !AI_TARGET_TYPES.includes(targetType)) {
            return res.status(400).json({ error: 'targetType 无效', code: 'AI_REQUEST_INVALID' });
        }
        if (!task || !AI_TASKS.includes(task)) {
            return res.status(400).json({ error: 'task 无效', code: 'AI_REQUEST_INVALID' });
        }
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
            return res.status(400).json({ error: 'limit 必须是 1 到 500 之间的整数', code: 'AI_REQUEST_INVALID' });
        }
        if (typeof dryRun !== 'boolean') {
            return res.status(400).json({ error: 'dryRun 必须显式给出', code: 'AI_REQUEST_INVALID' });
        }
        const sourceId = readString(req.body?.sourceId);
        const createdFrom = readString(req.body?.createdFrom);
        const createdTo = readString(req.body?.createdTo);
        if (sourceId && !UUID_PATTERN.test(sourceId)) {
            return res.status(400).json({ error: 'sourceId 无效', code: 'AI_REQUEST_INVALID' });
        }
        const config = await currentConfig();
        if (!config.enabled) {
            return res.status(409).json({ error: 'AI 全局开关未开启，不入队', code: 'AI_GLOBAL_DISABLED' });
        }

        const conditions: string[] = [];
        const params: unknown[] = [];
        if (sourceId) { params.push(sourceId); conditions.push(`source_id = $${params.length}`); }
        if (createdFrom) { params.push(createdFrom); conditions.push(`created_at >= $${params.length}::timestamptz`); }
        if (createdTo) { params.push(createdTo); conditions.push(`created_at <= $${params.length}::timestamptz`); }
        const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
        params.push(limit);
        const rows = (await pool.query(`SELECT id, source_id FROM resource_candidates ${where}
            ORDER BY created_at ASC LIMIT $${params.length}`, params)).rows;

        const model = modelForTask(config, task);
        const health = await checkOllamaHealth({
            baseUrl: config.baseUrl,
            textModel: config.textModel,
            visionModel: config.visionModel,
            timeoutMs: Math.min(config.timeoutMs, 20_000),
        });
        if (!health.reachable) {
            return res.status(502).json({ error: health.errorMessage ?? '无法连接 Ollama 服务', code: health.errorCode ?? 'AI_PROVIDER_UNREACHABLE' });
        }
        const digest = health.models.find(item => item.name === model)?.digest
            ?? health.models.find(item => item.name.split(':')[0] === model.split(':')[0])?.digest;
        if (!digest) {
            return res.status(409).json({ error: 'Ollama 中不存在配置的模型', code: 'AI_MODEL_NOT_FOUND' });
        }

        const jobIds: string[] = [];
        let enqueued = 0;
        let skipped = 0;
        const sourceSettings = await readAiSourceSettings(pool);
        for (const row of rows) {
            const target = await loadAiTargetContext('candidate', String(row.id), pool);
            if (!target) { skipped += 1; continue; }
            const policy = target.sourceId ? await loadAiPolicySnapshot(target.sourceId, pool) : null;
            const decision = evaluateAiSendConditions({
                config, task, target,
                sourceSettings: sourceSettings[target.sourceId ?? ''],
                policy,
                dailyUsage: await countAiJobsToday(pool),
            });
            if (!decision.allowed) { skipped += 1; continue; }
            if (dryRun) { enqueued += 1; continue; }
            const source = await loadCandidateSource(String(row.id));
            if (!source) { skipped += 1; continue; }
            const input = buildAiInput({
                title: source.title,
                summary: source.description,
                body: source.body,
                ruleHints: ruleHintsOf(source),
            }, { maxInputChars: config.maxInputChars, redactionVersion: config.redactionVersion });
            const reuseScope = sourceSettings[target.sourceId ?? '']?.reuseScope
                ?? (target.sourceId ? `source:${target.sourceId}` : `target:candidate:${target.targetId}`);
            const cacheKey = buildAiCacheKey({
                modelDigest: digest,
                task,
                promptVersion: AI_PROMPT_VERSION,
                schemaVersion: AI_SCHEMA_VERSION,
                redactionVersion: config.redactionVersion,
                taxonomyVersion: config.taxonomyVersion,
                inputHash: input.inputHash,
                reuseScope,
            });
            const { job, created } = await enqueueAiJob({
                targetType: 'candidate',
                targetId: String(row.id),
                targetRevision: computeAiTargetRevision({
                    reviewVersion: source.reviewVersion,
                    appliedRawRevisionId: source.appliedRawRevisionId,
                }),
                task,
                cacheKey,
                inputHash: input.inputHash,
                inputSnapshot: {
                    text: input.text,
                    lines: input.lines,
                    truncated: input.truncated,
                    totalLines: input.totalLines,
                    includedLines: input.includedLines,
                    redactionVersion: input.redactionVersion,
                    inputHash: input.inputHash,
                },
                modelDigest: digest,
                promptVersion: AI_PROMPT_VERSION,
                schemaVersion: AI_SCHEMA_VERSION,
                redactionVersion: config.redactionVersion,
                taxonomyVersion: config.taxonomyVersion,
                maxAttempts: config.maxAttempts,
            }, pool);
            if (created) enqueued += 1;
            else skipped += 1;
            jobIds.push(job.id);
        }

        await pool.query(`INSERT INTO resource_audit_events
                (entity_type, entity_id, action, actor_type, actor_id, request_id, before_summary, after_summary, reason)
            VALUES ('ai_batch', $1, 'ai_batch_enqueue', 'operator', $2, $3, '{}'::jsonb, $4::jsonb, $5)`,
        [randomUUID(), actorOf(req), randomUUID(),
            JSON.stringify({ targetType, task, limit, considered: rows.length, enqueued, skipped, dryRun }),
            dryRun ? 'AI 批量回填预演' : 'AI 批量回填']);

        return res.json({ dryRun, considered: rows.length, enqueued, skipped, jobIds });
    } catch (error) { return sendError(res, error); }
});

/** 任务列表。 */
router.get('/jobs', async (req: Request, res: Response) => {
    try {
        const jobs = await listAiJobs({
            targetType: readString(req.query.targetType) as AiTargetType | undefined,
            targetId: readString(req.query.targetId),
            status: readString(req.query.status) as AiJobRecord['status'] | undefined,
            task: readString(req.query.task) as AiTask | undefined,
            limit: req.query.limit ? Number(req.query.limit) : undefined,
        }, pool);
        return res.json({ jobs });
    } catch (error) { return sendError(res, error); }
});

/** 任务详情（含建议）。 */
router.get('/jobs/:jobId', async (req: Request, res: Response) => {
    try {
        const job = await getAiJob(req.params.jobId, pool);
        if (!job) return res.status(404).json({ error: 'AI 任务不存在', code: 'AI_JOB_NOT_FOUND' });
        const suggestions = await listAiJobSuggestions(job.id, pool);
        return res.json({ job, suggestions });
    } catch (error) { return sendError(res, error); }
});

/** 采纳建议（只允许 draft/reviewing 候选，人工锁定字段不会被覆盖）。 */
router.post('/jobs/:jobId/accept', async (req: Request, res: Response) => {
    try {
        const suggestionIds = Array.isArray(req.body?.suggestionIds)
            ? req.body.suggestionIds.filter((item: unknown): item is string => typeof item === 'string')
            : [];
        if (!suggestionIds.length) {
            return res.status(400).json({ error: 'suggestionIds 不能为空', code: 'AI_REQUEST_INVALID' });
        }
        const expectedReviewVersion = typeof req.body?.expectedReviewVersion === 'number'
            ? req.body.expectedReviewVersion : undefined;
        const result = await acceptAiSuggestions({
            jobId: req.params.jobId,
            suggestionIds,
            expectedReviewVersion,
            actor: actorOf(req),
            requestId: randomUUID(),
        }, pool);
        return res.json(result);
    } catch (error) { return sendError(res, error); }
});

/** 拒绝建议。 */
router.post('/jobs/:jobId/reject', async (req: Request, res: Response) => {
    try {
        const suggestionIds = Array.isArray(req.body?.suggestionIds)
            ? req.body.suggestionIds.filter((item: unknown): item is string => typeof item === 'string')
            : [];
        if (!suggestionIds.length) {
            return res.status(400).json({ error: 'suggestionIds 不能为空', code: 'AI_REQUEST_INVALID' });
        }
        const result = await rejectAiSuggestions({
            jobId: req.params.jobId,
            suggestionIds,
            reason: readString(req.body?.reason),
            actor: actorOf(req),
        }, pool);
        return res.json(result);
    } catch (error) { return sendError(res, error); }
});

/** 建议列表。 */
router.get('/suggestions', async (req: Request, res: Response) => {
    try {
        const suggestions = await listAiSuggestions({
            targetType: readString(req.query.targetType) as AiTargetType | undefined,
            targetId: readString(req.query.targetId),
            decision: readString(req.query.decision) as 'proposed' | 'accepted' | 'rejected' | 'stale' | undefined,
            limit: req.query.limit ? Number(req.query.limit) : undefined,
        }, pool);
        return res.json({ suggestions });
    } catch (error) { return sendError(res, error); }
});

/** 暂停/恢复 AI（暂停期间不再领取新任务，也不发起外部请求）。 */
router.post('/pause', async (req: Request, res: Response) => {
    try {
        if (typeof req.body?.paused !== 'boolean') {
            return res.status(400).json({ error: 'paused 必须是布尔值', code: 'AI_REQUEST_INVALID' });
        }
        const paused = await aiManager.setPaused(req.body.paused);
        await pool.query(`INSERT INTO resource_audit_events
                (entity_type, entity_id, action, actor_type, actor_id, request_id, before_summary, after_summary, reason)
            VALUES ('ai_config', $1, 'ai_pause', 'operator', $2, $3, '{}'::jsonb, $4::jsonb, '人工暂停或恢复 AI')`,
        [randomUUID(), actorOf(req), randomUUID(), JSON.stringify({ paused })]);
        return res.json({ paused, circuit: aiManager.getCircuitState() });
    } catch (error) { return sendError(res, error); }
});

/** 当前暂停状态（供运营台展示）。 */
export default router;
