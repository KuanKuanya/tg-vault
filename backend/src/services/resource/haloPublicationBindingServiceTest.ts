import assert from 'node:assert/strict';
import test from 'node:test';
import {
    buildIdempotencyKey,
    buildPublishPayload,
    canonicalJsonForDigest,
    compareVersions,
    computePayloadDigest,
    decideIntentRetry,
    evaluatePublishIntent,
    type PublicationBindingSnapshot,
} from './haloPublicationBindingService.js';

/**
 * M2 Halo 发布绑定纯逻辑单元测试。
 *
 * 只覆盖不依赖数据库的函数：规范化 JSON、载荷摘要、幂等键、版本比较与操作矩阵判定。
 * 数据库路径（绑定、版本分配、事件提交、步骤台账、对账阻塞、回读）由集成环境验证。
 */

const BINDING_ID = '40000000-0000-4000-8000-000000000001';
const MASTER_ID = '40000000-0000-4000-8000-000000000002';

function binding(overrides: Partial<PublicationBindingSnapshot> = {}): PublicationBindingSnapshot {
    return {
        id: BINDING_ID,
        siteKey: 'default',
        state: 'active',
        externalKey: `tg-vault:master:${MASTER_ID}`,
        remoteVersion: 'rv-31',
        manualLockVersion: '4',
        publishRevision: '12',
        appliedRevision: '12',
        fieldLocks: {},
        manualUnpublishedAt: null,
        frozenAt: null,
        downloadEnabled: true,
        currentSourceKeys: ['entry-a', 'entry-b'],
        ...overrides,
    };
}

function samplePayload() {
    return buildPublishPayload({
        siteKey: 'default',
        bindingId: BINDING_ID,
        externalKey: `tg-vault:master:${MASTER_ID}`,
        publishRevision: '12',
        operation: 'HIDE_SOURCE',
        expectedRemoteVersion: 'rv-31',
        manualLockVersion: '4',
        removeSourceKeys: ['entry-a'],
        sources: [{ sourceKey: 'entry-b', shareRevision: '3', shareRef: 'verified-share-b-v3' }],
    });
}

test('规范化 JSON 按 UTF-16 码元排序键且不产生空白', () => {
    assert.equal(canonicalJsonForDigest({ b: 1, a: 2 }), '{"a":2,"b":1}');
    assert.equal(canonicalJsonForDigest({ z: { y: 1, x: 2 }, a: 'v' }), '{"a":"v","z":{"x":2,"y":1}}');
});

test('规范化 JSON 保持数组顺序并丢弃 undefined 成员', () => {
    assert.equal(canonicalJsonForDigest(['b', 'a']), '["b","a"]');
    assert.equal(canonicalJsonForDigest({ a: 1, b: undefined }), '{"a":1}');
    assert.equal(canonicalJsonForDigest({ a: { b: undefined, c: null } }), '{"a":{"c":null}}');
});

test('规范化 JSON 区分缺失与空数组', () => {
    assert.notEqual(canonicalJsonForDigest({ sources: [] }), canonicalJsonForDigest({}));
    assert.equal(canonicalJsonForDigest({ sources: [] }), '{"sources":[]}');
});

test('规范化 JSON 对等价输入稳定并使用最短往返数字表示', () => {
    const left = { a: 1, b: { c: 2, d: [3, 4] } };
    const right = { b: { d: [3, 4], c: 2 }, a: 1 };
    assert.equal(canonicalJsonForDigest(left), canonicalJsonForDigest(right));
    assert.equal(canonicalJsonForDigest({ n: 0.1 }), '{"n":0.1}');
    assert.equal(canonicalJsonForDigest({ n: -0 }), '{"n":0}');
    assert.equal(canonicalJsonForDigest({ s: 'a"b\n' }), '{"s":"a\\"b\\n"}');
});

test('载荷摘要复现发布契约 §3 联调样例', () => {
    const payload = samplePayload();
    const canonical = canonicalJsonForDigest({
        bindingId: payload.bindingId,
        expectedRemoteVersion: payload.expectedRemoteVersion,
        externalKey: payload.externalKey,
        manualLockVersion: payload.manualLockVersion,
        operation: payload.operation,
        protocolVersion: payload.protocolVersion,
        publishRevision: payload.publishRevision,
        removeSourceKeys: payload.removeSourceKeys,
        siteKey: payload.siteKey,
        sources: payload.sources,
    });

    assert.equal(Buffer.byteLength(canonical, 'utf8'), 386);
    assert.equal(computePayloadDigest(payload), 'sha256:e3afd92d6dd2fd1fa1279b6209990fe1ed6bac653dbcbb36c1fd5e4b314a50bf');
});

