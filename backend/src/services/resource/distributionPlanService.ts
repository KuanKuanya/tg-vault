import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type pg from 'pg';
import { pool } from '../../db/index.js';
import type { PanErrorCode } from '../pan/panErrors.js';
import type { PanProviderName, TransferMode } from '../pan/panProvider.js';
import { maxDistributionFiles, readDistributionFiles, type CancellationCode, type DistributionAssetSet } from './distributionEligibility.js';
import { distributionAccountGateOf } from './distributionAccountGate.js';
import { assertAccountWritable } from './storageAccountQuotaService.js';
import { assertNotFrozen, FreezeBlockedError, resolveCandidateFreezeScopes } from './freezeGate.js';
import { assertBrandedValidationPassed } from './brandedValidationGate.js';
import type { DistributionTarget } from './distributionStateMachine.js';
import { normalizeRelativePath } from './manifestService.js';

export type DistributionProvider = PanProviderName;
export type DistributionTransferMode = TransferMode;

interface PlanRow {
    id: string;
    candidate_id: string;
    asset_set_id: string;
    state: string;
    source_ref: Record<string, string>;
    publish_policy: 'ANY_READY' | 'ALL_READY';
}

interface TargetRow {
    id: string;
    provider: PanProviderName;
    storage_account_id: string;
    target_folder: string;
    transfer_mode: TransferMode;
    transfer_task_id: string;
    state: DistributionTarget['state'];
}

export interface DistributionTargetInput {
    provider: DistributionProvider;
    storageAccountId: string;
    targetFolder: string;
    transferMode: DistributionTransferMode;
}

export interface CreateDistributionPlanInput {
    candidateId: string;
    assetSetId: string;
    sourceRef?: Record<string, unknown>;
    publishPolicy?: 'ANY_READY' | 'ALL_READY';
    idempotencyKey: string;
    targets: DistributionTargetInput[];
}

export class DistributionPlanError extends Error {
    readonly statusCode: number;

    constructor(message: string, statusCode = 400, readonly code = 'INVALID_DISTRIBUTION_REQUEST') {
        super(message);
        this.name = 'DistributionPlanError';
        this.statusCode = statusCode;
    }
}

/**
 * 单个分发计划允许的最大目标数（M7-S2：放开原来「最多 2 个」的硬上限）。
 *
 * 上限仍然是硬闸门，只是可配置：超过上限必须以稳定错误码 `DISTRIBUTION_TARGET_LIMIT_EXCEEDED` 拒绝，
 * 绝不静默截断目标列表。
 */
export const MAX_DISTRIBUTION_TARGETS = 8;

/** 环境变量覆盖上限：必须是 1～64 的整数，非法配置直接失败（不猜、不静默回退）。 */
export function distributionMaxTargets(): number {
    const raw = process.env.DISTRIBUTION_MAX_TARGETS;
    if (raw === undefined || raw.trim() === '') return MAX_DISTRIBUTION_TARGETS;
    const value = raw.trim();
    if (!/^[1-9]\d*$/.test(value)) {
        throw new DistributionPlanError('DISTRIBUTION_MAX_TARGETS is invalid', 500, 'INVALID_DISTRIBUTION_CONFIG');
    }
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed > 64) {
        throw new DistributionPlanError('DISTRIBUTION_MAX_TARGETS is invalid', 500, 'INVALID_DISTRIBUTION_CONFIG');
    }
    return parsed;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SOURCE_REF_KEYS = new Set(['provider', 'shareId', 'fileId', 'revision']);
const PUBLIC_ERROR_CODES = new Set<string>([
    'AUTH_EXPIRED', 'ACCESS_DENIED', 'SOURCE_NOT_FOUND', 'TARGET_NOT_FOUND', 'QUOTA_EXCEEDED',
    'RATE_LIMITED', 'NETWORK_TIMEOUT', 'PROVIDER_UNAVAILABLE', 'PROVIDER_REJECTED', 'MISSING_CONFIRMATION_ID',
    'CONFLICT', 'UNKNOWN_REMOTE_STATE', 'SHARE_UNSUPPORTED', 'SHARE_INVALID', 'HASH_MISMATCH',
    'CANDIDATE_NOT_APPROVED', 'ASSET_SET_NOT_CURRENT', 'TASK_CANCELLED',
] satisfies (PanErrorCode | CancellationCode)[]);

