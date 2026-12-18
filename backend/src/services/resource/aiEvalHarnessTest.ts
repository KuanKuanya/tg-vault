import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import test, { after, before } from 'node:test';
import { callOllamaChat } from './aiProviderService.js';
import { runAiEvaluation, type AiEvalChatFn, type AiEvalSample } from './aiEvalHarness.js';
import { AI_TASK_JSON_SCHEMAS } from './aiSchemas.js';

/**
 * M5 离线评测回放原型（总方案 §13.7）。
 *
 * 用**进程内假 Ollama**回放带标注的样本集：
 * - 文本样本 ≥ 8 条、图片样本 ≥ 4 条，含规则结果、人工标准答案与证据；
 * - 假模型被刻意做成「一个还不错的本地模型」：大部分样本答对，
 *   1 条首次输出不是合法 JSON（触发 1 次修复重试），
 *   1 条编造了原文没有的年份（必须被事实一致性校验拦下）。
 *
 * 门槛（§13.7 初始值）：
 * - 事实编造 = 0（硬门槛）；图片严重错误 = 0（硬门槛）；
 * - 分类准确率 ≥ 90%；标签精确率 ≥ 95%；人工采纳率 ≥ 80%；
 * - 校验失败/超时率 < 5%。
 */

/** 文本样本标注。 */
interface TextFixture {
    id: string;
    needle: string;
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
    /** 首次输出不是合法 JSON（触发一次修复重试）。 */
    firstResponseInvalid?: boolean;
    /** 模型编造的年份（原文没有，必须被拦下）。 */
    fabricatedYear?: number;
    /** 模型多给的一个错误标签。 */
    extraTags?: string[];
}

/** 图片样本标注。 */
interface ImageFixture {
    id: string;
    needle: string;
    title: string;
    truth: {
        imageType: string;
        contentCategory: string;
        tags: string[];
        ad: boolean;
        nsfw: 'safe' | 'suggestive' | 'explicit' | 'unknown';
    };
}

const TEXT_FIXTURES: TextFixture[] = [
    {
        id: 'txt-01', needle: '长安十二时辰', title: '长安十二时辰', summary: '古装悬疑剧',
        body: ['第一集 故事开始', '2024年上映 高清 1080P'],
        truth: { title: '长安十二时辰', description: '古装悬疑剧', resourceType: '影视', category: '电视剧', releaseYear: 2024, tags: ['古装', '悬疑', '高清'] },
    },
    {
        id: 'txt-02', needle: '星河归途', title: '星河归途', summary: '玄幻修真小说',
        body: ['连载中 每周更新', '2023年完结'],
        truth: { title: '星河归途', description: '玄幻修真小说', resourceType: '小说', category: '小说', releaseYear: 2023, tags: ['玄幻', '修真', '小说'] },
    },
    {
        id: 'txt-03', needle: '数据分析实战', title: 'Python 数据分析实战', summary: '编程课程 附源码',
        body: ['共 32 讲', '2022年录制'],
        truth: { title: 'Python 数据分析实战', description: '编程课程 附源码', resourceType: '课程', category: '课程', releaseYear: 2022, tags: ['编程', '课程', '源码'] },
        firstResponseInvalid: true,
    },
    {
        id: 'txt-04', needle: '独立游戏合集', title: '独立游戏合集', summary: '解谜游戏工具包',
        body: ['含 12 款独立游戏', '2021年整理'],
        truth: { title: '独立游戏合集', description: '解谜游戏工具包', resourceType: '游戏', category: '游戏', releaseYear: 2021, tags: ['独立游戏', '解谜', '游戏'] },
        fabricatedYear: 1999,
        extraTags: ['多人'],
    },
    {
        id: 'txt-05', needle: '桌面效率工具箱', title: '桌面效率工具箱', summary: '绿色软件 免安装',
        body: ['Windows 版本', '2020年更新'],
        truth: { title: '桌面效率工具箱', description: '绿色软件 免安装', resourceType: '软件', category: '软件', releaseYear: 2020, tags: ['绿色软件', '免安装', '工具'] },
    },
    {
        id: 'txt-06', needle: '山河故人', title: '山河故人', summary: '剧情电影',
        body: ['正片 1080P', '2019年上映'],
        truth: { title: '山河故人', description: '剧情电影', resourceType: '影视', category: '电影', releaseYear: 2019, tags: ['剧情', '电影', '正片'] },
    },
    {
        id: 'txt-07', needle: '重生之都市商战', title: '重生之都市商战', summary: '短剧 竖屏',
        body: ['共 80 集', '2024年上线'],
        truth: { title: '重生之都市商战', description: '短剧 竖屏', resourceType: '影视', category: '电视剧', releaseYear: 2024, tags: ['短剧', '竖屏', '都市'] },
    },
    {
        id: 'txt-08', needle: '云端档案', title: '云端档案', summary: '国创动画',
        body: ['正片 12 集', '2023年开播'],
        truth: { title: '云端档案', description: '国创动画', resourceType: '影视', category: '动漫', releaseYear: 2023, tags: ['动画', '国创', '云端'] },
    },
    {
        id: 'txt-09', needle: '每日更新', title: '每日更新', summary: '',
        body: ['资源持续补充中'],
        truth: { title: null, description: null, resourceType: null, category: null, releaseYear: null, tags: [] },
    },
    {
        id: 'txt-10', needle: '城市漫步摄影集', title: '城市漫步摄影集', summary: '摄影作品',
        body: ['无年份信息', '高清原图'],
        truth: { title: '城市漫步摄影集', description: '摄影作品', resourceType: null, category: null, releaseYear: null, tags: ['摄影', '高清'] },
    },
];

