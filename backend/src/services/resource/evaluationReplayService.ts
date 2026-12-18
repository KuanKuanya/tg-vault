import type { Pool, PoolClient } from 'pg';
import { AutomationError } from './automationError.js';
import {
    runAiEvaluation,
    type AiEvalChatFn,
    type AiEvalGate,
    type AiEvalReport,
    type AiEvalSample,
} from './aiEvalHarness.js';
import type { AiTask } from './aiConfigService.js';

/**
 * M7-S4 回放门槛：离线回放评测的运行台账与灰度闸门（总方案 §13.7）。
 *
 * 语义：「模型或提示词变化先回放评测再灰度」。
 *
 * - 指标与门槛判定**复用** M5 的 aiEvalHarness（不另起一套评测算法）：
 *   本模块只负责「取样本集 → 调 harness → 记录台账 → 供闸门消费」；
 * - 幂等：run_key（replay:{model_digest}:{prompt_version}:{dataset_version}）已存在时
 *   复用既有运行记录并返回 reused=true，**不重复回放**；
 * - 判定：verdict ∈ passed / failed / inconclusive。
 *   任一门槛不达标 ⇒ failed + blocker_code='EVALUATION_GATE_FAILED' + failed_gates 明细；
 *   样本量不足无法判定 ⇒ inconclusive（**绝不**判成 passed）；
 *   评测运行本身失败（模型不可用等）⇒ failed + blocker_code='EVALUATION_RUN_FAILED'。
 * - 闸门：assertReplayGatePassed 是「先回放再灰度」的执行点，
 *   没有 verdict='passed' 的评测运行 ⇒ 抛稳定错误码，绝不静默放行。
 *
 * 边界：**绝不在数据库事务内调用模型**。runEvaluationReplay 先在事务外跑完回放，
 * 再单独落库；调用方必须传入连接池（或非事务客户端）。
 */

/** 可回放评测的 AI 任务（与 aiConfigService.AI_TASKS 保持一致）。 */
export const EVALUATION_TASKS = ['enrich', 'ad_detect', 'dedup_compare', 'image_analyze', 'embedding', 'qa'] as const;
export type EvaluationTask = typeof EVALUATION_TASKS[number];

/** 判定结论。 */
export const EVALUATION_VERDICTS = ['passed', 'failed', 'inconclusive'] as const;
export type EvaluationVerdict = typeof EVALUATION_VERDICTS[number];

/** 稳定错误码（写台账用 blocker_code，抛错用 code）。 */
export const EVALUATION_CODES = {
    /** 缺少通过的回放评测（没有证据）。 */
    required: 'EVALUATION_REPLAY_REQUIRED',
    /** 有回放评测但未通过（不达标）。 */
    failed: 'EVALUATION_REPLAY_FAILED',
    /** 门槛未达标。 */
    gateFailed: 'EVALUATION_GATE_FAILED',
    /** 样本量不足，无法判定。 */
    inconclusive: 'EVALUATION_INCONCLUSIVE',
    /** 回放运行本身失败（模型不可用等）。 */
    runFailed: 'EVALUATION_RUN_FAILED',
    /** AI 全局开关未开启，无法回放。 */
    aiDisabled: 'EVALUATION_AI_DISABLED',
} as const;

/** 读取句柄：连接池与事务客户端都提供 query。 */
export type EvaluationDb = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

/** 门槛项（可覆盖 harness 的默认门槛；未给出的项沿用 harness 自身的判定）。 */
export interface EvaluationThresholds {
    /** 事实编造率上限（硬门槛，默认 0）。 */
    fabrication?: number;
    /** 图片严重错误率上限（硬门槛，默认 0）。 */
    severeImageError?: number;
    /** 分类准确率下限（默认 0.9）。 */
    classificationAccuracy?: number;
    /** 标签精确率下限（默认 0.95）。 */
    tagPrecision?: number;
    /** 人工采纳率下限（默认 0.8）。 */
    humanAdoption?: number;
    /** 校验失败/超时率上限（不含，默认 0.05）。 */
    validationFailureRate?: number;
    /** 判定所需的最少样本数（不足 ⇒ inconclusive，默认 10）。 */
    minSamples?: number;
}