function requiredText(value: unknown, field: string, maximumLength: number): string {
    if (typeof value !== 'string' || !value.trim() || value.length > maximumLength || /[\p{Cc}\p{Cs}]/u.test(value)) {
        throw new DistributionPlanError(`${field} is invalid`);
    }
    return value.trim();
}

function uuid(value: unknown, field: string): string {
    const parsed = requiredText(value, field, 36);
    if (!UUID_PATTERN.test(parsed)) throw new DistributionPlanError(`${field} is invalid`);
    return parsed.toLowerCase();
}

export function distributionIdempotencyKey(header: string | undefined, body: unknown): string {
    const key = requiredText(header ?? body, 'idempotencyKey', 200);
    if (!/^[A-Za-z0-9._:-]+$/.test(key)) throw new DistributionPlanError('idempotencyKey is invalid');
    if (header !== undefined && body !== undefined && key !== requiredText(body, 'idempotencyKey', 200)) {
        throw new DistributionPlanError('Idempotency-Key conflicts with idempotencyKey', 400, 'IDEMPOTENCY_KEY_MISMATCH');
    }
    return key;
}

function normalizeFolder(value: unknown, field: string): string {
    const folder = requiredText(value, field, 1000);
    if (folder === '/') return folder;
    if (!folder.startsWith('/') || folder.includes('\\') || folder !== value) throw new DistributionPlanError(`${field} is invalid`);
    try {
        return `/${normalizeRelativePath(folder.slice(1))}`;
    } catch {
        throw new DistributionPlanError(`${field} is invalid`);
    }
}

function normalizeInput(input: CreateDistributionPlanInput) {
    const candidateId = uuid(input?.candidateId, 'candidateId');
    const assetSetId = uuid(input?.assetSetId, 'assetSetId');
    const idempotencyKey = distributionIdempotencyKey(undefined, input?.idempotencyKey);
    const publishPolicy = input.publishPolicy ?? 'ANY_READY';
    if (publishPolicy !== 'ANY_READY' && publishPolicy !== 'ALL_READY') throw new DistributionPlanError('publishPolicy is invalid');
    const rawSourceRef = input.sourceRef === undefined ? {} : input.sourceRef;
    if (!rawSourceRef || typeof rawSourceRef !== 'object' || Array.isArray(rawSourceRef)) throw new DistributionPlanError('sourceRef must be an object');
    if (Object.keys(rawSourceRef).some(key => !SOURCE_REF_KEYS.has(key))) throw new DistributionPlanError('sourceRef contains unsupported fields');
    const sourceRef: Record<string, string> = {};
    for (const [key, value] of Object.entries(rawSourceRef)) {
        sourceRef[key] = requiredText(value, `sourceRef.${key}`, key === 'revision' ? 200 : 500);
        if (!/^[A-Za-z0-9._:-]+$/.test(sourceRef[key])) throw new DistributionPlanError(`sourceRef.${key} is invalid`);
    }
    if (Object.keys(sourceRef).length) {
        if (sourceRef.provider !== 'baidu' && sourceRef.provider !== 'quark') {
            throw new DistributionPlanError('sourceRef.provider is invalid');
        }
        if (!sourceRef.shareId) throw new DistributionPlanError('sourceRef.shareId is required');
    }
    const rawTargets = input.targets;
    const maxTargets = distributionMaxTargets();
    if (!Array.isArray(rawTargets) || rawTargets.length < 1) throw new DistributionPlanError('targets must contain at least one entry');
    if (rawTargets.length > maxTargets) {
        throw new DistributionPlanError(`targets must not contain more than ${maxTargets} entries`, 400, 'DISTRIBUTION_TARGET_LIMIT_EXCEEDED');
    }
    const targets = rawTargets.map((target, index) => {
        if (!target || (target.provider !== 'baidu' && target.provider !== 'quark')) throw new DistributionPlanError(`targets[${index}].provider is invalid`);
        if (target.transferMode !== 'REMOTE_COPY' && target.transferMode !== 'STAGED_TRANSFER') throw new DistributionPlanError(`targets[${index}].transferMode is invalid`);
        const storageAccountId = uuid(target.storageAccountId, `targets[${index}].storageAccountId`);
        const targetFolder = normalizeFolder(target.targetFolder, `targets[${index}].targetFolder`);
        if (target.transferMode === 'REMOTE_COPY' && sourceRef.provider !== target.provider) {
            throw new DistributionPlanError('REMOTE_COPY requires matching source and target providers');
        }
        return { provider: target.provider, storageAccountId, targetFolder, transferMode: target.transferMode };
    });
    const targetKeys = targets.map(target => `${target.provider}\0${target.storageAccountId}\0${target.targetFolder}`);
    if (new Set(targetKeys).size !== targetKeys.length) throw new DistributionPlanError('targets contain duplicates');
    return { candidateId, assetSetId, sourceRef, publishPolicy, idempotencyKey, targets };
}

