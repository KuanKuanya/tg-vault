import type { Pool } from 'pg';
import { z } from 'zod';
import { pool } from '../../db/index.js';
import { transaction } from '../../db/transaction.js';

export interface ManualShare {
    provider: 'baidu' | 'quark';
    url: string;
    extractionCode: string | null;
}

export class ManualShareError extends Error {
    constructor(readonly statusCode: number, readonly code: string) {
        super(code);
        this.name = 'ManualShareError';
    }
}

const uuid = z.uuid().toLowerCase();
const requestSchema = z.strictObject({
    candidateId: uuid,
    assetSetId: uuid,
    expectedReviewVersion: z.string().regex(/^\d{1,10}$/),
    expectedRevision: uuid.nullable(),
    confirmed: z.literal(true),
    shares: z.array(z.strictObject({ url: z.string().max(256), extractionCode: z.string().optional() })).max(2),
});

function canonicalShare(input: { url: string; extractionCode?: string }): ManualShare {
    const match = /^(https:\/\/(pan\.baidu\.com|pan\.quark\.cn)\/s\/[A-Za-z0-9_-]{1,128})(?:\?pwd=([A-Za-z0-9]{4}))?$/.exec(input.url);
    if (!match) throw new ManualShareError(400, 'INVALID_SHARE_URL');
    if (input.extractionCode !== undefined && (match[3] || !/^[A-Za-z0-9]{4}$/.test(input.extractionCode))) {
        throw new ManualShareError(400, 'INVALID_EXTRACTION_CODE');
    }
    return {
        provider: match[2] === 'pan.baidu.com' ? 'baidu' : 'quark',
        url: match[1],
        extractionCode: match[3] ?? input.extractionCode ?? null,
    };
}

function rejectCollectedLinks(shares: ManualShare[], sources: (string | null)[]) {
    const urls = new Set(shares.map(share => share.url));
    for (const source of sources) {
        if (!source) continue;
        const text = source.replace(/%([\da-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
        const links = /(?:pan\.(baidu\.com|quark\.cn)|yun\.(baidu\.com))\.?(?::\d+)?\/s\/([\w-]+)/gi;
        for (const match of text.matchAll(links)) {
            const host = (match[1] ?? match[2]).toLowerCase();
            if (urls.has(`https://pan.${host}/s/${match[3]}`)) throw new ManualShareError(409, 'ORIGINAL_SHARE_FORBIDDEN');
        }
        for (const match of text.matchAll(/(?:pan|yun)\.baidu\.com\/share\/init\?[^\s"#]*?\bsurl=([\w-]+)/gi)) {
            if (urls.has(`https://pan.baidu.com/s/1${match[1]}`)) throw new ManualShareError(409, 'ORIGINAL_SHARE_FORBIDDEN');
        }
    }
}

interface Candidate {
    status: string;
    review_version: string;
    normalized_data: string;
    payload: string | null;
    body: string | null;
}

interface Registration {
    revision: string;
    verified_at: Date;
    expires_at: Date;
}

export async function replaceManualShares(input: unknown, database: Pool = pool) {
    const parsed = requestSchema.safeParse(input);
    if (!parsed.success) throw new ManualShareError(400, 'INVALID_MANUAL_SHARE');
    const { candidateId, assetSetId, expectedReviewVersion, expectedRevision } = parsed.data;
    const shares = parsed.data.shares.map(canonicalShare);
    const providers = shares.map(share => share.provider);
    if (new Set(providers).size !== shares.length) throw new ManualShareError(400, 'DUPLICATE_PROVIDER');
    return transaction(database, async client => {
        const { rows: [candidate] } = await client.query<Candidate>(`SELECT candidate.status, candidate.xmin::text AS review_version,
            candidate.normalized_data::text, raw.payload::text, raw.body
            FROM resource_candidates candidate LEFT JOIN resource_raw_contents raw ON raw.id = candidate.raw_content_id
            WHERE candidate.id = $1 FOR UPDATE OF candidate`, [candidateId]);
        if (!candidate) throw new ManualShareError(404, 'CANDIDATE_NOT_FOUND');
        if (candidate.status !== 'approved') throw new ManualShareError(409, 'CANDIDATE_NOT_APPROVED');
        if (candidate.review_version !== expectedReviewVersion) throw new ManualShareError(409, 'REVIEW_VERSION_CONFLICT');
        const assets = await client.query(`SELECT id FROM resource_asset_sets WHERE candidate_id = $1 AND id = $2
            AND kind IN ('CLEANED', 'BRANDED') AND is_current AND status = 'READY' FOR SHARE`, [candidateId, assetSetId]);
        if (!assets.rowCount) throw new ManualShareError(409, 'ASSET_SET_NOT_READY');
        const { rows: [current] } = await client.query<{ revision: string }>(`SELECT revision FROM resource_manual_shares
            WHERE candidate_id = $1 AND asset_set_id = $2 FOR UPDATE`, [candidateId, assetSetId]);
        if ((current?.revision ?? null) !== expectedRevision) throw new ManualShareError(409, 'SHARE_REVISION_CONFLICT');
        const processing = await client.query(`SELECT id FROM resource_halo_publish_outbox
            WHERE candidate_id = $1 AND state = 'processing' LIMIT 1 FOR UPDATE`, [candidateId]);
        if (processing.rowCount) throw new ManualShareError(409, 'PUBLISH_IN_PROGRESS');
        let registration: Registration | undefined;
        if (shares.length) {
            rejectCollectedLinks(shares, [candidate.normalized_data, candidate.payload, candidate.body]);
            const result = await client.query<Registration>(`INSERT INTO resource_manual_shares (candidate_id, asset_set_id, shares)
                VALUES ($1, $2, $3::jsonb) ON CONFLICT (asset_set_id) DO UPDATE SET shares = excluded.shares,
                revision = excluded.revision, verified_at = excluded.verified_at, expires_at = excluded.expires_at
                RETURNING revision, verified_at, expires_at`, [candidateId, assetSetId, JSON.stringify(shares)]);
            registration = result.rows[0];
        } else if (current) {
            await client.query(`DELETE FROM resource_manual_shares WHERE candidate_id = $1 AND asset_set_id = $2`, [candidateId, assetSetId]);
        }
        const revision = registration?.revision ?? null;
        if (current || registration) {
            const action = !registration ? 'manual_shares_withdrawn' : current ? 'manual_shares_replaced' : 'manual_shares_registered';
            await client.query(`INSERT INTO resource_reviews (candidate_id, action, from_status, to_status, changes)
                VALUES ($1, $2, 'approved', 'approved', $3)`, [candidateId, action, { assetSetId, previousRevision: expectedRevision, revision, providers }]);
            await client.query(`UPDATE resource_halo_publish_outbox SET state = 'superseded', updated_at = now()
                WHERE candidate_id = $1 AND state IN ('pending', 'failed')`, [candidateId]);
        }
        return { revision, shares, verifiedAt: registration?.verified_at.toISOString() ?? null, expiresAt: registration?.expires_at.toISOString() ?? null };
    });
}
