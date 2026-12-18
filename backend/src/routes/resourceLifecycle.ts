import { Router, type Request, type Response } from 'express';
import { requireAuth } from './auth.js';
import { pool } from '../db/index.js';
import {
    getResourceLifecycle,
    listResourceLifecycle,
    LifecycleServiceError,
    type LifecycleStage,
} from '../services/resource/resourceLifecycleService.js';

/**
 * M3 资源生命周期统一视图（总方案 §12.4、工作台契约 §7.1）。
 *
 * 这是**只读派生视图**：底层各领域保持各自状态机，视图只做聚合与解释，
 * 不新增可写的第二套状态机，也不把生命周期字段写回领域表。
 * 读模型同时给出「线上用户现在得到什么」与「这次更新走到哪里」两件事。
 */

const router = Router();
router.use(requireAuth);
router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

function queryText(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
}

function queryNumber(value: unknown): number | undefined {
    if (value === undefined || value === null || value === '') return undefined;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
}

function sendError(res: Response, error: unknown) {
    if (error instanceof LifecycleServiceError) {
        return res.status(error.statusCode).json({ error: error.message, code: error.code });
    }
    console.error('资源生命周期视图接口失败');
    return res.status(500).json({ error: '资源生命周期视图读取失败', code: 'LIFECYCLE_ERROR' });
}

/** 生命周期列表：主档、发行版本、线上状态、本次进度、阻塞项与可用入口。 */
router.get('/', async (req: Request, res: Response) => {
    try {
        res.json({
            items: await listResourceLifecycle({
                masterId: queryText(req.query.masterId) ?? undefined,
                siteKey: queryText(req.query.siteKey) ?? undefined,
                stage: queryText(req.query.stage) as LifecycleStage | undefined,
                limit: queryNumber(req.query.limit),
                offset: queryNumber(req.query.offset),
            }, pool),
        });
    } catch (error) { sendError(res, error); }
});

/** 单主档详情：各发行版本生命周期、线上现状、本次进度与阻塞项。 */
router.get('/:masterId', async (req: Request, res: Response) => {
    try {
        res.json(await getResourceLifecycle(req.params.masterId, pool, {
            siteKey: queryText(req.query.siteKey) ?? undefined,
        }));
    } catch (error) { sendError(res, error); }
});

export default router;
