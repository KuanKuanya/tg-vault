import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyRemoteOutcome } from './haloBindingPublishWorker.js';
import { assertRouteAllowsWrite, type ExecutionRoute } from './distributionExecutionService.js';
import { verifyHaloReconciliationBlock } from './reconciliationVerification.js';
import { resolveReconciliationBlock } from './haloPublicationBindingService.js';
import { markIncidentRecovered } from './operationIncidentService.js';
import type { HaloBindingView, HaloCommandResponse, HaloPublicationClient } from './haloPublicationClient.js';

/**
 * 收敛阶段第一批硬约束的单元验收。
 *
 * 覆盖：
 * - 发布入口回读校验：期望入口缺失必须被发现；
 * - 执行路由三态闸门：draining/paused 拒绝新写入，安全处置不受阻；
 * - Halo 对账核验：证据不足不得解除阻塞；
 * - 事件恢复：必须注入真实核验器，不接受人工说明代替核对。
 */

const BINDING_ID = '11111111-1111-4111-8111-111111111111';

function commandResponse(overrides: Partial<HaloCommandResponse> = {}): HaloCommandResponse {
    return {
        bindingId: BINDING_ID,
        operation: 'PUBLISH',
        publishRevision: '3',
        payloadDigest: 'sha256:' + 'a'.repeat(64),
        receiptId: 'receipt-1',
        status: 'applied',
        steps: [],
        errorCode: null,
        highestAcceptedRevision: '3',
        appliedRevision: '3',
        // P0-06：确认成功要求版本、摘要、曝光状态三者全部符合；
        // 远端不回报摘要时必须判 inconclusive（REMOTE_DIGEST_UNVERIFIED）。
        appliedDigest: 'sha256:' + 'a'.repeat(64),
        remoteVersion: 'rv-1',
        manualLockVersion: null,
        manualUnpublished: false,
        lockedFields: [],
        articleName: '文章',
        resourceName: '资源',
        slug: 'slug',
        canonicalUrl: null,
        visible: 'PUBLIC',
        downloadEnabled: true,
        sourceDigest: null,
        httpStatus: 200,
        ...overrides,
    };
}

function bindingView(overrides: Partial<HaloBindingView> = {}): HaloBindingView {
    return {
        bindingId: BINDING_ID,
        siteKey: 'default',
        externalKey: 'ext-1',
        publishRevision: '3',
        appliedRevision: '3',
        // P0-06：读回的绑定同样必须带上一致摘要，否则只能判证据不足。
        appliedDigest: 'sha256:' + 'a'.repeat(64),
        remoteVersion: 'rv-1',
        manualLockVersion: null,
        manualUnpublished: false,
        lockedFields: [],
        articleName: '文章',
        resourceName: '资源',
        slug: 'slug',
        canonicalUrl: null,
        visible: 'PUBLIC',
        downloadEnabled: true,
        sourceDigest: null,
        sources: [{ sourceKey: 'src-a', shareRevision: '1', shareRef: null }],
        ...overrides,
    };
}

/* -------------------------------------------------------------------------- */
/* 发布入口回读校验                                                            */
/* -------------------------------------------------------------------------- */

test('回读校验：期望挂载的入口缺失必须被发现', () => {
    const result = verifyRemoteOutcome(
        'PUBLISH',
        commandResponse(),
        bindingView({ sources: [] }),
        { sourceKeys: ['src-a'] },
    );
    assert.equal(result.ok, false);
    assert.ok(result.reasonCodes.includes('PUBLISHED_SOURCE_MISSING'));
});

test('回读校验：入口齐全时通过', () => {
    const result = verifyRemoteOutcome(
        'PUBLISH',
        commandResponse(),
        bindingView({ sources: [{ sourceKey: 'src-a', shareRevision: '1', shareRef: null }] }),
        { sourceKeys: ['src-a'] },
    );
    assert.equal(result.ok, true);
    assert.deepEqual(result.reasonCodes, []);
});

test('回读校验：下载开关被关掉仍然报出', () => {
    const result = verifyRemoteOutcome(
        'PUBLISH',
        commandResponse(),
        bindingView({ downloadEnabled: false }),
        { sourceKeys: ['src-a'] },
    );
    assert.ok(result.reasonCodes.includes('DOWNLOAD_DISABLED_UNEXPECTEDLY'));
});

