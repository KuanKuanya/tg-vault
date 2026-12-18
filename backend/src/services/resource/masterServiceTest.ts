import assert from 'node:assert/strict';
import test from 'node:test';
import {
    clusterCandidates,
    computeContentFingerprint,
    decideDuplicateRelation,
    normalizeShareLink,
    normalizeTitle,
    titleIdentityKey,
} from './dedupService.js';
import { canonicalEpisodeKey, computeMissingEpisodeSet, toEpisodeRefs } from './editionService.js';
import { deriveMasterKey } from './masterService.js';

/**
 * M1 主档/发行版本/去重纯逻辑单元测试。
 *
 * 只覆盖不依赖数据库的函数：链接与标题规范化、内容指纹、重复关系判定、候选聚类、缺集比对。
 */

test('分享链接规范化剥离跟踪参数并把提取码分离到独立字段', () => {
    const link = normalizeShareLink('https://Pan.Quark.CN/s/abc123?utm_source=wechat&from=group&pwd=8f2k');

    assert.equal(link.normalized, 'https://pan.quark.cn/s/abc123');
    assert.equal(link.host, 'pan.quark.cn');
    assert.equal(link.path, '/s/abc123');
    assert.equal(link.code, '8f2k');
    assert.equal(link.normalized.includes('8f2k'), false);
    assert.equal(link.fingerprint.startsWith('sha256:'), true);
});

test('分享链接规范化排序查询参数、折叠斜杠、剥离默认端口与尾部斜杠', () => {
    const link = normalizeShareLink('HTTPS://PAN.QUARK.CN:443//s//abc123/?b=2&a=1&utm_medium=x');

    assert.equal(link.normalized, 'https://pan.quark.cn/s/abc123?a=1&b=2');
    assert.equal(link.path, '/s/abc123');
    assert.equal(link.host, 'pan.quark.cn');
});

test('分享链接规范化解码非保留字符并保留保留字符的百分号编码', () => {
    const link = normalizeShareLink('https://pan.quark.cn/s/a%7Eb%2Fc');

    assert.equal(link.path, '/s/a~b%2Fc');
});

test('提取码不同但分享标识相同的主档规范化键保持一致', () => {
    const first = normalizeShareLink('https://pan.quark.cn/s/abc123?pwd=1111');
    const second = normalizeShareLink('https://pan.quark.cn/s/abc123?pwd=2222');

    assert.equal(first.normalized, second.normalized);
    assert.equal(first.fingerprint, second.fingerprint);
    assert.equal(first.code, '1111');
    assert.equal(second.code, '2222');
});

test('标题规范化去除括号、画质标签与中文字幕装饰', () => {
    const result = normalizeTitle('【三体】1080P 中字');

    assert.equal(result.normalized, '三体');
    assert.deepEqual(result.tokens, ['三体']);
    assert.equal(normalizeTitle('三体 4K').normalized, '三体');
    assert.equal(normalizeTitle('（高清版）三体').normalized, '三体');
});

test('标题规范化处理全角字符、转小写并折叠空白', () => {
    const result = normalizeTitle('ＡＢＣ　Ｗｏｒｌｄ');

    assert.equal(result.normalized, 'abc world');
    assert.deepEqual(result.tokens, ['abc', 'world']);
    assert.equal(titleIdentityKey('abc world'), 'abcworld');
});

test('内容指纹只覆盖业务事实且与文件顺序无关', () => {
    const base = {
        normalizedTitle: '三体',
        resourceType: '影视',
        releaseYear: 2010,
        quality: '1080p',
        language: '国语',
        subtitle: '简体',
        cut: null,
        mediaKind: 'VIDEO',
        fileHashes: ['bb', 'aa'],
    };
    const fingerprint = computeContentFingerprint(base);

    assert.equal(fingerprint.startsWith('sha256:'), true);
    assert.equal(computeContentFingerprint({ ...base, fileHashes: ['aa', 'bb'] }), fingerprint);
});

