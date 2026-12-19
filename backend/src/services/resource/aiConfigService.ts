import { z } from 'zod';
import type { Pool, PoolClient } from 'pg';
import { pool } from '../../db/index.js';
import { decryptSettingValue, encryptSettingValue } from '../../utils/credentialCrypto.js';
import { assertAllowedAiBaseUrl, AiHostPolicyError } from './aiHostPolicy.js';

/**
 * M5 AI 辅助内容理解：全局配置（总方案 §13.2）。
 *
 * 边界：
 * - 配置存 `system_settings.resource_ai_config`（JSON）。本机 Ollama 无令牌，
 *   沿用 credentialCrypto 的加解密入口对非敏感键是无副作用的；
 * - `enabled` 默认 false，含义是**零外部请求**：不入队、不启动 worker 调用、不发 HTTP；
 * - 模型名只是配置项，行为不得依赖写死的模型名；真实模型摘要（model_digest）另行记录；
 * - 主机白名单对 HTTP 与 HTTPS 一致生效（见 aiHostPolicy）。
 */

/** 读取句柄：连接池与事务客户端都提供 query。 */
export type AiReadDb = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

/** 全局配置设置键。 */
export const AI_CONFIG_SETTING_KEY = 'resource_ai_config';
/** 来源级灰度与权限设置键（JSON：sourceId -> 来源设置）。 */
export const AI_SOURCE_SETTINGS_KEY = 'resource_ai_source_settings';
/** AI 暂停状态设置键（JSON：{ paused: boolean }）。 */
export const AI_PAUSE_SETTING_KEY = 'resource_ai_pause_state';

/** 支持的 AI 任务类型（总方案 §13.5）。 */
export const AI_TASKS = ['enrich', 'ad_detect', 'dedup_compare', 'image_analyze', 'embedding', 'qa'] as const;
export type AiTask = typeof AI_TASKS[number];

/** AI 目标类型。 */
export const AI_TARGET_TYPES = ['candidate', 'image_usage'] as const;
export type AiTargetType = typeof AI_TARGET_TYPES[number];

/** AI 配置错误（带稳定错误码）。 */
export class AiConfigError extends Error {
    readonly statusCode: number;
    readonly code: string;

    constructor(code: string, message: string, statusCode = 400) {
        super(message);
        this.name = 'AiConfigError';
        this.code = code;
        this.statusCode = statusCode;
    }
}

/**
 * AI 全局配置。
 *
 * 默认值必须与总方案 §13.2 完全一致；`extraAllowedHosts` 是可选的额外白名单，
 * 默认不出现（缺省即为空列表），因此默认配置对象与规范逐字段相等。
 */
export interface AiConfig {
    enabled: boolean;
    provider: 'ollama';
    baseUrl: string;
    textModel: string;
    visionModel: string;
    embeddingModel: string;
    autoEnqueueNewCandidates: boolean;
    timeoutMs: number;
    concurrency: number;
    maxInputChars: number;
    maxOutputTokens: number;
    temperature: number;
    dailyJobLimit: number;
    maxAttempts: number;
    keepAlive: string;
    allowImageAnalysis: boolean;
    redactionVersion: string;
    taxonomyVersion: string;
    /** 额外的允许主机（可选；缺省为空）。 */
    extraAllowedHosts?: string[];
    /** 上下文窗口（可选；缺省由 provider 使用自身默认值）。 */
    numCtx?: number;
}

/** 默认配置（总方案 §13.2）。 */
export const DEFAULT_AI_CONFIG: AiConfig = {
    enabled: false,
    provider: 'ollama',
    baseUrl: 'http://host.docker.internal:11434',
    textModel: 'qwen2.5:7b-instruct',
    visionModel: 'qwen2.5-vl:7b',
    embeddingModel: '',
    autoEnqueueNewCandidates: true,
    timeoutMs: 90000,
    concurrency: 1,
    maxInputChars: 6000,
    // 兜底预算：思维链关闭后 enrich 的完整 Schema 输出约需 1100 token，
    // 1200 会在长标题/多证据场景被截断，2048 留出余量。
    maxOutputTokens: 2048,
    temperature: 0.1,
    dailyJobLimit: 200,
    maxAttempts: 3,
    keepAlive: '10m',
    allowImageAnalysis: false,
    redactionVersion: 'ai-redact-v1',
    taxonomyVersion: 'image-taxonomy-v1',
};

