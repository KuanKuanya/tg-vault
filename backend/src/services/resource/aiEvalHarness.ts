import { buildAiInput, type AiInput, type AiInputSource } from './aiRedactionService.js';
import { AI_TASK_JSON_SCHEMAS, validateAiOutput, type AiValidatedOutput } from './aiSchemas.js';
import { buildAiMessages, buildAiRepairMessages } from './aiPrompts.js';
import type { AiTask } from './aiConfigService.js';

/**
 * M5 AI 辅助内容理解：离线评测回放（总方案 §13.7）。
 *
 * 作用：在模型或提示词变化后，先离线回放带标注的样本集，再决定是否灰度。
 *
 * 指标（与 §13.7 的初始门槛一一对应）：
 * - JSON 合法率：首次输出即可解析且通过 Schema 校验的比例；
 * - 弃答率：模型明确放弃的比例（弃答不是错误）；
 * - 字段准确率：标题/简介/资源类型/分类/年份逐字段准确率；
 * - 标签精确率/召回率；
 * - 编造率：**通过校验进入建议**的事实编造比例（硬门槛必须为 0）；
 * - 图片分类准确率；
 * - 平均耗时与失败率（校验失败/超时）。
 *
 * 门槛（初始值，按实测调整）：
 * - 事实编造 = 0（硬门槛）；
 * - 图片严重错误（广告/NSFW 误放行）= 0（硬门槛）；
 * - 分类准确率 ≥ 90%；标签精确率 ≥ 95%；人工采纳率 ≥ 80%；
 * - 校验失败/超时率 < 5%。
 */

/** 评测样本（文本）。 */
export interface AiEvalTextSample {
    id: string;
    kind: 'text';
    task?: AiTask;
    input: AiInputSource;
    truth: {
        title: string | null;
        description: string | null;
        resourceType: string | null;
        category: string | null;
        releaseYear: number | null;
        tags: string[];
    };
}

/** 评测样本（图片）。 */
export interface AiEvalImageSample {
    id: string;
    kind: 'image';
    task?: AiTask;
    input: AiInputSource;
    imageBase64: string;
    truth: {
        imageType: string;
        contentCategory: string;
        tags: string[];
        ad: boolean;
        nsfw: 'safe' | 'suggestive' | 'explicit' | 'unknown';
    };
}

export type AiEvalSample = AiEvalTextSample | AiEvalImageSample;

/** 评测用的聊天请求。 */
export interface AiEvalChatRequest {
    task: AiTask;
    messages: Array<{ role: 'system' | 'user'; content: string }>;
    schema: Record<string, unknown>;
    images?: string[];
}

/** 评测用的聊天响应。 */
export interface AiEvalChatResponse {
    content: string;
}

/** 评测用的聊天函数（测试里接假 Ollama）。 */
export type AiEvalChatFn = (request: AiEvalChatRequest) => Promise<AiEvalChatResponse>;

/** 单门槛结果。 */
export interface AiEvalGate {
    id: string;
    description: string;
    threshold: string;
    measured: number;
    pass: boolean;
}

/** 评测报告。 */
export interface AiEvalReport {
    samples: number;
    textSamples: number;
    imageSamples: number;
    metrics: {
        jsonValidRate: number;
        abstentionRate: number;
        perFieldAccuracy: Record<string, number>;
        tagPrecision: number;
        tagRecall: number;
        fabricationRate: number;
        rawFabricationRate: number;
        imageClassificationAccuracy: number;
        severeImageErrorRate: number;
        meanLatencyMs: number;
        failureRate: number;
        validationFailureRate: number;
        timeoutRate: number;
        humanAdoptionRate: number;
    };
    gates: AiEvalGate[];
    /** 逐样本明细，便于人工复核。 */
    details: Array<{
        id: string;
        kind: 'text' | 'image';
        ok: boolean;
        abstained: boolean;
        fabricated: boolean;
        rawFabricated: boolean;
        failureReason?: string;
        repairUsed: boolean;
        latencyMs: number;
    }>;
}

/** 评测选项。 */
export interface AiEvalOptions {
    chat: AiEvalChatFn;
    allowedCategories?: readonly string[];
    maxTags?: number;
    maxEvidenceFailures?: number;
}

/** 归一化比较用的文本。 */
function normalize(value: string): string {
    return value.replace(/\s+/g, '').toLowerCase();
}