test('内容指纹对业务事实敏感而对易变字段免疫', () => {
    const base = {
        normalizedTitle: '三体',
        resourceType: '影视',
        releaseYear: 2010,
        quality: '1080p',
        language: '国语',
        subtitle: '简体',
        cut: null,
        mediaKind: 'VIDEO',
        fileHashes: ['aa'],
    };
    const fingerprint = computeContentFingerprint(base);
    const volatile = {
        ...base,
        createdAt: '2026-12-16T00:00:00.000Z',
        updatedAt: '2026-12-16T01:00:00.000Z',
        shareCode: '8f2k',
        extractionCode: 'abcd',
    };

    assert.equal(computeContentFingerprint(volatile), fingerprint);
    for (const change of [
        { normalizedTitle: '三体2' },
        { resourceType: '课程' },
        { releaseYear: 2011 },
        { quality: '4k' },
        { language: '粤语' },
        { subtitle: '繁体' },
        { cut: '删减版' },
        { mediaKind: 'ARCHIVE' },
        { fileHashes: ['cc'] },
    ] as const) {
        assert.notEqual(computeContentFingerprint({ ...base, ...change }), fingerprint);
    }
});

test('内容指纹相同判定为 identical 且允许规则层自动绑定', () => {
    const decision = decideDuplicateRelation({
        left: { normalizedTitle: '三体', fingerprint: 'sha256:abc' },
        right: { normalizedTitle: '三体', fingerprint: 'sha256:abc' },
    });

    assert.equal(decision.decision, 'identical');
    assert.equal(decision.reasonCode, 'FINGERPRINT_MATCH');
    assert.equal(decision.autoBindEligible, true);
    assert.equal(decision.confidence, 1);
});

test('链接主机与路径相同判定为 identical 但不自动绑定', () => {
    const decision = decideDuplicateRelation({
        left: { normalizedTitle: '三体', shareLink: normalizeShareLink('https://pan.quark.cn/s/abc123') },
        right: { normalizedTitle: '三体', shareLink: normalizeShareLink('https://pan.quark.cn/s/abc123?pwd=1111') },
    });

    assert.equal(decision.decision, 'identical');
    assert.equal(decision.reasonCode, 'LINK_MATCH');
    assert.equal(decision.autoBindEligible, false);
});

test('同标题同年份但画质语言不同判定为 variant', () => {
    const decision = decideDuplicateRelation({
        left: { normalizedTitle: '三体', releaseYear: 2010, quality: '1080p', language: '国语' },
        right: { normalizedTitle: '三体', releaseYear: 2010, quality: '4k', language: '粤语' },
    });

    assert.equal(decision.decision, 'variant');
    assert.equal(decision.reasonCode, 'EDITION_ATTRIBUTES_DIFFER');
    assert.equal(decision.autoBindEligible, false);
});

test('同标题不同年份或年份缺失进人工复核', () => {
    const conflict = decideDuplicateRelation({
        left: { normalizedTitle: '三体', releaseYear: 2010 },
        right: { normalizedTitle: '三体', releaseYear: 2011 },
    });
    const unknown = decideDuplicateRelation({
        left: { normalizedTitle: '三体' },
        right: { normalizedTitle: '三体', releaseYear: 2010 },
    });

    assert.equal(conflict.decision, 'needs_review');
    assert.equal(conflict.reasonCode, 'YEAR_CONFLICT');
    assert.equal(unknown.decision, 'needs_review');
    assert.equal(unknown.reasonCode, 'YEAR_UNKNOWN');
});

test('同标题同年份且发行版本属性一致判定为可能重复', () => {
    const decision = decideDuplicateRelation({
        left: { normalizedTitle: '三体', releaseYear: 2010, quality: '1080p' },
        right: { normalizedTitle: '三体', releaseYear: 2010, quality: '1080p' },
    });

    assert.equal(decision.decision, 'likely_duplicate');
    assert.equal(decision.reasonCode, 'SAME_TITLE_SAME_YEAR');
    assert.equal(decision.autoBindEligible, false);
});

test('只有语义相似度时进人工复核，绝不自动绑定', () => {
    const decision = decideDuplicateRelation({
        left: { normalizedTitle: '三体' },
        right: { normalizedTitle: '三体2' },
        similarity: 0.93,
    });

    assert.equal(decision.decision, 'needs_review');
    assert.equal(decision.reasonCode, 'SIMILARITY_ONLY');
    assert.equal(decision.autoBindEligible, false);
});

