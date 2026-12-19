import { z } from 'zod';
import type { AiTask } from './aiConfigService.js';
import { findForbiddenContent, normalizeForEvidence, type AiForbiddenKind, type AiInput } from './aiRedactionService.js';

/**
 * M5 AI 辅助内容理解：模型输出校验（总方案 §13.5）。
 *
 * 校验分六层（顺序即安全语义）：
 *  1. Zod strict()：拒绝未知字段，并校验类型、枚举、长度、数量与数值范围；
 *  2. 证据校验：证据行号必须存在于输入，quote 必须与该行规范化后匹配；
 *     证据失败累计到阈值即整条拒绝（默认阈值 1，即首次失败即拒绝）；
 *  3. 禁止内容：生成文本不得出现 URL、网盘路径、提取码、@username、站外联系方式与自然人身份信息，
 *     命中则拒绝该字段并记录原因；
 *  4. 事实一致性：年份必须在原文/证据中出现；分类/类型/标签走白名单；
 *     新标签短词、去重、数量上限；图片标签必须在词表内；
 *  5. 隐私：模型不得识别自然人或输出敏感个人属性；nsfw/广告/水印只作治理提示；
 *  6. 证据不足时保留 abstain，不允许「带病应用」。
 *
 * 解析失败、超时、证据不足一律拒绝，绝不当作「默认通过」。
 */

/**
 * 提示词版本（变更必须使推理缓存键失效）。
 *
 * 唯一来源在 aiPrompts：这里只做转发，避免两处版本号各改各的、缓存键与提示词对不上。
 */
export { AI_PROMPT_VERSION } from './aiPrompts.js';
/** 输出 Schema 版本（变更必须使推理缓存键失效）。 */
export const AI_SCHEMA_VERSION = 'ai-schema-v1';

/** 资源类型白名单（与既有规则枚举保持一致）。 */
export const AI_RESOURCE_TYPES = ['影视', '课程', '游戏', '小说', '软件', '通用资源'] as const;

/** 图片类型白名单（总方案 §13.5）。 */
export const AI_IMAGE_TYPES = ['封面', '海报', '剧照', '截图', '漫画页', '壁纸', '素材', '广告', '其他'] as const;

/** 图片题材白名单。 */
export const AI_IMAGE_CONTENT_CATEGORIES = ['影视', '动漫', '游戏', '风景', '人物', '插画', '其他'] as const;

/** NSFW 提示标签（只作治理提示，不自动处置）。 */
export const AI_NSFW_LABELS = ['safe', 'suggestive', 'explicit', 'unknown'] as const;

/** 提示标记类型。 */
export const AI_FLAG_TYPES = ['ad', 'promo', 'risk', 'mismatch', 'missing_info'] as const;

/** 图片标签词表（image-taxonomy-v1）。图片标签必须命中该词表。 */
export const AI_IMAGE_TAXONOMY: readonly string[] = [
    '古装', '现代', '都市', '悬疑', '爱情', '喜剧', '动作', '科幻', '战争', '校园',
    '游戏画面', '录屏', '聊天记录', '海报', '封面', '宣传图', '合集', '单张',
    '风景', '城市', '室内', '人物特写', '多人合影', '二次元', '写实', '插画',
    '竖版', '横版', '方形', '高清', '标清', '模糊', '水印',
];

/** 单条证据。 */
export interface AiEvidence {
    line: number;
    quote: string;
}

/** 校验失败（带稳定错误码）。 */
export class AiValidationError extends Error {
    readonly statusCode: number;
    readonly code: string;
    readonly details: Record<string, unknown>;

    constructor(code: string, message: string, statusCode = 422, details: Record<string, unknown> = {}) {
        super(message);
        this.name = 'AiValidationError';
        this.code = code;
        this.statusCode = statusCode;
        this.details = details;
    }
}

const confidenceSchema = z.number().min(0).max(1);
const evidenceSchema = z.object({
    line: z.number().int().min(1).max(100000),
    quote: z.string().min(1).max(300),
}).strict();