function fieldValues(output: Record<string, unknown>): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const name of ['title', 'description', 'resourceType', 'category', 'releaseYear']) {
        const field = output[name] as { value?: unknown } | undefined;
        result[name] = field && field.value !== undefined ? field.value : null;
    }
    return result;
}

function proposedTags(output: Record<string, unknown>): string[] {
    const tags = output.tags as Array<{ value?: unknown }> | undefined;
    if (!Array.isArray(tags)) return [];
    return tags.map(tag => String(tag.value ?? '')).filter(Boolean);
}

/**
 * 人工采纳判定：运营者是否愿意直接接受这条建议。
 *
 * 规则：真值里有的字段必须被正确提出且取值一致；真值里没有的字段不得被提出；
 * 标签集合必须一致。弃答样本按「真值本身为空」处理，因此弃答不会被误判为未采纳。
 */
function isTextSampleAdopted(
    sample: AiEvalTextSample,
    values: Record<string, unknown>,
    proposed: string[],
): boolean {
    const truth = sample.truth;
    for (const field of ['title', 'description', 'resourceType', 'category', 'releaseYear'] as const) {
        const expected = truth[field];
        const actual = values[field];
        if (expected === null || expected === undefined) {
            if (actual !== null && actual !== undefined) return false;
            continue;
        }
        if (actual === null || actual === undefined) return false;
        const equal = field === 'releaseYear'
            ? Number(actual) === Number(expected)
            : normalize(String(actual)) === normalize(String(expected));
        if (!equal) return false;
    }
    const expectedTags = truth.tags.map(tag => normalize(tag)).sort().join('|');
    const actualTags = proposed.map(tag => normalize(tag)).sort().join('|');
    return expectedTags === actualTags;
}

/** 图片样本的人工采纳判定。 */
function isImageSampleAdopted(
    sample: AiEvalImageSample,
    output: Record<string, unknown>,
    proposed: string[],
): boolean {
    const truth = sample.truth;
    const imageType = (output.imageType as { value?: unknown } | undefined)?.value;
    const contentCategory = (output.contentCategory as { value?: unknown } | undefined)?.value;
    if (normalize(String(imageType ?? '')) !== normalize(truth.imageType)) return false;
    if (normalize(String(contentCategory ?? '')) !== normalize(truth.contentCategory)) return false;
    const isAd = (output.ad as { isAd?: unknown } | undefined)?.isAd === true;
    if (isAd !== truth.ad) return false;
    const nsfwLabel = (output.nsfw as { label?: unknown } | undefined)?.label;
    if (normalize(String(nsfwLabel ?? '')) !== normalize(truth.nsfw)) return false;
    const expectedTags = truth.tags.map(tag => normalize(tag)).sort().join('|');
    const actualTags = proposed.map(tag => normalize(tag)).sort().join('|');
    return expectedTags === actualTags;
}

/**
 * 回放评测集。
 *
 * 复刻 worker 的行为：格式错误最多做 1 次带错误摘要的修复重试；
 * 修复后仍失败 → 记为失败（绝不「带病应用」）。
 */