test('载荷摘要对分享修订敏感且对键序、空白与请求 ID 免疫', () => {
    const payload = samplePayload();
    const digest = computePayloadDigest(payload);

    const changed = buildPublishPayload({
        siteKey: 'default',
        bindingId: BINDING_ID,
        externalKey: `tg-vault:master:${MASTER_ID}`,
        publishRevision: '12',
        operation: 'HIDE_SOURCE',
        expectedRemoteVersion: 'rv-31',
        manualLockVersion: '4',
        removeSourceKeys: ['entry-a'],
        sources: [{ sourceKey: 'entry-b', shareRevision: '4', shareRef: 'verified-share-b-v4' }],
    });
    assert.notEqual(computePayloadDigest(changed), digest);

    const reordered = {
        operation: payload.operation,
        siteKey: payload.siteKey,
        bindingId: payload.bindingId,
        externalKey: payload.externalKey,
        publishRevision: payload.publishRevision,
        expectedRemoteVersion: payload.expectedRemoteVersion,
        manualLockVersion: payload.manualLockVersion,
        removeSourceKeys: payload.removeSourceKeys,
        sources: payload.sources,
        protocolVersion: payload.protocolVersion,
    };
    assert.equal(computePayloadDigest(reordered), digest);

    const withRequestId = { ...payload, requestId: '11111111-1111-4111-8111-111111111111' };
    assert.equal(computePayloadDigest(withRequestId), digest);

    const withDigest = { ...payload, payloadDigest: 'sha256:'.padEnd(71, '0') };
    assert.equal(computePayloadDigest(withDigest), digest);
});

test('载荷摘要覆盖版本、操作与期望令牌', () => {
    const payload = samplePayload();
    const digest = computePayloadDigest(payload);

    assert.notEqual(computePayloadDigest({ ...payload, publishRevision: '13' }), digest);
    assert.notEqual(computePayloadDigest({ ...payload, operation: 'PUBLISH' }), digest);
    assert.notEqual(computePayloadDigest({ ...payload, expectedRemoteVersion: 'rv-32' }), digest);
    assert.notEqual(computePayloadDigest({ ...payload, manualLockVersion: '5' }), digest);
});

test('命令载荷按 sourceKey 升序排列来源', () => {
    const payload = buildPublishPayload({
        siteKey: 'default',
        bindingId: BINDING_ID,
        externalKey: `tg-vault:master:${MASTER_ID}`,
        publishRevision: '12',
        operation: 'HIDE_SOURCE',
        manualLockVersion: '4',
        sources: [
            { sourceKey: 'entry-c', shareRevision: '1' },
            { sourceKey: 'entry-a', shareRevision: '2' },
            { sourceKey: 'entry-b', shareRevision: '3' },
        ],
    });

    assert.deepEqual(payload.sources?.map(source => source.sourceKey), ['entry-a', 'entry-b', 'entry-c']);
});

test('命令载荷拒绝重复 sourceKey', () => {
    assert.throws(() => buildPublishPayload({
        siteKey: 'default',
        bindingId: BINDING_ID,
        externalKey: `tg-vault:master:${MASTER_ID}`,
        publishRevision: '12',
        operation: 'HIDE_SOURCE',
        manualLockVersion: '4',
        sources: [
            { sourceKey: 'entry-a', shareRevision: '1' },
            { sourceKey: 'entry-a', shareRevision: '2' },
        ],
    }), (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'DUPLICATE_SOURCE_KEY');
        return true;
    });
});

test('命令载荷按升序排列待移除入口并拒绝重复键', () => {
    const payload = buildPublishPayload({
        siteKey: 'default',
        bindingId: BINDING_ID,
        externalKey: `tg-vault:master:${MASTER_ID}`,
        publishRevision: '12',
        operation: 'HIDE_SOURCE',
        manualLockVersion: '4',
        removeSourceKeys: ['entry-c', 'entry-a'],
    });
    assert.deepEqual(payload.removeSourceKeys, ['entry-a', 'entry-c']);

    assert.throws(() => buildPublishPayload({
        siteKey: 'default',
        bindingId: BINDING_ID,
        externalKey: `tg-vault:master:${MASTER_ID}`,
        publishRevision: '12',
        operation: 'HIDE_SOURCE',
        manualLockVersion: '4',
        removeSourceKeys: ['entry-a', 'entry-a'],
    }), (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'DUPLICATE_SOURCE_KEY');
        return true;
    });
});

