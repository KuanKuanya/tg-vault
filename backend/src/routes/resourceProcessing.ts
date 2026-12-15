import { Router, type Request, type Response } from 'express';
import { requireAuth } from './auth.js';
import {
    AdScanPersistenceError,
    confirmPersistedAdScan,
    createPersistedAdScan,
    getPersistedAdScan,
} from '../services/resource/adScanPersistenceService.js';

const router = Router();
router.use(requireAuth);
router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

function sendError(res: Response, error: unknown) {
    if (error instanceof AdScanPersistenceError) return res.status(error.statusCode).json({ error: error.message });
    console.error('资源处理扫描失败:', error);
    return res.status(500).json({ error: '资源处理扫描失败' });
}

router.post('/ad-scan', async (req: Request, res: Response) => {
    try {
        const result = await createPersistedAdScan({ assetSetId: req.body?.assetSetId, policySnapshot: req.body?.policySnapshot });
        return res.status(201).json(result);
    } catch (error) { return sendError(res, error); }
});

router.get('/:taskId/ad-scan', async (req: Request, res: Response) => {
    try { return res.json(await getPersistedAdScan(req.params.taskId)); }
    catch (error) { return sendError(res, error); }
});

router.post('/:taskId/ad-scan/confirm', async (req: Request, res: Response) => {
    try {
        return res.json(await confirmPersistedAdScan({
            taskId: req.params.taskId,
            scanVersion: req.body?.scanVersion,
            selectedAssetIds: req.body?.assetIds,
            action: req.body?.action,
        }));
    } catch (error) { return sendError(res, error); }
});

export default router;
