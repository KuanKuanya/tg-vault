import type { AiTask } from './aiConfigService.js';
import { AI_TASK_JSON_SCHEMAS } from './aiSchemas.js';
import { findForbiddenContent } from './aiRedactionService.js';

/**
 * M5 AI 辅助内容理解：Ollama 调用契约（总方案 §13.3）。
 *
 * 契约要点：
 *  1. 健康检查：`GET {baseUrl}/api/tags`，校验可达、列出模型并确认配置模型存在；
 *  2. 结构化生成：`POST {baseUrl}/api/chat` + `stream: false`；
 *     首选 `format` 传 JSON Schema，旧版不支持对象 format 时回退 `format: "json"`（能力探测结果缓存）；
 *  3. 关闭思维链：请求体带 `think: false`。思维链模型（qwen3 等）默认先输出思维过程，
 *     会把 `num_predict` 预算耗尽后交回**空正文**，表现为「模型输出不是合法 JSON」；
 *     服务端不接受 `think` 字段时回退为不传该字段（能力探测结果缓存）；
 *  4. 参数控制：低温度（默认 0.1）、`num_ctx` 与 `num_predict` 可配，
 *     使用 `AbortSignal.timeout(timeoutMs)`；
 *  5. 无工具调用：请求体只允许 model / messages / stream / format / think / options / keep_alive / images，
 *     不暴露 function/tool，不传凭据、账号、网盘参数或可执行参数；
 *  6. 可重试错误：超时、连接失败、5xx、限流；不可重试：模型不存在、持续 Schema 非法、输入超限、配置错误。
 *
 * 本模块是**唯一**发起网络请求的 AI 模块；服务层不得在数据库事务里调用它。
 */

/** Provider 错误（带稳定错误码与可重试标记）。 */
export class AiProviderError extends Error {
    readonly statusCode: number;
    readonly code: string;
    readonly retryable: boolean;

    constructor(message: string, code: string, statusCode = 502, retryable = false) {
        super(message);
        this.name = 'AiProviderError';
        this.code = code;
        this.statusCode = statusCode;
        this.retryable = retryable;
    }
}

/** Ollama 模型信息。 */
export interface OllamaModelInfo {
    name: string;
    size: number;
    digest: string;
}

/** 健康检查结果（与 HTTP 契约一致）。 */
export interface OllamaHealthResult {
    reachable: boolean;
    models: OllamaModelInfo[];
    textModel: { name: string; available: boolean; digest: string } | null;
    visionModel: { name: string; available: boolean; digest: string } | null;
    errorCode?: string;
    errorMessage?: string;
}

/** 聊天调用参数。 */
export interface OllamaChatOptions {
    baseUrl: string;
    model: string;
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
    /** 输出的 JSON Schema；为空时只传 `format: "json"`。 */
    schema?: Record<string, unknown>;
    timeoutMs: number;
    temperature: number;
    maxOutputTokens: number;
    numCtx?: number;
    keepAlive?: string;
    /** 受控派生图（base64，不带 data URL 前缀）。 */
    images?: string[];
    /** 任务类型（用于挑选默认 Schema）。 */
    task?: AiTask;
    /** 注入的 fetch 实现（测试用）。 */
    fetchImpl?: typeof fetch;
    /** 外部取消信号（worker 优雅停止时取消在飞请求）。 */
    signal?: AbortSignal;
}

/** 聊天调用结果。 */
export interface OllamaChatResult {
    content: string;
    model: string;
    promptEvalCount: number | null;
    evalCount: number | null;
    totalDurationMs: number | null;
    /** 实际使用的 format 模式。 */
    formatMode: 'schema' | 'json';
}

/** 模型摘要探测结果。 */
export interface OllamaEmbedOptions {
    baseUrl: string;
    model: string;
    input: string;
    timeoutMs: number;
    keepAlive?: string;
    fetchImpl?: typeof fetch;
}

/** format 能力探测缓存：键为 baseUrl + 模型，值为是否支持对象 format。 */
const formatCapabilityCache = new Map<string, 'schema' | 'json'>();

/** think 能力探测缓存：键为 baseUrl + 模型，值为服务端是否接受 `think` 字段。 */
const thinkCapabilityCache = new Map<string, boolean>();

/** 清理能力探测缓存（测试与配置变更后使用）。 */
export function resetAiFormatCapabilityCache(): void {
    formatCapabilityCache.clear();
    thinkCapabilityCache.clear();
}

/** 构造请求体：只放白名单字段，任何凭据/账号/网盘参数都没有入口。 */
function buildChatBody(
    options: OllamaChatOptions,
    formatMode: 'schema' | 'json',
    includeThink: boolean,
): Record<string, unknown> {
    const body: Record<string, unknown> = {
        model: options.model,
        messages: options.messages,
        stream: false,
        format: formatMode === 'schema'
            ? (options.schema ?? AI_TASK_JSON_SCHEMAS[options.task ?? 'enrich'])
            : 'json',
        options: {
            temperature: options.temperature,
            num_predict: options.maxOutputTokens,
            ...(options.numCtx ? { num_ctx: options.numCtx } : {}),
        },
    };
    // 结构化产出不需要思维链；不关掉时思维链会吃光 num_predict 预算并返回空正文。
    if (includeThink) body.think = false;
    if (options.keepAlive) body.keep_alive = options.keepAlive;
    if (options.images && options.images.length) body.images = options.images;
    return body;
}

