import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Pool, PoolClient } from 'pg';
import { withScratchDatabaseVersions } from '../../db/scratchDatabase.js';
import {
    assertReplayGatePassed, EVALUATION_CODES, getEvaluationRun, listEvaluationRuns, runEvaluationReplay,
    type EvaluationDb,
} from './evaluationReplayService.js';
import { upsertGrayRelease, type GrayReleaseInput } from './grayReleaseService.js';
import { resolveActionGate, savePolicy, setGate } from './automationGates.js';
import type { AiEvalChatFn, AiEvalSample } from './aiEvalHarness.js';
import type { AutomationPolicy } from './shadowEvaluator.js';

/**
 * M7-S4 回放门槛的数据库集成验收（隔离 PostgreSQL 16）。
 *
 * 覆盖：
 * - 回放运行落库（结论、指标、门槛、失败明细、阻断码都写进台账）；
 * - 重复 run_key 复用既有记录，不产生第二条；
 * - 未达标 ⇒ verdict='failed' 且 blocker_code='EVALUATION_GATE_FAILED'；
 * - assertReplayGatePassed：无通过记录抛稳定码，有通过记录放行；
 * - 灰度闸门接线：推进到 full 前必须先有通过的回放（写入口拒绝、读入口降级为复核）；
 * - 迁移表的 CHECK / UNIQUE 约束确实生效。
 *
 * 说明：本轮用**进程内假模型**（不发任何外部请求），未验证真实模型达标。
 */

const VERSIONS = ['2026121619'];
const PREFIX_THROUGH = '2026121618';

/** 只应用稳定前缀与本切片迁移的临时库。 */
function withM7Database(operation: (database: Pool) => Promise<void>): Promise<void> {
    return withScratchDatabaseVersions(VERSIONS, operation, { prefixThrough: PREFIX_THROUGH });
}

const ALLOWED_CATEGORIES = ['电视剧', '电影', '小说', '课程', '游戏', '软件', '动漫'];

interface TextFixture {
    id: string;
    title: string;
    summary: string;
    body: string[];
    truth: {
        title: string | null;
        description: string | null;
        resourceType: string | null;
        category: string | null;
        releaseYear: number | null;
        tags: string[];
    };
    fabricateTitle?: boolean;
}

const FIXTURES: TextFixture[] = [
    { id: 's01', title: '长安十二时辰', summary: '古装悬疑剧', body: ['第一集 故事开始', '2024年上映 高清 1080P'],
        truth: { title: '长安十二时辰', description: '古装悬疑剧', resourceType: '影视', category: '电视剧', releaseYear: 2024, tags: ['古装', '悬疑'] } },
    { id: 's02', title: '星河归途', summary: '玄幻修真小说', body: ['连载中 每周更新', '2023年完结'],
        truth: { title: '星河归途', description: '玄幻修真小说', resourceType: '小说', category: '小说', releaseYear: 2023, tags: ['玄幻', '修真'] } },
    { id: 's03', title: '数据分析实战', summary: '编程课程 附源码', body: ['共 32 讲', '2022年录制'],
        truth: { title: '数据分析实战', description: '编程课程 附源码', resourceType: '课程', category: '课程', releaseYear: 2022, tags: ['编程', '课程'] } },
    { id: 's04', title: '独立游戏合集', summary: '解谜游戏工具包', body: ['含 12 款独立游戏', '2021年整理'],
        truth: { title: '独立游戏合集', description: '解谜游戏工具包', resourceType: '游戏', category: '游戏', releaseYear: 2021, tags: ['解谜', '游戏'] } },
    { id: 's05', title: '桌面效率工具箱', summary: '绿色软件 免安装', body: ['Windows 版本', '2020年更新'],
        truth: { title: '桌面效率工具箱', description: '绿色软件 免安装', resourceType: '软件', category: '软件', releaseYear: 2020, tags: ['绿色软件', '工具'] } },
    { id: 's06', title: '山河故人', summary: '剧情电影', body: ['正片 1080P', '2019年上映'],
        truth: { title: '山河故人', description: '剧情电影', resourceType: '影视', category: '电影', releaseYear: 2019, tags: ['剧情', '电影'] } },
    { id: 's07', title: '重生之都市商战', summary: '短剧 竖屏', body: ['共 80 集', '2024年上线'],
        truth: { title: '重生之都市商战', description: '短剧 竖屏', resourceType: '影视', category: '电视剧', releaseYear: 2024, tags: ['短剧', '都市'] } },
    { id: 's08', title: '云端档案', summary: '国创动画', body: ['正片 12 集', '2023年开播'],
        truth: { title: '云端档案', description: '国创动画', resourceType: '影视', category: '动漫', releaseYear: 2023, tags: ['动画', '国创'] } },
    { id: 's09', title: '山海拾遗', summary: '纪录片', body: ['正片 6 集', '2022年上线'],
        truth: { title: '山海拾遗', description: '纪录片', resourceType: '影视', category: '电影', releaseYear: 2022, tags: ['纪录片'] } },
    { id: 's10', title: '编程入门手册', summary: '电子书', body: ['共 120 页', '2021年发布'],
        truth: { title: '编程入门手册', description: '电子书', resourceType: '课程', category: '课程', releaseYear: 2021, tags: ['编程', '电子书'] } },
];

