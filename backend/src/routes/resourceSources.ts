import { Router, type Request, type Response } from 'express';
import { requireAuth, getAuthToken } from './auth.js';
import { pool } from '../db/index.js';
import { hashWebSessionToken } from '../services/webSessionStore.js';
import { CollectorError } from '../services/resource/adapters/collectorTypes.js';
import { tryGetCollectorAdapter } from '../services/resource/adapters/collectorRegistry.js';
import type { CollectorSourceKind } from '../services/resource/adapters/collectorTypes.js';
import { listDeadLetters } from '../services/resource/collectionDeadLetterService.js';
import { runSourceCollection, type CollectorRunMode } from '../services/resource/collectorRunService.js';
import {
    getSourceHealth,
    pauseSource,
    resumeSource,
    type SourceHealthView,
} from '../services/resource/sourceHealthService.js';
import {
    assertSourceEnabled,
    decryptSourceConfig,
    encryptSourceConfig,
    listSourceKinds,
    redactSourceConfig,
    validateSourceKind,
} from '../services/resource/sourceRegistryService.js';
import { ResourceServiceError } from '../services/resource/resourceService.js';

/**
 * M6 来源与采集任务接口。
 *
 * 覆盖「来源登记 → 配置/启停 → 连接测试 → 手动采集（限量 + dry-run）→ 死信查看」，
 * 供浏览器端「来源与采集任务」页面完成日常处置。
 *
 * 安全约定：来源 config 只返回脱敏视图；密钥加密保存，不进入响应与日志。
 */

const router = Router();
router.use(requireAuth);
router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function actorOf(req: Request): string {
    const token = getAuthToken(req);
    return token ? `web:${hashWebSessionToken(token)}` : 'web:anonymous';
}

function requireUuid(value: unknown, field: string): string {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!UUID_PATTERN.test(text)) {
        throw new CollectorError(`${field} 无效`, 400, 'INVALID_INPUT');
    }
    return text.toLowerCase();
}

