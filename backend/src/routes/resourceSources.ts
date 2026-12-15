import { Router, type Request, type Response } from 'express';
import { requireAuth } from './auth.js';
import { ResourceServiceError, createResourceSource, getResourceSource, listResourceSources, updateResourceSource } from '../services/resource/resourceService.js';

const router = Router();
router.use(requireAuth);
router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

function sendError(res: Response, error: unknown) {
    if (error instanceof ResourceServiceError) return res.status(error.statusCode).json({ error: error.message });
    if ((error as { code?: string })?.code === '23505') return res.status(409).json({ error: '来源已存在' });
    console.error('资源来源接口失败:', error);
    return res.status(500).json({ error: '资源来源操作失败' });
}

router.get('/', async (req: Request, res: Response) => {
    try {
        let enabled: boolean | undefined;
        if (req.query.enabled !== undefined) {
            if (req.query.enabled !== 'true' && req.query.enabled !== 'false') throw new ResourceServiceError('enabled 参数无效');
            enabled = req.query.enabled === 'true';
        }
        res.json({ items: await listResourceSources({ kind: typeof req.query.kind === 'string' ? req.query.kind : undefined, enabled }) });
    } catch (error) { sendError(res, error); }
});

router.post('/', async (req: Request, res: Response) => {
    try { res.status(201).json(await createResourceSource(req.body || {})); }
    catch (error) { sendError(res, error); }
});

router.get('/:id', async (req: Request, res: Response) => {
    try {
        const source = await getResourceSource(req.params.id);
        if (!source) return res.status(404).json({ error: '来源不存在' });
        return res.json(source);
    } catch (error) { return sendError(res, error); }
});

router.patch('/:id', async (req: Request, res: Response) => {
    try {
        const source = await updateResourceSource(req.params.id, req.body || {});
        if (!source) return res.status(404).json({ error: '来源不存在' });
        return res.json(source);
    } catch (error) { return sendError(res, error); }
});

export default router;
