import { Router, type Request, type Response } from 'express';
import { getAuthToken, requireAuth } from './auth.js';
import { pool } from '../db/index.js';
import { hashWebSessionToken } from '../services/webSessionStore.js';
import {
    acknowledgeIncident,
    getActionReceipt,
    getIncident,
    listActionReceipts,
    listIncidents,
    markIncidentRecovered,
    OperationIncidentError,
} from '../services/resource/operationIncidentService.js';
import {
    getOperationsOverview,
    listMetricSnapshots,
    OperationsMetricsError,
} from '../services/resource/operationsMetricsService.js';
import {
    DEFAULT_VOLUME_KEY,
    executeCleanup,
    getStoragePressure,
    listCleanupRuns,
    listOrphanScans,
    planCleanup,
    planOrphanScan,
    reserveStorage,
    resumeVolume,
    RESERVATION_OWNER_TYPES,
    StorageGovernanceError,
    updateStorageConfig,
    type CleanupCandidate,
    type CleanupKind,
    type CleanupRun,
    type CleanupScope,
    type OrphanScan,
    type ReservationOwnerType,
    type StorageConfigPatch,
} from '../services/resource/storageGovernanceService.js';
import {
    listShareHealthStates,
    ShareHealthError,
    type ShareHealthStateName,
    type ShareScope,
} from '../services/resource/shareHealthService.js';
import {
    listReconciliationFindings,
    ReconciliationError,
    type ReconciliationDriftType,
    type ReconciliationFindingState,
    type ReconciliationSeverity,
} from '../services/resource/reconciliationService.js';
import {
    listTakedownClosure,
    TakedownClosureError,
} from '../services/resource/takedownClosureService.js';
import { resolveIncidentRecoveryVerifier } from '../services/resource/incidentRecoveryVerification.js';

/**
 * M3 运营工作台只读接口：指标看板、运维事件与操作收据。
 *
 * 依据工作台契约 §7.1（`GET /api/resource-operations/overview`、`/incidents`、`/incidents/{id}`、
 * `/actions/{id}`）、§2.2（各模块独立可用，失败显示「数据暂不可用」）与 §12.3（业务指标优先）。
 *
 * 安全边界：
 * - 响应不含凭据、完整分享链接或提取码；
 * - 恢复事件必须携带核验证据，服务端不接受「标记成功」式操作；
 * - 只读角色调用写接口返回 403。
 */

const router = Router();
router.use(requireAuth);
router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

function actorOf(req: Request): string {
    const token = getAuthToken(req);
    return token ? `web:${hashWebSessionToken(token)}` : 'web:anonymous';
}

/** 查询串取值：只接受单个字符串，其余一律视为未提供。 */
function queryText(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
}

/** 查询串取值：只接受可解析的整数。 */
function queryNumber(value: unknown): number | null {
    if (value === undefined || value === null || value === '') return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
}

/** 请求体取值：必须是普通对象（数组与空值一律拒绝）。 */
function bodyObject(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new StorageGovernanceError('请求体无效', 400, 'INVALID_REQUEST');
    }
    return value as Record<string, unknown>;
}

/** 请求体必填字符串：空白、超长与非字符串一律拒绝。 */
function requireBodyString(body: Record<string, unknown>, field: string, maxLength = 200, label = field): string {
    const value = body[field];
    if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
        throw new StorageGovernanceError(`${label} 无效`, 400, 'INVALID_REQUEST');
    }
    return value.trim();
}

/** 请求体必填非负整数。 */
function requireBodyInteger(body: Record<string, unknown>, field: string, label = field): number {
    const parsed = Number(body[field]);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw new StorageGovernanceError(`${label} 无效`, 400, 'INVALID_REQUEST');
    }
    return parsed;
}

/** 请求体可选字符串：缺省或空串视为未提供。 */
function optionalBodyString(body: Record<string, unknown>, field: string, maxLength = 200, label = field): string | null {
    const value = body[field];
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string') {
        throw new StorageGovernanceError(`${label} 无效`, 400, 'INVALID_REQUEST');
    }
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (trimmed.length > maxLength) {
        throw new StorageGovernanceError(`${label} 无效`, 400, 'INVALID_REQUEST');
    }
    return trimmed;
}

