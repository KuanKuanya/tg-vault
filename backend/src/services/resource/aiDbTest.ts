import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import pg from 'pg';
import { withAiScratchDatabase } from './aiTestDatabase.js';
import { buildAiCacheKey, readAiCache, writeAiCache } from './aiCacheService.js';
import {
    claimNextAiJob,
    enqueueAiJob,
    getAiJob,
    listAiJobs,
    markAiJobFailed,
    markAiJobSucceeded,
    markAiJobSuperseded,
} from './aiJobService.js';
import {
    acceptAiSuggestions,
    insertAiSuggestions,
    listAiJobSuggestions,
    markAiSuggestionsStale,
    rejectAiSuggestions,
} from './aiSuggestionService.js';

/**
 * M5 AI 持久层集成测试（隔离 PostgreSQL 16）。
 *
 * 覆盖：
 * - 三张表与约束落地（幂等唯一键、RESTRICT 外键）；
 * - 业务任务幂等（同目标/修订/任务/缓存键只入队一次）；
 * - 推理缓存与业务任务分离（同脱敏输入的不同候选各自有任务与建议，缓存只存一份）；
 * - 领取使用 FOR UPDATE SKIP LOCKED + 租约，租约过期可回收；
 * - 建议只能对 draft/reviewing 候选采纳，人工锁定字段不被覆盖；
 * - 目标版本变化后建议标记 stale。
 */

/** 缓存键的公共部分（除 reuse_scope 与 input_hash 外固定）。 */
const BASE_PARTS = {
    modelDigest: 'sha256:digest-text',
    task: 'enrich',
    promptVersion: 'ai-prompt-v1',
    schemaVersion: 'ai-schema-v1',
    redactionVersion: 'ai-redact-v1',
    taxonomyVersion: 'image-taxonomy-v1',
    inputHash: 'a'.repeat(64),
};

async function seedCandidate(
    database: pg.Pool,
    options: { status?: string; lockedFields?: string[]; title?: string; description?: string } = {},
) {
    const source = (await database.query(
        `INSERT INTO resource_sources (kind, name) VALUES ('test', 'source') RETURNING id`)).rows[0].id;
    const candidate = (await database.query(
        `INSERT INTO resource_candidates (source_id, external_key, title, description, status)
        VALUES ($1, $2, $3, $4, $5) RETURNING id, review_version`,
    [source, `fixture-${randomUUID()}`, options.title ?? 'Fixture',
        options.description ?? null, options.status ?? 'draft'])).rows[0];
    if (options.lockedFields?.length) {
        await database.query('UPDATE resource_candidates SET locked_fields = $2::jsonb WHERE id = $1',
            [candidate.id, JSON.stringify(options.lockedFields)]);
    }
    return { sourceId: String(source), candidateId: String(candidate.id) };
}

function jobInput(candidateId: string, cacheKey: string, inputHash = BASE_PARTS.inputHash) {
    return {
        targetType: 'candidate' as const,
        targetId: candidateId,
        targetRevision: 'v1:raw:none',
        task: 'enrich' as const,
        cacheKey,
        inputHash,
        inputSnapshot: { text: 'L1: 标题: 示例', lines: ['标题: 示例'] },
        modelDigest: BASE_PARTS.modelDigest,
        promptVersion: BASE_PARTS.promptVersion,
        schemaVersion: BASE_PARTS.schemaVersion,
        redactionVersion: BASE_PARTS.redactionVersion,
        taxonomyVersion: BASE_PARTS.taxonomyVersion,
        maxAttempts: 3,
    };
}