/** 默认门槛（总方案 §13.7 的初始建议值）。 */
export const DEFAULT_EVALUATION_THRESHOLDS: Required<Omit<EvaluationThresholds, 'minSamples'>> & { minSamples: number } = {
    fabrication: 0,
    severeImageError: 0,
    classificationAccuracy: 0.9,
    tagPrecision: 0.95,
    humanAdoption: 0.8,
    validationFailureRate: 0.05,
    minSamples: 10,
};

/** 一条回放评测运行记录。 */
export interface EvaluationRunRecord {
    id: string;
    runKey: string;
    modelDigest: string;
    modelName: string;
    promptVersion: string;
    schemaVersion: string;
    taxonomyVersion: string;
    redactionVersion: string;
    task: AiTask;
    datasetVersion: string;
    datasetSize: number;
    sampleCount: number;
    failedCount: number;
    metrics: Record<string, unknown>;
    thresholds: Record<string, unknown>;
    verdict: EvaluationVerdict;
    failedGates: Array<Record<string, unknown>>;
    blockerCode: string | null;
    sourceScope: string | null;
    evaluatedAt: string;
    actor: string;
    requestId: string | null;
    detail: Record<string, unknown>;
    createdAt: string;
}

/** 回放输入。 */
export interface EvaluationReplayInput {
    /** 被评测的 AI 任务。 */
    task: AiTask;
    /** 评测样本集（带标注）。 */
    dataset: readonly AiEvalSample[];
    /** 模型摘要（真实模型不可达时用 'unavailable' 占位并记入 detail）。 */
    modelDigest: string;
    /** 模型名。 */
    modelName: string;
    /** 提示词版本。 */
    promptVersion: string;
    /** 输出 Schema 版本。 */
    schemaVersion: string;
    /** 分类法版本。 */
    taxonomyVersion: string;
    /** 脱敏版本。 */
    redactionVersion: string;
    /** 本次使用的门槛。 */
    thresholds?: EvaluationThresholds;
    /** 幂等键：replay:{model_digest}:{prompt_version}:{dataset_version}。 */
    runKey: string;
    /** 数据集版本（写进台账，便于追溯同一批样本）。 */
    datasetVersion?: string | null;
    /** 灰度来源范围（可选）。 */
    sourceScope?: string | null;
    /** 操作者。 */
    actor: string;
    /** 请求 ID（可选）。 */
    requestId?: string | null;
    /** 模型调用（必须在事务外执行）。 */
    chat: AiEvalChatFn;
    /** 允许的分类（透传给 harness）。 */
    allowedCategories?: readonly string[];
    /** 标签数量上限（透传给 harness）。 */
    maxTags?: number;
    /** 证据缺失容忍度（透传给 harness）。 */
    maxEvidenceFailures?: number;
}

/** 回放结果。 */
export interface EvaluationReplayResult {
    run: EvaluationRunRecord;
    /** 是否复用了既有运行记录（幂等命中 ⇒ 不重复回放）。 */
    reused: boolean;
    /** 本次的门槛判定明细。 */
    gates: AiEvalGate[];
}

/** 闸门查询条件。 */
export interface ReplayGateQuery {
    /** 被评测的 AI 任务。 */
    task: AiTask;
    /** 模型摘要；null 表示不限定模型。 */
    modelDigest: string | null;
    /** 提示词版本；null 表示不限定。 */
    promptVersion: string | null;
    /** 指定某一次运行（run_key）；给出时只看这一次。 */
    runKey?: string | null;
}

