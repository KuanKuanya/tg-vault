import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { canPublish, transitionTarget, type DistributionTarget } from '../resource/distributionStateMachine.js';
import { FakePanProvider } from './fakePanProvider.js';
import { PanError } from './panErrors.js';
import { PAN_PROVIDERS, type PanProvider, type PanRequest, type UploadInput } from './panProvider.js';

const request: PanRequest = {
    accountRef: 'target', requestId: 'request-1', signal: new AbortController().signal, timeoutMs: 5000,
};
const bytes = Buffer.from('synthetic fixture');
const expected = {
    targetFolder: 'test', name: 'example.txt', sizeBytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
};
const upload: UploadInput = {
    ...request, ...expected, operationId: 'upload',
    async *readFrom(offset) { yield bytes.subarray(offset); },
};

async function source(provider: PanProvider) {
    const owner = { ...request, accountRef: 'source' };
    const { itemId } = await provider.uploadFile({ ...upload, ...owner });
    const receipt = await provider.createShare({ ...owner, itemIds: [itemId], operationId: 'seed', extractionCode: '1234' });
    const share = await provider.resolveShare({ ...request, shareUrl: receipt.shareUrl, extractionCode: '1234' });
    return { ...request, share, itemIds: [itemId], operationId: 'copy', targetFolder: expected.targetFolder };
}

for (const name of PAN_PROVIDERS) {
    test(`${name}: remote copy is idempotent, scoped and verified by target ID`, async () => {
        const provider = new FakePanProvider(name);
        const input = await source(provider);
        const [file] = await provider.listShareFiles(input);
        assert.equal(file.itemId, input.itemIds[0]);
        const [receipt, replay] = await Promise.all([provider.remoteTransfer(input), provider.remoteTransfer(input)]);
        assert.deepEqual(receipt, replay);
        assert.ok(receipt.providerTaskId);
        assert.deepEqual(receipt.itemIds, []);
        const status = await provider.getTransferStatus({ ...input, providerTaskId: receipt.providerTaskId });
        assert.equal(status.state, 'COMPLETED');
        const [itemId] = status.itemIds;
        assert.notEqual(itemId, file.itemId);
        const verify = { ...request, ...expected, itemId };
        const { file: target } = await provider.verifyTarget(verify);
        assert.deepEqual(await provider.listTargetFiles(verify), [target]);
        await assert.rejects(provider.verifyTarget({ ...verify, accountRef: 'other' }), { code: 'TARGET_NOT_FOUND' });
        await assert.rejects(provider.verifyTarget({ ...verify, sha256: 'bad' }), { code: 'HASH_MISMATCH' });
        await assert.rejects(provider.remoteTransfer({ ...input, targetFolder: 'other' }), { code: 'CONFLICT' });
        await assert.rejects(provider.getTransferStatus({ ...input, providerTaskId: 'other' }), { code: 'CONFLICT' });
    });

    test(`${name}: protected shares can expire or be revoked without deleting the target`, async () => {
        const provider = new FakePanProvider(name);
        const { itemId } = await provider.uploadFile(upload);
        const input = { ...request, operationId: 'share', itemIds: [itemId], extractionCode: '1234' };
        const receipt = await provider.createShare(input);
        const check = { ...request, shareId: receipt.shareId };
        const resolve = { ...request, shareUrl: receipt.shareUrl };
        await assert.rejects(provider.resolveShare(resolve), { code: 'ACCESS_DENIED' });
        const share = await provider.resolveShare({ ...resolve, extractionCode: '1234' });
        await assert.rejects(provider.listShareFiles({ ...request, accountRef: 'other', share }), { code: 'ACCESS_DENIED' });
        await assert.rejects(provider.revokeShare({ ...check, accountRef: 'other' }), { code: 'SHARE_INVALID' });
        assert.equal((await provider.checkShare(check)).state, 'HEALTHY');
        await provider.revokeShare(check);
        assert.equal((await provider.checkShare(check)).state, 'REVOKED');
        await assert.rejects(provider.downloadFile({ ...request, share, itemId }), { code: 'SHARE_INVALID' });
        const expired = await provider.createShare({ ...input, operationId: 'expired', expiresAt: new Date(0).toISOString() });
        assert.equal((await provider.checkShare({ ...request, shareId: expired.shareId })).state, 'EXPIRED');
        await provider.verifyTarget({ ...request, ...expected, itemId });
    });
}

