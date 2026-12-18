import type { Pool, PoolClient } from 'pg';
import { transaction } from '../../db/transaction.js';

/**
 * M1 交付选择服务。
 *
 * 交付选择表示「站点为某个发行版本显式选定的一版资产」，是交付计划与线上引用的来源。
 * 依据总方案 §4.3.2 与 §6.4：选择必须指向该发行版本下的资产集，
 * 并固定当时选版的完整清单摘要（manifest_digest），后续清单变化必须重新选择。
 */

export class DeliverySelectionError extends Error {
    constructor(message: string, readonly statusCode = 409, readonly code = 'INVALID_REQUEST') {
        super(message);
        this.name = 'DeliverySelectionError';
    }
}

export interface DeliverySelectionRecord {
    siteKey: string;
    editionId: string;
    assetSetId: string;
    manifestDigest: string;
    policyRevisionId: string | null;
    version: number;
    updatedAt: string;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function requiredText(value: unknown, field: string, maxLength = 500): string {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
        throw new DeliverySelectionError(`${field} 无效`, 400, 'INVALID_INPUT');
    }
    return value.trim();
}

function requiredUuid(value: unknown, field: string): string {
    const text = requiredText(value, field, 64);
    if (!UUID_PATTERN.test(text)) throw new DeliverySelectionError(`${field} 无效`, 400, 'INVALID_INPUT');
    return text.toLowerCase();
}

function optionalUuid(value: unknown, field: string): string | null {
    if (value === undefined || value === null || value === '') return null;
    return requiredUuid(value, field);
}

export interface ListDeliverySelectionFilters {
    siteKey?: string | null;
    editionId?: string | null;
    limit?: number;
    offset?: number;
}

export async function listDeliverySelections(
    db: Pool | PoolClient,
    filters: ListDeliverySelectionFilters = {},
): Promise<{ items: DeliverySelectionRecord[]; total: number; limit: number; offset: number }> {
    const limit = Math.min(Math.max(Number(filters.limit ?? 100), 1), 500);
    const offset = Math.max(Number(filters.offset ?? 0), 0);
    const siteKey = filters.siteKey?.trim() || null;
    const editionId = filters.editionId ? requiredUuid(filters.editionId, '发行版本 ID') : null;
    const params = [siteKey, editionId];
    const [items, total] = await Promise.all([
        db.query<{
            site_key: string;
            edition_id: string;
            asset_set_id: string;
            manifest_digest: string;
            policy_revision_id: string | null;
            version: string | number;
            updated_at: Date;
        }>(
            `SELECT site_key, edition_id, asset_set_id, manifest_digest, policy_revision_id, version, updated_at
               FROM resource_delivery_selections
              WHERE ($1::text IS NULL OR site_key = $1)
                AND ($2::uuid IS NULL OR edition_id = $2)
              ORDER BY site_key, edition_id LIMIT $3 OFFSET $4`,
            [...params, limit, offset]),
        db.query<{ count: number }>(
            `SELECT count(*)::int AS count FROM resource_delivery_selections
              WHERE ($1::text IS NULL OR site_key = $1)
                AND ($2::uuid IS NULL OR edition_id = $2)`,
            params),
    ]);
    return {
        items: items.rows.map(row => ({
            siteKey: row.site_key,
            editionId: row.edition_id,
            assetSetId: row.asset_set_id,
            manifestDigest: row.manifest_digest,
            policyRevisionId: row.policy_revision_id,
            version: Number(row.version),
            updatedAt: row.updated_at.toISOString(),
        })),
        total: Number(total.rows[0]?.count ?? 0),
        limit,
        offset,
    };
}

export interface UpsertDeliverySelectionInput {
    siteKey: string;
    editionId: string;
    assetSetId: string;
    /** 期望的清单摘要；缺省时以资产集当前指纹为准。 */
    manifestDigest?: string | null;
    policyRevisionId?: string | null;
    /** 乐观并发：提供时要求当前版本一致。 */
    expectedVersion?: number | null;
    actor?: string | null;
    requestId?: string | null;
}

/**
 * 写入交付选择。
 *
 * 校验：
 * - 资产集必须存在、属于该发行版本、状态为 READY 且是当前版本；
 * - 清单摘要必须与资产集当前指纹一致，否则视为选版已变化，要求重新选择；
 * - 版本单调递增，提供 expectedVersion 时不一致返回 409。
 */