/** 运行期护栏：模型请求体里不得出现链接、提取码、@用户名或联系方式。 */
export function assertAiRequestBodyIsClean(body: Record<string, unknown>): void {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    for (const message of messages as Array<{ content?: unknown }>) {
        const content = typeof message?.content === 'string' ? message.content : '';
        const kinds = findForbiddenContent(content);
        if (kinds.length) {
            throw new AiProviderError('模型请求体包含禁止内容，已阻断发送', 'AI_REQUEST_BODY_NOT_CLEAN', 500, false);
        }
    }
}

async function readJson(response: Response): Promise<{ status: number; json: unknown; text: string }> {
    const text = await response.text().catch(() => '');
    let json: unknown;
    if (text) {
        try { json = JSON.parse(text); } catch { json = undefined; }
    }
    return { status: response.status, json, text };
}

function errorFromResponse(status: number, text: string): AiProviderError {
    if (status === 404) {
        return new AiProviderError('Ollama 未找到指定模型', 'AI_MODEL_NOT_FOUND', 502, false);
    }
    if (status === 429) {
        return new AiProviderError('Ollama 触发限流', 'AI_PROVIDER_RATE_LIMITED', 429, true);
    }
    if (status >= 500) {
        return new AiProviderError(`Ollama 服务端错误（HTTP ${status}）`, 'AI_PROVIDER_SERVER_ERROR', 502, true);
    }
    return new AiProviderError(`Ollama 拒绝了请求（HTTP ${status}）`, 'AI_PROVIDER_BAD_REQUEST', 502, false);
}

async function postJson(
    url: string,
    body: unknown,
    timeoutMs: number,
    fetchImpl: typeof fetch,
    externalSignal?: AbortSignal,
): Promise<{ status: number; json: unknown; text: string }> {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = externalSignal ? AbortSignal.any([timeoutSignal, externalSignal]) : timeoutSignal;
    let response: Response;
    try {
        response = await fetchImpl(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(body),
            signal,
        });
    } catch (error) {
        const name = (error as { name?: string })?.name;
        if (name === 'TimeoutError' || name === 'AbortError') {
            throw new AiProviderError('Ollama 请求超时', 'AI_PROVIDER_TIMEOUT', 504, true);
        }
        throw new AiProviderError('无法连接 Ollama 服务', 'AI_PROVIDER_UNREACHABLE', 502, true);
    }
    return await readJson(response);
}

/** 判断 400 响应是否是「不支持对象 format」。 */
function isFormatUnsupported(text: string): boolean {
    return /format|schema/i.test(text);
}

/** 判断 400 响应是否是「不支持 think 字段」。 */
function isThinkUnsupported(text: string): boolean {
    return /think/i.test(text);
}

/**
 * 调用 Ollama 生成结构化输出。
 *
 * 首次尝试使用 JSON Schema；若服务端不支持对象 format，则回退 `format: "json"`
 * 并把结论记入能力探测缓存（同一 baseUrl + 模型不再重复试错）。
 *
 * 同时默认关闭思维链（`think: false`）：思维链模型会把 `num_predict` 预算耗在
 * 思维过程上，最终交回空正文；服务端不接受该字段时自动回退为不传该字段。
 */
export async function callOllamaChat(options: OllamaChatOptions): Promise<OllamaChatResult> {
    const fetchImpl = options.fetchImpl ?? fetch;
    const cacheKey = `${options.baseUrl}|${options.model}`;
    let mode = formatCapabilityCache.get(cacheKey) ?? 'schema';
    let includeThink = thinkCapabilityCache.get(cacheKey) ?? true;
    let response = await postJson(
        `${options.baseUrl}/api/chat`,
        buildChatBody(options, mode, includeThink),
        options.timeoutMs,
        fetchImpl,
        options.signal,
    );
    if (response.status === 400 && includeThink && isThinkUnsupported(response.text)) {
        thinkCapabilityCache.set(cacheKey, false);
        includeThink = false;
        response = await postJson(
            `${options.baseUrl}/api/chat`,
            buildChatBody(options, mode, includeThink),
            options.timeoutMs,
            fetchImpl,
            options.signal,
        );
    }
    if (response.status === 400 && mode === 'schema' && isFormatUnsupported(response.text)) {
        formatCapabilityCache.set(cacheKey, 'json');
        mode = 'json';
        response = await postJson(
            `${options.baseUrl}/api/chat`,
            buildChatBody(options, mode, includeThink),
            options.timeoutMs,
            fetchImpl,
            options.signal,
        );
    }
    if (response.status < 200 || response.status >= 300) {
        throw errorFromResponse(response.status, response.text);
    }
    const body = (response.json ?? {}) as {
        model?: string;
        message?: { content?: string; thinking?: string };
        prompt_eval_count?: number;
        eval_count?: number;
        total_duration?: number;
        done_reason?: string;
    };
    const content = typeof body.message?.content === 'string' ? body.message.content : '';
    if (typeof body.done_reason === 'string' && body.done_reason === 'length') {
        // 输出被 num_predict 截断：JSON 必然不完整，不能当成功，也不能当「非法 JSON」。
        throw new AiProviderError(
            '模型输出被长度上限截断，请调高 AI 配置的 maxOutputTokens',
            'AI_OUTPUT_TRUNCATED',
            502,
            true,
        );
    }
    if (!content.trim()) {
        // 空正文不能再往下当「非法 JSON」处理，否则错误信息掩盖真实原因。
        const thinkingLen = typeof body.message?.thinking === 'string' ? body.message.thinking.length : 0;
        throw new AiProviderError(
            thinkingLen > 0
                ? '模型只返回了思维链内容，未产出正文'
                : '模型未返回任何内容',
            'AI_OUTPUT_EMPTY',
            502,
            true,
        );
    }
    return {
        content,
        model: typeof body.model === 'string' ? body.model : options.model,
        promptEvalCount: typeof body.prompt_eval_count === 'number' ? body.prompt_eval_count : null,
        evalCount: typeof body.eval_count === 'number' ? body.eval_count : null,
        totalDurationMs: typeof body.total_duration === 'number' ? Math.round(body.total_duration / 1e6) : null,
        formatMode: mode,
    };
}