/** 路径参数取值：只接受非空字符串。 */
function requirePathText(value: unknown, label: string): string {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > 200) {
        throw new StorageGovernanceError(`${label} 无效`, 400, 'INVALID_REQUEST');
    }
    return value.trim();
}

/** 清理候选入参：受限引用、类别与字节数都要合法，避免把 undefined 传进服务层。 */
function toCleanupCandidate(value: unknown): CleanupCandidate {
    const entry = bodyObject(value);
    const kind = requireBodyString(entry, 'kind', 32, '候选类别');
    if (kind !== 'TEMP' && kind !== 'PRODUCT' && kind !== 'RAW') {
        throw new StorageGovernanceError('候选类别无效', 400, 'INVALID_REQUEST');
    }
    const protectedRefs = entry.protectedRefs === undefined || entry.protectedRefs === null
        ? [] : entry.protectedRefs;
    if (!Array.isArray(protectedRefs) || protectedRefs.some(item => typeof item !== 'string')) {
        throw new StorageGovernanceError('保护引用无效', 400, 'INVALID_REQUEST');
    }
    const candidate: CleanupCandidate = {
        pathRef: requireBodyString(entry, 'pathRef', 512, '文件受限引用'),
        sizeBytes: requireBodyInteger(entry, 'sizeBytes', '文件字节数'),
        kind: kind as CleanupKind,
        contentDigest: optionalBodyString(entry, 'contentDigest', 200, '内容摘要'),
        assetSetId: optionalBodyString(entry, 'assetSetId', 64, '资产集标识'),
        candidateId: optionalBodyString(entry, 'candidateId', 64, '候选标识'),
        editionId: optionalBodyString(entry, 'editionId', 64, '版本标识'),
        createdAt: optionalBodyString(entry, 'createdAt', 64, '创建时间'),
        protectedRefs: protectedRefs.map(item => String(item)),
    };
    return candidate;
}

function sendError(res: Response, error: unknown) {
    if (error instanceof OperationIncidentError) {
        return res.status(error.statusCode).json({ error: error.message, code: error.code });
    }
    if (error instanceof OperationsMetricsError) {
        return res.status(error.statusCode).json({ error: error.message, code: error.code });
    }
    if (error instanceof StorageGovernanceError) {
        return res.status(error.statusCode).json({ error: error.message, code: error.code });
    }
    if (error instanceof ShareHealthError) {
        return res.status(error.statusCode).json({ error: error.message, code: error.code });
    }
    if (error instanceof ReconciliationError) {
        return res.status(error.statusCode).json({ error: error.message, code: error.code });
    }
    if (error instanceof TakedownClosureError) {
        return res.status(error.statusCode).json({ error: error.message, code: error.code });
    }
    console.error('资源运营工作台接口失败');
    return res.status(500).json({ error: '资源运营工作台读取失败', code: 'OPERATIONS_ERROR' });
}

/** 概览：业务运营指标优先，技术指标在后；数据状态为 fresh/stale/unavailable。 */
router.get('/overview', async (req: Request, res: Response) => {
    try {
        res.json(await getOperationsOverview({
            siteKey: req.query.siteKey,
            windowDays: req.query.windowDays,
        }, pool));
    } catch (error) { sendError(res, error); }
});

/** 运维事件列表（任务与异常首屏）。 */
router.get('/incidents', async (req: Request, res: Response) => {
    try {
        res.json({
            items: await listIncidents({
                state: req.query.state,
                stage: req.query.stage,
                category: req.query.category,
                severity: req.query.severity,
                siteKey: req.query.siteKey,
                limit: req.query.limit,
                offset: req.query.offset,
            }, pool),
        });
    } catch (error) { sendError(res, error); }
});

/** 运维事件详情：含受影响对象清单。 */
router.get('/incidents/:incidentId', async (req: Request, res: Response) => {
    try {
        const incident = await getIncident(req.params.incidentId, pool);
        if (!incident) return res.status(404).json({ error: '事件不存在', code: 'INCIDENT_NOT_FOUND' });
        res.json(incident);
    } catch (error) { sendError(res, error); }
});

