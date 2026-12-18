import type { Pool, PoolClient } from 'pg';
import { CollectorError } from './adapters/collectorTypes.js';

/**
 * M6 图片去重与相似聚类（总方案 §6.5）。
 *
 * 1. 精确去重：同一 sha256 复用同一物理内容（由 `resource_image_blobs.sha256` 唯一约束保证）；
 * 2. 感知哈希：pHash 汉明距离聚类，高置信簇只**建议**代表图，不合并、不删除；
 * 3. 质量择优：分辨率高、无水印、非敏感、评分高的版本优先作为代表图；
 * 4. 歧义保护：相似不等于相同——聚类写入既有 `resource_duplicate_clusters`（状态 open），
 *    由人工确认，不自动合并作品或删除任何来源的使用关系。
 */

export type ImageDedupDb = Pool | PoolClient;

/** 默认汉明距离阈值。 */
export const DEFAULT_PHASH_THRESHOLD = 10;

/** 感知哈希条目。 */
export interface PhashEntry {
    id: string;
    phash: string;
    width?: number | null;
    height?: number | null;
    qualityScore?: number | null;
    watermarkFlag?: boolean | null;
    nsfwLabel?: string | null;
}

/** 感知哈希聚类。 */
export interface PhashCluster {
    members: PhashEntry[];
    representativeId: string;
    /** 簇内最小汉明距离。 */
    minDistance: number;
}

function hexBits(value: string): number[] {
    const bits: number[] = [];
    for (const char of value.trim().toLowerCase()) {
        const nibble = Number.parseInt(char, 16);
        if (!Number.isFinite(nibble)) continue;
        for (let shift = 3; shift >= 0; shift -= 1) {
            bits.push((nibble >> shift) & 1);
        }
    }
    return bits;
}

/** 汉明距离；长度不同的哈希按缺失位补 0。 */
export function hammingDistance(left: string, right: string): number {
    const a = hexBits(left);
    const b = hexBits(right);
    const length = Math.max(a.length, b.length);
    let distance = 0;
    for (let index = 0; index < length; index += 1) {
        if ((a[index] ?? 0) !== (b[index] ?? 0)) distance += 1;
    }
    return distance;
}

/**
 * 代表图评分：敏感/水印一票否决，其次质量评分，再次分辨率。
 */
export function representativeScore(entry: PhashEntry): number {
    const pixels = Math.max(Number(entry.width ?? 0), 0) * Math.max(Number(entry.height ?? 0), 0);
    let score = Math.min(pixels, 40_000_000) / 1_000_000;
    score += Number(entry.qualityScore ?? 0) * 10;
    if (entry.watermarkFlag) score -= 100;
    if (entry.nsfwLabel === 'explicit') score -= 1_000;
    if (entry.nsfwLabel === 'suggestive') score -= 10;
    return score;
}

/** 选出代表图（评分最高；同分按 ID 稳定排序）。 */
export function chooseRepresentative(members: PhashEntry[]): PhashEntry {
    if (!members.length) throw new CollectorError('聚类没有成员', 400, 'INVALID_INPUT');
    return [...members].sort((left, right) => {
        const diff = representativeScore(right) - representativeScore(left);
        if (diff !== 0) return diff;
        return left.id.localeCompare(right.id);
    })[0];
}

/**
 * 按 pHash 汉明距离聚类（单链聚合）。
 *
 * 只产出「相似」结论，不做「相同」判定。
 */
export function clusterByPhash(entries: PhashEntry[], threshold = DEFAULT_PHASH_THRESHOLD): PhashCluster[] {
    const usable = entries.filter(entry => typeof entry.phash === 'string' && entry.phash.trim().length > 0);
    const clusters: PhashCluster[] = [];
    const assigned = new Set<string>();

    for (const entry of usable) {
        if (assigned.has(entry.id)) continue;
        const members = [entry];
        let minDistance = Number.POSITIVE_INFINITY;
        for (const candidate of usable) {
            if (candidate.id === entry.id || assigned.has(candidate.id)) continue;
            const distance = hammingDistance(entry.phash, candidate.phash);
            if (distance <= threshold) {
                members.push(candidate);
                minDistance = Math.min(minDistance, distance);
            }
        }
        members.forEach(member => assigned.add(member.id));
        if (members.length < 2) continue;
        clusters.push({
            members,
            representativeId: chooseRepresentative(members).id,
            minDistance: Number.isFinite(minDistance) ? minDistance : 0,
        });
    }
    return clusters;
}

