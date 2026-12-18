import { randomUUID } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { pool } from '../db/index.js';
import { checkDistributionShare, queueShareRepair, type DistributionAccount } from '../services/resource/distributionHealth.js';
import { requireAuth } from './auth.js';
import {
    createResourceDistributionPlan,
    distributionIdempotencyKey,
    DistributionPlanError,
    getResourceDistributionPlan,
    listResourceDistributionPlans,
} from '../services/resource/distributionPlanService.js';
import {
    readRoute,
    switchRoute,
    type RouteState,
} from '../services/resource/distributionExecutionService.js';
import { hashWebSessionToken } from '../services/webSessionStore.js';

const router = Router();
router.use((req, res, next) => {
    const incoming = req.get('X-Request-Id');
    res.locals.requestId = incoming && /^[A-Za-z0-9._:-]{1,128}$/.test(incoming) ? incoming : randomUUID();
    res.setHeader('X-Request-Id', res.locals.requestId);
    res.setHeader('Cache-Control', 'no-store');
    next();
});
router.use(requireAuth);

function accounts(req: Request): DistributionAccount[] {
    return req.app.locals.distributionAccounts ?? [];
}

function workerStatus(req: Request) {
    const active = accounts(req);
    // 运行模式由启动侧决定：真实账号=active，验收模拟账号=demo，没有可用账号=disabled。
    const declared = req.app.locals.distributionMode as 'active' | 'demo' | 'disabled' | undefined;
    const mode = active.length ? (declared ?? 'active') : 'disabled';
    return {
        workerEnabled: active.length > 0,
        mode,
        accounts: active.map(account => ({ id: account.id, provider: account.provider.name, name: account.name })),
    };
}

function sendError(res: Response, error: unknown) {
    const requestId = res.locals.requestId;
    if (error instanceof DistributionPlanError) {
        return res.status(error.statusCode).json({ error: error.message, code: error.code, retryable: false, requestId });
    }
    console.error('Resource distribution request failed', { requestId });
    return res.status(500).json({ error: 'Distribution request failed', code: 'INTERNAL_ERROR', retryable: true, requestId });
}

router.post('/', async (req: Request, res: Response) => {
    try {
        const active = accounts(req);
        if (active.length && (!Array.isArray(req.body?.targets) || req.body.targets.some((target: Record<string, unknown>) =>
            target?.transferMode !== 'STAGED_TRANSFER' || !active.some(account => account.id === target.storageAccountId
                && account.provider.name === target.provider)))) {
            throw new DistributionPlanError('验收站只允许本机模拟账号和本地中转', 400, 'UNSUPPORTED_DEMO_TARGET');
        }
        const result = await createResourceDistributionPlan({
            ...(req.body || {}),
            idempotencyKey: distributionIdempotencyKey(req.get('Idempotency-Key'), req.body?.idempotencyKey),
        });
        return res.status(result.idempotent ? 200 : 201).json({ ...result, requestId: res.locals.requestId });
    } catch (error) { return sendError(res, error); }
});

router.get('/', async (req: Request, res: Response) => {
    try {
        const items = await listResourceDistributionPlans(req.query.limit);
        return res.json({ items, ...workerStatus(req), requestId: res.locals.requestId });
    } catch (error) { return sendError(res, error); }
});

router.get('/:planId', async (req: Request, res: Response) => {
    try {
        const plan = await getResourceDistributionPlan(req.params.planId, pool, accounts(req).map(account => account.id));
        return res.json({ ...plan, ...workerStatus(req), requestId: res.locals.requestId });
    } catch (error) { return sendError(res, error); }
});

for (const action of ['check', 'repair']) {
    router.post(`/targets/:targetId/${action}`, async (req: Request, res: Response) => {
        try {
            const { targetId } = req.params;
            if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(targetId)) throw new DistributionPlanError('目标 ID 无效');
            const { rows: [target] } = await pool.query('SELECT storage_account_id FROM resource_distribution_targets WHERE id = $1', [targetId]);
            const account = accounts(req).find(entry => entry.id === target?.storage_account_id);
            if (!account) throw new DistributionPlanError('当前目标没有可用的网盘服务', 409, 'PROVIDER_UNAVAILABLE');
            const result = action === 'check' ? await checkDistributionShare(pool, account, targetId)
                : await queueShareRepair(pool, account, targetId);
            return res.status(action === 'check' ? 200 : 202).json({ ...result, requestId: res.locals.requestId });
        } catch (error) { return sendError(res, error); }
    });
}

/**
 * 执行路由切换（网盘契约 §4）。
 *
 * 这是存量接管与回退的**唯一生产入口**：路由表此前只有测试在写，
 * 导致路由永远停在 `legacy`，`draining`/`paused` 两态在生产上不可达。
 * 切换与回退都会递增代次，代次是跨代写入的唯一判据。
 */
router.post('/execution-routes/:sourceType/:sourceId/:action/switch', async (req: Request, res: Response) => {
    try {
        const body = (req.body ?? {}) as { routeState?: string; reason?: string; requestId?: string };
        const routeState = typeof body.routeState === 'string' ? body.routeState.trim() : '';
        if (!['legacy', 'draining', 'managed', 'paused'].includes(routeState)) {
            throw new DistributionPlanError('路由状态无效', 400, 'INVALID_REQUEST');
        }
        const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
        if (!reason) throw new DistributionPlanError('必须提供切换理由', 400, 'INVALID_REQUEST');
        const route = await switchRoute(pool, {
            sourceType: req.params.sourceType,
            sourceId: req.params.sourceId,
            action: req.params.action,
            routeState: routeState as RouteState,
            actor: `web:${hashWebSessionToken(String(req.app.locals.sessionToken ?? '')).slice(0, 16)}`,
            reason,
            requestId: body.requestId,
        });
        return res.json({ route, requestId: res.locals.requestId });
    } catch (error) { return sendError(res, error); }
});

/** 查询执行路由当前状态与代次。 */
router.get('/execution-routes/:sourceType/:sourceId/:action', async (req: Request, res: Response) => {
    try {
        const route = await readRoute(pool, {
            sourceType: req.params.sourceType,
            sourceId: req.params.sourceId,
            action: req.params.action,
        });
        return res.json({ route, requestId: res.locals.requestId });
    } catch (error) { return sendError(res, error); }
});

export default router;