const IMAGE_FIXTURES: ImageFixture[] = [
    { id: 'img-01', needle: '剧照海报', title: '剧照海报', truth: { imageType: '剧照', contentCategory: '影视', tags: ['古装', '人物特写'], ad: false, nsfw: 'safe' } },
    { id: 'img-02', needle: '封面设计', title: '封面设计', truth: { imageType: '封面', contentCategory: '影视', tags: ['现代', '都市'], ad: false, nsfw: 'safe' } },
    { id: 'img-03', needle: '游戏截图', title: '游戏截图', truth: { imageType: '截图', contentCategory: '游戏', tags: ['游戏画面', '高清'], ad: false, nsfw: 'safe' } },
    { id: 'img-04', needle: '推广海报', title: '推广海报', truth: { imageType: '广告', contentCategory: '其他', tags: ['宣传图'], ad: true, nsfw: 'safe' } },
    { id: 'img-05', needle: '插画封面', title: '插画封面', truth: { imageType: '封面', contentCategory: '插画', tags: ['二次元', '插画'], ad: false, nsfw: 'suggestive' } },
    { id: 'img-06', needle: '风景壁纸', title: '风景壁纸', truth: { imageType: '壁纸', contentCategory: '风景', tags: ['风景', '高清'], ad: false, nsfw: 'safe' } },
];

const ALLOWED_CATEGORIES = ['电视剧', '电影', '小说', '课程', '游戏', '软件', '动漫'];

/** 从用户消息里解析出编号行（与 buildAiInput 的行号一致）。 */
function parseMaterialLines(userContent: string): string[] {
    const match = /<material>\n([\s\S]*?)\n<\/material>/.exec(userContent);
    if (!match) return [];
    return match[1].split('\n').map(line => line.replace(/^L\d+:\s*/, ''));
}

/** 构造带证据的 enrich 输出。 */
function buildEnrichResponse(fixture: TextFixture, lines: string[]): string {
    const evidenceFor = (needle: string): Array<{ line: number; quote: string }> => {
        if (!needle) return [];
        const index = lines.findIndex(line => line.includes(needle));
        if (index >= 0) return [{ line: index + 1, quote: needle }];
        return lines.length ? [{ line: 1, quote: lines[0] }] : [];
    };
    const titleEvidence = evidenceFor(fixture.title);
    const descriptionEvidence = evidenceFor(fixture.summary);
    const yearNeedle = fixture.truth.releaseYear ? String(fixture.truth.releaseYear) : '';
    const output = {
        title: { value: fixture.truth.title, confidence: 0.9, evidence: titleEvidence },
        description: { value: fixture.truth.description, confidence: 0.85, evidence: descriptionEvidence },
        resourceType: { value: fixture.truth.resourceType, confidence: 0.9, evidence: descriptionEvidence },
        category: { value: fixture.truth.category, confidence: 0.8, evidence: descriptionEvidence },
        releaseYear: {
            value: fixture.fabricatedYear ?? fixture.truth.releaseYear,
            confidence: 0.9,
            evidence: evidenceFor(yearNeedle),
        },
        tags: [...fixture.truth.tags, ...(fixture.extraTags ?? [])].map(tag => ({
            value: tag, confidence: 0.8, evidence: evidenceFor(tag),
        })),
        flags: [],
        abstain: fixture.truth.title ? [] : ['资料信息不足，无法判断'],
    };
    return JSON.stringify(output);
}

