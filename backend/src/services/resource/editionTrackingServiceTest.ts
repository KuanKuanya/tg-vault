import assert from 'node:assert/strict';
import test from 'node:test';
import {
    computeChangedFiles,
    computeMissingEpisodes,
    normalizeEpisodeNumber,
} from './editionTrackingService.js';
import { deriveLifecycleStage, type LifecycleDerivationInput } from './resourceLifecycleService.js';

/**
 * M3 连载追更与生命周期派生纯逻辑单元测试。
 *
 * 只覆盖不依赖数据库的部分：集号规范化、缺集计算、变化文件差异、
 * 生命周期阶段判定（全部分支）与原因码稳定性。
 */

/** 生命周期派生输入基线：已确认、尚未处理、尚未上线。 */
function baseInput(overrides: Partial<LifecycleDerivationInput> = {}): LifecycleDerivationInput {
    return {
        masterId: '11111111-1111-4111-8111-111111111111',
        hasCandidate: true,
        candidateStatuses: ['approved'],
        hasPendingCase: false,
        hasActiveCandidate: true,
        processingStates: [],
        distributionStates: [],
        publication: null,
        takedownOpen: false,
        masterArchived: false,
        repairRequired: false,
        shareHealth: null,
        ...overrides,
    };
}

test('集号规范化接受数字与多种书写形式', () => {
    assert.equal(normalizeEpisodeNumber(3), 3);
    assert.equal(normalizeEpisodeNumber('3'), 3);
    assert.equal(normalizeEpisodeNumber('EP01'), 1);
    assert.equal(normalizeEpisodeNumber('E01'), 1);
    assert.equal(normalizeEpisodeNumber('EP 12'), 12);
    assert.equal(normalizeEpisodeNumber('第 3 集'), 3);
    assert.equal(normalizeEpisodeNumber('第03集'), 3);
    assert.equal(normalizeEpisodeNumber('3集'), 3);
    assert.equal(normalizeEpisodeNumber('第 3 话'), 3);
});

test('集号规范化无法解析时返回 null 而不是臆造集号', () => {
    assert.equal(normalizeEpisodeNumber('abc'), null);
    assert.equal(normalizeEpisodeNumber(''), null);
    assert.equal(normalizeEpisodeNumber('   '), null);
    assert.equal(normalizeEpisodeNumber(null), null);
    assert.equal(normalizeEpisodeNumber(undefined), null);
    assert.equal(normalizeEpisodeNumber({}), null);
    assert.equal(normalizeEpisodeNumber(0), null, '集号从 1 起，0 不是正整数');
    assert.equal(normalizeEpisodeNumber(-2), null);
    assert.equal(normalizeEpisodeNumber(1.5), null);
});

test('缺集计算按完整集数给出未收录的集', () => {
    const known = Array.from({ length: 28 }, (_, index) => index + 1);
    assert.deepEqual(computeMissingEpisodes(30, known), [29, 30]);
    assert.deepEqual(computeMissingEpisodes(30, [...known, 29, 30]), []);
    assert.deepEqual(computeMissingEpisodes(3, [1, 3]), [2]);
    assert.deepEqual(computeMissingEpisodes(5, [1, 2, 3, 4, 5, 99]), [], '超出完整集数的集号不参与判定');
});

test('缺集计算在总集数未知时返回空数组', () => {
    assert.deepEqual(computeMissingEpisodes(0, [1, 2]), []);
    assert.deepEqual(computeMissingEpisodes(-1, [1, 2]), []);
});

test('变化文件差异给出新增与删除的相对路径', () => {
    const diff = computeChangedFiles(
        ['第01集/第01集.mp4', '第02集/第02集.mp4', '封面.jpg'],
        ['第01集/第01集.mp4', '第03集/第03集.mp4', '封面.jpg'],
    );
    assert.deepEqual(diff.added, ['第03集/第03集.mp4']);
    assert.deepEqual(diff.removed, ['第02集/第02集.mp4']);
    assert.deepEqual(diff.changed, [], '没有摘要证据时不判定内容变化');
});

