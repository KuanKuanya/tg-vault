import { Router, type Request, type Response } from 'express';
import { requireAuth } from './auth.js';
import {
    AdInsertionPersistenceError,
    approvePersistedAdInsertionPlan,
    createPersistedAdInsertionPlan,
    getPersistedAdInsertionPlan,
} from '../services/resource/adInsertionPersistenceService.js';

const router = Router();
router.use(requireAuth);
router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

function sendError(res: Response, error: unknown) {
    if (error instanceof AdInsertionPersistenceError) {
        return res.status(error.statusCode).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
    }
    console.error('广告植入规划失败');
    return res.status(500).json({ error: '广告植入规划失败' });
}

router.post('/ad-insertion', async (req: Request, res: Response) => {
    try {
        const result = await createPersistedAdInsertionPlan({
            candidateId: req.body?.candidateId,
            assetSetId: req.body?.assetSetId,
            adAssetSetId: req.body?.adAssetSetId,
            brandAssetId: req.body?.brandAssetId,
            planKind: req.body?.planKind,
            idempotencyKey: req.get('Idempotency-Key'),
            targetDirectory: req.body?.targetDirectory,
            maxDepth: req.body?.maxDepth,
            directoryKeywords: req.body?.directoryKeywords,
            selection: req.body?.selection,
            count: req.body?.count,
            conflictPolicy: req.body?.conflictPolicy,
        });
        return res.status(result.idempotent ? 200 : 201).json(result);
    } catch (error) { return sendError(res, error); }
});

router.get('/ad-insertion/:planId', async (req: Request, res: Response) => {
    try { return res.json(await getPersistedAdInsertionPlan(req.params.planId)); }
    catch (error) { return sendError(res, error); }
});

router.post('/ad-insertion/:planId/confirm', async (req: Request, res: Response) => {
    try {
        return res.json(await approvePersistedAdInsertionPlan({
            planId: req.params.planId,
            planVersion: req.body?.planVersion,
            confirmedReplacementAssetIds: req.body?.confirmedReplacementAssetIds,
        }));
    } catch (error) { return sendError(res, error); }
});

export default router;
