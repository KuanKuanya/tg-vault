import type { Pool, PoolClient } from 'pg';

/**
 * M1 主链路只读视图。
 *
 * 供浏览器端「资源主链路」工作台使用：一次请求返回采集任务 → 原始修订 → 解析任务 →
 * 候选 → 主档/发行版本 → 资产指针 → 交付选择的全部事实，
 * 运维与验收无需进容器、查日志或手工调用接口。
 */

export interface ChainOverview {
    source: {
        id: string;
        kind: string;
        name: string;
        enabled: boolean;
        subscriptionId: string | null;
    } | null;
    streams: Array<{
        sourceId: string;
        streamKey: string;
        cursorVersion: number;
        cursor: unknown;
        updatedAt: string | null;
    }>;
    tasks: Array<{
        id: string;
        streamKey: string;
        taskKind: string;
        state: string;
        executionGeneration: number;
        stats: Record<string, unknown>;
        errorCode: string | null;
        errorMessage: string | null;
        createdAt: string;
        updatedAt: string;
    }>;
    revisions: Array<{
        id: string;
        externalKey: string;
        revision: number;
        origin: string;
        capturedAt: string;
        appliedRevision: number | null;
        appliedParseGeneration: number | null;
        pending: boolean;
    }>;
    parseJobs: Array<{
        id: string;
        externalKey: string;
        parserVersion: string;
        parseGeneration: number;
        mode: string;
        state: string;
        attempts: number;
        lastErrorCode: string | null;
        lastError: string | null;
        createdAt: string;
        updatedAt: string;
    }>;
    candidates: Array<{
        id: string;
        externalKey: string;
        title: string;
        status: string;
        resourceType: string;
        masterId: string | null;
        masterTitle: string | null;
        editionId: string | null;
        editionKey: string | null;
        appliedRawRevisionId: string | null;
        appliedParseGeneration: number | null;
        updatedAt: string;
    }>;
    assetSets: Array<{
        id: string;
        candidateId: string;
        kind: string;
        version: number;
        status: string;
        isCurrent: boolean;
        editionId: string | null;
        contentFingerprint: string | null;
        fileCount: number;
    }>;
    assetHeads: Array<{ editionId: string; kind: string; assetSetId: string; version: number }>;
    deliverySelections: Array<{
        siteKey: string;
        editionId: string;
        assetSetId: string;
        manifestDigest: string;
        version: number;
        updatedAt: string;
    }>;
    counters: {
        tasksFailed: number;
        parseJobsFailed: number;
        parseJobsDead: number;
        revisionsPending: number;
        candidatesUnbound: number;
        editionsWithoutAsset: number;
        editionsWithoutSelection: number;
    };
}

export interface ChainOverviewFilters {
    sourceId?: string | null;
    streamKey?: string | null;
    limit?: number;
}

/**
 * 读取链路总览。sourceId 缺省时返回全量汇总（按更新时间排序的最近记录）。
 */
