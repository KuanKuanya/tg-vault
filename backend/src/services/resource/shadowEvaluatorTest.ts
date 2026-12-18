import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSnapshot, canAnalyzeLocal, evaluateShadow, validatePolicy, type AutomationPolicy } from './shadowEvaluator.js';

const now = '2026-12-16T12:00:00.000Z';

function policy(overrides: Partial<AutomationPolicy> = {}): AutomationPolicy {
    return {
        scope: { siteKey: 'default', resourceTypes: ['课程'], validFrom: '2026-12-01T00:00:00.000Z', validUntil: '2027-01-01T00:00:00.000Z' },
        actions: { analyzeLocal: 'allow', copy: 'allow' },
        rightsEvidence: {
            ref: '12345678-1234-4123-8123-123456789abc', actions: ['analyzeLocal', 'copy'],
            validFrom: '2026-12-01T00:00:00.000Z', validUntil: '2027-01-01T00:00:00.000Z',
        },
        ...overrides,
    };
}

function input(sources: unknown = [{ type: 'quark', url: 'https://pan.quark.cn/s/privateShare?pwd=secret', extractionCode: 'secret' }]) {
    return {
        resourceType: '课程', title: '私密课程名称', description: null,
        body: '原始正文含提取码 secret 与 Telegram 用户 @private-user', sources,
    };
}

test('stores only redacted metadata for local rule evaluation', () => {
    const snapshot = buildSnapshot(policy(), now, input());
    assert.deepEqual(snapshot, {
        analyzed: true, resourceType: '课程', titlePresent: true, descriptionPresent: false,
        providers: ['quark'], linkCount: 1, shareCodeConflict: false,
        fieldSources: ['candidate.resourceType', 'candidate.title', 'candidate.description', 'candidate.sources'],
    });
    assert.equal(JSON.stringify(snapshot).includes('privateShare'), false);
    assert.equal(JSON.stringify(snapshot).includes('secret'), false);
    assert.equal(JSON.stringify(snapshot).includes('私密课程'), false);
    assert.equal(JSON.stringify(snapshot).includes('private-user'), false);
});

test('missing policy or local-analysis authorization withholds source fields', () => {
    const missing = buildSnapshot(null, now, input());
    assert.deepEqual(missing, { analyzed: false, reason: 'POLICY_MISSING' });
    assert.deepEqual(evaluateShadow(null, now, missing).actionResults.analyzeLocal,
        { decision: 'review', reasons: ['POLICY_MISSING'] });
    const denied = policy({ actions: { analyzeLocal: 'deny', copy: 'allow' } });
    assert.deepEqual(buildSnapshot(denied, now, input()), { analyzed: false, reason: 'ACTION_DENIED' });
});

test('closed intervals, missing actions, missing evidence, and explicit denial fail closed', () => {
    assert.equal(canAnalyzeLocal(policy(), '2027-01-01T00:00:00.000Z', '课程'), false);
    const snapshot = buildSnapshot(policy(), now, input());
    const noCopy = evaluateShadow(policy({ actions: { analyzeLocal: 'allow' } }), now, snapshot);
    assert.deepEqual(noCopy.actionResults.copy, { decision: 'review', reasons: ['ACTION_UNSET'] });
    const noEvidence = policy({ rightsEvidence: null });
    assert.deepEqual(evaluateShadow(noEvidence, now, buildSnapshot(noEvidence, now, input())).actionResults.analyzeLocal,
        { decision: 'review', reasons: ['EVIDENCE_MISSING'] });
    const explicitDeny = policy({ actions: { analyzeLocal: 'allow', copy: 'deny' } });
    assert.equal(evaluateShadow(explicitDeny, now, buildSnapshot(explicitDeny, now, input())).summary, 'blocked');
});