/** 接手事件：只推进处置流程，不改变业务状态。 */
router.post('/incidents/:incidentId/acknowledge', async (req: Request, res: Response) => {
    try {
        const body = (req.body ?? {}) as { note?: string; owner?: string };
        res.json(await acknowledgeIncident(req.params.incidentId, pool, {
            actor: actorOf(req),
            note: typeof body.note === 'string' ? body.note : null,
            owner: typeof body.owner === 'string' ? body.owner : null,
        }));
    } catch (error) { sendError(res, error); }
});

/**
 * 确认恢复：**必须依据真实业务核验**。
 *
 * 核验由服务端回读领域表得出（分享健康台账 / 发布绑定水位 / 下架动作 / 存储闸门 / 发行版本状态），
 * 客户端提交的 `evidence` 只作为运营备注记录，不能代替核对。
 */
router.post('/incidents/:incidentId/recover', async (req: Request, res: Response) => {
    try {
        const body = (req.body ?? {}) as { evidence?: Record<string, unknown>; verified?: boolean };
        const incident = await getIncident(req.params.incidentId, pool);
        if (!incident) {
            throw new OperationIncidentError('事件不存在', 404, 'INCIDENT_NOT_FOUND');
        }
        const verifier = resolveIncidentRecoveryVerifier(pool, incident.stage);
        if (!verifier) {
            throw new OperationIncidentError(
                `该环节（${incident.stage}）没有可用的真实核验规则，不能以人工说明代替核对`,
                409,
                'INCIDENT_RECOVERY_VERIFICATION_UNAVAILABLE',
            );
        }
        res.json(await markIncidentRecovered(req.params.incidentId, pool, {
            actor: actorOf(req),
            evidence: body.evidence && typeof body.evidence === 'object' && !Array.isArray(body.evidence)
                ? body.evidence : {},
            verified: body.verified,
        }, { verifier }));
    } catch (error) { sendError(res, error); }
});

/** 操作收据：离开页面后可凭原收据继续查看进度。 */
router.get('/actions/:receiptKey', async (req: Request, res: Response) => {
    try {
        const receipt = await getActionReceipt(req.params.receiptKey, pool);
        if (!receipt) return res.status(404).json({ error: '收据不存在', code: 'RECEIPT_NOT_FOUND' });
        res.json(receipt);
    } catch (error) { sendError(res, error); }
});

router.get('/actions', async (req: Request, res: Response) => {
    try {
        res.json({
            items: await listActionReceipts({
                state: req.query.state,
                incidentId: req.query.incidentId,
                scopeType: req.query.scopeType,
                scopeId: req.query.scopeId,
                limit: req.query.limit,
                offset: req.query.offset,
            }, pool),
        });
    } catch (error) { sendError(res, error); }
});

/** 已固化的指标快照。 */
router.get('/metric-snapshots', async (req: Request, res: Response) => {
    try {
        res.json({
            items: await listMetricSnapshots({
                date: req.query.date,
                metricKey: req.query.metricKey,
                limit: req.query.limit,
            }, pool),
        });
    } catch (error) { sendError(res, error); }
});

/**
 * 存储与容量：高水位只暂停新的写入，撤回、下架、清理与对账不受影响。
 */
router.get('/storage', async (req: Request, res: Response) => {
    try {
        const volumeKey = typeof req.query.volumeKey === 'string' && req.query.volumeKey.trim()
            ? req.query.volumeKey.trim() : 'default';
        res.json(await getStoragePressure(volumeKey, pool));
    } catch (error) { sendError(res, error); }
});

/**
 * 恢复写入：必须人工确认，且磁盘已降回安全线。
 *
 * 高水位只暂停新采集/加工/分发写入；解除必须显式确认，不能自动恢复（总方案 §10.6）。
 */
router.post('/storage/resume', async (req: Request, res: Response) => {
    try {
        const body = (req.body ?? {}) as { volumeKey?: string; confirmed?: boolean };
        const volumeKey = typeof body.volumeKey === 'string' && body.volumeKey.trim() ? body.volumeKey.trim() : 'default';
        res.json(await resumeVolume(volumeKey, pool, { actor: actorOf(req), confirmed: body.confirmed }));
    } catch (error) { sendError(res, error); }
});

