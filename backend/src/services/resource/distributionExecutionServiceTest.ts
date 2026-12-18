import assert from 'node:assert/strict';
import test from 'node:test';
import {
    canReuseConfirmedOperation,
    classifyUnknownOutcome,
    computeEffectKey,
    computeExecutionInputDigest,
    computeOperationKey,
    evaluateExecution,
    isDecisionExpired,
    normalizeTargetPath,
    redactRestricted,
    type EffectKeyInput,
    type ExecutionContext,
    type ExecutionPolicyRevision,
} from './distributionExecutionService.js';

/**
 * M2 网盘执行服务纯逻辑单元测试。
 *
 * 只覆盖不依赖数据库的函数：目标路径规范化、效果键、业务幂等键、统一授权判定、
 * 未知结果分类与已确认操作的复用判定。
 */

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ACCOUNT_ID = '22222222-2222-4222-8222-222222222222';
const CANDIDATE_ID = '33333333-3333-4333-8333-333333333333';
const POLICY_ID = '44444444-4444-4444-8444-444444444444';
const SOURCE_ID = '55555555-5555-4555-8555-555555555555';
const MASTER_ID = '66666666-6666-4666-8666-666666666666';
const EDITION_ID = '77777777-7777-4777-8777-777777777777';
const ASSET_SET_ID = '88888888-8888-4888-8888-888888888888';
const TARGET_ID = '99999999-9999-4999-8999-999999999999';
const SOURCE_REVISION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const NOW = '2026-12-16T06:00:00.000Z';

const POLICY_REVISION: ExecutionPolicyRevision = {
    id: POLICY_ID,
    revision: 3,
    scope: {
        siteKey: 'default',
        resourceTypes: ['影视'],
        validFrom: '2026-01-01T00:00:00.000Z',
        validUntil: '2027-01-01T00:00:00.000Z',
    },
    actions: {
        copy: 'allow',
        modify: 'allow',
        insertAds: 'allow',
        redistribute: 'allow',
        commercialUse: 'allow',
    },
    rightsEvidence: {
        ref: 'evidence-1',
        actions: ['copy', 'modify', 'insertAds', 'redistribute', 'commercialUse'],
        validFrom: '2026-01-01T00:00:00.000Z',
        validUntil: '2027-01-01T00:00:00.000Z',
    },
};

/** 证据齐全、策略放行的基准判定输入。 */
function baseContext(overrides: Partial<ExecutionContext> = {}): ExecutionContext {
    return {
        now: NOW,
        actor: { identity: 'service:distribution-worker', role: 'operator' },
        sourceId: SOURCE_ID,
        siteKey: 'default',
        provider: 'quark',
        accountId: ACCOUNT_ID,
        allowedTargetRoots: ['/TG Vault'],
        pilot: { enabled: true, maxFiles: 20, maxBytes: 1024 * 1024 * 1024 },
        policyRevisions: [POLICY_REVISION],
        evidence: {
            candidateId: CANDIDATE_ID,
            candidateApproved: true,
            candidateResourceType: '影视',
            reviewVersion: 4,
            sourceRevision: SOURCE_REVISION_ID,
            latestParseState: 'parsed',
            masterId: MASTER_ID,
            editionId: EDITION_ID,
            assetSetId: ASSET_SET_ID,
            manifestFingerprint: `sha256:${'a'.repeat(64)}`,
            deliverySelectionVersion: 2,
            routeGeneration: 3,
            targetId: TARGET_ID,
            targetPath: '/TG Vault/三体（2010）',
            estimatedFileCount: 3,
            estimatedBytes: 1024,
        },
        blocking: {},
        ...overrides,
    };
}

test('目标路径规范化折叠斜杠、解析点号并去掉尾部斜杠', () => {
    assert.equal(normalizeTargetPath('/TG Vault//三体/'), '/TG Vault/三体');
    assert.equal(normalizeTargetPath('TG Vault/./三体'), '/TG Vault/三体');
    assert.equal(normalizeTargetPath('/TG Vault/旧/../三体'), '/TG Vault/三体');
    assert.equal(normalizeTargetPath('/'), '/');
    assert.equal(normalizeTargetPath('三体'), '/三体');
});

