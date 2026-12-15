import { Router, type Request, type Response } from 'express';
import { requireAuth } from './auth.js';
import {
    ResourceServiceError,
    createResourceCandidate,
    getResourceCandidate,
    listResourceCandidates,
    reviewResourceCandidate,
} from '../services/resource/resourceService.js';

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
    if (error instanceof ResourceServiceError) return res.status(error.statusCode).json({ error: error.message });
    console.error('资源候选接口失败:', error);
    return res.status(500).json({ error: '资源候选操作失败' });
}

router.get('/', async (req: Request, res: Response) => {
    try {
        res.json(await listResourceCandidates({
            sourceId: typeof req.query.sourceId === 'string' ? req.query.sourceId : undefined,
            status: typeof req.query.status === 'string' ? req.query.status : undefined,
            search: typeof req.query.search === 'string' ? req.query.search : undefined,
            limit: numberQuery(req.query.limit, 50, 1, 100),
            offset: numberQuery(req.query.offset, 0, 0, 1_000_000),
        }));
    } catch (error) { sendError(res, error); }
});

router.post('/', async (req: Request, res: Response) => {
    try {
        const result = await createResourceCandidate(req.body || {});
        res.status(result.inserted ? 201 : 200).json({ ...result.candidate, idempotent: result.idempotent });
    } catch (error) { sendError(res, error); }
});

router.get('/:id', async (req: Request, res: Response) => {
    try {
        const candidate = await getResourceCandidate(req.params.id);
        if (!candidate) return res.status(404).json({ error: '候选不存在' });
        return res.json(candidate);
    } catch (error) { return sendError(res, error); }
});

router.patch('/:id/review', async (req: Request, res: Response) => {
    try { return res.json(await reviewResourceCandidate(req.params.id, req.body || {})); }
    catch (error) { return sendError(res, error); }
});

router.post('/:id/review', async (req: Request, res: Response) => {
    try { return res.json(await reviewResourceCandidate(req.params.id, req.body || {})); }
    catch (error) { return sendError(res, error); }
});

export default router;
