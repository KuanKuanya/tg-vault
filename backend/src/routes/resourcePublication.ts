import { Router, type Request, type Response } from 'express';
import { getAuthToken, requireAuth } from './auth.js';
import { pool } from '../db/index.js';
import { hashWebSessionToken } from '../services/webSessionStore.js';
import {
    clearManualUnpublished,
    getBindingState,
    getOrCreateBinding,
    HaloPublicationServiceError,
    markManualUnpublished,
    resolveReconciliationBlock,
    submitPublishIntent,
    type PublicationSource,
    type RestoreCredential,
} from '../services/resource/haloPublicationBindingService.js';
import {
    deriveManagedFields,
    getExternalOperationDetail,
    getReconciliationBlock,
    listExternalOperations,
    listPublicationBindings,
    listPublicationKeys,
    listPublishStepAttempts,
    listPublishSteps,
    listReconciliationBlocks,
    listTakedownRequests,
    PublicationConsoleError,
} from '../services/resource/publicationConsoleService.js';
import { resolveBindingPublicationClient } from '../services/resource/haloPublishWorker.js';
import { verifyHaloReconciliationBlock } from '../services/resource/reconciliationVerification.js';
import {
    closeTakedownRequest,
    completeTakedownRequest,
    createTakedownRequest,
    emergencyCloseTakedownRequest,
    executeTakedownAction,
    listTakedownEmergencyItems,
    planTakedownExecution,
    rejectTakedownRequest,
    releaseFreeze,
    resolveTakedownEmergencyItem,
    TakedownClosureError,
    verifyTakedownRequest,
    type TakedownExecutor,
} from '../services/resource/takedownClosureService.js';
import { createTakedownExecutor } from '../services/resource/takedownExecutor.js';

/**
 * M2 工作台接口：发布绑定、对账阻塞、下架工单与共用执行台账。
 *
 * 依据工作台契约 §2.1「分发与发布」、§3.1（线上现状与本次进度同时可见）、
 * §3.2（结果待核实时只允许核对）、§4（异常中心与恢复）、§4.3（批量处置）。
 *
 * 安全边界：
 * - 响应不含完整分享链接、提取码或凭据（只给受限引用）；
 * - 人工下架后旧任务、旧版本与自动重试都不得恢复，解除必须走显式接口并携带当前锁代次；
 * - 对账阻塞只能凭证据解除，接口不接受"标记成功"式操作。
 */

const router = Router();
router.use(requireAuth);
router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

/** 当前会话的操作者标识：只留不可逆摘要，不落原始令牌。 */
function actorOf(req: Request): string {
    const token = getAuthToken(req);
    return token ? `web:${hashWebSessionToken(token)}` : 'web:anonymous';
}

function sendError(res: Response, error: unknown) {
    if (error instanceof HaloPublicationServiceError) {
        return res.status(error.statusCode).json({ error: error.message, code: error.code });
    }
    if (error instanceof PublicationConsoleError) {
        return res.status(error.statusCode).json({ error: error.message, code: error.code });
    }
    if (error instanceof TakedownClosureError) {
        const body: Record<string, unknown> = { error: error.message, code: error.code };
        if (error.incompleteActions) body.incompleteActions = error.incompleteActions;
        return res.status(error.statusCode).json(body);
    }
    console.error('资源发布工作台接口失败');
    return res.status(500).json({ error: '资源发布工作台操作失败', code: 'PUBLICATION_CONSOLE_ERROR' });
}

/** 只接受白名单字段，避免调用方夹带未定义参数。 */
function pickBody<T extends Record<string, unknown>>(body: unknown, allowed: readonly string[]): T {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new PublicationConsoleError('请求体无效', 400, 'INVALID_REQUEST');
    }
    const keys = Object.keys(body as Record<string, unknown>);
    if (keys.some(key => !allowed.includes(key))) {
        throw new PublicationConsoleError('请求体包含未定义字段', 400, 'INVALID_REQUEST');
    }
    return body as T;
}

