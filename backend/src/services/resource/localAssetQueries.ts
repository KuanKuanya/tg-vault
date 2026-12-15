import type { Pool } from 'pg';
import { z } from 'zod';
import { pool } from '../../db/index.js';
import { LocalAssetImportError } from './localAssetImportFile.js';
import type { ManualShare } from './manualShare.js';

const searchSchema = z.strictObject({
    search: z.string().trim().max(255).regex(/^[^\p{Cc}]*$/u).default(''),
    limit: z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.number().min(1).max(100)).default(30),
    offset: z.string().regex(/^\d{1,7}$/).transform(Number).pipe(z.number().max(1_000_000)).default(0),
});

interface LocalFileSummary {
    fileId: string;
    name: string;
    sizeBytes: number;
    mimeType: string | null;
}

interface AssetSetSummary {
    assetSetId: string;
    version: number;
    kind: 'ORIGINAL' | 'CLEANED' | 'BRANDED';
    files: Array<{
        assetId: string;
        fileId: string | null;
        relativePath: string;
        sizeBytes: number;
        role: 'FILE' | 'COVER' | 'AD_INSERT';
    }>;
}

export async function searchIndexedLocalFiles(input: unknown, database: Pool = pool) {
    const query = searchSchema.safeParse(input);
    if (!query.success) throw new LocalAssetImportError(400, 'INVALID_SEARCH', 'Invalid search or pagination');
    const { search, limit, offset } = query.data;
    const result = await database.query<LocalFileSummary>(`SELECT id AS "fileId", name, size::double precision AS "sizeBytes",
        mime_type AS "mimeType" FROM files WHERE storage_account_id IS NULL AND size BETWEEN 0 AND 9007199254740991
        AND strpos(name, '/') = 0 AND strpos(name, chr(92)) = 0 AND name !~ '^[a-zA-Z]:'
        AND ($1::text = '' OR strpos(lower(name), lower($1)) > 0)
        ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`, [search, limit + 1, offset]);
    return { items: result.rows.slice(0, limit), hasMore: result.rows.length > limit };
}

export async function getCurrentAssetSets(input: unknown, database: Pool = pool) {
    const parsed = z.uuid().toLowerCase().safeParse(input);
    if (!parsed.success) throw new LocalAssetImportError(400, 'INVALID_CANDIDATE', 'Invalid candidate ID');
    const candidateId = parsed.data;
    const result = await database.query<{
        status: string; is_current: boolean; summary: AssetSetSummary | null;
        registration: { revision: string; shares: ManualShare[]; verifiedAt: string; expiresAt: string } | null;
    }>(`
        SELECT candidate.status, selected.is_current,
            CASE WHEN manual.revision IS NOT NULL THEN jsonb_build_object('revision', manual.revision,
                'shares', manual.shares, 'verifiedAt', manual.verified_at, 'expiresAt', manual.expires_at) END AS registration,
            jsonb_build_object('assetSetId', selected.id,
            'version', selected.version, 'kind', selected.kind, 'files', (
                SELECT jsonb_agg(jsonb_build_object('assetId', asset.id, 'fileId', asset.file_id, 'relativePath', asset.relative_path,
                    'sizeBytes', asset.size_bytes, 'role', asset.role) ORDER BY asset.relative_path)
                FROM resource_assets asset WHERE asset.asset_set_id = selected.id
            )) AS summary
        FROM resource_candidates candidate LEFT JOIN LATERAL (
            SELECT id, version, kind, is_current FROM resource_asset_sets aset
            WHERE candidate.status = 'approved' AND aset.candidate_id = candidate.id AND aset.status = 'READY'
                AND (aset.is_current OR (aset.kind = 'ORIGINAL' AND EXISTS (
                    SELECT 1 FROM resource_assets ad WHERE ad.asset_set_id = aset.id AND ad.role = 'AD_INSERT'
                )))
            ORDER BY is_current DESC, version DESC LIMIT 21
        ) selected ON true
        LEFT JOIN resource_manual_shares manual ON manual.asset_set_id = selected.id AND selected.is_current
        WHERE candidate.id = $1 ORDER BY selected.is_current DESC, selected.version DESC`, [candidateId]);
    const first = result.rows[0];
    if (!first) throw new LocalAssetImportError(404, 'CANDIDATE_NOT_FOUND', 'Candidate does not exist');
    if (first.status !== 'approved') throw new LocalAssetImportError(409, 'CANDIDATE_NOT_APPROVED', 'Candidate must be approved');
    const current = first.is_current ? first.summary : null;
    const adSets = current ? result.rows.slice(1).flatMap(row => row.summary ?? []) : [];
    return { candidateId, current, adSets, ...(first.registration && { manualShares: first.registration }) };
}