type DedupBlobRow = {
    id: string;
    phash: string | null;
    width: number | null;
    height: number | null;
    quality_score: string | number | null;
    watermark_flag: boolean | null;
    nsfw_label: string | null;
};

export interface FindImageDuplicatesOptions {
    /** 只在给定 blob 范围内聚类。 */
    blobIds?: string[] | null;
    /** 汉明距离阈值。 */
    threshold?: number;
    /** 最多处理的 blob 数。 */
    limit?: number;
}

/**
 * 找出相似图片并写入既有重复聚类表。
 *
 * 聚类状态保持 `open`（待人工确认），不自动合并、不删除任何使用关系。
 */
export async function findImageDuplicates(
    db: ImageDedupDb,
    options: FindImageDuplicatesOptions = {},
): Promise<{ clusters: Array<{ id: string; representativeId: string; memberIds: string[]; minDistance: number }> }> {
    const threshold = options.threshold ?? DEFAULT_PHASH_THRESHOLD;
    const limit = Math.min(Math.max(Number(options.limit ?? 500), 1), 2000);
    const params: unknown[] = [];
    let filter = '';
    if (options.blobIds && options.blobIds.length) {
        params.push(options.blobIds);
        filter = `AND b.id = ANY($${params.length}::uuid[])`;
    }
    params.push(limit);
    const rows = await db.query<DedupBlobRow>(
        `SELECT b.id, b.phash, b.width, b.height,
                (SELECT MAX(a.quality_score) FROM resource_image_analyses a
                  WHERE a.image_id = b.id AND a.state = 'succeeded') AS quality_score,
                (SELECT BOOL_OR(a.watermark_flag) FROM resource_image_analyses a
                  WHERE a.image_id = b.id AND a.state = 'succeeded') AS watermark_flag,
                (SELECT MAX(a.nsfw_label) FROM resource_image_analyses a
                  WHERE a.image_id = b.id AND a.state = 'succeeded') AS nsfw_label
           FROM resource_image_blobs b
          WHERE b.phash IS NOT NULL ${filter}
          ORDER BY b.created_at
          LIMIT $${params.length}`,
        params,
    );

    const entries: PhashEntry[] = rows.rows.map(row => ({
        id: row.id,
        phash: row.phash as string,
        width: row.width === null ? null : Number(row.width),
        height: row.height === null ? null : Number(row.height),
        qualityScore: row.quality_score === null ? null : Number(row.quality_score),
        watermarkFlag: row.watermark_flag,
        nsfwLabel: row.nsfw_label,
    }));

    const clusters = clusterByPhash(entries, threshold);
    const results: Array<{ id: string; representativeId: string; memberIds: string[]; minDistance: number }> = [];

    for (const cluster of clusters) {
        const memberIds = cluster.members.map(member => member.id);
        const existing = await db.query<{ id: string }>(
            `SELECT c.id FROM resource_duplicate_clusters c
               JOIN resource_duplicate_cluster_members m
                 ON m.cluster_id = c.id AND m.member_type = 'IMAGE_BLOB' AND m.member_id = $1::uuid
              WHERE c.cluster_kind = 'IMAGE' AND c.signal = 'PHASH' AND c.state = 'open'
              LIMIT 1`,
            [cluster.representativeId],
        );
        let clusterId = existing.rows[0]?.id;
        if (!clusterId) {
            const inserted = await db.query<{ id: string }>(
                `INSERT INTO resource_duplicate_clusters
                    (cluster_kind, signal, state, score, evidence, created_by_type)
                 VALUES ('IMAGE', 'PHASH', 'open', $1, $2::jsonb, 'rule')
                 RETURNING id`,
                [
                    Math.max(0, 1 - cluster.minDistance / Math.max(threshold, 1)),
                    JSON.stringify({
                        algorithm: 'phash-hamming',
                        threshold,
                        minDistance: cluster.minDistance,
                        note: '相似不等于相同：聚类仅为建议，需人工确认',
                    }),
                ],
            );
            clusterId = inserted.rows[0].id;
        }
        for (const member of cluster.members) {
            const role = member.id === cluster.representativeId ? 'PRIMARY' : 'VARIANT';
            await db.query(
                `INSERT INTO resource_duplicate_cluster_members
                    (cluster_id, member_type, member_id, role, score, evidence)
                 VALUES ($1::uuid, 'IMAGE_BLOB', $2::uuid, $3, $4, $5::jsonb)
                 ON CONFLICT (cluster_id, member_type, member_id) DO UPDATE
                    SET role = EXCLUDED.role, score = EXCLUDED.score, evidence = EXCLUDED.evidence`,
                [
                    clusterId,
                    member.id,
                    role,
                    role === 'PRIMARY' ? 1 : Math.max(0, 1 - cluster.minDistance / Math.max(threshold, 1)),
                    JSON.stringify({ phash: member.phash, representative: member.id === cluster.representativeId }),
                ],
            );
        }
        // 使用关系作为相关证据写入，保留各来源授权与审核状态。
        const usages = await db.query<{ id: string; source_id: string | null }>(
            `SELECT id, source_id FROM resource_image_usages WHERE image_id = ANY($1::uuid[])`,
            [memberIds],
        );
        for (const usage of usages.rows) {
            await db.query(
                `INSERT INTO resource_duplicate_cluster_members
                    (cluster_id, member_type, member_id, role, evidence)
                 VALUES ($1::uuid, 'IMAGE_USAGE', $2::uuid, 'RELATED', $3::jsonb)
                 ON CONFLICT (cluster_id, member_type, member_id) DO NOTHING`,
                [clusterId, usage.id, JSON.stringify({ sourceId: usage.source_id })],
            );
        }
        results.push({
            id: clusterId,
            representativeId: cluster.representativeId,
            memberIds,
            minDistance: cluster.minDistance,
        });
    }
    return { clusters: results };
}