const INTENT_FIELDS = [
    'operation', 'expectedPublishRevision', 'expectedRemoteVersion', 'manualLockVersion',
    'sources', 'removeSourceKeys', 'fields', 'idempotencyKey', 'requestId', 'reason',
    'publicationPermission', 'hasHealthyShare', 'budgetAvailable', 'publicationQueuePaused',
    'downloadEnabled', 'explicitDownloadEnable', 'candidateUnconfirmedTargets',
    'restoreCredential', 'candidateId', 'assetSetId',
] as const;

function optionalBoolean(value: unknown, label: string): boolean | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'boolean') throw new PublicationConsoleError(`${label}必须是布尔值`, 400, 'INVALID_REQUEST');
    return value;
}

function optionalString(value: unknown, label: string): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') throw new PublicationConsoleError(`${label}必须是字符串`, 400, 'INVALID_REQUEST');
    return value;
}

function parseSources(value: unknown): PublicationSource[] | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value)) throw new PublicationConsoleError('入口集合无效', 400, 'INVALID_REQUEST');
    return value.map(item => {
        if (!item || typeof item !== 'object') throw new PublicationConsoleError('入口集合无效', 400, 'INVALID_REQUEST');
        const source = item as Record<string, unknown>;
        if (typeof source.sourceKey !== 'string' || !source.sourceKey.trim()) {
            throw new PublicationConsoleError('入口缺少 sourceKey', 400, 'INVALID_REQUEST');
        }
        if (typeof source.shareRevision !== 'string' || !/^\d+$/.test(source.shareRevision)) {
            throw new PublicationConsoleError('入口缺少合法的 shareRevision', 400, 'INVALID_REQUEST');
        }
        return {
            sourceKey: source.sourceKey.trim(),
            shareRevision: source.shareRevision,
            shareRef: optionalString(source.shareRef, 'shareRef') ?? null,
            editionId: optionalString(source.editionId, 'editionId') ?? null,
            assetSetId: optionalString(source.assetSetId, 'assetSetId') ?? null,
            manifestDigest: optionalString(source.manifestDigest, 'manifestDigest') ?? null,
            provider: optionalString(source.provider, 'provider') ?? null,
        };
    });
}

function parseRemoveSourceKeys(value: unknown): string[] | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value)) throw new PublicationConsoleError('待移除入口无效', 400, 'INVALID_REQUEST');
    return value.map(item => {
        if (typeof item !== 'string' || !item.trim()) {
            throw new PublicationConsoleError('待移除入口无效', 400, 'INVALID_REQUEST');
        }
        return item.trim();
    });
}

function parseRestoreCredential(value: unknown): RestoreCredential | undefined {
    if (value === undefined || value === null) return undefined;
    if (!value || typeof value !== 'object') throw new PublicationConsoleError('恢复凭据无效', 400, 'INVALID_REQUEST');
    const credential = value as Record<string, unknown>;
    return {
        credentialId: optionalString(credential.credentialId, 'credentialId') ?? null,
        siteKey: optionalString(credential.siteKey, 'siteKey') ?? null,
        bindingId: optionalString(credential.bindingId, 'bindingId') ?? null,
        manualLockVersion: (credential.manualLockVersion as string | number | undefined) ?? null,
        operation: optionalString(credential.operation, 'operation') ?? null,
        releaseFrozen: optionalBoolean(credential.releaseFrozen, 'releaseFrozen') ?? null,
        issuedAt: optionalString(credential.issuedAt, 'issuedAt') ?? null,
        consumed: optionalBoolean(credential.consumed, 'consumed') ?? null,
    };
}

/* -------------------------------------------------------------------------- */
/* 发布绑定                                                                    */
/* -------------------------------------------------------------------------- */

router.get('/bindings', async (req: Request, res: Response) => {
    try {
        res.json({
            items: await listPublicationBindings({
                siteKey: req.query.siteKey,
                state: req.query.state,
                limit: req.query.limit,
                offset: req.query.offset,
            }),
        });
    } catch (error) { sendError(res, error); }
});