export async function readChainOverview(
    db: Pool | PoolClient,
    filters: ChainOverviewFilters = {},
): Promise<ChainOverview> {
    const limit = Math.min(Math.max(Number(filters.limit ?? 20), 1), 100);
    const sourceId = filters.sourceId?.trim() || null;
    const streamKey = filters.streamKey?.trim() || null;

    const source = sourceId
        ? (await db.query<{
            id: string; kind: string; name: string; enabled: boolean; subscription_id: string | null;
        }>(
            `SELECT id, kind, name, enabled, config->>'subscriptionId' AS subscription_id
               FROM resource_sources WHERE id = $1::uuid`, [sourceId])).rows[0] ?? null
        : null;

    const streams = (await db.query<{
        source_id: string; stream_key: string; cursor_version: string | number; cursor: unknown; updated_at: Date | null;
    }>(
        `SELECT source_id, stream_key, cursor_version, cursor, updated_at
           FROM resource_source_cursors
          WHERE ($1::uuid IS NULL OR source_id = $1) AND ($2::text IS NULL OR stream_key = $2)
          ORDER BY updated_at DESC NULLS LAST LIMIT $3`,
        [sourceId, streamKey, limit])).rows;

    const tasks = (await db.query<{
        id: string; stream_key: string; task_kind: string; state: string; execution_generation: string | number;
        stats: Record<string, unknown> | null; error_code: string | null; error_message: string | null;
        created_at: Date; updated_at: Date;
    }>(
        `SELECT id, stream_key, task_kind, state, execution_generation, stats, error_code, error_message, created_at, updated_at
           FROM resource_collection_tasks
          WHERE ($1::uuid IS NULL OR source_id = $1) AND ($2::text IS NULL OR stream_key = $2)
          ORDER BY created_at DESC LIMIT $3`,
        [sourceId, streamKey, limit])).rows;

    const revisions = (await db.query<{
        id: string; external_key: string; revision: number; origin: string; captured_at: Date;
        applied_revision: number | null; applied_parse_generation: number | null; pending: boolean;
    }>(
        `SELECT r.id, r.external_key, r.revision, r.origin, r.captured_at,
                h.applied_revision, h.applied_parse_generation,
                (h.applied_revision IS NULL OR h.applied_revision < r.revision) AS pending
           FROM resource_raw_revisions r
           LEFT JOIN resource_raw_heads h ON h.source_id = r.source_id AND h.external_key = r.external_key
          WHERE ($1::uuid IS NULL OR r.source_id = $1) AND ($2::text IS NULL OR r.external_key = $2)
          ORDER BY r.created_at DESC LIMIT $3`,
        [sourceId, streamKey, limit])).rows;

    const parseJobs = (await db.query<{
        id: string; external_key: string; parser_version: string; parse_generation: string | number; mode: string;
        state: string; attempts: number; last_error_code: string | null; last_error: string | null;
        created_at: Date; updated_at: Date;
    }>(
        `SELECT id, external_key, parser_version, parse_generation, mode, state, attempts,
                last_error_code, last_error, created_at, updated_at
           FROM resource_parse_jobs
          WHERE ($1::uuid IS NULL OR source_id = $1) AND ($2::text IS NULL OR external_key = $2)
          ORDER BY created_at DESC LIMIT $3`,
        [sourceId, streamKey, limit])).rows;

    const candidates = (await db.query<{
        id: string; external_key: string; title: string; status: string; resource_type: string;
        master_id: string | null; master_title: string | null; edition_id: string | null; edition_key: string | null;
        applied_raw_revision_id: string | null; applied_parse_generation: string | number | null; updated_at: Date;
    }>(
        `SELECT c.id, c.external_key, c.title, c.status, c.resource_type,
                m.id AS master_id, m.title AS master_title,
                e.id AS edition_id, e.edition_key,
                c.applied_raw_revision_id, c.applied_parse_generation, c.updated_at
           FROM resource_candidates c
           LEFT JOIN LATERAL (
                SELECT b.edition_id FROM resource_master_bindings b
                 WHERE b.candidate_id = c.id AND b.state = 'active'
                 ORDER BY CASE WHEN b.binding_kind = 'PRIMARY' THEN 0 ELSE 1 END, b.id LIMIT 1
           ) bind ON true
           LEFT JOIN resource_editions e ON e.id = bind.edition_id
           LEFT JOIN resource_masters m ON m.id = e.master_id
          WHERE ($1::uuid IS NULL OR c.source_id = $1) AND ($2::text IS NULL OR c.external_key = $2)
          ORDER BY c.updated_at DESC LIMIT $3`,
        [sourceId, streamKey, limit])).rows;

    const assetSets = (await db.query<{
        id: string; candidate_id: string; kind: string; version: string | number; status: string;
        is_current: boolean; edition_id: string | null; content_fingerprint: string | null; file_count: string | number;
    }>(
        `SELECT s.id, s.candidate_id, s.kind, s.version, s.status, s.is_current, s.edition_id, s.content_fingerprint,
                (SELECT count(*) FROM resource_assets a WHERE a.asset_set_id = s.id)::text AS file_count
           FROM resource_asset_sets s
           JOIN resource_candidates c ON c.id = s.candidate_id
          WHERE ($1::uuid IS NULL OR c.source_id = $1)
          ORDER BY s.updated_at DESC LIMIT $2`,
        [sourceId, limit])).rows;

    const assetHeads = (await db.query<{ edition_id: string; kind: string; asset_set_id: string; version: string | number }>(
        `SELECT edition_id, kind, asset_set_id, version FROM resource_asset_heads ORDER BY updated_at DESC LIMIT $1`,
        [limit])).rows;

    const deliverySelections = (await db.query<{
        site_key: string; edition_id: string; asset_set_id: string; manifest_digest: string;
        version: string | number; updated_at: Date;
    }>(
        `SELECT site_key, edition_id, asset_set_id, manifest_digest, version, updated_at
           FROM resource_delivery_selections ORDER BY updated_at DESC LIMIT $1`, [limit])).rows;

    const counters = (await db.query<{
        tasks_failed: number; parse_jobs_failed: number; parse_jobs_dead: number; revisions_pending: number;
        candidates_unbound: number; editions_without_asset: number; editions_without_selection: number;
    }>(
        `SELECT
            (SELECT count(*) FROM resource_collection_tasks
              WHERE state = 'failed' AND ($1::uuid IS NULL OR source_id = $1))::int AS tasks_failed,
            (SELECT count(*) FROM resource_parse_jobs
              WHERE state = 'failed' AND ($1::uuid IS NULL OR source_id = $1))::int AS parse_jobs_failed,
            (SELECT count(*) FROM resource_parse_jobs
              WHERE state = 'dead' AND ($1::uuid IS NULL OR source_id = $1))::int AS parse_jobs_dead,
            (SELECT count(*) FROM resource_raw_heads
              WHERE applied_revision < latest_revision AND ($1::uuid IS NULL OR source_id = $1))::int AS revisions_pending,
            (SELECT count(*) FROM resource_candidates c
              WHERE NOT EXISTS (SELECT 1 FROM resource_master_bindings b WHERE b.candidate_id = c.id AND b.state = 'active')
                AND ($1::uuid IS NULL OR c.source_id = $1))::int AS candidates_unbound,
            (SELECT count(*) FROM resource_editions e
              WHERE NOT EXISTS (SELECT 1 FROM resource_asset_sets s
                                WHERE s.edition_id = e.id AND s.is_current AND s.status = 'READY')
                AND ($1::uuid IS NULL OR EXISTS (
                    SELECT 1 FROM resource_master_bindings b
                      JOIN resource_candidates c ON c.id = b.candidate_id
                     WHERE b.edition_id = e.id AND c.source_id = $1)))::int AS editions_without_asset,
            (SELECT count(*) FROM resource_editions e
              WHERE NOT EXISTS (SELECT 1 FROM resource_delivery_selections d WHERE d.edition_id = e.id)
                AND ($1::uuid IS NULL OR EXISTS (
                    SELECT 1 FROM resource_master_bindings b
                      JOIN resource_candidates c ON c.id = b.candidate_id
                     WHERE b.edition_id = e.id AND c.source_id = $1)))::int AS editions_without_selection`,
        [sourceId],
    )).rows[0];

    return {
        source: source
            ? {
                id: source.id,
                kind: source.kind,
                name: source.name,
                enabled: source.enabled,
                subscriptionId: source.subscription_id,
            }
            : null,
        streams: streams.map(row => ({
            sourceId: row.source_id,
            streamKey: row.stream_key,
            cursorVersion: Number(row.cursor_version),
            cursor: row.cursor,
            updatedAt: row.updated_at ? row.updated_at.toISOString() : null,
        })),
        tasks: tasks.map(row => ({
            id: row.id,
            streamKey: row.stream_key,
            taskKind: row.task_kind,
            state: row.state,
            executionGeneration: Number(row.execution_generation),
            stats: row.stats ?? {},
            errorCode: row.error_code,
            errorMessage: row.error_message,
            createdAt: row.created_at.toISOString(),
            updatedAt: row.updated_at.toISOString(),
        })),
        revisions: revisions.map(row => ({
            id: row.id,
            externalKey: row.external_key,
            revision: Number(row.revision),
            origin: row.origin,
            capturedAt: row.captured_at.toISOString(),
            appliedRevision: row.applied_revision === null ? null : Number(row.applied_revision),
            appliedParseGeneration: row.applied_parse_generation === null ? null : Number(row.applied_parse_generation),
            pending: row.pending === true,
        })),
        parseJobs: parseJobs.map(row => ({
            id: row.id,
            externalKey: row.external_key,
            parserVersion: row.parser_version,
            parseGeneration: Number(row.parse_generation),
            mode: row.mode,
            state: row.state,
            attempts: Number(row.attempts),
            lastErrorCode: row.last_error_code,
            lastError: row.last_error,
            createdAt: row.created_at.toISOString(),
            updatedAt: row.updated_at.toISOString(),
        })),
        candidates: candidates.map(row => ({
            id: row.id,
            externalKey: row.external_key,
            title: row.title,
            status: row.status,
            resourceType: row.resource_type,
            masterId: row.master_id,
            masterTitle: row.master_title,
            editionId: row.edition_id,
            editionKey: row.edition_key,
            appliedRawRevisionId: row.applied_raw_revision_id,
            appliedParseGeneration: row.applied_parse_generation === null ? null : Number(row.applied_parse_generation),
            updatedAt: row.updated_at.toISOString(),
        })),
        assetSets: assetSets.map(row => ({
            id: row.id,
            candidateId: row.candidate_id,
            kind: row.kind,
            version: Number(row.version),
            status: row.status,
            isCurrent: row.is_current === true,
            editionId: row.edition_id,
            contentFingerprint: row.content_fingerprint,
            fileCount: Number(row.file_count ?? 0),
        })),
        assetHeads: assetHeads.map(row => ({
            editionId: row.edition_id,
            kind: row.kind,
            assetSetId: row.asset_set_id,
            version: Number(row.version),
        })),
        deliverySelections: deliverySelections.map(row => ({
            siteKey: row.site_key,
            editionId: row.edition_id,
            assetSetId: row.asset_set_id,
            manifestDigest: row.manifest_digest,
            version: Number(row.version),
            updatedAt: row.updated_at.toISOString(),
        })),
        counters: {
            tasksFailed: Number(counters?.tasks_failed ?? 0),
            parseJobsFailed: Number(counters?.parse_jobs_failed ?? 0),
            parseJobsDead: Number(counters?.parse_jobs_dead ?? 0),
            revisionsPending: Number(counters?.revisions_pending ?? 0),
            candidatesUnbound: Number(counters?.candidates_unbound ?? 0),
            editionsWithoutAsset: Number(counters?.editions_without_asset ?? 0),
            editionsWithoutSelection: Number(counters?.editions_without_selection ?? 0),
        },
    };
}