const textFieldSchema = z.object({
    value: z.string().max(400).nullable(),
    confidence: confidenceSchema,
    evidence: z.array(evidenceSchema).max(5),
}).strict();

const enumFieldSchema = z.object({
    value: z.enum(AI_RESOURCE_TYPES).nullable(),
    confidence: confidenceSchema,
    evidence: z.array(evidenceSchema).max(5),
}).strict();

const yearFieldSchema = z.object({
    value: z.number().int().min(1900).max(2100).nullable(),
    confidence: confidenceSchema,
    evidence: z.array(evidenceSchema).max(5),
}).strict();

const tagSchema = z.object({
    value: z.string().min(1).max(24),
    confidence: confidenceSchema,
    evidence: z.array(evidenceSchema).max(5),
}).strict();

const flagSchema = z.object({
    type: z.enum(AI_FLAG_TYPES),
    detail: z.string().max(300),
    evidence: z.array(evidenceSchema).max(5),
}).strict();

/** 文本整理输出 Schema（总方案 §13.5 示例的严格化版本）。 */
export const enrichOutputSchema = z.object({
    title: textFieldSchema,
    description: textFieldSchema,
    resourceType: enumFieldSchema,
    category: textFieldSchema,
    releaseYear: yearFieldSchema,
    tags: z.array(tagSchema).max(12),
    flags: z.array(flagSchema).max(12),
    abstain: z.array(z.string().max(120)).max(6),
}).strict();

/** 图片理解输出 Schema。 */
export const imageAnalyzeOutputSchema = z.object({
    imageType: z.object({ value: z.enum(AI_IMAGE_TYPES), confidence: confidenceSchema }).strict(),
    contentCategory: z.object({ value: z.enum(AI_IMAGE_CONTENT_CATEGORIES), confidence: confidenceSchema }).strict(),
    tags: z.array(z.object({ value: z.string().min(1).max(24), confidence: confidenceSchema }).strict()).max(12),
    ocr: z.object({ text: z.string().max(600), hasPromo: z.boolean(), confidence: confidenceSchema }).strict(),
    quality: z.object({
        score: z.number().min(0).max(1),
        blurry: z.boolean(),
        tooSmall: z.boolean(),
        watermark: z.boolean(),
    }).strict(),
    ad: z.object({ isAd: z.boolean(), confidence: confidenceSchema }).strict(),
    nsfw: z.object({ label: z.enum(AI_NSFW_LABELS), confidence: confidenceSchema }).strict(),
    description: z.object({ value: z.string().max(400).nullable(), confidence: confidenceSchema }).strict(),
    abstain: z.array(z.string().max(120)).max(6),
}).strict();

/** 广告检测输出 Schema。 */
export const adDetectOutputSchema = z.object({
    isAd: z.object({ value: z.boolean(), confidence: confidenceSchema }).strict(),
    flags: z.array(flagSchema).max(12),
    abstain: z.array(z.string().max(120)).max(6),
}).strict();

/** 重复比较输出 Schema（只产生绑定建议或案例提示，不直接归并）。 */
export const dedupCompareOutputSchema = z.object({
    sameWork: z.object({ value: z.boolean().nullable(), confidence: confidenceSchema, evidence: z.array(evidenceSchema).max(5) }).strict(),
    versionDifference: z.object({ value: z.string().max(200).nullable(), confidence: confidenceSchema }).strict(),
    abstain: z.array(z.string().max(120)).max(6),
}).strict();

/** 发布前一致性检查输出 Schema（不替代规则检查）。 */
export const qaOutputSchema = z.object({
    consistent: z.object({ value: z.boolean().nullable(), confidence: confidenceSchema }).strict(),
    issues: z.array(z.object({ type: z.enum(AI_FLAG_TYPES), detail: z.string().max(300) }).strict()).max(12),
    abstain: z.array(z.string().max(120)).max(6),
}).strict();

/** 向量输出 Schema（embedding 任务）。 */
export const embeddingOutputSchema = z.object({
    vector: z.array(z.number().finite()).min(8).max(8192),
}).strict();