router.post('/bindings', async (req: Request, res: Response) => {
    try {
        const body = pickBody<Record<string, unknown>>(req.body, [
            'siteKey', 'masterId', 'externalKey', 'candidateId', 'haloName', 'resourceName', 'requestId',
        ]);
        const result = await getOrCreateBinding(pool, {
            siteKey: String(body.siteKey ?? 'default'),
            masterId: String(body.masterId ?? ''),
            externalKey: optionalString(body.externalKey, 'externalKey') ?? null,
            candidateId: optionalString(body.candidateId, 'candidateId') ?? null,
            haloName: optionalString(body.haloName, 'haloName') ?? null,
            resourceName: optionalString(body.resourceName, 'resourceName') ?? null,
            actor: actorOf(req),
            requestId: optionalString(body.requestId, 'requestId') ?? null,
        });
        res.status(result.created ? 201 : 200).json({
            binding: result.binding,
            created: result.created,
            externalKeyMismatch: result.externalKeyMismatch,
        });
    } catch (error) { sendError(res, error); }
});

router.get('/bindings/:bindingId', async (req: Request, res: Response) => {
    try {
        res.json(await getBindingState(pool, req.params.bindingId));
    } catch (error) { sendError(res, error); }
});

/**
 * 读取远端绑定当前的并发状态（远端版本令牌 + 人工锁代次）。
 *
 * 发布契约 §2.2：命令摘要覆盖「期望令牌」，插件侧也要求 `expectedRemoteVersion` 必填且与远端当前值完全一致。
 * 因此创建意图时必须先回读远端当前令牌：只在意图里带一个猜测的令牌，
 * 下发时必然被判定为远端版本不一致，人工却查不到原因。
 *
 * 未配置发布绑定客户端时返回 null（该站点的自动写入路径本就不存在）；
 * 配置了客户端但回读失败时明确失败，不静默回落成「不带令牌」。
 */
async function readRemoteConcurrencyState(bindingId: string): Promise<{
    remoteVersion: string | null;
    manualLockVersion: string | null;
}> {
    const client = await resolveBindingPublicationClient(pool);
    if (!client) return { remoteVersion: null, manualLockVersion: null };
    let view;
    try {
        view = await client.getBinding(bindingId);
    } catch (error) {
        // 远端错误消息只带稳定错误码，不回显远端正文或凭据；详细原因只进服务端日志。
        console.error('读取 Halo 绑定并发状态失败，发布意图未创建');
        throw new PublicationConsoleError(
            '无法读取 Halo 站点的绑定状态，发布意图未创建',
            502,
            'PUBLISH_INTENT_REMOTE_STATE_UNAVAILABLE',
        );
    }
    return {
        remoteVersion: view.remoteVersion ?? null,
        manualLockVersion: view.manualLockVersion ?? null,
    };
}

router.post('/bindings/:bindingId/intents', async (req: Request, res: Response) => {
    try {
        const body = pickBody<Record<string, unknown>>(req.body, INTENT_FIELDS);
        const state = await getBindingState(pool, req.params.bindingId);
        const explicitRemoteVersion = optionalString(body.expectedRemoteVersion, 'expectedRemoteVersion') ?? null;
        const explicitLockVersion = body.manualLockVersion === undefined || body.manualLockVersion === null
            ? null
            : String(body.manualLockVersion);
        const remote = await readRemoteConcurrencyState(req.params.bindingId);
        const receipt = await submitPublishIntent(pool, {
            siteKey: state.binding.siteKey,
            bindingId: req.params.bindingId,
            operation: String(body.operation ?? '') as never,
            expectedPublishRevision: (body.expectedPublishRevision as string | number | undefined) ?? null,
            expectedRemoteVersion: explicitRemoteVersion ?? remote.remoteVersion,
            manualLockVersion: explicitLockVersion ?? remote.manualLockVersion,
            idempotencyKey: optionalString(body.idempotencyKey, 'idempotencyKey') ?? null,
            requestId: optionalString(body.requestId, 'requestId') ?? null,
            actor: actorOf(req),
            reason: optionalString(body.reason, 'reason') ?? null,
            sources: parseSources(body.sources),
            removeSourceKeys: parseRemoveSourceKeys(body.removeSourceKeys),
            fields: body.fields && typeof body.fields === 'object' && !Array.isArray(body.fields)
                ? body.fields as Record<string, unknown>
                : await deriveManagedFields(state.binding.candidateId, pool),
            publicationPermission: optionalBoolean(body.publicationPermission, 'publicationPermission') ?? null,
            hasHealthyShare: optionalBoolean(body.hasHealthyShare, 'hasHealthyShare') ?? null,
            budgetAvailable: optionalBoolean(body.budgetAvailable, 'budgetAvailable') ?? null,
            publicationQueuePaused: optionalBoolean(body.publicationQueuePaused, 'publicationQueuePaused') ?? null,
            downloadEnabled: optionalBoolean(body.downloadEnabled, 'downloadEnabled') ?? null,
            explicitDownloadEnable: optionalBoolean(body.explicitDownloadEnable, 'explicitDownloadEnable') ?? null,
            candidateUnconfirmedTargets: typeof body.candidateUnconfirmedTargets === 'number'
                ? body.candidateUnconfirmedTargets
                : null,
            restoreCredential: parseRestoreCredential(body.restoreCredential) ?? null,
            candidateId: optionalString(body.candidateId, 'candidateId') ?? null,
            assetSetId: optionalString(body.assetSetId, 'assetSetId') ?? null,
        });
        res.status(201).json(receipt);
    } catch (error) { sendError(res, error); }
});

