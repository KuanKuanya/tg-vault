import type { Pool, PoolClient } from 'pg';
import type { MasterRecord } from './masterService.js';

/**
 * M1 主档只读视图与资产归属解析。
 *
 * 主档（resource_masters）→ 发行版本（resource_editions）→ 候选片段绑定（resource_master_bindings）
 * → 资产集（resource_asset_sets）→ 资产指针（resource_asset_heads）→ 交付选择（resource_delivery_selections）。
 *
 * 该模块只读既有领域表，不新增第二套状态机；写入一律走 masterService 与交付选择服务。
 */

export interface MasterListItem {
    id: string;
    masterKey: string;
    title: string;
    normalizedTitle: string;
    resourceType: string;
    category: string | null;
    releaseYear: number | null;
    status: string;
    version: number;
    createdByType: string;
    editionCount: number;
    candidateCount: number;
    updatedAt: string;
}

export interface ListMasterFilters {
    search?: string | null;
    status?: string | null;
    limit?: number;
    offset?: number;
}

export async function listMasters(
    db: Pool | PoolClient,
    filters: ListMasterFilters = {},
): Promise<{ items: MasterListItem[]; total: number; limit: number; offset: number }> {
    const limit = Math.min(Math.max(Number(filters.limit ?? 50), 1), 200);
    const offset = Math.max(Number(filters.offset ?? 0), 0);
    const search = filters.search?.trim() || null;
    const status = filters.status?.trim() || null;
    const params = [search ? `%${search}%` : null, status];
    const [items, total] = await Promise.all([
        db.query<{
            id: string;
            master_key: string;
            title: string;
            normalized_title: string;
            resource_type: string;
            category: string | null;
            release_year: number | null;
            status: string;
            version: string | number;
            created_by_type: string;
            edition_count: string | number;
            candidate_count: string | number;
            updated_at: Date;
        }>(
            `SELECT m.id, m.master_key, m.title, m.normalized_title, m.resource_type, m.category, m.release_year,
                    m.status, m.version, m.created_by_type, m.updated_at,
                    (SELECT count(*) FROM resource_editions e WHERE e.master_id = m.id)::text AS edition_count,
                    (SELECT count(*) FROM resource_master_bindings b WHERE b.master_id = m.id AND b.state = 'active')::text AS candidate_count
               FROM resource_masters m
              WHERE ($1::text IS NULL OR m.title ILIKE $1 OR m.master_key ILIKE $1 OR m.normalized_title ILIKE $1)
                AND ($2::text IS NULL OR m.status = $2)
              ORDER BY m.updated_at DESC, m.id DESC LIMIT $3 OFFSET $4`,
            [...params, limit, offset]),
        db.query<{ count: number }>(
            `SELECT count(*)::int AS count FROM resource_masters m
              WHERE ($1::text IS NULL OR m.title ILIKE $1 OR m.master_key ILIKE $1 OR m.normalized_title ILIKE $1)
                AND ($2::text IS NULL OR m.status = $2)`,
            params),
    ]);
    return {
        items: items.rows.map(row => ({
            id: row.id,
            masterKey: row.master_key,
            title: row.title,
            normalizedTitle: row.normalized_title,
            resourceType: row.resource_type,
            category: row.category,
            releaseYear: row.release_year === null ? null : Number(row.release_year),
            status: row.status,
            version: Number(row.version),
            createdByType: row.created_by_type,
            editionCount: Number(row.edition_count ?? 0),
            candidateCount: Number(row.candidate_count ?? 0),
            updatedAt: row.updated_at.toISOString(),
        })),
        total: Number(total.rows[0]?.count ?? 0),
        limit,
        offset,
    };
}

export interface MasterCandidateAssetView {
    candidateId: string;
    title: string;
    status: string;
    editionId: string;
    editionKey: string;
    bindingKind: string;
    scopeKey: string;
    assetSets: Array<{
        id: string;
        kind: string;
        version: number;
        status: string;
        isCurrent: boolean;
        contentFingerprint: string | null;
        fileCount: number;
    }>;
    heads: Array<{ editionId: string; kind: string; assetSetId: string; version: number }>;
}

