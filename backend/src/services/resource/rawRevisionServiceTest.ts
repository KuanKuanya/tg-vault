import assert from 'node:assert/strict';
import test from 'node:test';
import {
    buildParseIdempotencyKey,
    canonicalizeJson,
    computeObservationDigest,
    decideRevisionOutcome,
    hashRawContent,
    normalizeSourceOrder,
    type RawContentInput,
} from './rawRevisionService.js';

const content: RawContentInput = {
    contentType: 'message',
    title: '课程标题',
    body: '第一行\r\n第二行',
    payload: { tags: ['a', 'b'], nested: { b: 1, a: 2 } },
    mediaRefs: [{ key: 'm1', index: 0 }],
};

test('canonical json sorts object keys, normalizes newlines and keeps array order', () => {
    assert.equal(canonicalizeJson({ b: 1, a: 2 }), '{"a":2,"b":1}');
    assert.equal(canonicalizeJson({ b: 1, a: 2 }), canonicalizeJson({ a: 2, b: 1 }));
    assert.equal(canonicalizeJson('a\r\nb\rc'), '"a\\nb\\nc"');
    assert.equal(canonicalizeJson({ x: 'a\r\nb' }), '{"x":"a\\nb"}');
    assert.equal(canonicalizeJson([3, 1, 2]), '[3,1,2]');
    assert.equal(canonicalizeJson({ a: undefined, b: 1 }), '{"b":1}');
    assert.equal(canonicalizeJson([1, undefined, 2]), '[1,2]');
});

test('identical content hashes identically and a different body changes the hash', () => {
    const first = hashRawContent(content);
    assert.match(first, /^sha256:[0-9a-f]{64}$/);
    assert.equal(first, hashRawContent({ ...content }));
    // 换行差异与对象键顺序差异不改变内容摘要。
    assert.equal(first, hashRawContent({
        ...content,
        body: '第一行\n第二行',
        payload: { nested: { a: 2, b: 1 }, tags: ['a', 'b'] },
    }));
    assert.notEqual(first, hashRawContent({ ...content, body: '其他正文' }));
});

test('observation digest follows the restricted field and stays stable otherwise', () => {
    const base = { contentHash: hashRawContent(content), attachmentIdentity: { group: 'g1', members: ['m1', 'm2'] } };
    const first = computeObservationDigest({ ...base, restrictedFields: { accessCode: 'aa11' } });
    assert.equal(first.algorithm, 'obs-v1');
    assert.equal(first.keyVersion, 'plain');
    assert.match(first.digest, /^sha256:[0-9a-f]{64}$/);
    assert.equal(first.digest, computeObservationDigest({ ...base, restrictedFields: { accessCode: 'aa11' } }).digest);
    assert.notEqual(first.digest, computeObservationDigest({ ...base, restrictedFields: { accessCode: 'bb22' } }).digest);
    assert.notEqual(first.digest, computeObservationDigest({
        ...base,
        attachmentIdentity: { group: 'g1', members: ['m1', 'm3'] },
        restrictedFields: { accessCode: 'aa11' },
    }).digest);
    // 摘要中不得出现受限值明文。
    assert.equal(first.digest.includes('aa11'), false);
});

test('keyed observation digest differs from the plain digest and hides low entropy values', () => {
    const base = { contentHash: hashRawContent(content), restrictedFields: { accessCode: 'aa11' } };
    const plain = computeObservationDigest(base);
    const keyed = computeObservationDigest({ ...base, key: { key: 'server-secret', keyVersion: 'k1' } });
    assert.equal(keyed.algorithm, 'obs-v1-hmac');
    assert.equal(keyed.keyVersion, 'k1');
    assert.notEqual(plain.digest, keyed.digest);
    assert.equal(keyed.digest, computeObservationDigest({ ...base, key: { key: 'server-secret', keyVersion: 'k1' } }).digest);
    assert.notEqual(keyed.digest, computeObservationDigest({ ...base, key: { key: 'other-secret', keyVersion: 'k1' } }).digest);
    assert.equal(keyed.digest.includes('aa11'), false);
});

test('source order normalization rejects unusable values', () => {
    assert.deepEqual(normalizeSourceOrder({ sequence: 12 }), { kind: 'sequence', value: 12 });
    assert.deepEqual(normalizeSourceOrder({ editedAt: '2026-12-16T10:00:00.000Z' }),
        { kind: 'timestamp', value: Date.parse('2026-12-16T10:00:00.000Z') });
    assert.equal(normalizeSourceOrder(null), null);
    assert.equal(normalizeSourceOrder(undefined), null);
    assert.equal(normalizeSourceOrder('not-a-order'), null);
    assert.equal(normalizeSourceOrder({}), null);
});