/** 调用 Ollama 向量接口（可选能力；失败不影响基础链路）。 */
export async function callOllamaEmbed(options: OllamaEmbedOptions): Promise<number[]> {
    const fetchImpl = options.fetchImpl ?? fetch;
    const response = await postJson(
        `${options.baseUrl}/api/embed`,
        { model: options.model, input: options.input, ...(options.keepAlive ? { keep_alive: options.keepAlive } : {}) },
        options.timeoutMs,
        fetchImpl,
    );
    if (response.status < 200 || response.status >= 300) {
        throw errorFromResponse(response.status, response.text);
    }
    const body = (response.json ?? {}) as { embeddings?: number[][]; embedding?: number[] };
    const vector = body.embeddings?.[0] ?? body.embedding;
    if (!Array.isArray(vector) || !vector.every(item => typeof item === 'number' && Number.isFinite(item))) {
        throw new AiProviderError('Ollama 向量返回格式无效', 'AI_PROVIDER_BAD_RESPONSE', 502, false);
    }
    return vector;
}

/**
 * 健康检查：探测可达性、列出模型并确认配置模型存在。
 *
 * 失败时不抛出异常，而是返回带 errorCode / errorMessage 的结果（前端据此展示原因）。
 */
export async function checkOllamaHealth(options: {
    baseUrl: string;
    textModel: string;
    visionModel: string;
    timeoutMs: number;
    fetchImpl?: typeof fetch;
}): Promise<OllamaHealthResult> {
    const fetchImpl = options.fetchImpl ?? fetch;
    let response: Response;
    try {
        response = await fetchImpl(`${options.baseUrl}/api/tags`, {
            method: 'GET',
            headers: { Accept: 'application/json' },
            signal: AbortSignal.timeout(options.timeoutMs),
        });
    } catch (error) {
        const name = (error as { name?: string })?.name;
        if (name === 'TimeoutError' || name === 'AbortError') {
            return {
                reachable: false,
                models: [],
                textModel: null,
                visionModel: null,
                errorCode: 'AI_PROVIDER_TIMEOUT',
                errorMessage: 'Ollama 健康检查超时',
            };
        }
        return {
            reachable: false,
            models: [],
            textModel: null,
            visionModel: null,
            errorCode: 'AI_PROVIDER_UNREACHABLE',
            errorMessage: '无法连接 Ollama 服务',
        };
    }
    if (response.status < 200 || response.status >= 300) {
        return {
            reachable: false,
            models: [],
            textModel: null,
            visionModel: null,
            errorCode: 'AI_PROVIDER_BAD_RESPONSE',
            errorMessage: `Ollama 健康检查失败（HTTP ${response.status}）`,
        };
    }
    const parsed = await readJson(response);
    const body = (parsed.json ?? {}) as { models?: Array<{ name?: string; size?: number; digest?: string }> };
    const models: OllamaModelInfo[] = (Array.isArray(body.models) ? body.models : [])
        .filter(item => typeof item?.name === 'string')
        .map(item => ({
            name: String(item.name),
            size: typeof item.size === 'number' ? item.size : 0,
            digest: typeof item.digest === 'string' ? item.digest : '',
        }));
    const pick = (name: string): { name: string; available: boolean; digest: string } | null => {
        if (!name) return null;
        const found = models.find(model => model.name === name)
            ?? models.find(model => model.name.split(':')[0] === name.split(':')[0]);
        return { name, available: Boolean(found), digest: found?.digest ?? '' };
    };
    return {
        reachable: true,
        models,
        textModel: pick(options.textModel),
        visionModel: pick(options.visionModel),
    };
}
