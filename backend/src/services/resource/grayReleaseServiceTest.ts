import assert from 'node:assert/strict';
import test from 'node:test';
import {
    decideGrayStage, grayRolloutBucket, grayScopeAncestors, grayScopeChain, minGrayStage,
    parseGrayScopeKey, selectGrayStage, type GrayCandidate,
} from './grayReleaseService.js';

const sourceId = '11111111-1111-4111-8111-111111111111';
const otherSourceId = '22222222-2222-4222-8222-222222222222';

function candidate(overrides: Partial<GrayCandidate> = {}): GrayCandidate {
    return {
        scopeKey: 'global',
        stage: 'full',
        rolloutPercent: 0,
        allowList: [],
        denyList: [],
        ...overrides,
    };
}

test('作用域键解析拒绝非法格式并保留 site:default', () => {
    assert.deepEqual(parseGrayScopeKey('global'), { kind: 'global', scopeKey: 'global' });
    assert.deepEqual(parseGrayScopeKey('site:default'), { kind: 'site', scopeKey: 'site:default', siteKey: 'default' });
    assert.deepEqual(parseGrayScopeKey('site:site-a'), { kind: 'site', scopeKey: 'site:site-a', siteKey: 'site-a' });
    assert.deepEqual(parseGrayScopeKey(`source:${sourceId}`),
        { kind: 'source', scopeKey: `source:${sourceId}`, sourceId });
    assert.throws(() => parseGrayScopeKey('site:'), { code: 'INVALID_INPUT' });
    assert.throws(() => parseGrayScopeKey('site:Bad'), { code: 'INVALID_INPUT' });
    assert.throws(() => parseGrayScopeKey('source:not-a-uuid'), { code: 'INVALID_INPUT' });
    assert.throws(() => parseGrayScopeKey('unknown'), { code: 'INVALID_INPUT' });
});

test('作用域继承链由近及远，来源作用域经过站点再到全局', () => {
    const source = parseGrayScopeKey(`source:${sourceId}`);
    assert.deepEqual(grayScopeAncestors(source, 'default'), ['site:default', 'global']);
    assert.deepEqual(grayScopeChain(source, 'default'), ['site:default', 'global', `source:${sourceId}`]);
    assert.deepEqual(grayScopeAncestors(parseGrayScopeKey('site:site-a'), 'default'), ['global']);
    assert.deepEqual(grayScopeAncestors(parseGrayScopeKey('global'), 'default'), []);
});

test('limited 档的百分比分桶是确定性的且分布均匀', () => {
    const first = grayRolloutBucket('global', 'copy', sourceId);
    for (let index = 0; index < 5; index += 1) {
        assert.equal(grayRolloutBucket('global', 'copy', sourceId), first);
    }
    const buckets = new Map<number, number>();
    const samples = 2000;
    for (let index = 0; index < samples; index += 1) {
        const id = `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`;
        const bucket = grayRolloutBucket('global', 'copy', id);
        buckets.set(bucket, (buckets.get(bucket) || 0) + 1);
    }
    assert.equal(buckets.size, 100);
    const counts = [...buckets.values()];
    assert.ok(Math.min(...counts) >= 3, `最小分桶计数过低：${Math.min(...counts)}`);
    assert.ok(Math.max(...counts) <= 35, `最大分桶计数过高：${Math.max(...counts)}`);
});

test('四档语义：off 拒绝、shadow 只读建议、limited 按比例、full 放行', () => {
    const base = { scopeKey: 'global', action: 'copy', targetId: sourceId, newSource: false };
    assert.deepEqual(decideGrayStage({ ...base, stage: 'off', rolloutPercent: 0, allowList: [], denyList: [] }),
        { decision: 'deny', reason: 'GRAY_STAGE_OFF', bucket: null });
    assert.deepEqual(decideGrayStage({ ...base, stage: 'shadow', rolloutPercent: 0, allowList: [], denyList: [] }),
        { decision: 'review', reason: 'GRAY_STAGE_SHADOW', bucket: null });
    assert.deepEqual(decideGrayStage({ ...base, stage: 'full', rolloutPercent: 0, allowList: [], denyList: [] }),
        { decision: 'allow', reason: 'GRAY_STAGE_FULL', bucket: null });

    const limited = decideGrayStage({ ...base, stage: 'limited', rolloutPercent: 100, allowList: [], denyList: [] });
    assert.equal(limited.decision, 'allow');
    assert.equal(limited.reason, 'GRAY_STAGE_LIMITED');
    assert.equal(typeof limited.bucket, 'number');
    const excluded = decideGrayStage({ ...base, stage: 'limited', rolloutPercent: 0, allowList: [], denyList: [] });
    assert.equal(excluded.decision, 'review');
    assert.equal(excluded.reason, 'GRAY_ROLLOUT_EXCLUDED');
    assert.equal(typeof excluded.bucket, 'number');

    const missingTarget = decideGrayStage({ ...base, targetId: null, stage: 'limited', rolloutPercent: 50, allowList: [], denyList: [] });
    assert.deepEqual(missingTarget, { decision: 'review', reason: 'GRAY_TARGET_MISSING', bucket: null });
});