test('revision decisions follow observation digest and source order rules', () => {
    const digest = computeObservationDigest({ contentHash: hashRawContent(content) }).digest;
    const changed = computeObservationDigest({ contentHash: hashRawContent({ ...content, body: '改过的正文' }) }).digest;
    assert.deepEqual(decideRevisionOutcome({
        observationDigest: digest, currentObservationDigest: digest,
        sourceOrder: { sequence: 2 }, currentSourceOrder: { sequence: 2 },
    }), { outcome: 'unchanged', reasonCode: 'UNCHANGED_OBSERVATION', shouldEnqueueParse: false });
    assert.deepEqual(decideRevisionOutcome({
        observationDigest: changed, currentObservationDigest: digest,
        sourceOrder: { sequence: 3 }, currentSourceOrder: { sequence: 2 },
    }), { outcome: 'new_revision', reasonCode: 'NEW_OBSERVATION', shouldEnqueueParse: true });
    // 更旧顺序只留历史，不提升为最新。
    assert.deepEqual(decideRevisionOutcome({
        observationDigest: changed, currentObservationDigest: digest,
        sourceOrder: { sequence: 1 }, currentSourceOrder: { sequence: 2 },
    }), { outcome: 'historical_only', reasonCode: 'SOURCE_ORDER_CONFLICT', shouldEnqueueParse: false });
    // 同序异内容进入冲突。
    assert.deepEqual(decideRevisionOutcome({
        observationDigest: changed, currentObservationDigest: digest,
        sourceOrder: { sequence: 2 }, currentSourceOrder: { sequence: 2 },
    }), { outcome: 'historical_only', reasonCode: 'SOURCE_ORDER_CONFLICT', shouldEnqueueParse: false });
    assert.deepEqual(decideRevisionOutcome({ observationDigest: digest }),
        { outcome: 'new_revision', reasonCode: 'FIRST_OBSERVATION', shouldEnqueueParse: true });
    // 经确认的更正创建新修订。
    assert.deepEqual(decideRevisionOutcome({
        observationDigest: changed, currentObservationDigest: digest,
        sourceOrder: { sequence: 1 }, currentSourceOrder: { sequence: 2 }, confirmedCorrection: true,
    }), { outcome: 'new_revision', reasonCode: 'CONFIRMED_CORRECTION', shouldEnqueueParse: true });
    // 无可比顺序的回填只做预览，不提升为最新。
    assert.deepEqual(decideRevisionOutcome({
        observationDigest: changed, currentObservationDigest: digest, requireComparableOrder: true,
    }), { outcome: 'historical_only', reasonCode: 'SOURCE_ORDER_UNAVAILABLE', shouldEnqueueParse: false });
});

test('A to A to B to A keeps three revisions over two content snapshots', () => {
    const hashA = hashRawContent(content);
    const hashB = hashRawContent({ ...content, body: '第二版正文' });
    const digestA = computeObservationDigest({ contentHash: hashA }).digest;
    const digestB = computeObservationDigest({ contentHash: hashB }).digest;
    let headDigest: string | null = null;
    let headOrder = 0;
    const decisions = [] as Array<{ outcome: string; reasonCode: string }>;
    for (const [digest, order] of [[digestA, 1], [digestA, 1], [digestB, 2], [digestA, 3]] as const) {
        const decision = decideRevisionOutcome({
            observationDigest: digest,
            currentObservationDigest: headDigest,
            sourceOrder: { sequence: order },
            currentSourceOrder: headDigest ? { sequence: headOrder } : null,
        });
        decisions.push({ outcome: decision.outcome, reasonCode: decision.reasonCode });
        if (decision.outcome === 'new_revision') {
            headDigest = digest;
            headOrder = order;
        }
    }
    assert.deepEqual(decisions.map(item => item.outcome), ['new_revision', 'unchanged', 'new_revision', 'new_revision']);
    assert.equal(new Set([hashA, hashB]).size, 2);
});

test('parse idempotency key is stable and covers every input field', () => {
    const base = {
        sourceId: '11111111-1111-4111-8111-111111111111',
        externalKey: 'telegram:-100123:456',
        revision: 2,
        parseGeneration: 1,
        parserVersion: 'telegram-resource-parser-v1',
    };
    const key = buildParseIdempotencyKey(base);
    assert.equal(key, buildParseIdempotencyKey({ ...base }));
    for (const change of [
        { sourceId: '22222222-2222-4222-8222-222222222222' },
        { externalKey: 'telegram:-100123:457' },
        { revision: 3 },
        { parseGeneration: 2 },
        { parserVersion: 'telegram-resource-parser-v2' },
    ]) {
        assert.notEqual(buildParseIdempotencyKey({ ...base, ...change }), key);
    }
    assert.throws(() => buildParseIdempotencyKey({ ...base, revision: 0 }), { code: 'INVALID_INPUT' });
    assert.throws(() => buildParseIdempotencyKey({ ...base, sourceId: 'not-a-uuid' }), { code: 'INVALID_INPUT' });
});
