import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Pool, PoolClient } from 'pg';
import { pool, query } from '../../db/index.js';
import { transaction } from '../../db/transaction.js';
import { captureAndEvaluate } from './automationCases.js';
import { queueApprovedCandidate, queueNewTelegramShares } from './cloudSaveQueue.js';
import { enqueueHaloForCandidate } from './autoDistribution.js';
import { invalidateStaleDistributionOutputs } from './distributionEligibility.js';
import { currentAssetJoins, eligibleDistributionTargets } from './publishSources.js';
import {
    RESOURCE_CANDIDATE_STATUSES,
    type JsonObject,
    type ResourceCandidateInput,
    type ResourceCandidateStatus,
    type ResourceReviewInput,
    type ResourceSourceInput,
} from './types.js';

export class ResourceServiceError extends Error {
    readonly statusCode: number;

    constructor(message: string, statusCode = 400) {
        super(message);
        this.name = 'ResourceServiceError';
        this.statusCode = statusCode;
    }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function requiredText(value: unknown, field: string, maxLength = 500): string {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
        throw new ResourceServiceError(`${field} 不能为空且长度不能超过 ${maxLength}`);
    }
    return value.trim();
}

function optionalText(value: unknown, field: string, maxLength = 10_000): string | null {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string' || value.length > maxLength) throw new ResourceServiceError(`${field} 长度不能超过 ${maxLength}`);
    return value.trim();
}

function validateUuid(value: string, field: string): string {
    if (!UUID_PATTERN.test(value)) throw new ResourceServiceError(`${field} 无效`);
    return value;
}

function defaultCategoryForType(resourceType: string): string {
    if (resourceType === '影视') return '其他影视';
    if (resourceType === '课程') return '综合课程';
    if (resourceType === '游戏' || resourceType === 'game') return '单机游戏';
    if (resourceType === '小说') return '电子书';
    if (resourceType === '软件') return '软件工具';
    return '其他资料';
}

function toSource(row: Record<string, unknown>) {
    return {
        id: row.id, kind: row.kind, name: row.name, enabled: row.enabled, config: row.config,
        schedule: row.schedule, lastRunAt: row.last_run_at, lastError: row.last_error,
        createdBy: row.created_by, createdAt: row.created_at, updatedAt: row.updated_at,
    };
}

function toCandidate(row: Record<string, unknown>) {
    return {
        id: row.id, sourceId: row.source_id, sourceKind: row.source_kind, sourceName: row.source_name,
        rawContentId: row.raw_content_id, externalKey: row.external_key, title: row.title,
        description: row.description, resourceType: row.resource_type, category: row.category,
        tags: row.tags, releaseYear: row.release_year, version: row.resource_version,
        platform: row.platform, coverUrl: row.cover_url, confidence: row.confidence,
        status: row.status, normalizedData: row.normalized_data, createdAt: row.created_at,
        updatedAt: row.updated_at, reviewedAt: row.reviewed_at, reviewVersion: row.review_version,
        assetKind: row.asset_kind, hasManualShares: row.has_manual_shares, hasReadyDistribution: row.has_ready_distribution,
        rawContent: row.raw_content_id ? {
            id: row.raw_content_id, contentType: row.raw_content_type, title: row.raw_title,
            body: row.raw_body, payload: row.raw_payload, capturedAt: row.raw_captured_at,
        } : null,
    };
}

function toPublishItem(row: Record<string, unknown>) {
    return {
        id: row.id, candidateId: row.candidate_id, sourceId: row.source_id,
        externalKey: row.external_key, idempotencyKey: row.idempotency_key, status: row.status,
        attempts: row.attempts, payload: row.payload, lastError: row.last_error,
        haloResourceName: row.halo_resource_name, haloArticleName: row.halo_article_name,
        createdAt: row.created_at, updatedAt: row.updated_at, finishedAt: row.finished_at,
    };
}

function ensureStatus(value: unknown): ResourceCandidateStatus {
    if (typeof value !== 'string' || !RESOURCE_CANDIDATE_STATUSES.includes(value as ResourceCandidateStatus)) {
        throw new ResourceServiceError('候选审核状态无效');
    }
    return value as ResourceCandidateStatus;
}

