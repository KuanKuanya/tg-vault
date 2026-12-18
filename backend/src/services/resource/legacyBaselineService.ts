import type { Pool, PoolClient } from 'pg';
import { transaction } from '../../db/transaction.js';
import { createMasterWithDefaultEdition, getMasterBundle } from './masterService.js';
import { computeObservationDigest, hashRawContent } from './rawRevisionService.js';

/**
 * M1 存量转基线。
 *
 * 把旧采集路径（resource_raw_contents + resource_candidates）写入的存量内容
 * 转换成新链路的不可变快照与修订（origin='legacy_baseline'），
 * 并为存量候选建立基线主档与发行版本绑定。
 *
 * 依据总方案 §15.1 M1「存量键迁移规则」与采集契约 §1、§5：
 * - 存量候选的外部键永不改写；
 * - 基线修订不排实时解析任务，也不推进实时水位以外的事实；
 * - 重复执行不产生重复映射（可断点重跑）。
 */

export const LEGACY_BASELINE_PARSER_VERSION = 'legacy-baseline-v1';

export interface BackfillOptions {
    /** 只统计不写入。 */
    dryRun?: boolean;
    /** 单次处理的候选上限。 */
    limit?: number;
    /** 是否同时建立基线主档与发行版本绑定。 */
    withMasters?: boolean;
    /** 操作者标识，写入审计与主档创建来源。 */
    actor?: string | null;
    /** 逐条回调，便于进度展示。 */
    onProgress?: (progress: { processed: number; total: number; candidateId: string }) => void;
}

export interface BackfillSummary {
    scanned: number;
    /** 预演模式下预计会建立的基线修订数量。 */
    planned: number;
    baselineCreated: number;
    baselineSkipped: number;
    mappingCreated: number;
    mastersCreated: number;
    bindingsCreated: number;
    errors: Array<{ candidateId: string; message: string }>;
    dryRun: boolean;
}

type LegacyCandidateRow = {
    id: string;
    source_id: string;
    external_key: string;
    title: string;
    description: string | null;
    resource_type: string;
    category: string | null;
    release_year: number | null;
    raw_content_id: string | null;
    applied_raw_revision_id: string | null;
    content_type: string | null;
    raw_title: string | null;
    body: string | null;
    payload: Record<string, unknown> | null;
    captured_at: Date | null;
};

async function loadLegacyCandidates(client: PoolClient, limit: number): Promise<LegacyCandidateRow[]> {
    const result = await client.query<LegacyCandidateRow>(
        `SELECT c.id, c.source_id, c.external_key, c.title, c.description, c.resource_type, c.category,
                c.release_year, c.raw_content_id, c.applied_raw_revision_id,
                rc.content_type, rc.title AS raw_title, rc.body, rc.payload, rc.captured_at
           FROM resource_candidates c
           LEFT JOIN resource_raw_contents rc ON rc.id = c.raw_content_id
          WHERE c.applied_raw_revision_id IS NULL
          ORDER BY c.created_at, c.id
          LIMIT $1`,
        [limit],
    );
    return result.rows;
}

async function ensureBaseline(
    client: PoolClient,
    candidate: LegacyCandidateRow,
): Promise<{ revisionId: string; created: boolean }> {
    const existing = await client.query<{ id: string }>(
        `SELECT id FROM resource_raw_revisions
          WHERE source_id = $1::uuid AND external_key = $2 AND revision = 1`,
        [candidate.source_id, candidate.external_key],
    );
    if (existing.rows[0]) return { revisionId: existing.rows[0].id, created: false };

    const contentHash = hashRawContent({
        contentType: candidate.content_type,
        title: candidate.raw_title,
        body: candidate.body,
        payload: candidate.payload ?? {},
    });
    const snapshot = await client.query<{ id: string }>(
        `INSERT INTO resource_raw_snapshots (content_hash, content_type, title, body, payload, media_refs)
         VALUES ($1, $2, $3, $4, $5::jsonb, '[]'::jsonb)
         ON CONFLICT (content_hash) DO UPDATE SET content_hash = EXCLUDED.content_hash
         RETURNING id`,
        [contentHash, candidate.content_type, candidate.raw_title, candidate.body,
            JSON.stringify(candidate.payload ?? {})],
    );
    const observation = computeObservationDigest({ contentHash });
    const revision = await client.query<{ id: string }>(
        `INSERT INTO resource_raw_revisions
            (raw_content_id, source_id, external_key, revision, snapshot_id, origin,
             observation_digest, source_order, captured_at, parser_version)
         VALUES ($1::uuid, $2::uuid, $3, 1, $4::uuid, 'legacy_baseline', $5, NULL,
                 COALESCE($6::timestamptz, now()), $7)
         RETURNING id`,
        [candidate.raw_content_id, candidate.source_id, candidate.external_key, snapshot.rows[0].id,
            observation.digest, candidate.captured_at, LEGACY_BASELINE_PARSER_VERSION],
    );
    const revisionId = revision.rows[0].id;

    await client.query(
        `INSERT INTO resource_raw_heads
            (source_id, external_key, latest_revision, latest_raw_revision_id, desired_parse_generation,
             applied_revision, applied_parse_generation, mapping_version, updated_at)
         VALUES ($1::uuid, $2, 1, $3::uuid, 1, 1, 0, 1, now())
         ON CONFLICT (source_id, external_key) DO UPDATE SET
            latest_revision = GREATEST(resource_raw_heads.latest_revision, 1),
            latest_raw_revision_id = COALESCE(resource_raw_heads.latest_raw_revision_id, EXCLUDED.latest_raw_revision_id),
            applied_revision = GREATEST(resource_raw_heads.applied_revision, 1),
            updated_at = now()`,
        [candidate.source_id, candidate.external_key, revisionId],
    );
    await client.query(
        `UPDATE resource_candidates
            SET applied_raw_revision_id = $2::uuid, applied_parse_generation = GREATEST(applied_parse_generation, 0), updated_at = now()
          WHERE id = $1::uuid`,
        [candidate.id, revisionId],
    );
    await client.query(
        `INSERT INTO resource_candidate_parts
            (source_id, external_key, raw_revision_id, parse_generation, part_key, part_index,
             candidate_id, part_digest, mapping_state, created_at)
         VALUES ($1::uuid, $2, $3::uuid, 1, $2, 0, $4::uuid, $5, 'confirmed', now())
         ON CONFLICT (raw_revision_id, parse_generation, part_key) DO NOTHING`,
        [candidate.source_id, candidate.external_key, revisionId, candidate.id, contentHash],
    );
    return { revisionId, created: true };
}