test('interrupted multipart upload resumes from the last accepted byte and verifies the assembled bytes', async () => {
    const provider = new FakePanProvider('quark');
    const controller = new AbortController();
    await assert.rejects(provider.uploadFile({
        ...upload, signal: controller.signal,
        async *readFrom(offset) {
            assert.equal(offset, 0);
            yield bytes.subarray(0, 3);
            controller.abort();
            yield bytes.subarray(3);
        },
    }), { name: 'AbortError' });
    assert.deepEqual(await provider.listTargetFiles(upload), []);
    await assert.rejects(provider.uploadFile({ ...upload, name: 'different' }), { code: 'CONFLICT' });
    const receipt = await provider.uploadFile({
        ...upload,
        async *readFrom(offset) {
            assert.equal(offset, 3);
            yield bytes.subarray(offset, 7);
            yield bytes.subarray(7);
        },
    });
    assert.deepEqual(await provider.uploadFile(upload), receipt);
    await assert.rejects(provider.uploadFile({ ...upload, operationId: 'corrupt', sha256: 'bad' }), { code: 'HASH_MISMATCH' });
    assert.deepEqual((await provider.listTargetFiles(upload)).map(file => file.itemId), [receipt.itemId]);
});

test('concurrent uploads cannot append to the same operation; conflicting replays do not change the result', async () => {
    const provider = new FakePanProvider('baidu');
    const [first, second] = await Promise.allSettled([provider.uploadFile(upload), provider.uploadFile(upload)]);
    assert.equal(first.status, 'fulfilled');
    assert.equal(second.status, 'rejected');
    assert.equal(second.reason.code, 'CONFLICT');
    await assert.rejects(provider.uploadFile({ ...upload, name: 'other' }), { code: 'CONFLICT' });
    assert.deepEqual(await provider.uploadFile({ ...upload, requestId: 'next' }), first.value);
    assert.equal((await provider.listTargetFiles(upload)).length, 1);
});

test('a corrupt multipart upload is discarded before starting a clean attempt', async () => {
    const provider = new FakePanProvider('quark');
    await assert.rejects(provider.uploadFile({
        ...upload,
        async *readFrom() { yield Buffer.from('bad'); yield bytes; },
    }), { code: 'HASH_MISMATCH' });
    assert.deepEqual(await provider.listTargetFiles(upload), []);
    await provider.uploadFile({ ...upload, async *readFrom(offset) { assert.equal(offset, 0); yield bytes; } });
    assert.equal((await provider.listTargetFiles(upload)).length, 1);
});

test('uncertain writes are discoverable by operation ID without submitting a second write', async () => {
    const provider = new FakePanProvider('baidu');
    const input = await source(provider);
    provider.failNext('remoteTransfer', 'UNKNOWN_REMOTE_STATE');
    let target: DistributionTarget = transitionTarget({ state: 'WAITING' }, { type: 'START' });
    await assert.rejects(provider.remoteTransfer(input), error => {
        assert.ok(error instanceof PanError);
        target = transitionTarget(target, { type: 'FAILED', error });
        return error.code === 'UNKNOWN_REMOTE_STATE';
    });
    assert.throws(() => transitionTarget(target, { type: 'RETRY' }));
    const status = await provider.getTransferStatus(input);
    assert.equal(status.state, 'COMPLETED');
    target = transitionTarget(target, { type: 'RECONCILED', result: { kind: 'FILES', itemIds: status.itemIds } });
    target = transitionTarget(target, { type: 'VERIFY' });
    await provider.verifyTarget({ ...request, ...expected, itemId: status.itemIds[0] });
    target = transitionTarget(target, { type: 'VERIFIED' });
    const create = { ...request, operationId: 'share', itemIds: status.itemIds };
    provider.failNext('createShare', 'MISSING_CONFIRMATION_ID');
    await assert.rejects(provider.createShare(create), error => {
        assert.ok(error instanceof PanError);
        target = transitionTarget(target, { type: 'FAILED', error });
        return error.code === 'MISSING_CONFIRMATION_ID';
    });
    assert.throws(() => transitionTarget(target, { type: 'RETRY' }));
    const { receipt } = await provider.checkShare(create);
    target = transitionTarget(target, { type: 'RECONCILED', result: { kind: 'SHARE', shareId: receipt.shareId } });
    assert.equal((await provider.checkShare({ ...request, shareId: receipt.shareId })).state, 'HEALTHY');
    assert.equal(transitionTarget(target, { type: 'HEALTHY' }).state, 'READY');
    assert.deepEqual(await provider.createShare(create), receipt);
    assert.equal((await provider.listTargetFiles(input)).length, 1);
    await assert.rejects(provider.getTransferStatus({ ...input, operationId: 'missing' }), { code: 'UNKNOWN_REMOTE_STATE' });
});