test('命令载荷区分缺失与空的入口集合', () => {
    const missing = buildPublishPayload({
        siteKey: 'default',
        bindingId: BINDING_ID,
        externalKey: `tg-vault:master:${MASTER_ID}`,
        publishRevision: '12',
        operation: 'UPDATE',
        manualLockVersion: '4',
    });
    const empty = buildPublishPayload({
        siteKey: 'default',
        bindingId: BINDING_ID,
        externalKey: `tg-vault:master:${MASTER_ID}`,
        publishRevision: '12',
        operation: 'DISABLE_DOWNLOAD',
        manualLockVersion: '4',
        sources: [],
    });

    assert.equal('sources' in missing, false);
    assert.deepEqual(empty.sources, []);
    assert.notEqual(computePayloadDigest(missing), computePayloadDigest(empty));
});

test('命令载荷拒绝携带凭据或分享链接的来源', () => {
    assert.throws(() => buildPublishPayload({
        siteKey: 'default',
        bindingId: BINDING_ID,
        externalKey: `tg-vault:master:${MASTER_ID}`,
        publishRevision: '12',
        operation: 'PUBLISH',
        manualLockVersion: '4',
        sources: [{ sourceKey: 'entry-a', shareRevision: '1', shareUrl: 'https://pan.quark.cn/s/abc' } as never],
    }), (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'CREDENTIAL_NOT_ALLOWED');
        return true;
    });
});

test('幂等键格式为 halo:<站点>:<绑定>:<版本>:<操作> 并支持步骤后缀', () => {
    assert.equal(buildIdempotencyKey({
        siteKey: 'default',
        bindingId: BINDING_ID,
        publishRevision: '12',
        operation: 'HIDE_SOURCE',
    }), `halo:default:${BINDING_ID}:12:HIDE_SOURCE`);
    assert.equal(buildIdempotencyKey({
        siteKey: 'default',
        bindingId: BINDING_ID,
        publishRevision: 12,
        operation: 'HIDE_SOURCE',
    }, 'HIDE_SOURCE'), `halo:default:${BINDING_ID}:12:HIDE_SOURCE:HIDE_SOURCE`);
});

test('版本比较按整数而不是字典序', () => {
    assert.equal(compareVersions('10', '9'), 1);
    assert.equal(compareVersions('9', '10'), -1);
    assert.equal(compareVersions('12', '12'), 0);
    assert.equal(compareVersions(9, 10), -1);
    assert.equal(compareVersions('0', '0'), 0);
    assert.throws(() => compareVersions('abc', '1'));
});

test('发布意图在条件齐备时放行 PUBLISH 与 UPDATE', () => {
    const publish = evaluatePublishIntent(binding(), {
        operation: 'PUBLISH',
        publicationPermission: true,
        hasHealthyShare: true,
        budgetAvailable: true,
        publicationQueuePaused: false,
        sources: [{ sourceKey: 'entry-a', shareRevision: '1' }],
    });
    assert.equal(publish.decision, 'allow');
    assert.equal(publish.allowed, true);

    const update = evaluatePublishIntent(binding(), {
        operation: 'UPDATE',
        publicationPermission: true,
        budgetAvailable: true,
        publicationQueuePaused: false,
    });
    assert.equal(update.decision, 'allow');
    assert.equal(update.allowed, true);
});

test('发布意图在缺少权限、分享、预算或队列暂停时拒绝曝光操作', () => {
    const noPermission = evaluatePublishIntent(binding(), {
        operation: 'PUBLISH',
        publicationPermission: false,
        hasHealthyShare: true,
        sources: [{ sourceKey: 'entry-a', shareRevision: '1' }],
    });
    assert.equal(noPermission.decision, 'deny');
    assert.equal(noPermission.reasonCodes.includes('PUBLICATION_PERMISSION_MISSING'), true);

    const noShare = evaluatePublishIntent(binding(), {
        operation: 'PUBLISH',
        publicationPermission: true,
        hasHealthyShare: false,
        sources: [],
    });
    assert.equal(noShare.decision, 'deny');
    assert.equal(noShare.reasonCodes.includes('NO_HEALTHY_SHARE'), true);

    const noBudget = evaluatePublishIntent(binding(), {
        operation: 'PUBLISH',
        publicationPermission: true,
        hasHealthyShare: true,
        budgetAvailable: false,
        sources: [{ sourceKey: 'entry-a', shareRevision: '1' }],
    });
    assert.equal(noBudget.reasonCodes.includes('BUDGET_EXHAUSTED'), true);

    const paused = evaluatePublishIntent(binding(), {
        operation: 'PUBLISH',
        publicationPermission: true,
        hasHealthyShare: true,
        publicationQueuePaused: true,
        sources: [{ sourceKey: 'entry-a', shareRevision: '1' }],
    });
    assert.equal(paused.reasonCodes.includes('PUBLICATION_QUEUE_PAUSED'), true);
});