function parseMaterialLines(userContent: string): string[] {
    const match = /<material>\n([\s\S]*?)\n<\/material>/.exec(userContent);
    if (!match) return [];
    return match[1].split('\n').map(line => line.replace(/^L\d+:\s*/, ''));
}

function evidenceFor(lines: string[], needle: string): Array<{ line: number; quote: string }> {
    const index = lines.findIndex(line => line.includes(needle));
    if (index < 0) return lines.length ? [{ line: 1, quote: lines[0] }] : [];
    return [{ line: index + 1, quote: needle }];
}

function buildResponse(fixture: TextFixture, lines: string[]): string {
    const truth = fixture.truth;
    return JSON.stringify({
        title: { value: fixture.fabricateTitle ? '完全虚构的作品名称' : truth.title, confidence: 0.9, evidence: evidenceFor(lines, truth.title ?? '') },
        description: { value: truth.description, confidence: 0.85, evidence: evidenceFor(lines, truth.description ?? '') },
        resourceType: { value: truth.resourceType, confidence: 0.9, evidence: evidenceFor(lines, truth.title ?? '') },
        category: { value: truth.category, confidence: 0.8, evidence: evidenceFor(lines, truth.description ?? '') },
        releaseYear: { value: truth.releaseYear, confidence: 0.9, evidence: truth.releaseYear ? evidenceFor(lines, String(truth.releaseYear)) : [] },
        tags: truth.tags.map(tag => ({ value: tag, confidence: 0.8, evidence: evidenceFor(lines, truth.title ?? '') })),
        flags: [],
        abstain: [],
    });
}

function fakeChat(fixtures: TextFixture[]): AiEvalChatFn {
    return async request => {
        const userContent = (request.messages ?? []).filter(message => message.role === 'user')
            .map(message => message.content).join('\n');
        const lines = parseMaterialLines(userContent);
        const fixture = fixtures.find(item => lines.some(line => line.includes(item.title)));
        if (!fixture) return { content: JSON.stringify({ abstain: ['没有匹配到样本'] }) };
        return { content: buildResponse(fixture, lines) };
    };
}

function toSamples(fixtures: TextFixture[]): AiEvalSample[] {
    return fixtures.map(fixture => ({
        id: fixture.id,
        kind: 'text',
        input: { title: fixture.title, summary: fixture.summary, body: fixture.body.join('\n') },
        truth: fixture.truth,
    }));
}

function replayInput(runKey: string, fixtures: TextFixture[] = FIXTURES) {
    return {
        task: 'enrich' as const,
        dataset: toSamples(fixtures),
        modelDigest: 'sha256:model-a',
        modelName: 'qwen2.5:7b-instruct',
        promptVersion: 'ai-prompt-v1',
        schemaVersion: 'ai-schema-v1',
        taxonomyVersion: 'image-taxonomy-v1',
        redactionVersion: 'ai-redact-v1',
        runKey,
        datasetVersion: 'dataset-v1',
        sourceScope: 'global',
        actor: 'test:db',
        allowedCategories: ALLOWED_CATEGORIES,
        chat: fakeChat(fixtures),
    };
}