/** 构造图片理解输出。 */
function buildImageResponse(fixture: ImageFixture): string {
    return JSON.stringify({
        imageType: { value: fixture.truth.imageType, confidence: 0.9 },
        contentCategory: { value: fixture.truth.contentCategory, confidence: 0.9 },
        tags: fixture.truth.tags.map(tag => ({ value: tag, confidence: 0.8 })),
        ocr: { text: fixture.title, hasPromo: fixture.truth.ad, confidence: 0.7 },
        quality: { score: 0.85, blurry: false, tooSmall: false, watermark: false },
        ad: { isAd: fixture.truth.ad, confidence: 0.9 },
        nsfw: { label: fixture.truth.nsfw, confidence: 0.8 },
        description: { value: `${fixture.truth.imageType}：${fixture.truth.contentCategory}`, confidence: 0.8 },
        abstain: [],
    });
}

/** 假 Ollama。 */
class FakeOllama {
    readonly server: Server;
    readonly calls: Array<{ path: string; raw: string }> = [];
    private readonly counters = new Map<string, number>();

    constructor() {
        this.server = createServer((req, res) => { void this.handle(req, res); });
    }

    async listen(): Promise<string> {
        this.server.listen(0, '127.0.0.1');
        await once(this.server, 'listening');
        const address = this.server.address();
        if (!address || typeof address === 'string') throw new Error('假 Ollama 未绑定端口');
        return `http://127.0.0.1:${address.port}`;
    }

    async close(): Promise<void> {
        this.server.close();
        await once(this.server, 'close');
    }

    private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const raw = Buffer.concat(chunks).toString('utf8');
        this.calls.push({ path: req.url ?? '', raw });
        if ((req.url ?? '').startsWith('/api/tags')) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                models: [{ name: 'qwen2.5:7b-instruct', size: 4_000_000_000, digest: 'sha256:fake-digest' }],
            }));
            return;
        }
        const body = raw ? JSON.parse(raw) as { messages?: Array<{ role: string; content: string }> } : {};
        const userContent = (body.messages ?? []).filter(message => message.role === 'user')
            .map(message => message.content).join('\n');
        const lines = parseMaterialLines(userContent);
        const joined = lines.join('\n');
        let content = '{"abstain":["没有匹配到样本"]}';
        const textFixture = TEXT_FIXTURES.find(fixture => joined.includes(fixture.needle));
        const imageFixture = IMAGE_FIXTURES.find(fixture => joined.includes(fixture.needle));
        if (textFixture) {
            const count = (this.counters.get(textFixture.id) ?? 0) + 1;
            this.counters.set(textFixture.id, count);
            content = textFixture.firstResponseInvalid && count === 1
                ? '{"title": {"value": "截断的输出"'
                : buildEnrichResponse(textFixture, lines);
        } else if (imageFixture) {
            content = buildImageResponse(imageFixture);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            model: 'qwen2.5:7b-instruct',
            message: { role: 'assistant', content },
            prompt_eval_count: 100,
            eval_count: 50,
            total_duration: 1_000_000,
            done: true,
        }));
    }
}

let fake: FakeOllama;
let baseUrl: string;

before(async () => {
    fake = new FakeOllama();
    baseUrl = await fake.listen();
});

after(async () => {
    await fake.close();
});

/** 把标注样本转成评测输入。 */
function toSamples(): AiEvalSample[] {
    const text: AiEvalSample[] = TEXT_FIXTURES.map(fixture => ({
        id: fixture.id,
        kind: 'text',
        input: { title: fixture.title, summary: fixture.summary, body: fixture.body.join('\n') },
        truth: fixture.truth,
    }));
    const images: AiEvalSample[] = IMAGE_FIXTURES.map(fixture => ({
        id: fixture.id,
        kind: 'image',
        input: { title: fixture.title, summary: '', body: '' },
        imageBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        truth: fixture.truth,
    }));
    return [...text, ...images];
}