test('M5 数据库：AI 三表落地且约束生效', async () => {
    await withAiScratchDatabase(async database => {
        const tables = (await database.query(`SELECT table_name FROM information_schema.tables
            WHERE table_schema = 'public' AND table_name LIKE 'resource_ai_%' ORDER BY table_name`)).rows
            .map((row: { table_name: string }) => row.table_name);
        assert.deepEqual(tables, ['resource_ai_inference_cache', 'resource_ai_jobs', 'resource_ai_suggestions']);

        // 建议只能挂在任务上；删除任务必须被 RESTRICT 拒绝（不得级联删除审计链）。
        const job = (await database.query(`INSERT INTO resource_ai_jobs
                (target_type, target_id, target_revision, task, cache_key, input_hash, prompt_version, schema_version,
                 redaction_version, taxonomy_version)
            VALUES ('candidate', $1, 'v1:raw:none', 'enrich', 'cache-key-1', $2, 'ai-prompt-v1', 'ai-schema-v1',
                    'ai-redact-v1', 'image-taxonomy-v1') RETURNING id`, [randomUUID(), 'b'.repeat(64)])).rows[0];
        await database.query(`INSERT INTO resource_ai_suggestions (job_id, target_type, target_id, field, value)
            VALUES ($1, 'candidate', $2, 'title', '"示例"'::jsonb)`, [job.id, randomUUID()]);
        await assert.rejects(database.query('DELETE FROM resource_ai_jobs WHERE id = $1', [job.id]), /foreign key/i);

        // 状态与任务类型枚举被强制。
        await assert.rejects(database.query(`UPDATE resource_ai_jobs SET status = 'unknown' WHERE id = $1`, [job.id]));
        await assert.rejects(database.query(`UPDATE resource_ai_jobs SET task = 'unknown' WHERE id = $1`, [job.id]));
    });
});

test('M5 数据库：业务任务按目标/修订/任务/缓存键幂等', async () => {
    await withAiScratchDatabase(async database => {
        const { candidateId } = await seedCandidate(database);
        const cacheKey = buildAiCacheKey({ ...BASE_PARTS, reuseScope: `source:${candidateId}` });
        const first = await enqueueAiJob(jobInput(candidateId, cacheKey), database);
        assert.equal(first.created, true);
        const second = await enqueueAiJob(jobInput(candidateId, cacheKey), database);
        assert.equal(second.created, false);
        assert.equal(second.job.id, first.job.id);
        assert.equal((await listAiJobs({ targetId: candidateId }, database)).length, 1);
    });
});

test('M5 数据库：推理缓存与业务任务分离，同一脱敏输入的不同候选各自有任务与建议', async () => {
    await withAiScratchDatabase(async database => {
        const first = await seedCandidate(database);
        const second = await seedCandidate(database);
        // 两个候选的脱敏输入相同 → 缓存键相同（同一复用范围内）。
        const parts = { ...BASE_PARTS, reuseScope: 'source:shared' };
        const cacheKey = buildAiCacheKey(parts);
        assert.equal(buildAiCacheKey({ ...parts, inputHash: 'c'.repeat(64) }) !== cacheKey, true);

        const firstJob = await enqueueAiJob(jobInput(first.candidateId, cacheKey), database);
        const secondJob = await enqueueAiJob(jobInput(second.candidateId, cacheKey), database);
        assert.notEqual(firstJob.job.id, secondJob.job.id, '不同候选必须各自有任务');
        assert.equal((await listAiJobs({ task: 'enrich' }, database)).length, 2);

        await writeAiCache(parts, { title: '示例标题' }, new Date(Date.now() + 60_000), database);
        const cached = await readAiCache(parts, database);
        assert.equal(cached?.payload.title, '示例标题');
        // 缓存表只有一行，业务任务表有两行：两者分离。
        const cacheRows = (await database.query('SELECT count(*)::int AS count FROM resource_ai_inference_cache')).rows[0].count;
        const jobRows = (await database.query('SELECT count(*)::int AS count FROM resource_ai_jobs')).rows[0].count;
        assert.equal(cacheRows, 1);
        assert.equal(jobRows, 2);

        // 换掉模型摘要 → 缓存键失效，必须重新推理。
        const otherParts = { ...parts, modelDigest: 'sha256:other-digest' };
        assert.equal(await readAiCache(otherParts, database), null);
    });
});

