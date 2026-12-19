import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import test, { after, before } from 'node:test';
import {
    AiProviderError,
    callOllamaChat,
    checkOllamaHealth,
    resetAiFormatCapabilityCache,
} from './aiProviderService.js';
import { AI_TASK_JSON_SCHEMAS } from './aiSchemas.js';

/**
 * M5 Ollama 调用契约单元测试（总方案 §13.3、§13.8）。
 *
 * 使用**进程内假 Ollama HTTP 服务**（/api/tags 与 /api/chat），不需要真实 Ollama。
 *
 * 核心断言：
 * - 健康检查返回可达性、模型列表与配置模型是否存在；
 * - 结构化生成使用 stream=false 并优先传 JSON Schema；
 * - 服务端不支持对象 format 时回退 format:"json" 且能力探测被缓存；
 * - 默认关闭思维链（think:false）；服务端不接受该字段时回退为不传且能力被缓存；
 * - 空正文与被长度上限截断的输出分别给出 AI_OUTPUT_EMPTY / AI_OUTPUT_TRUNCATED；
 * - **请求体里绝不出现 URL、提取码、@用户名与联系方式**；
 * - 可重试与不可重试错误分类正确。
 */

/** 假 Ollama 收到的请求。 */
interface CapturedRequest {
    path: string;
    body: Record<string, unknown>;
    raw: string;
}

/** 假 Ollama 服务。 */
class FakeOllama {
    readonly server: Server;
    readonly requests: CapturedRequest[] = [];
    /** 是否支持对象 format。 */
    supportsSchema = true;
    /** 是否接受 think 字段。 */
    supportsThink = true;
    /** 强制返回的状态码。 */
    forcedStatus: number | null = null;
    /** 强制返回的响应体。 */
    forcedBody: string | null = null;
    /** 响应延迟（毫秒）。 */
    delayMs = 0;
    /** 聊天响应内容。 */
    chatContent = '{"ok":true}';
    /** done_reason（'length' 表示被长度上限截断）。 */
    doneReason: string | null = null;
    /** 思维链内容（非空即表示只产出了思维链）。 */
    thinkingContent = '';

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
        let body: Record<string, unknown> = {};
        try { body = raw ? JSON.parse(raw) as Record<string, unknown> : {}; } catch { body = {}; }
        this.requests.push({ path: req.url ?? '', body, raw });

        if (this.delayMs > 0) await new Promise(resolve => setTimeout(resolve, this.delayMs));

        if (this.forcedStatus) {
            res.writeHead(this.forcedStatus, { 'Content-Type': 'application/json' });
            res.end(this.forcedBody ?? '{"error":"forced"}');
            return;
        }
        if ((req.url ?? '').startsWith('/api/tags')) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                models: [
                    { name: 'qwen2.5:7b-instruct', size: 4_000_000_000, digest: 'sha256:model-digest-text' },
                    { name: 'qwen2.5-vl:7b', size: 4_100_000_000, digest: 'sha256:model-digest-vision' },
                ],
            }));
            return;
        }
        if ((req.url ?? '').startsWith('/api/chat')) {
            if (!this.supportsSchema && typeof body.format === 'object') {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end('{"error":"format object not supported"}');
                return;
            }
            if (!this.supportsThink && body.think !== undefined) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end('{"error":"invalid field: think"}');
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                model: body.model,
                message: {
                    role: 'assistant',
                    content: this.chatContent,
                    ...(this.thinkingContent ? { thinking: this.thinkingContent } : {}),
                },
                prompt_eval_count: 42,
                eval_count: 17,
                total_duration: 1_500_000_000,
                done: true,
                ...(this.doneReason ? { done_reason: this.doneReason } : {}),
            }));
            return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end('{"error":"not found"}');
    }
}

let fake: FakeOllama;
let baseUrl: string;

before(async () => {
    fake = new FakeOllama();
    baseUrl = await fake.listen();
    resetAiFormatCapabilityCache();
});