const hostListSchema = z.array(z.string().min(1).max(255)).max(32);

/** 配置校验：未知字段一律拒绝，避免 UI 写入拼错的键被静默忽略。 */
export const aiConfigSchema = z.object({
    enabled: z.boolean(),
    provider: z.literal('ollama'),
    baseUrl: z.string().min(1).max(512),
    textModel: z.string().max(200),
    visionModel: z.string().max(200),
    embeddingModel: z.string().max(200),
    autoEnqueueNewCandidates: z.boolean(),
    timeoutMs: z.number().int().min(1000).max(600000),
    concurrency: z.number().int().min(1).max(8),
    maxInputChars: z.number().int().min(200).max(200000),
    maxOutputTokens: z.number().int().min(64).max(32768),
    temperature: z.number().min(0).max(2),
    dailyJobLimit: z.number().int().min(1).max(100000),
    maxAttempts: z.number().int().min(1).max(10),
    keepAlive: z.string().min(1).max(32),
    allowImageAnalysis: z.boolean(),
    redactionVersion: z.string().min(1).max(64),
    taxonomyVersion: z.string().min(1).max(64),
    extraAllowedHosts: hostListSchema.optional(),
    numCtx: z.number().int().min(512).max(262144).optional(),
}).strict();

/** 来源级 AI 设置（来源灰度与显式开关）。 */
export interface AiSourceSetting {
    /** 来源级 AI 开关：缺省视为未开启（来源级开关只能收紧，不能覆盖策略拒绝）。 */
    enabled: boolean;
    /** 推理缓存复用范围；缺省按来源私域处理（不跨来源复用）。 */
    reuseScope?: string;
}

export const aiSourceSettingsSchema = z.record(z.string().uuid(), z.object({
    enabled: z.boolean(),
    reuseScope: z.string().min(1).max(200).optional(),
}).strict());

/** 读取原始设置值（未解密）。 */
async function readSetting(database: AiReadDb, key: string): Promise<string | null> {
    const result = await database.query('SELECT value FROM system_settings WHERE key = $1', [key]);
    if (!result.rowCount) return null;
    return String(result.rows[0].value);
}