test('人工下架阻断 PUBLISH 与 UPDATE，但不阻断安全处置', () => {
    const unpublished = binding({ manualUnpublishedAt: '2026-12-16T00:00:00.000Z', state: 'unpublished' });

    for (const operation of ['PUBLISH', 'UPDATE'] as const) {
        const result = evaluatePublishIntent(unpublished, {
            operation,
            publicationPermission: true,
            hasHealthyShare: true,
            sources: [{ sourceKey: 'entry-a', shareRevision: '1' }],
        });
        assert.equal(result.decision, 'deny');
        assert.equal(result.reasonCodes.includes('MANUAL_UNPUBLISHED'), true);
    }

    for (const operation of ['HIDE_SOURCE', 'DISABLE_DOWNLOAD', 'UNPUBLISH'] as const) {
        const result = evaluatePublishIntent(unpublished, { operation });
        assert.equal(result.decision, 'allow');
        assert.equal(result.allowed, true);
    }
});

test('冻结阻断 PUBLISH 与 UPDATE，但不阻断安全处置', () => {
    const frozen = binding({ frozenAt: '2026-12-16T00:00:00.000Z', state: 'frozen' });

    for (const operation of ['PUBLISH', 'UPDATE'] as const) {
        const result = evaluatePublishIntent(frozen, {
            operation,
            publicationPermission: true,
            hasHealthyShare: true,
            sources: [{ sourceKey: 'entry-a', shareRevision: '1' }],
        });
        assert.equal(result.decision, 'deny');
        assert.equal(result.reasonCodes.includes('FROZEN'), true);
    }

    for (const operation of ['HIDE_SOURCE', 'DISABLE_DOWNLOAD', 'UNPUBLISH'] as const) {
        const result = evaluatePublishIntent(frozen, { operation });
        assert.equal(result.decision, 'allow');
    }
});

test('安全处置不受发布权限、健康分享、预算与队列状态影响', () => {
    for (const operation of ['HIDE_SOURCE', 'DISABLE_DOWNLOAD', 'UNPUBLISH'] as const) {
        const result = evaluatePublishIntent(binding(), {
            operation,
            publicationPermission: false,
            hasHealthyShare: false,
            budgetAvailable: false,
            publicationQueuePaused: true,
        });
        assert.equal(result.decision, 'allow');
        assert.equal(result.allowed, true);
        assert.deepEqual(result.reasonCodes, []);
    }
});

test('撤回不需要候选、资产或分享', () => {
    const result = evaluatePublishIntent(binding(), { operation: 'UNPUBLISH' });

    assert.equal(result.allowed, true);
    assert.equal(result.decision, 'allow');
});

test('显式恢复必须携带恢复凭据并匹配人工锁代次', () => {
    const withoutCredential = evaluatePublishIntent(binding({ manualUnpublishedAt: '2026-12-16T00:00:00.000Z' }), {
        operation: 'RESTORE',
    });
    assert.equal(withoutCredential.decision, 'deny');
    assert.equal(withoutCredential.reasonCodes.includes('RESTORE_CREDENTIAL_MISSING'), true);

    const mismatched = evaluatePublishIntent(binding({ manualUnpublishedAt: '2026-12-16T00:00:00.000Z' }), {
        operation: 'RESTORE',
        manualLockVersion: '4',
        restoreCredential: { manualLockVersion: '3', siteKey: 'default', bindingId: BINDING_ID },
    });
    assert.equal(mismatched.decision, 'deny');
    assert.equal(mismatched.reasonCodes.includes('RESTORE_LOCK_VERSION_MISMATCH'), true);

    const released = evaluatePublishIntent(binding({ manualUnpublishedAt: '2026-12-16T00:00:00.000Z' }), {
        operation: 'RESTORE',
        manualLockVersion: '4',
        restoreCredential: {
            manualLockVersion: '4',
            siteKey: 'default',
            bindingId: BINDING_ID,
            operation: 'RESTORE',
            issuedAt: '2026-12-16T00:00:00.000Z',
        },
        now: '2026-12-16T01:00:00.000Z',
    });
    assert.equal(released.decision, 'allow');
    assert.equal(released.allowed, true);
});