after(async () => {
    await fake.close();
});

test('M5 Ollama：健康检查返回可达性、模型列表与配置模型状态', async () => {
    const health = await checkOllamaHealth({
        baseUrl,
        textModel: 'qwen2.5:7b-instruct',
        visionModel: 'qwen2.5-vl:7b',
        timeoutMs: 5000,
    });
    assert.equal(health.reachable, true);
    assert.equal(health.models.length, 2);
    assert.equal(health.textModel?.name, 'qwen2.5:7b-instruct');
    assert.equal(health.textModel?.available, true);
    assert.equal(health.textModel?.digest, 'sha256:model-digest-text');
    assert.equal(health.visionModel?.available, true);
    assert.equal(fake.requests.at(-1)?.path, '/api/tags');
});

test('M5 Ollama：健康检查在不可达时给出稳定错误码而不抛异常', async () => {
    const health = await checkOllamaHealth({
        baseUrl: 'http://127.0.0.1:1',
        textModel: 'qwen2.5:7b-instruct',
        visionModel: '',
        timeoutMs: 2000,
    });
    assert.equal(health.reachable, false);
    assert.equal(health.errorCode, 'AI_PROVIDER_UNREACHABLE');
    assert.deepEqual(health.models, []);
    assert.equal(health.textModel, null);
});

test('M5 Ollama：结构化生成使用 stream=false 并优先传 JSON Schema', async () => {
    fake.requests.length = 0;
    fake.supportsSchema = true;
    const result = await callOllamaChat({
        baseUrl,
        model: 'qwen2.5:7b-instruct',
        messages: [{ role: 'user', content: 'hello' }],
        schema: AI_TASK_JSON_SCHEMAS.enrich,
        timeoutMs: 5000,
        temperature: 0.1,
        maxOutputTokens: 1200,
        task: 'enrich',
    });
    assert.equal(result.content, '{"ok":true}');
    assert.equal(result.formatMode, 'schema');
    assert.equal(result.promptEvalCount, 42);
    assert.equal(result.evalCount, 17);
    assert.equal(result.totalDurationMs, 1500);
    const body = fake.requests.at(-1)!.body as Record<string, any>;
    assert.equal(body.stream, false);
    assert.equal(body.model, 'qwen2.5:7b-instruct');
    assert.equal(typeof body.format, 'object');
    assert.equal(body.options.temperature, 0.1);
    assert.equal(body.options.num_predict, 1200);
});

test('M5 Ollama：服务端不支持对象 format 时回退 format:"json" 且能力被缓存', async () => {
    resetAiFormatCapabilityCache();
    fake.requests.length = 0;
    fake.supportsSchema = false;
    const first = await callOllamaChat({
        baseUrl, model: 'fallback-model', messages: [{ role: 'user', content: 'hi' }],
        schema: AI_TASK_JSON_SCHEMAS.enrich, timeoutMs: 5000, temperature: 0.1, maxOutputTokens: 100, task: 'enrich',
    });
    assert.equal(first.formatMode, 'json');
    assert.equal(fake.requests.length, 2);
    assert.equal(typeof (fake.requests[0].body as any).format, 'object');
    assert.equal((fake.requests[1].body as any).format, 'json');

    fake.requests.length = 0;
    const second = await callOllamaChat({
        baseUrl, model: 'fallback-model', messages: [{ role: 'user', content: 'hi' }],
        schema: AI_TASK_JSON_SCHEMAS.enrich, timeoutMs: 5000, temperature: 0.1, maxOutputTokens: 100, task: 'enrich',
    });
    assert.equal(second.formatMode, 'json');
    // 能力探测结果被缓存：第二次只发一次请求，且直接使用 "json"。
    assert.equal(fake.requests.length, 1);
    assert.equal((fake.requests[0].body as any).format, 'json');
    resetAiFormatCapabilityCache();
    fake.supportsSchema = true;
});