test('M5 数据库：领取使用 SKIP LOCKED + 租约，租约过期可回收', async () => {
    await withAiScratchDatabase(async database => {
        const { candidateId } = await seedCandidate(database);
        const cacheKey = buildAiCacheKey({ ...BASE_PARTS, reuseScope: `source:${candidateId}` });
        await enqueueAiJob(jobInput(candidateId, cacheKey), database);

        const claimed = await claimNextAiJob({ timeoutMs: 90_000 }, database);
        assert.ok(claimed);
        assert.equal(claimed?.status, 'running');
        assert.equal(claimed?.attempts, 1);
        assert.ok(claimed?.leaseExpiresAt, '领取必须写入租约');
        const leaseMs = new Date(claimed!.leaseExpiresAt!).getTime() - Date.now();
        assert.ok(leaseMs > 90_000, '租约必须长于模型超时');

        // 同一时刻另一个 worker 领不到同一任务（SKIP LOCKED）。
        const second = await claimNextAiJob({ timeoutMs: 90_000 }, database);
        assert.equal(second, null);

        // 租约过期后任务可被回收。
        await database.query('UPDATE resource_ai_jobs SET lease_expires_at = now() - interval \'1 minute\' WHERE id = $1',
            [claimed!.id]);
        const reclaimed = await claimNextAiJob({ timeoutMs: 90_000 }, database);
        assert.equal(reclaimed?.id, claimed!.id);
        assert.equal(reclaimed?.attempts, 2);
    });
});

test('M5 数据库：失败重试按退避排期，达到上限置 dead', async () => {
    await withAiScratchDatabase(async database => {
        const { candidateId } = await seedCandidate(database);
        const cacheKey = buildAiCacheKey({ ...BASE_PARTS, reuseScope: `source:${candidateId}` });
        const { job } = await enqueueAiJob(jobInput(candidateId, cacheKey), database);
        const claimed = await claimNextAiJob({ timeoutMs: 90_000 }, database);
        assert.equal(claimed?.id, job.id);

        const retry = await markAiJobFailed({
            jobId: job.id, attempts: claimed!.attempts, maxAttempts: claimed!.maxAttempts,
            retryable: true, errorCode: 'AI_PROVIDER_TIMEOUT', errorDetail: '超时',
        }, database);
        assert.equal(retry.status, 'failed');
        assert.ok(retry.backoffMs > 0);
        const afterFailure = await getAiJob(job.id, database);
        assert.equal(afterFailure?.status, 'failed');
        assert.equal(afterFailure?.errorCode, 'AI_PROVIDER_TIMEOUT');
        assert.ok(new Date(afterFailure!.availableAt).getTime() > Date.now(), '重试必须排期到未来');

        // 不可重试错误直接 dead。
        const dead = await markAiJobFailed({
            jobId: job.id, attempts: 1, maxAttempts: 3,
            retryable: false, errorCode: 'AI_OUTPUT_SCHEMA_INVALID', errorDetail: 'Schema 不合法',
        }, database);
        assert.equal(dead.status, 'dead');
        assert.equal((await getAiJob(job.id, database))?.status, 'dead');

        // 已被取代的任务不再可领取。
        await markAiJobSuperseded({ jobId: job.id, errorCode: 'AI_TARGET_REVISION_CHANGED', errorDetail: '目标变化' }, database);
        assert.equal((await getAiJob(job.id, database))?.status, 'dead');
    });
});