export async function upsertDeliverySelection(
    db: Pool,
    input: UpsertDeliverySelectionInput,
): Promise<DeliverySelectionRecord> {
    const siteKey = requiredText(input.siteKey, '站点标识', 200);
    const editionId = requiredUuid(input.editionId, '发行版本 ID');
    const assetSetId = requiredUuid(input.assetSetId, '资产集 ID');
    const policyRevisionId = optionalUuid(input.policyRevisionId, '策略修订 ID');
    const expectedVersion = input.expectedVersion === undefined || input.expectedVersion === null
        ? null : Number(input.expectedVersion);
    if (expectedVersion !== null && (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1)) {
        throw new DeliverySelectionError('预期版本无效', 400, 'INVALID_INPUT');
    }

    return transaction(db, async client => {
        const assetSet = await client.query<{
            id: string;
            candidate_id: string;
            edition_id: string | null;
            kind: string;
            status: string;
            is_current: boolean;
            content_fingerprint: string | null;
            candidate_status: string;
        }>(
            `SELECT s.id, s.candidate_id, s.edition_id, s.kind, s.status, s.is_current, s.content_fingerprint,
                    c.status AS candidate_status
               FROM resource_asset_sets s
               JOIN resource_candidates c ON c.id = s.candidate_id
              WHERE s.id = $1::uuid FOR UPDATE OF s`,
            [assetSetId],
        );
        const set = assetSet.rows[0];
        if (!set) throw new DeliverySelectionError('资产集不存在', 404, 'ASSET_SET_NOT_FOUND');
        if (set.edition_id !== editionId) {
            throw new DeliverySelectionError('资产集不属于该发行版本', 409, 'ASSET_EDITION_MISMATCH');
        }
        if (set.status !== 'READY') {
            throw new DeliverySelectionError('资产集尚未就绪', 409, 'ASSET_SET_NOT_READY');
        }
        if (set.is_current !== true) {
            throw new DeliverySelectionError('资产集不是当前版本', 409, 'ASSET_SET_NOT_CURRENT');
        }
        const fingerprint = set.content_fingerprint;
        if (!fingerprint) throw new DeliverySelectionError('资产集缺少清单摘要', 409, 'ASSET_MANIFEST_MISSING');
        const requested = input.manifestDigest?.trim();
        if (requested && requested !== fingerprint) {
            throw new DeliverySelectionError('清单摘要与资产集当前指纹不一致', 409, 'MANIFEST_MISMATCH');
        }

        const current = await client.query<{ version: string | number }>(
            `SELECT version FROM resource_delivery_selections
              WHERE site_key = $1 AND edition_id = $2::uuid FOR UPDATE`,
            [siteKey, editionId],
        );
        const existing = current.rows[0];
        if (existing && expectedVersion !== null && Number(existing.version) !== expectedVersion) {
            throw new DeliverySelectionError('交付选择已变化，请刷新后重试', 409, 'VERSION_CONFLICT');
        }

        const saved = await client.query<{
            site_key: string;
            edition_id: string;
            asset_set_id: string;
            manifest_digest: string;
            policy_revision_id: string | null;
            version: string | number;
            updated_at: Date;
        }>(
            `INSERT INTO resource_delivery_selections
                (site_key, edition_id, asset_set_id, manifest_digest, policy_revision_id, version, updated_at)
             VALUES ($1, $2::uuid, $3::uuid, $4, $5::uuid, 1, now())
             ON CONFLICT (site_key, edition_id) DO UPDATE SET
                asset_set_id = EXCLUDED.asset_set_id,
                manifest_digest = EXCLUDED.manifest_digest,
                policy_revision_id = EXCLUDED.policy_revision_id,
                version = resource_delivery_selections.version + 1,
                updated_at = now()
             RETURNING site_key, edition_id, asset_set_id, manifest_digest, policy_revision_id, version, updated_at`,
            [siteKey, editionId, assetSetId, fingerprint, policyRevisionId],
        );
        const row = saved.rows[0];
        return {
            siteKey: row.site_key,
            editionId: row.edition_id,
            assetSetId: row.asset_set_id,
            manifestDigest: row.manifest_digest,
            policyRevisionId: row.policy_revision_id,
            version: Number(row.version),
            updatedAt: row.updated_at.toISOString(),
        };
    });
}