/**
 * 执行存量转基线。
 *
 * 不改变既有候选的业务字段与审核状态，不删除任何既有行；
 * 重复执行只补齐缺失的基线修订、映射与主档绑定。
 */
export async function backfillLegacyBaseline(
    db: Pool,
    options: BackfillOptions = {},
): Promise<BackfillSummary> {
    const limit = Math.min(Math.max(Number(options.limit ?? 500), 1), 5_000);
    const dryRun = options.dryRun === true;
    const withMasters = options.withMasters !== false;
    const summary: BackfillSummary = {
        scanned: 0,
        planned: 0,
        baselineCreated: 0,
        baselineSkipped: 0,
        mappingCreated: 0,
        mastersCreated: 0,
        bindingsCreated: 0,
        errors: [],
        dryRun,
    };

    const candidates = await transaction(db, client => loadLegacyCandidates(client, limit));
    summary.scanned = candidates.length;

    for (const [index, candidate] of candidates.entries()) {
        try {
            if (dryRun) {
                summary.planned += 1;
                options.onProgress?.({ processed: index + 1, total: candidates.length, candidateId: candidate.id });
                continue;
            }
            await transaction(db, async client => {
                const baseline = await ensureBaseline(client, candidate);
                if (baseline.created) summary.baselineCreated += 1;
                else summary.baselineSkipped += 1;
                summary.mappingCreated += 1;
                if (withMasters) {
                    const bound = await client.query(
                        `SELECT 1 FROM resource_master_bindings WHERE candidate_id = $1::uuid LIMIT 1`,
                        [candidate.id]);
                    if (!bound.rows[0]) {
                        const bundle = await createMasterWithDefaultEdition(client, {
                            title: candidate.title,
                            resourceType: candidate.resource_type,
                            category: candidate.category,
                            releaseYear: candidate.release_year,
                            candidateId: candidate.id,
                            createdByType: 'import',
                            actor: options.actor ?? 'backfill-m1',
                            reason: '存量转基线',
                        });
                        summary.mastersCreated += 1;
                        await client.query(
                            `INSERT INTO resource_master_bindings
                                (master_id, edition_id, candidate_id, binding_kind, scope_key, state, decided_by, decided_at, evidence)
                             VALUES ($1::uuid, $2::uuid, $3::uuid, 'PRIMARY', 'default', 'active', $4, now(), $5::jsonb)
                             ON CONFLICT (candidate_id, edition_id, binding_kind, scope_key) DO NOTHING`,
                            [bundle.master.id, bundle.editions[0].id, candidate.id,
                                options.actor ?? 'backfill-m1', JSON.stringify({ reason: '存量转基线' })],
                        );
                        summary.bindingsCreated += 1;
                    }
                }
            });
        } catch (error) {
            summary.errors.push({
                candidateId: candidate.id,
                message: error instanceof Error ? error.message : String(error),
            });
        }
        options.onProgress?.({ processed: index + 1, total: candidates.length, candidateId: candidate.id });
    }
    return summary;
}

/** 读取存量转基线进度：还有多少候选没有基线修订。 */
export async function readBackfillProgress(db: Pool): Promise<{
    totalCandidates: number;
    baselined: number;
    pending: number;
    boundCandidates: number;
}> {
    const result = await db.query<{
        total: number; baselined: number; bound: number;
    }>(
        `SELECT
            (SELECT count(*) FROM resource_candidates)::int AS total,
            (SELECT count(*) FROM resource_candidates WHERE applied_raw_revision_id IS NOT NULL)::int AS baselined,
            (SELECT count(*) FROM resource_candidates c WHERE NOT EXISTS (
                SELECT 1 FROM resource_master_bindings b WHERE b.candidate_id = c.id AND b.state = 'active'))::int AS bound`,
    );
    const row = result.rows[0];
    const total = Number(row?.total ?? 0);
    const baselined = Number(row?.baselined ?? 0);
    return {
        totalCandidates: total,
        baselined,
        pending: Math.max(total - baselined, 0),
        boundCandidates: Number(row?.bound ?? 0),
    };
}

/** 校验基线主档的读取路径可用（用于自检与运维页展示）。 */
export async function verifyBaselineMaster(db: Pool, masterId: string): Promise<boolean> {
    try {
        await getMasterBundle(db, masterId);
        return true;
    } catch {
        return false;
    }
}