test('M5 Ollama：请求体绝不包含 URL、提取码、@用户名与联系方式', async () => {
    fake.requests.length = 0;
    await callOllamaChat({
        baseUrl,
        model: 'qwen2.5:7b-instruct',
        messages: [{
            role: 'user',
            content: 'L1: 标题: 示例剧集\nL2: 正文 [链接已移除]\nL3: 提取码已移除',
        }],
        schema: AI_TASK_JSON_SCHEMAS.enrich,
        timeoutMs: 5000,
        temperature: 0.1,
        maxOutputTokens: 100,
        task: 'enrich',
    });
    const raw = fake.requests.at(-1)!.raw;
    for (const forbidden of ['http://', 'https://', 'pan.quark.cn', '提取码:', '@someone', 'QQ群', '13800138000']) {
        assert.ok(!raw.includes(forbidden), `模型请求体不得包含 ${forbidden}`);
    }
    assert.ok(!/extract[_-]?code\s*[:=]/i.test(raw));
});

test('M5 Ollama：请求体只包含白名单字段，不暴露工具调用', async () => {
    fake.requests.length = 0;
    await callOllamaChat({
        baseUrl,
        model: 'qwen2.5:7b-instruct',
        messages: [{ role: 'user', content: 'hello' }],
        schema: AI_TASK_JSON_SCHEMAS.enrich,
        timeoutMs: 5000,
        temperature: 0.1,
        maxOutputTokens: 100,
        keepAlive: '10m',
        task: 'enrich',
    });
    const body = fake.requests.at(-1)!.body as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), ['format', 'keep_alive', 'messages', 'model', 'options', 'stream', 'think']);
    assert.ok(!('tools' in body));
    assert.ok(!('functions' in body));
});

test('M5 Ollama：默认关闭思维链（think:false），避免思维链吃光 num_predict 预算', async () => {
    resetAiFormatCapabilityCache();
    fake.requests.length = 0;
    fake.supportsThink = true;
    await callOllamaChat({
        baseUrl, model: 'qwen3.5:9b', messages: [{ role: 'user', content: 'hi' }],
        schema: AI_TASK_JSON_SCHEMAS.enrich, timeoutMs: 5000, temperature: 0.1, maxOutputTokens: 1200, task: 'enrich',
    });
    assert.equal((fake.requests.at(-1)!.body as Record<string, unknown>).think, false);
});

test('M5 Ollama：服务端不接受 think 字段时回退为不传该字段且能力被缓存', async () => {
    resetAiFormatCapabilityCache();
    fake.requests.length = 0;
    fake.supportsThink = false;
    const first = await callOllamaChat({
        baseUrl, model: 'no-think-model', messages: [{ role: 'user', content: 'hi' }],
        schema: AI_TASK_JSON_SCHEMAS.enrich, timeoutMs: 5000, temperature: 0.1, maxOutputTokens: 1200, task: 'enrich',
    });
    assert.equal(first.content, '{"ok":true}');
    assert.equal(fake.requests.length, 2);
    assert.equal((fake.requests[0].body as Record<string, unknown>).think, false);
    assert.equal('think' in (fake.requests[1].body as Record<string, unknown>), false);

    fake.requests.length = 0;
    const second = await callOllamaChat({
        baseUrl, model: 'no-think-model', messages: [{ role: 'user', content: 'hi' }],
        schema: AI_TASK_JSON_SCHEMAS.enrich, timeoutMs: 5000, temperature: 0.1, maxOutputTokens: 1200, task: 'enrich',
    });
    assert.equal(second.content, '{"ok":true}');
    // 能力探测结果被缓存：第二次只发一次请求且不再带 think。
    assert.equal(fake.requests.length, 1);
    assert.equal('think' in (fake.requests[0].body as Record<string, unknown>), false);
    resetAiFormatCapabilityCache();
    fake.supportsThink = true;
});