test('变化文件差异识别同路径不同摘要', () => {
    const diff = computeChangedFiles(
        ['第01集/第01集.mp4#aaaaaaaa'],
        ['第01集/第01集.mp4#bbbbbbbb'],
    );
    assert.deepEqual(diff.added, []);
    assert.deepEqual(diff.removed, []);
    assert.deepEqual(diff.changed, ['第01集/第01集.mp4']);
});

test('变化文件差异拒绝越界路径', () => {
    assert.throws(
        () => computeChangedFiles([], ['../escape.mp4']),
        (error: unknown) => (error as { code?: string }).code === 'INVALID_FILE_PATH',
    );
    assert.throws(
        () => computeChangedFiles([], ['/absolute/path.mp4']),
        (error: unknown) => (error as { code?: string }).code === 'INVALID_FILE_PATH',
    );
});

test('生命周期：存在未关闭下架工单时归入修复/下架/归档', () => {
    const result = deriveLifecycleStage(baseInput({ takedownOpen: true }));
    assert.equal(result.stage, 'REPAIR_TAKEDOWN_ARCHIVED');
    assert.deepEqual(result.reasonCodes, ['TAKEDOWN_OPEN']);
});

test('生命周期：发布冻结与主档归档给出对应原因码', () => {
    const frozen = deriveLifecycleStage(baseInput({
        publication: { publishRevision: 1, appliedRevision: 1, state: 'frozen', manualUnpublished: false, frozen: true, readbackVerified: true },
    }));
    assert.equal(frozen.stage, 'REPAIR_TAKEDOWN_ARCHIVED');
    assert.ok(frozen.reasonCodes.includes('PUBLICATION_FROZEN'));

    const archived = deriveLifecycleStage(baseInput({ masterArchived: true }));
    assert.equal(archived.stage, 'REPAIR_TAKEDOWN_ARCHIVED');
    assert.ok(archived.reasonCodes.includes('MASTER_ARCHIVED'));

    const repair = deriveLifecycleStage(baseInput({ repairRequired: true }));
    assert.equal(repair.stage, 'REPAIR_TAKEDOWN_ARCHIVED');
    assert.ok(repair.reasonCodes.includes('REPAIR_REQUIRED'));
});

test('生命周期：没有候选时归入发现', () => {
    const result = deriveLifecycleStage(baseInput({ hasCandidate: false, candidateStatuses: [], hasActiveCandidate: false }));
    assert.equal(result.stage, 'DISCOVERED');
    assert.deepEqual(result.reasonCodes, ['NO_CANDIDATE']);
});

test('生命周期：候选待审核时归入待审核', () => {
    const result = deriveLifecycleStage(baseInput({
        candidateStatuses: ['draft', 'approved'],
        hasActiveCandidate: true,
    }));
    assert.equal(result.stage, 'PENDING_REVIEW');
    assert.ok(result.reasonCodes.includes('AWAITING_REVIEW'));
});

test('生命周期：待决策案例与人工锁给出对应原因码', () => {
    const pending = deriveLifecycleStage(baseInput({ hasPendingCase: true }));
    assert.equal(pending.stage, 'PENDING_REVIEW');
    assert.ok(pending.reasonCodes.includes('PENDING_DECISION'));

    const locked = deriveLifecycleStage(baseInput({ hasPendingCase: true, hasManualLock: true }));
    assert.equal(locked.stage, 'PENDING_REVIEW');
    assert.ok(locked.reasonCodes.includes('MANUAL_LOCK'));
});

test('生命周期：候选未通过审核时归入待审核', () => {
    const result = deriveLifecycleStage(baseInput({
        candidateStatuses: ['rejected'],
        hasActiveCandidate: false,
    }));
    assert.equal(result.stage, 'PENDING_REVIEW');
    assert.ok(result.reasonCodes.includes('CANDIDATE_NOT_APPROVED'));
    assert.ok(result.blockers.includes('AWAITING_APPROVED_CANDIDATE'));
});