/** 人工下架：原子记录禁止自动恢复的标记。 */
router.post('/bindings/:bindingId/manual-unpublish', async (req: Request, res: Response) => {
    try {
        const body = pickBody<Record<string, unknown>>(req.body, ['reason', 'requestId']);
        const result = await markManualUnpublished(pool, {
            bindingId: req.params.bindingId,
            actor: actorOf(req),
            reason: optionalString(body.reason, 'reason') ?? null,
            requestId: optionalString(body.requestId, 'requestId') ?? null,
        });
        res.json(result);
    } catch (error) { sendError(res, error); }
});

/** 显式解除人工下架：必须携带当前锁代次，是唯一可以重新启用绑定下架的路径。 */
router.post('/bindings/:bindingId/manual-restore', async (req: Request, res: Response) => {
    try {
        const body = pickBody<Record<string, unknown>>(req.body, ['manualLockVersion', 'requestId']);
        if (body.manualLockVersion === undefined || body.manualLockVersion === null) {
            throw new PublicationConsoleError('必须提供当前人工锁代次', 400, 'MANUAL_LOCK_VERSION_REQUIRED');
        }
        const result = await clearManualUnpublished(pool, {
            bindingId: req.params.bindingId,
            actor: actorOf(req),
            manualLockVersion: body.manualLockVersion as string | number,
            requestId: optionalString(body.requestId, 'requestId') ?? null,
        });
        res.json(result);
    } catch (error) { sendError(res, error); }
});

/* -------------------------------------------------------------------------- */
/* 对账阻塞                                                                    */
/* -------------------------------------------------------------------------- */

router.get('/reconciliation-blocks', async (req: Request, res: Response) => {
    try {
        res.json({
            items: await listReconciliationBlocks({
                state: req.query.state,
                bindingId: req.query.bindingId,
                limit: req.query.limit,
                offset: req.query.offset,
            }),
        });
    } catch (error) { sendError(res, error); }
});

/**
 * 解除对账阻塞：只有核对者可以凭**真实远端核验**解除，不能把未知写入改成成功。
 *
 * 人工说明只作为运营备注记录，不构成解除依据；远端不可读或仍在处理中时一律保留阻塞。
 */