test('M5 Ollama：空正文给出 AI_OUTPUT_EMPTY，不得伪装成「非法 JSON」', async () => {
    resetAiFormatCapabilityCache();
    fake.requests.length = 0;
    fake.chatContent = '';
    fake.thinkingContent = '先想一想……';
    let captured: unknown;
    try {
        await callOllamaChat({
            baseUrl, model: 'qwen3.5:9b', messages: [{ role: 'user', content: 'hi' }],
            schema: AI_TASK_JSON_SCHEMAS.enrich, timeoutMs: 5000, temperature: 0.1, maxOutputTokens: 1200, task: 'enrich',
        });
    } catch (error) { captured = error; }
    assert.ok(captured instanceof AiProviderError);
    assert.equal((captured as AiProviderError).code, 'AI_OUTPUT_EMPTY');
    assert.equal((captured as AiProviderError).retryable, true);
    fake.chatContent = '{"ok":true}';
    fake.thinkingContent = '';
});

test('M5 Ollama：输出被长度上限截断时给出 AI_OUTPUT_TRUNCATED', async () => {
    resetAiFormatCapabilityCache();
    fake.requests.length = 0;
    fake.doneReason = 'length';
    let captured: unknown;
    try {
        await callOllamaChat({
            baseUrl, model: 'qwen3.5:9b', messages: [{ role: 'user', content: 'hi' }],
            schema: AI_TASK_JSON_SCHEMAS.enrich, timeoutMs: 5000, temperature: 0.1, maxOutputTokens: 100, task: 'enrich',
        });
    } catch (error) { captured = error; }
    assert.ok(captured instanceof AiProviderError);
    assert.equal((captured as AiProviderError).code, 'AI_OUTPUT_TRUNCATED');
    assert.equal((captured as AiProviderError).retryable, true);
    fake.doneReason = null;
});

test('M5 Ollama：超时是可重试错误', async () => {
    fake.requests.length = 0;
    fake.delayMs = 300;
    let captured: unknown;
    try {
        await callOllamaChat({
            baseUrl, model: 'qwen2.5:7b-instruct', messages: [{ role: 'user', content: 'hi' }],
            schema: AI_TASK_JSON_SCHEMAS.enrich, timeoutMs: 50, temperature: 0.1, maxOutputTokens: 100, task: 'enrich',
        });
    } catch (error) { captured = error; }
    assert.ok(captured instanceof AiProviderError);
    assert.equal((captured as AiProviderError).code, 'AI_PROVIDER_TIMEOUT');
    assert.equal((captured as AiProviderError).retryable, true);
    fake.delayMs = 0;
});

test('M5 Ollama：5xx 与 429 可重试，模型缺失与 4xx 不可重试', async () => {
    const cases: Array<[number, string, boolean]> = [
        [500, 'AI_PROVIDER_SERVER_ERROR', true],
        [503, 'AI_PROVIDER_SERVER_ERROR', true],
        [429, 'AI_PROVIDER_RATE_LIMITED', true],
        [404, 'AI_MODEL_NOT_FOUND', false],
        [400, 'AI_PROVIDER_BAD_REQUEST', false],
    ];
    for (const [status, code, retryable] of cases) {
        fake.forcedStatus = status;
        let captured: unknown;
        try {
            await callOllamaChat({
                baseUrl, model: 'qwen2.5:7b-instruct', messages: [{ role: 'user', content: 'hi' }],
                schema: AI_TASK_JSON_SCHEMAS.enrich, timeoutMs: 5000, temperature: 0.1, maxOutputTokens: 100, task: 'enrich',
            });
        } catch (error) { captured = error; }
        assert.ok(captured instanceof AiProviderError, `HTTP ${status} 必须抛 Provider 错误`);
        assert.equal((captured as AiProviderError).code, code);
        assert.equal((captured as AiProviderError).retryable, retryable);
    }
    fake.forcedStatus = null;
});
