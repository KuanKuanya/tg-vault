import type { Pool } from 'pg';

/**
 * M7-S6 视频处理配额（总方案 §10.5 配额与成本、§10.6 存储成本与清理、§15.1 M7 视频处理）。
 *
 * 背景：`videoBranding.ts` / `videoBrandingFiles.ts` 之前把「单文件 64 MiB」「插入点 120 秒」
 * 「广告 30 秒」「成片 151 秒」四组上限硬编码在代码里，部署方无法按账号/来源调整，
 * 也没有任何观测手段能回答「这次为什么被拒」。本模块把上限变成可配置量：
 *
 * - 默认值保持原样（64 MiB / 120 秒 / 30 秒 / 151 秒），避免行为回归；
 * - 环境变量可覆盖（`VIDEO_BRANDING_*`），便于灰度与临时放宽；
 * - 库内配额（表 `resource_video_processing_limits`）优先级最高，按作用域由近及远取：
 *   account → source → global；
 * - 读库失败**明确失败**（抛 `VIDEO_QUOTA_LOOKUP_FAILED`），绝不静默回落默认值：
 *   没有证据不是好证据，配额读不出来就不能假装「按默认值放行」。
 *
 * 非法环境变量（负数、非数字、0）一律忽略并回落默认值，同时把变量名记进
 * `invalidEnvKeys` 供观测；`limitsSource` 表示最终生效值的来源。
 */

/** 配额作用域：账号 > 来源 > 全局。 */
export type VideoBrandingLimitScopeType = 'global' | 'source' | 'account';

/** 全局作用域固定使用的 `scope_key`。 */
export const GLOBAL_VIDEO_LIMIT_SCOPE_KEY = 'global';

/** 作用域由近及远的顺序（数值大者更近）。 */
const SCOPE_RANK: Record<VideoBrandingLimitScopeType, number> = { account: 3, source: 2, global: 1 };

/** 生效中的视频处理上限。 */
export interface VideoBrandingLimits {
    /** 单次视频处理的输入+广告总字节上限。 */
    maxVideoBytes: number;
    /** 正片最长时长（秒）。 */
    maxSourceDurationSeconds: number;
    /** 广告最长时长（秒）。 */
    maxAdDurationSeconds: number;
    /** 成片最长时长（秒）。 */
    maxOutputDurationSeconds: number;
    /** 单个分块字节上限（供大文件流式分块使用）。 */
    maxChunkBytes: number;
    /** 最终生效值的来源：`database` 库内配额 > `env` 环境变量 > `default` 内置默认。 */
    limitsSource: 'default' | 'env' | 'database';
    /** 被忽略的非法环境变量名（只含变量名，不含取值）。 */
    invalidEnvKeys: string[];
}

/** 内置默认值：与本模块落地前的硬编码值完全一致。 */
export const DEFAULT_VIDEO_BRANDING_LIMITS = {
    maxVideoBytes: 64 * 1024 * 1024,
    maxSourceDurationSeconds: 120,
    maxAdDurationSeconds: 30,
    maxOutputDurationSeconds: 151,
    maxChunkBytes: 8 * 1024 * 1024,
} as const;

/** 稳定错误码：调用方与运维台账按这些码分流。 */
export type VideoBrandingLimitsErrorCode = 'VIDEO_QUOTA_LOOKUP_FAILED' | 'VIDEO_QUOTA_INVALID_ROW';

/** 配额读取/校验失败：绝不静默回落默认值。 */
export class VideoBrandingLimitsError extends Error {
    constructor(readonly code: VideoBrandingLimitsErrorCode, message: string) {
        super(message);
        this.name = 'VideoBrandingLimitsError';
    }
}

/** 作用域查询条件：省略 `scopeType` 时只取全局配额。 */
export interface VideoBrandingLimitScope {
    scopeType?: VideoBrandingLimitScopeType;
    scopeKey?: string;
}

/** 只需要 `query` 能力的最小数据库接口（`Pool` 与 `PoolClient` 都满足）。 */
export interface VideoBrandingLimitDb {
    query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
}

const ENV_KEYS = {
    maxVideoBytes: 'VIDEO_BRANDING_MAX_BYTES',
    maxSourceDurationSeconds: 'VIDEO_BRANDING_MAX_SOURCE_SECONDS',
    maxAdDurationSeconds: 'VIDEO_BRANDING_MAX_AD_SECONDS',
    maxOutputDurationSeconds: 'VIDEO_BRANDING_MAX_OUTPUT_SECONDS',
    maxChunkBytes: 'VIDEO_BRANDING_MAX_CHUNK_BYTES',
} as const;