test('相似度低于阈值或无共同信号判定为 distinct', () => {
    const low = decideDuplicateRelation({
        left: { normalizedTitle: '三体' },
        right: { normalizedTitle: '三体2' },
        similarity: 0.4,
    });
    const none = decideDuplicateRelation({
        left: { normalizedTitle: '三体' },
        right: { normalizedTitle: '完全不同的资源' },
    });

    assert.equal(low.decision, 'distinct');
    assert.equal(low.reasonCode, 'LOW_SIMILARITY');
    assert.equal(none.decision, 'distinct');
    assert.equal(none.reasonCode, 'NO_MATCH_SIGNAL');
});

test('候选聚类按指纹与链接身份分组且顺序稳定', () => {
    const shareLink = normalizeShareLink('https://pan.quark.cn/s/abc123');
    const candidates = [
        { id: 'c3', fingerprint: 'sha256:bbb' },
        { id: 'c1', fingerprint: 'sha256:aaa' },
        { id: 'c2', fingerprint: 'sha256:aaa' },
        { id: 'c4', shareLink },
        { id: 'c5', shareLink },
        { id: 'c6' },
    ];
    const result = clusterCandidates(candidates);

    assert.deepEqual(result.clusters.map(cluster => [cluster.key, cluster.memberIds]), [
        ['fingerprint:sha256:aaa', ['c1', 'c2']],
        ['link:pan.quark.cn/s/abc123', ['c4', 'c5']],
    ]);
    assert.deepEqual(result.unclustered, ['c3', 'c6']);
    assert.deepEqual(clusterCandidates([...candidates].reverse()).clusters.map(cluster => cluster.memberIds),
        result.clusters.map(cluster => cluster.memberIds));
});

test('仅链接相同的聚类必须进人工复核', () => {
    const result = clusterCandidates([
        { id: 'b', shareLink: normalizeShareLink('https://pan.quark.cn/s/abc123') },
        { id: 'a', shareLink: normalizeShareLink('https://pan.quark.cn/s/abc123?pwd=1111') },
    ]);

    assert.equal(result.clusters.length, 1);
    assert.equal(result.clusters[0].basis, 'LINK');
    assert.equal(result.clusters[0].requiresReview, true);
    assert.deepEqual(result.clusters[0].memberIds, ['a', 'b']);
});

test('缺集比对区分候选新增、发行版本独有条目与共有条目', () => {
    const comparison = computeMissingEpisodeSet([1, 2, 3], ['E01', 'E02', 'E03', 'E04', 'E05']);

    assert.deepEqual(comparison.missing, ['4', '5']);
    assert.deepEqual(comparison.extra, []);
    assert.deepEqual(comparison.matched, ['1', '2', '3']);
});

test('缺集比对给出发行版本独有条目并忽略无法识别的集标识', () => {
    const comparison = computeMissingEpisodeSet(['第01集', '第02集', '第03集'], ['第01集', '第02集']);

    assert.deepEqual(comparison.missing, []);
    assert.deepEqual(comparison.extra, ['3']);
    assert.deepEqual(comparison.matched, ['1', '2']);
    assert.equal(canonicalEpisodeKey('EP01'), '1');
    assert.equal(canonicalEpisodeKey(''), null);
    assert.deepEqual(toEpisodeRefs(['E01', 'E01', 2]).map(ref => ref.key), ['1', '2']);
});

test('主档键推导稳定且创建后不再变化', () => {
    assert.equal(deriveMasterKey({ candidateId: '3f1b0c2a-1d3e-4f5a-8b7c-9d0e1f2a3b4c', normalizedTitle: '三体' }),
        'legacy-candidate-3f1b0c2a-1d3e-4f5a-8b7c-9d0e1f2a3b4c');
    assert.equal(deriveMasterKey({ masterKey: ' legacy-key ', normalizedTitle: '三体' }), 'legacy-key');
    assert.equal(deriveMasterKey({ normalizedTitle: '三体' }), deriveMasterKey({ normalizedTitle: '三体' }));
    assert.equal(deriveMasterKey({ normalizedTitle: '三体' }).startsWith('title-'), true);
});
