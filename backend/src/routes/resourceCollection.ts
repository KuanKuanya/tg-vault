import { randomUUID } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { getAuthToken, requireAuth } from './auth.js';
import { pool } from '../db/index.js';
import { hashWebSessionToken } from '../services/webSessionStore.js';
import {
    cancelCollectionTask,
    CollectionSchedulerError,
    createCollectionTask,
    getCollectionTask,
    listCollectionTasks,
    recoverExpiredCollectionTasks,
    runCollectionTask,
    runCollectionTaskWithItems,
} from '../services/resource/collectionScheduler.js';
import { retryParseJob, RawRevisionServiceError, type IngestRawItem } from '../services/resource/rawRevisionService.js';
import { backfillLegacyBaseline, readBackfillProgress } from '../services/resource/legacyBaselineService.js';
import { listDeadLetters, resolveDeadLetter, retryDeadLetter } from '../services/resource/collectionDeadLetterService.js';
import { CollectorError } from '../services/resource/adapters/collectorTypes.js';
import {
    getScaleBatch,
    listScaleBatches,
    ScaleBatchError,
} from '../services/resource/scaleBatchService.js';
import { runScheduledScaleBatch } from '../services/resource/collectorRunService.js';

/**
 * M1 采集任务与解析任务管理接口。
 *
 * 浏览器端可以直接触发一次手动采集（原始条目由操作者投喂），
 * 查看采集任务、原始修订与解析任务的真实状态，并对失败任务执行重试恢复。
 */

const router = Router();
router.use(requireAuth);
router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

function actorOf(req: Request): string {
    const token = getAuthToken(req);
    return token ? `web:${hashWebSessionToken(token)}` : 'web:anonymous';
}