test('目标路径规范化保留 Unicode 并拒绝空路径与根目录逃逸', () => {
    assert.equal(normalizeTargetPath('/TG Vault/三体（2010）/'), '/TG Vault/三体（2010）');
    assert.throws(() => normalizeTargetPath(''), /目标路径不能为空/);
    assert.throws(() => normalizeTargetPath('../etc'), /不得逃出根目录/);
    assert.throws(() => normalizeTargetPath('/TG Vault/../../etc'), /不得逃出根目录/);
    assert.throws(() => normalizeTargetPath('//host/share'), /不得为绝对路径/);
    try {
        normalizeTargetPath('../etc');
        assert.fail('应当抛出逃逸错误');
    } catch (error) {
        assert.equal((error as { code?: string }).code, 'TARGET_PATH_ESCAPE');
    }
});

test('效果键对同一远端写入保持确定且暴露结构化构成', () => {
    const input: EffectKeyInput = { kind: 'copy', provider: 'quark', accountId: ACCOUNT_ID, targetPath: '/TG Vault/三体' };
    const first = computeEffectKey(input);
    const second = computeEffectKey({ ...input });

    assert.equal(first.key, second.key);
    assert.equal(first.key.startsWith('sha256:'), true);
    assert.deepEqual(first.parts, {
        kind: 'copy',
        provider: 'quark',
        accountId: ACCOUNT_ID,
        actionGroup: 'CONTENT',
        targetPath: '/TG Vault/三体',
        objectRef: null,
        sharePurpose: null,
    });
});

test('效果键不受 Worker 名、候选 ID、队列名与随机请求号影响', () => {
    const base: EffectKeyInput = { kind: 'copy', provider: 'quark', accountId: ACCOUNT_ID, targetPath: '/TG Vault/三体' };
    const noisy = (extra: Record<string, unknown>) => ({ ...base, ...extra } as unknown as EffectKeyInput);
    const reference = computeEffectKey(base);

    assert.equal(computeEffectKey(noisy({ workerName: 'cloud-save-worker' })).key, reference.key);
    assert.equal(computeEffectKey(noisy({ candidateId: CANDIDATE_ID })).key, reference.key);
    assert.equal(computeEffectKey(noisy({ queueName: 'resource_distribution' })).key, reference.key);
    assert.equal(computeEffectKey(noisy({ requestId: 'a-random-request-id' })).key, reference.key);
});

test('效果键随账号、路径与写入动作组变化', () => {
    const base: EffectKeyInput = { kind: 'copy', provider: 'quark', accountId: ACCOUNT_ID, targetPath: '/TG Vault/三体' };
    const reference = computeEffectKey(base).key;

    assert.notEqual(computeEffectKey({ ...base, accountId: OTHER_ACCOUNT_ID }).key, reference);
    assert.notEqual(computeEffectKey({ ...base, targetPath: '/TG Vault/三体2' }).key, reference);
    assert.notEqual(computeEffectKey({ ...base, provider: 'baidu' }).key, reference);
    const share = computeEffectKey({
        kind: 'share', provider: 'quark', accountId: ACCOUNT_ID, objectRef: 'item-123', sharePurpose: 'public',
    });
    assert.notEqual(share.key, reference);
    assert.equal(share.parts.actionGroup, 'SHARE');
    assert.notEqual(share.key, computeEffectKey({
        kind: 'share', provider: 'quark', accountId: ACCOUNT_ID, objectRef: 'item-123', sharePurpose: 'private',
    }).key);
});

test('中转的每一跳因账号不同而拥有各自的效果键', () => {
    const relay = computeEffectKey({ kind: 'copy', provider: 'baidu', accountId: OTHER_ACCOUNT_ID, targetPath: '/TG Vault/三体' });
    const final = computeEffectKey({ kind: 'copy', provider: 'quark', accountId: ACCOUNT_ID, targetPath: '/TG Vault/三体' });

    assert.notEqual(relay.key, final.key);
});