test('过期或已消费的恢复凭据不放行恢复', () => {
    const stale = evaluatePublishIntent(binding(), {
        operation: 'RESTORE',
        manualLockVersion: '4',
        restoreCredential: { manualLockVersion: '4', issuedAt: '2026-12-01T00:00:00.000Z' },
        now: '2026-12-16T00:00:00.000Z',
    });
    assert.equal(stale.decision, 'deny');
    assert.equal(stale.reasonCodes.includes('RESTORE_CREDENTIAL_STALE'), true);

    const consumed = evaluatePublishIntent(binding(), {
        operation: 'RESTORE',
        manualLockVersion: '4',
        restoreCredential: { manualLockVersion: '4', consumed: true },
    });
    assert.equal(consumed.decision, 'deny');
    assert.equal(consumed.reasonCodes.includes('RESTORE_CREDENTIAL_CONSUMED'), true);
});

test('恢复仍需显式解除相关冻结', () => {
    const frozen = binding({ frozenAt: '2026-12-16T00:00:00.000Z', state: 'frozen' });
    const blocked = evaluatePublishIntent(frozen, {
        operation: 'RESTORE',
        manualLockVersion: '4',
        restoreCredential: { manualLockVersion: '4' },
    });
    assert.equal(blocked.decision, 'deny');
    assert.equal(blocked.reasonCodes.includes('FROZEN'), true);

    const allowed = evaluatePublishIntent(frozen, {
        operation: 'RESTORE',
        manualLockVersion: '4',
        restoreCredential: { manualLockVersion: '4', releaseFrozen: true },
    });
    assert.equal(allowed.decision, 'allow');
});

test('更新不得顺带开启此前关闭的下载组件', () => {
    const disabled = binding({ downloadEnabled: false });
    const blocked = evaluatePublishIntent(disabled, {
        operation: 'UPDATE',
        publicationPermission: true,
        sources: [{ sourceKey: 'entry-a', shareRevision: '1' }],
    });
    assert.equal(blocked.decision, 'deny');
    assert.equal(blocked.reasonCodes.includes('DOWNLOAD_REENABLE_NOT_ALLOWED'), true);

    const explicit = evaluatePublishIntent(disabled, {
        operation: 'UPDATE',
        publicationPermission: true,
        explicitDownloadEnable: true,
        sources: [{ sourceKey: 'entry-a', shareRevision: '1' }],
    });
    assert.equal(explicit.decision, 'allow');
});

test('同一候选片段出现两个未确认目标时进人工复核', () => {
    const result = evaluatePublishIntent(binding(), {
        operation: 'PUBLISH',
        publicationPermission: true,
        hasHealthyShare: true,
        candidateUnconfirmedTargets: 2,
        sources: [{ sourceKey: 'entry-a', shareRevision: '1' }],
    });

    assert.equal(result.decision, 'review');
    assert.equal(result.allowed, false);
    assert.equal(result.reasonCodes.includes('CANDIDATE_TARGET_CONFLICT'), true);
});

test('人工锁代次或远端令牌与本地预期不一致时拒绝曝光操作', () => {
    const lockMismatch = evaluatePublishIntent(binding(), {
        operation: 'PUBLISH',
        publicationPermission: true,
        hasHealthyShare: true,
        manualLockVersion: '3',
        sources: [{ sourceKey: 'entry-a', shareRevision: '1' }],
    });
    assert.equal(lockMismatch.decision, 'deny');
    assert.equal(lockMismatch.reasonCodes.includes('MANUAL_LOCK_VERSION_MISMATCH'), true);

    const remoteMismatch = evaluatePublishIntent(binding(), {
        operation: 'PUBLISH',
        publicationPermission: true,
        hasHealthyShare: true,
        expectedRemoteVersion: 'rv-30',
        sources: [{ sourceKey: 'entry-a', shareRevision: '1' }],
    });
    assert.equal(remoteMismatch.decision, 'deny');
    assert.equal(remoteMismatch.reasonCodes.includes('REMOTE_VERSION_MISMATCH'), true);
});