function optionalString(value: unknown): string | null {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function sendError(res: Response, error: unknown) {
    if (error instanceof CollectionSchedulerError) {
        return res.status(error.statusCode).json({ error: error.message, code: error.code });
    }
    if (error instanceof RawRevisionServiceError) {
        return res.status(error.statusCode).json({ error: error.message, code: error.code });
    }
    if (error instanceof CollectorError) {
        return res.status(error.statusCode).json({ error: error.message, code: error.code });
    }
    if (error instanceof ScaleBatchError) {
        return res.status(error.statusCode).json({ error: error.message, code: error.code });
    }
    console.error('采集任务接口失败:', error);
    return res.status(500).json({ error: '采集任务操作失败', code: 'COLLECTION_OPERATION_FAILED' });
}

/** 可选来源列表（供浏览器选择要投喂的来源）。 */
router.get('/sources', async (_req: Request, res: Response) => {
    try {
        const result = await pool.query(
            `SELECT id, kind, name, enabled, config->>'subscriptionId' AS "subscriptionId"
               FROM resource_sources ORDER BY created_at DESC LIMIT 200`);
        return res.json({ items: result.rows });
    } catch (error) { return sendError(res, error); }
});

/** 采集任务列表。 */
router.get('/tasks', async (req: Request, res: Response) => {
    try {
        return res.json(await listCollectionTasks(pool, {
            sourceId: optionalString(req.query.sourceId),
            streamKey: optionalString(req.query.streamKey),
            state: optionalString(req.query.state),
            limit: Number(req.query.limit ?? 50),
            offset: Number(req.query.offset ?? 0),
        }));
    } catch (error) { return sendError(res, error); }
});

/**
 * 创建采集任务。
 *
 * taskKind=manual 时 params.items 为原始观察条目，调度器领取后按新链路收件。
 */
router.post('/tasks', async (req: Request, res: Response) => {
    try {
        const body = (req.body ?? {}) as Record<string, unknown>;
        const taskKind = body.taskKind === 'backfill' ? 'backfill' : body.taskKind === 'scheduled' ? 'scheduled' : 'manual';
        const params = body.params && typeof body.params === 'object' && !Array.isArray(body.params)
            ? body.params as Record<string, unknown> : {};
        const created = await createCollectionTask(pool, {
            sourceId: String(body.sourceId ?? ''),
            streamKey: optionalString(body.streamKey),
            taskKind,
            requestId: optionalString(body.requestId),
            idempotencyKey: optionalString(body.idempotencyKey) ?? `manual:${randomUUID()}`,
            params: { ...params, actor: actorOf(req) },
        });
        return res.status(created.idempotent ? 200 : 201).json(created);
    } catch (error) { return sendError(res, error); }
});

/** 采集任务详情。 */
router.get('/tasks/:id', async (req: Request, res: Response) => {
    try {
        const task = await getCollectionTask(pool, req.params.id);
        if (!task) return res.status(404).json({ error: '采集任务不存在', code: 'TASK_NOT_FOUND' });
        return res.json(task);
    } catch (error) { return sendError(res, error); }
});

/** 取消排队中的采集任务。 */
router.post('/tasks/:id/cancel', async (req: Request, res: Response) => {
    try {
        return res.json(await cancelCollectionTask(pool, req.params.id));
    } catch (error) { return sendError(res, error); }
});

/**
 * 立即执行采集任务。
 * 调度器与本入口共用同一套领取语义，同时只会有一个执行方拿到租约。
 */
router.post('/tasks/:id/run', async (req: Request, res: Response) => {
    try {
        const task = await getCollectionTask(pool, req.params.id);
        if (!task) return res.status(404).json({ error: '采集任务不存在', code: 'TASK_NOT_FOUND' });
        if (task.taskKind === 'manual') {
            const items = Array.isArray(task.params.items) ? task.params.items as IngestRawItem[] : [];
            const result = await runCollectionTaskWithItems(pool, task.id, items, task.params.cursorAfter ?? null);
            return res.json(result);
        }
        return res.json(await runCollectionTask(pool, task.id));
    } catch (error) { return sendError(res, error); }
});

/** 回收过期采集租约（异常恢复入口）。 */
router.post('/tasks/recover-leases', async (_req: Request, res: Response) => {
    try {
        const recovered = await recoverExpiredCollectionTasks(pool);
        return res.json({ recovered });
    } catch (error) { return sendError(res, error); }
});

/** 解析任务列表（含失败原因，供异常定位）。 */
router.get('/parse-jobs', async (req: Request, res: Response) => {
    try {
        const state = optionalString(req.query.state);
        const sourceId = optionalString(req.query.sourceId);
        const result = await pool.query(
            `SELECT id, source_id AS "sourceId", external_key AS "externalKey", parser_version AS "parserVersion",
                    parse_generation AS "parseGeneration", mode, state, attempts,
                    last_error_code AS "lastErrorCode", last_error AS "lastError",
                    created_at AS "createdAt", updated_at AS "updatedAt", finished_at AS "finishedAt"
               FROM resource_parse_jobs
              WHERE ($1::text IS NULL OR state = $1) AND ($2::uuid IS NULL OR source_id = $2)
              ORDER BY created_at DESC LIMIT 200`,
            [state, sourceId]);
        return res.json({ items: result.rows });
    } catch (error) { return sendError(res, error); }
});

/** 人工重试失败的解析任务（异常恢复入口）。 */
router.post('/parse-jobs/:jobId/retry', async (req: Request, res: Response) => {
    try {
        const body = (req.body ?? {}) as Record<string, unknown>;
        return res.json(await retryParseJob(pool, {
            jobId: req.params.jobId,
            expectedExecutionGeneration: typeof body.expectedExecutionGeneration === 'number'
                ? body.expectedExecutionGeneration : null,
        }));
    } catch (error) { return sendError(res, error); }
});

/** 存量转基线进度。 */
router.get('/backfill', async (_req: Request, res: Response) => {
    try {
        return res.json(await readBackfillProgress(pool));
    } catch (error) { return sendError(res, error); }
});

/**
 * 执行存量转基线。
 * 默认只出清单（dryRun），必须显式 confirm=true 才落库，避免误触全库写入。
 */
router.post('/backfill', async (req: Request, res: Response) => {
    try {
        const body = (req.body ?? {}) as Record<string, unknown>;
        const confirm = body.confirm === true;
        const summary = await backfillLegacyBaseline(pool, {
            dryRun: !confirm,
            limit: typeof body.limit === 'number' ? body.limit : undefined,
            withMasters: body.withMasters !== false,
            actor: actorOf(req),
        });
        return res.json(summary);
    } catch (error) { return sendError(res, error); }
});

/**
 * 死信列表（采集队列）。
 *
 * 单条采集/解析失败落在死信里，不阻塞整批；运营可在此重试或丢弃。
 */
router.get('/dead-letters', async (req: Request, res: Response) => {
    try {
        const result = await listDeadLetters(pool, {
            sourceId: optionalString(req.query.sourceId),
            state: optionalString(req.query.state),
            reasonCode: optionalString(req.query.reasonCode),
            limit: Number(req.query.limit ?? 50),
            offset: Number(req.query.offset ?? 0),
        });
        return res.json({
            items: result.items.map(item => ({
                id: item.id,
                sourceId: item.sourceId,
                sourceKind: null,
                externalKey: item.externalKey,
                state: item.state,
                errorCode: item.reasonCode,
                errorMessage: item.errorMessage,
                attempts: item.attempts,
                createdAt: item.createdAt,
                updatedAt: item.updatedAt,
            })),
            total: result.total,
        });
    } catch (error) { return sendError(res, error); }
});

/** 重试死信：生成新的采集任务，不重复已有修订。 */
router.post('/dead-letters/:id/retry', async (req: Request, res: Response) => {
    try {
        const result = await retryDeadLetter(pool, req.params.id, { actor: actorOf(req) });
        return res.json({
            deadLetter: {
                id: result.deadLetter.id,
                sourceId: result.deadLetter.sourceId,
                sourceKind: null,
                externalKey: result.deadLetter.externalKey,
                state: result.deadLetter.state,
                errorCode: result.deadLetter.reasonCode,
                errorMessage: result.deadLetter.errorMessage,
                attempts: result.deadLetter.attempts,
                createdAt: result.deadLetter.createdAt,
                updatedAt: result.deadLetter.updatedAt,
            },
            task: {
                id: result.task.id,
                sourceId: result.deadLetter.sourceId,
                mode: 'manual',
                state: result.task.state,
                dryRun: false,
                considered: null,
                enqueued: null,
                skipped: null,
                errorCode: null,
                errorMessage: null,
                createdAt: null,
                finishedAt: null,
            },
        });
    } catch (error) { return sendError(res, error); }
});

/** 丢弃死信。 */
router.post('/dead-letters/:id/discard', async (req: Request, res: Response) => {
    try {
        const deadLetter = await resolveDeadLetter(pool, req.params.id, {
            resolution: 'discarded',
            actor: actorOf(req),
            reason: optionalString((req.body ?? {}).reason) ?? '运营丢弃',
        });
        return res.json({
            deadLetter: {
                id: deadLetter.id,
                sourceId: deadLetter.sourceId,
                sourceKind: null,
                externalKey: deadLetter.externalKey,
                state: deadLetter.state,
                errorCode: deadLetter.reasonCode,
                errorMessage: deadLetter.errorMessage,
                attempts: deadLetter.attempts,
                createdAt: deadLetter.createdAt,
                updatedAt: deadLetter.updatedAt,
            },
        });
    } catch (error) { return sendError(res, error); }
});

/* -------------------------------------------------------------------------- */
/* M7 多来源历史批次                                                            */
/* -------------------------------------------------------------------------- */

/** 批次台账列表（按 scope / 状态 / 来源类型 / 时间窗口分页）。 */
router.get('/scale-batches', async (req: Request, res: Response) => {
    try {
        return res.json(await listScaleBatches(pool, {
            scopeKey: optionalString(req.query.scopeKey),
            state: optionalString(req.query.state),
            sourceKind: optionalString(req.query.sourceKind),
            from: optionalString(req.query.from),
            to: optionalString(req.query.to),
            limit: Number(req.query.limit ?? 50),
            offset: Number(req.query.offset ?? 0),
        }));
    } catch (error) { return sendError(res, error); }
});

/** 批次详情（含任务明细）。 */
router.get('/scale-batches/:id', async (req: Request, res: Response) => {
    try {
        const detail = await getScaleBatch(pool, req.params.id);
        if (!detail) return res.status(404).json({ error: '批次不存在', code: 'SCALE_BATCH_NOT_FOUND' });
        return res.json(detail);
    } catch (error) { return sendError(res, error); }
});

/**
 * 手工触发一次多来源历史批次。
 *
 * 批次失败不阻塞新采集：某个来源失败 / 被限频 / 熔断只记入批次失败摘要，
 * 后续来源继续采集；批次自身的状态也不改变采集任务的状态机。
 */
router.post('/scale-batches', async (req: Request, res: Response) => {
    try {
        const body = (req.body ?? {}) as Record<string, unknown>;
        const result = await runScheduledScaleBatch(pool, {
            scopeKey: optionalString(body.scopeKey),
            windowStart: optionalString(body.windowStart),
            windowEnd: optionalString(body.windowEnd),
            batchKey: optionalString(body.batchKey),
            limit: typeof body.limit === 'number' ? body.limit : undefined,
            dryRun: body.dryRun === true,
            actor: actorOf(req),
            requestId: optionalString(body.requestId),
            maxSources: typeof body.maxSources === 'number' ? body.maxSources : undefined,
        });
        // 写操作记审计（总方案 §12.2）。
        await pool.query(
            `INSERT INTO resource_audit_events
                (entity_type, entity_id, action, actor_type, actor_id, request_id, before_summary, after_summary, reason)
             VALUES ('scale_batch', $1::uuid, 'run_scale_batch', 'operator', $2, $3, '{}'::jsonb, $4::jsonb, $5)`,
            [
                result.batch?.id ?? randomUUID(),
                actorOf(req),
                optionalString(body.requestId),
                JSON.stringify({
                    scopeKey: result.scopeKey,
                    dryRun: result.dryRun,
                    scanned: result.scanned,
                    succeeded: result.succeeded,
                    failed: result.failed,
                    skipped: result.skipped,
                    state: result.batch?.state ?? null,
                }),
                result.dryRun ? '多来源历史批次预演' : '手工触发多来源历史批次',
            ],
        );
        return res.status(202).json({
            batch: result.batch,
            created: result.created,
            dryRun: result.dryRun,
            scopeKey: result.scopeKey,
            scanned: result.scanned,
            succeeded: result.succeeded,
            failed: result.failed,
            skipped: result.skipped,
            results: result.results,
        });
    } catch (error) { return sendError(res, error); }
});

export default router;