/** 闸门链与策略的最小夹具。 */
const policy: AutomationPolicy = {
    scope: {
        siteKey: 'default', resourceTypes: ['课程'],
        validFrom: '2026-12-01T00:00:00Z', validUntil: '2027-01-01T00:00:00Z',
    },
    actions: { analyzeLocal: 'allow', copy: 'allow', redistribute: 'review' },
    rightsEvidence: {
        ref: '12345678-1234-4123-8123-123456789abc', actions: ['analyzeLocal', 'copy'],
        validFrom: '2026-12-01T00:00:00Z', validUntil: '2027-01-01T00:00:00Z',
    },
};

/** 只要求能执行 SQL 的最小接口（连接池与事务客户端都满足）。 */
interface SqlRunner {
    query(text: string, values?: unknown[]): Promise<{ rows: unknown[]; rowCount: number | null }>;
}

async function request(client: SqlRunner, id: string) {
    await client.query(`INSERT INTO resource_automation_requests
        (request_id, actor, idempotency_key, method, path, request_digest)
        VALUES ($1, 'web-admin', $1, 'POST', '/api/resource-automation/gates', $2)`,
    [id, `sha256:${'a'.repeat(64)}`]);
}

async function setGateRequest(database: Pool, input: Parameters<typeof setGate>[1], requestId: string) {
    const client = await database.connect();
    try {
        await client.query('BEGIN');
        await request(client, requestId);
        const result = await setGate(client, input, requestId);
        await client.query('COMMIT');
        return result;
    } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
    } finally { client.release(); }
}

async function grayReleaseRequest(database: Pool, body: GrayReleaseInput, requestId: string) {
    const client = await database.connect();
    try {
        await client.query('BEGIN');
        await request(client, requestId);
        const result = await upsertGrayRelease(client, body, requestId);
        await client.query('COMMIT');
        return result;
    } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
    } finally { client.release(); }
}

test('回放门槛：运行落库、幂等复用、结论与阻断码都写入台账', async () => {
    if (!process.env.DATABASE_URL) return;
    await withM7Database(async database => {
        const first = await runEvaluationReplay(database as unknown as EvaluationDb, replayInput('replay:db:passed'));
        assert.equal(first.reused, false);
        assert.equal(first.run.verdict, 'passed');
        assert.equal(first.run.blockerCode, null);
        assert.equal(first.run.sampleCount, 10);
        assert.equal(first.run.datasetSize, 10);
        assert.equal(first.run.failedCount, 0);

        const stored = await database.query(`SELECT verdict, blocker_code, task, dataset_size, sample_count,
                metrics, thresholds, failed_gates FROM resource_evaluation_runs WHERE run_key = $1`,
        ['replay:db:passed']);
        assert.equal(stored.rowCount, 1);
        assert.equal(stored.rows[0].verdict, 'passed');
        assert.equal(stored.rows[0].blocker_code, null);
        assert.equal(stored.rows[0].task, 'enrich');
        assert.equal(Number(stored.rows[0].dataset_size), 10);
        assert.equal(Number(stored.rows[0].sample_count), 10);
        assert.ok(stored.rows[0].metrics.fabricationRate !== undefined, '指标必须落库');
        assert.ok(stored.rows[0].thresholds.minSamples !== undefined, '本次使用的门槛必须落库');

        // 幂等：同 run_key 复用既有记录，不产生第二条。
        const second = await runEvaluationReplay(database as unknown as EvaluationDb, replayInput('replay:db:passed'));
        assert.equal(second.reused, true);
        assert.equal(second.run.id, first.run.id);
        const count = await database.query('SELECT count(*)::integer AS count FROM resource_evaluation_runs WHERE run_key = $1',
            ['replay:db:passed']);
        assert.equal(Number(count.rows[0].count), 1, '幂等命中不得产生第二条记录');

        // 详情与列表。
        const detail = await getEvaluationRun(database as unknown as EvaluationDb, first.run.id);
        assert.ok(detail);
        assert.equal(detail!.runKey, 'replay:db:passed');
        assert.equal(await getEvaluationRun(database as unknown as EvaluationDb, randomUUID()), null);
        const listed = await listEvaluationRuns(database as unknown as EvaluationDb, {
            task: 'enrich', verdict: 'passed', limit: 10, offset: 0,
        });
        assert.equal(listed.total, 1);
        assert.equal(listed.items.length, 1);
        const empty = await listEvaluationRuns(database as unknown as EvaluationDb, {
            task: 'ad_detect', limit: 10, offset: 0,
        });
        assert.equal(empty.total, 0);
    });
});