/** 清理批次列表：dry-run 报告只出清单，不代表已删除任何文件。 */
router.get('/storage/cleanup-runs', async (req: Request, res: Response) => {
    try {
        res.json({
            items: await listCleanupRuns({
                volumeKey: queryText(req.query.volumeKey) ?? undefined,
                scope: queryText(req.query.scope) as CleanupScope | undefined,
                state: queryText(req.query.state) as CleanupRun['state'] | undefined,
                limit: queryNumber(req.query.limit) ?? undefined,
                offset: queryNumber(req.query.offset) ?? undefined,
            }, pool),
        });
    } catch (error) { sendError(res, error); }
});

/** 孤立文件扫描列表：默认只报告，不受控删除。 */
router.get('/storage/orphan-scans', async (req: Request, res: Response) => {
    try {
        res.json({
            items: await listOrphanScans({
                volumeKey: queryText(req.query.volumeKey) ?? undefined,
                state: queryText(req.query.state) as OrphanScan['state'] | undefined,
                limit: queryNumber(req.query.limit) ?? undefined,
                offset: queryNumber(req.query.offset) ?? undefined,
            }, pool),
        });
    } catch (error) { sendError(res, error); }
});

/**
 * 更新卷的存储治理配置。
 *
 * 只接受白名单字段（由服务层把关，非法字段一律 400），写入后配置版本加一，
 * 并追加一条审计事件（操作者、前后摘要与原因，总方案 §12.2）。
 */
router.put('/storage/config', async (req: Request, res: Response) => {
    try {
        const body = bodyObject(req.body);
        const volumeKey = optionalBodyString(body, 'volumeKey', 200, '卷标识') ?? DEFAULT_VOLUME_KEY;
        const reason = optionalBodyString(body, 'reason', 500, '变更原因');
        const patch: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(body)) {
            if (key === 'volumeKey' || key === 'reason') continue;
            patch[key] = value;
        }
        if (!Object.keys(patch).length) {
            throw new StorageGovernanceError('缺少配置字段', 400, 'INVALID_REQUEST');
        }
        res.json(await updateStorageConfig(volumeKey, patch as StorageConfigPatch, pool, {
            actor: actorOf(req),
            reason,
        }));
    } catch (error) { sendError(res, error); }
});

/**
 * 生成清理候选清单（dry-run 报告）。
 *
 * 服务层只出清单与记账，不删除任何文件；实际删除由调用方按 path_ref 执行（总方案 §10.6）。
 */
router.post('/storage/cleanup-runs', async (req: Request, res: Response) => {
    try {
        const body = bodyObject(req.body);
        const scope = requireBodyString(body, 'scope', 32, '清理范围');
        if (scope !== 'TEMP' && scope !== 'PRODUCT' && scope !== 'RAW' && scope !== 'ALL') {
            throw new StorageGovernanceError('清理范围无效', 400, 'INVALID_REQUEST');
        }
        const volumeKey = optionalBodyString(body, 'volumeKey', 200, '卷标识') ?? DEFAULT_VOLUME_KEY;
        const reason = optionalBodyString(body, 'reason', 500, '变更原因');
        const dryRun = body.dryRun === undefined ? true : body.dryRun === true;
        if (!Array.isArray(body.candidates)) {
            throw new StorageGovernanceError('清理候选无效', 400, 'INVALID_REQUEST');
        }
        const candidates = body.candidates.map(entry => toCleanupCandidate(entry));
        res.json(await planCleanup({ scope: scope as CleanupScope, volumeKey, dryRun, candidates }, pool, {
            actor: actorOf(req),
            reason,
        }));
    } catch (error) { sendError(res, error); }
});

/**
 * 执行清理批次。
 *
 * dry-run 批次不可执行（409 CLEANUP_DRY_RUN_NOT_EXECUTABLE）；执行时重新做一次保护判定，
 * 服务层仍然不删文件，只把可删条目标记为已执行并记账。
 */
router.post('/storage/cleanup-runs/:id/execute', async (req: Request, res: Response) => {
    try {
        const runId = requirePathText(req.params.id, '清理批次 ID');
        res.json(await executeCleanup(runId, pool, { actor: actorOf(req) }));
    } catch (error) { sendError(res, error); }
});