interface NormalizedTarget {
    provider: PanProviderName;
    storageAccountId: string;
    targetFolder: string;
    transferMode: TransferMode;
}

interface TargetAccountRow {
    id: string;
    name: string;
    type: string;
    status: string | null;
    is_active: boolean | null;
    max_concurrent_targets: number | null;
}

/** PostgreSQL「列不存在」错误码：迁移未应用时必须明确失败，不得静默放行。 */
function isMissingColumn(error: unknown): boolean {
    return typeof error === 'object' && error !== null && (error as { code?: string }).code === '42703';
}

/**
 * 校验分发目标对应的存储账号（M7-S2 多账号 + P0-01 统一分发写入检查）。
 *
 * - 账号必须存在且类型与目标 provider 一致（沿用既有 `TARGET_ACCOUNT_MISMATCH` 语义）；
 * - 同一账号在同一个计划里承载的目标数不得超过 `storage_accounts.max_concurrent_targets`；
 * - **账号必须处于可接收新写入的状态**（P0-01）：暂停 / 排空 / 禁用的账号一律拒绝建计划，
 *   闸门判定与 worker 领取用的是同一份实现（`distributionAccountGate`）；
 * - 读不到账号行或列不存在时**明确失败**（`ACCOUNT_LIMIT_CONFIG_MISSING`），绝不静默放行。
 */
async function assertTargetAccounts(client: pg.PoolClient, targets: NormalizedTarget[]) {
    const accountIds = [...new Set(targets.map(target => target.storageAccountId))];
    let rows: TargetAccountRow[];
    try {
        const result = await client.query<TargetAccountRow>(
            `SELECT id, name, type, status, is_active, max_concurrent_targets FROM storage_accounts WHERE id = ANY($1::uuid[]) FOR SHARE`, [accountIds]);
        rows = result.rows;
    } catch (error) {
        if (isMissingColumn(error)) {
            throw new DistributionPlanError('storage account concurrency limit is not configured', 500, 'ACCOUNT_LIMIT_CONFIG_MISSING');
        }
        throw error;
    }
    const byId = new Map(rows.map(row => [String(row.id), row]));
    for (const target of targets) {
        const row = byId.get(target.storageAccountId);
        if (!row || row.type !== target.provider) {
            throw new DistributionPlanError(`${target.provider} storage account not found`, 409, 'TARGET_ACCOUNT_MISMATCH');
        }
        // P0-01：暂停 / 排空 / 禁用的账号不得接收新的分发写入，建计划阶段直接拒绝。
        const gate = distributionAccountGateOf(row);
        if (gate.code) {
            throw new DistributionPlanError(gate.detail ?? 'storage account cannot accept new distribution writes',
                409, gate.code);
        }
        // P0-02：配额不足（容量上限 / 当日转存上限用尽）同样不得建计划。
        // 判定事实来自 `storageAccountQuotaService`（单一真相源），读不到即不放行。
        try {
            await assertAccountWritable(client, target.storageAccountId);
        } catch (error) {
            const code = (error as { code?: string })?.code;
            const message = error instanceof Error ? error.message : 'storage account quota is exhausted';
            throw new DistributionPlanError(message, code === 'ACCOUNT_NOT_FOUND' ? 404 : 409,
                code ?? 'ACCOUNT_QUOTA_EXHAUSTED');
        }
    }
    const counts = new Map<string, number>();
    for (const target of targets) counts.set(target.storageAccountId, (counts.get(target.storageAccountId) ?? 0) + 1);
    for (const [accountId, count] of counts) {
        const limit = Number(byId.get(accountId)?.max_concurrent_targets);
        if (!Number.isSafeInteger(limit) || limit < 1) {
            throw new DistributionPlanError('storage account concurrency limit is not configured', 500, 'ACCOUNT_LIMIT_CONFIG_MISSING');
        }
        if (count > limit) {
            throw new DistributionPlanError(`storage account cannot carry more than ${limit} distribution targets`,
                409, 'ACCOUNT_TARGET_LIMIT_EXCEEDED');
        }
    }
}