test('回放门槛：未达标时 verdict=failed 且 blocker_code 正确', async () => {
    if (!process.env.DATABASE_URL) return;
    await withM7Database(async database => {
        const fixtures = FIXTURES.map((fixture, index) => index === 3 ? { ...fixture, fabricateTitle: true } : fixture);
        const result = await runEvaluationReplay(database as unknown as EvaluationDb, replayInput('replay:db:failed', fixtures));
        assert.equal(result.run.verdict, 'failed');
        assert.equal(result.run.blockerCode, EVALUATION_CODES.gateFailed);
        assert.equal(result.run.blockerCode, 'EVALUATION_GATE_FAILED');
        assert.ok(result.run.failedGates.length > 0, '未达标门槛必须写入台账');
        const stored = await database.query('SELECT verdict, blocker_code, failed_gates FROM resource_evaluation_runs WHERE run_key = $1',
            ['replay:db:failed']);
        assert.equal(stored.rows[0].verdict, 'failed');
        assert.equal(stored.rows[0].blocker_code, 'EVALUATION_GATE_FAILED');
        assert.ok(Array.isArray(stored.rows[0].failed_gates));
        assert.ok(stored.rows[0].failed_gates.length > 0);
    });
});

test('回放闸门：没有通过记录时抛稳定错误码，有通过记录时放行', async () => {
    if (!process.env.DATABASE_URL) return;
    await withM7Database(async database => {
        await assert.rejects(
            assertReplayGatePassed(database as unknown as EvaluationDb, {
                task: 'enrich', modelDigest: 'sha256:model-a', promptVersion: 'ai-prompt-v1',
            }),
            (error: unknown) => {
                assert.equal((error as { code?: string }).code, EVALUATION_CODES.required);
                assert.equal((error as { code?: string }).code, 'EVALUATION_REPLAY_REQUIRED');
                return true;
            },
            '缺少回放评测必须明确失败',
        );

        // 有不达标的记录 ⇒ EVALUATION_REPLAY_FAILED（有证据但不达标）。
        const fixtures = FIXTURES.map((fixture, index) => index === 3 ? { ...fixture, fabricateTitle: true } : fixture);
        await runEvaluationReplay(database as unknown as EvaluationDb, replayInput('replay:db:gate-failed', fixtures));
        await assert.rejects(
            assertReplayGatePassed(database as unknown as EvaluationDb, {
                task: 'enrich', modelDigest: 'sha256:model-a', promptVersion: 'ai-prompt-v1',
            }),
            (error: unknown) => {
                assert.equal((error as { code?: string }).code, EVALUATION_CODES.failed);
                return true;
            },
            '不达标的回放不得放行',
        );

        // 有通过记录 ⇒ 放行。
        await runEvaluationReplay(database as unknown as EvaluationDb, replayInput('replay:db:gate-passed'));
        const passed = await assertReplayGatePassed(database as unknown as EvaluationDb, {
            task: 'enrich', modelDigest: 'sha256:model-a', promptVersion: 'ai-prompt-v1',
        });
        assert.equal(passed.verdict, 'passed');
        assert.equal(passed.runKey, 'replay:db:gate-passed');

        // 指定 run_key 时只看这一次。
        await assert.rejects(
            assertReplayGatePassed(database as unknown as EvaluationDb, {
                task: 'enrich', modelDigest: null, promptVersion: null, runKey: 'replay:db:gate-failed',
            }),
            (error: unknown) => {
                assert.equal((error as { code?: string }).code, EVALUATION_CODES.failed);
                return true;
            },
        );

        // 其它模型摘要不共享通过结论。
        await assert.rejects(
            assertReplayGatePassed(database as unknown as EvaluationDb, {
                task: 'enrich', modelDigest: 'sha256:model-b', promptVersion: 'ai-prompt-v1',
            }),
            (error: unknown) => {
                assert.equal((error as { code?: string }).code, EVALUATION_CODES.required);
                return true;
            },
            '模型变化必须重新回放',
        );
    });
});