/** 每个任务对应的输出 Schema。 */
export const AI_TASK_SCHEMAS: Record<AiTask, z.ZodType> = {
    enrich: enrichOutputSchema,
    ad_detect: adDetectOutputSchema,
    dedup_compare: dedupCompareOutputSchema,
    image_analyze: imageAnalyzeOutputSchema,
    embedding: embeddingOutputSchema,
    qa: qaOutputSchema,
};

/**
 * 供 Ollama `format` 使用的 JSON Schema。
 *
 * 手写而不是从 Zod 推导：Ollama 的结构化输出必须是一份稳定的、可版本化的 JSON Schema，
 * 而 Zod 的推导结果会随内部实现漂移，导致缓存键语义与实际请求体不一致。
 */
export const AI_TASK_JSON_SCHEMAS: Record<AiTask, Record<string, unknown>> = {
    enrich: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'description', 'resourceType', 'category', 'releaseYear', 'tags', 'flags', 'abstain'],
        properties: {
            title: textFieldJsonSchema(),
            description: textFieldJsonSchema(),
            resourceType: {
                type: 'object',
                additionalProperties: false,
                required: ['value', 'confidence', 'evidence'],
                properties: {
                    value: { type: ['string', 'null'], enum: [...AI_RESOURCE_TYPES, null] },
                    confidence: { type: 'number', minimum: 0, maximum: 1 },
                    evidence: { type: 'array', items: evidenceJsonSchema(), maxItems: 5 },
                },
            },
            category: textFieldJsonSchema(),
            releaseYear: {
                type: 'object',
                additionalProperties: false,
                required: ['value', 'confidence', 'evidence'],
                properties: {
                    value: { type: ['integer', 'null'], minimum: 1900, maximum: 2100 },
                    confidence: { type: 'number', minimum: 0, maximum: 1 },
                    evidence: { type: 'array', items: evidenceJsonSchema(), maxItems: 5 },
                },
            },
            tags: {
                type: 'array',
                maxItems: 12,
                items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['value', 'confidence', 'evidence'],
                    properties: {
                        value: { type: 'string', minLength: 1, maxLength: 24 },
                        confidence: { type: 'number', minimum: 0, maximum: 1 },
                        evidence: { type: 'array', items: evidenceJsonSchema(), maxItems: 5 },
                    },
                },
            },
            flags: {
                type: 'array',
                maxItems: 12,
                items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['type', 'detail', 'evidence'],
                    properties: {
                        type: { type: 'string', enum: [...AI_FLAG_TYPES] },
                        detail: { type: 'string', maxLength: 300 },
                        evidence: { type: 'array', items: evidenceJsonSchema(), maxItems: 5 },
                    },
                },
            },
            abstain: { type: 'array', maxItems: 6, items: { type: 'string', maxLength: 120 } },
        },
    },
    ad_detect: {
        type: 'object',
        additionalProperties: false,
        required: ['isAd', 'flags', 'abstain'],
        properties: {
            isAd: {
                type: 'object',
                additionalProperties: false,
                required: ['value', 'confidence'],
                properties: { value: { type: 'boolean' }, confidence: { type: 'number', minimum: 0, maximum: 1 } },
            },
            flags: {
                type: 'array',
                maxItems: 12,
                items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['type', 'detail', 'evidence'],
                    properties: {
                        type: { type: 'string', enum: [...AI_FLAG_TYPES] },
                        detail: { type: 'string', maxLength: 300 },
                        evidence: { type: 'array', items: evidenceJsonSchema(), maxItems: 5 },
                    },
                },
            },
            abstain: { type: 'array', maxItems: 6, items: { type: 'string', maxLength: 120 } },
        },
    },
    dedup_compare: {
        type: 'object',
        additionalProperties: false,
        required: ['sameWork', 'versionDifference', 'abstain'],
        properties: {
            sameWork: {
                type: 'object',
                additionalProperties: false,
                required: ['value', 'confidence', 'evidence'],
                properties: {
                    value: { type: ['boolean', 'null'] },
                    confidence: { type: 'number', minimum: 0, maximum: 1 },
                    evidence: { type: 'array', items: evidenceJsonSchema(), maxItems: 5 },
                },
            },
            versionDifference: {
                type: 'object',
                additionalProperties: false,
                required: ['value', 'confidence'],
                properties: {
                    value: { type: ['string', 'null'], maxLength: 200 },
                    confidence: { type: 'number', minimum: 0, maximum: 1 },
                },
            },
            abstain: { type: 'array', maxItems: 6, items: { type: 'string', maxLength: 120 } },
        },
    },
    image_analyze: {
        type: 'object',
        additionalProperties: false,
        required: ['imageType', 'contentCategory', 'tags', 'ocr', 'quality', 'ad', 'nsfw', 'description', 'abstain'],
        properties: {
            imageType: {
                type: 'object',
                additionalProperties: false,
                required: ['value', 'confidence'],
                properties: { value: { type: 'string', enum: [...AI_IMAGE_TYPES] }, confidence: { type: 'number', minimum: 0, maximum: 1 } },
            },
            contentCategory: {
                type: 'object',
                additionalProperties: false,
                required: ['value', 'confidence'],
                properties: { value: { type: 'string', enum: [...AI_IMAGE_CONTENT_CATEGORIES] }, confidence: { type: 'number', minimum: 0, maximum: 1 } },
            },
            tags: {
                type: 'array',
                maxItems: 12,
                items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['value', 'confidence'],
                    properties: {
                        value: { type: 'string', minLength: 1, maxLength: 24 },
                        confidence: { type: 'number', minimum: 0, maximum: 1 },
                    },
                },
            },
            ocr: {
                type: 'object',
                additionalProperties: false,
                required: ['text', 'hasPromo', 'confidence'],
                properties: {
                    text: { type: 'string', maxLength: 600 },
                    hasPromo: { type: 'boolean' },
                    confidence: { type: 'number', minimum: 0, maximum: 1 },
                },
            },
            quality: {
                type: 'object',
                additionalProperties: false,
                required: ['score', 'blurry', 'tooSmall', 'watermark'],
                properties: {
                    score: { type: 'number', minimum: 0, maximum: 1 },
                    blurry: { type: 'boolean' },
                    tooSmall: { type: 'boolean' },
                    watermark: { type: 'boolean' },
                },
            },
            ad: {
                type: 'object',
                additionalProperties: false,
                required: ['isAd', 'confidence'],
                properties: { isAd: { type: 'boolean' }, confidence: { type: 'number', minimum: 0, maximum: 1 } },
            },
            nsfw: {
                type: 'object',
                additionalProperties: false,
                required: ['label', 'confidence'],
                properties: { label: { type: 'string', enum: [...AI_NSFW_LABELS] }, confidence: { type: 'number', minimum: 0, maximum: 1 } },
            },
            description: {
                type: 'object',
                additionalProperties: false,
                required: ['value', 'confidence'],
                properties: {
                    value: { type: ['string', 'null'], maxLength: 400 },
                    confidence: { type: 'number', minimum: 0, maximum: 1 },
                },
            },
            abstain: { type: 'array', maxItems: 6, items: { type: 'string', maxLength: 120 } },
        },
    },
    embedding: {
        type: 'object',
        additionalProperties: false,
        required: ['vector'],
        properties: { vector: { type: 'array', minItems: 8, maxItems: 8192, items: { type: 'number' } } },
    },
    qa: {
        type: 'object',
        additionalProperties: false,
        required: ['consistent', 'issues', 'abstain'],
        properties: {
            consistent: {
                type: 'object',
                additionalProperties: false,
                required: ['value', 'confidence'],
                properties: { value: { type: ['boolean', 'null'] }, confidence: { type: 'number', minimum: 0, maximum: 1 } },
            },
            issues: {
                type: 'array',
                maxItems: 12,
                items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['type', 'detail'],
                    properties: {
                        type: { type: 'string', enum: [...AI_FLAG_TYPES] },
                        detail: { type: 'string', maxLength: 300 },
                    },
                },
            },
            abstain: { type: 'array', maxItems: 6, items: { type: 'string', maxLength: 120 } },
        },
    },
};

