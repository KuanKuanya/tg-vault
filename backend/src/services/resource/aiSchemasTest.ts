import assert from 'node:assert/strict';
import test from 'node:test';
import { buildAiInput } from './aiRedactionService.js';
import {
    AI_IMAGE_TAXONOMY,
    AiValidationError,
    enrichOutputSchema,
    imageAnalyzeOutputSchema,
    isEvidenceValid,
    validateAiOutput,
} from './aiSchemas.js';

/**
 * M5 模型输出校验单元测试（总方案 §13.5）。
 *
 * 核心断言：strict() 拒绝未知字段；证据行号与引用必须与输入一致；
 * 禁止内容只拒绝该字段并记录原因；年份/分类/标签必须过白名单与事实一致性；
 * 证据失败达到阈值整条拒绝；图片标签必须在词表内。
 */

const input = buildAiInput({
    title: '长安十二时辰',
    summary: '古装悬疑剧',
    body: '第一集 故事开始\n2024年上映 高清 1080P\n第三集 高清',
});

/** 捕获抛出的错误（assert.throws 不返回错误对象）。 */
function captureError(run: () => unknown): unknown {
    try {
        run();
        return null;
    } catch (error) {
        return error;
    }
}

function enrichOutput(overrides: Record<string, unknown> = {}) {    return {
        title: { value: '长安十二时辰', confidence: 0.9, evidence: [{ line: 1, quote: '长安十二时辰' }] },
        description: { value: '古装悬疑剧', confidence: 0.8, evidence: [{ line: 2, quote: '古装悬疑剧' }] },
        resourceType: { value: '影视', confidence: 0.9, evidence: [{ line: 2, quote: '古装悬疑剧' }] },
        category: { value: '电视剧', confidence: 0.7, evidence: [{ line: 2, quote: '古装悬疑剧' }] },
        releaseYear: { value: 2024, confidence: 0.9, evidence: [{ line: 4, quote: '2024年上映' }] },
        tags: [{ value: '古装', confidence: 0.8, evidence: [{ line: 2, quote: '古装悬疑剧' }] }],
        flags: [],
        abstain: [],
        ...overrides,
    };
}

test('M5 输出校验：strict Schema 拒绝未知字段', () => {
    const parsed = enrichOutputSchema.safeParse(enrichOutput({ extraField: true }));
    assert.equal(parsed.success, false);
    const validated = captureError(() => validateAiOutput('enrich', enrichOutput({ extraField: true }), input));
    assert.ok(validated instanceof AiValidationError);
    assert.equal((validated as AiValidationError).code, 'AI_OUTPUT_SCHEMA_INVALID');
});

test('M5 输出校验：字段类型、枚举与数值范围被强制', () => {
    assert.equal(enrichOutputSchema.safeParse(enrichOutput({ resourceType: { value: '未知类型', confidence: 0.5, evidence: [] } })).success, false);
    assert.equal(enrichOutputSchema.safeParse(enrichOutput({ releaseYear: { value: 1800, confidence: 0.5, evidence: [] } })).success, false);
    assert.equal(enrichOutputSchema.safeParse(enrichOutput({ title: { value: 'x', confidence: 5, evidence: [] } })).success, false);
});

test('M5 输出校验：证据行号必须存在且引用必须匹配输入行', () => {
    assert.equal(isEvidenceValid({ line: 1, quote: '长安十二时辰' }, input), true);
    assert.equal(isEvidenceValid({ line: 1, quote: '不存在的内容' }, input), false);
    assert.equal(isEvidenceValid({ line: 999, quote: '长安十二时辰' }, input), false);
    const error = captureError(() => validateAiOutput('enrich', enrichOutput({
        title: { value: '完全不同的标题', confidence: 0.9, evidence: [{ line: 1, quote: '完全不存在的引用' }] },
    }), input));
    assert.ok(error instanceof AiValidationError);
    assert.equal((error as AiValidationError).code, 'AI_EVIDENCE_MISMATCH');
});

test('M5 输出校验：证据引用容许行号前缀与全角标点，但仍必须落在原文行上', () => {
    // 模型常把提示词里的「L1: 」行号标签和全角冒号一起抄进 quote：
    // 这属于呈现方式差异，不应把本来有依据的结论判成编造。
    assert.equal(isEvidenceValid({ line: 1, quote: 'L1: 长安十二时辰' }, input), true);
    assert.equal(isEvidenceValid({ line: 1, quote: '长安十二时辰' }, input), true);
    // 全角冒号折半角后仍应命中同一行。
    assert.equal(isEvidenceValid({ line: 1, quote: '标题：长安十二时辰' }, input), true);
    // 去掉前缀后仍不是该行内容 → 必须继续判失败。
    assert.equal(isEvidenceValid({ line: 1, quote: 'L1: 完全不存在的内容' }, input), false);
    assert.equal(isEvidenceValid({ line: 2, quote: 'L1: 长安十二时辰' }, input), false);
});

