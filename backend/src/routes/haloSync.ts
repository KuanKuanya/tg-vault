import { Router, type Request, type Response } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { requireAuth } from './auth.js';
import { syncApprovedResources } from '../services/resource/autoDistribution.js';
import { HaloSyncError, publicHaloConfig, readHaloConfig, saveHaloConfig } from '../services/resource/haloSyncSettings.js';
import type { HaloSyncManager } from '../services/resource/haloSyncManager.js';

const settingsInput = z.strictObject({
    origin: z.string().trim().min(1).max(2048).optional(),
    platformToken: z.string().max(4096).optional(),
    enabled: z.boolean().optional(),
    autoArticle: z.boolean().optional(),
});

function sendError(res: Response, error: unknown) {
    if (error instanceof z.ZodError) return res.status(400).json({ error: '请求参数无效', code: 'INVALID_REQUEST' });
    if (error instanceof HaloSyncError) return res.status(error.statusCode).json({ error: error.message, code: error.code });
    console.error('Halo 同步接口失败:', error instanceof Error ? error.message : String(error));
    return res.status(500).json({ error: 'Halo 同步操作失败', code: 'HALO_SYNC_ERROR' });
}

async function settingsStatus(pool: Pool, manager: HaloSyncManager, config: Awaited<ReturnType<typeof readHaloConfig>>, corrupted: boolean) {
    const [approved, shares, outbox, recentShares, recentOutbox] = await Promise.all([
        pool.query(`SELECT count(*)::int AS count FROM resource_candidates WHERE status = 'approved'`),
        pool.query(`SELECT provider, state, count(*)::int AS count FROM resource_cloud_shares GROUP BY 1, 2 ORDER BY 1, 2`),
        pool.query(`SELECT state, count(*)::int AS count FROM resource_halo_publish_outbox GROUP BY 1 ORDER BY 1`),
        pool.query(`SELECT s.id, s.candidate_id AS "candidateId", c.title, s.provider, s.state,
            s.share_url AS "shareUrl", s.last_error_code AS "lastErrorCode", s.last_error AS "lastError",
            s.updated_at AS "updatedAt"
            FROM resource_cloud_shares s JOIN resource_candidates c ON c.id = s.candidate_id
            ORDER BY s.updated_at DESC, s.id DESC LIMIT 20`),
        pool.query(`SELECT o.id, o.candidate_id AS "candidateId", c.title, o.state, o.attempts,
            o.last_error_code AS "lastErrorCode", o.created_at AS "createdAt", o.updated_at AS "updatedAt"
            FROM resource_halo_publish_outbox o JOIN resource_candidates c ON c.id = o.candidate_id
            ORDER BY o.updated_at DESC, o.id DESC LIMIT 20`),
    ]);
    return {
        ...publicHaloConfig(config),
        corrupted,
        workerRunning: manager.running,
        stats: {
            approved: approved.rows[0]?.count ?? 0,
            shares: shares.rows,
            outbox: outbox.rows,
        },
        recentShares: recentShares.rows,
        recentOutbox: recentOutbox.rows,
    };
}

export function haloRouter(pool: Pool, manager: HaloSyncManager) {
    const router = Router();
    router.use(requireAuth);
    router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

    router.get('/settings', async (_req: Request, res: Response) => {
        try {
            let config = null;
            let corrupted = false;
            try {
                config = await readHaloConfig(pool);
            } catch (error) {
                if (error instanceof HaloSyncError && error.code === 'HALO_CONFIG_CORRUPTED') corrupted = true;
                else throw error;
            }
            res.json(await settingsStatus(pool, manager, config, corrupted));
        } catch (error) { sendError(res, error); }
    });

    const saveSettings = async (req: Request, res: Response) => {
        try {
            const input = settingsInput.parse(req.body ?? {});
            const config = await saveHaloConfig(input, pool);
            await manager.reload();
            if (config.enabled) {
                void syncApprovedResources({ retryFailed: false }, pool)
                    .catch(error => console.error('Halo 设置保存后同步失败:', error instanceof Error ? error.message : String(error)));
            }
            res.json(await settingsStatus(pool, manager, config, false));
        } catch (error) { sendError(res, error); }
    };
    router.put('/settings', saveSettings);
    router.post('/settings', saveSettings);

    router.post('/sync', async (_req: Request, res: Response) => {
        try {
            const result = await syncApprovedResources({ retryFailed: false }, pool);
            res.json({ ...result, workerRunning: manager.running });
        } catch (error) { sendError(res, error); }
    });

    return router;
}
