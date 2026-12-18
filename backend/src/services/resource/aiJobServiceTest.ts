import assert from 'node:assert/strict';
import test from 'node:test';
import {
    AI_JOB_STATUSES,
    AI_RETRY_BASE_MS,
    AI_RETRY_MAX_MS,
    computeAiBackoffMs,
    computeAiLeaseMs,
    computeAiTargetRevision,
    loadAiTargetRevision,
    resolveAiJobFailure,
    type AiJobDb,
} from './aiJobService.js';

/**
 * M5 任务状态机单元测试（总方案 §13.6）。
 *
 * 核心断言：
 * - 可重试失败按指数退避并排期重试，达到上限置 dead；
 * - 不可重试失败（配置/模型/Schema 类）直接 dead，不自动重试；
 * - 租约必须长于模型超时；
 * - 目标修订号包含人工复核版本与输入修订。
 */

test('M5 任务状态机：状态集合固定且覆盖计划要求', () => {
    assert.deepEqual([...AI_JOB_STATUSES].sort(), [
        'cancelled', 'dead', 'failed', 'queued', 'running', 'succeeded', 'superseded',
    ]);
});

test('M5 任务状态机：指数退避随尝试次数增长并封顶', () => {
    assert.equal(computeAiBackoffMs(1), AI_RETRY_BASE_MS);
    assert.equal(computeAiBackoffMs(2), AI_RETRY_BASE_MS * 2);
    assert.equal(computeAiBackoffMs(3), AI_RETRY_BASE_MS * 4);
    assert.equal(computeAiBackoffMs(4), AI_RETRY_BASE_MS * 8);
    assert.equal(computeAiBackoffMs(50), AI_RETRY_MAX_MS);
    assert.ok(computeAiBackoffMs(0) >= AI_RETRY_BASE_MS);
});

test('M5 任务状态机：可重试失败排期重试，达到上限置 dead', () => {
    const first = resolveAiJobFailure({ attempts: 1, maxAttempts: 3, retryable: true });
    assert.equal(first.status, 'failed');
    assert.equal(first.backoffMs, AI_RETRY_BASE_MS);

    const second = resolveAiJobFailure({ attempts: 2, maxAttempts: 3, retryable: true });
    assert.equal(second.status, 'failed');
    assert.equal(second.backoffMs, AI_RETRY_BASE_MS * 2);

    const capped = resolveAiJobFailure({ attempts: 3, maxAttempts: 3, retryable: true });
    assert.equal(capped.status, 'dead');
    assert.equal(capped.backoffMs, 0);
});

test('M5 任务状态机：不可重试失败直接 dead，不自动重试', () => {
    const result = resolveAiJobFailure({ attempts: 1, maxAttempts: 3, retryable: false });
    assert.equal(result.status, 'dead');
    assert.equal(result.backoffMs, 0);
});

test('M5 任务状态机：租约时长必须大于模型超时', () => {
    const lease = computeAiLeaseMs(90_000);
    assert.ok(lease > 90_000, '租约必须覆盖 timeoutMs，否则任务会被重复领取');
    assert.equal(computeAiLeaseMs(90_000, 0) > 90_000, true);
    assert.equal(computeAiLeaseMs(90_000, -1000) > 90_000, true);
});

test('M5 任务状态机：目标修订号包含复核版本与输入修订', () => {
    assert.equal(computeAiTargetRevision({ reviewVersion: 3, appliedRawRevisionId: 'raw-1' }), 'v3:raw:raw-1');
    assert.equal(computeAiTargetRevision({ reviewVersion: 3 }), 'v3:raw:none');
    assert.notEqual(
        computeAiTargetRevision({ reviewVersion: 3, appliedRawRevisionId: 'raw-1' }),
        computeAiTargetRevision({ reviewVersion: 4, appliedRawRevisionId: 'raw-1' }),
    );
});

/**
 * 只按 SQL 形态应答的假库：用于验证 image_usage 目标域「未落地 / 已落地」两条分支。
 */
function fakeAiJobDb(options: {
    reg?: string | null;
    hasReviewVersion?: boolean;
    usageRows?: Array<Record<string, unknown>>;
}): AiJobDb {
    return {
        async query(text: string) {
            if (text.includes('to_regclass')) {
                return {
                    rows: [{
                        reg: options.reg ?? null,
                        has_review_version: options.hasReviewVersion ?? false,
                    }],
                };
            }
            return { rows: options.usageRows ?? [] };
        },
    } as unknown as AiJobDb;
}

test('M5 任务状态机：image_usage 目标域未落地时返回 null，不伪造版本', async () => {
    // 表不存在（M6 迁移尚未落地）
    assert.equal(
        await loadAiTargetRevision('image_usage', 'usage-1', fakeAiJobDb({ reg: null })),
        null,
        '表不存在时必须判定为不可处理',
    );
    // 表存在但 review_version 列尚未落地（2026121620 未应用）
    assert.equal(
        await loadAiTargetRevision('image_usage', 'usage-1', fakeAiJobDb({ reg: 'resource_image_usages' })),
        null,
        '缺少 review_version 列时必须判定为不可处理',
    );
    // 表与列都在，但目标不存在
    assert.equal(
        await loadAiTargetRevision('image_usage', 'usage-1', fakeAiJobDb({
            reg: 'resource_image_usages',
            hasReviewVersion: true,
            usageRows: [],
        })),
        null,
        '目标不存在时必须判定为不可处理',
    );
});

test('M5 任务状态机：image_usage 修订号包含审核版本与源修订', async () => {
    const landed = fakeAiJobDb({
        reg: 'resource_image_usages',
        hasReviewVersion: true,
        usageRows: [{ review_version: 4, source_revision_id: 'raw-9' }],
    });
    const revision = await loadAiTargetRevision('image_usage', 'usage-1', landed);
    assert.equal(revision, 'v4:raw:raw-9');

    // 审核版本变化 → 修订号变化（旧建议变 stale）。
    const reviewed = await loadAiTargetRevision('image_usage', 'usage-1', fakeAiJobDb({
        reg: 'resource_image_usages',
        hasReviewVersion: true,
        usageRows: [{ review_version: 5, source_revision_id: 'raw-9' }],
    }));
    assert.notEqual(revision, reviewed);

    // 源修订变化（内容变更）→ 修订号变化。
    const resourced = await loadAiTargetRevision('image_usage', 'usage-1', fakeAiJobDb({
        reg: 'resource_image_usages',
        hasReviewVersion: true,
        usageRows: [{ review_version: 4, source_revision_id: 'raw-10' }],
    }));
    assert.notEqual(revision, resourced);
});