interface ParsedEnv {
    values: Partial<Record<keyof typeof ENV_KEYS, number>>;
    invalidEnvKeys: string[];
}

/**
 * 解析环境变量：
 * - 字节上限必须是正整数；
 * - 时长上限必须是正数（允许小数秒）；
 * - 非法值（非数字、负数、0、溢出）一律忽略并回落默认值，同时记录变量名。
 */
function parseEnv(env: NodeJS.ProcessEnv): ParsedEnv {
    const values: ParsedEnv['values'] = {};
    const invalidEnvKeys: string[] = [];
    const readNumber = (key: keyof typeof ENV_KEYS, integer: boolean): number | undefined => {
        const raw = env[ENV_KEYS[key]];
        if (raw === undefined || raw.trim() === '') return undefined;
        const parsed = Number(raw.trim());
        if (!Number.isFinite(parsed) || parsed <= 0 || (integer && !Number.isSafeInteger(parsed))) {
            invalidEnvKeys.push(ENV_KEYS[key]);
            return undefined;
        }
        return parsed;
    };
    const maxVideoBytes = readNumber('maxVideoBytes', true);
    const maxSourceDurationSeconds = readNumber('maxSourceDurationSeconds', false);
    const maxAdDurationSeconds = readNumber('maxAdDurationSeconds', false);
    const maxOutputDurationSeconds = readNumber('maxOutputDurationSeconds', false);
    const maxChunkBytes = readNumber('maxChunkBytes', true);
    if (maxVideoBytes !== undefined) values.maxVideoBytes = maxVideoBytes;
    if (maxSourceDurationSeconds !== undefined) values.maxSourceDurationSeconds = maxSourceDurationSeconds;
    if (maxAdDurationSeconds !== undefined) values.maxAdDurationSeconds = maxAdDurationSeconds;
    if (maxOutputDurationSeconds !== undefined) values.maxOutputDurationSeconds = maxOutputDurationSeconds;
    if (maxChunkBytes !== undefined) values.maxChunkBytes = maxChunkBytes;
    return { values, invalidEnvKeys };
}

/**
 * 按「环境变量 → 内置默认值」解析上限（纯函数，不访问数据库）。
 */
export function resolveVideoBrandingLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): VideoBrandingLimits {
    const { values, invalidEnvKeys } = parseEnv(env);
    const applied = Object.keys(values).length > 0;
    return {
        maxVideoBytes: values.maxVideoBytes ?? DEFAULT_VIDEO_BRANDING_LIMITS.maxVideoBytes,
        maxSourceDurationSeconds: values.maxSourceDurationSeconds ?? DEFAULT_VIDEO_BRANDING_LIMITS.maxSourceDurationSeconds,
        maxAdDurationSeconds: values.maxAdDurationSeconds ?? DEFAULT_VIDEO_BRANDING_LIMITS.maxAdDurationSeconds,
        maxOutputDurationSeconds: values.maxOutputDurationSeconds ?? DEFAULT_VIDEO_BRANDING_LIMITS.maxOutputDurationSeconds,
        maxChunkBytes: values.maxChunkBytes ?? DEFAULT_VIDEO_BRANDING_LIMITS.maxChunkBytes,
        limitsSource: applied ? 'env' : 'default',
        invalidEnvKeys,
    };
}

interface LimitRow {
    scope_type: string;
    scope_key: string;
    max_video_bytes: string | number;
    max_source_duration_seconds: string | number;
    max_ad_duration_seconds: string | number;
    max_output_duration_seconds: string | number;
    max_chunk_bytes: string | number;
}

function positiveNumber(value: string | number, field: string): number {
    const parsed = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new VideoBrandingLimitsError('VIDEO_QUOTA_INVALID_ROW', `视频配额行字段 ${field} 非法`);
    }
    return parsed;
}

/**
 * 作用域候选链：按「由近及远」返回 `scope_type` + `scope_key` 组合。
 *
 * - 传入 `account` 时：account/key → source/key → global/global
 * - 传入 `source` 时：source/key → global/global
 * - 传入 `global` 或不传时：global/(key 或 'global')
 *
 * 父级作用域沿用同一 `scope_key` 逐级放宽，因此调用方只需要知道最细的那一级键。
 */