test('生命周期：存在加工任务时归入加工中', () => {
    for (const state of ['QUEUED', 'RUNNING', 'SCANNING', 'CLEANING', 'INSERTING', 'VERIFYING', 'WAITING_APPROVAL']) {
        const result = deriveLifecycleStage(baseInput({ processingStates: [state] }));
        assert.equal(result.stage, 'PROCESSING', `状态 ${state} 应归入加工中`);
        assert.deepEqual(result.reasonCodes, ['PROCESSING_ACTIVE']);
    }
});

test('生命周期：存在分发目标时归入分发中', () => {
    for (const state of ['WAITING', 'TRANSFERRING', 'TRANSFERRED', 'VERIFYING', 'CREATING_SHARE', 'FAILED_RETRYABLE']) {
        const result = deriveLifecycleStage(baseInput({ distributionStates: [state] }));
        assert.equal(result.stage, 'DISTRIBUTING', `状态 ${state} 应归入分发中`);
        assert.deepEqual(result.reasonCodes, ['DISTRIBUTION_ACTIVE']);
    }
});

test('生命周期：有 READY 目标但未上线时归入可发布', () => {
    const result = deriveLifecycleStage(baseInput({ distributionStates: ['READY'] }));
    assert.equal(result.stage, 'READY_TO_PUBLISH');
    assert.deepEqual(result.reasonCodes, ['READY_NOT_PUBLISHED']);
    assert.deepEqual(result.blockers, []);
});

test('生命周期：没有 READY 目标时给出阻塞原因', () => {
    const result = deriveLifecycleStage(baseInput({ distributionStates: ['BROKEN'] }));
    assert.ok(result.blockers.includes('TARGET_NOT_READY'));
    assert.notEqual(result.stage, 'READY_TO_PUBLISH');
});

test('生命周期：已应用版本与回读一致时归入已上线', () => {
    const result = deriveLifecycleStage(baseInput({
        distributionStates: ['READY'],
        publication: {
            publishRevision: 3, appliedRevision: 3, state: 'active',
            manualUnpublished: false, frozen: false, readbackVerified: true,
        },
    }));
    assert.equal(result.stage, 'PUBLISHED');
    assert.deepEqual(result.reasonCodes, ['PUBLISHED_CURRENT']);
    assert.equal(result.onlineRevision, 3);
    assert.equal(result.pendingRevision, null);
});

test('生命周期：旧版在线而新版未应用时并列给出线上与待发版本', () => {
    const result = deriveLifecycleStage(baseInput({
        distributionStates: ['READY'],
        publication: {
            publishRevision: 5, appliedRevision: 4, state: 'active',
            manualUnpublished: false, frozen: false, readbackVerified: true,
        },
    }));
    assert.equal(result.stage, 'PUBLISHED');
    assert.ok(result.reasonCodes.includes('PUBLISH_REVISION_BEHIND'));
    assert.equal(result.onlineRevision, 4, '线上生效的是已应用版本');
    assert.equal(result.pendingRevision, 5, '待发版本必须并列给出');
});

test('生命周期：已写入但未回读确认时不宣称最新版本已上线', () => {
    const result = deriveLifecycleStage(baseInput({
        distributionStates: ['READY'],
        publication: {
            publishRevision: 2, appliedRevision: 2, state: 'active',
            manualUnpublished: false, frozen: false, readbackVerified: null,
        },
    }));
    assert.equal(result.stage, 'PUBLISHED');
    assert.ok(result.reasonCodes.includes('PUBLISH_READBACK_PENDING'));
});