/** 写入设置值（沿用 credentialCrypto 的入口；非敏感键为无副作用直通）。 */
async function writeSetting(database: AiReadDb, key: string, value: string): Promise<void> {
    await database.query(`INSERT INTO system_settings (key, value) VALUES ($1, $2)
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [key, encryptSettingValue(key, value)]);
}

/**
 * 读取 AI 全局配置。
 *
 * 没有配置行时返回默认配置（`enabled=false`，因此不会产生任何外部请求）。
 * 配置损坏时抛出稳定错误码，而不是静默回退到默认值（静默回退会掩盖「已开启」的真实状态）。
 */
export async function readAiConfig(database: AiReadDb = pool): Promise<AiConfig> {
    const raw = await readSetting(database, AI_CONFIG_SETTING_KEY);
    if (raw === null) return { ...DEFAULT_AI_CONFIG };
    const decrypted = decryptSettingValue(AI_CONFIG_SETTING_KEY, raw);
    let parsed: unknown;
    try {
        parsed = JSON.parse(decrypted);
    } catch {
        throw new AiConfigError('AI_CONFIG_CORRUPTED', 'AI 配置无法读取，请重新保存', 500);
    }
    const result = aiConfigSchema.safeParse(parsed);
    if (!result.success) {
        throw new AiConfigError('AI_CONFIG_CORRUPTED', 'AI 配置无法读取，请重新保存', 500);
    }
    return result.data as AiConfig;
}

/**
 * 合并并保存 AI 全局配置。
 *
 * - 只接受部分配置；未知键被拒绝；
 * - 开启时必须先通过主机白名单校验（HTTP 与 HTTPS 同一白名单）；
 * - 开启时必须配置文本模型；开启图片分析时必须配置视觉模型。
 */
export async function writeAiConfig(patch: unknown, database: AiReadDb = pool): Promise<AiConfig> {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        throw new AiConfigError('AI_CONFIG_INVALID', 'AI 配置必须是对象');
    }
    const partial = aiConfigSchema.partial().strict().safeParse(patch);
    if (!partial.success) {
        throw new AiConfigError('AI_CONFIG_INVALID', 'AI 配置字段无效：' + partial.error.issues.map(issue => issue.path.join('.')).join('、'));
    }
    let current: AiConfig;
    try {
        current = await readAiConfig(database);
    } catch (error) {
        if (error instanceof AiConfigError && error.code === 'AI_CONFIG_CORRUPTED') current = { ...DEFAULT_AI_CONFIG };
        else throw error;
    }
    const merged: AiConfig = { ...current, ...(partial.data as Partial<AiConfig>) };
    if (merged.extraAllowedHosts) {
        merged.extraAllowedHosts = merged.extraAllowedHosts.map(host => host.trim().toLowerCase()).filter(Boolean);
    }
    try {
        assertAllowedAiBaseUrl(merged.baseUrl, merged.extraAllowedHosts ?? []);
    } catch (error) {
        if (error instanceof AiHostPolicyError) throw new AiConfigError(error.code, error.message, error.statusCode);
        throw error;
    }
    if (merged.enabled) {
        if (!merged.textModel.trim()) {
            throw new AiConfigError('AI_MODEL_NOT_CONFIGURED', '开启 AI 前必须配置文本模型');
        }
        if (merged.allowImageAnalysis && !merged.visionModel.trim()) {
            throw new AiConfigError('AI_MODEL_NOT_CONFIGURED', '开启图片分析前必须配置视觉模型');
        }
    }
    await writeSetting(database, AI_CONFIG_SETTING_KEY, JSON.stringify(merged));
    return merged;
}

/** 读取来源级 AI 设置。 */
export async function readAiSourceSettings(database: AiReadDb = pool): Promise<Record<string, AiSourceSetting>> {
    const raw = await readSetting(database, AI_SOURCE_SETTINGS_KEY);
    if (raw === null) return {};
    let parsed: unknown;
    try {
        parsed = JSON.parse(decryptSettingValue(AI_SOURCE_SETTINGS_KEY, raw));
    } catch {
        throw new AiConfigError('AI_SOURCE_SETTINGS_CORRUPTED', '来源级 AI 设置无法读取，请重新保存', 500);
    }
    const result = aiSourceSettingsSchema.safeParse(parsed);
    if (!result.success) {
        throw new AiConfigError('AI_SOURCE_SETTINGS_CORRUPTED', '来源级 AI 设置无法读取，请重新保存', 500);
    }
    return result.data as Record<string, AiSourceSetting>;
}

/** 保存来源级 AI 设置。 */
export async function writeAiSourceSettings(
    settings: unknown,
    database: AiReadDb = pool,
): Promise<Record<string, AiSourceSetting>> {
    const result = aiSourceSettingsSchema.safeParse(settings);
    if (!result.success) {
        throw new AiConfigError('AI_SOURCE_SETTINGS_INVALID', '来源级 AI 设置无效');
    }
    await writeSetting(database, AI_SOURCE_SETTINGS_KEY, JSON.stringify(result.data));
    return result.data as Record<string, AiSourceSetting>;
}

/** 读取 AI 暂停状态。 */
export async function readAiPausedState(database: AiReadDb = pool): Promise<boolean> {
    const raw = await readSetting(database, AI_PAUSE_SETTING_KEY);
    if (raw === null) return false;
    try {
        const parsed = JSON.parse(decryptSettingValue(AI_PAUSE_SETTING_KEY, raw)) as { paused?: unknown };
        return parsed?.paused === true;
    } catch {
        return false;
    }
}

/** 写入 AI 暂停状态。 */
export async function writeAiPausedState(paused: boolean, database: AiReadDb = pool): Promise<boolean> {
    await writeSetting(database, AI_PAUSE_SETTING_KEY, JSON.stringify({ paused }));
    return paused;
}
