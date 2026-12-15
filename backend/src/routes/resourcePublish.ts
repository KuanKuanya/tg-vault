import { Router, type Request, type Response } from 'express';
import { requireAuth } from './auth.js';
import { ManualShareError, replaceManualShares } from '../services/resource/manualShare.js';
import { ResourceServiceError, getResourcePublishQueue } from '../services/resource/resourceService.js';
import {
    createHaloPublishEvent, HaloPublishOutboxError, haloPublishReceipt, listHaloPublishOutbox, retryHaloPublishEvent,
} from '../services/resource/haloPublishOutbox.js';

const router = Router();
router.use(requireAuth);
router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

function numberQuery(value: unknown, fallback: number, min: number, max: number): number {
    if (value === undefined) return fallback;
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) throw new ResourceServiceError('分页参数无效');
    return parsed;
}

function sendError(res: Response, error: unknown) {
    if (error instanceof ManualShareError) return res.status(error.statusCode).json({ error: '请检查分享信息和当前版本', code: error.code });
    if (error instanceof ResourceServiceError) return res.status(error.statusCode).json({ error: error.message, code: 'INVALID_REQUEST' });
    if (error instanceof HaloPublishOutboxError) return res.status(error.statusCode).json({ error: error.message, code: error.code });
    console.error('资源发布接口失败');
    return res.status(500).json({ error: '资源发布操作失败', code: 'PUBLISH_ERROR' });
}

router.post('/manual-shares', async (req: Request, res: Response) => {
    try {
        res.json(await replaceManualShares(req.body));
    } catch (error) { sendError(res, error); }
});

router.get('/outbox', async (req: Request, res: Response) => {
    try {
        const { candidateIds, state } = req.query;
        if (candidateIds !== undefined && typeof candidateIds !== 'string') throw new HaloPublishOutboxError('候选 ID 无效');
        const items = await listHaloPublishOutbox({
            state, candidateIds: candidateIds?.split(','),
            limit: numberQuery(req.query.limit, 50, 1, 100),
            offset: numberQuery(req.query.offset, 0, 0, 1_000_000),
        });
        res.json({ items, workerEnabled: req.app.locals.haloPublishWorkerEnabled === true });
    } catch (error) { sendError(res, error); }
});

router.post(['/', '/outbox'], async (req: Request, res: Response) => {
    try {
        if (!req.body || Object.keys(req.body).some(key => key !== 'candidateId')) {
            throw new HaloPublishOutboxError('只允许提交候选 ID');
        }
        const event = await createHaloPublishEvent(req.body.candidateId);
        res.status(201).json({ ...haloPublishReceipt(event), workerEnabled: req.app.locals.haloPublishWorkerEnabled === true });
    } catch (error) { sendError(res, error); }
});

router.post('/outbox/:id/retry', async (req: Request, res: Response) => {
    try {
        const event = await retryHaloPublishEvent(req.params.id);
        res.json({ ...haloPublishReceipt(event), workerEnabled: req.app.locals.haloPublishWorkerEnabled === true });
    } catch (error) { sendError(res, error); }
});

router.get('/', async (req: Request, res: Response) => {
    try {
        res.json({ items: await getResourcePublishQueue({
            status: typeof req.query.status === 'string' ? req.query.status : undefined,
            limit: numberQuery(req.query.limit, 50, 1, 100),
            offset: numberQuery(req.query.offset, 0, 0, 1_000_000),
        }) });
    } catch (error) { sendError(res, error); }
});

export default router;