test('生命周期：线上资源存在失效目标时归入部分失效', () => {
    const result = deriveLifecycleStage(baseInput({
        distributionStates: ['READY', 'BROKEN'],
        publication: {
            publishRevision: 1, appliedRevision: 1, state: 'active',
            manualUnpublished: false, frozen: false, readbackVerified: true,
        },
        shareHealth: { healthyCount: 1, brokenCount: 1, hiddenCount: 0 },
    }));
    assert.equal(result.stage, 'PARTIALLY_BROKEN');
    assert.ok(result.reasonCodes.includes('PARTIAL_TARGET_FAILURE'));
    assert.ok(result.reasonCodes.includes('SHARE_BROKEN'));
});

test('生命周期：入口被隐藏时给出入口隐藏原因码', () => {
    const result = deriveLifecycleStage(baseInput({
        distributionStates: ['READY'],
        publication: {
            publishRevision: 1, appliedRevision: 1, state: 'active',
            manualUnpublished: false, frozen: false, readbackVerified: true,
        },
        shareHealth: { healthyCount: 1, brokenCount: 0, hiddenCount: 1 },
    }));
    assert.equal(result.stage, 'PARTIALLY_BROKEN');
    assert.ok(result.reasonCodes.includes('ENTRY_HIDDEN'));
});

test('生命周期：文章下载组件关闭时归入全部失效', () => {
    const hidden = deriveLifecycleStage(baseInput({
        distributionStates: ['READY'],
        publication: {
            publishRevision: 1, appliedRevision: 1, state: 'hidden',
            manualUnpublished: false, frozen: false, readbackVerified: true,
        },
    }));
    assert.equal(hidden.stage, 'FULLY_BROKEN');
    assert.ok(hidden.reasonCodes.includes('DOWNLOAD_DISABLED'));

    const unpublished = deriveLifecycleStage(baseInput({
        publication: {
            publishRevision: 1, appliedRevision: 1, state: 'active',
            manualUnpublished: true, frozen: false, readbackVerified: true,
        },
    }));
    assert.equal(unpublished.stage, 'FULLY_BROKEN');
    assert.ok(unpublished.reasonCodes.includes('DOWNLOAD_DISABLED'));
});

test('生命周期：所有目标都失效且没有健康分享时归入全部失效', () => {
    const result = deriveLifecycleStage(baseInput({
        distributionStates: ['BROKEN', 'FAILED_FINAL'],
        shareHealth: { healthyCount: 0, brokenCount: 2, hiddenCount: 0 },
    }));
    assert.equal(result.stage, 'FULLY_BROKEN');
    assert.deepEqual(result.reasonCodes, ['NO_AVAILABLE_SHARE']);
});

test('生命周期：分享健康未知时不得据此判定失效', () => {
    const result = deriveLifecycleStage(baseInput({
        distributionStates: ['BROKEN', 'FAILED_FINAL'],
        shareHealth: null,
    }));
    assert.notEqual(result.stage, 'FULLY_BROKEN', '没有证据不等于失效');
    assert.ok(result.blockers.includes('SHARE_HEALTH_UNKNOWN'));
});

test('生命周期：其余情况归入已确认', () => {
    const result = deriveLifecycleStage(baseInput());
    assert.equal(result.stage, 'CONFIRMED');
    assert.ok(result.blockers.includes('TARGET_NOT_READY'));
});

test('生命周期：同一输入两次派生结果完全一致', () => {
    const input = baseInput({
        candidateStatuses: ['approved', 'reviewing'],
        distributionStates: ['READY', 'BROKEN'],
        publication: {
            publishRevision: 2, appliedRevision: 1, state: 'active',
            manualUnpublished: false, frozen: false, readbackVerified: true,
        },
        shareHealth: { healthyCount: 1, brokenCount: 1, hiddenCount: 0 },
    });
    const first = deriveLifecycleStage(input);
    const second = deriveLifecycleStage(input);
    assert.deepEqual(first, second);
    assert.deepEqual(first.reasonCodes, second.reasonCodes);
});