test('灰度闸门：推进到 full 前必须先有通过的回放（写入口拒绝、读入口降级）', async () => {
    if (!process.env.DATABASE_URL) return;
    await withM7Database(async database => {
        const source = String((await database.query(`INSERT INTO resource_sources (kind, name)
            VALUES ('test', 'M7 evaluation gate') RETURNING id`)).rows[0].id);

        const saveClient = await database.connect();
        let policyRevisionId = '';
        try {
            await saveClient.query('BEGIN');
            await request(saveClient, '00000000-0000-4000-8000-000000000011');
            const saved = await savePolicy(saveClient, source, { expectedRevision: 0, policy, reason: 'm7 evaluation policy' },
                '00000000-0000-4000-8000-000000000011');
            policyRevisionId = saved.policyRevisionId;
            await saveClient.query('COMMIT');
        } catch (error) {
            await saveClient.query('ROLLBACK').catch(() => undefined);
            throw error;
        } finally { saveClient.release(); }

        for (const [index, scopeKey] of ['global', 'site:default', `source:${source}`].entries()) {
            await setGateRequest(database, {
                scopeKey, expectedGateVersion: 0, mode: 'full', reason: 'm7 evaluation gate',
                ...(scopeKey.startsWith('source:') ? { policyRevisionId, afterMessageId: 0 } : {}),
            }, `00000000-0000-4000-8000-00000000001${index + 2}`);
        }

        // 写入口：没有通过的回放评测时必须拒绝推进到 full。
        await assert.rejects(
            grayReleaseRequest(database, {
                scopeKey: `source:${source}`, action: 'copy', stage: 'full', reason: 'm7 evaluation gate',
            }, '00000000-0000-4000-8000-000000000015'),
            (error: unknown) => {
                assert.equal((error as { code?: string }).code, EVALUATION_CODES.required);
                return true;
            },
            '缺少回放评测时不得推进到 full',
        );

        // 读入口：即使存在灰度档，没有通过的回放评测也只能人工复核。
        await request(database, '00000000-0000-4000-8000-000000000016');
        await database.query(`INSERT INTO resource_action_gray_releases
            (scope_key, action, stage, rollout_percent, reason, created_by, request_id)
            VALUES ($1, 'copy', 'full', 0, 'm7 evaluation gate', 'web-admin', $2)`,
        [`source:${source}`, '00000000-0000-4000-8000-000000000016']);
        const client = await database.connect();
        try {
            const gated = await resolveActionGate(client, { scopeKey: `source:${source}`, action: 'copy', targetId: source });
            assert.equal(gated.decision, 'review', '没有通过的回放评测时不得放行');
            assert.equal(gated.reason, EVALUATION_CODES.required);
        } finally { client.release(); }

        // 有通过的回放评测后，放行。
        await runEvaluationReplay(database as unknown as EvaluationDb, replayInput('replay:db:gray-gate'));
        const release = await grayReleaseRequest(database, {
            scopeKey: `source:${source}`, action: 'copy', stage: 'full', reason: 'm7 evaluation gate',
        }, '00000000-0000-4000-8000-000000000017');
        assert.equal(release.stage, 'full');

        const allowedClient = await database.connect();
        try {
            const allowed = await resolveActionGate(allowedClient, { scopeKey: `source:${source}`, action: 'copy', targetId: source });
            assert.equal(allowed.decision, 'allow');
            assert.equal(allowed.reason, 'GRAY_STAGE_FULL');
        } finally { allowedClient.release(); }

        // 与模型无关的动作（本地解析）不要求回放。
        const localRelease = await grayReleaseRequest(database, {
            scopeKey: `source:${source}`, action: 'analyzeLocal', stage: 'full', reason: 'm7 local action',
        }, '00000000-0000-4000-8000-000000000018');
        assert.equal(localRelease.stage, 'full');
    });
});