test('unsupported sharing paths and conflicting codes block copy safely', () => {
    const unsupported = buildSnapshot(policy(), now, input([{ type: 'other', url: 'https://example.invalid/s/private' }]));
    assert.equal(unsupported.analyzed, true);
    const unsupportedResult = evaluateShadow(policy(), now, unsupported);
    assert.deepEqual(unsupportedResult.actionResults.copy, { decision: 'deny', reasons: ['OUT_OF_SCOPE'] });
    const conflict = buildSnapshot(policy(), now, input([
        { type: 'quark', url: 'https://pan.quark.cn/s/privateShare?pwd=first', extractionCode: 'first' },
        { type: 'quark', url: 'https://pan.quark.cn/s/privateShare', extractionCode: 'second' },
    ]));
    assert.equal(conflict.analyzed && conflict.shareCodeConflict, true);
    const result = evaluateShadow(policy(), now, conflict);
    assert.deepEqual(result.actionResults.copy, { decision: 'review', reasons: ['SHARE_CODE_CONFLICT'] });
    assert.equal(JSON.stringify(result).includes('privateShare'), false);
    assert.equal(JSON.stringify(result).includes('first'), false);
    assert.equal(JSON.stringify(result).includes('second'), false);
    const nonShare = buildSnapshot(policy(), now, input([{ type: 'quark', url: 'https://pan.quark.cn/share/init?surl=private' }]));
    assert.deepEqual(evaluateShadow(policy(), now, nonShare).actionResults.copy, { decision: 'deny', reasons: ['OUT_OF_SCOPE'] });
    assert.deepEqual(buildSnapshot(policy(), now, { ...input(), resourceType: 'generic' }), { analyzed: false, reason: 'OUT_OF_SCOPE' });
});

test('reason and summary ordering is deterministic and optional description is informational', () => {
    const result = evaluateShadow(policy(), now, buildSnapshot(policy(), now, input()));
    assert.equal(result.summary, 'eligible_for_next_gate');
    assert.equal(result.actionResults.analyzeLocal.decision, 'allow');
    assert.deepEqual(result.actionResults.sendToModel, { decision: 'not_applicable', reasons: [] });
    assert.ok(result.evidence.some(item => item.field === 'description' && item.value === 'DESCRIPTION_MISSING'));
});

test('policy validation rejects unknown fields and malformed scope or evidence', () => {
    assert.deepEqual(validatePolicy(policy()), policy());
    assert.throws(() => validatePolicy({ ...policy(), unexpected: true }), { code: 'INVALID_INPUT' });
    assert.throws(() => validatePolicy(policy({ scope: { ...policy().scope, resourceTypes: ['课程', '课程'] } })),
        { code: 'INVALID_INPUT' });
    const badEvidence = policy();
    assert.throws(() => validatePolicy({ ...badEvidence, rightsEvidence: {
        ...badEvidence.rightsEvidence!, unexpected: 'secret',
    } }), { code: 'INVALID_INPUT' });
});

test('多站点：策略站点与请求站点不一致时判为 OUT_OF_SCOPE', () => {
    const multiSite = policy({ scope: { ...policy().scope, siteKey: 'site-a' } });
    assert.deepEqual(buildSnapshot(multiSite, now, { ...input(), siteKey: 'site-b' }),
        { analyzed: false, reason: 'OUT_OF_SCOPE' });
    const blocked = evaluateShadow(multiSite, now, buildSnapshot(multiSite, now, { ...input(), siteKey: 'site-b' }), 'site-b');
    assert.deepEqual(blocked.actionResults.analyzeLocal, { decision: 'deny', reasons: ['OUT_OF_SCOPE'] });
    assert.equal(blocked.summary, 'blocked');
    assert.equal(canAnalyzeLocal(multiSite, now, '课程', 'site-b'), false);
});

test('多站点：策略站点与请求站点一致时正常放行', () => {
    const multiSite = policy({ scope: { ...policy().scope, siteKey: 'site-a' } });
    const snapshot = buildSnapshot(multiSite, now, { ...input(), siteKey: 'site-a' });
    assert.equal(snapshot.analyzed, true);
    const result = evaluateShadow(multiSite, now, snapshot, 'site-a');
    assert.equal(result.summary, 'eligible_for_next_gate');
    assert.equal(result.actionResults.analyzeLocal.decision, 'allow');
    assert.equal(result.actionResults.copy.decision, 'allow');
    assert.equal(canAnalyzeLocal(multiSite, now, '课程', 'site-a'), true);
});

test('策略校验接受合法站点键并拒绝非法站点键', () => {
    const scoped = policy({ scope: { ...policy().scope, siteKey: 'site-a' } });
    assert.deepEqual(validatePolicy(scoped), scoped);
    assert.throws(() => validatePolicy(policy({ scope: { ...policy().scope, siteKey: '' } })), { code: 'INVALID_INPUT' });
    assert.throws(() => validatePolicy(policy({ scope: { ...policy().scope, siteKey: 'Site-A' } })), { code: 'INVALID_INPUT' });
    assert.throws(() => validatePolicy(policy({ scope: { ...policy().scope, siteKey: 'site a' } })), { code: 'INVALID_INPUT' });
    assert.throws(() => validatePolicy(policy({ scope: { ...policy().scope, siteKey: 'site:a' } })), { code: 'INVALID_INPUT' });
});
