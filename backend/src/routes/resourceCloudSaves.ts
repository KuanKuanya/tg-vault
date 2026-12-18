import { Router, type Request, type Response } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { transaction } from '../db/transaction.js';
import { rateLimit } from 'express-rate-limit';
import { ConnectionError, type DriveAccounts } from '../services/pan/driveAccounts.js';
import { SessionExpired } from '../services/pan/nativeDrive.js';
import { hashWebSessionToken } from '../services/webSessionStore.js';
import { manualSaves } from '../services/resource/cloudSaveQueue.js';
import { getAuthToken, requireAuth } from './auth.js';

const provider = z.enum(['quark', 'baidu']);
const folder = z.string().trim().max(120).regex(/^(?:\/[\p{L}\p{N}_-][\p{L}\p{N}_ -]*)+$/u).refine(value => !value.includes(' /'));
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const batch = z.strictObject({ provider, folder, ids: z.array(z.uuid()).min(1).max(20) });
const ruleKey = z.strictObject({ sourceId: z.uuid(), provider });
const flow = z.strictObject({ flowId: z.uuid() });
const connection = z.strictObject({ provider, label: z.string().min(1).max(255) });
const owner = (req: Request) => hashWebSessionToken(getAuthToken(req)!);
const requestAction = (action: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response) => {
    void action(req, res).catch(error => {
        if (error instanceof z.ZodError) return res.status(400).json({ error: 'Invalid cloud save parameters' });
        if (error instanceof SessionExpired) return res.status(409).json({ code: 'SESSION_EXPIRED' });
        if (error instanceof ConnectionError) return res.status(409).json({ code: error.code });
        if (req.path.startsWith('/login/') || req.path.startsWith('/connection/')) {
            console.error('网盘登录或连接检查失败:', req.path, error);
            return res.status(502).json({ code: 'DRIVE_UNAVAILABLE' });
        }
        return res.status(500).json({ error: 'Cloud save operation failed' });
    });
};

