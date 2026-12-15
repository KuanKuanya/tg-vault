import { Router, type Response } from 'express';
import { cancelVideoBranding, enqueueVideoBranding, getVideoBranding, VideoBrandingError } from '../services/resource/videoBranding.js';
import { requireAuth } from './auth.js';

const router = Router();
router.use(requireAuth);
router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

function sendError(res: Response, error: unknown) {
    if (error instanceof VideoBrandingError) return res.status(error.statusCode).json({ code: error.code, error: error.message });
    console.error('视频植入任务操作失败');
    return res.status(500).json({ code: 'VIDEO_TASK_ERROR', error: '视频植入任务操作失败' });
}

router.post('/video-branding', async (req, res) => {
    try {
        const receipt = await enqueueVideoBranding(req.body);
        res.status(receipt.state === 'READY' ? 200 : 202).json(receipt);
    } catch (error) { sendError(res, error); }
});

router.get('/video-branding/:taskId', async (req, res) => {
    try { res.json(await getVideoBranding(req.params.taskId)); }
    catch (error) { sendError(res, error); }
});

router.post('/video-branding/:taskId/cancel', async (req, res) => {
    try { res.json(await cancelVideoBranding(req.params.taskId)); }
    catch (error) { sendError(res, error); }
});

export default router;