router.post('/reconciliation-blocks/:blockId/resolve', async (req: Request, res: Response) => {
    try {
        const body = pickBody<Record<string, unknown>>(req.body, ['resolution', 'evidenceRef']);
        const resolution = optionalString(body.resolution, 'resolution');
        const found = await getReconciliationBlock(req.params.blockId, pool);
        const client = await resolveBindingPublicationClient(pool);
        if (!client) {
            throw new PublicationConsoleError(
                '无法连接 Halo 站点完成远端核验，对账阻塞保持不变',
                409,
                'RECONCILIATION_VERIFICATION_UNAVAILABLE',
            );
        }
        const result = await resolveReconciliationBlock(pool, {
            outboxEventId: found.outboxEventId,
            actor: actorOf(req),
            resolution,
            evidenceRef: body.evidenceRef && typeof body.evidenceRef === 'object' && !Array.isArray(body.evidenceRef)
                ? body.evidenceRef as Record<string, unknown>
                : null,
        }, {
            verifier: context => verifyHaloReconciliationBlock(client, context),
        });
        res.json(result);
    } catch (error) { sendError(res, error); }
});

/* -------------------------------------------------------------------------- */
/* 下架工单                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 解析下架执行器的外部依赖。
 *
 * - Halo：复用既有的发布绑定协议客户端解析（数据库设置优先，其次环境变量）；
 * - 网盘：仓库当前没有接入生产 `PanProvider`，撤销分享会**明确失败**而不是假装成功；
 *   接入真实提供方时只需在这里返回对应实现。
 */
async function resolveTakedownExecutor(): Promise<TakedownExecutor> {
    return createTakedownExecutor({
        db: pool,
        resolveHaloClient: async () => resolveBindingPublicationClient(pool),
        resolvePanProvider: async () => null,
    });
}

router.get('/takedown-requests', async (req: Request, res: Response) => {
    try {
        res.json({
            items: await listTakedownRequests({
                state: req.query.state,
                scopeType: req.query.scopeType,
                limit: req.query.limit,
                offset: req.query.offset,
            }),
        });
    } catch (error) { sendError(res, error); }
});

/** 创建下架工单：同一范围 + 同一原因重复投诉幂等（返回既有工单）。 */
router.post('/takedown-requests', async (req: Request, res: Response) => {
    try {
        const body = pickBody<Record<string, unknown>>(req.body, [
            'scopeType', 'scopeId', 'origin', 'reasonCode', 'evidence', 'assignedTo', 'deadlineAt', 'requestId',
        ]);
        const result = await createTakedownRequest({
            scopeType: String(body.scopeType ?? ''),
            scopeId: String(body.scopeId ?? ''),
            origin: String(body.origin ?? ''),
            reasonCode: String(body.reasonCode ?? ''),
            // 证据原样交给服务层校验：非 JSON 对象必须被拒绝，而不是被静默丢弃。
            evidence: body.evidence === undefined || body.evidence === null
                ? null
                : body.evidence as Record<string, unknown>,
            assignedTo: optionalString(body.assignedTo, 'assignedTo') ?? null,
            deadlineAt: optionalString(body.deadlineAt, 'deadlineAt') ?? null,
            actor: actorOf(req),
            requestId: optionalString(body.requestId, 'requestId') ?? null,
        }, pool);
        res.status(result.created ? 201 : 200).json(result);
    } catch (error) { sendError(res, error); }
});

/** 核实工单：核实即冻结（冻结优先于任何自动发布、重新分享与 AI 处理）。 */
router.post('/takedown-requests/:requestId/verify', async (req: Request, res: Response) => {
    try {
        const body = pickBody<Record<string, unknown>>(req.body, ['note', 'requestId']);
        const result = await verifyTakedownRequest(req.params.requestId, pool, {
            actor: actorOf(req),
            note: optionalString(body.note, 'note') ?? null,
        });
        res.json(result);
    } catch (error) { sendError(res, error); }
});

/**
 * 执行下架：先生成处置计划，再逐项执行，最后在全部动作完成后闭环。
 *
 * 结果未知的动作不重发（必须先回读核对），失败动作保留失败态；
 * 只要还有未完成动作，工单就不能置为「已下架」，接口返回 409 并给出未完成清单。
 */