async function getMatchingExistingPlan(client: pg.PoolClient, idempotencyKey: string, normalized: ReturnType<typeof normalizeInput>) {
    const existingResult = await client.query<PlanRow>(`SELECT * FROM resource_distribution_plans WHERE idempotency_key = $1 FOR UPDATE`, [idempotencyKey]);
    if (!existingResult.rowCount) return null;
    const existing = existingResult.rows[0];
    const existingTargets = await client.query<TargetRow>(`SELECT id, provider, storage_account_id, target_folder, transfer_mode, transfer_task_id, state
        FROM resource_distribution_targets WHERE plan_id = $1 ORDER BY created_at, id`, [existing.id]);
    const same = existing.candidate_id === normalized.candidateId && existing.asset_set_id === normalized.assetSetId
        && existing.publish_policy === normalized.publishPolicy
        && isDeepStrictEqual(existing.source_ref, normalized.sourceRef)
        && normalized.targets.length === existingTargets.rowCount
        && normalized.targets.every(target => existingTargets.rows.some(row => row.provider === target.provider
            && row.storage_account_id === target.storageAccountId && row.target_folder === target.targetFolder
            && row.transfer_mode === target.transferMode));
    if (!same) throw new DistributionPlanError('idempotencyKey has already been used with a different request', 409, 'IDEMPOTENCY_CONFLICT');
    return mapPlan(existing, existingTargets.rows, true);
}

function mapPlan(row: PlanRow, targets: TargetRow[], idempotent: boolean) {
    return {
        planId: row.id,
        candidateId: row.candidate_id,
        assetSetId: row.asset_set_id,
        state: row.state,
        publishPolicy: row.publish_policy,
        idempotent,
        targets: targets.map(target => ({
            targetId: target.id,
            provider: target.provider,
            storageAccountId: target.storage_account_id,
            targetFolder: target.target_folder,
            transferTaskId: target.transfer_task_id,
            state: target.state,
        })),
    };
}

export async function listResourceDistributionPlans(limit: unknown = '10', database: pg.Pool = pool) {
    if (typeof limit !== 'string' || !/^(?:[1-9]|[1-4][0-9]|50)$/.test(limit)) {
        throw new DistributionPlanError('limit must be between 1 and 50');
    }
    const result = await database.query(`WITH recent AS (
            SELECT id, candidate_id, asset_set_id, state, created_at FROM resource_distribution_plans
            ORDER BY created_at DESC, id DESC LIMIT $1
        )
        SELECT plan.id AS "planId", plan.candidate_id AS "candidateId", candidate.title, plan.state,
            assets.version AS "assetSetVersion", plan.created_at AS "createdAt",
            totals.ready AS "readyTargets", totals.total AS "totalTargets"
        FROM recent plan
        JOIN resource_candidates candidate ON candidate.id = plan.candidate_id
        JOIN resource_asset_sets assets ON assets.id = plan.asset_set_id
        CROSS JOIN LATERAL (
            SELECT count(*)::int AS total, count(*) FILTER (WHERE state = 'READY')::int AS ready
            FROM resource_distribution_targets WHERE plan_id = plan.id
        ) totals ORDER BY plan.created_at DESC, plan.id DESC`, [Number(limit)]);
    return result.rows;
}

