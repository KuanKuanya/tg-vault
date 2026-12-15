import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
    canPublish, selectTransferMode, transitionTarget, type DistributionTarget, type TargetEvent,
} from './distributionStateMachine.js';

const waiting: DistributionTarget = { state: 'WAITING' };
const transferring = transitionTarget(waiting, { type: 'START' });
const transferred = transitionTarget(transferring, { type: 'TRANSFERRED', itemIds: ['file'] });
const verifying = transitionTarget(transferred, { type: 'VERIFY' });
const creating = transitionTarget(verifying, { type: 'VERIFIED' });
const checking = transitionTarget(creating, { type: 'SHARE_CREATED', shareId: 'share' });
const ready = transitionTarget(checking, { type: 'HEALTHY' });
const timeout: TargetEvent = { type: 'FAILED', error: { code: 'NETWORK_TIMEOUT', retryable: true } };

test('both file verification and independent share health are required', () => {
    assert.deepEqual(ready, { state: 'READY', itemIds: ['file'], shareId: 'share' });
    for (const stage of [waiting, transferring, transferred, verifying, creating]) {
        assert.throws(() => transitionTarget(stage, { type: 'HEALTHY' }), /Invalid target transition/);
    }
    assert.throws(() => transitionTarget(transferred, { type: 'VERIFIED' }));
    assert.throws(() => transitionTarget(verifying, { type: 'SHARE_CREATED', shareId: 'share' }));
    assert.throws(() => transitionTarget(checking, { type: 'SHARE_CREATED', shareId: 'duplicate' }));
});

test('rate limiting resumes the original stage; hash mismatch stops the target', () => {
    for (const stage of [transferring, transferred, verifying, creating, checking]) {
        const limited = transitionTarget(stage, { type: 'FAILED', error: { code: 'RATE_LIMITED', retryable: true } });
        assert.equal(limited.state, 'FAILED_RETRYABLE');
        assert.deepEqual(transitionTarget(limited, { type: 'RETRY' }), stage);
    }
    const failed = transitionTarget(verifying, { type: 'FAILED', error: { code: 'HASH_MISMATCH', retryable: false } });
    assert.equal(failed.state, 'FAILED_FINAL');
    assert.throws(() => transitionTarget(failed, { type: 'RETRY' }));
});

test('unknown writes and missing IDs are fenced until reconciled', () => {
    const events: TargetEvent[] = [timeout, { type: 'SUBMITTED', providerTaskId: null },
        { type: 'TRANSFERRED', itemIds: [] }, { type: 'TRANSFERRED', itemIds: ['file', ' '] },
        { type: 'FAILED', error: { code: 'UNKNOWN_REMOTE_STATE', retryable: true } },
        { type: 'FAILED', error: { code: 'MISSING_CONFIRMATION_ID', retryable: false } }];
    for (const event of events) {
        const unknown = transitionTarget(transferring, event);
        assert.equal(unknown.state, 'UNKNOWN_REQUIRES_RECONCILIATION');
        assert.throws(() => transitionTarget(unknown, { type: 'RETRY' }));
        assert.throws(() => transitionTarget(unknown, { type: 'START' }));
        assert.throws(() => transitionTarget(unknown, { type: 'RECONCILED', result: { kind: 'SHARE', shareId: 'share' } }));
        assert.deepEqual(transitionTarget(unknown, { type: 'RECONCILED', result: { kind: 'FILES', itemIds: ['file'] } }), transferred);
        assert.deepEqual(transitionTarget(unknown, { type: 'RECONCILED', result: { kind: 'ABSENT' } }), transferring);
    }
});

test('a recovered provider task is polled, not submitted again', () => {
    const pending = transitionTarget(transferring, { type: 'SUBMITTED', providerTaskId: 'task' });
    const unknown = transitionTarget(transferring, timeout);
    const recovered = transitionTarget(unknown, { type: 'RECONCILED', result: { kind: 'TASK', providerTaskId: 'task' } });
    assert.deepEqual(recovered, pending);
    assert.throws(() => transitionTarget(recovered, { type: 'SUBMITTED', providerTaskId: 'duplicate' }));
    assert.deepEqual(transitionTarget(transitionTarget(recovered, timeout), { type: 'RETRY' }), pending);
});

test('lost share receipts require reconciliation, not another upload or share', () => {
    const unknown = transitionTarget(creating, timeout);
    assert.deepEqual(transitionTarget(creating, { type: 'SHARE_CREATED', shareId: ' ' }), unknown);
    assert.throws(() => transitionTarget(unknown, { type: 'RETRY' }));
    assert.throws(() => transitionTarget(unknown, { type: 'RECONCILED', result: { kind: 'FILES', itemIds: ['file'] } }));
    assert.deepEqual(transitionTarget(unknown, { type: 'RECONCILED', result: { kind: 'SHARE', shareId: 'share' } }), checking);
    assert.deepEqual(transitionTarget(transitionTarget(checking, timeout), { type: 'RETRY' }), checking);
    assert.deepEqual(transitionTarget(unknown, { type: 'RECONCILED', result: { kind: 'ABSENT' } }), creating);
});

test('one broken target does not invalidate its sibling; both policies require approval and rights', () => {
    const broken = transitionTarget(ready, { type: 'BROKEN' });
    const repair = transitionTarget(broken, { type: 'REPAIR' });
    assert.deepEqual(repair, creating);
    const replacement = transitionTarget(repair, { type: 'SHARE_CREATED', shareId: 'new' });
    const restored = transitionTarget(replacement, { type: 'HEALTHY' });
    for (const policy of ['ANY_READY', 'ALL_READY'] as const) {
        const options = { policy, approved: true, authorized: true };
        assert.equal(canPublish([], options), false);
        assert.equal(canPublish([broken, replacement], options), false);
        assert.equal(canPublish([ready, broken], options), policy === 'ANY_READY');
        assert.equal(canPublish([ready, restored], options), true);
        assert.equal(canPublish([ready, restored], { ...options, authorized: false }), false);
        assert.equal(canPublish([ready, restored], { ...options, approved: false }), false);
    }
});

test('remote copy requires original assets, same provider and explicit capability', () => {
    const input = { source: 'quark', target: 'quark', assetKind: 'ORIGINAL', processingEnabled: false, remoteCopy: true } as const;
    assert.equal(selectTransferMode(input), 'REMOTE_COPY');
    assert.equal(selectTransferMode({ ...input, target: 'baidu' }), 'STAGED_TRANSFER');
    assert.equal(selectTransferMode({ ...input, remoteCopy: false }), 'STAGED_TRANSFER');
    assert.equal(selectTransferMode({ ...input, assetKind: 'BRANDED' }), 'STAGED_TRANSFER');
    assert.equal(selectTransferMode({ ...input, assetKind: 'CLEANED', processingEnabled: true }), 'STAGED_TRANSFER');
    assert.throws(() => selectTransferMode({ ...input, processingEnabled: true }), /Processed assets required/);
});
