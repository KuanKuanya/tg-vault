import assert from 'node:assert/strict';
import test from 'node:test';
import { mapPanError, PanError, requireConfirmationId } from './panErrors.js';

const requestId = 'request-1';

test('HTTP failures map to stable codes with only transient errors retryable', () => {
    for (const [httpStatus, code, retryable] of [
        [400, 'PROVIDER_REJECTED', false],
        [401, 'AUTH_EXPIRED', false],
        [403, 'ACCESS_DENIED', false],
        [404, 'SOURCE_NOT_FOUND', false],
        [408, 'NETWORK_TIMEOUT', true],
        [409, 'CONFLICT', false],
        [429, 'RATE_LIMITED', true],
        [503, 'PROVIDER_UNAVAILABLE', true],
        [504, 'NETWORK_TIMEOUT', true],
    ] as const) {
        const error = mapPanError({ requestId, httpStatus, retryAfterMs: 500 });
        assert.ok(error instanceof PanError);
        assert.equal(error.requestId, requestId);
        assert.equal(error.code, code);
        assert.equal(error.retryable, retryable);
        assert.equal(error.retryAfterMs, retryable ? 500 : null);
    }
    assert.equal(mapPanError({ requestId, httpStatus: 404, resource: 'target' }).code, 'TARGET_NOT_FOUND');
});

test('explicit provider codes override HTTP status without exposing arbitrary response text', () => {
    const providerCodes = new Map([['FAKE_QUOTA', 'QUOTA_EXCEEDED']] as const);
    const input = { requestId, httpStatus: 200, providerCodes };
    const quota = mapPanError({ ...input, providerCode: 'FAKE_QUOTA' });
    assert.equal(quota.code, 'QUOTA_EXCEEDED');
    assert.equal(quota.providerCode, 'FAKE_QUOTA');
    assert.equal(quota.retryable, false);
    const unknown = mapPanError({ ...input, providerCode: 'unrecognized' });
    assert.equal(unknown.code, 'PROVIDER_REJECTED');
    assert.equal(unknown.providerCode, null);
    const error = new PanError('PROVIDER_REJECTED', requestId, { providerCode: 'Cookie: test=value' });
    assert.equal(error.providerCode, null);
    assert.equal(error.message, unknown.message);
    assert.doesNotMatch(error.message, /Cookie|unrecognized/);
});

test('ambiguous writes never retry even with an otherwise transient provider failure', () => {
    const error = mapPanError({
        requestId, httpStatus: 504, ambiguousWrite: true, retryAfterMs: 500,
        providerCode: 'FAKE_BUSY', providerCodes: new Map([['FAKE_BUSY', 'RATE_LIMITED']]),
    });
    assert.equal(error.code, 'UNKNOWN_REMOTE_STATE');
    assert.equal(error.retryable, false);
    assert.equal(error.retryAfterMs, null);
});

test('invalid retry delays are discarded', () => {
    for (const retryAfterMs of [-1, 2.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
        assert.equal(new PanError('RATE_LIMITED', requestId, { retryAfterMs }).retryAfterMs, null);
    }
});

test('missing confirmation IDs are not successful or retryable', () => {
    for (const id of [null, undefined, '', '  \t']) {
        assert.throws(() => requireConfirmationId(id, requestId), {
            name: 'PanError', code: 'MISSING_CONFIRMATION_ID', requestId, retryable: false,
        });
    }
    assert.equal(requireConfirmationId(' id-1 ', requestId), 'id-1');
});
