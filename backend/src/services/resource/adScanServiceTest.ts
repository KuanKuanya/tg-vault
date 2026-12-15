import assert from 'node:assert/strict';
import test from 'node:test';
import {
    confirmAdScan, scanResourceAssets, type AdScanAsset, type AdScanPolicy,
} from './adScanService.js';

const policy: AdScanPolicy = {
    allowlist: [{ mode: 'contains', value: 'trusted' }],
    rules: [
        { id: 'contains-first', mode: 'contains', value: 'ad', action: 'REVIEW' },
        { id: 'regex-name', mode: 'regex', value: '^sponsor[.]zip$', action: 'QUARANTINE' },
        { id: 'exact-later', mode: 'exact', value: 'ads.zip', action: 'QUARANTINE' },
    ],
    allowedExtensions: ['zip'],
    maxDepth: 1,
};

const assets: AdScanAsset[] = [
    { assetId: 'asset-1', relativePath: 'ads.zip' },
    { assetId: 'asset-2', relativePath: 'trusted-ads.zip' },
    { assetId: 'asset-3', relativePath: 'readme.txt' },
    { assetId: 'asset-4', relativePath: 'deep/nested/ads.zip' },
    { assetId: 'asset-5', relativePath: 'folder/sponsor.zip' },
    { assetId: 'asset-6', relativePath: 'folder/sponsor.zip.backup' },
    { assetId: 'asset-7', relativePath: 'folder/addendum.zip' },
];

test('scan applies allowlist, extension and depth filters before exact, contains and regex rules', () => {
    const result = scanResourceAssets({ assetSetId: 'set-1', assets, policySnapshot: policy });
    assert.equal(result.items[0].ruleId, 'exact-later');
    assert.equal(result.items[0].suggestedAction, 'QUARANTINE');
    assert.deepEqual(result.items[1], {
        assetId: 'asset-2', relativePath: 'trusted-ads.zip', disposition: 'KEEP', suggestedAction: 'KEEP',
        reasonCode: 'ALLOWLISTED', ruleId: null,
    });
    assert.equal(result.items[2].reasonCode, 'OUT_OF_SCOPE_EXTENSION');
    assert.equal(result.items[3].reasonCode, 'OUT_OF_SCOPE_DEPTH');
    assert.equal(result.items[4].ruleId, 'regex-name');
    assert.equal(result.items[4].suggestedAction, 'QUARANTINE');
    assert.equal(result.items[5].reasonCode, 'OUT_OF_SCOPE_EXTENSION');
    assert.equal(result.items[6].ruleId, 'contains-first');
    assert.equal(result.items[6].suggestedAction, 'REVIEW');
});

test('scan tokens are deterministic for the same snapshot and change with policy or assets', () => {
    const first = scanResourceAssets({ assetSetId: 'set-1', assets, policySnapshot: policy });
    const reversed = scanResourceAssets({ assetSetId: 'set-1', assets: [...assets].reverse(), policySnapshot: policy });
    const changedPolicy = scanResourceAssets({ assetSetId: 'set-1', assets, policySnapshot: { ...policy, maxDepth: 2 } });
    const changedAssets = scanResourceAssets({
        assetSetId: 'set-1', assets: [...assets, { assetId: 'asset-8', relativePath: 'more.zip' }], policySnapshot: policy,
    });
    assert.equal(first.scanVersion, reversed.scanVersion);
    assert.notEqual(first.scanVersion, changedPolicy.scanVersion);
    assert.notEqual(first.scanVersion, changedAssets.scanVersion);
    assert.match(first.scanVersion, /^sha256:[0-9a-f]{64}$/u);
});

test('confirmation requires the current scan token and an explicit matched ID list', () => {
    const scan = scanResourceAssets({ assetSetId: 'set-1', assets, policySnapshot: policy });
    assert.deepEqual(confirmAdScan({
        scan, currentScanVersion: scan.scanVersion, selectedAssetIds: ['asset-1', 'asset-5'], action: 'QUARANTINE',
    }), {
        assetSetId: 'set-1', scanVersion: scan.scanVersion, action: 'QUARANTINE', assetIds: ['asset-1', 'asset-5'],
    });
    assert.throws(() => confirmAdScan({
        scan, currentScanVersion: 'sha256:stale', selectedAssetIds: ['asset-1'], action: 'QUARANTINE',
    }), /Stale/);
    assert.throws(() => confirmAdScan({
        scan, currentScanVersion: scan.scanVersion, selectedAssetIds: ['asset-2'], action: 'QUARANTINE',
    }), /not a quarantine match/);
    assert.throws(() => confirmAdScan({
        scan, currentScanVersion: scan.scanVersion, selectedAssetIds: ['asset-1', 'asset-1'], action: 'QUARANTINE',
    }), /Duplicate/);
    assert.throws(() => confirmAdScan({
        scan, currentScanVersion: scan.scanVersion, selectedAssetIds: ['asset-1'], action: 'DELETE',
    }), /Only quarantine/);
});

test('bounded regex rejects backreferences, lookarounds, grouping, nested and repeated quantifiers', () => {
    for (const value of ['(a+)+$', '(a|aa)+$', '(?=ad)', '(a+){2}', '\\1', 'a+a+', 'a*.*']) {
        assert.throws(() => scanResourceAssets({
            assetSetId: 'set', assets: [{ assetId: '1', relativePath: 'a.zip' }],
            policySnapshot: { ...policy, rules: [{ id: 'bad', mode: 'regex', value }] },
        }), /Regex/);
    }
    assert.throws(() => scanResourceAssets({
        assetSetId: 'set', assets: [{ assetId: '1', relativePath: 'a.zip' }],
        policySnapshot: { ...policy, rules: [{ id: 'long', mode: 'regex', value: 'a'.repeat(201) }] },
    }), /Regex/);
});

test('safe bounded patterns and strict scan input limits are enforced', () => {
    const scan = scanResourceAssets({
        assetSetId: 'set', assets: [{ assetId: '1', relativePath: 'sponsor.zip' }],
        policySnapshot: { ...policy, rules: [{ id: 'bounded', mode: 'regex', value: '^sponsor[.]zip$' }] },
    });
    assert.equal(scan.items[0].reasonCode, 'RULE_MATCH');
    assert.equal(scan.items[0].suggestedAction, 'REVIEW');
    assert.throws(() => scanResourceAssets({ assetSetId: 'set', assets, policySnapshot: { ...policy, maxDepth: -1 } }), /policy/);
    assert.throws(() => scanResourceAssets({ assetSetId: 'set', assets: [...assets, assets[0]], policySnapshot: policy }), /Duplicate scan asset/);
    assert.throws(() => scanResourceAssets({
        assetSetId: 'set', assets: [{ assetId: '1', relativePath: '../escape.zip' }], policySnapshot: policy,
    }), /Invalid manifest path/);
    assert.throws(() => scanResourceAssets({
        assetSetId: 'set', assets, policySnapshot: { ...policy, allowedExtensions: ['zip', '.zip'] },
    }), /Duplicate file extension/);
    assert.throws(() => scanResourceAssets({
        assetSetId: 'set', assets: Array.from({ length: 21 }, (_, index) => ({ assetId: String(index), relativePath: `${index}.zip` })),
        policySnapshot: { ...policy, rules: Array.from({ length: 100 }, (_, index) => ({ id: String(index), mode: 'regex' as const, value: 'ad' })) },
    }), /comparison budget/);
});