test('M5 输出校验：证据不足（无引用）同样整条拒绝', () => {
    const error = captureError(() => validateAiOutput('enrich', enrichOutput({
        title: { value: '长安十二时辰', confidence: 0.9, evidence: [] },
    }), input));
    assert.ok(error instanceof AiValidationError);
    assert.equal((error as AiValidationError).code, 'AI_EVIDENCE_MISMATCH');
});

test('M5 输出校验：生成文本含链接/提取码/@用户名/联系方式时只拒绝该字段', () => {
    const result = validateAiOutput('enrich', enrichOutput({
        title: { value: '看 https://pan.quark.cn/s/aaa 提取码: abcd', confidence: 0.9, evidence: [{ line: 1, quote: '长安十二时辰' }] },
    }), input);
    const title = result.output.title as { value: string | null };
    assert.equal(title.value, null);
    assert.equal(result.rejected.length, 1);
    assert.equal(result.rejected[0].field, 'title');
    assert.ok(result.rejected[0].kinds.includes('url'));
    assert.ok(result.rejected[0].kinds.includes('extract_code'));
    // 其它字段不受影响
    assert.equal((result.output.releaseYear as { value: number | null }).value, 2024);
});

test('M5 输出校验：年份必须在原文或证据中存在', () => {
    const result = validateAiOutput('enrich', enrichOutput({
        releaseYear: { value: 1999, confidence: 0.9, evidence: [{ line: 1, quote: '长安十二时辰' }] },
    }), input);
    assert.equal((result.output.releaseYear as { value: number | null }).value, null);
    assert.equal(result.rejected[0].reason, 'fact_not_in_source');
});

test('M5 输出校验：分类必须命中 Halo 分类白名单', () => {
    const result = validateAiOutput('enrich', enrichOutput(), input, { allowedCategories: ['电影'] });
    assert.equal((result.output.category as { value: string | null }).value, null);
    assert.equal(result.rejected[0].reason, 'category_not_allowed');
});

test('M5 输出校验：新标签短词、去重并受数量上限约束', () => {
    const result = validateAiOutput('enrich', enrichOutput({
        tags: [
            { value: '古装', confidence: 0.8, evidence: [{ line: 2, quote: '古装悬疑剧' }] },
            { value: '古装', confidence: 0.8, evidence: [{ line: 2, quote: '古装悬疑剧' }] },
            { value: '悬疑', confidence: 0.8, evidence: [{ line: 2, quote: '古装悬疑剧' }] },
        ],
    }), input, { maxTags: 1 });
    const tags = result.output.tags as Array<{ value: string }>;
    assert.equal(tags.length, 1);
    assert.equal(tags[0].value, '古装');
    assert.ok(result.rejected.some(item => item.reason === 'tag_duplicated'));
});

test('M5 输出校验：图片标签必须在分类词表内', () => {
    const imageOutput = {
        imageType: { value: '封面', confidence: 0.9 },
        contentCategory: { value: '影视', confidence: 0.9 },
        tags: [{ value: '古装', confidence: 0.8 }, { value: '不存在的标签', confidence: 0.5 }],
        ocr: { text: '剧名', hasPromo: false, confidence: 0.8 },
        quality: { score: 0.9, blurry: false, tooSmall: false, watermark: false },
        ad: { isAd: false, confidence: 0.9 },
        nsfw: { label: 'safe', confidence: 0.9 },
        description: { value: '一张封面图', confidence: 0.8 },
        abstain: [],
    };
    assert.equal(imageAnalyzeOutputSchema.safeParse(imageOutput).success, true);
    const result = validateAiOutput('image_analyze', imageOutput, input);
    const tags = result.output.tags as Array<{ value: string }>;
    assert.deepEqual(tags.map(tag => tag.value), ['古装']);
    assert.ok(result.rejected.some(item => item.reason === 'tag_not_in_taxonomy'));
    assert.ok(AI_IMAGE_TAXONOMY.includes('古装'));
});

test('M5 输出校验：图片 OCR 文本含链接时拒绝该字段并记录原因', () => {
    const result = validateAiOutput('image_analyze', {
        imageType: { value: '广告', confidence: 0.9 },
        contentCategory: { value: '其他', confidence: 0.9 },
        tags: [],
        ocr: { text: '扫码 https://example.com/x', hasPromo: false, confidence: 0.8 },
        quality: { score: 0.5, blurry: false, tooSmall: false, watermark: false },
        ad: { isAd: true, confidence: 0.9 },
        nsfw: { label: 'safe', confidence: 0.9 },
        description: { value: '一张广告图', confidence: 0.8 },
        abstain: [],
    }, input);
    assert.equal((result.output.ocr as { text: string }).text, '');
    assert.equal((result.output.ocr as { hasPromo: boolean }).hasPromo, true);
    assert.equal(result.rejected[0].field, 'ocr');
});