function optionalString(value: unknown): string | null {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function sendError(res: Response, error: unknown) {
    if (error instanceof CollectorError) {
        return res.status(error.statusCode).json({ error: error.message, code: error.code });
    }
    if (error instanceof ResourceServiceError) {
        return res.status(error.statusCode).json({ error: error.message, code: 'INVALID_INPUT' });
    }
    if ((error as { code?: string })?.code === '23505') {
        return res.status(409).json({ error: '来源已存在', code: 'SOURCE_ALREADY_EXISTS' });
    }
    console.error('资源来源接口失败:', error);
    return res.status(500).json({ error: '资源来源操作失败', code: 'SOURCE_OPERATION_FAILED' });
}

type SourceRow = {
    id: string;
    kind: string;
    name: string;
    enabled: boolean;
    config: Record<string, unknown> | null;
    schedule: string | null;
    ai_enabled: boolean;
    health_state: string;
    consecutive_failures: number;
    last_success_at: Date | null;
    last_error_code: string | null;
    last_latency_ms: number | null;
    circuit_open_until: Date | null;
    next_run_at: Date | null;
    max_concurrency: number;
    rate_limit_per_minute: number;
    max_batch_items: number;
    max_item_bytes: string | number;
    max_retries: number;
    backoff_seconds: number;
    backlog?: number | null;
};

const SOURCE_COLUMNS = `id, kind, name, enabled, config, schedule, ai_enabled, health_state, consecutive_failures,
    last_success_at, last_error_code, last_latency_ms, circuit_open_until, next_run_at,
    max_concurrency, rate_limit_per_minute, max_batch_items, max_item_bytes, max_retries, backoff_seconds`;

/** 来源视图（脱敏）。 */
function toSourceView(row: SourceRow) {
    return {
        id: row.id,
        kind: row.kind,
        name: row.name,
        enabled: row.enabled,
        aiEnabled: row.ai_enabled,
        schedule: row.schedule,
        nextRunAt: row.next_run_at ? row.next_run_at.toISOString() : null,
        health: toHealthView(row),
        limits: {
            maxConcurrency: Number(row.max_concurrency),
            rateLimitPerMinute: Number(row.rate_limit_per_minute),
            maxBatchItems: Number(row.max_batch_items),
            maxItemBytes: Number(row.max_item_bytes),
            maxRetries: Number(row.max_retries),
            backoffSeconds: Number(row.backoff_seconds),
        },
        config: redactSourceConfig(row.config ?? {}),
        backlog: row.backlog === undefined ? null : Number(row.backlog),
    };
}

/** 来源健康视图。 */
function toHealthView(row: SourceRow) {
    return {
        state: row.health_state,
        consecutiveFailures: Number(row.consecutive_failures),
        lastSuccessAt: row.last_success_at ? row.last_success_at.toISOString() : null,
        lastErrorCode: row.last_error_code,
        lastLatencyMs: row.last_latency_ms === null ? null : Number(row.last_latency_ms),
        circuitOpenUntil: row.circuit_open_until ? row.circuit_open_until.toISOString() : null,
    };
}

function healthViewOf(health: SourceHealthView) {
    return {
        state: health.healthState,
        consecutiveFailures: health.consecutiveFailures,
        lastSuccessAt: health.lastSuccessAt,
        lastErrorCode: health.lastErrorCode,
        lastLatencyMs: health.lastLatencyMs,
        circuitOpenUntil: health.circuitOpenUntil,
        circuitOpen: health.circuitOpen,
    };
}

async function loadSourceRow(sourceId: string): Promise<SourceRow | null> {
    const result = await pool.query<SourceRow>(
        `SELECT ${SOURCE_COLUMNS} FROM resource_sources WHERE id = $1::uuid`,
        [sourceId],
    );
    return result.rows[0] ?? null;
}

/** 来源类型登记表（新来源默认关闭，逐项灰度）。 */
router.get('/kinds', async (_req: Request, res: Response) => {
    try {
        return res.json({ items: await listSourceKinds(pool) });
    } catch (error) { return sendError(res, error); }
});

/** 来源列表（脱敏视图）。 */
router.get('/', async (req: Request, res: Response) => {
    try {
        let enabled: boolean | undefined;
        if (req.query.enabled !== undefined) {
            if (req.query.enabled !== 'true' && req.query.enabled !== 'false') {
                throw new CollectorError('enabled 参数无效', 400, 'INVALID_INPUT');
            }
            enabled = req.query.enabled === 'true';
        }
        const kind = optionalString(req.query.kind);
        const result = await pool.query<SourceRow>(
            `SELECT ${SOURCE_COLUMNS},
                (SELECT count(*)::int FROM resource_collection_tasks t
                  WHERE t.source_id = s.id AND t.state IN ('queued','running')) AS backlog
               FROM resource_sources s
              WHERE ($1::text IS NULL OR s.kind = $1)
                AND ($2::boolean IS NULL OR s.enabled = $2)
              ORDER BY s.created_at DESC, s.id DESC`,
            [kind, enabled ?? null],
        );
        return res.json({ items: result.rows.map(toSourceView) });
    } catch (error) { return sendError(res, error); }
});

/** 新建来源。 */
router.post('/', async (req: Request, res: Response) => {
    try {
        const body = (req.body ?? {}) as Record<string, unknown>;
        const kind = typeof body.kind === 'string' ? body.kind.trim() : '';
        if (!kind) throw new CollectorError('来源类型无效', 400, 'INVALID_INPUT');
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        if (!name) throw new CollectorError('来源名称无效', 400, 'INVALID_INPUT');
        // 来源类型必须已登记且已启用（新来源默认关闭）。
        await validateSourceKind(pool, kind);
        await assertSourceEnabled(pool, kind);

        const config = body.config && typeof body.config === 'object' && !Array.isArray(body.config)
            ? body.config as Record<string, unknown>
            : {};
        const inserted = await pool.query<SourceRow>(
            `INSERT INTO resource_sources
                (kind, name, enabled, config, schedule, created_by, max_concurrency, rate_limit_per_minute,
                    max_batch_items, max_item_bytes, updated_at)
             VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10, now())
             RETURNING ${SOURCE_COLUMNS}`,
            [
                kind,
                name,
                body.enabled === false ? false : true,
                JSON.stringify(encryptSourceConfig(config)),
                optionalString(body.schedule),
                actorOf(req),
                Number(body.maxConcurrency ?? 1),
                Number(body.rateLimitPerMinute ?? 30),
                Number(body.maxBatchItems ?? 100),
                Number(body.maxItemBytes ?? 10 * 1024 * 1024),
            ],
        );
        return res.status(201).json({ source: toSourceView(inserted.rows[0]) });
    } catch (error) { return sendError(res, error); }
});

/** 来源详情。 */
router.get('/:id', async (req: Request, res: Response) => {
    try {
        const sourceId = requireUuid(req.params.id, '来源 ID');
        const row = await loadSourceRow(sourceId);
        if (!row) return res.status(404).json({ error: '来源不存在', code: 'SOURCE_NOT_FOUND' });
        return res.json({ source: toSourceView(row) });
    } catch (error) { return sendError(res, error); }
});

/** 修改来源（config 留空表示不修改，不会回写脱敏视图）。 */
router.patch('/:id', async (req: Request, res: Response) => {
    try {
        const sourceId = requireUuid(req.params.id, '来源 ID');
        const body = (req.body ?? {}) as Record<string, unknown>;
        const existing = await loadSourceRow(sourceId);
        if (!existing) return res.status(404).json({ error: '来源不存在', code: 'SOURCE_NOT_FOUND' });

        const config = body.config && typeof body.config === 'object' && !Array.isArray(body.config)
            ? body.config as Record<string, unknown>
            : null;
        const updated = await pool.query<SourceRow>(
            `UPDATE resource_sources
                SET name = COALESCE($2, name),
                    enabled = COALESCE($3, enabled),
                    config = COALESCE($4::jsonb, config),
                    schedule = CASE WHEN $5::boolean THEN $6 ELSE schedule END,
                    max_concurrency = COALESCE($7, max_concurrency),
                    rate_limit_per_minute = COALESCE($8, rate_limit_per_minute),
                    max_batch_items = COALESCE($9, max_batch_items),
                    max_item_bytes = COALESCE($10, max_item_bytes),
                    updated_at = now()
              WHERE id = $1::uuid
              RETURNING ${SOURCE_COLUMNS}`,
            [
                sourceId,
                optionalString(body.name),
                typeof body.enabled === 'boolean' ? body.enabled : null,
                config === null ? null : JSON.stringify(encryptSourceConfig(config)),
                Object.prototype.hasOwnProperty.call(body, 'schedule'),
                optionalString(body.schedule),
                typeof body.maxConcurrency === 'number' ? body.maxConcurrency : null,
                typeof body.rateLimitPerMinute === 'number' ? body.rateLimitPerMinute : null,
                typeof body.maxBatchItems === 'number' ? body.maxBatchItems : null,
                typeof body.maxItemBytes === 'number' ? body.maxItemBytes : null,
            ],
        );
        return res.json({ source: toSourceView(updated.rows[0]) });
    } catch (error) { return sendError(res, error); }
});

/** 连接测试：调用来源适配器的健康检查。 */
router.post('/:id/test', async (req: Request, res: Response) => {
    try {
        const sourceId = requireUuid(req.params.id, '来源 ID');
        const row = await loadSourceRow(sourceId);
        if (!row) return res.status(404).json({ error: '来源不存在', code: 'SOURCE_NOT_FOUND' });
        const adapter = tryGetCollectorAdapter(row.kind as CollectorSourceKind);
        if (!adapter) {
            return res.status(409).json({ error: `没有可用于 ${row.kind} 的采集适配器`, code: 'NO_ADAPTER' });
        }
        const health = await adapter.healthCheck({
            sourceId: row.id,
            sourceKind: row.kind as CollectorSourceKind,
            config: decryptSourceConfig(row.config ?? {}),
            params: {},
            maxItems: 1,
            maxItemBytes: Number(row.max_item_bytes),
        });
        if (!health.ok) {
            return res.status(502).json({
                error: health.message ?? '来源连接测试失败',
                code: health.code ?? 'SOURCE_HEALTH_FAILED',
            });
        }
        return res.json({ health: { ...toHealthView(row), ok: true, latencyMs: health.latencyMs ?? null } });
    } catch (error) { return sendError(res, error); }
});

/** 立即采集（限量 + dry-run）。 */
router.post('/:id/run', async (req: Request, res: Response) => {
    try {
        const sourceId = requireUuid(req.params.id, '来源 ID');
        const body = (req.body ?? {}) as Record<string, unknown>;
        const mode: CollectorRunMode = body.mode === 'scheduled' ? 'scheduled'
            : body.mode === 'backfill' ? 'backfill' : 'manual';
        const limit = typeof body.limit === 'number' && body.limit > 0 ? Math.trunc(body.limit) : undefined;
        const dryRun = body.dryRun !== false;
        const result = await runSourceCollection(pool, sourceId, {
            mode,
            limit,
            dryRun,
            actor: actorOf(req),
        });
        const stats = result.task.stats ?? {};
        return res.status(202).json({
            task: {
                id: result.task.id,
                sourceId: result.task.sourceId,
                mode: result.task.taskKind,
                state: result.task.state,
                dryRun,
                considered: typeof stats.itemCount === 'number' ? stats.itemCount : null,
                enqueued: typeof stats.revisionsCreated === 'number' ? stats.revisionsCreated : null,
                skipped: typeof stats.unchanged === 'number' ? stats.unchanged : null,
                errorCode: result.task.errorCode,
                errorMessage: result.task.errorMessage,
                createdAt: result.task.createdAt,
                finishedAt: result.task.finishedAt,
            },
        });
    } catch (error) { return sendError(res, error); }
});

/** 暂停来源。 */
router.post('/:id/pause', async (req: Request, res: Response) => {
    try {
        const sourceId = requireUuid(req.params.id, '来源 ID');
        const body = (req.body ?? {}) as Record<string, unknown>;
        const reason = optionalString(body.reason);
        if (!reason) throw new CollectorError('暂停原因不能为空', 400, 'INVALID_INPUT');
        const existing = await loadSourceRow(sourceId);
        if (!existing) return res.status(404).json({ error: '来源不存在', code: 'SOURCE_NOT_FOUND' });
        await pool.query(
            `UPDATE resource_sources SET enabled = false, health_state = 'paused', last_error_code = 'SOURCE_PAUSED',
                    updated_at = now() WHERE id = $1::uuid`,
            [sourceId],
        );
        await pauseSource(pool, sourceId, { reason });
        const row = await loadSourceRow(sourceId);
        return res.json({ source: toSourceView(row as SourceRow) });
    } catch (error) { return sendError(res, error); }
});

/** 恢复来源。 */
router.post('/:id/resume', async (req: Request, res: Response) => {
    try {
        const sourceId = requireUuid(req.params.id, '来源 ID');
        const existing = await loadSourceRow(sourceId);
        if (!existing) return res.status(404).json({ error: '来源不存在', code: 'SOURCE_NOT_FOUND' });
        await pool.query(
            `UPDATE resource_sources SET enabled = true, updated_at = now() WHERE id = $1::uuid`,
            [sourceId],
        );
        await resumeSource(pool, sourceId);
        const row = await loadSourceRow(sourceId);
        return res.json({ source: toSourceView(row as SourceRow) });
    } catch (error) { return sendError(res, error); }
});

/** 来源健康视图。 */
router.get('/:id/health', async (req: Request, res: Response) => {
    try {
        const sourceId = requireUuid(req.params.id, '来源 ID');
        const health = await getSourceHealth(pool, sourceId);
        if (!health) return res.status(404).json({ error: '来源不存在', code: 'SOURCE_NOT_FOUND' });
        return res.json({ health: healthViewOf(health) });
    } catch (error) { return sendError(res, error); }
});

/** 某个来源下的死信列表。 */
router.get('/:id/dead-letters', async (req: Request, res: Response) => {
    try {
        const sourceId = requireUuid(req.params.id, '来源 ID');
        const result = await listDeadLetters(pool, {
            sourceId,
            state: optionalString(req.query.state),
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

export default router;