/** 闸门判定结果（不抛错的版本）。 */
export interface ReplayGateStatus {
    passed: boolean;
    /** 未通过时的稳定错误码。 */
    code: string | null;
    /** 命中的（通过的）运行记录。 */
    run: EvaluationRunRecord | null;
    /** 最近一次运行记录（用于说明「为什么不通过」）。 */
    latest: EvaluationRunRecord | null;
}

/** 列表过滤条件。 */
export interface EvaluationRunFilters {
    task?: AiTask | null;
    verdict?: EvaluationVerdict | null;
    from?: string | null;
    to?: string | null;
    modelDigest?: string | null;
    promptVersion?: string | null;
    runKey?: string | null;
    sourceScope?: string | null;
    limit: number;
    offset: number;
}

interface EvaluationRow {
    id: string;
    run_key: string;
    model_digest: string;
    model_name: string;
    prompt_version: string;
    schema_version: string;
    taxonomy_version: string;
    redaction_version: string;
    task: string;
    dataset_version: string;
    dataset_size: number;
    sample_count: number;
    failed_count: number;
    metrics: Record<string, unknown>;
    thresholds: Record<string, unknown>;
    verdict: string;
    failed_gates: Array<Record<string, unknown>>;
    blocker_code: string | null;
    source_scope: string | null;
    evaluated_at: Date | string;
    actor: string;
    request_id: string | null;
    detail: Record<string, unknown>;
    created_at: Date | string;
}

const COLUMNS = `id, run_key, model_digest, model_name, prompt_version, schema_version, taxonomy_version,
    redaction_version, task, dataset_version, dataset_size, sample_count, failed_count, metrics, thresholds,
    verdict, failed_gates, blocker_code, source_scope, evaluated_at, actor, request_id, detail, created_at`;