/** 撤销交付选择。 */
export async function deleteDeliverySelection(
    db: Pool,
    siteKeyInput: string,
    editionIdInput: string,
): Promise<boolean> {
    const siteKey = requiredText(siteKeyInput, '站点标识', 200);
    const editionId = requiredUuid(editionIdInput, '发行版本 ID');
    const result = await db.query(
        `DELETE FROM resource_delivery_selections WHERE site_key = $1 AND edition_id = $2::uuid`,
        [siteKey, editionId],
    );
    return (result.rowCount ?? 0) > 0;
}

export interface EditionDeliveryStatus {
    editionId: string;
    masterId: string | null;
    editionKey: string | null;
    label: string | null;
    assetSets: Array<{
        id: string;
        kind: string;
        version: number;
        status: string;
        isCurrent: boolean;
        contentFingerprint: string | null;
        candidateId: string;
        candidateStatus: string;
        candidateTitle: string;
    }>;
    heads: Array<{ kind: string; assetSetId: string; version: number }>;
    selections: DeliverySelectionRecord[];
    /** 交付就绪：至少一个资产指针指向当前就绪资产集，且已有交付选择。 */
    ready: boolean;
    blockers: string[];
}

/**
 * 发行版本的交付就绪视图：资产集、资产指针与交付选择的统一快照。
 * 运维页据此判断「链路是否真正打通」，不需要进容器查数据库。
 */
export async function readEditionDeliveryStatus(
    db: Pool | PoolClient,
    editionIdInput: string,
): Promise<EditionDeliveryStatus | null> {
    const editionId = requiredUuid(editionIdInput, '发行版本 ID');
    const edition = await db.query<{
        id: string;
        master_id: string;
        edition_key: string;
        label: string;
    }>(
        `SELECT id, master_id, edition_key, label FROM resource_editions WHERE id = $1::uuid`,
        [editionId],
    );
    const row = edition.rows[0];
    if (!row) return null;
    const sets = await db.query<{
        id: string;
        kind: string;
        version: string | number;
        status: string;
        is_current: boolean;
        content_fingerprint: string | null;
        candidate_id: string;
        candidate_status: string;
        candidate_title: string;
    }>(
        `SELECT s.id, s.kind, s.version, s.status, s.is_current, s.content_fingerprint,
                s.candidate_id, c.status AS candidate_status, c.title AS candidate_title
           FROM resource_asset_sets s
           JOIN resource_candidates c ON c.id = s.candidate_id
          WHERE s.edition_id = $1::uuid
          ORDER BY s.kind, s.version DESC`,
        [editionId],
    );
    const heads = await db.query<{ kind: string; asset_set_id: string; version: string | number }>(
        `SELECT kind, asset_set_id, version FROM resource_asset_heads WHERE edition_id = $1::uuid ORDER BY kind`,
        [editionId],
    );
    const selections = await listDeliverySelections(db, { editionId });
    const blockers: string[] = [];
    const headByKind = new Map(heads.rows.map(head => [head.kind, head]));
    const currentSet = sets.rows.find(set => set.is_current === true && set.status === 'READY');
    if (!currentSet) blockers.push('ASSET_SET_NOT_READY');
    if (!headByKind.has('ORIGINAL')) blockers.push('ASSET_HEAD_MISSING');
    if (!selections.items.length) blockers.push('DELIVERY_SELECTION_MISSING');
    if (currentSet && currentSet.candidate_status !== 'approved') blockers.push('CANDIDATE_NOT_APPROVED');
    return {
        editionId: row.id,
        masterId: row.master_id,
        editionKey: row.edition_key,
        label: row.label,
        assetSets: sets.rows.map(set => ({
            id: set.id,
            kind: set.kind,
            version: Number(set.version),
            status: set.status,
            isCurrent: set.is_current === true,
            contentFingerprint: set.content_fingerprint,
            candidateId: set.candidate_id,
            candidateStatus: set.candidate_status,
            candidateTitle: set.candidate_title,
        })),
        heads: heads.rows.map(head => ({
            kind: head.kind,
            assetSetId: head.asset_set_id,
            version: Number(head.version),
        })),
        selections: selections.items,
        ready: blockers.length === 0,
        blockers,
    };
}