export function videoBrandingScopeChain(scope: VideoBrandingLimitScope = {}): Array<{ scopeType: VideoBrandingLimitScopeType; scopeKey: string }> {
    const chain: Array<{ scopeType: VideoBrandingLimitScopeType; scopeKey: string }> = [];
    const push = (scopeType: VideoBrandingLimitScopeType, scopeKey: string) => {
        if (!chain.some(entry => entry.scopeType === scopeType && entry.scopeKey === scopeKey)) {
            chain.push({ scopeType, scopeKey });
        }
    };
    const scopeKey = scope.scopeKey?.trim();
    if (scope.scopeType === 'account' && scopeKey) {
        push('account', scopeKey);
        push('source', scopeKey);
    } else if (scope.scopeType === 'source' && scopeKey) {
        push('source', scopeKey);
    }
    push('global', scope.scopeType === 'global' && scopeKey ? scopeKey : GLOBAL_VIDEO_LIMIT_SCOPE_KEY);
    return chain;
}

/**
 * 解析视频处理上限。
 *
 * 重载说明：
 * - `resolveVideoBrandingLimits(env?)`：**同步**，只按「环境变量 → 默认值」解析；
 * - `resolveVideoBrandingLimits(db, scope?)`：**异步**，按「库内配额 → 环境变量 → 默认值」解析。
 *
 * 库内配额按作用域由近及远取第一条当前生效（`effective_from <= now()` 且
 * `effective_until` 为空或尚未到期）的记录。读库失败抛
 * `VideoBrandingLimitsError('VIDEO_QUOTA_LOOKUP_FAILED')`，不静默回落。
 */
export function resolveVideoBrandingLimits(env?: NodeJS.ProcessEnv): VideoBrandingLimits;
export function resolveVideoBrandingLimits(db: VideoBrandingLimitDb, scope?: VideoBrandingLimitScope): Promise<VideoBrandingLimits>;
export function resolveVideoBrandingLimits(dbOrEnv?: VideoBrandingLimitDb | NodeJS.ProcessEnv, scope?: VideoBrandingLimitScope): VideoBrandingLimits | Promise<VideoBrandingLimits> {
    if (isLimitDb(dbOrEnv)) return resolveVideoBrandingLimitsFromDatabase(dbOrEnv, scope);
    return resolveVideoBrandingLimitsFromEnv(dbOrEnv ?? process.env);
}

function isLimitDb(value: unknown): value is VideoBrandingLimitDb {
    return !!value && typeof (value as { query?: unknown }).query === 'function';
}

/**
 * 库内配额优先的解析：account → source → global → 环境变量 → 默认值。
 */
export async function resolveVideoBrandingLimitsFromDatabase(
    db: VideoBrandingLimitDb,
    scope: VideoBrandingLimitScope = {},
): Promise<VideoBrandingLimits> {
    const chain = videoBrandingScopeChain(scope);
    let rows: LimitRow[];
    try {
        const result = await db.query(`SELECT scope_type, scope_key, max_video_bytes, max_source_duration_seconds,
            max_ad_duration_seconds, max_output_duration_seconds, max_chunk_bytes
            FROM resource_video_processing_limits
            WHERE effective_from <= now() AND (effective_until IS NULL OR effective_until > now())`);
        rows = (result.rows ?? []) as LimitRow[];
    } catch (error) {
        throw new VideoBrandingLimitsError('VIDEO_QUOTA_LOOKUP_FAILED', '读取视频处理配额失败');
    }
    const matched = chain
        .map(entry => ({ entry, row: rows.find(row => row.scope_type === entry.scopeType && row.scope_key === entry.scopeKey) }))
        .filter(candidate => candidate.row)
        .sort((left, right) => SCOPE_RANK[right.entry.scopeType] - SCOPE_RANK[left.entry.scopeType])[0];
    if (!matched?.row) return resolveVideoBrandingLimitsFromEnv();
    const row = matched.row;
    return {
        maxVideoBytes: positiveNumber(row.max_video_bytes, 'max_video_bytes'),
        maxSourceDurationSeconds: positiveNumber(row.max_source_duration_seconds, 'max_source_duration_seconds'),
        maxAdDurationSeconds: positiveNumber(row.max_ad_duration_seconds, 'max_ad_duration_seconds'),
        maxOutputDurationSeconds: positiveNumber(row.max_output_duration_seconds, 'max_output_duration_seconds'),
        maxChunkBytes: positiveNumber(row.max_chunk_bytes, 'max_chunk_bytes'),
        limitsSource: 'database',
        invalidEnvKeys: [],
    };
}