/**
 * 生成孤立文件扫描报告。
 *
 * 只有没有任何引用的文件才进入孤立列表；写入的只是受限引用（file:<id> 或 sha256:<64hex>），
 * 真实磁盘路径不得入库（总方案 §12.1）。
 */
router.post('/storage/orphan-scans', async (req: Request, res: Response) => {
    try {
        const body = bodyObject(req.body);
        const volumeKey = optionalBodyString(body, 'volumeKey', 200, '卷标识') ?? DEFAULT_VOLUME_KEY;
        if (!Array.isArray(body.files)) {
            throw new StorageGovernanceError('扫描文件清单无效', 400, 'INVALID_REQUEST');
        }
        const files = body.files.map(value => {
            const entry = bodyObject(value);
            return {
                pathRef: requireBodyString(entry, 'pathRef', 512, '文件受限引用'),
                sizeBytes: requireBodyInteger(entry, 'sizeBytes', '文件字节数'),
                contentDigest: optionalBodyString(entry, 'contentDigest', 200, '内容摘要'),
            };
        });
        res.json(await planOrphanScan({ volumeKey, files }, pool));
    } catch (error) { sendError(res, error); }
});

/**
 * 预留卷空间。
 *
 * 幂等键相同的重复提交返回同一条预留，不会重复占用空间（总方案 §10.6「任务预留」）。
 */
router.post('/storage/reservations', async (req: Request, res: Response) => {
    try {
        const body = bodyObject(req.body);
        const volumeKey = optionalBodyString(body, 'volumeKey', 200, '卷标识') ?? DEFAULT_VOLUME_KEY;
        const ownerType = requireBodyString(body, 'ownerType', 32, '预留归属类别');
        if (!RESERVATION_OWNER_TYPES.includes(ownerType as ReservationOwnerType)) {
            throw new StorageGovernanceError('预留归属类别无效', 400, 'INVALID_REQUEST');
        }
        res.json(await reserveStorage({
            volumeKey,
            ownerType: ownerType as ReservationOwnerType,
            ownerId: requireBodyString(body, 'ownerId', 200, '归属标识'),
            estimatedInputBytes: requireBodyInteger(body, 'estimatedInputBytes', '预估输入字节数'),
            estimatedOutputBytes: requireBodyInteger(body, 'estimatedOutputBytes', '预估输出字节数'),
            idempotencyKey: requireBodyString(body, 'idempotencyKey', 200, '幂等键'),
        }, pool));
    } catch (error) { sendError(res, error); }
});

/** 分享健康：失效入口只隐藏对应入口，保留资源与副本记录。 */
router.get('/share-health', async (req: Request, res: Response) => {
    try {
        res.json({
            items: await listShareHealthStates({
                state: queryText(req.query.state) as ShareHealthStateName | null,
                shareScope: queryText(req.query.shareScope) as ShareScope | null,
                candidateId: queryText(req.query.candidateId),
                hiddenOnly: req.query.hiddenOnly === 'true',
                limit: queryNumber(req.query.limit),
                offset: queryNumber(req.query.offset),
            }, pool),
        });
    } catch (error) { sendError(res, error); }
});

/** 对账差异：只读展示补偿建议，不静默改历史。 */
router.get('/reconciliation', async (req: Request, res: Response) => {
    try {
        res.json({
            items: await listReconciliationFindings({
                runId: queryText(req.query.runId),
                state: queryText(req.query.state) as ReconciliationFindingState | null,
                driftType: queryText(req.query.driftType) as ReconciliationDriftType | null,
                severity: queryText(req.query.severity) as ReconciliationSeverity | null,
                limit: queryNumber(req.query.limit),
                offset: queryNumber(req.query.offset),
            }, pool),
        });
    } catch (error) { sendError(res, error); }
});

/** 投诉下架：逐项处置进度、冻结状态与时长。 */
router.get('/takedown-closure', async (req: Request, res: Response) => {
    try {
        res.json({
            items: await listTakedownClosure({
                state: queryText(req.query.state),
                scopeType: queryText(req.query.scopeType),
                limit: queryNumber(req.query.limit),
                offset: queryNumber(req.query.offset),
            }, pool),
        });
    } catch (error) { sendError(res, error); }
});

export default router;