export function cloudSaveRouter(pool: Pool, drives: DriveAccounts) {
    const router = Router();
    router.use(requireAuth);
    router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
    const loginLimiter = rateLimit({ windowMs: 60_000, limit: 12, keyGenerator: owner,
        message: { code: 'DRIVE_BUSY' }, legacyHeaders: false });
    router.post('/login/start', loginLimiter, requestAction(async (req, res) => {
        const input = z.strictObject({ provider }).parse(req.body);
        res.json(await drives.start(owner(req), input.provider));
    }));
    router.post('/login/poll', requestAction(async (req, res) => {
        res.json(await drives.poll(owner(req), flow.parse(req.body).flowId));
    }));
    router.post('/login/cancel', requestAction(async (req, res) => {
        drives.cancel(owner(req), flow.parse(req.body).flowId);
        res.json({ success: true });
    }));
    router.post('/connection/probe', loginLimiter, requestAction(async (req, res) => {
        const input = connection.parse(req.body);
        await drives.probe(input.provider, input.label);
        res.json({ success: true });
    }));
    router.post('/connection/disconnect', requestAction(async (req, res) => {
        const input = connection.parse(req.body);
        await drives.disconnect(input.provider, input.label);
        res.json({ success: true });
    }));
    router.get('/', requestAction(async (req, res) => {
        const { offset, attention } = z.object({ offset: z.coerce.number().int().min(0).default(0),
            attention: z.enum(['true', 'false']).default('false') }).parse(req.query);
        const rules = await pool.query(`SELECT source_id AS "sourceId", provider, folder, account_label AS account, revision FROM resource_cloud_save_rules`);
        const tasks = await pool.query(`SELECT id, title, target_provider AS provider, target_folder AS folder, payload->>'account' AS account,
            payload->'relay'->>'provider' AS "relayProvider",
            status, stage, error, updated_at AS "updatedAt", payload ? 'rule' AS automatic FROM transfer_tasks
            WHERE source_type='resource_cloud_save' AND (NOT $1::boolean OR status IN ('failed','unknown'))
            ORDER BY updated_at DESC, id LIMIT 21 OFFSET $2`, [attention, offset]);
        const totals = await pool.query(`SELECT status, count(*)::int AS count FROM transfer_tasks WHERE source_type='resource_cloud_save' GROUP BY status`);
        res.json({ ...await drives.overview(), rules: rules.rows,
            tasks: tasks.rows.slice(0, 20), more: tasks.rows.length > 20, counts: Object.fromEntries(totals.rows.map(row => [row.status, row.count])) });
    }));
    for (const confirm of [false, true]) {
        router.post(confirm ? '/submit' : '/preview', requestAction(async (req, res) => {
            const input = (confirm ? batch.extend({ token: hash }) : batch).parse(req.body);
            const result = await transaction(pool, async client => {
                const account = await drives.target(client, input.provider) ?? '';
                if (confirm && !account) throw new ConnectionError('ACCOUNT_CHANGED');
                const connected = await drives.connected(client);
                const relaySources = connected[input.provider] ? connected : {};
                return manualSaves(client, input.ids, { provider: input.provider, folder: input.folder, account },
                    confirm ? req.body.token : undefined, relaySources);
            });
            if (!result) return res.status(409).json({ error: 'Preview expired' });
            return res.json(result);
        }));
    }
    router.post('/rules', requestAction(async (req, res) => {
        const input = ruleKey.extend({ folder, account: z.string().min(1) }).parse(req.body);
        const changed = await transaction(pool, async client => {
            if (await drives.target(client, input.provider) !== input.account) throw new ConnectionError('ACCOUNT_CHANGED');
            const result = await client.query<{ revision: string }>(`INSERT INTO resource_cloud_save_rules (source_id, provider, folder, account_label)
                SELECT id, $2, $3, $4 FROM resource_sources WHERE id=$1 AND kind='telegram' AND enabled
                ON CONFLICT (source_id, provider) DO UPDATE SET folder=EXCLUDED.folder, account_label=EXCLUDED.account_label,
                    revision=gen_random_uuid(), updated_at=now() WHERE resource_cloud_save_rules.folder<>EXCLUDED.folder
                        OR resource_cloud_save_rules.account_label<>EXCLUDED.account_label RETURNING revision`,
            [input.sourceId, input.provider, input.folder, input.account]);
            if (!result.rowCount) return false;
            await client.query(`UPDATE transfer_tasks task SET status='cancelled', stage='cancelled', finished_at=now()
                FROM resource_candidates candidate WHERE task.source_type='resource_cloud_save'
                    AND task.payload->>'candidateId'=candidate.id::text AND candidate.source_id=$3
                    AND task.target_provider=$2 AND task.status='pending' AND task.stage='waiting'
                    AND task.payload ? 'rule' AND task.payload->>'rule'<>$1`,
            [result.rows[0].revision, input.provider, input.sourceId]);
            return true;
        });
        return res.status(changed ? 201 : 409).json({ enabled: changed });
    }));
    router.post('/rules/disable', requestAction(async (req, res) => {
        const input = ruleKey.extend({ revision: z.uuid() }).parse(req.body);
        const removed = await transaction(pool, async client => {
            const result = await client.query(`DELETE FROM resource_cloud_save_rules WHERE source_id=$1 AND provider=$2 AND revision=$3`,
                [input.sourceId, input.provider, input.revision]);
            if (result.rowCount) await client.query(`UPDATE transfer_tasks SET status='cancelled', stage='cancelled', finished_at=now()
                WHERE source_type='resource_cloud_save' AND payload->>'rule'=$1 AND status='pending' AND stage='waiting'`, [input.revision]);
            return !!result.rowCount;
        });
        return res.status(removed ? 200 : 409).json({ removed });
    }));
    router.post('/:id/:operation', requestAction(async (req, res) => {
        const { id, operation } = z.object({ id: hash, operation: z.enum(['retry', 'recheck', 'complete', 'cancel']) }).parse(req.params);
        if (operation === 'complete') {
            const result = await pool.query(`UPDATE transfer_tasks SET status='completed', stage='completed', progress=100,
                completed_items=1, retryable=false, error=NULL, finished_at=now()
                WHERE source_type='resource_cloud_save' AND id=$1 AND status='unknown'`, [id]);
            return res.status(result.rowCount ? 200 : 409).json({ changed: !!result.rowCount });
        }
        if (operation === 'cancel') {
            const result = await pool.query(`UPDATE transfer_tasks SET status='cancelled', stage='cancelled', finished_at=now()
                WHERE source_type='resource_cloud_save' AND id=$1 AND status='pending' AND stage IN ('waiting','recheck')`, [id]);
            return res.status(result.rowCount ? 200 : 409).json({ changed: !!result.rowCount });
        }
        const expected = operation === 'retry' ? ['failed', 'unknown'] : operation === 'recheck' ? ['unknown'] : ['pending'];
        const retry = operation === 'retry';
        const result = await pool.query(`UPDATE transfer_tasks SET status='pending', stage=CASE WHEN $3 THEN 'waiting' ELSE 'recheck' END,
            target_folder=CASE WHEN $3 THEN target_folder || '/retry-' || substring(gen_random_uuid()::text,1,8) ELSE target_folder END,
            error=NULL, retryable=false, finished_at=NULL
            WHERE source_type='resource_cloud_save' AND id=$1 AND status=ANY($2::varchar[])`, [id, expected, retry]);
        return res.status(result.rowCount ? 200 : 409).json({ changed: !!result.rowCount });
    }));
    return router;
}