export async function createResourceSource(input: ResourceSourceInput) {
    const kind = requiredText(input.kind, '来源类型', 80);
    const name = requiredText(input.name, '来源名称', 200);
    const result = await query(
        `INSERT INTO resource_sources (kind, name, enabled, config, schedule, created_by)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6) RETURNING *`,
        [kind, name, input.enabled ?? true, JSON.stringify(input.config || {}), optionalText(input.schedule, '采集计划', 200), optionalText(input.createdBy, '创建人', 200)],
    );
    return toSource(result.rows[0]);
}

export async function listResourceSources(filters: { kind?: string; enabled?: boolean }) {
    const result = await query(
        `SELECT * FROM resource_sources
         WHERE ($1::text IS NULL OR kind = $1) AND ($2::boolean IS NULL OR enabled = $2)
         ORDER BY created_at DESC, id DESC`,
        [filters.kind || null, filters.enabled === undefined ? null : filters.enabled],
    );
    return result.rows.map(toSource);
}

export async function getResourceSource(id: string) {
    validateUuid(id, '来源 ID');
    const result = await query('SELECT * FROM resource_sources WHERE id = $1', [id]);
    return result.rows[0] ? toSource(result.rows[0]) : null;
}

export async function updateResourceSource(id: string, input: Partial<ResourceSourceInput>) {
    validateUuid(id, '来源 ID');
    const result = await query(
        `UPDATE resource_sources
         SET name = COALESCE($2, name), enabled = COALESCE($3, enabled), config = COALESCE($4::jsonb, config),
             schedule = CASE WHEN $5::boolean THEN $6 ELSE schedule END, updated_at = now()
         WHERE id = $1 RETURNING *`,
        [id, input.name === undefined ? null : requiredText(input.name, '来源名称', 200),
            input.enabled === undefined ? null : input.enabled,
            input.config === undefined ? null : JSON.stringify(input.config),
            input.schedule !== undefined, input.schedule === undefined ? null : optionalText(input.schedule, '采集计划', 200)],
    );
    return result.rows[0] ? toSource(result.rows[0]) : null;
}

const candidateSelect = `
    SELECT c.*, c.xmin::text AS review_version, s.kind AS source_kind, s.name AS source_name,
           a.kind AS asset_kind, coalesce(manual.expires_at > now(), false) AS has_manual_shares,
           CASE WHEN a.id IS NOT NULL AND manual.revision IS NULL THEN EXISTS (${eligibleDistributionTargets})
                ELSE false END AS has_ready_distribution,
           r.content_type AS raw_content_type, r.title AS raw_title,
           r.body AS raw_body, r.payload AS raw_payload, r.captured_at AS raw_captured_at
    FROM resource_candidates c
    JOIN resource_sources s ON s.id = c.source_id
    LEFT JOIN resource_raw_contents r ON r.id = c.raw_content_id
    ${currentAssetJoins}`;

function sourcePayload(contentType: string | null, payload: JsonObject) {
    const telegram = payload.telegram;
    if (contentType !== 'telegram_message' || !telegram || typeof telegram !== 'object' || Array.isArray(telegram)) return payload;
    const telemetry = new Set(['capturedAt', 'views', 'forwards', 'comments']);
    return { ...payload, telegram: Object.fromEntries(Object.entries(telegram).filter(([key]) => !telemetry.has(key))) };
}