export async function getResourceDistributionPlan(planId: string, database: pg.Pool = pool, managedIds: string[] = []) {
    const result = await database.query(`SELECT plan.id, plan.candidate_id, plan.asset_set_id, plan.state,
            plan.publish_policy, plan.created_at, plan.updated_at, assets.version, assets.kind, assets.manifest_version,
            assets.content_fingerprint, summary.file_count, summary.total_bytes,
            target.id AS target_id, target.provider, target.transfer_mode, target.transfer_task_id, target.storage_account_id,
            target.state AS target_state, target.stage, target.retry_count, target.last_error_code, target.verified_at,
            task.progress, task.completed_items, task.transferred_bytes,
            health.state AS share_state, health.last_checked_at
        FROM resource_distribution_plans plan
        JOIN resource_asset_sets assets ON assets.id = plan.asset_set_id
        CROSS JOIN LATERAL (
            SELECT count(*)::integer AS file_count, sum(size_bytes)::text AS total_bytes
            FROM resource_assets WHERE asset_set_id = assets.id
        ) summary
        LEFT JOIN resource_distribution_targets target ON target.plan_id = plan.id
        LEFT JOIN transfer_tasks task ON task.source_type = target.transfer_task_source_type AND task.id = target.transfer_task_id
        LEFT JOIN LATERAL (
            SELECT state, last_checked_at FROM resource_share_links WHERE target_id = target.id
            ORDER BY created_at DESC, id DESC LIMIT 1
        ) health ON true
        WHERE plan.id = $1 ORDER BY target.provider, target.id`, [uuid(planId, 'planId')]);
    const plan = result.rows[0];
    if (!plan) throw new DistributionPlanError('distribution plan does not exist', 404, 'PLAN_NOT_FOUND');
    return {
        planId: plan.id,
        candidateId: plan.candidate_id,
        assetSetId: plan.asset_set_id,
        assetSetVersion: plan.version,
        assetKind: plan.kind,
        manifestVersion: plan.manifest_version,
        contentFingerprint: plan.content_fingerprint,
        fileCount: plan.file_count,
        totalSizeBytes: plan.total_bytes,
        state: plan.state,
        publishPolicy: plan.publish_policy,
        createdAt: plan.created_at,
        updatedAt: plan.updated_at,
        targets: result.rows.filter(row => row.target_id).map(row => ({
            targetId: row.target_id,
            managed: managedIds.includes(row.storage_account_id),
            provider: row.provider,
            transferMode: row.transfer_mode,
            transferTaskId: row.transfer_task_id,
            state: row.target_state,
            stage: row.stage,
            progress: Number(row.progress),
            completedItems: row.completed_items,
            transferredBytes: row.transferred_bytes,
            retryCount: row.retry_count,
            retryable: row.target_state === 'FAILED_RETRYABLE',
            lastErrorCode: row.last_error_code == null || PUBLIC_ERROR_CODES.has(row.last_error_code) ? row.last_error_code : 'UNKNOWN_ERROR',
            verifiedAt: row.verified_at,
            shareHealth: row.share_state ? { state: row.share_state, lastCheckedAt: row.last_checked_at } : null,
        })),
    };
}