function evidenceJsonSchema(): Record<string, unknown> {
    return {
        type: 'object',
        additionalProperties: false,
        required: ['line', 'quote'],
        properties: {
            line: { type: 'integer', minimum: 1, maximum: 100000 },
            quote: { type: 'string', minLength: 1, maxLength: 300 },
        },
    };
}

function textFieldJsonSchema(): Record<string, unknown> {
    return {
        type: 'object',
        additionalProperties: false,
        required: ['value', 'confidence', 'evidence'],
        properties: {
            value: { type: ['string', 'null'], maxLength: 400 },
            confidence: { type: 'number', minimum: 0, maximum: 1 },
            evidence: { type: 'array', items: evidenceJsonSchema(), maxItems: 5 },
        },
    };
}

/** 被拒绝的字段记录。 */
export interface AiRejectedField {
    field: string;
    reason: string;
    kinds: AiForbiddenKind[];
}

/** 校验结果。 */
export interface AiValidatedOutput {
    task: AiTask;
    output: Record<string, unknown>;
    rejected: AiRejectedField[];
    evidenceFailures: number;
    abstain: string[];
}

/** 校验可选项。 */
export interface AiValidationOptions {
    /** Halo 分类白名单（displayName）；为空表示不校验分类。 */
    allowedCategories?: readonly string[];
    /** 标签数量上限。 */
    maxTags?: number;
    /** 证据失败阈值：累计达到该值即整条拒绝（默认 1）。 */
    maxEvidenceFailures?: number;
    /** 图片标签词表（默认 image-taxonomy-v1）。 */
    imageTaxonomy?: readonly string[];
}

