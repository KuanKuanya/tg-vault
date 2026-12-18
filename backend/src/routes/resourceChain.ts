import { Router, type Request, type Response } from 'express';
import { requireAuth } from './auth.js';
import { pool } from '../db/index.js';
import { readChainOverview } from '../services/resource/chainReadModel.js';

/**
 * M1 主链路只读视图。
 *
 * 一次请求返回采集任务、原始修订、解析任务、候选、主档归属、资产指针与交付选择的真实状态，
 * 浏览器端据此完成正常 / 异常 / 恢复三类验收，不需要进容器或手工查库。
 */

const router = Router();
router.use(requireAuth);
router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

function optionalString(value: unknown): string | null {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
}

router.get('/overview', async (req: Request, res: Response) => {
    try {
        return res.json(await readChainOverview(pool, {
            sourceId: optionalString(req.query.sourceId),
            streamKey: optionalString(req.query.streamKey),
            limit: Number(req.query.limit ?? 20),
        }));
    } catch (error) {
        console.error('主链路视图读取失败:', error);
        return res.status(500).json({ error: '主链路视图读取失败' });
    }
});

export default router;