export async function createResourceDistributionPlan(input: CreateDistributionPlanInput, database: pg.Pool = pool) {
    const normalized = normalizeInput(input);
    const client = await database.connect();
    try {
        await client.query('BEGIN');
        const existing = await getMatchingExistingPlan(client, normalized.idempotencyKey, normalized);
        if (existing) {
            await client.query('COMMIT');
            return existing;
        }

        const candidate = await client.query(`SELECT status FROM resource_candidates WHERE id = $1 FOR SHARE`, [normalized.candidateId]);
        if (!candidate.rowCount) throw new DistributionPlanError('candidate does not exist', 404, 'CANDIDATE_NOT_FOUND');
        if (candidate.rows[0].status !== 'approved') throw new DistributionPlanError('candidate must be approved', 409, 'CANDIDATE_NOT_APPROVED');
        // P0-02：冻结的内容不得再新建分发计划（权威事实来自 resource_freeze_records）。
        try {
            await assertNotFrozen(client, await resolveCandidateFreezeScopes(client, normalized.candidateId));
        } catch (error) {
            if (error instanceof FreezeBlockedError) {
                throw new DistributionPlanError(error.message, 409, 'FROZEN_BLOCKED');
            }
            throw error;
        }
        const assetSet = await client.query<DistributionAssetSet>(`SELECT id, kind, status, is_current, manifest_version, content_fingerprint FROM resource_asset_sets
            WHERE id = $1 AND candidate_id = $2 FOR SHARE`, [normalized.assetSetId, normalized.candidateId]);
        if (!assetSet.rowCount) throw new DistributionPlanError('asset set does not belong to candidate', 404, 'ASSET_SET_NOT_FOUND');
        const assets = assetSet.rows[0];
        if (assets.status !== 'READY') throw new DistributionPlanError('asset set must be READY', 409, 'ASSET_SET_NOT_READY');
        if (!assets.is_current) throw new DistributionPlanError('asset set must be current', 409, 'ASSET_SET_NOT_CURRENT');
        // 未通过成品校验的 BRANDED 成品不得分发（总方案 §8.5）。
        await assertBrandedValidationPassed(normalized.assetSetId, client, '分发');
        const remoteCopy = normalized.targets.some(target => target.transferMode === 'REMOTE_COPY');
        if (remoteCopy) {
            if (assets.kind !== 'ORIGINAL') throw new DistributionPlanError('REMOTE_COPY is only allowed for ORIGINAL asset sets');
            if (!normalized.sourceRef.fileId) throw new DistributionPlanError('REMOTE_COPY requires sourceRef.fileId');
        }
        const asset = await readDistributionFiles(client, assets, remoteCopy);
        if (asset.error === 'UNSUPPORTED_ASSET_LAYOUT') {
            const message = remoteCopy ? 'REMOTE_COPY supports one root-level file only' : `Distribution requires 1 to ${maxDistributionFiles} files`;
            throw new DistributionPlanError(message, 409, asset.error);
        }
        if (asset.error) throw new DistributionPlanError('asset manifest is invalid', 409, asset.error);
        if (asset.files.some(file => !file.fileId) && normalized.targets.some(target => target.transferMode === 'STAGED_TRANSFER')) {
            throw new DistributionPlanError('STAGED_TRANSFER requires a matching local file for every asset', 409, 'LOCAL_FILE_REQUIRED');
        }
        await assertTargetAccounts(client, normalized.targets);

        const planResult = await client.query<PlanRow>(`INSERT INTO resource_distribution_plans
            (candidate_id, asset_set_id, asset_kind, source_ref, publish_policy, idempotency_key)
            VALUES ($1, $2, $3, $4::jsonb, $5, $6)
            ON CONFLICT (idempotency_key) DO NOTHING RETURNING *`,
        [normalized.candidateId, normalized.assetSetId, assets.kind, JSON.stringify(normalized.sourceRef), normalized.publishPolicy, normalized.idempotencyKey]);
        if (!planResult.rowCount) {
            const concurrent = await getMatchingExistingPlan(client, normalized.idempotencyKey, normalized);
            if (!concurrent) throw new DistributionPlanError('idempotencyKey was concurrently used; retry the request', 409);
            await client.query('COMMIT');
            return concurrent;
        }
        const plan = planResult.rows[0];
        const targetRows: TargetRow[] = [];
        for (const target of normalized.targets) {
            const taskId = `resource-distribution:${randomUUID()}`;
            await client.query(`INSERT INTO transfer_tasks (source_type, id, kind, title, status, stage, target_provider,
                    target_account_id, target_folder, total_items, total_bytes)
                VALUES ('resource_distribution', $1, 'resource_distribution', $2, 'pending', 'waiting', $3, $4, $5, $6, $7)`,
            [taskId, `Resource distribution ${plan.id}`, target.provider, target.storageAccountId, target.targetFolder,
                asset.files.length, asset.totalSizeBytes]);
            const inserted = await client.query<TargetRow>(`INSERT INTO resource_distribution_targets
                (plan_id, asset_kind, provider, storage_account_id, target_folder, transfer_mode, transfer_task_id,
                    file_count, total_size_bytes, content_fingerprint)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
                RETURNING id, provider, storage_account_id, target_folder, transfer_mode, transfer_task_id, state`,
            [plan.id, assets.kind, target.provider, target.storageAccountId, target.targetFolder, target.transferMode, taskId,
                asset.files.length, asset.totalSizeBytes, assets.content_fingerprint]);
            if (asset.files.length > 1) {
                await client.query(`INSERT INTO resource_distribution_files (target_id, asset_id)
                    SELECT $1, unnest($2::uuid[])`, [inserted.rows[0].id, asset.files.map(file => file.assetId)]);
            }
            targetRows.push(inserted.rows[0]);
        }
        await client.query('COMMIT');
        return mapPlan(plan, targetRows, false);
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally {
        client.release();
    }
}
