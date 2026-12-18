import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type pg from 'pg';
import { withAiScratchDatabase } from './aiTestDatabase.js';
import { buildAiCacheKey } from './aiCacheService.js';
import { claimNextAiJob, enqueueAiJob, getAiJob, markAiJobSucceeded } from './aiJobService.js';
import { acceptAiSuggestions, insertAiSuggestions } from './aiSuggestionService.js';

/**
 * P1-01 统一 AI 版本与租约（数据库集成验收）。
 *
 * 验收标准：**正常发起和采纳成功，过期建议不能覆盖**。
 *
 * 覆盖三条断言线：
 * 1. 正常发起 → 领取 → 写回 → 采纳：建议落地、候选被更新、复核版本递增；
 * 2. 目标修订变化后采纳：**不传** `expectedReviewVersion` 也必须被拒绝（过期建议不能覆盖）；
 * 3. 租约过期被他人重领后，原 worker 不得写回结果与建议。
 */

const BASE_PARTS = {
    modelDigest: 'sha256:digest-text',
    task: 'enrich' as const,
    promptVersion: 'ai-prompt-v1',
    schemaVersion: 'ai-schema-v1',
    redactionVersion: 'ai-redact-v1',
    taxonomyVersion: 'image-taxonomy-v1',
    inputHash: 'a'.repeat(64),
};

async function seedCandidate(database: pg.Pool, status = 'draft') {
    const source = (await database.query(
        `INSERT INTO resource_sources (kind, name) VALUES ('test', 'p1-01-source') RETURNING id`)).rows[0].id;
    const candidate = (await database.query(
        `INSERT INTO resource_candidates (source_id, external_key, title, status)
        VALUES ($1, $2, '人工标题', $3) RETURNING id, review_version`,
    [source, `p1-01-${randomUUID()}`, status])).rows[0];
    return { sourceId: String(source), candidateId: String(candidate.id), reviewVersion: Number(candidate.review_version) };
}

function jobInput(candidateId: string, cacheKey: string) {
    return {
        targetType: 'candidate' as const,
        targetId: candidateId,
        targetRevision: 'v1:raw:none',
        task: 'enrich' as const,
        cacheKey,
        inputHash: BASE_PARTS.inputHash,
        inputSnapshot: { text: 'L1: 标题: 示例', lines: ['标题: 示例'] },
        modelDigest: BASE_PARTS.modelDigest,
        promptVersion: BASE_PARTS.promptVersion,
        schemaVersion: BASE_PARTS.schemaVersion,
        redactionVersion: BASE_PARTS.redactionVersion,
        taxonomyVersion: BASE_PARTS.taxonomyVersion,
        maxAttempts: 3,
    };
}

test('P1-01 正常发起与采纳成功', async () => {
    await withAiScratchDatabase(async database => {
        const candidate = await seedCandidate(database, 'draft');
        const cacheKey = buildAiCacheKey({ ...BASE_PARTS, reuseScope: `source:${candidate.sourceId}` });
        const { job } = await enqueueAiJob(jobInput(candidate.candidateId, cacheKey), database);

        const claimed = await claimNextAiJob({ timeoutMs: 1_000 }, database);
        assert.ok(claimed, '任务必须能被领取');
        assert.equal(claimed!.id, job.id);
        assert.ok(claimed!.leaseToken, '领取必须生成租约令牌');

        assert.equal(await markAiJobSucceeded({
            jobId: job.id, result: { title: 'AI 标题' }, durationMs: 5, leaseToken: claimed!.leaseToken,
        }, database), true);

        const suggestions = await insertAiSuggestions(database, {
            jobId: job.id, targetType: 'candidate', targetId: candidate.candidateId,
            output: { title: { value: 'AI 标题', confidence: 0.9, evidence: [] } },
            rejected: [], leaseToken: claimed!.leaseToken,
        });
        assert.equal(suggestions.length, 1);

        const accepted = await acceptAiSuggestions({
            jobId: job.id, suggestionIds: suggestions.map(item => item.id), actor: 'web:test',
        }, database);
        assert.deepEqual(accepted.accepted, suggestions.map(item => item.id));
        assert.equal(accepted.applied.title, 'AI 标题');

        const row = (await database.query(
            'SELECT title, review_version FROM resource_candidates WHERE id = $1', [candidate.candidateId])).rows[0];
        assert.equal(row.title, 'AI 标题');
        assert.equal(Number(row.review_version), candidate.reviewVersion + 1, '采纳必须递增复核版本');
    });
});