function iso(value: Date | string): string {
    return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapRow(row: EvaluationRow): EvaluationRunRecord {
    return {
        id: String(row.id),
        runKey: row.run_key,
        modelDigest: row.model_digest,
        modelName: row.model_name,
        promptVersion: row.prompt_version,
        schemaVersion: row.schema_version,
        taxonomyVersion: row.taxonomy_version,
        redactionVersion: row.redaction_version,
        task: row.task as AiTask,
        datasetVersion: row.dataset_version,
        datasetSize: Number(row.dataset_size),
        sampleCount: Number(row.sample_count),
        failedCount: Number(row.failed_count),
        metrics: row.metrics ?? {},
        thresholds: row.thresholds ?? {},
        verdict: row.verdict as EvaluationVerdict,
        failedGates: row.failed_gates ?? [],
        blockerCode: row.blocker_code ?? null,
        sourceScope: row.source_scope ?? null,
        evaluatedAt: iso(row.evaluated_at),
        actor: row.actor,
        requestId: row.request_id ?? null,
        detail: row.detail ?? {},
        createdAt: iso(row.created_at),
    };
}

/**
 * 门槛规则表：把 harness 的门槛 id 映射到指标与比较方向。
 *
 * 比较方向与 aiEvalHarness 内部完全一致（上限用 <= / <，下限用 >=），
 * 因此用默认门槛时本模块的判定结果与 harness 的 gates 逐项相同。
 */
interface GateRule {
    /** harness 的门槛 id。 */
    gateId: string;
    /** 覆盖项的键名。 */
    key: keyof Omit<EvaluationThresholds, 'minSamples'>;
    metric: (metrics: AiEvalReport['metrics']) => number;
    compare: (measured: number, bound: number) => boolean;
    describe: (bound: number) => string;
}

const GATE_RULES: GateRule[] = [
    {
        gateId: 'fabrication',
        key: 'fabrication',
        metric: metrics => metrics.fabricationRate,
        compare: (measured, bound) => measured <= bound,
        describe: bound => `<= ${bound}`,
    },
    {
        gateId: 'severe_image_error',
        key: 'severeImageError',
        metric: metrics => metrics.severeImageErrorRate,
        compare: (measured, bound) => measured <= bound,
        describe: bound => `<= ${bound}`,
    },
    {
        gateId: 'classification_accuracy',
        key: 'classificationAccuracy',
        metric: metrics => metrics.perFieldAccuracy.resourceType ?? 0,
        compare: (measured, bound) => measured >= bound,
        describe: bound => `>= ${bound}`,
    },
    {
        gateId: 'tag_precision',
        key: 'tagPrecision',
        metric: metrics => metrics.tagPrecision,
        compare: (measured, bound) => measured >= bound,
        describe: bound => `>= ${bound}`,
    },
    {
        gateId: 'human_adoption',
        key: 'humanAdoption',
        metric: metrics => metrics.humanAdoptionRate,
        compare: (measured, bound) => measured >= bound,
        describe: bound => `>= ${bound}`,
    },
    {
        gateId: 'validation_failure_rate',
        key: 'validationFailureRate',
        metric: metrics => metrics.validationFailureRate,
        compare: (measured, bound) => measured < bound,
        describe: bound => `< ${bound}`,
    },
];

/**
 * 应用门槛覆盖。
 *
 * 未覆盖的门槛**直接沿用 harness 自己的判定**（不重算，避免出现第二套评测算法）；
 * 只有被显式覆盖的门槛才按覆盖值重算。
 */
export function applyEvaluationThresholds(report: AiEvalReport, thresholds?: EvaluationThresholds): AiEvalGate[] {
    const overrides = thresholds ?? {};
    return report.gates.map(gate => {
        const rule = GATE_RULES.find(item => item.gateId === gate.id);
        if (!rule) return gate;
        const bound = overrides[rule.key];
        if (bound === undefined || !Number.isFinite(bound)) return gate;
        const measured = rule.metric(report.metrics);
        return { ...gate, threshold: rule.describe(bound), measured, pass: rule.compare(measured, bound) };
    });
}

/** 校验回放输入（缺能力一律明确失败）。 */
function validateInput(input: EvaluationReplayInput): void {
    if (!EVALUATION_TASKS.includes(input.task)) throw new AutomationError('INVALID_INPUT', undefined, 'task 无效');
    if (!input.dataset || input.dataset.length < 1) throw new AutomationError('INVALID_INPUT', undefined, '评测样本集不能为空');
    if (input.dataset.length > 500) throw new AutomationError('INVALID_INPUT', undefined, '评测样本集不得超过 500 条');
    if (typeof input.runKey !== 'string' || !input.runKey.trim() || input.runKey.length > 300) {
        throw new AutomationError('INVALID_INPUT', undefined, 'runKey 无效');
    }
    if (typeof input.modelDigest !== 'string' || !input.modelDigest.trim() || input.modelDigest.length > 300) {
        throw new AutomationError('INVALID_INPUT', undefined, 'modelDigest 无效');
    }
    if (typeof input.modelName !== 'string' || !input.modelName.trim() || input.modelName.length > 300) {
        throw new AutomationError('INVALID_INPUT', undefined, 'modelName 无效');
    }
    for (const [name, value] of [
        ['promptVersion', input.promptVersion],
        ['schemaVersion', input.schemaVersion],
        ['taxonomyVersion', input.taxonomyVersion],
        ['redactionVersion', input.redactionVersion],
    ] as const) {
        if (typeof value !== 'string' || !value.trim() || value.length > 100) {
            throw new AutomationError('INVALID_INPUT', undefined, `${name} 无效`);
        }
    }
    if (typeof input.actor !== 'string' || !input.actor.trim() || input.actor.length > 100) {
        throw new AutomationError('INVALID_INPUT', undefined, 'actor 无效');
    }
    if (typeof input.chat !== 'function') throw new AutomationError('INVALID_INPUT', undefined, '缺少模型调用');
    const thresholds = input.thresholds ?? {};
    for (const [name, value] of Object.entries(thresholds)) {
        if (value !== undefined && (!Number.isFinite(value) || value < 0 || value > 1)) {
            throw new AutomationError('INVALID_INPUT', undefined, `门槛 ${name} 无效`);
        }
    }
    if (thresholds.minSamples !== undefined
        && (!Number.isSafeInteger(thresholds.minSamples) || thresholds.minSamples < 1 || thresholds.minSamples > 500)) {
        throw new AutomationError('INVALID_INPUT', undefined, '门槛 minSamples 无效');
    }
}

/** 按 run_key 读取既有运行记录。 */
async function findRunByKey(db: EvaluationDb, runKey: string): Promise<EvaluationRunRecord | null> {
    const result = await db.query<EvaluationRow>(`SELECT ${COLUMNS} FROM resource_evaluation_runs WHERE run_key = $1`, [runKey]);
    return result.rows[0] ? mapRow(result.rows[0]) : null;
}

/**
 * 跑一次回放评测并落台账。
 *
 * 顺序（**绝不在数据库事务内调用模型**）：
 * 1. 幂等检查：run_key 已存在 ⇒ 直接复用既有记录，不重复回放；
 * 2. 回放：调用 harness（模型调用在事务外）；
 * 3. 落库：写台账；并发同键时以先写入者为准（复用既有记录）。
 */
export async function runEvaluationReplay(db: EvaluationDb, input: EvaluationReplayInput): Promise<EvaluationReplayResult> {
    validateInput(input);

    const existing = await findRunByKey(db, input.runKey);
    if (existing) {
        return { run: existing, reused: true, gates: [] };
    }

    const thresholds = input.thresholds ?? {};
    const minSamples = thresholds.minSamples ?? DEFAULT_EVALUATION_THRESHOLDS.minSamples;
    const datasetSize = input.dataset.length;

    let report: AiEvalReport | null = null;
    let runError: { code: string; message: string } | null = null;
    try {
        report = await runAiEvaluation(input.dataset, {
            chat: input.chat,
            allowedCategories: input.allowedCategories,
            maxTags: input.maxTags,
            maxEvidenceFailures: input.maxEvidenceFailures,
        });
    } catch (error) {
        const typed = error as { code?: string; message?: string };
        runError = {
            code: typed?.code ?? 'EVALUATION_RUN_ERROR',
            message: String(typed?.message ?? '回放运行失败').slice(0, 500),
        };
    }

    let verdict: EvaluationVerdict;
    let blockerCode: string | null;
    let gates: AiEvalGate[] = [];
    let metrics: Record<string, unknown> = {};
    let sampleCount = 0;
    let failedCount = 0;

    if (!report) {
        // 回放运行本身失败（模型不可用等）：明确失败并给稳定码，绝不返回 passed。
        verdict = 'failed';
        blockerCode = EVALUATION_CODES.runFailed;
        sampleCount = datasetSize;
        failedCount = datasetSize;
        metrics = { errorCode: runError?.code ?? 'EVALUATION_RUN_ERROR' };
    } else {
        gates = applyEvaluationThresholds(report, thresholds);
        const failedGates = gates.filter(gate => !gate.pass);
        sampleCount = report.samples;
        failedCount = report.details.filter(detail => !detail.ok).length;
        metrics = { ...report.metrics } as Record<string, unknown>;
        if (failedGates.length > 0) {
            verdict = 'failed';
            blockerCode = EVALUATION_CODES.gateFailed;
        } else if (report.samples < minSamples) {
            // 样本量不足无法判定：绝不判成 passed。
            verdict = 'inconclusive';
            blockerCode = EVALUATION_CODES.inconclusive;
        } else {
            verdict = 'passed';
            blockerCode = null;
        }
        metrics = { ...metrics, failedGateCount: failedGates.length };
    }

    const failedGates = gates.filter(gate => !gate.pass)
        .map(gate => ({ id: gate.id, description: gate.description, threshold: gate.threshold, measured: gate.measured }));
    const detail: Record<string, unknown> = {
        gates,
        ...(report ? {
            textSamples: report.textSamples,
            imageSamples: report.imageSamples,
            samples: report.details.slice(0, 500).map(item => ({
                id: item.id, kind: item.kind, ok: item.ok, abstained: item.abstained,
                fabricated: item.fabricated, failureReason: item.failureReason ?? null, repairUsed: item.repairUsed,
            })),
        } : {}),
        ...(runError ? { errorCode: runError.code, errorMessage: runError.message } : {}),
    };

    const saved = await db.query<EvaluationRow>(`INSERT INTO resource_evaluation_runs
        (run_key, model_digest, model_name, prompt_version, schema_version, taxonomy_version, redaction_version,
         task, dataset_version, dataset_size, sample_count, failed_count, metrics, thresholds, verdict,
         failed_gates, blocker_code, source_scope, actor, request_id, detail)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14::jsonb, $15, $16::jsonb,
                $17, $18, $19, $20, $21::jsonb)
        ON CONFLICT (run_key) DO NOTHING
        RETURNING ${COLUMNS}`,
    [input.runKey, input.modelDigest, input.modelName, input.promptVersion, input.schemaVersion,
        input.taxonomyVersion, input.redactionVersion, input.task,
        input.datasetVersion ?? input.runKey, datasetSize, sampleCount, failedCount,
        JSON.stringify(metrics), JSON.stringify({ ...DEFAULT_EVALUATION_THRESHOLDS, ...thresholds }),
        verdict, JSON.stringify(failedGates), blockerCode, input.sourceScope ?? null,
        input.actor, input.requestId ?? null, JSON.stringify(detail)]);

    if (!saved.rowCount) {
        const concurrent = await findRunByKey(db, input.runKey);
        if (!concurrent) throw new AutomationError('EVALUATION_REPLAY_FAILED', undefined, '回放记录写入失败');
        return { run: concurrent, reused: true, gates: [] };
    }
    return { run: mapRow(saved.rows[0]), reused: false, gates };
}

/**
 * 判定回放闸门（不抛错版本）。
 *
 * - 指定 runKey ⇒ 只看这一次；
 * - 否则取该 (task, model, prompt) 组合最近一条 verdict='passed' 的运行；
 * - 没有通过记录时：存在同口径的运行 ⇒ EVALUATION_REPLAY_FAILED（不达标），
 *   完全没有任何运行 ⇒ EVALUATION_REPLAY_REQUIRED（缺证据）。
 */
export async function checkReplayGate(db: EvaluationDb, query: ReplayGateQuery): Promise<ReplayGateStatus> {
    if (query.runKey) {
        const run = await findRunByKey(db, query.runKey);
        if (!run) return { passed: false, code: EVALUATION_CODES.required, run: null, latest: null };
        if (run.verdict === 'passed') return { passed: true, code: null, run, latest: run };
        return { passed: false, code: EVALUATION_CODES.failed, run: null, latest: run };
    }

    const passed = await db.query<EvaluationRow>(`SELECT ${COLUMNS} FROM resource_evaluation_runs
        WHERE task = $1 AND verdict = 'passed'
          AND ($2::text IS NULL OR model_digest = $2)
          AND ($3::text IS NULL OR prompt_version = $3)
        ORDER BY evaluated_at DESC, created_at DESC LIMIT 1`,
    [query.task, query.modelDigest ?? null, query.promptVersion ?? null]);
    if (passed.rows[0]) {
        const run = mapRow(passed.rows[0]);
        return { passed: true, code: null, run, latest: run };
    }

    const latest = await db.query<EvaluationRow>(`SELECT ${COLUMNS} FROM resource_evaluation_runs
        WHERE task = $1
          AND ($2::text IS NULL OR model_digest = $2)
          AND ($3::text IS NULL OR prompt_version = $3)
        ORDER BY evaluated_at DESC, created_at DESC LIMIT 1`,
    [query.task, query.modelDigest ?? null, query.promptVersion ?? null]);
    if (latest.rows[0]) {
        return { passed: false, code: EVALUATION_CODES.failed, run: null, latest: mapRow(latest.rows[0]) };
    }
    return { passed: false, code: EVALUATION_CODES.required, run: null, latest: null };
}

/**
 * 灰度闸门断言：给定 (task, model, prompt) 组合，必须存在 verdict='passed' 的回放评测。
 *
 * 没有通过记录 ⇒ 抛稳定错误码（EVALUATION_REPLAY_REQUIRED / EVALUATION_REPLAY_FAILED）。
 */
export async function assertReplayGatePassed(db: EvaluationDb, query: ReplayGateQuery): Promise<EvaluationRunRecord> {
    const status = await checkReplayGate(db, query);
    if (status.passed && status.run) return status.run;
    const code = status.code ?? EVALUATION_CODES.required;
    if (code === EVALUATION_CODES.failed) {
        throw new AutomationError(code, undefined, `回放评测未通过（${status.latest?.verdict ?? 'unknown'}），禁止灰度`);
    }
    throw new AutomationError(code, undefined, '缺少已通过的回放评测，禁止灰度');
}

/** 按条件分页读取回放运行台账。 */
export async function listEvaluationRuns(db: EvaluationDb, filters: EvaluationRunFilters) {
    const limit = Math.max(1, Math.min(100, Math.trunc(filters.limit) || 20));
    const offset = Math.max(0, Math.trunc(filters.offset) || 0);
    const items = await db.query<EvaluationRow>(`SELECT ${COLUMNS} FROM resource_evaluation_runs
        WHERE ($1::text IS NULL OR task = $1)
          AND ($2::text IS NULL OR verdict = $2)
          AND ($3::text IS NULL OR model_digest = $3)
          AND ($4::text IS NULL OR prompt_version = $4)
          AND ($5::text IS NULL OR run_key = $5)
          AND ($6::text IS NULL OR source_scope = $6)
          AND ($7::timestamptz IS NULL OR evaluated_at >= $7)
          AND ($8::timestamptz IS NULL OR evaluated_at < $8)
        ORDER BY evaluated_at DESC, created_at DESC LIMIT $9 OFFSET $10`,
    [filters.task ?? null, filters.verdict ?? null, filters.modelDigest ?? null, filters.promptVersion ?? null,
        filters.runKey ?? null, filters.sourceScope ?? null, filters.from ?? null, filters.to ?? null, limit, offset]);
    const total = await db.query<{ count: number }>(`SELECT count(*)::integer AS count FROM resource_evaluation_runs
        WHERE ($1::text IS NULL OR task = $1)
          AND ($2::text IS NULL OR verdict = $2)
          AND ($3::text IS NULL OR model_digest = $3)
          AND ($4::text IS NULL OR prompt_version = $4)
          AND ($5::text IS NULL OR run_key = $5)
          AND ($6::text IS NULL OR source_scope = $6)
          AND ($7::timestamptz IS NULL OR evaluated_at >= $7)
          AND ($8::timestamptz IS NULL OR evaluated_at < $8)`,
    [filters.task ?? null, filters.verdict ?? null, filters.modelDigest ?? null, filters.promptVersion ?? null,
        filters.runKey ?? null, filters.sourceScope ?? null, filters.from ?? null, filters.to ?? null]);
    return {
        items: items.rows.map(mapRow),
        total: Number(total.rows[0].count),
        limit,
        offset,
    };
}

/** 读取单条回放运行详情。 */
export async function getEvaluationRun(db: EvaluationDb, id: string): Promise<EvaluationRunRecord | null> {
    const result = await db.query<EvaluationRow>(`SELECT ${COLUMNS} FROM resource_evaluation_runs WHERE id = $1`, [id]);
    return result.rows[0] ? mapRow(result.rows[0]) : null;
}

/** 按幂等键（run_key）读取回放运行记录。 */
export async function getEvaluationRunByKey(db: EvaluationDb, runKey: string): Promise<EvaluationRunRecord | null> {
    return findRunByKey(db, runKey);
}