test('黑名单优先于白名单与百分比', () => {
    const denied = decideGrayStage({
        scopeKey: 'global', action: 'copy', targetId: sourceId, newSource: false,
        stage: 'limited', rolloutPercent: 100, allowList: [sourceId], denyList: [sourceId],
    });
    assert.deepEqual(denied, { decision: 'deny', reason: 'GRAY_DENY_LIST', bucket: null });
    const allowed = decideGrayStage({
        scopeKey: 'global', action: 'copy', targetId: sourceId, newSource: false,
        stage: 'limited', rolloutPercent: 0, allowList: [sourceId], denyList: [],
    });
    assert.deepEqual(allowed, { decision: 'allow', reason: 'GRAY_ALLOW_LIST', bucket: null });
    const fullDenied = decideGrayStage({
        scopeKey: 'global', action: 'copy', targetId: sourceId, newSource: false,
        stage: 'full', rolloutPercent: 0, allowList: [], denyList: [sourceId],
    });
    assert.deepEqual(fullDenied, { decision: 'deny', reason: 'GRAY_DENY_LIST', bucket: null });
});

test('新来源不继承全局许可：没有自己的灰度记录时上限压到 shadow', () => {
    const selection = selectGrayStage({
        scopeKind: 'source', own: null, ancestors: [candidate({ stage: 'full' })], cap: 'full',
    });
    assert.equal(selection.newSource, true);
    assert.equal(selection.inherited, true);
    assert.equal(selection.stage, 'shadow');
    const decision = decideGrayStage({
        scopeKey: `source:${sourceId}`, action: 'copy', targetId: sourceId, newSource: selection.newSource,
        stage: selection.stage, rolloutPercent: selection.record?.rolloutPercent ?? 0,
        allowList: selection.record?.allowList ?? [], denyList: selection.record?.denyList ?? [],
    });
    assert.deepEqual(decision, { decision: 'review', reason: 'NEW_SOURCE_NOT_INHERITED', bucket: null });
});

test('来源作用域有显式灰度记录时才可能获得 full', () => {
    const selection = selectGrayStage({
        scopeKind: 'source', own: candidate({ scopeKey: `source:${sourceId}`, stage: 'full' }),
        ancestors: [candidate({ stage: 'off' })], cap: 'full',
    });
    assert.equal(selection.newSource, false);
    assert.equal(selection.inherited, false);
    assert.equal(selection.stage, 'full');
    const decision = decideGrayStage({
        scopeKey: `source:${sourceId}`, action: 'copy', targetId: sourceId, newSource: false,
        stage: selection.stage, rolloutPercent: 0, allowList: [], denyList: [],
    });
    assert.deepEqual(decision, { decision: 'allow', reason: 'GRAY_STAGE_FULL', bucket: null });
});

test('没有任何分档记录时判为关闭，闸门上限只会收紧档位', () => {
    const empty = selectGrayStage({ scopeKind: 'global', own: null, ancestors: [], cap: 'full' });
    assert.equal(empty.stage, 'off');
    assert.equal(empty.source, 'none');
    assert.equal(minGrayStage('full', 'shadow'), 'shadow');
    assert.equal(minGrayStage('limited', 'limited'), 'limited');
    const capped = selectGrayStage({
        scopeKind: 'source', own: candidate({ scopeKey: `source:${sourceId}`, stage: 'full' }), ancestors: [], cap: 'shadow',
    });
    assert.equal(capped.stage, 'shadow');
    const limitedCap = selectGrayStage({
        scopeKind: 'source', own: candidate({ scopeKey: `source:${sourceId}`, stage: 'full' }), ancestors: [], cap: 'limited',
    });
    assert.equal(limitedCap.stage, 'limited');
    assert.equal(limitedCap.record?.rolloutPercent, 0);
});

test('白名单与黑名单互斥时判定以黑名单为准', () => {
    const denied = decideGrayStage({
        scopeKey: 'global', action: 'redistribute', targetId: otherSourceId, newSource: false,
        stage: 'full', rolloutPercent: 0, allowList: [otherSourceId], denyList: [otherSourceId],
    });
    assert.equal(denied.decision, 'deny');
    assert.equal(denied.reason, 'GRAY_DENY_LIST');
});