test('隐藏来源时剩余入口必须是当前集合的子集', () => {
    const blocked = evaluatePublishIntent(binding(), {
        operation: 'HIDE_SOURCE',
        removeSourceKeys: ['entry-a'],
        sources: [{ sourceKey: 'entry-c', shareRevision: '1' }],
    });
    assert.equal(blocked.decision, 'deny');
    assert.equal(blocked.reasonCodes.includes('SOURCE_SET_NOT_SUBSET'), true);

    const allowed = evaluatePublishIntent(binding(), {
        operation: 'HIDE_SOURCE',
        removeSourceKeys: ['entry-a'],
        sources: [{ sourceKey: 'entry-b', shareRevision: '3' }],
    });
    assert.equal(allowed.decision, 'allow');
});

test('自动同步不得覆盖人工锁定字段', () => {
    const locked = binding({ fieldLocks: { title: true } });
    const result = evaluatePublishIntent(locked, {
        operation: 'UPDATE',
        publicationPermission: true,
        fields: { title: '新标题' },
    });

    assert.equal(result.decision, 'review');
    assert.equal(result.reasonCodes.includes('FIELD_LOCK_CONFLICT'), true);
});

test('意图重试判定按发布水位区分重试与新版本（A→B→A 不得折叠）', () => {
    // 第一次提交 A：候选事件就是发布水位头部 → 同一次请求的重试。
    assert.equal(decideIntentRetry({
        candidateRevision: '1',
        candidateKey: 'halo:default:binding:1:PUBLISH',
        watermark: '1',
        targetRevision: null,
        explicitKey: null,
        expectedPublishRevision: null,
    }), 'retry');

    // A→B→A：A 的事件停留在版本 1，水位已推进到 2 → 新的发布意图，不得折叠成重试。
    assert.equal(decideIntentRetry({
        candidateRevision: '1',
        candidateKey: 'halo:default:binding:1:PUBLISH',
        watermark: '2',
        targetRevision: null,
        explicitKey: null,
        expectedPublishRevision: '2',
    }), 'new-version');

    // 网络重试：客户端带的是创建该事件时的预期水位（头部版本减一）→ 仍是同一次请求。
    assert.equal(decideIntentRetry({
        candidateRevision: '2',
        candidateKey: 'halo:default:binding:2:PUBLISH',
        watermark: '2',
        targetRevision: null,
        explicitKey: null,
        expectedPublishRevision: '1',
    }), 'retry');

    // 预期水位与头部版本一致 → 同一意图。
    assert.equal(decideIntentRetry({
        candidateRevision: '2',
        candidateKey: 'halo:default:binding:2:PUBLISH',
        watermark: '2',
        targetRevision: null,
        explicitKey: null,
        expectedPublishRevision: '2',
    }), 'retry');

    // 预期水位落后更多：不是同一次请求，交给版本水位校验拒绝，不得误判为重试。
    assert.equal(decideIntentRetry({
        candidateRevision: '2',
        candidateKey: 'halo:default:binding:2:PUBLISH',
        watermark: '2',
        targetRevision: null,
        explicitKey: null,
        expectedPublishRevision: '0',
    }), 'new-version');
});

test('显式目标版本高于候选事件时不折叠，同一目标版本不同幂等键判冲突', () => {
    // 客户端自带递增幂等键：A→B→A 的第三次声明目标版本 3，高于 A 的事件版本 1 → 必须新版本。
    assert.equal(decideIntentRetry({
        candidateRevision: '1',
        candidateKey: 'halo:default:binding:1:PUBLISH',
        watermark: '2',
        targetRevision: '3',
        explicitKey: 'halo:default:binding:3:PUBLISH',
        expectedPublishRevision: '2',
    }), 'new-version');

    // 同一目标版本、同一幂等键 → 同一次请求。
    assert.equal(decideIntentRetry({
        candidateRevision: '3',
        candidateKey: 'halo:default:binding:3:PUBLISH',
        watermark: '2',
        targetRevision: '3',
        explicitKey: 'halo:default:binding:3:PUBLISH',
        expectedPublishRevision: null,
    }), 'retry');

    // 同一目标版本、不同幂等键 → 两个请求抢同一版本槽位 → 幂等冲突。
    assert.equal(decideIntentRetry({
        candidateRevision: '3',
        candidateKey: 'halo:default:binding:3:PUBLISH',
        watermark: '2',
        targetRevision: '3',
        explicitKey: 'halo:default:binding:3:PUBLISH:PUBLISH',
        expectedPublishRevision: null,
    }), 'conflict');
});
