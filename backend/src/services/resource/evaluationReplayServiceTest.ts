import assert from 'node:assert/strict';
import test from 'node:test';
import { runAiEvaluation, type AiEvalChatFn, type AiEvalSample } from './aiEvalHarness.js';
import {
    applyEvaluationThresholds, DEFAULT_EVALUATION_THRESHOLDS, EVALUATION_CODES, runEvaluationReplay,
    type EvaluationDb,
} from './evaluationReplayService.js';

/**
 * M7-S4 回放门槛单测（总方案 §13.7）。
 *
 * 覆盖：
 * - 全部门槛通过 ⇒ verdict='passed'；
 * - 任一门槛不达标 ⇒ verdict='failed' + blocker_code='EVALUATION_GATE_FAILED' + failed_gates 明细；
 * - 样本量不足 ⇒ verdict='inconclusive'（**不得**判成 passed）；
 * - 幂等：同 run_key 复用既有记录，不重复回放；
 * - 模型不可用 ⇒ 明确失败并给稳定码（不得返回 passed）。
 *
 * 说明：本轮用**进程内假模型**（不发任何外部请求），未验证真实模型达标。
 */

/** 假数据库：只实现本模块用到的两条语句。 */
class FakeEvaluationDb {
    readonly records = new Map<string, Record<string, unknown>>();
    insertCount = 0;

    async query(text: string, values: unknown[] = []): Promise<{ rows: unknown[]; rowCount: number | null }> {
        if (text.includes('INSERT INTO resource_evaluation_runs')) {
            this.insertCount += 1;
            const [runKey, modelDigest, modelName, promptVersion, schemaVersion, taxonomyVersion, redactionVersion,
                task, datasetVersion, datasetSize, sampleCount, failedCount, metrics, thresholds, verdict,
                failedGates, blockerCode, sourceScope, actor, requestId, detail] = values;
            if (this.records.has(String(runKey))) return { rows: [], rowCount: 0 };
            const now = new Date().toISOString();
            const row = {
                id: `00000000-0000-4000-8000-${String(this.records.size + 1).padStart(12, '0')}`,
                run_key: runKey, model_digest: modelDigest, model_name: modelName,
                prompt_version: promptVersion, schema_version: schemaVersion,
                taxonomy_version: taxonomyVersion, redaction_version: redactionVersion,
                task, dataset_version: datasetVersion, dataset_size: datasetSize,
                sample_count: sampleCount, failed_count: failedCount,
                metrics: JSON.parse(String(metrics)), thresholds: JSON.parse(String(thresholds)),
                verdict, failed_gates: JSON.parse(String(failedGates)), blocker_code: blockerCode,
                source_scope: sourceScope, evaluated_at: now, actor, request_id: requestId,
                detail: JSON.parse(String(detail)), created_at: now,
            };
            this.records.set(String(runKey), row);
            return { rows: [row], rowCount: 1 };
        }
        if (text.includes('FROM resource_evaluation_runs') && text.includes('WHERE run_key = $1')) {
            const row = this.records.get(String(values[0]));
            return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
        }
        throw new Error(`未预期的 SQL：${text}`);
    }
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
    /** 模型给出原文没有的标题（触发事实编造硬门槛）。 */
    fabricateTitle?: boolean;
}

