import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Pool, PoolClient } from 'pg';
import { pool } from '../../db/index.js';
import { transaction } from '../../db/transaction.js';
import type { ManualShare } from './manualShare.js';
import { currentAssetJoins, eligibleDistributionTargets } from './publishSources.js';

type Db = Pick<Pool, 'connect' | 'query'>;
const outboxStates = ['pending', 'processing', 'succeeded', 'failed', 'dead', 'superseded'] as const;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface HaloPublishReceipt {
    id: string;
    candidate_id: string;
    candidate_version: string;
    asset_set_version: number;
    source_revision: string;
    state: typeof outboxStates[number];
    attempts: number;
    last_error_code: string | null;
    created_at: Date;
    updated_at: Date;
}

interface HaloPublishEvent extends HaloPublishReceipt {
    asset_set_id: string;
    idempotency_key: string;
    payload: HaloPublishPayload;
    result: HaloPublishResult | null;
}

export type HaloPublishSource = {
    provider: string;
    shareUrl: string;
    extractionCode: string | null;
} & (
    | { healthStatus: 'READY'; shareId: string; fileId: string; revision: string | null }
    | { healthStatus: 'MANUALLY_CONFIRMED'; shareId?: never; fileId?: never; revision: string; expiresAt: string }
);

export interface HaloPublishPayload {
    externalKey: string;
    candidateVersion: string;
    assetSetVersion: number;
    resource: {
        title: string;
        description: string | null;
        resourceType: string;
        category: string | null;
        tags: string[];
        releaseYear: number | null;
        version: string | null;
        platform: string | null;
        coverUrl: string | null;
    };
    sources: HaloPublishSource[];
}

export interface ClaimedHaloPublish {
    id: string;
    idempotencyKey: string;
    payload: HaloPublishPayload;
    attempts: number;
    leaseToken: string;
}

export interface HaloPublishResult {
    resourceName: string;
    articleName?: string | null;
    acceptedCandidateVersion?: string | null;
    acceptedSourceRevision?: string | null;
}

export interface HaloPublisher {
    publish(payload: HaloPublishPayload, idempotencyKey: string): Promise<HaloPublishResult>;
}

export class HaloPublishOutboxError extends Error {
    constructor(message: string, readonly statusCode = 400, readonly code = 'INVALID_REQUEST') {
        super(message);
        this.name = 'HaloPublishOutboxError';
    }
}