router.post('/takedown-requests/:requestId/execute', async (req: Request, res: Response) => {
    try {
        pickBody<Record<string, unknown>>(req.body, ['requestId']);
        const actor = actorOf(req);
        const executor = await resolveTakedownExecutor();
        const plan = await planTakedownExecution(req.params.requestId, pool);
        const actions = [];
        for (const action of plan.actions) {
            // 已完成、结果未知与执行中的动作都不再下发：
            // 结果未知必须先回读核对，执行中的动作不得并发重发（它们会留在未完成清单里）。
            if (action.state === 'succeeded' || action.state === 'skipped'
                || action.state === 'unknown' || action.state === 'in_progress') {
                actions.push(action);
                continue;
            }
            actions.push(await executeTakedownAction(action.id, pool, { actor, executor }));
        }
        try {
            const completed = await completeTakedownRequest(req.params.requestId, pool, { actor });
            res.json({ request: completed.request, actions, completed: true });
        } catch (error) {
            if (error instanceof TakedownClosureError && error.code === 'TAKEDOWN_ACTIONS_INCOMPLETE') {
                return res.status(409).json({
                    error: error.message,
                    code: error.code,
                    actions,
                    incompleteActions: error.incompleteActions ?? [],
                });
            }
            throw error;
        }
    } catch (error) { sendError(res, error); }
});

/** 拒绝投诉：运营结论不等于资源可自动恢复（解冻后仍需更高发布版本才能重新上线）。 */
router.post('/takedown-requests/:requestId/reject', async (req: Request, res: Response) => {
    try {
        const body = pickBody<Record<string, unknown>>(req.body, ['note', 'requestId']);
        const note = optionalString(body.note, 'note');
        if (!note) throw new PublicationConsoleError('必须填写拒绝原因', 400, 'INVALID_REQUEST');
        const request = await rejectTakedownRequest(req.params.requestId, pool, { actor: actorOf(req), note });
        res.json({ request });
    } catch (error) { sendError(res, error); }
});

/** 关闭工单：只允许从「已下架」或「已拒绝」进入，关闭不代表资源已恢复曝光。 */
router.post('/takedown-requests/:requestId/close', async (req: Request, res: Response) => {
    try {
        const body = pickBody<Record<string, unknown>>(req.body, ['note', 'requestId']);
        const request = await closeTakedownRequest(req.params.requestId, pool, {
            actor: actorOf(req),
            note: optionalString(body.note, 'note') ?? null,
        });
        res.json({ request });
    } catch (error) { sendError(res, error); }
});

/**
 * 紧急关闭下架工单（P0-03 统一紧急下架协议）。
 *
 * 只有「结果未知」的下架动作可以留待对账；明确未完成的动作仍然阻断。
 * 紧急关闭不解冻：内容继续冻结，未确认的远端写入逐条留痕待对账。
 */
router.post('/takedown-requests/:requestId/emergency-close', async (req: Request, res: Response) => {
    try {
        const body = pickBody<Record<string, unknown>>(req.body, ['reason', 'requestId', 'confirmed']);
        const reason = optionalString(body.reason, 'reason');
        if (!reason) throw new PublicationConsoleError('必须填写紧急关闭原因', 400, 'INVALID_REQUEST');
        if (body.confirmed !== true) {
            throw new PublicationConsoleError('紧急关闭必须显式确认', 409, 'TAKEDOWN_EMERGENCY_NOT_CONFIRMED');
        }
        const result = await emergencyCloseTakedownRequest(req.params.requestId, pool, {
            actor: actorOf(req),
            reason,
            confirmed: true,
        });
        res.json({ request: result.request, outstanding: result.outstanding });
    } catch (error) { sendError(res, error); }
});

/**
 * 显式解除冻结（P0-04 显式恢复协议）。
 *
 * 解冻只是解除「不得写入」的门禁：
 * - 冻结期间（旧）排队的任务会被作废（终态），**不会自动恢复**；
 * - 重新上线必须由显式动作触发：旧协议重新入队、新协议提交更高发布版本的发布意图
 *   （发布层按权威台账校验 `FREEZE_NOT_RELEASED`）。
 *
 * 必须显式确认并填写原因。
 */