const FIXTURES: TextFixture[] = [
    {
        id: 's01', title: '长安十二时辰', summary: '古装悬疑剧',
        body: ['第一集 故事开始', '2024年上映 高清 1080P'],
        truth: { title: '长安十二时辰', description: '古装悬疑剧', resourceType: '影视', category: '电视剧', releaseYear: 2024, tags: ['古装', '悬疑'] },
    },
    {
        id: 's02', title: '星河归途', summary: '玄幻修真小说',
        body: ['连载中 每周更新', '2023年完结'],
        truth: { title: '星河归途', description: '玄幻修真小说', resourceType: '小说', category: '小说', releaseYear: 2023, tags: ['玄幻', '修真'] },
    },
    {
        id: 's03', title: '数据分析实战', summary: '编程课程 附源码',
        body: ['共 32 讲', '2022年录制'],
        truth: { title: '数据分析实战', description: '编程课程 附源码', resourceType: '课程', category: '课程', releaseYear: 2022, tags: ['编程', '课程'] },
    },
    {
        id: 's04', title: '独立游戏合集', summary: '解谜游戏工具包',
        body: ['含 12 款独立游戏', '2021年整理'],
        truth: { title: '独立游戏合集', description: '解谜游戏工具包', resourceType: '游戏', category: '游戏', releaseYear: 2021, tags: ['解谜', '游戏'] },
    },
    {
        id: 's05', title: '桌面效率工具箱', summary: '绿色软件 免安装',
        body: ['Windows 版本', '2020年更新'],
        truth: { title: '桌面效率工具箱', description: '绿色软件 免安装', resourceType: '软件', category: '软件', releaseYear: 2020, tags: ['绿色软件', '工具'] },
    },
    {
        id: 's06', title: '山河故人', summary: '剧情电影',
        body: ['正片 1080P', '2019年上映'],
        truth: { title: '山河故人', description: '剧情电影', resourceType: '影视', category: '电影', releaseYear: 2019, tags: ['剧情', '电影'] },
    },
    {
        id: 's07', title: '重生之都市商战', summary: '短剧 竖屏',
        body: ['共 80 集', '2024年上线'],
        truth: { title: '重生之都市商战', description: '短剧 竖屏', resourceType: '影视', category: '电视剧', releaseYear: 2024, tags: ['短剧', '都市'] },
    },
    {
        id: 's08', title: '云端档案', summary: '国创动画',
        body: ['正片 12 集', '2023年开播'],
        truth: { title: '云端档案', description: '国创动画', resourceType: '影视', category: '动漫', releaseYear: 2023, tags: ['动画', '国创'] },
    },
    {
        id: 's09', title: '山海拾遗', summary: '纪录片',
        body: ['正片 6 集', '2022年上线'],
        truth: { title: '山海拾遗', description: '纪录片', resourceType: '影视', category: '电影', releaseYear: 2022, tags: ['纪录片'] },
    },
    {
        id: 's10', title: '编程入门手册', summary: '电子书',
        body: ['共 120 页', '2021年发布'],
        truth: { title: '编程入门手册', description: '电子书', resourceType: '课程', category: '课程', releaseYear: 2021, tags: ['编程', '电子书'] },
    },
];

/** 从用户消息里解析出编号行（与 buildAiInput 的行号一致）。 */
function parseMaterialLines(userContent: string): string[] {
    const match = /<material>\n([\s\S]*?)\n<\/material>/.exec(userContent);
    if (!match) return [];
    return match[1].split('\n').map(line => line.replace(/^L\d+:\s*/, ''));
}

/** 为某个值找一条有效证据。 */
function evidenceFor(lines: string[], needle: string): Array<{ line: number; quote: string }> {
    const index = lines.findIndex(line => line.includes(needle));
    if (index < 0) return lines.length ? [{ line: 1, quote: lines[0] }] : [];
    return [{ line: index + 1, quote: needle }];
}

/** 构造合法的 enrich 输出。 */
function buildResponse(fixture: TextFixture, lines: string[]): string {
    const truth = fixture.truth;
    const titleValue = fixture.fabricateTitle ? '完全虚构的作品名称' : truth.title;
    return JSON.stringify({
        title: { value: titleValue, confidence: 0.9, evidence: evidenceFor(lines, truth.title ?? '') },
        description: { value: truth.description, confidence: 0.85, evidence: evidenceFor(lines, truth.description ?? '') },
        resourceType: { value: truth.resourceType, confidence: 0.9, evidence: evidenceFor(lines, truth.title ?? '') },
        category: { value: truth.category, confidence: 0.8, evidence: evidenceFor(lines, truth.description ?? '') },
        releaseYear: {
            value: truth.releaseYear,
            confidence: 0.9,
            evidence: truth.releaseYear ? evidenceFor(lines, String(truth.releaseYear)) : [],
        },
        tags: truth.tags.map(tag => ({ value: tag, confidence: 0.8, evidence: evidenceFor(lines, truth.title ?? '') })),
        flags: [],
        abstain: [],
    });
}

