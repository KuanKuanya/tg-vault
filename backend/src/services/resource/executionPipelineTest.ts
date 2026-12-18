import assert from 'node:assert/strict';
import test from 'node:test';
import { PanError } from '../pan/panErrors.js';
import type { ProviderFile, ShareHealth, VerificationResult } from '../pan/panProvider.js';
import {
    classifyUnknownOutcome,
    computeEffectKey,
    computeOperationKey,
    redactRestricted,
} from './distributionExecutionService.js';
import {
    digestObjectRefs,
    joinTargetFolder,
    verifyExternalWrite,
    type ReadOnlyPanProvider,
    type VerificationExpectation,
} from './executionPipeline.js';

/**
 * M2 执行流水线离线单元测试。
 *
 * 只覆盖不依赖数据库的部分：独立核验的结论判定、受限字段脱敏、效果键与业务幂等键的稳定性
 * （幂等重放的前提）、目标目录拼接与未知结果分类。
 */

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ACCOUNT_ID = '22222222-2222-4222-8222-222222222222';
const MANIFEST = `sha256:${'a'.repeat(64)}`;
const OTHER_MANIFEST = `sha256:${'b'.repeat(64)}`;

const request = {
    accountRef: ACCOUNT_ID,
    requestId: '33333333-3333-4333-8333-333333333333',
    signal: AbortSignal.timeout(5_000),
    timeoutMs: 5_000,
};

function providerFile(overrides: Partial<ProviderFile> = {}): ProviderFile {
    return {
        itemId: 'file-1',
        parentId: null,
        name: '三体.mp4',
        relativePath: '三体.mp4',
        isDirectory: false,
        sizeBytes: 1024,
        providerHash: 'a'.repeat(64),
        revision: '1',
        ...overrides,
    };
}

interface FakeOptions {
    files?: ProviderFile[];
    listError?: Error;
    verifyError?: Error;
    shareError?: Error;
    shareState?: ShareHealth['state'];
    shareId?: string;
}

function fakeProvider(options: FakeOptions = {}): ReadOnlyPanProvider & { listCalls: number; verifyCalls: number; shareCalls: number } {
    const state = {
        listCalls: 0,
        verifyCalls: 0,
        shareCalls: 0,
    };
    return {
        get listCalls() { return state.listCalls; },
        get verifyCalls() { return state.verifyCalls; },
        get shareCalls() { return state.shareCalls; },
        async listTargetFiles() {
            state.listCalls += 1;
            if (options.listError) throw options.listError;
            return options.files ?? [];
        },
        async verifyTarget(input): Promise<VerificationResult> {
            state.verifyCalls += 1;
            if (options.verifyError) throw options.verifyError;
            const found = (options.files ?? []).find(file => file.itemId === input.itemId);
            if (!found) throw new PanError('TARGET_NOT_FOUND', input.requestId);
            return { file: { ...found }, verifiedAt: new Date().toISOString() };
        },
        async checkShare(): Promise<ShareHealth> {
            state.shareCalls += 1;
            if (options.shareError) throw options.shareError;
            return {
                state: options.shareState ?? 'HEALTHY',
                receipt: {
                    shareId: options.shareId ?? 'share-1',
                    shareUrl: 'https://pan.baidu.com/s/secret-share',
                    extractionCode: 'a1b2',
                    revision: '1',
                },
            };
        },
    };
}

const expectation: VerificationExpectation = {
    name: '三体.mp4',
    sizeBytes: 1024,
    sha256: 'a'.repeat(64),
    itemId: 'file-1',
    targetFolder: '/TG Vault/三体',
};

test('独立核验：目录清单、名称、大小与哈希一致时判定为已核验', async () => {
    const provider = fakeProvider({ files: [providerFile()], shareId: 'share-1' });
    const result = await verifyExternalWrite({
        provider,
        request,
        targetFolder: '/TG Vault/三体',
        expected: [expectation],
        share: { shareId: 'share-1' },
    });
    assert.equal(result.state, 'verified');
    assert.equal(result.reasonCode, 'VERIFIED');
    assert.equal(result.summary.matchedFiles, 1);
    assert.equal(provider.listCalls, 1, '核验必须重新发起只读查询');
    assert.equal(provider.shareCalls, 1, '分享可用性必须单独回读');
});

test('独立核验：缺文件、大小不符、混入文件都判定为不一致', async () => {
    const missing = await verifyExternalWrite({
        provider: fakeProvider({ files: [] }),
        request,
        targetFolder: '/TG Vault/三体',
        expected: [expectation],
    });
    assert.equal(missing.state, 'mismatch');
    assert.deepEqual(missing.summary.missingFiles, ['三体.mp4']);

    const resized = await verifyExternalWrite({
        provider: fakeProvider({ files: [providerFile({ sizeBytes: 2048 })] }),
        request,
        targetFolder: '/TG Vault/三体',
        expected: [expectation],
    });
    assert.equal(resized.state, 'mismatch');
    assert.deepEqual(resized.summary.sizeMismatches, ['三体.mp4']);

    const mixed = await verifyExternalWrite({
        provider: fakeProvider({ files: [providerFile(), providerFile({ itemId: 'file-2', name: '别的.mp4' })] }),
        request,
        targetFolder: '/TG Vault/三体',
        expected: [expectation],
    });
    assert.equal(mixed.state, 'mismatch');
    assert.deepEqual(mixed.summary.unexpectedFiles, ['别的.mp4']);
});

