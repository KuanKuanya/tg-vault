import { Router, type Request, type Response } from 'express';
import { getAuthToken, requireAuth } from './auth.js';
import { pool } from '../db/index.js';
import { hashWebSessionToken } from '../services/webSessionStore.js';
import {
    CostAccountingError,
    getCostOverview,
    listBudgets,
    listCostEntries,
    setBudget,
} from '../services/resource/costAccountingService.js';

/**
 * M7 成本台账与规模预算 HTTP 入口（总方案 §10.6 成本统计、§12.3 预算与止损、§15.2 门禁）。
 *
 * - 全部接口需要登录；响应不含凭据、完整分享链接或提取码（总方案 §16.1）；
 * - 预算写操作记审计（操作者、时间、前后摘要与原因，总方案 §12.2）；
 * - 成本记账本身是服务层能力（recordCostEntry），本接口只暴露只读视图与预算设置：
 *   记账必须由实际发生费用的执行路径调用，不能由前端随手补记。
 */

const router = Router();
router.use(requireAuth);
router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

function actorOf(req: Request): string {
    const token = getAuthToken(req);
    return token ? `web:${hashWebSessionToken(token)}` : 'web:anonymous';
}

/** 查询串取值：只接受单个字符串，其余一律视为未提供。 */
function queryText(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
}

/** 查询串取值：只接受可解析的整数。 */
function queryNumber(value: unknown): number | null {
    if (value === undefined || value === null || value === '') return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
}

/** 请求体取值：必须是普通对象（数组与空值一律拒绝）。 */
function bodyObject(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new CostAccountingError('请求体无效', 400, 'INVALID_REQUEST');
    }
    return value as Record<string, unknown>;
}

/** 请求体必填字符串。 */
function requireBodyString(body: Record<string, unknown>, field: string, label = field): string {
    const value = body[field];
    if (typeof value !== 'string' || !value.trim()) {
        throw new CostAccountingError(`${label}无效`, 400, 'INVALID_REQUEST');
    }
    return value.trim();
}

/** 请求体可选字符串。 */
function optionalBodyString(body: Record<string, unknown>, field: string, label = field): string | null {
    const value = body[field];
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string') {
        throw new CostAccountingError(`${label}无效`, 400, 'INVALID_REQUEST');
    }
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
}

/** 请求体必填数值：只接受数字或可解析的数字字符串。 */
function requireBodyNumber(body: Record<string, unknown>, field: string, label = field): number {
    const value = body[field];
    if (typeof value !== 'number' && typeof value !== 'string') {
        throw new CostAccountingError(`${label}无效`, 400, 'INVALID_REQUEST');
    }
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) {
        throw new CostAccountingError(`${label}无效`, 400, 'INVALID_REQUEST');
    }
    return parsed;
}

function sendError(res: Response, error: unknown) {
    if (error instanceof CostAccountingError) {
        return res.status(error.statusCode).json({ error: error.message, code: error.code });
    }
    console.error('成本台账接口失败:', error instanceof Error ? error.message : 'unknown');
    return res.status(500).json({ error: '成本台账读取失败', code: 'COST_ACCOUNTING_ERROR' });
}

/** 成本台账条目列表（分页 + 过滤）。 */
router.get('/entries', async (req: Request, res: Response) => {
    try {
        res.json(await listCostEntries(pool, {
            scopeType: queryText(req.query.scopeType) ?? undefined,
            scopeKey: queryText(req.query.scopeKey) ?? undefined,
            costKind: queryText(req.query.costKind) ?? undefined,
            resourceType: queryText(req.query.resourceType) ?? undefined,
            resourceId: queryText(req.query.resourceId) ?? undefined,
            from: queryText(req.query.from) ?? undefined,
            to: queryText(req.query.to) ?? undefined,
            limit: queryNumber(req.query.limit) ?? undefined,
            offset: queryNumber(req.query.offset) ?? undefined,
        }));
    } catch (error) { sendError(res, error); }
});

/** 预算状态列表（含实时消耗额）。 */
router.get('/budgets', async (req: Request, res: Response) => {
    try {
        res.json(await listBudgets(pool, {
            scopeType: queryText(req.query.scopeType) ?? undefined,
            scopeKey: queryText(req.query.scopeKey) ?? undefined,
            costKind: queryText(req.query.costKind) ?? undefined,
            period: queryText(req.query.period) ?? undefined,
            limit: queryNumber(req.query.limit) ?? undefined,
            offset: queryNumber(req.query.offset) ?? undefined,
        }));
    } catch (error) { sendError(res, error); }
});

/**
 * 设置或更新预算。
 *
 * 同一 scope + 成本类别 + 周期只有一行，重复设置即更新（幂等）。
 * state='paused' 是人工止损：只暂停该 scope 的相关付费/模型任务，撤回与清理不受影响。
 */
router.put('/budgets', async (req: Request, res: Response) => {
    try {
        const body = bodyObject(req.body);
        const budget = await setBudget(pool, {
            scopeType: requireBodyString(body, 'scopeType', '成本归属范围'),
            scopeKey: requireBodyString(body, 'scopeKey', '成本归属键'),
            costKind: requireBodyString(body, 'costKind', '成本类别'),
            period: requireBodyString(body, 'period', '预算周期'),
            limitAmount: requireBodyNumber(body, 'limitAmount', '预算上限'),
            warnRatio: body.warnRatio === undefined || body.warnRatio === null
                ? undefined
                : requireBodyNumber(body, 'warnRatio', '告警比例'),
            effectiveFrom: optionalBodyString(body, 'effectiveFrom', '生效时间'),
            effectiveUntil: optionalBodyString(body, 'effectiveUntil', '失效时间'),
            state: optionalBodyString(body, 'state', '预算状态'),
            actor: actorOf(req),
            reason: optionalBodyString(body, 'reason', '变更原因'),
        });
        res.json({ budget });
    } catch (error) { sendError(res, error); }
});

/** 成本总览：按 scope / 成本类别聚合。 */
router.get('/overview', async (req: Request, res: Response) => {
    try {
        res.json(await getCostOverview(pool, {
            scopeType: queryText(req.query.scopeType) ?? undefined,
            scopeKey: queryText(req.query.scopeKey) ?? undefined,
            costKind: queryText(req.query.costKind) ?? undefined,
            from: queryText(req.query.from) ?? undefined,
            to: queryText(req.query.to) ?? undefined,
        }));
    } catch (error) { sendError(res, error); }
});

export default router;