/** 假模型：按样本 id 返回对应输出。 */
function fakeChat(fixtures: TextFixture[], calls: { count: number }): AiEvalChatFn {
    return async request => {
        calls.count += 1;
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

function baseInput(overrides: Partial<Parameters<typeof runEvaluationReplay>[1]> = {}) {
    const fixtures = FIXTURES;
    const calls = { count: 0 };
    return {
        fixtures,
        calls,
        input: {
            task: 'enrich' as const,
            dataset: toSamples(fixtures),
            modelDigest: 'sha256:model-a',
            modelName: 'qwen2.5:7b-instruct',
            promptVersion: 'ai-prompt-v1',
            schemaVersion: 'ai-schema-v1',
            taxonomyVersion: 'image-taxonomy-v1',
            redactionVersion: 'ai-redact-v1',
            runKey: 'replay:sha256:model-a:ai-prompt-v1:dataset-v1',
            datasetVersion: 'dataset-v1',
            sourceScope: 'global',
            actor: 'test:unit',
            allowedCategories: ALLOWED_CATEGORIES,
            chat: fakeChat(fixtures, calls),
            ...overrides,
        },
    };
}

test('回放门槛：全部门槛通过时判定为 passed', async () => {
    const db = new FakeEvaluationDb() as unknown as EvaluationDb;
    const { input } = baseInput();
    const result = await runEvaluationReplay(db, input);

    assert.equal(result.reused, false);
    assert.equal(result.run.verdict, 'passed');
    assert.equal(result.run.blockerCode, null, '通过时不得带 blocker_code');
    assert.equal(result.run.sampleCount, 10);
    assert.equal(result.run.failedCount, 0);
    assert.equal(result.run.failedGates.length, 0);
    assert.equal(result.run.task, 'enrich');
    assert.equal(result.run.modelDigest, 'sha256:model-a');
    assert.ok(result.gates.length > 0);
    assert.ok(result.gates.every(gate => gate.pass), '全部门槛必须通过');
});

test('回放门槛：任一门槛不达标时判定为 failed 并给出稳定错误码与明细', async () => {
    const db = new FakeEvaluationDb() as unknown as EvaluationDb;
    const fixtures = FIXTURES.map((fixture, index) => index === 3 ? { ...fixture, fabricateTitle: true } : fixture);
    const calls = { count: 0 };
    const result = await runEvaluationReplay(db, {
        ...baseInput().input,
        dataset: toSamples(fixtures),
        runKey: 'replay:sha256:model-a:ai-prompt-v1:dataset-failed',
        chat: fakeChat(fixtures, calls),
    });

    assert.equal(result.run.verdict, 'failed');
    assert.equal(result.run.blockerCode, EVALUATION_CODES.gateFailed);
    assert.equal(result.run.blockerCode, 'EVALUATION_GATE_FAILED');
    assert.ok(result.run.failedGates.length > 0, '必须记录未达标的门槛');
    const fabrication = result.run.failedGates.find(gate => gate.id === 'fabrication');
    assert.ok(fabrication, '编造硬门槛必须出现在未达标明细里');
    assert.ok(Number(fabrication!.measured) > 0);
});

test('回放门槛：样本量不足时判定为 inconclusive，绝不判成 passed', async () => {
    const db = new FakeEvaluationDb() as unknown as EvaluationDb;
    const fixtures = FIXTURES.slice(0, 4);
    const calls = { count: 0 };
    const result = await runEvaluationReplay(db, {
        ...baseInput().input,
        dataset: toSamples(fixtures),
        runKey: 'replay:sha256:model-a:ai-prompt-v1:dataset-small',
        chat: fakeChat(fixtures, calls),
    });

    assert.equal(result.run.sampleCount, 4);
    assert.notEqual(result.run.verdict, 'passed', '样本量不足不得判成 passed');
    assert.equal(result.run.verdict, 'inconclusive');
    assert.equal(result.run.blockerCode, EVALUATION_CODES.inconclusive);
    assert.equal(result.run.blockerCode, 'EVALUATION_INCONCLUSIVE');
    assert.ok(result.gates.every(gate => gate.pass), '门槛本身通过，但样本量不足仍不得放行');
});

test('回放门槛：幂等键命中时复用既有记录且不重复回放', async () => {
    const db = new FakeEvaluationDb();
    const { input, calls } = baseInput();
    const first = await runEvaluationReplay(db as unknown as EvaluationDb, input);
    const callsAfterFirst = calls.count;
    const second = await runEvaluationReplay(db as unknown as EvaluationDb, input);

    assert.equal(first.reused, false);
    assert.equal(second.reused, true);
    assert.equal(second.run.id, first.run.id, '必须复用同一条运行记录');
    assert.equal(calls.count, callsAfterFirst, '幂等命中不得再次调用模型');
    assert.equal(db.insertCount, 1, '幂等命中不得产生第二条记录');
});

test('回放门槛：模型不可用时明确失败并给稳定错误码', async () => {
    const db = new FakeEvaluationDb() as unknown as EvaluationDb;
    const result = await runEvaluationReplay(db, {
        ...baseInput().input,
        runKey: 'replay:sha256:model-a:ai-prompt-v1:dataset-unavailable',
        chat: async () => { throw Object.assign(new Error('模型不可用'), { code: 'AI_PROVIDER_UNREACHABLE' }); },
    });

    assert.equal(result.run.verdict, 'failed');
    assert.notEqual(result.run.verdict, 'passed', '模型不可用不得返回 passed');
    assert.equal(result.run.blockerCode, EVALUATION_CODES.runFailed);
    assert.equal(result.run.blockerCode, 'EVALUATION_RUN_FAILED');
    assert.equal(result.run.failedCount, result.run.datasetSize);
    assert.equal((result.run.detail as { errorCode?: string }).errorCode, 'AI_PROVIDER_UNREACHABLE');
});

test('回放门槛：默认门槛与 harness 自身的判定逐项一致（不另起一套评测算法）', async () => {
    const calls = { count: 0 };
    const report = await runAiEvaluation(toSamples(FIXTURES), {
        chat: fakeChat(FIXTURES, calls),
        allowedCategories: ALLOWED_CATEGORIES,
    });
    const applied = applyEvaluationThresholds(report, undefined);
    assert.deepEqual(applied, report.gates, '未覆盖门槛时必须直接沿用 harness 的判定');
    assert.deepEqual(DEFAULT_EVALUATION_THRESHOLDS, {
        fabrication: 0, severeImageError: 0, classificationAccuracy: 0.9,
        tagPrecision: 0.95, humanAdoption: 0.8, validationFailureRate: 0.05, minSamples: 10,
    });
});

test('回放门槛：覆盖门槛时按覆盖值重算该门槛，其余门槛沿用 harness 判定', async () => {
    const calls = { count: 0 };
    const fixtures = FIXTURES.map((fixture, index) => index === 3 ? { ...fixture, fabricateTitle: true } : fixture);
    const report = await runAiEvaluation(toSamples(fixtures), {
        chat: fakeChat(fixtures, calls),
        allowedCategories: ALLOWED_CATEGORIES,
    });
    // 默认门槛下人工采纳率 0.9 已通过；收紧到 0.95 后必须不通过。
    const defaultGates = applyEvaluationThresholds(report, undefined);
    assert.equal(defaultGates.find(gate => gate.id === 'human_adoption')!.pass, true);

    const strict = applyEvaluationThresholds(report, { humanAdoption: 0.95 });
    const adoption = strict.find(gate => gate.id === 'human_adoption');
    assert.ok(adoption);
    assert.equal(adoption!.pass, false, '人工采纳率未达覆盖值时必须不通过');
    assert.equal(adoption!.threshold, '>= 0.95');
    const fabrication = strict.find(gate => gate.id === 'fabrication');
    assert.deepEqual(fabrication, report.gates.find(gate => gate.id === 'fabrication'), '未覆盖的门槛不得变化');
});