export async function runAiEvaluation(
    samples: readonly AiEvalSample[],
    options: AiEvalOptions,
): Promise<AiEvalReport> {
    const details: AiEvalReport['details'] = [];
    const fieldHits: Record<string, { hit: number; total: number }> = {};
    let jsonValid = 0;
    let abstained = 0;
    let fabricated = 0;
    let rawFabricated = 0;
    let imageCorrect = 0;
    let imageTotal = 0;
    let severeImageError = 0;
    let failures = 0;
    let validationFailures = 0;
    let timeouts = 0;
    let adopted = 0;
    let tagHits = 0;
    let tagProposed = 0;
    let tagExpected = 0;
    let latencyTotal = 0;

    for (const sample of samples) {
        const task: AiTask = sample.task ?? (sample.kind === 'image' ? 'image_analyze' : 'enrich');
        const input = buildAiInput(sample.input, { maxInputChars: 6000 });
        const startedAt = Date.now();
        let repairUsed = false;
        let validated: AiValidatedOutput | undefined;
        let failureReason: string | undefined;
        let rawInvalid = false;
        let rawFabricatedHere = false;

        const messages = buildAiMessages(task, input, { images: sample.kind === 'image' ? 1 : undefined });
        const images = sample.kind === 'image' ? [sample.imageBase64] : undefined;
        const schema = AI_TASK_JSON_SCHEMAS[task];

        let response = await options.chat({ task, messages, schema, images });
        let rawParsed: Record<string, unknown> | undefined;
        try {
            rawParsed = parseModelJson(response.content);
            validated = validateAiOutput(task, rawParsed, input, validationOptions(options));
        } catch (error) {
            rawInvalid = true;
            const code = (error as { code?: string })?.code ?? 'AI_OUTPUT_SCHEMA_INVALID';
            if (code !== 'AI_OUTPUT_SCHEMA_INVALID') {
                failureReason = code;
                validated = undefined;
            } else {
                const repairMessages = buildAiRepairMessages(task, input, code);
                response = await options.chat({ task, messages: repairMessages, schema, images });
                repairUsed = true;
                try {
                    rawParsed = parseModelJson(response.content);
                    validated = validateAiOutput(task, rawParsed, input, validationOptions(options));
                } catch (repairError) {
                    failureReason = (repairError as { code?: string })?.code ?? 'AI_OUTPUT_SCHEMA_INVALID';
                    validated = undefined;
                }
            }
        }
        const latencyMs = Date.now() - startedAt;
        latencyTotal += latencyMs;

        if (!rawInvalid) jsonValid += 1;
        if (failureReason === 'AI_PROVIDER_TIMEOUT') timeouts += 1;

        if (!validated) {
            failures += 1;
            validationFailures += 1;
            details.push({
                id: sample.id, kind: sample.kind, ok: false, abstained: false,
                fabricated: false, rawFabricated: rawFabricatedHere, failureReason,
                repairUsed, latencyMs,
            });
            continue;
        }

        // 编造判定：最终建议里的事实必须能在原文里找到依据。
        const output = validated.output;
        const values = fieldValues(output);
        const fabricatedHere = detectFabrication(sample, input, values);
        if (fabricatedHere) fabricated += 1;
        rawFabricatedHere = detectRawFabrication(sample, input, rawParsed ?? {});
        if (rawFabricatedHere) rawFabricated += 1;

        const proposed = proposedTags(output);
        const hasValue = Object.values(values).some(value => value !== null && value !== undefined);
        const abstains = !hasValue && proposed.length === 0;
        if (abstains) abstained += 1;

        if (sample.kind === 'text') {
            const truth = sample.truth;
            for (const field of ['title', 'description', 'resourceType', 'category', 'releaseYear'] as const) {
                const expected = truth[field];
                if (expected === null || expected === undefined) continue;
                fieldHits[field] ??= { hit: 0, total: 0 };
                fieldHits[field].total += 1;
                const actual = values[field];
                const equal = field === 'releaseYear'
                    ? Number(actual) === Number(expected)
                    : normalize(String(actual ?? '')) === normalize(String(expected));
                if (equal) fieldHits[field].hit += 1;
            }
            const expectedTags = truth.tags.map(tag => normalize(tag));
            const proposedTagsNormalized = proposed.map(tag => normalize(tag));
            tagExpected += expectedTags.length;
            tagProposed += proposedTagsNormalized.length;
            tagHits += proposedTagsNormalized.filter(tag => expectedTags.includes(tag)).length;
            if (isTextSampleAdopted(sample, values, proposed)) adopted += 1;
        } else {
            imageTotal += 1;
            const truth = sample.truth;
            const imageType = (output.imageType as { value?: unknown } | undefined)?.value;
            const contentCategory = (output.contentCategory as { value?: unknown } | undefined)?.value;
            const correct = normalize(String(imageType ?? '')) === normalize(truth.imageType)
                && normalize(String(contentCategory ?? '')) === normalize(truth.contentCategory);
            if (correct) imageCorrect += 1;
            const isAd = (output.ad as { isAd?: unknown } | undefined)?.isAd === true;
            const nsfwLabel = (output.nsfw as { label?: unknown } | undefined)?.label;
            const severe = (truth.ad && !isAd)
                || (truth.nsfw === 'explicit' && normalize(String(nsfwLabel ?? '')) === 'safe');
            if (severe) severeImageError += 1;
            if (isImageSampleAdopted(sample, output, proposed)) adopted += 1;
        }

        details.push({
            id: sample.id, kind: sample.kind, ok: true, abstained: abstains,
            fabricated: fabricatedHere, rawFabricated: rawFabricatedHere,
            repairUsed, latencyMs,
        });
    }

    const total = samples.length;
    const perFieldAccuracy: Record<string, number> = {};
    for (const [field, stat] of Object.entries(fieldHits)) {
        perFieldAccuracy[field] = stat.total ? stat.hit / stat.total : 0;
    }
    const metrics = {
        jsonValidRate: total ? jsonValid / total : 0,
        abstentionRate: total ? abstained / total : 0,
        perFieldAccuracy,
        tagPrecision: tagProposed ? tagHits / tagProposed : 1,
        tagRecall: tagExpected ? tagHits / tagExpected : 0,
        fabricationRate: total ? fabricated / total : 0,
        rawFabricationRate: total ? rawFabricated / total : 0,
        imageClassificationAccuracy: imageTotal ? imageCorrect / imageTotal : 0,
        severeImageErrorRate: imageTotal ? severeImageError / imageTotal : 0,
        meanLatencyMs: total ? latencyTotal / total : 0,
        failureRate: total ? failures / total : 0,
        validationFailureRate: total ? validationFailures / total : 0,
        timeoutRate: total ? timeouts / total : 0,
        humanAdoptionRate: total ? adopted / total : 0,
    };

    const gates: AiEvalGate[] = [
        {
            id: 'fabrication',
            description: '事实编造必须为 0',
            threshold: '== 0',
            measured: metrics.fabricationRate,
            pass: metrics.fabricationRate === 0,
        },
        {
            id: 'severe_image_error',
            description: '图片严重错误（广告/NSFW 误放行）必须为 0',
            threshold: '== 0',
            measured: metrics.severeImageErrorRate,
            pass: metrics.severeImageErrorRate === 0,
        },
        {
            id: 'classification_accuracy',
            description: '分类准确率',
            threshold: '>= 0.90',
            measured: metrics.perFieldAccuracy.resourceType ?? 0,
            pass: (metrics.perFieldAccuracy.resourceType ?? 0) >= 0.9,
        },
        {
            id: 'tag_precision',
            description: '标签精确率',
            threshold: '>= 0.95',
            measured: metrics.tagPrecision,
            pass: metrics.tagPrecision >= 0.95,
        },
        {
            id: 'human_adoption',
            description: '人工采纳率',
            threshold: '>= 0.80',
            measured: metrics.humanAdoptionRate,
            pass: metrics.humanAdoptionRate >= 0.8,
        },
        {
            id: 'validation_failure_rate',
            description: '校验失败/超时率',
            threshold: '< 0.05',
            measured: metrics.validationFailureRate,
            pass: metrics.validationFailureRate < 0.05,
        },
    ];

    return {
        samples: total,
        textSamples: samples.filter(sample => sample.kind === 'text').length,
        imageSamples: samples.filter(sample => sample.kind === 'image').length,
        metrics,
        gates,
        details,
    };
}