test('P1-01 目标修订变化后采纳被拒绝（即使不传期望版本）', async () => {
    await withAiScratchDatabase(async database => {
        const candidate = await seedCandidate(database, 'draft');
        const cacheKey = buildAiCacheKey({ ...BASE_PARTS, reuseScope: `source:${candidate.sourceId}` });
        const { job } = await enqueueAiJob(jobInput(candidate.candidateId, cacheKey), database);
        const claimed = await claimNextAiJob({ timeoutMs: 1_000 }, database);
        await markAiJobSucceeded({
            jobId: job.id, result: { title: 'AI 标题' }, durationMs: 5, leaseToken: claimed!.leaseToken,
        }, database);
        const suggestions = await insertAiSuggestions(database, {
            jobId: job.id, targetType: 'candidate', targetId: candidate.candidateId,
            output: { title: { value: 'AI 标题', confidence: 0.9, evidence: [] } },
            rejected: [], leaseToken: claimed!.leaseToken,
        });

        // 目标内容发生变化（人工复核会递增 review_version）→ 任务版本不再匹配。
        await database.query(
            `UPDATE resource_candidates SET title = '人工改过的标题', review_version = review_version + 1 WHERE id = $1`,
        [candidate.candidateId]);

        // 不传 expectedReviewVersion 也必须拒绝：过期建议不能覆盖目标。
        await assert.rejects(acceptAiSuggestions({
            jobId: job.id, suggestionIds: suggestions.map(item => item.id), actor: 'web:test',
        }, database), (error: unknown) => {
            assert.equal((error as { code?: string }).code, 'AI_REVIEW_VERSION_CONFLICT');
            return true;
        });

        const row = (await database.query(
            'SELECT title FROM resource_candidates WHERE id = $1', [candidate.candidateId])).rows[0];
        assert.equal(row.title, '人工改过的标题', '过期建议不得覆盖目标内容');
    });
});

test('P1-01 租约过期被重领后，原 worker 不得写回结果与建议', async () => {
    await withAiScratchDatabase(async database => {
        const candidate = await seedCandidate(database, 'draft');
        const cacheKey = buildAiCacheKey({ ...BASE_PARTS, reuseScope: `source:${candidate.sourceId}` });
        const { job } = await enqueueAiJob(jobInput(candidate.candidateId, cacheKey), database);

        const first = await claimNextAiJob({ timeoutMs: 1_000 }, database);
        assert.ok(first!.leaseToken);

        // 租约过期：任务被另一个 worker 重新领取。
        await database.query(
            `UPDATE resource_ai_jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [job.id]);
        const second = await claimNextAiJob({ timeoutMs: 1_000 }, database);
        assert.ok(second, '租约过期后任务必须能被重新领取');
        assert.notEqual(second!.leaseToken, first!.leaseToken, '重新领取必须换发租约令牌');

        // 原 worker 写回结果：命中 0 行，不得覆盖新持有者的结论。
        assert.equal(await markAiJobSucceeded({
            jobId: job.id, result: { title: '过期结论' }, durationMs: 5, leaseToken: first!.leaseToken,
        }, database), false, '租约失效后原 worker 不得写回结果');
        const current = await getAiJob(job.id, database);
        assert.notEqual(current?.status, 'succeeded', '任务状态不得被失效租约写成成功');

        // 原 worker 写建议：明确拒绝。
        await assert.rejects(insertAiSuggestions(database, {
            jobId: job.id, targetType: 'candidate', targetId: candidate.candidateId,
            output: { title: { value: '过期结论', confidence: 0.9, evidence: [] } },
            rejected: [], leaseToken: first!.leaseToken,
        }), (error: unknown) => {
            assert.equal((error as { code?: string }).code, 'AI_LEASE_LOST');
            return true;
        });

        // 新持有者仍然可以正常写回。
        assert.equal(await markAiJobSucceeded({
            jobId: job.id, result: { title: '新结论' }, durationMs: 5, leaseToken: second!.leaseToken,
        }, database), true);
        assert.equal((await getAiJob(job.id, database))?.status, 'succeeded');
    });
});