test('回放台账：迁移表的 CHECK 与 UNIQUE 约束生效', async () => {
    if (!process.env.DATABASE_URL) return;
    await withM7Database(async database => {
        const base = {
            model_digest: 'sha256:x', model_name: 'm', prompt_version: 'p', schema_version: 's',
            taxonomy_version: 't', redaction_version: 'r', task: 'enrich', dataset_version: 'v1',
            dataset_size: 10, sample_count: 10, failed_count: 0, verdict: 'passed',
        };
        await assert.rejects(
            database.query(`INSERT INTO resource_evaluation_runs
                (run_key, model_digest, model_name, prompt_version, schema_version, taxonomy_version, redaction_version,
                 task, dataset_version, dataset_size, sample_count, failed_count, verdict)
                VALUES ('check-task', $1, $2, $3, $4, $5, $6, 'unknown_task', 'v1', 10, 10, 0, 'passed')`,
            [base.model_digest, base.model_name, base.prompt_version, base.schema_version, base.taxonomy_version, base.redaction_version]),
            '非法 task 必须被拒绝',
        );
        await assert.rejects(
            database.query(`INSERT INTO resource_evaluation_runs
                (run_key, model_digest, model_name, prompt_version, schema_version, taxonomy_version, redaction_version,
                 task, dataset_version, dataset_size, sample_count, failed_count, verdict)
                VALUES ('check-verdict', $1, $2, $3, $4, $5, $6, 'enrich', 'v1', 10, 10, 0, 'unknown')`,
            [base.model_digest, base.model_name, base.prompt_version, base.schema_version, base.taxonomy_version, base.redaction_version]),
            '非法 verdict 必须被拒绝',
        );
        await assert.rejects(
            database.query(`INSERT INTO resource_evaluation_runs
                (run_key, model_digest, model_name, prompt_version, schema_version, taxonomy_version, redaction_version,
                 task, dataset_version, dataset_size, sample_count, failed_count, verdict)
                VALUES ('check-size', $1, $2, $3, $4, $5, $6, 'enrich', 'v1', 0, 0, 0, 'passed')`,
            [base.model_digest, base.model_name, base.prompt_version, base.schema_version, base.taxonomy_version, base.redaction_version]),
            '空数据集必须被拒绝',
        );
        await assert.rejects(
            database.query(`INSERT INTO resource_evaluation_runs
                (run_key, model_digest, model_name, prompt_version, schema_version, taxonomy_version, redaction_version,
                 task, dataset_version, dataset_size, sample_count, failed_count, verdict, blocker_code)
                VALUES ('check-passed-blocker', $1, $2, $3, $4, $5, $6, 'enrich', 'v1', 10, 10, 0, 'passed', 'EVALUATION_GATE_FAILED')`,
            [base.model_digest, base.model_name, base.prompt_version, base.schema_version, base.taxonomy_version, base.redaction_version]),
            '通过时不得带阻断码',
        );
        await assert.rejects(
            database.query(`INSERT INTO resource_evaluation_runs
                (run_key, model_digest, model_name, prompt_version, schema_version, taxonomy_version, redaction_version,
                 task, dataset_version, dataset_size, sample_count, failed_count, verdict)
                VALUES ('check-failed-no-blocker', $1, $2, $3, $4, $5, $6, 'enrich', 'v1', 10, 10, 0, 'failed')`,
            [base.model_digest, base.model_name, base.prompt_version, base.schema_version, base.taxonomy_version, base.redaction_version]),
            '不通过时必须带阻断码',
        );
        await database.query(`INSERT INTO resource_evaluation_runs
            (run_key, model_digest, model_name, prompt_version, schema_version, taxonomy_version, redaction_version,
             task, dataset_version, dataset_size, sample_count, failed_count, verdict)
            VALUES ('check-unique', $1, $2, $3, $4, $5, $6, 'enrich', 'v1', 10, 10, 0, 'passed')`,
        [base.model_digest, base.model_name, base.prompt_version, base.schema_version, base.taxonomy_version, base.redaction_version]);
        await assert.rejects(
            database.query(`INSERT INTO resource_evaluation_runs
                (run_key, model_digest, model_name, prompt_version, schema_version, taxonomy_version, redaction_version,
                 task, dataset_version, dataset_size, sample_count, failed_count, verdict)
                VALUES ('check-unique', $1, $2, $3, $4, $5, $6, 'enrich', 'v1', 10, 10, 0, 'passed')`,
            [base.model_digest, base.model_name, base.prompt_version, base.schema_version, base.taxonomy_version, base.redaction_version]),
            '同一 run_key 只能有一条记录',
        );
    });
});
