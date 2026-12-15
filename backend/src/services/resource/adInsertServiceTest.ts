import assert from 'node:assert/strict';
import test from 'node:test';
import {
    createSeededRandom, planAdInsertion, type InsertionAsset, type PlanAdInsertionInput,
} from './adInsertService.js';

const file = (assetId: string, relativePath: string, role: InsertionAsset['role'] = 'FILE'): InsertionAsset => ({
    assetId, relativePath, role, sizeBytes: 10, sha256: 'a'.repeat(64),
});

const defaults: PlanAdInsertionInput = {
    files: [file('existing-root', 'film.mkv'), file('nested', 'season-1/episode.mkv'), file('deep', 'season-1/extras/readme.txt')],
    adAssets: [file('ad-1', 'notice.txt', 'AD_INSERT'), file('ad-2', 'cover.png', 'AD_INSERT')],
    targetDirectory: '', maxDepth: 3, selection: 'ALL', conflictPolicy: 'SKIP',
};

test('ALL selection plans registered ads in the root and eligible nested directories', () => {
    const plan = planAdInsertion(defaults);
    assert.deepEqual(plan.additions.map(item => item.relativePath), [
        'cover.png', 'notice.txt', 'season-1/cover.png', 'season-1/notice.txt',
        'season-1/extras/cover.png', 'season-1/extras/notice.txt',
    ]);
    assert.deepEqual(plan.additions.map(item => item.sourceAssetId), ['ad-2', 'ad-1', 'ad-2', 'ad-1', 'ad-2', 'ad-1']);
    assert.ok(plan.additions.every(item => item.conflictResult === 'NONE'));
    assert.deepEqual(plan.skipped, []);
    assert.deepEqual(plan.replacedAssetIds, []);
});

test('maximum depth and directory keywords filter destination folders', () => {
    const plan = planAdInsertion({
        ...defaults, maxDepth: 1, directoryKeywords: ['SEASON'], targetDirectory: 'library',
        files: [file('root', 'library/root.mkv'), file('season', 'library/Season-1/a.mkv'), file('deep', 'library/Season-1/extras/b.mkv')],
    });
    assert.deepEqual(plan.additions.map(item => item.relativePath), [
        'library/Season-1/cover.png', 'library/Season-1/notice.txt',
    ]);
});

test('SKIP, RENAME and REPLACE produce explicit decisions without changing input assets', () => {
    const input = {
        ...defaults,
        files: [file('original-ad', 'notice.txt'), file('original-movie', 'film.mkv')],
        adAssets: [file('new-ad', 'notice.txt', 'AD_INSERT')],
    };
    const skip = planAdInsertion({ ...input, conflictPolicy: 'SKIP' });
    assert.deepEqual(skip.skipped, [{ sourceAssetId: 'new-ad', relativePath: 'notice.txt', conflictResult: 'SKIPPED' }]);
    assert.deepEqual(skip.additions, []);
    const rename = planAdInsertion({ ...input, conflictPolicy: 'RENAME' });
    assert.deepEqual(rename.additions, [{ sourceAssetId: 'new-ad', relativePath: 'notice (2).txt', conflictResult: 'RENAMED' }]);
    const replace = planAdInsertion({ ...input, conflictPolicy: 'REPLACE' });
    assert.deepEqual(replace.additions, [{
        sourceAssetId: 'new-ad', relativePath: 'notice.txt', conflictResult: 'REPLACED', replacedAssetId: 'original-ad',
    }]);
    assert.deepEqual(replace.replacedAssetIds, ['original-ad']);
    assert.equal(input.files[0].assetId, 'original-ad');
    assert.equal(input.files[0].relativePath, 'notice.txt');
});

test('random selection is stable by seed and supports an injected random source', () => {
    const input = { ...defaults, selection: 'RANDOM' as const, count: 1, maxDepth: 0, seed: 'retry-1' };
    assert.deepEqual(planAdInsertion(input), planAdInsertion(input));
    assert.deepEqual(planAdInsertion({ ...input, seed: 'retry-2' }), planAdInsertion({ ...input, seed: 'retry-2' }));
    const first = planAdInsertion({ ...input, random: () => 0 });
    const last = planAdInsertion({ ...input, random: () => 0.999999 });
    assert.notEqual(first.additions[0].sourceAssetId, last.additions[0].sourceAssetId);
    const random = createSeededRandom('stable');
    const sameRandom = createSeededRandom('stable');
    assert.deepEqual(Array.from({ length: 4 }, () => random()), Array.from({ length: 4 }, () => sameRandom()));
    assert.throws(() => planAdInsertion({ ...input, random: () => 1 }), /Random source/);
});

test('count caps ALL selection and duplicate output paths follow the conflict policy', () => {
    const plan = planAdInsertion({ ...defaults, selection: 'ALL', count: 1, maxDepth: 0 });
    assert.equal(plan.additions.length, 1);
    assert.throws(() => planAdInsertion({
        ...defaults, adAssets: [file('first', 'same.txt', 'AD_INSERT'), file('second', 'SAME.txt', 'AD_INSERT')],
    }), /Duplicate ad asset path/);
});

test('only registered AD_INSERT assets with safe unique paths and IDs are accepted', () => {
    for (const invalid of [
        { ...defaults, adAssets: [file('wrong-role', 'x.txt', 'FILE')] },
        { ...defaults, adAssets: [file('bad-path', '../escape.txt', 'AD_INSERT')] },
        { ...defaults, adAssets: [file('same', 'one.txt', 'AD_INSERT'), file('same', 'two.txt', 'AD_INSERT')] },
        { ...defaults, files: [file('outside', 'other/file.txt')], targetDirectory: 'library' },
        { ...defaults, files: [file('file', 'promo')], adAssets: [file('ad', 'promo/insert.txt', 'AD_INSERT')], maxDepth: 0 },
        { ...defaults, maxDepth: -1 },
        { ...defaults, selection: 'RANDOM' as const },
        { ...defaults, count: 0 },
    ]) assert.throws(() => planAdInsertion(invalid));
});