/** 主档下的候选片段、资产集与资产指针（当前生效版本）。 */
export async function listMasterCandidates(
    db: Pool | PoolClient,
    masterId: string,
): Promise<MasterCandidateAssetView[]> {
    const bindings = await db.query<{
        candidate_id: string;
        title: string;
        status: string;
        edition_id: string;
        edition_key: string;
        binding_kind: string;
        scope_key: string;
    }>(
        `SELECT b.candidate_id, c.title, c.status, b.edition_id, e.edition_key, b.binding_kind, b.scope_key
           FROM resource_master_bindings b
           JOIN resource_candidates c ON c.id = b.candidate_id
           JOIN resource_editions e ON e.id = b.edition_id
          WHERE b.master_id = $1::uuid AND b.state = 'active'
          ORDER BY e.edition_key, b.scope_key, b.candidate_id`,
        [masterId],
    );
    const result: MasterCandidateAssetView[] = [];
    for (const row of bindings.rows) {
        const sets = await db.query<{
            id: string;
            kind: string;
            version: string | number;
            status: string;
            is_current: boolean;
            content_fingerprint: string | null;
            file_count: string | number;
        }>(
            `SELECT s.id, s.kind, s.version, s.status, s.is_current, s.content_fingerprint,
                    (SELECT count(*) FROM resource_assets a WHERE a.asset_set_id = s.id)::text AS file_count
               FROM resource_asset_sets s
              WHERE s.candidate_id = $1::uuid AND s.edition_id = $2::uuid
              ORDER BY s.kind, s.version DESC`,
            [row.candidate_id, row.edition_id],
        );
        const heads = await db.query<{ edition_id: string; kind: string; asset_set_id: string; version: string | number }>(
            `SELECT edition_id, kind, asset_set_id, version FROM resource_asset_heads
              WHERE edition_id = $1::uuid ORDER BY kind`,
            [row.edition_id],
        );
        result.push({
            candidateId: row.candidate_id,
            title: row.title,
            status: row.status,
            editionId: row.edition_id,
            editionKey: row.edition_key,
            bindingKind: row.binding_kind,
            scopeKey: row.scope_key,
            assetSets: sets.rows.map(set => ({
                id: set.id,
                kind: set.kind,
                version: Number(set.version),
                status: set.status,
                isCurrent: set.is_current === true,
                contentFingerprint: set.content_fingerprint,
                fileCount: Number(set.file_count ?? 0),
            })),
            heads: heads.rows.map(head => ({
                editionId: head.edition_id,
                kind: head.kind,
                assetSetId: head.asset_set_id,
                version: Number(head.version),
            })),
        });
    }
    return result;
}

/**
 * 解析候选当前生效的发行版本归属。
 * 优先取活动 PRIMARY 绑定；没有 PRIMARY 时取任意活动绑定；都没有则返回 null。
 */
export async function resolveEditionForCandidate(
    client: PoolClient,
    candidateId: string,
): Promise<{ editionId: string; masterId: string; bindingKind: string; scopeKey: string } | null> {
    const result = await client.query<{
        edition_id: string;
        master_id: string;
        binding_kind: string;
        scope_key: string;
    }>(
        `SELECT b.edition_id, b.master_id, b.binding_kind, b.scope_key
           FROM resource_master_bindings b
          WHERE b.candidate_id = $1::uuid AND b.state = 'active'
          ORDER BY CASE WHEN b.binding_kind = 'PRIMARY' THEN 0 ELSE 1 END, b.id
          LIMIT 1`,
        [candidateId],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
        editionId: row.edition_id,
        masterId: row.master_id,
        bindingKind: row.binding_kind,
        scopeKey: row.scope_key,
    };
}

/**
 * 把资产集挂到发行版本并推进资产指针（resource_asset_heads）。
 * 指针按 (edition_id, kind) 唯一，版本单调递增。
 */
export async function attachAssetSetToEdition(
    client: PoolClient,
    params: { assetSetId: string; editionId: string; kind: 'ORIGINAL' | 'CLEANED' | 'BRANDED' },
): Promise<void> {
    await client.query(
        `UPDATE resource_asset_sets SET edition_id = $2::uuid, updated_at = now()
          WHERE id = $1::uuid AND (edition_id IS NULL OR edition_id = $2::uuid)`,
        [params.assetSetId, params.editionId],
    );
    await client.query(
        `INSERT INTO resource_asset_heads (edition_id, kind, asset_set_id, version, updated_at)
         VALUES ($1::uuid, $2, $3::uuid, 1, now())
         ON CONFLICT (edition_id, kind) DO UPDATE SET
            asset_set_id = EXCLUDED.asset_set_id,
            version = resource_asset_heads.version + 1,
            updated_at = now()`,
        [params.editionId, params.kind, params.assetSetId],
    );
}

export function toMasterRecord(row: Record<string, unknown>): MasterRecord {
    return {
        id: String(row.id),
        masterKey: String(row.master_key),
        title: String(row.title),
        normalizedTitle: String(row.normalized_title),
        resourceType: String(row.resource_type),
        category: row.category === null || row.category === undefined ? null : String(row.category),
        releaseYear: row.release_year === null || row.release_year === undefined ? null : Number(row.release_year),
        aliases: Array.isArray(row.aliases) ? (row.aliases as string[]) : [],
        status: String(row.status) as MasterRecord['status'],
        mergedIntoId: row.merged_into_id ? String(row.merged_into_id) : null,
        version: Number(row.version),
        createdByType: String(row.created_by_type),
    };
}