test('独立核验：提供方无法证明时判定为不可核验，不得当作成功', async () => {
    const unavailable = await verifyExternalWrite({
        provider: fakeProvider({ listError: new Error('timeout') }),
        request,
        targetFolder: '/TG Vault/三体',
        expected: [expectation],
    });
    assert.equal(unavailable.state, 'unavailable');
    assert.equal(unavailable.reasonCode, 'VERIFICATION_UNAVAILABLE');

    const shareBroken = await verifyExternalWrite({
        provider: fakeProvider({ files: [providerFile()], shareState: 'EXPIRED' }),
        request,
        targetFolder: '/TG Vault/三体',
        expected: [expectation],
        share: { shareId: 'share-1' },
    });
    assert.equal(shareBroken.state, 'mismatch');
    assert.equal(shareBroken.reasonCode, 'SHARE_NOT_HEALTHY');
});

test('独立核验：核验摘要不含分享链接与提取码', async () => {
    const provider = fakeProvider({ files: [providerFile()], shareId: 'share-1' });
    const result = await verifyExternalWrite({
        provider,
        request,
        targetFolder: '/TG Vault/三体',
        expected: [expectation],
        share: { shareId: 'share-1' },
    });
    const serialized = JSON.stringify(result.summary);
    assert.ok(!serialized.includes('pan.baidu.com'), '核验摘要不得包含分享链接');
    assert.ok(!serialized.includes('a1b2'), '核验摘要不得包含提取码');
});

test('受限字段脱敏：分享链接与提取码不进入回执与审计', () => {
    const receipt = redactRestricted({
        shareId: 'share-1',
        shareUrl: 'https://pan.baidu.com/s/abc123',
        extractionCode: 'a1b2',
        provider: 'quark',
        nested: { share_link: 'https://pan.quark.cn/s/xyz' },
    }) as Record<string, unknown>;
    assert.equal(receipt.shareUrl, '[restricted]');
    assert.equal(receipt.extractionCode, '[restricted]');
    assert.equal((receipt.nested as Record<string, unknown>).share_link, '[restricted]');
    assert.equal(receipt.provider, 'quark');
    assert.ok(!JSON.stringify(receipt).includes('pan.baidu.com'));
});

test('幂等键：同一业务键稳定、不同清单必然不同', () => {
    const effect = computeEffectKey({ kind: 'copy', provider: 'quark', accountId: ACCOUNT_ID, targetPath: '/TG Vault/三体' });
    const same = computeEffectKey({ kind: 'copy', provider: 'quark', accountId: ACCOUNT_ID, targetPath: '/TG Vault//三体/' });
    assert.equal(same.key, effect.key, '规范化后相同的目标路径必须得到相同效果键');

    const other = computeEffectKey({ kind: 'copy', provider: 'quark', accountId: OTHER_ACCOUNT_ID, targetPath: '/TG Vault/三体' });
    assert.notEqual(other.key, effect.key, '不同账号不得共享效果键');

    const operation = computeOperationKey({ effectKey: effect.key, action: 'COPY', manifestFingerprint: MANIFEST });
    const replay = computeOperationKey({ effectKey: effect.key, action: 'COPY', manifestFingerprint: MANIFEST });
    assert.equal(replay, operation, '重放必须沿用同一业务键');
    const changed = computeOperationKey({ effectKey: effect.key, action: 'COPY', manifestFingerprint: OTHER_MANIFEST });
    assert.notEqual(changed, operation, '清单变化必须产生新的业务键');
});

test('分享效果键：已核验对象与用途决定键，且与对象顺序无关', () => {
    const first = digestObjectRefs(['b', 'a']);
    const second = digestObjectRefs(['a', 'b']);
    assert.equal(first, second, '对象顺序不得影响键');
    assert.notEqual(first, digestObjectRefs(['a']), '对象集合不同必须得到不同的键');
    const effect = computeEffectKey({
        kind: 'share', provider: 'quark', accountId: ACCOUNT_ID, objectRef: first, sharePurpose: 'distribution',
    });
    const other = computeEffectKey({
        kind: 'share', provider: 'quark', accountId: ACCOUNT_ID, objectRef: first, sharePurpose: 'publish',
    });
    assert.notEqual(effect.key, other.key, '不同分享用途必须得到不同的效果键');
});

test('目标目录拼接与分发 worker 的落盘规则一致', () => {
    assert.equal(joinTargetFolder('/TG Vault/三体', '三体.mp4'), '/TG Vault/三体');
    assert.equal(joinTargetFolder('/TG Vault/三体', 'extras/三体.mp4'), '/TG Vault/三体/extras');
    assert.equal(joinTargetFolder('/', 'extras/三体.mp4'), '/extras');
});

test('未知结果分类：已记 sending 一律未知且不得重发', () => {
    const unknown = classifyUnknownOutcome({ recordedState: 'sending', markedSending: true });
    assert.equal(unknown.state, 'unknown');
    assert.equal(unknown.requiresReconciliation, true);
    assert.equal(unknown.allowsResend, false);

    const rejected = classifyUnknownOutcome({
        recordedState: 'sending', markedSending: true, providerRejected: true, nonExecutionProven: true, retryable: true,
    });
    assert.equal(rejected.state, 'failed');
    assert.equal(rejected.reasonCode, 'PROVIDER_REJECTED_RETRYABLE');
    assert.equal(rejected.allowsResend, true);
});
