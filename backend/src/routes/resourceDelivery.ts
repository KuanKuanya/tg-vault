import { Router, type Request, type Response } from 'express';
import { getAuthToken, requireAuth } from './auth.js';
import { pool } from '../db/index.js';
import { hashWebSessionToken } from '../services/webSessionStore.js';
import {
    deleteDeliverySelection,
    DeliverySelectionError,
    listDeliverySelections,
    readEditionDeliveryStatus,
    upsertDeliverySelection,
} from '../services/resource/deliverySelectionService.js';

/**
 * M1 交付选择接口。
 *
 * 站点为某个发行版本显式选定一版资产，是交付计划与线上引用的来源。
 * 写入口必须校验资产集归属、就绪状态与清单摘要，避免交付指向失效版本。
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
    if (error instanceof DeliverySelectionError) {
        return res.status(error.statusCode).json({ error: error.message, code: error.code });
    }
    console.error('交付选择接口失败:', error);
    return res.status(500).json({ error: '交付选择操作失败' });
}

/** 交付选择列表。 */
router.get('/selections', async (req: Request, res: Response) => {
    try {
        return res.json(await listDeliverySelections(pool, {
            siteKey: optionalString(req.query.siteKey),
            editionId: optionalString(req.query.editionId),
        }));
    } catch (error) { return sendError(res, error); }
});

/** 写入交付选择（同一站点与发行版本重复提交即更新并递增版本）。 */
router.post('/selections', async (req: Request, res: Response) => {
    try {
        const body = (req.body ?? {}) as Record<string, unknown>;
        const result = await upsertDeliverySelection(pool, {
            siteKey: String(body.siteKey ?? ''),
            editionId: String(body.editionId ?? ''),
            assetSetId: String(body.assetSetId ?? ''),
            manifestDigest: optionalString(body.manifestDigest),
            policyRevisionId: optionalString(body.policyRevisionId),
            expectedVersion: typeof body.expectedVersion === 'number' ? body.expectedVersion : null,
            actor: actorOf(req),
            requestId: optionalString(body.requestId),
        });
        return res.status(200).json(result);
    } catch (error) { return sendError(res, error); }
});

/** 撤销交付选择。 */
router.delete('/selections/:siteKey/:editionId', async (req: Request, res: Response) => {
    try {
        const removed = await deleteDeliverySelection(pool, req.params.siteKey, req.params.editionId);
        if (!removed) return res.status(404).json({ error: '交付选择不存在', code: 'DELIVERY_SELECTION_NOT_FOUND' });
        return res.json({ removed: true, siteKey: req.params.siteKey, editionId: req.params.editionId });
    } catch (error) { return sendError(res, error); }
});

/** 发行版本的交付就绪视图：资产集、资产指针与交付选择。 */
router.get('/editions/:editionId', async (req: Request, res: Response) => {
    try {
        const status = await readEditionDeliveryStatus(pool, req.params.editionId);
        if (!status) return res.status(404).json({ error: '发行版本不存在', code: 'EDITION_NOT_FOUND' });
        return res.json(status);
    } catch (error) { return sendError(res, error); }
});

export default router;