function digest(value: unknown): string {
    return `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
}

async function currentSnapshot(client: PoolClient, candidateId: string) {
    const { rows } = await client.query(
        `SELECT c.title, c.description, c.resource_type, c.category, c.tags,
               c.release_year, c.resource_version, c.platform, c.cover_url,
               a.id AS asset_set_id, a.version AS asset_set_version,
               manual.revision, manual.expires_at,
               CASE WHEN manual.expires_at > now() THEN manual.shares END AS manual_shares,
               CASE WHEN manual.revision IS NULL THEN (SELECT jsonb_agg(jsonb_build_object(
                   'provider', provider, 'fileId', provider_item_id, 'shareId', share_id, 'shareUrl', share_url,
                   'extractionCode', extraction_code, 'revision', share_revision, 'healthStatus', health
               ) ORDER BY id) FROM (${eligibleDistributionTargets}) eligible) END AS sources
        FROM resource_candidates c
        ${currentAssetJoins}
        WHERE c.id = $1 AND c.status = 'approved'`, [candidateId],
    );
    const candidate = rows[0];
    if (!candidate) throw new HaloPublishOutboxError('只有已审核通过的候选可以发布', 409, 'CANDIDATE_NOT_APPROVED');
    if (!candidate.asset_set_id) throw new HaloPublishOutboxError('候选没有当前 READY 资产集', 409, 'ASSET_SET_NOT_READY');
    const sources: HaloPublishSource[] = candidate.manual_shares?.map((share: ManualShare) => ({
        provider: share.provider, shareUrl: share.url, extractionCode: share.extractionCode,
        healthStatus: 'MANUALLY_CONFIRMED', revision: candidate.revision, expiresAt: candidate.expires_at.toISOString(),
    })) ?? candidate.sources;
    if (!sources?.length) throw new HaloPublishOutboxError('当前资产集没有有效分享来源', 409, 'NO_HEALTHY_SHARE');
    const collectedLink = /(?:pan\.quark\.cn|(?:pan|yun)\.baidu\.com|t\.me|telegram\.me)\.?\//i;
    if ([candidate.title, candidate.description].some(value => value && collectedLink.test(value))) {
        throw new HaloPublishOutboxError('请先清理标题和简介中的推广或网盘链接', 409, 'REVIEW_LINKS');
    }
    const resource: HaloPublishPayload['resource'] = {
        title: candidate.title,
        description: candidate.description,
        resourceType: candidate.resource_type,
        category: candidate.category,
        tags: Array.isArray(candidate.tags) ? candidate.tags.filter((tag: unknown) => typeof tag === 'string') : [],
        releaseYear: candidate.release_year,
        version: candidate.resource_version,
        platform: candidate.platform,
        coverUrl: /^https:\/\//i.test(candidate.cover_url) && !collectedLink.test(candidate.cover_url) ? candidate.cover_url : null,
    };
    const externalKey = `tg-vault:candidate:${candidateId}`;
    const candidateVersion = digest({ externalKey, ...resource });
    const sourceRevision = digest(sources);
    const assetSetVersion = candidate.asset_set_version;
    const idempotencyKey = `halo:resource:${candidateId}:${candidateVersion.slice(7)}:${assetSetVersion}:${sourceRevision.slice(7)}`;
    const payload: HaloPublishPayload = { externalKey, candidateVersion, assetSetVersion, resource, sources };
    return { payload, assetSetId: candidate.asset_set_id, sourceRevision, idempotencyKey };
}

export function haloPublishReceipt(event: HaloPublishEvent): HaloPublishReceipt {
    return {
        id: event.id, candidate_id: event.candidate_id, candidate_version: event.candidate_version,
        asset_set_version: event.asset_set_version, source_revision: event.source_revision,
        state: event.state, attempts: event.attempts, created_at: event.created_at,
        updated_at: event.updated_at, last_error_code: event.last_error_code,
    };
}

function checkedId(value: unknown): string {
    if (typeof value !== 'string' || !uuidPattern.test(value)) throw new HaloPublishOutboxError('ID 无效');
    return value.toLowerCase();
}

export async function createHaloPublishEvent(input: unknown, db: Db = pool): Promise<HaloPublishEvent> {
    const candidateId = checkedId(input);
    return transaction(db, async client => {
        await client.query('SELECT id FROM resource_candidates WHERE id = $1 FOR UPDATE', [candidateId]);
        const { assetSetId, sourceRevision, idempotencyKey, payload } = await currentSnapshot(client, candidateId);
        const inserted = await client.query<HaloPublishEvent>(
            `INSERT INTO resource_halo_publish_outbox
                (candidate_id, candidate_version, asset_set_id, asset_set_version, source_revision, idempotency_key, payload)
             VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
             ON CONFLICT (idempotency_key) DO UPDATE SET requested_at = clock_timestamp() RETURNING *`,
            [candidateId, payload.candidateVersion, assetSetId, payload.assetSetVersion, sourceRevision, idempotencyKey, JSON.stringify(payload)],
        );
        const event = inserted.rows[0];
        await client.query(
            `UPDATE resource_halo_publish_outbox SET state = 'superseded', updated_at = now()
             WHERE candidate_id = $1 AND id <> $2 AND state IN ('pending', 'failed')`, [candidateId, event.id],
        );
        return event.state === 'superseded' ? requeue(client, event.id) : event;
    });
}

async function requeue(client: PoolClient, id: string) {
    const result = await client.query<HaloPublishEvent>(
        `UPDATE resource_halo_publish_outbox SET state = 'pending', attempts = 0, available_at = now(),
            last_error_code = NULL, last_error = NULL, updated_at = now(), requested_at = clock_timestamp()
         WHERE id = $1 RETURNING *`, [id],
    );
    return result.rows[0];
}

async function matchingSnapshot(client: PoolClient, event: HaloPublishEvent) {
    const current = await currentSnapshot(client, event.candidate_id).catch(error => {
        if (error instanceof HaloPublishOutboxError && error.statusCode === 409) return null;
        throw error;
    });
    if (!current || current.idempotencyKey !== event.idempotency_key || current.assetSetId !== event.asset_set_id
        || !isDeepStrictEqual(current.payload, event.payload)) return null;
    return current;
}

export async function retryHaloPublishEvent(input: unknown, db: Db = pool) {
    const id = checkedId(input);
    return transaction(db, async client => {
        await client.query(`SELECT id FROM resource_candidates WHERE id = (
            SELECT candidate_id FROM resource_halo_publish_outbox WHERE id = $1) FOR UPDATE`, [id]);
        const { rows: [event] } = await client.query<HaloPublishEvent>(
            'SELECT * FROM resource_halo_publish_outbox WHERE id = $1 FOR UPDATE', [id],
        );
        if (!event) throw new HaloPublishOutboxError('发布事件不存在', 404, 'NOT_FOUND');
        if (event.state !== 'failed' && event.state !== 'dead') {
            throw new HaloPublishOutboxError('仅失败事件可重试', 409, 'NOT_RETRYABLE');
        }
        if (!await matchingSnapshot(client, event)) {
            throw new HaloPublishOutboxError('发布内容已过期，请重新入队', 409, 'STALE_EVENT');
        }
        return requeue(client, id);
    });
}

export async function claimHaloPublishEvent(db: Db = pool, leaseDurationMs = 60_000): Promise<ClaimedHaloPublish | null> {
    if (!Number.isSafeInteger(leaseDurationMs) || leaseDurationMs < 1) throw new HaloPublishOutboxError('租约时长无效');
    const leaseToken = randomUUID();
    return transaction(db, async client => {
        const result = await client.query<HaloPublishEvent>(
            `SELECT event.* FROM resource_halo_publish_outbox event
             JOIN resource_candidates candidate ON candidate.id = event.candidate_id
             WHERE ((event.state IN ('pending', 'failed') AND event.available_at <= now())
                OR (event.state = 'processing' AND event.lease_expires_at <= now()))
             AND NOT EXISTS (SELECT 1 FROM resource_halo_publish_outbox active
                 WHERE active.candidate_id = event.candidate_id AND active.state = 'processing' AND active.lease_expires_at > now())
             ORDER BY event.available_at, event.created_at, event.id
             FOR UPDATE OF candidate, event SKIP LOCKED LIMIT 1`,
        );
        const row = result.rows[0];
        if (!row) return null;
        const current = await matchingSnapshot(client, row);
        if (!current) {
            await client.query(
                `UPDATE resource_halo_publish_outbox SET state = 'superseded', updated_at = now(),
                    lease_token = NULL, lease_expires_at = NULL WHERE id = $1`, [row.id],
            );
            return null;
        }
        const claimed = await client.query(
            `UPDATE resource_halo_publish_outbox
             SET state = 'processing', attempts = attempts + 1, lease_token = $2::uuid,
                 lease_expires_at = clock_timestamp() + ($3::bigint * interval '1 millisecond'), updated_at = now()
             WHERE id = $1 RETURNING attempts`, [row.id, leaseToken, leaseDurationMs],
        );
        return {
            id: row.id,
            idempotencyKey: row.idempotency_key,
            payload: current.payload,
            attempts: claimed.rows[0].attempts,
            leaseToken,
        };
    });
}

async function settleSuccess(event: ClaimedHaloPublish, result: HaloPublishResult, db: Db) {
    const response = await db.query(
        `UPDATE resource_halo_publish_outbox SET state = 'succeeded', result = $3::jsonb,
             lease_token = NULL, lease_expires_at = NULL, finished_at = now(), updated_at = now(),
             last_error_code = NULL, last_error = NULL
         WHERE id = $1 AND state = 'processing' AND lease_token = $2::uuid AND lease_expires_at > clock_timestamp()`,
        [event.id, event.leaseToken, JSON.stringify(result)],
    );
    return response.rowCount === 1;
}

async function settleFailure(event: ClaimedHaloPublish, error: unknown, options: { db: Db; retryBaseMs: number; maxAttempts: number }) {
    const typed = error as { retryable?: boolean; code?: string };
    const retryable = typed?.retryable !== false;
    const dead = !retryable || event.attempts >= options.maxAttempts;
    const delay = Math.min(60 * 60_000, options.retryBaseMs * (2 ** Math.max(0, event.attempts - 1)));
    const code = typeof typed?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(typed.code) ? typed.code : 'HALO_PUBLISH_FAILED';
    const response = await options.db.query(
        `UPDATE resource_halo_publish_outbox SET state = $3, available_at = now() + ($4::bigint * interval '1 millisecond'),
             lease_token = NULL, lease_expires_at = NULL, finished_at = NULL, updated_at = now(),
             last_error_code = $5, last_error = 'Halo publication failed'
         WHERE id = $1 AND state = 'processing' AND lease_token = $2::uuid AND lease_expires_at > clock_timestamp()`,
        [event.id, event.leaseToken, dead ? 'dead' : 'failed', dead ? 0 : delay, code],
    );
    if (response.rowCount !== 1) return 'lease_lost';
    return dead ? 'dead' : 'retrying';
}

export async function processOneHaloPublishEvent(
    publisher: HaloPublisher,
    options: { db?: Db; retryBaseMs?: number; maxAttempts?: number } = {},
): Promise<'empty' | 'succeeded' | 'retrying' | 'dead' | 'lease_lost'> {
    const db = options.db || pool;
    const event = await claimHaloPublishEvent(db);
    if (!event) return 'empty';
    let result: HaloPublishResult;
    try {
        result = await publisher.publish(event.payload, event.idempotencyKey);
    } catch (error) {
        return settleFailure(event, error, { db, retryBaseMs: options.retryBaseMs ?? 1_000, maxAttempts: options.maxAttempts ?? 8 });
    }
    return await settleSuccess(event, result, db) ? 'succeeded' : 'lease_lost';
}

export async function listHaloPublishOutbox(filters: { state?: unknown; candidateIds?: string[]; limit: number; offset: number }, db: Db = pool) {
    if (filters.state !== undefined && !outboxStates.some(state => state === filters.state)) {
        throw new HaloPublishOutboxError('Outbox 状态无效');
    }
    const ids = filters.candidateIds;
    if (ids && (!ids.length || ids.length > 100)) throw new HaloPublishOutboxError('候选数量无效');
    const result = await db.query<HaloPublishReceipt>(
        `SELECT * FROM (
         SELECT ${ids ? 'DISTINCT ON (candidate_id)' : ''} id, candidate_id, candidate_version, asset_set_version,
                source_revision, state, attempts, last_error_code, created_at, updated_at
         FROM resource_halo_publish_outbox
         WHERE ($1::text IS NULL OR state = $1) AND ($4::uuid[] IS NULL OR candidate_id = ANY($4))
         ${ids ? 'ORDER BY candidate_id, coalesce(requested_at, created_at) DESC, created_at DESC, id DESC' : ''}
         ) receipts ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3`,
        [filters.state ?? null, filters.limit, filters.offset, ids?.map(checkedId) ?? null],
    );
    return result.rows;
}