router.post('/takedown-freezes/:freezeId/release', async (req: Request, res: Response) => {
    try {
        const body = pickBody<Record<string, unknown>>(req.body, ['reason', 'confirmed', 'requestId']);
        const reason = optionalString(body.reason, 'reason');
        if (!reason) throw new PublicationConsoleError('必须填写解除冻结原因', 400, 'INVALID_REQUEST');
        if (body.confirmed !== true) {
            throw new PublicationConsoleError('解除冻结必须显式确认', 409, 'FREEZE_RELEASE_NOT_CONFIRMED');
        }
        const freeze = await releaseFreeze(req.params.freezeId, pool, {
            actor: actorOf(req),
            reason,
            confirmed: true,
        });
        res.json({ freeze });
    } catch (error) { sendError(res, error); }
});

/** 待对账条目列表：紧急关闭后仍未确认的远端写入。 */
router.get('/takedown-emergency-items', async (req: Request, res: Response) => {
    try {
        const limit = req.query.limit === undefined ? null : Number(req.query.limit);
        const offset = req.query.offset === undefined ? null : Number(req.query.offset);
        const items = await listTakedownEmergencyItems({
            state: optionalString(req.query.state, 'state') ?? null,
            takedownRequestId: optionalString(req.query.takedownRequestId, 'takedownRequestId') ?? null,
            limit,
            offset,
        }, pool);
        res.json({ items });
    } catch (error) { sendError(res, error); }
});

/** 处置一条待对账条目：对账确认完成或运营明确接受未知结果。 */
router.post('/takedown-emergency-items/:itemId/resolve', async (req: Request, res: Response) => {
    try {
        const body = pickBody<Record<string, unknown>>(req.body, ['note', 'requestId', 'state']);
        const note = optionalString(body.note, 'note');
        if (!note) throw new PublicationConsoleError('必须填写处置说明', 400, 'INVALID_REQUEST');
        const state = optionalString(body.state, 'state');
        if (state !== 'reconciled' && state !== 'accepted') {
            throw new PublicationConsoleError('处置结论无效', 400, 'INVALID_REQUEST');
        }
        const item = await resolveTakedownEmergencyItem(req.params.itemId, pool, {
            actor: actorOf(req),
            note,
            state,
        });
        res.json({ item });
    } catch (error) { sendError(res, error); }
});

/* -------------------------------------------------------------------------- */
/* 键空间与分步台账                                                            */
/* -------------------------------------------------------------------------- */

router.get('/publication-keys', async (req: Request, res: Response) => {
    try {
        res.json({
            items: await listPublicationKeys({
                siteKey: req.query.siteKey,
                bindingId: req.query.bindingId,
                role: req.query.role,
                key: req.query.key,
                keyExact: req.query.keyExact,
                limit: req.query.limit,
                offset: req.query.offset,
            }),
        });
    } catch (error) { sendError(res, error); }
});

router.get('/publish-steps', async (req: Request, res: Response) => {
    try {
        res.json({
            items: await listPublishSteps({
                bindingId: req.query.bindingId,
                outboxEventId: req.query.outboxEventId,
                step: req.query.step,
                state: req.query.state,
                limit: req.query.limit,
                offset: req.query.offset,
            }),
        });
    } catch (error) { sendError(res, error); }
});

router.get('/publish-step-attempts', async (req: Request, res: Response) => {
    try {
        res.json({
            items: await listPublishStepAttempts({
                outboxEventId: req.query.outboxEventId,
                stepId: req.query.stepId,
                state: req.query.state,
                limit: req.query.limit,
                offset: req.query.offset,
            }),
        });
    } catch (error) { sendError(res, error); }
});

/* -------------------------------------------------------------------------- */
/* 共用执行台账                                                                */
/* -------------------------------------------------------------------------- */

router.get('/operations', async (req: Request, res: Response) => {
    try {
        res.json({
            items: await listExternalOperations({
                state: req.query.state,
                action: req.query.action,
                targetId: req.query.targetId,
                limit: req.query.limit,
                offset: req.query.offset,
            }),
        });
    } catch (error) { sendError(res, error); }
});

router.get('/operations/:operationId', async (req: Request, res: Response) => {
    try {
        res.json(await getExternalOperationDetail(req.params.operationId));
    } catch (error) { sendError(res, error); }
});

export default router;