test('Baidu completes while Quark is rate limited, then Quark resumes via staged transfer', async () => {
    const baidu = new FakePanProvider('baidu');
    const quark = new FakePanProvider('quark');
    const input = await source(baidu);
    await assert.rejects(quark.remoteTransfer(input), { code: 'SHARE_INVALID' });
    quark.failNext('uploadFile', 'RATE_LIMITED');
    const start = transitionTarget({ state: 'WAITING' }, { type: 'START' });
    const [copy, staged] = await Promise.allSettled([baidu.remoteTransfer(input), quark.uploadFile(upload)]);
    assert.equal(copy.status, 'fulfilled');
    assert.equal(staged.status, 'rejected');
    assert.ok(staged.reason instanceof PanError);
    assert.equal(staged.reason.retryAfterMs, 1000);
    const limited = transitionTarget(start, { type: 'FAILED', error: staged.reason });
    const pending = transitionTarget(start, { type: 'SUBMITTED', providerTaskId: copy.value.providerTaskId });
    const status = await baidu.getTransferStatus(input);
    assert.equal(status.state, 'COMPLETED');
    async function finish(provider: PanProvider, target: DistributionTarget, itemIds: string[]) {
        target = transitionTarget(target, { type: 'TRANSFERRED', itemIds });
        target = transitionTarget(target, { type: 'VERIFY' });
        await provider.verifyTarget({ ...request, ...expected, itemId: itemIds[0] });
        target = transitionTarget(target, { type: 'VERIFIED' });
        const { shareId } = await provider.createShare({ ...request, itemIds, operationId: 'publish' });
        target = transitionTarget(target, { type: 'SHARE_CREATED', shareId });
        assert.equal((await provider.checkShare({ ...request, shareId })).state, 'HEALTHY');
        return transitionTarget(target, { type: 'HEALTHY' });
    }
    const ready = await finish(baidu, pending, status.itemIds);
    const options = { approved: true, authorized: true };
    assert.ok(canPublish([ready, limited], { ...options, policy: 'ANY_READY' }));
    assert.ok(!canPublish([ready, limited], { ...options, policy: 'ALL_READY' }));
    const download = await baidu.downloadFile({ ...input, itemId: input.itemIds[0] });
    const retry = transitionTarget(limited, { type: 'RETRY' });
    const { itemId } = await quark.uploadFile({ ...upload, readFrom: () => download.content });
    const other = await finish(quark, retry, [itemId]);
    assert.ok(canPublish([ready, other], { ...options, policy: 'ALL_READY' }));
});

test('timeout and authentication failure do not create a target; lost upload confirmation does', async () => {
    const provider = new FakePanProvider('quark');
    for (const code of ['NETWORK_TIMEOUT', 'AUTH_EXPIRED'] as const) {
        provider.failNext('uploadFile', code);
        await assert.rejects(provider.uploadFile(upload), { code, retryable: code === 'NETWORK_TIMEOUT' });
    }
    assert.deepEqual(await provider.listTargetFiles(upload), []);
    provider.failNext('uploadFile', 'UNKNOWN_REMOTE_STATE');
    await assert.rejects(provider.uploadFile(upload), { code: 'UNKNOWN_REMOTE_STATE', retryable: false });
    const status = await provider.getTransferStatus(upload);
    assert.equal(status.state, 'COMPLETED');
    assert.deepEqual((await provider.listTargetFiles(upload)).map(file => file.itemId), status.itemIds);
});