test('业务幂等键随清单、受众、期限与重建代次变化而在重试间保持稳定', () => {
    const base = {
        effectKey: computeEffectKey({ kind: 'copy', provider: 'quark', accountId: ACCOUNT_ID, targetPath: '/TG Vault/三体' }).key,
        action: 'COPY',
        manifestFingerprint: `sha256:${'a'.repeat(64)}`,
        targetContentVersion: `sha256:${'a'.repeat(64)}`,
        shareAudience: 'public',
        shareExpiresAt: '2026-12-31T00:00:00.000Z',
        authorizationScope: 'source:telegram-1',
        rebuildGeneration: 1,
    };
    const reference = computeOperationKey(base);

    assert.equal(reference.startsWith('sha256:'), true);
    assert.equal(computeOperationKey({ ...base }), reference);
    assert.notEqual(computeOperationKey({ ...base, manifestFingerprint: `sha256:${'b'.repeat(64)}` }), reference);
    assert.notEqual(computeOperationKey({ ...base, shareAudience: 'private' }), reference);
    assert.notEqual(computeOperationKey({ ...base, shareExpiresAt: '2027-01-31T00:00:00.000Z' }), reference);
    assert.notEqual(computeOperationKey({ ...base, rebuildGeneration: 2 }), reference);
    assert.notEqual(computeOperationKey({ ...base, authorizationScope: 'source:telegram-2' }), reference);
});

test('授权判定在证据齐全且策略放行时返回 allow', () => {
    const decision = evaluateExecution(baseContext(), 'COPY');

    assert.equal(decision.decision, 'allow');
    assert.equal(decision.allowsExternalWrite, true);
    assert.deepEqual(decision.reasonCodes, []);
    assert.deepEqual(decision.policyRevisionIds, [POLICY_ID]);
    assert.equal(decision.routeGeneration, 3);
    assert.equal(decision.checkedAt, NOW);
    assert.ok(decision.evidenceRefs.includes(`candidate:${CANDIDATE_ID}#4`));
});

test('授权判定的决定 ID 由输入摘要派生且相同输入稳定', () => {
    const first = evaluateExecution(baseContext(), 'COPY');
    const second = evaluateExecution(baseContext(), 'COPY');

    assert.equal(first.decisionId, second.decisionId);
    assert.equal(first.inputDigest, second.inputDigest);
    assert.notEqual(first.inputDigest, first.decisionId);
    const changed = evaluateExecution(baseContext({ provider: 'baidu' }), 'COPY');
    assert.notEqual(changed.decisionId, first.decisionId);
});

test('客户端提交的归属与权限声明永不参与放行', () => {
    const context = baseContext({
        policyRevisions: [],
        clientClaims: { owner: true, hasPermission: true, aiSuggestion: 'allow', permission: 'granted' },
    });
    const decision = evaluateExecution(context, 'COPY');

    assert.equal(decision.decision, 'review');
    assert.equal(decision.allowsExternalWrite, false);
    assert.ok(decision.reasonCodes.includes('POLICY_PERMISSION_MISSING'));
    const withoutClaims = baseContext({ policyRevisions: [] });
    assert.equal(decision.inputDigest, computeExecutionInputDigest(withoutClaims, 'COPY'));
});

test('授权判定把缺少证据与身份不明归入 review', () => {
    const notApproved = baseContext();
    notApproved.evidence = { ...notApproved.evidence, candidateApproved: false };
    const draft = evaluateExecution(notApproved, 'COPY');
    assert.equal(draft.decision, 'review');
    assert.ok(draft.reasonCodes.includes('CANDIDATE_NOT_APPROVED'));

    const anonymous = evaluateExecution(baseContext({ actor: null }), 'COPY');
    assert.equal(anonymous.decision, 'review');
    assert.ok(anonymous.reasonCodes.includes('IDENTITY_UNKNOWN'));

    const missingPolicy = evaluateExecution(baseContext({ policyRevisions: [] }), 'COPY');
    assert.equal(missingPolicy.decision, 'review');
    assert.ok(missingPolicy.reasonCodes.includes('POLICY_PERMISSION_MISSING'));
});

