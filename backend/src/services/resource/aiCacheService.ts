import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { pool } from '../../db/index.js';

/**
 * M5 AI 辅助内容理解：推理缓存（总方案 §13.6）。
 *
 * 关键不变式：
 * 1. **推理缓存与业务任务分离**：缓存只保存模型载荷，不承载目标授权；
 *    业务任务（resource_ai_jobs）与建议（resource_ai_suggestions）另行保存任务、采纳与审计。
 * 2. 缓存键必须包含：模型真实摘要 model_digest + task + prompt_version + schema_version +
 *    redaction_version + taxonomy_version + input_hash + reuse_scope。
 *    模型标签会漂移，因此不能只信标签，必须带上 /api/tags 返回的真实摘要。
 * 3. 不同候选即使脱敏输入相同，也各自生成任务与建议记录；缓存命中前仍需通过当前目标权限检查，
 *    且只能在 reuse_scope 允许的范围内复用。
 */

/** 缓存句柄。 */
export type AiCacheDb = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

/** 缓存键的 8 个组成部分。 */
export interface AiCacheKeyParts {
    modelDigest: string;
    task: string;
    promptVersion: string;
    schemaVersion: string;
    redactionVersion: string;
    taxonomyVersion: string;
    inputHash: string;
    reuseScope: string;
}

/** 缓存条目。 */
export interface AiCacheEntry {
    id: string;
    payload: Record<string, unknown>;
    modelDigest: string;
    task: string;
    promptVersion: string;
    schemaVersion: string;
    redactionVersion: string;
    taxonomyVersion: string;
    inputHash: string;
    reuseScope: string;
    createdAt: string;
    expiresAt: string;
}

/**
 * 计算缓存键（sha256）。
 *
 * 用 sha256 而不是明文拼接，是为了让任务表只保存一个定长摘要；
 * 8 个组成部分在缓存表里以独立列保存并有联合唯一约束，缓存键与唯一约束一一对应。
 */
export function buildAiCacheKey(parts: AiCacheKeyParts): string {
    const canonical = [
        parts.modelDigest,
        parts.task,
        parts.promptVersion,
        parts.schemaVersion,
        parts.redactionVersion,
        parts.taxonomyVersion,
        parts.inputHash,
        parts.reuseScope,
    ].join('|');
    return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/** 读取缓存条目（未命中或已过期返回 null）。 */
export async function readAiCache(parts: AiCacheKeyParts, database: AiCacheDb = pool): Promise<AiCacheEntry | null> {
    const result = await database.query(`SELECT id, payload, model_digest, task, prompt_version, schema_version,
            redaction_version, taxonomy_version, input_hash, reuse_scope, created_at, expires_at
        FROM resource_ai_inference_cache
        WHERE model_digest = $1 AND task = $2 AND prompt_version = $3 AND schema_version = $4
            AND redaction_version = $5 AND taxonomy_version = $6 AND input_hash = $7 AND reuse_scope = $8
            AND expires_at > now()`,
    [parts.modelDigest, parts.task, parts.promptVersion, parts.schemaVersion,
        parts.redactionVersion, parts.taxonomyVersion, parts.inputHash, parts.reuseScope]);
    const row = result.rows[0];
    if (!row) return null;
    return {
        id: String(row.id),
        payload: (row.payload ?? {}) as Record<string, unknown>,
        modelDigest: String(row.model_digest),
        task: String(row.task),
        promptVersion: String(row.prompt_version),
        schemaVersion: String(row.schema_version),
        redactionVersion: String(row.redaction_version),
        taxonomyVersion: String(row.taxonomy_version),
        inputHash: String(row.input_hash),
        reuseScope: String(row.reuse_scope),
        createdAt: new Date(row.created_at as string).toISOString(),
        expiresAt: new Date(row.expires_at as string).toISOString(),
    };
}

/** 写入缓存条目（已存在时刷新载荷与有效期）。 */
export async function writeAiCache(
    parts: AiCacheKeyParts,
    payload: Record<string, unknown>,
    expiresAt: Date,
    database: AiCacheDb = pool,
): Promise<void> {
    await database.query(`INSERT INTO resource_ai_inference_cache
            (model_digest, task, prompt_version, schema_version, redaction_version, taxonomy_version,
             input_hash, reuse_scope, payload, expires_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)
        ON CONFLICT (model_digest, task, prompt_version, schema_version, redaction_version, taxonomy_version,
                      input_hash, reuse_scope)
        DO UPDATE SET payload = EXCLUDED.payload, expires_at = EXCLUDED.expires_at`,
    [parts.modelDigest, parts.task, parts.promptVersion, parts.schemaVersion,
        parts.redactionVersion, parts.taxonomyVersion, parts.inputHash, parts.reuseScope,
        JSON.stringify(payload), expiresAt.toISOString()]);
}

/**
 * 清理过期且无引用的缓存载荷。
 *
 * 推理缓存与任务没有外键关系（缓存先于任务、且可跨目标复用），因此清理不会影响任务、建议或审计；
 * 任务、建议、审计本身不做级联删除。
 */
export async function purgeExpiredAiCache(database: AiCacheDb = pool): Promise<number> {
    const result = await database.query('DELETE FROM resource_ai_inference_cache WHERE expires_at <= now()');
    return result.rowCount ?? 0;
}

/**
 * 清理过期任务的输入快照（默认保留 90 天）。
 *
 * 只置空 input_snapshot，不删除任务、建议或审计；输入快照用于排障，保留期后仅保留哈希与统计。
 */
export async function purgeExpiredAiInputSnapshots(
    retentionDays: number,
    database: AiCacheDb = pool,
): Promise<number> {
    const result = await database.query(
        `UPDATE resource_ai_jobs SET input_snapshot = NULL, updated_at = now()
        WHERE input_snapshot IS NOT NULL AND created_at < now() - ($1 || ' days')::interval`,
    [String(Math.max(1, Math.floor(retentionDays)))]);
    return result.rowCount ?? 0;
}