function ingestFingerprint(snapshot: JsonObject) {
    const canonical = JSON.stringify(snapshot, (_key, value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
        return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
    });
    return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

async function invalidateCandidateOutputs(client: PoolClient, candidateId: string) {
    try {
        await client.query(`SELECT id FROM resource_asset_sets WHERE candidate_id = $1 AND is_current FOR UPDATE NOWAIT`, [candidateId]);
    } catch (error) {
        if ((error as { code?: string }).code === '55P03') throw new ResourceServiceError('当前资产正在处理，请稍后重试', 409);
        throw error;
    }
    await client.query(`UPDATE resource_asset_sets SET is_current = false, updated_at = now()
        WHERE candidate_id = $1 AND is_current`, [candidateId]);
    await invalidateStaleDistributionOutputs(client, candidateId);
}

export async function createResourceCandidate(input: ResourceCandidateInput, database: Pool = pool, automationCapture?: {
    subscriptionId: string;
    messageId: number;
    partIndex: number;
    parserVersion: string;
}) {
    const sourceId = validateUuid(input.sourceId, '来源 ID');
    const externalKey = requiredText(input.externalKey, 'externalKey', 1_000);
    const raw = input.rawContent || {};
    const contentType = optionalText(raw.contentType, '原始内容类型', 100);
    const rawTitle = optionalText(raw.title, '原始标题', 500);
    const body = optionalText(raw.body, '原始正文', 2_000_000);
    const payload = raw.payload || {};
    const resourceType = optionalText(input.resourceType, '资源类型', 100) || 'generic';
    const candidate = {
        title: requiredText(input.title, '候选标题', 500),
        description: optionalText(input.description, '候选简介', 2_000_000),
        resourceType,
        category: optionalText(input.category, '分类', 200) || defaultCategoryForType(resourceType),
        tags: input.tags || [],
        releaseYear: input.releaseYear ?? null,
        version: optionalText(input.version, '版本', 200),
        platform: optionalText(input.platform, '平台', 200),
        coverUrl: optionalText(input.coverUrl, '封面地址', 2_000),
        confidence: input.confidence ?? null,
        normalizedData: input.normalizedData || {},
    };
    const fingerprint = ingestFingerprint({ candidate, contentType, rawTitle, body, payload: sourcePayload(contentType, payload) });
    return transaction(database, async client => {
        const sourceResult = await client.query('SELECT id FROM resource_sources WHERE id = $1 FOR SHARE', [sourceId]);
        if (!sourceResult.rows[0]) throw new ResourceServiceError('来源不存在', 404);
        const rawResult = await client.query(
            `INSERT INTO resource_raw_contents (source_id, external_key, content_type, title, body, payload, captured_at)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb, COALESCE($7::timestamptz, now()))
             ON CONFLICT (source_id, external_key) DO UPDATE SET
                 content_type = EXCLUDED.content_type, title = EXCLUDED.title, body = EXCLUDED.body,
                 payload = EXCLUDED.payload, captured_at = EXCLUDED.captured_at, updated_at = now()
             RETURNING id`,
            [sourceId, externalKey, contentType, rawTitle, body, JSON.stringify(payload), raw.capturedAt || null],
        );
        const previous = (await client.query(`SELECT id, status, ingest_fingerprint FROM resource_candidates
            WHERE source_id = $1 AND external_key = $2 FOR UPDATE`, [sourceId, externalKey])).rows[0];
        let candidateId = previous?.id;
        const idempotent = previous?.ingest_fingerprint === fingerprint;
        if (!idempotent) {
            const saved = await client.query(`INSERT INTO resource_candidates
                (source_id, raw_content_id, external_key, title, description, resource_type, category, tags,
                 release_year, resource_version, platform, cover_url, confidence, normalized_data, ingest_fingerprint)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13, $14::jsonb, $15)
                ON CONFLICT (source_id, external_key) DO UPDATE SET
                    raw_content_id = EXCLUDED.raw_content_id, title = EXCLUDED.title, description = EXCLUDED.description,
                    resource_type = EXCLUDED.resource_type, category = EXCLUDED.category, tags = EXCLUDED.tags,
                    release_year = EXCLUDED.release_year, resource_version = EXCLUDED.resource_version,
                    platform = EXCLUDED.platform, cover_url = EXCLUDED.cover_url, confidence = EXCLUDED.confidence,
                    normalized_data = EXCLUDED.normalized_data, ingest_fingerprint = EXCLUDED.ingest_fingerprint,
                    status = 'reviewing', reviewed_at = NULL, updated_at = now()
                RETURNING id`,
            [sourceId, rawResult.rows[0].id, externalKey, candidate.title, candidate.description, resourceType,
                candidate.category, JSON.stringify(candidate.tags), candidate.releaseYear, candidate.version, candidate.platform,
                candidate.coverUrl, candidate.confidence, JSON.stringify(candidate.normalizedData), fingerprint]);
            candidateId = saved.rows[0].id;
            if (previous) {
                await invalidateCandidateOutputs(client, candidateId);
                await client.query(`INSERT INTO resource_reviews (candidate_id, action, from_status, to_status, reason)
                    VALUES ($1, 'source_changed', $2, 'reviewing', $3)`, [candidateId, previous.status,
                    previous.ingest_fingerprint ? '采集内容已变化，需重新审核' : '历史记录缺少采集指纹，需重新审核']);
            }
            if (automationCapture) {
                if (!previous) await queueNewTelegramShares(client, sourceId, {
                    id: candidateId, title: candidate.title, status: 'draft', sources: candidate.normalizedData.sources,
                });
                await captureAndEvaluate(client, {
                    candidateId,
                    sourceId,
                    ...automationCapture,
                    inputFingerprint: fingerprint,
                    candidate: { resourceType, title: candidate.title, description: candidate.description, sources: candidate.normalizedData.sources, body },
                });
            }
        }
        const result = await client.query(`${candidateSelect} WHERE c.id = $1`, [candidateId]);
        return { candidate: toCandidate(result.rows[0]), inserted: !previous, idempotent };
    });
}

export async function listResourceCandidates(filters: { sourceId?: string; status?: string; search?: string; limit: number; offset: number }) {
    if (filters.sourceId) validateUuid(filters.sourceId, '来源 ID');
    const status = filters.status ? ensureStatus(filters.status) : null;
    const search = filters.search?.trim() || null;
    const params = [filters.sourceId || null, status, search ? `%${search}%` : null];
    const [items, total] = await Promise.all([
        query(`${candidateSelect}
            WHERE ($1::uuid IS NULL OR c.source_id = $1) AND ($2::text IS NULL OR c.status = $2)
              AND ($3::text IS NULL OR c.title ILIKE $3 OR c.external_key ILIKE $3)
            ORDER BY c.updated_at DESC, c.id DESC LIMIT $4 OFFSET $5`, [...params, filters.limit, filters.offset]),
        query(`SELECT COUNT(*)::int AS count FROM resource_candidates c
            WHERE ($1::uuid IS NULL OR c.source_id = $1) AND ($2::text IS NULL OR c.status = $2)
              AND ($3::text IS NULL OR c.title ILIKE $3 OR c.external_key ILIKE $3)`, params),
    ]);
    return { items: items.rows.map(toCandidate), total: total.rows[0].count as number, limit: filters.limit, offset: filters.offset };
}

export async function getResourceCandidate(id: string) {
    validateUuid(id, '候选 ID');
    const result = await query(`${candidateSelect} WHERE c.id = $1`, [id]);
    if (!result.rows[0]) return null;
    const reviews = await query(
        `SELECT id, reviewer, action, from_status AS "fromStatus", to_status AS "toStatus", changes, reason, created_at AS "createdAt"
         FROM resource_reviews WHERE candidate_id = $1 ORDER BY created_at DESC, id DESC`, [id],
    );
    return { ...toCandidate(result.rows[0]), reviews: reviews.rows };
}

const publishFields = ['title', 'description', 'resource_type', 'category', 'tags', 'release_year', 'resource_version', 'platform', 'cover_url'];

export async function reviewResourceCandidate(id: string, input: ResourceReviewInput, database: Pool = pool) {
    validateUuid(id, '候选 ID');
    const status = ensureStatus(input.status);
    const reviewed = await transaction(database, async client => {
        const currentResult = await client.query(`SELECT status, xmin::text AS review_version, ${publishFields.join(', ')}
            FROM resource_candidates WHERE id = $1 FOR UPDATE`, [id]);
        if (!currentResult.rows[0]) throw new ResourceServiceError('候选不存在', 404);
        const current = currentResult.rows[0] as Record<string, unknown>;
        if (input.expectedReviewVersion !== undefined && input.expectedReviewVersion !== current.review_version) {
            throw new ResourceServiceError('候选已变化，请刷新后重新审核', 409);
        }
        const changes: JsonObject = {
            ...(input.title === undefined ? {} : { title: input.title }), ...(input.description === undefined ? {} : { description: input.description }),
            ...(input.resourceType === undefined ? {} : { resourceType: input.resourceType }), ...(input.category === undefined ? {} : { category: input.category }),
            ...(input.tags === undefined ? {} : { tags: input.tags }), ...(input.releaseYear === undefined ? {} : { releaseYear: input.releaseYear }),
            ...(input.version === undefined ? {} : { version: input.version }), ...(input.platform === undefined ? {} : { platform: input.platform }),
            ...(input.coverUrl === undefined ? {} : { coverUrl: input.coverUrl }), ...(input.confidence === undefined ? {} : { confidence: input.confidence }),
            ...(input.normalizedData === undefined ? {} : { normalizedData: input.normalizedData }),
        };
        await client.query(
            `UPDATE resource_candidates SET
                status = $2, title = COALESCE($3, title), description = CASE WHEN $4::boolean THEN $5 ELSE description END,
                resource_type = COALESCE($6, resource_type), category = CASE WHEN $7::boolean THEN $8 ELSE category END,
                tags = COALESCE($9::jsonb, tags), release_year = CASE WHEN $10::boolean THEN $11 ELSE release_year END,
                resource_version = CASE WHEN $12::boolean THEN $13 ELSE resource_version END,
                platform = CASE WHEN $14::boolean THEN $15 ELSE platform END,
                cover_url = CASE WHEN $16::boolean THEN $17 ELSE cover_url END,
                confidence = CASE WHEN $18::boolean THEN $19 ELSE confidence END,
                normalized_data = COALESCE($20::jsonb, normalized_data),
                review_version = review_version + 1, updated_at = now(), reviewed_at = now()
             WHERE id = $1`,
            [id, status, input.title === undefined ? null : requiredText(input.title, '候选标题', 500), input.description !== undefined, optionalText(input.description, '候选简介', 2_000_000),
                input.resourceType === undefined ? null : requiredText(input.resourceType, '资源类型', 100), input.category !== undefined, optionalText(input.category, '分类', 200),
                input.tags === undefined ? null : JSON.stringify(input.tags), input.releaseYear !== undefined, input.releaseYear ?? null,
                input.version !== undefined, optionalText(input.version, '版本', 200), input.platform !== undefined, optionalText(input.platform, '平台', 200),
                input.coverUrl !== undefined, optionalText(input.coverUrl, '封面地址', 2_000), input.confidence !== undefined, input.confidence ?? null,
                input.normalizedData === undefined ? null : JSON.stringify(input.normalizedData)],
        );
        await client.query(
            `INSERT INTO resource_reviews (candidate_id, reviewer, action, from_status, to_status, changes, reason)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
            [id, optionalText(input.reviewer, '审核人', 200), 'status_update', current.status, status, JSON.stringify(changes), optionalText(input.reason, '审核原因', 2_000)],
        );
        if (current.status === 'approved' && status !== 'approved') await invalidateCandidateOutputs(client, id);
        const result = await client.query(`${candidateSelect} WHERE c.id = $1`, [id]);
        if (current.status === 'approved' && status === 'approved'
            && publishFields.some(field => !isDeepStrictEqual(current[field], result.rows[0][field]))) {
            await client.query(`UPDATE resource_halo_publish_outbox SET state = 'superseded', updated_at = now()
                WHERE candidate_id = $1 AND state IN ('pending', 'failed')`, [id]);
        }
        if (status === 'approved') {
            await queueApprovedCandidate(client, id, { retryFailed: current.status !== 'approved' });
        }
        return toCandidate(result.rows[0]);
    });
    if (status === 'approved') await enqueueHaloForCandidate(id, database);
    return reviewed;
}

export async function getResourcePublishQueue(filters: { status?: string; limit: number; offset: number }) {
    const allowed = ['queued', 'running', 'succeeded', 'failed'];
    if (filters.status && !allowed.includes(filters.status)) throw new ResourceServiceError('发布队列状态无效');
    const result = await query(
        `SELECT * FROM resource_publish_queue WHERE ($1::text IS NULL OR status = $1)
         ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`,
        [filters.status || null, filters.limit, filters.offset],
    );
    return result.rows.map(toPublishItem);
}