test('授权判定让明确拒绝优先于一切其他结果', () => {
    const deniedPolicy = baseContext({
        policyRevisions: [{ ...POLICY_REVISION, actions: { ...POLICY_REVISION.actions, copy: 'deny' } }],
    });
    const denied = evaluateExecution(deniedPolicy, 'COPY');
    assert.equal(denied.decision, 'deny');
    assert.ok(denied.reasonCodes.includes('POLICY_ACTION_DENIED'));

    const frozen = evaluateExecution(baseContext({ blocking: { frozen: true } }), 'COPY');
    assert.equal(frozen.decision, 'deny');
    assert.ok(frozen.reasonCodes.includes('FROZEN_BLOCKED'));

    const deniedAndWaiting = evaluateExecution(baseContext({
        policyRevisions: [{ ...POLICY_REVISION, actions: { ...POLICY_REVISION.actions, copy: 'deny' } }],
        blocking: { quotaExhausted: true, rateLimited: true },
    }), 'COPY');
    assert.equal(deniedAndWaiting.decision, 'deny');
});

test('授权判定把临时配额与限流归入 wait', () => {
    const quota = evaluateExecution(baseContext({ blocking: { quotaExhausted: true } }), 'COPY');
    assert.equal(quota.decision, 'wait');
    assert.ok(quota.reasonCodes.includes('QUOTA_EXHAUSTED'));

    const limited = evaluateExecution(baseContext({ blocking: { rateLimited: true } }), 'COPY');
    assert.equal(limited.decision, 'wait');
    assert.ok(limited.reasonCodes.includes('RATE_LIMITED'));

    const paused = evaluateExecution(baseContext({ blocking: { paused: true } }), 'COPY');
    assert.equal(paused.decision, 'wait');
    assert.ok(paused.reasonCodes.includes('EXECUTION_PAUSED'));
});

test('安全处置不因缺少发布许可、分享健康、预算或发布队列被拒绝', () => {
    const disposal = baseContext({
        policyRevisions: [],
        pilot: { enabled: true, maxFiles: 1, maxBytes: 1 },
        blocking: {
            quotaExhausted: true,
            rateLimited: true,
            paused: true,
            frozen: true,
            complaint: true,
            authorizationWithdrawn: true,
            manualTakedown: true,
        },
    });
    const decision = evaluateExecution(disposal, 'REVOKE_SHARE');

    assert.equal(decision.decision, 'allow');
    assert.equal(decision.allowsExternalWrite, true);
    assert.deepEqual(decision.policyRevisionIds, []);

    assert.equal(evaluateExecution(disposal, 'HIDE_SOURCE').decision, 'allow');
    assert.equal(evaluateExecution(disposal, 'UNPUBLISH').decision, 'allow');
});

test('安全处置在归属不明时进入 review 而不是拒绝', () => {
    const context = baseContext();
    context.evidence = { ...context.evidence, targetId: null };

    const decision = evaluateExecution(context, 'REVOKE_SHARE');

    assert.equal(decision.decision, 'review');
    assert.ok(decision.reasonCodes.includes('ATTRIBUTION_UNCLEAR'));
});

test('跨账号范围的执行路径被明确拒绝', () => {
    const context = baseContext({ allowedTargetRoots: ['/其他目录'] });

    const decision = evaluateExecution(context, 'COPY');

    assert.equal(decision.decision, 'deny');
    assert.ok(decision.reasonCodes.includes('TARGET_SCOPE_MISMATCH'));
});

test('授权判定结果有限期且过期后必须重算', () => {
    const decision = evaluateExecution(baseContext(), 'COPY');

    assert.equal(isDecisionExpired(decision, NOW), false);
    assert.equal(isDecisionExpired(decision, decision.validUntil), true);
    assert.equal(isDecisionExpired(decision, '2026-12-16T06:30:00.000Z'), true);
    assert.ok(Date.parse(decision.validUntil) > Date.parse(decision.checkedAt));
});

