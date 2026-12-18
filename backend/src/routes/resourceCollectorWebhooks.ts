import express, { Router, type Request, type Response } from 'express';
import { pool } from '../db/index.js';
import { CollectorError } from '../services/resource/adapters/collectorTypes.js';
import { ingestWebhook } from '../services/resource/webhookIngestService.js';

/**
 * M6 Webhook 采集入口（挂载 `/api/resource-webhooks`）。
 *
 * 不使用 `requireAuth`：调用方用 HMAC 签名证明身份（总方案 §5.3、§5.4）。
 *
 * 重要：该路由必须挂在全局 `express.json()` **之前**，否则原始请求体已被解析，
 * 签名校验将失去逐字节一致性。路由内部用 `express.raw()` 取原始报文。
 */

const router = Router();
router.use(express.raw({ type: '*/*', limit: '1mb' }));
router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

function sendError(res: Response, error: unknown) {
    if (error instanceof CollectorError) {
        return res.status(error.statusCode).json({ error: error.message, code: error.code });
    }
    console.error('Webhook 接口失败:', error);
    return res.status(500).json({ error: 'Webhook 处理失败', code: 'WEBHOOK_INGEST_FAILED' });
}

function rawBodyOf(req: Request): string {
    const body = req.body;
    if (Buffer.isBuffer(body)) return body.toString('utf8');
    if (typeof body === 'string') return body;
    if (body && typeof body === 'object') return JSON.stringify(body);
    return '';
}

/** 接收一次 Webhook 推送。 */
router.post('/:sourceKey', async (req: Request, res: Response) => {
    try {
        const sourceKey = typeof req.params.sourceKey === 'string' ? req.params.sourceKey.trim() : '';
        if (!sourceKey) throw new CollectorError('来源标识无效', 400, 'INVALID_INPUT');
        const body = rawBodyOf(req);
        if (!body) throw new CollectorError('Webhook 请求体为空', 400, 'INVALID_INPUT');

        const result = await ingestWebhook(pool, {
            sourceKey,
            body,
            signature: typeof req.headers['x-webhook-signature'] === 'string'
                ? req.headers['x-webhook-signature'] as string
                : null,
            timestamp: typeof req.headers['x-webhook-timestamp'] === 'string'
                ? req.headers['x-webhook-timestamp'] as string
                : null,
            idempotencyKey: typeof req.headers['x-idempotency-key'] === 'string'
                ? req.headers['x-idempotency-key'] as string
                : null,
        });
        if (result.state === 'duplicate') {
            return res.status(202).json({ accepted: false, duplicate: true, revisionId: result.revisionId });
        }
        return res.status(202).json({ accepted: true, revisionId: result.revisionId });
    } catch (error) { return sendError(res, error); }
});

export default router;