/* -------------------------------------------------------------------------- */
/* 执行路由三态闸门                                                            */
/* -------------------------------------------------------------------------- */

function route(state: ExecutionRoute['routeState']): ExecutionRoute {
    return {
        sourceType: 'resource_source',
        sourceId: '22222222-2222-4222-8222-222222222222',
        action: 'COPY',
        routeState: state,
        generation: 2,
        updatedBy: 'test',
        reason: '测试',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
    };
}

test('路由闸门：draining 拒绝新写入并给出独立错误码', () => {
    assert.throws(() => assertRouteAllowsWrite(route('draining'), 'COPY'), (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'EXECUTION_ROUTE_DRAINING');
        return true;
    });
});

test('路由闸门：paused 拒绝新写入并给出独立错误码', () => {
    assert.throws(() => assertRouteAllowsWrite(route('paused'), 'UPLOAD'), (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'EXECUTION_ROUTE_PAUSED');
        return true;
    });
});

test('路由闸门：legacy 仍是未接管错误码', () => {
    assert.throws(() => assertRouteAllowsWrite(route('legacy'), 'COPY'), (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'EXECUTION_ROUTE_NOT_MANAGED');
        return true;
    });
});

test('路由闸门：安全处置在 draining/paused 下仍然放行', () => {
    for (const state of ['draining', 'paused'] as const) {
        for (const action of ['REVOKE_SHARE', 'HIDE_SOURCE', 'UNPUBLISH'] as const) {
            assert.doesNotThrow(() => assertRouteAllowsWrite(route(state), action));
        }
    }
});

/* -------------------------------------------------------------------------- */
/* Halo 对账核验                                                                */
/* -------------------------------------------------------------------------- */

function fakeClient(overrides: Partial<HaloPublicationClient>): HaloPublicationClient {
    return {
        origin: 'https://halo.example.invalid',
        getCapabilities: async () => ({}) as never,
        submitCommand: async () => { throw new Error('未预期的命令下发'); },
        getBinding: async () => bindingView(),
        getCommand: async () => commandResponse(),
        ...overrides,
    } as HaloPublicationClient;
}

const context = {
    outboxEventId: '33333333-3333-4333-8333-333333333333',
    bindingId: BINDING_ID,
    siteKey: 'default',
    publishRevision: '3',
    operation: 'PUBLISH',
    payloadDigest: 'sha256:' + 'a'.repeat(64),
};

test('对账核验：已应用水位不低于事件版本时判定为已应用', async () => {
    const check = await verifyHaloReconciliationBlock(fakeClient({}), context);
    assert.equal(check.conclusive, true);
    assert.equal(check.applied, true);
});

test('对账核验：水位落后且远端命令仍在处理中时证据不足', async () => {
    const check = await verifyHaloReconciliationBlock(fakeClient({
        getBinding: async () => bindingView({ appliedRevision: '2' }),
        getCommand: async () => commandResponse({ status: 'applying' }),
    }), context);
    assert.equal(check.conclusive, false);
    assert.equal(check.applied, null);
    assert.equal(check.reasonCode, 'REMOTE_STILL_PENDING');
});

test('对账核验：远端明确没有该版本收据时判定未应用，不得因 404 永久保留阻塞', async () => {
    const check = await verifyHaloReconciliationBlock(fakeClient({
        getBinding: async () => bindingView({ appliedRevision: '2' }),
        getCommand: async () => {
            throw Object.assign(new Error('发布命令收据不存在'), { statusCode: 404 });
        },
    }), context);
    assert.equal(check.conclusive, true, '远端明确没有收据是确定的未受理证据');
    assert.equal(check.applied, false);
    assert.equal(check.reasonCode, 'REMOTE_COMMAND_NOT_ACCEPTED');
});

test('对账核验：命令视图读不出来（网络或服务端错误）仍然证据不足', async () => {
    const check = await verifyHaloReconciliationBlock(fakeClient({
        getBinding: async () => bindingView({ appliedRevision: '2' }),
        getCommand: async () => {
            throw Object.assign(new Error('远端不可读'), { statusCode: 503 });
        },
    }), context);
    assert.equal(check.conclusive, false);
    assert.equal(check.applied, null);
    assert.equal(check.reasonCode, 'COMMAND_VIEW_UNAVAILABLE');
});