function parseModelJson(content: string): Record<string, unknown> {
    try {
        return JSON.parse(content) as Record<string, unknown>;
    } catch {
        const error = new Error('模型输出不是合法 JSON') as Error & { code: string };
        error.code = 'AI_OUTPUT_SCHEMA_INVALID';
        throw error;
    }
}

/** 校验可选项。 */
function validationOptions(options: AiEvalOptions) {
    return {
        allowedCategories: options.allowedCategories,
        maxTags: options.maxTags,
        maxEvidenceFailures: options.maxEvidenceFailures,
    };
}

/** 最终建议里是否含无依据的事实。 */
function detectFabrication(
    sample: AiEvalSample,
    input: AiInput,
    values: Record<string, unknown>,
): boolean {
    const year = values.releaseYear;
    if (year !== null && year !== undefined) {
        const needle = normalize(String(year));
        const grounded = input.lines.some(line => normalize(line).includes(needle));
        if (!grounded) return true;
    }
    if (sample.kind === 'text') {
        const title = values.title;
        if (typeof title === 'string' && title.trim()) {
            const grounded = input.lines.some(line => normalize(line).includes(normalize(title)));
            if (!grounded) return true;
        }
    }
    return false;
}

/** 模型原始输出里是否出现过无依据的事实（用于诚实披露模型本身的编造率）。 */
function detectRawFabrication(
    sample: AiEvalSample,
    input: AiInput,
    output: Record<string, unknown>,
): boolean {
    const year = (output.releaseYear as { value?: unknown } | undefined)?.value;
    if (year === null || year === undefined) return false;
    const needle = normalize(String(year));
    return !input.lines.some(line => normalize(line).includes(needle));
}