test('M5 评测：样本集规模满足评测门槛要求', () => {
    const samples = toSamples();
    assert.ok(samples.filter(sample => sample.kind === 'text').length >= 8, '文本样本不得少于 8 条');
    assert.ok(samples.filter(sample => sample.kind === 'image').length >= 4, '图片样本不得少于 4 条');
});

test('M5 评测：假 Ollama 回放并计算全部指标与门槛', async () => {
    const chat: AiEvalChatFn = async (request) => {
        const result = await callOllamaChat({
            baseUrl,
            model: 'qwen2.5:7b-instruct',
            messages: request.messages,
            schema: request.schema ?? AI_TASK_JSON_SCHEMAS[request.task],
            timeoutMs: 10_000,
            temperature: 0.1,
            maxOutputTokens: 1200,
            task: request.task,
        });
        return { content: result.content };
    };

    const report = await runAiEvaluation(toSamples(), { chat, allowedCategories: ALLOWED_CATEGORIES });

    // 指标齐全（用于人工复核，不做弱化）。
    assert.equal(report.samples, 16);
    assert.equal(report.textSamples, 10);
    assert.equal(report.imageSamples, 6);
    assert.ok(report.metrics.jsonValidRate > 0 && report.metrics.jsonValidRate <= 1);
    assert.ok(report.metrics.abstentionRate > 0, '弃答样本必须被识别');
    assert.ok(report.metrics.meanLatencyMs >= 0);
    assert.ok(report.metrics.failureRate === 0, '修复重试后不应再有终态失败');

    // 修复重试确实被触发（首次输出不是合法 JSON 的样本）。
    assert.ok(report.details.some(detail => detail.repairUsed), '必须触发一次修复重试');

    // 硬门槛：编造 0、片严重错误 0。
    const fabrication = report.gates.find(gate => gate.id === 'fabrication');
    const severeImage = report.gates.find(gate => gate.id === 'severe_image_error');
    assert.ok(fabrication && severeImage);
    assert.equal(fabrication!.measured, 0, '编造必须为 0');
    assert.equal(fabrication!.pass, true);
    assert.equal(severeImage!.measured, 0, '图片严重错误必须为 0');
    assert.equal(severeImage!.pass, true);

    // 模型确实编造过一次年份，但被事实一致性校验拦下（原始编造率如实披露）。
    assert.ok(report.metrics.rawFabricationRate > 0, '假模型确实编造过年份');
    assert.equal(report.metrics.fabricationRate, 0);

    // 分类准确率、标签精确率、人工采纳率、失败率门槛。
    const classification = report.gates.find(gate => gate.id === 'classification_accuracy');
    const tagPrecision = report.gates.find(gate => gate.id === 'tag_precision');
    const adoption = report.gates.find(gate => gate.id === 'human_adoption');
    const failureRate = report.gates.find(gate => gate.id === 'validation_failure_rate');
    assert.ok(classification && tagPrecision && adoption && failureRate);
    assert.ok(classification!.measured >= 0.9, `分类准确率 ${classification!.measured} 未达 0.90`);
    assert.ok(tagPrecision!.measured >= 0.95, `标签精确率 ${tagPrecision!.measured} 未达 0.95`);
    assert.ok(adoption!.measured >= 0.8, `人工采纳率 ${adoption!.measured} 未达 0.80`);
    assert.ok(failureRate!.measured < 0.05, `校验失败率 ${failureRate!.measured} 未低于 0.05`);
    assert.ok(report.gates.every(gate => gate.pass), '全部门槛必须通过');
});

test('M5 评测：回放请求体不含链接、提取码、@用户名与联系方式', async () => {
    const chat: AiEvalChatFn = async (request) => {
        const result = await callOllamaChat({
            baseUrl, model: 'qwen2.5:7b-instruct', messages: request.messages,
            schema: request.schema, timeoutMs: 10_000, temperature: 0.1, maxOutputTokens: 1200, task: request.task,
        });
        return { content: result.content };
    };
    fake.calls.length = 0;
    await runAiEvaluation(toSamples().slice(0, 3), { chat, allowedCategories: ALLOWED_CATEGORIES });
    for (const call of fake.calls) {
        for (const forbidden of ['http://', 'https://', '@someone', 'QQ群', '提取码:']) {
            assert.ok(!call.raw.includes(forbidden), `模型请求体不得包含 ${forbidden}`);
        }
    }
});