test('未知结果分类覆盖契约 §3 的故障窗口', () => {
    const beforeSending = classifyUnknownOutcome({ recordedState: 'reserved' });
    assert.equal(beforeSending.state, 'reserved');
    assert.equal(beforeSending.allowsResend, true);
    assert.equal(beforeSending.requiresReconciliation, false);

    const sending = classifyUnknownOutcome({ recordedState: 'sending', markedSending: true });
    assert.equal(sending.state, 'unknown');
    assert.equal(sending.requiresReconciliation, true);
    assert.equal(sending.allowsResend, false);

    const rejected = classifyUnknownOutcome({
        recordedState: 'sending', markedSending: true, providerRejected: true, nonExecutionProven: true, retryable: true,
    });
    assert.equal(rejected.state, 'failed');
    assert.equal(rejected.allowsResend, true);

    const finalFailure = classifyUnknownOutcome({
        recordedState: 'sending', markedSending: true, providerRejected: true, nonExecutionProven: true, retryable: false,
    });
    assert.equal(finalFailure.state, 'failed');
    assert.equal(finalFailure.allowsResend, false);

    const unproven = classifyUnknownOutcome({ recordedState: 'sending', markedSending: true, providerRejected: true });
    assert.equal(unproven.state, 'unknown');
    assert.equal(unproven.requiresReconciliation, true);
});

test('已确认操作只有在授权范围一致且回读有效时才可复用', () => {
    const existing = {
        state: 'confirmed' as const,
        authorizationScope: 'source:telegram-1',
        manifestFingerprint: `sha256:${'a'.repeat(64)}`,
        readbackValid: true,
        verifiedAt: NOW,
    };

    const reusable = canReuseConfirmedOperation(existing, {
        authorizationScope: 'source:telegram-1',
        manifestFingerprint: `sha256:${'a'.repeat(64)}`,
    });
    assert.equal(reusable.reusable, true);
    assert.equal(reusable.reasonCode, 'REUSABLE');

    const scopeMismatch = canReuseConfirmedOperation(existing, {
        authorizationScope: 'source:telegram-2',
        manifestFingerprint: `sha256:${'a'.repeat(64)}`,
    });
    assert.equal(scopeMismatch.reusable, false);
    assert.equal(scopeMismatch.reasonCode, 'AUTHORIZATION_SCOPE_MISMATCH');

    const manifestMismatch = canReuseConfirmedOperation(existing, {
        authorizationScope: 'source:telegram-1',
        manifestFingerprint: `sha256:${'b'.repeat(64)}`,
    });
    assert.equal(manifestMismatch.reusable, false);
    assert.equal(manifestMismatch.reasonCode, 'MANIFEST_MISMATCH');
    assert.equal(manifestMismatch.requiresSeparateVersionDirectory, true);

    const stale = canReuseConfirmedOperation({ ...existing, readbackValid: false }, {
        authorizationScope: 'source:telegram-1',
        manifestFingerprint: `sha256:${'a'.repeat(64)}`,
    });
    assert.equal(stale.reusable, false);
    assert.equal(stale.reasonCode, 'READBACK_STALE');

    const unconfirmed = canReuseConfirmedOperation({ ...existing, state: 'unknown' }, {
        authorizationScope: 'source:telegram-1',
        manifestFingerprint: `sha256:${'a'.repeat(64)}`,
    });
    assert.equal(unconfirmed.reusable, false);
    assert.equal(unconfirmed.reasonCode, 'OPERATION_NOT_CONFIRMED');
});

test('受限字段与分享链接不进入审计与回执', () => {
    const redacted = redactRestricted({
        shareUrl: 'https://pan.quark.cn/s/abc12345',
        extractionCode: '8f2k',
        providerTaskId: 'task-1',
        nested: { password: 'secret', link: 'https://pan.baidu.com/s/xyz98765' },
    }) as Record<string, unknown>;

    assert.equal(redacted.shareUrl, '[restricted]');
    assert.equal(redacted.extractionCode, '[restricted]');
    assert.equal(redacted.providerTaskId, 'task-1');
    const nested = redacted.nested as Record<string, unknown>;
    assert.equal(nested.password, '[restricted]');
    assert.equal(nested.link, '[restricted-share-link]');
});