test('对账核验：远端读取失败时证据不足，不得放行', async () => {
    const check = await verifyHaloReconciliationBlock(fakeClient({
        getBinding: async () => { throw new Error('远端不可读'); },
    }), context);
    assert.equal(check.conclusive, false);
    assert.equal(check.reasonCode, 'READBACK_UNAVAILABLE');
});

test('对账核验：远端明确失败时判定为未应用', async () => {
    const check = await verifyHaloReconciliationBlock(fakeClient({
        getBinding: async () => bindingView({ appliedRevision: '2' }),
        getCommand: async () => commandResponse({ status: 'failed' }),
    }), context);
    assert.equal(check.conclusive, true);
    assert.equal(check.applied, false);
});

test('对账核验：缺少绑定或发布版本时证据不足', async () => {
    const noBinding = await verifyHaloReconciliationBlock(fakeClient({}), { ...context, bindingId: null });
    assert.equal(noBinding.conclusive, false);
    assert.equal(noBinding.reasonCode, 'BINDING_UNKNOWN');
    const noRevision = await verifyHaloReconciliationBlock(fakeClient({}), { ...context, publishRevision: null });
    assert.equal(noRevision.conclusive, false);
    assert.equal(noRevision.reasonCode, 'PUBLISH_REVISION_UNKNOWN');
});

test('解除对账阻塞：没有核验器时一律拒绝', async () => {
    await assert.rejects(() => resolveReconciliationBlock({} as never, {
        outboxEventId: '33333333-3333-4333-8333-333333333333',
        actor: 'tester',
        resolution: '人工说明',
    }), { code: 'RECONCILIATION_VERIFICATION_REQUIRED' });
});

/* -------------------------------------------------------------------------- */
/* 事件恢复必须真实核验                                                        */
/* -------------------------------------------------------------------------- */

test('事件恢复：没有核验器时一律拒绝', async () => {
    await assert.rejects(() => markIncidentRecovered('44444444-4444-4444-8444-444444444444', {} as never, {
        actor: 'tester',
        evidence: { note: '已处理' },
    }), { code: 'INCIDENT_RECOVERY_VERIFICATION_REQUIRED' });
});

test('事件恢复：核验未通过时保持未恢复', async () => {
    const fakeDb = {
        query: async (sql: string) => {
            if (sql.includes('FROM resource_operation_incidents')) {
                return { rows: [{ stage: 'SHARE_HEALTH', category: 'SHARE_EXPIRED' }], rowCount: 1 };
            }
            if (sql.includes('FROM resource_operation_incident_members')) {
                return {
                    rows: [{ scope_type: 'share', scope_id: null, scope_ref: 'dist:quark:target-1' }],
                    rowCount: 1,
                };
            }
            return { rows: [], rowCount: 0 };
        },
    } as never;
    await assert.rejects(() => markIncidentRecovered('44444444-4444-4444-8444-444444444444', fakeDb, {
        actor: 'tester',
        evidence: { note: '已处理' },
    }, {
        verifier: async () => ({ verified: false, reasonCode: 'SHARE_NOT_RECOVERED', detail: {} }),
    }), { code: 'INCIDENT_RECOVERY_NOT_VERIFIED' });
});

test('事件恢复：核验通过但状态不允许时不得强行关闭', async () => {
    const fakeDb = {
        query: async (sql: string) => {
            if (sql.includes('FROM resource_operation_incidents')) {
                return { rows: [{ stage: 'SHARE_HEALTH', category: 'SHARE_EXPIRED' }], rowCount: 1 };
            }
            if (sql.includes('FROM resource_operation_incident_members')) {
                return { rows: [], rowCount: 0 };
            }
            if (sql.includes('UPDATE resource_operation_incidents')) {
                return { rows: [], rowCount: 0 };
            }
            if (sql.includes('SELECT')) {
                return { rows: [{ state: 'closed' }], rowCount: 1 };
            }
            return { rows: [], rowCount: 0 };
        },
    } as never;
    await assert.rejects(() => markIncidentRecovered('44444444-4444-4444-8444-444444444444', fakeDb, {
        actor: 'tester',
        evidence: { note: '已处理' },
    }, {
        verifier: async () => ({ verified: true, reasonCode: 'SHARE_HEALTHY', detail: {} }),
    }), { code: 'INCIDENT_NOT_RECOVERABLE' });
});