/** 列出图片重复聚类（供运营面板查看）。 */
export async function listImageDuplicateClusters(
    db: ImageDedupDb,
    filters: { state?: string | null; limit?: number } = {},
): Promise<Array<{ id: string; state: string; score: number | null; evidence: Record<string, unknown>; members: Array<{ memberId: string; role: string }> }>> {
    const limit = Math.min(Math.max(Number(filters.limit ?? 50), 1), 200);
    const clusters = await db.query<{ id: string; state: string; score: string | number | null; evidence: Record<string, unknown> }>(
        `SELECT id, state, score, evidence FROM resource_duplicate_clusters
          WHERE cluster_kind = 'IMAGE' AND ($1::text IS NULL OR state = $1)
          ORDER BY created_at DESC LIMIT $2`,
        [filters.state ?? null, limit],
    );
    const result: Array<{ id: string; state: string; score: number | null; evidence: Record<string, unknown>; members: Array<{ memberId: string; role: string }> }> = [];
    for (const cluster of clusters.rows) {
        const members = await db.query<{ member_id: string; role: string }>(
            `SELECT member_id, role FROM resource_duplicate_cluster_members
              WHERE cluster_id = $1::uuid AND member_type = 'IMAGE_BLOB'
              ORDER BY role, member_id`,
            [cluster.id],
        );
        result.push({
            id: cluster.id,
            state: cluster.state,
            score: cluster.score === null ? null : Number(cluster.score),
            evidence: cluster.evidence ?? {},
            members: members.rows.map(row => ({ memberId: row.member_id, role: row.role })),
        });
    }
    return result;
}