test('M5 数据库：建议只对 draft/reviewing 候选可采纳，人工锁定字段不被覆盖', async () => {
    await withAiScratchDatabase(async database => {
        const draft = await seedCandidate(database, {
            status: 'draft',
            lockedFields: ['description'],
            title: '人工标题',
            description: '人工简介',
        });
        const cacheKey = buildAiCacheKey({ ...BASE_PARTS, reuseScope: `source:${draft.sourceId}` });
        const { job } = await enqueueAiJob(jobInput(draft.candidateId, cacheKey), database);
        await markAiJobSucceeded({ jobId: job.id, result: { title: 'AI 标题' }, durationMs: 10 }, database);
        const suggestions = await insertAiSuggestions(database, {
            jobId: job.id,
            targetType: 'candidate',
            targetId: draft.candidateId,
            output: {
                title: { value: 'AI 标题', confidence: 0.9, evidence: [] },
                description: { value: 'AI 简介', confidence: 0.8, evidence: [] },
            },
            rejected: [],
        });
        assert.equal(suggestions.length, 2);

        const accepted = await acceptAiSuggestions({
            jobId: job.id,
            suggestionIds: suggestions.map(item => item.id),
            expectedReviewVersion: 1,
            actor: 'web:test',
        }, database);
        assert.equal(accepted.accepted.length, 1, '锁定字段必须被跳过');
        assert.equal(accepted.skipped.length, 1);
        assert.equal(accepted.skipped[0].reason, 'field_locked_by_operator');
        assert.equal(accepted.applied.title, 'AI 标题');

        const candidate = (await database.query(
            'SELECT title, description, review_version FROM resource_candidates WHERE id = $1', [draft.candidateId])).rows[0];
        assert.equal(candidate.title, 'AI 标题');
        assert.equal(candidate.description, '人工简介', '人工锁定字段不得被覆盖');
        assert.equal(Number(candidate.review_version), 2, '采纳必须递增复核版本');

        // 采纳写审计。
        const audit = (await database.query(
            `SELECT actor_type, action FROM resource_audit_events WHERE entity_id = $1`, [draft.candidateId])).rows;
        assert.equal(audit.length, 1);
        assert.equal(audit[0].action, 'ai_suggestion_accept');

        // 版本冲突 → 409。
        let conflict: unknown;
        try {
            await acceptAiSuggestions({
                jobId: job.id, suggestionIds: suggestions.map(item => item.id),
                expectedReviewVersion: 1, actor: 'web:test',
            }, database);
        } catch (error) { conflict = error; }
        assert.ok(conflict);
        assert.equal((conflict as { code: string }).code, 'AI_REVIEW_VERSION_CONFLICT');

        // 已批准候选不可采纳。
        const approved = await seedCandidate(database, { status: 'approved' });
        const approvedCacheKey = buildAiCacheKey({ ...BASE_PARTS, reuseScope: `source:${approved.sourceId}` });
        const approvedJob = await enqueueAiJob(jobInput(approved.candidateId, approvedCacheKey), database);
        await markAiJobSucceeded({ jobId: approvedJob.job.id, result: {}, durationMs: 1 }, database);
        const approvedSuggestions = await insertAiSuggestions(database, {
            jobId: approvedJob.job.id, targetType: 'candidate', targetId: approved.candidateId,
            output: { title: { value: 'x', confidence: 0.5, evidence: [] } }, rejected: [],
        });
        let notAdoptable: unknown;
        try {
            await acceptAiSuggestions({
                jobId: approvedJob.job.id, suggestionIds: approvedSuggestions.map(item => item.id), actor: 'web:test',
            }, database);
        } catch (error) { notAdoptable = error; }
        assert.ok(notAdoptable);
        assert.equal((notAdoptable as { code: string }).code, 'AI_TARGET_NOT_ADOPTABLE');
    });
});

test('M5 数据库：目标版本变化后建议标记 stale 且不可采纳', async () => {
    await withAiScratchDatabase(async database => {
        const { candidateId } = await seedCandidate(database, { status: 'reviewing' });
        const cacheKey = buildAiCacheKey({ ...BASE_PARTS, reuseScope: `source:${candidateId}` });
        const { job } = await enqueueAiJob(jobInput(candidateId, cacheKey), database);
        await markAiJobSucceeded({ jobId: job.id, result: { title: 'AI 标题' }, durationMs: 10 }, database);
        const suggestions = await insertAiSuggestions(database, {
            jobId: job.id, targetType: 'candidate', targetId: candidateId,
            output: { title: { value: 'AI 标题', confidence: 0.9, evidence: [] } }, rejected: [],
        });

        await markAiSuggestionsStale(job.id, database);
        const listed = await listAiJobSuggestions(job.id, database);
        assert.equal(listed[0].decision, 'stale');

        // 过时建议不可采纳：整次采纳跳过该建议，不写入候选。
        const staleAdopt = await acceptAiSuggestions({
            jobId: job.id, suggestionIds: suggestions.map(item => item.id), actor: 'web:test',
        }, database);
        assert.deepEqual(staleAdopt.accepted, []);
        assert.equal(staleAdopt.skipped.length, 1);
        assert.equal(staleAdopt.skipped[0].reason, 'AI_SUGGESTION_STALE');
        const candidate = (await database.query(
            'SELECT title FROM resource_candidates WHERE id = $1', [candidateId])).rows[0];
        assert.equal(candidate.title, 'Fixture', '过时建议不得写入候选');

        // 拒绝建议只允许 proposed/stale 状态。
        const rejected = await rejectAiSuggestions({
            jobId: job.id, suggestionIds: suggestions.map(item => item.id), actor: 'web:test',
        }, database);
        assert.deepEqual(rejected.rejected, suggestions.map(item => item.id));
    });
});