/**
 * 证据比对前的规范化：全角标点折半角 + 去掉提示词里的行号前缀（`L<数字>:`）。
 *
 * 模型经常把提示词里的 `L1: ` 行号标签一起抄进 quote，或把半角冒号写成全角；
 * 这两类都属于**呈现方式差异**而不是编造，去掉后仍要求 quote 是该行的连续原文片段，
 * 因此不削弱「结论必须落在原文上」这条底线。
 */
export function normalizeEvidenceText(text: string): string {
    return normalizeForEvidence(text)
        .replace(/[！-～]/g, char => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
        .replace(/^l\d+:/, '');
}

/** 证据是否有效：行号存在且 quote 与该行规范化后匹配。 */
export function isEvidenceValid(evidence: AiEvidence, input: AiInput): boolean {
    if (!Number.isInteger(evidence.line) || evidence.line < 1 || evidence.line > input.lines.length) return false;
    const line = input.lines[evidence.line - 1];
    if (typeof line !== 'string') return false;
    const quote = normalizeEvidenceText(evidence.quote);
    if (!quote) return false;
    return normalizeEvidenceText(line).includes(quote);
}

/** 校验一组证据；返回失败数量。 */
function countEvidenceFailures(evidence: AiEvidence[], input: AiInput): number {
    if (!Array.isArray(evidence) || evidence.length === 0) return 1;
    return evidence.filter(item => !isEvidenceValid(item, input)).length;
}

/** 文本中是否出现某个事实（例如年份）。 */
function sourceContainsFact(input: AiInput, fact: string, evidence: AiEvidence[]): boolean {
    const needle = normalizeEvidenceText(fact);
    if (!needle) return false;
    if (input.lines.some(line => normalizeEvidenceText(line).includes(needle))) return true;
    return evidence.some(item => normalizeEvidenceText(item.quote).includes(needle));
}

function rejectForbidden(
    rejected: AiRejectedField[],
    field: string,
    value: string,
): boolean {
    const kinds = findForbiddenContent(value);
    if (!kinds.length) return false;
    rejected.push({ field, reason: 'forbidden_content', kinds });
    return true;
}

/**
 * 校验模型输出。
 *
 * 抛出 `AiValidationError` 表示整条拒绝（Schema 不合法、证据不足到阈值）；
 * 返回值中的 `rejected` 表示被拒绝的单个字段（禁止内容、事实不一致、词表外标签）。
 */
export function validateAiOutput(
    task: AiTask,
    raw: unknown,
    input: AiInput,
    options: AiValidationOptions = {},
): AiValidatedOutput {
    const schema = AI_TASK_SCHEMAS[task];
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
        throw new AiValidationError('AI_OUTPUT_SCHEMA_INVALID', '模型输出不符合结构约定', 422, {
            task,
            issues: parsed.error.issues.slice(0, 8).map(issue => ({
                path: issue.path.join('.'),
                code: issue.code,
            })),
        });
    }

    const rejected: AiRejectedField[] = [];
    let evidenceFailures = 0;
    /** 证据不合格的字段名：用于把「哪一条结论没落地」回传给模型做修复重试。 */
    const evidenceFailureFields: string[] = [];
    const maxEvidenceFailures = Math.max(1, options.maxEvidenceFailures ?? 1);
    const maxTags = Math.max(1, options.maxTags ?? 10);
    const output = parsed.data as Record<string, unknown>;

    if (task === 'enrich') {
        const data = output as z.infer<typeof enrichOutputSchema>;
        const textFields: Array<[string, typeof data.title]> = [
            ['title', data.title],
            ['description', data.description],
            ['category', data.category],
        ];
        for (const [field, value] of textFields) {
            if (!value || value.value === null) continue;
            if (rejectForbidden(rejected, field, value.value)) {
                value.value = null;
                value.confidence = 0;
                value.evidence = [];
                continue;
            }
            const failures = countEvidenceFailures(value.evidence, input);
            if (failures) {
                evidenceFailures += failures;
                evidenceFailureFields.push(field);
                continue;
            }
        }
        if (data.resourceType.value !== null) {
            if (rejectForbidden(rejected, 'resourceType', data.resourceType.value)) {
                data.resourceType.value = null;
                data.resourceType.confidence = 0;
                data.resourceType.evidence = [];
            } else {
                const failures = countEvidenceFailures(data.resourceType.evidence, input);
                evidenceFailures += failures;
                if (failures) evidenceFailureFields.push('resourceType');
            }
        }
        if (data.releaseYear.value !== null) {
            const year = String(data.releaseYear.value);
            if (rejectForbidden(rejected, 'releaseYear', year)) {
                data.releaseYear.value = null;
                data.releaseYear.confidence = 0;
                data.releaseYear.evidence = [];
            } else if (!sourceContainsFact(input, year, data.releaseYear.evidence)) {
                rejected.push({ field: 'releaseYear', reason: 'fact_not_in_source', kinds: [] });
                data.releaseYear.value = null;
                data.releaseYear.confidence = 0;
                data.releaseYear.evidence = [];
            } else {
                const failures = countEvidenceFailures(data.releaseYear.evidence, input);
                evidenceFailures += failures;
                if (failures) evidenceFailureFields.push('releaseYear');
            }
        }
        if (options.allowedCategories && options.allowedCategories.length
            && data.category.value !== null
            && !options.allowedCategories.includes(data.category.value)) {
            rejected.push({ field: 'category', reason: 'category_not_allowed', kinds: [] });
            data.category.value = null;
            data.category.confidence = 0;
            data.category.evidence = [];
        }
        const seenTags = new Set<string>();
        const keptTags: typeof data.tags = [];
        for (const tag of data.tags) {
            if (rejectForbidden(rejected, 'tags', tag.value)) continue;
            const key = tag.value.trim().toLowerCase();
            if (!key || seenTags.has(key)) {
                rejected.push({ field: 'tags', reason: 'tag_duplicated', kinds: [] });
                continue;
            }
            if (keptTags.length >= maxTags) {
                rejected.push({ field: 'tags', reason: 'tag_limit_exceeded', kinds: [] });
                continue;
            }
            const failures = countEvidenceFailures(tag.evidence, input);
            if (failures) {
                evidenceFailures += failures;
                evidenceFailureFields.push(`tags:${tag.value}`);
                continue;
            }
            seenTags.add(key);
            keptTags.push(tag);
        }
        data.tags = keptTags;
        for (const flag of data.flags) {
            if (rejectForbidden(rejected, 'flags', flag.detail)) {
                flag.detail = '';
                flag.evidence = [];
                continue;
            }
            const failures = flag.evidence.filter(item => !isEvidenceValid(item, input)).length;
            evidenceFailures += failures;
            if (failures) evidenceFailureFields.push(`flags:${flag.type}`);
        }
        if (evidenceFailures >= maxEvidenceFailures) {
            throw new AiValidationError('AI_EVIDENCE_MISMATCH', '模型输出缺少可核对的原文证据，整条拒绝', 422, {
                task,
                evidenceFailures,
                fields: evidenceFailureFields.slice(0, 8),
            });
        }
        return { task, output: data as unknown as Record<string, unknown>, rejected, evidenceFailures, abstain: data.abstain };
    }

    if (task === 'image_analyze') {
        const data = output as z.infer<typeof imageAnalyzeOutputSchema>;
        const taxonomy = options.imageTaxonomy ?? AI_IMAGE_TAXONOMY;
        const keptTags: typeof data.tags = [];
        for (const tag of data.tags) {
            if (rejectForbidden(rejected, 'tags', tag.value)) continue;
            if (!taxonomy.includes(tag.value)) {
                rejected.push({ field: 'tags', reason: 'tag_not_in_taxonomy', kinds: [] });
                continue;
            }
            keptTags.push(tag);
        }
        data.tags = keptTags;
        if (rejectForbidden(rejected, 'ocr', data.ocr.text)) {
            data.ocr.text = '';
            data.ocr.hasPromo = true;
            data.ocr.confidence = 0;
        }
        if (data.description.value !== null && rejectForbidden(rejected, 'description', data.description.value)) {
            data.description.value = null;
            data.description.confidence = 0;
        }
        return { task, output: data as unknown as Record<string, unknown>, rejected, evidenceFailures, abstain: data.abstain };
    }

    if (task === 'ad_detect') {
        const data = output as z.infer<typeof adDetectOutputSchema>;
        for (const flag of data.flags) {
            if (rejectForbidden(rejected, 'flags', flag.detail)) {
                flag.detail = '';
                flag.evidence = [];
                continue;
            }
            const failures = flag.evidence.filter(item => !isEvidenceValid(item, input)).length;
            evidenceFailures += failures;
            if (failures) evidenceFailureFields.push(`flags:${flag.type}`);
        }
        if (evidenceFailures >= maxEvidenceFailures) {
            throw new AiValidationError('AI_EVIDENCE_MISMATCH', '模型输出缺少可核对的原文证据，整条拒绝', 422, {
                task,
                evidenceFailures,
                fields: evidenceFailureFields.slice(0, 8),
            });
        }
        return { task, output: data as unknown as Record<string, unknown>, rejected, evidenceFailures, abstain: data.abstain };
    }

    if (task === 'dedup_compare') {
        const data = output as z.infer<typeof dedupCompareOutputSchema>;
        if (data.sameWork.value !== null) {
            const failures = countEvidenceFailures(data.sameWork.evidence, input);
            evidenceFailures += failures;
            if (failures) evidenceFailureFields.push('sameWork');
            if (evidenceFailures >= maxEvidenceFailures) {
                throw new AiValidationError('AI_EVIDENCE_MISMATCH', '模型输出缺少可核对的原文证据，整条拒绝', 422, {
                    task,
                    evidenceFailures,
                    fields: evidenceFailureFields.slice(0, 8),
                });
            }
        }
        if (data.versionDifference.value !== null && rejectForbidden(rejected, 'versionDifference', data.versionDifference.value)) {
            data.versionDifference.value = null;
            data.versionDifference.confidence = 0;
        }
        return { task, output: data as unknown as Record<string, unknown>, rejected, evidenceFailures, abstain: data.abstain };
    }

    return { task, output, rejected, evidenceFailures, abstain: [] };
}
