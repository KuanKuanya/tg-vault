import { Router, type Request, type Response } from 'express';
import { getAuthToken, requireAuth } from './auth.js';
import { pool } from '../db/index.js';
import { hashWebSessionToken } from '../services/webSessionStore.js';
import {
    bindCandidateToEdition,
    createMasterWithDefaultEdition,
    getMasterBundle,
    MasterServiceError,
} from '../services/resource/masterService.js';
import { listMasterCandidates, listMasters } from '../services/resource/masterReadService.js';

/**
 * M1 主档管理接口。
 *
 * 主档（resource_masters）是作品稳定身份，发行版本（resource_editions）是可独立分发的一版，
 * 候选片段通过 resource_master_bindings 归属到发行版本。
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

function text(value: unknown, maxLength = 500): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim().slice(0, maxLength) : undefined;
}

const BINDING_KINDS = ['PRIMARY', 'VARIANT', 'EPISODE', 'COLLECTION_MEMBER', 'PARTIAL', 'DUPLICATE_CANDIDATE'] as const;

function bindingKindOf(value: unknown): (typeof BINDING_KINDS)[number] {
    return BINDING_KINDS.includes(value as (typeof BINDING_KINDS)[number])
        ? value as (typeof BINDING_KINDS)[number] : 'PRIMARY';
}

function sendError(res: Response, error: unknown) {
    if (error instanceof MasterServiceError) {
        return res.status(error.statusCode).json({ error: error.message, code: error.code });
    }
    console.error('主档接口失败:', error);
    return res.status(500).json({ error: '主档操作失败' });
}

function numberQuery(value: unknown, fallback: number, min: number, max: number): number {
    if (value === undefined) return fallback;
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
        throw new MasterServiceError('分页参数无效', 400, 'INVALID_INPUT');
    }
    return parsed;
}

/** 主档列表：支持标题/键搜索与状态过滤。 */
router.get('/', async (req: Request, res: Response) => {
    try {
        return res.json(await listMasters(pool, {
            search: optionalString(req.query.search),
            status: optionalString(req.query.status),
            limit: numberQuery(req.query.limit, 50, 1, 200),
            offset: numberQuery(req.query.offset, 0, 0, 1_000_000),
        }));
    } catch (error) { return sendError(res, error); }
});

/** 创建主档并同时建立 default 发行版本（同一事务）。 */
router.post('/', async (req: Request, res: Response) => {
    try {
        const body = (req.body ?? {}) as Record<string, unknown>;
        const bundle = await createMasterWithDefaultEdition(pool, {
            title: String(body.title ?? ''),
            resourceType: String(body.resourceType ?? 'generic'),
            category: optionalString(body.category),
            releaseYear: typeof body.releaseYear === 'number' ? body.releaseYear : undefined,
            aliases: Array.isArray(body.aliases) ? body.aliases.filter(item => typeof item === 'string') as string[] : undefined,
            masterKey: optionalString(body.masterKey),
            candidateId: optionalString(body.candidateId),
            normalizedTitle: optionalString(body.normalizedTitle),
            createdByType: body.createdByType === 'manual' ? 'manual' : body.createdByType === 'ai' ? 'ai' : body.createdByType === 'import' ? 'import' : 'rule',
            actor: actorOf(req),
            requestId: optionalString(body.requestId),
            reason: optionalString(body.reason),
        });
        return res.status(201).json(bundle);
    } catch (error) { return sendError(res, error); }
});

/** 主档详情：主档 + 发行版本 + 活动绑定。 */
router.get('/:id', async (req: Request, res: Response) => {
    try {
        return res.json(await getMasterBundle(pool, req.params.id));
    } catch (error) { return sendError(res, error); }
});

/** 主档下的候选片段、资产集与资产指针。 */
router.get('/:id/candidates', async (req: Request, res: Response) => {
    try {
        return res.json({ items: await listMasterCandidates(pool, req.params.id) });
    } catch (error) { return sendError(res, error); }
});

/**
 * 把候选片段绑定到发行版本。
 * 需要提供主档与发行版本的预期版本，避免并发覆盖。
 */
router.post('/:id/bindings', async (req: Request, res: Response) => {
    try {
        const body = (req.body ?? {}) as Record<string, unknown>;
        const result = await bindCandidateToEdition(pool, {
            candidateId: String(body.candidateId ?? ''),
            editionId: String(body.editionId ?? ''),
            masterId: String(body.masterId ?? req.params.id),
            bindingKind: bindingKindOf(body.bindingKind),
            scopeKey: text(body.scopeKey),
            state: body.state === 'suggested' ? 'suggested' : 'active',
            expectedMasterVersion: Number(body.expectedMasterVersion),
            expectedEditionVersion: Number(body.expectedEditionVersion),
            confidence: typeof body.confidence === 'number' ? body.confidence : null,
            reasonCode: optionalString(body.reasonCode),
            evidence: body.evidence && typeof body.evidence === 'object' && !Array.isArray(body.evidence)
                ? body.evidence as Record<string, unknown> : {},
            actor: actorOf(req),
            requestId: optionalString(body.requestId),
            reason: optionalString(body.reason),
        });
        return res.status(201).json(result);
    } catch (error) { return sendError(res, error); }
});

export default router;
