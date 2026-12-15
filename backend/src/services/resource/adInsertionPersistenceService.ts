import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Pool, PoolClient } from 'pg';
import { pool } from '../../db/index.js';
import { invalidateStaleDistributionOutputs } from './distributionEligibility.js';
import { buildManifest } from './manifestService.js';
import { planAdInsertion, type AdInsertionPlan, type InsertionAsset, type PlanAdInsertionInput } from './adInsertService.js';

export class AdInsertionPersistenceError extends Error {
    constructor(readonly statusCode: number, message: string) {
        super(message);
        this.name = 'AdInsertionPersistenceError';
    }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const IDEMPOTENCY_PATTERN = /^[\x21-\x7e]{1,200}$/;

function validateUuid(value: unknown, field: string): string {
    if (typeof value !== 'string' || !UUID_PATTERN.test(value)) throw new AdInsertionPersistenceError(400, `${field} 无效`);
    return value.toLowerCase();
}

function validateIdempotencyKey(value: unknown): string {
    if (typeof value !== 'string' || !IDEMPOTENCY_PATTERN.test(value)) throw new AdInsertionPersistenceError(400, 'Idempotency-Key 无效');
    return value;
}

function asAsset(row: Record<string, unknown>): InsertionAsset {
    return {
        assetId: String(row.id),
        relativePath: String(row.relative_path),
        sizeBytes: Number(row.size_bytes),
        sha256: String(row.sha256),
        role: String(row.role) as InsertionAsset['role'],
    };
}

function planToken(input: unknown): string {
    return `sha256:${createHash('sha256').update(JSON.stringify(input)).digest('hex')}`;
}

async function loadAssets(database: Pick<PoolClient, 'query'>, setId: string) {
    const result = await database.query(
        `SELECT id, relative_path, size_bytes, sha256, role FROM resource_assets
         WHERE asset_set_id = $1 ORDER BY relative_path, id LIMIT 2001`, [setId],
    );
    if (result.rows.length > 2000) throw new AdInsertionPersistenceError(413, '同步植入暂限每个资产集 2000 个文件');
    const assets = result.rows.map(asAsset);
    const manifest = buildManifest(assets);
    return { assets, manifest };
}

type InsertionPolicy = Pick<PlanAdInsertionInput, 'targetDirectory' | 'maxDepth' | 'selection' | 'conflictPolicy'> & {
    count: number | null;
    directoryKeywords: string[];
};

async function preparePlan(client: PoolClient, candidateId: string, assetSetId: string, adAssetSetId: string,
    policy: InsertionPolicy, confirming: boolean) {
    const candidate = await client.query(
        `SELECT status FROM resource_candidates WHERE id = $1 ${confirming ? 'FOR UPDATE' : 'FOR SHARE'}`, [candidateId],
    );
    const sets = await client.query(
        `SELECT id, candidate_id, kind, manifest_version, content_fingerprint, status, is_current
         FROM resource_asset_sets WHERE id = ANY($1::uuid[]) ORDER BY id ${confirming ? 'FOR UPDATE' : 'FOR SHARE'}`,
        [[assetSetId, adAssetSetId]],
    );
    if (sets.rows.length !== 2 || sets.rows.some(row => row.candidate_id !== candidateId || row.status !== 'READY')) {
        throw new AdInsertionPersistenceError(confirming ? 409 : 404, 'READY 候选资产集不存在');
    }
    const inputSet = sets.rows.find(row => row.id === assetSetId)!;
    const adSet = sets.rows.find(row => row.id === adAssetSetId)!;
    if (!inputSet.is_current || !['CLEANED', 'BRANDED'].includes(inputSet.kind)) {
        throw new AdInsertionPersistenceError(409, '植入必须基于当前已清洗或已处理资产集');
    }
    if (adSet.kind !== 'ORIGINAL') throw new AdInsertionPersistenceError(409, '广告素材必须来自原始登记资产集');
    if (candidate.rows[0]?.status !== 'approved') throw new AdInsertionPersistenceError(409, '候选尚未通过审核');
    const inputLoaded = await loadAssets(client, assetSetId);
    const adsLoaded = await loadAssets(client, adAssetSetId);
    if (inputLoaded.manifest.contentFingerprint !== inputSet.content_fingerprint
        || adsLoaded.manifest.contentFingerprint !== adSet.content_fingerprint
        || inputLoaded.manifest.manifestVersion !== inputSet.manifest_version
        || adsLoaded.manifest.manifestVersion !== adSet.manifest_version) {
        throw new AdInsertionPersistenceError(409, '资产清单与已登记指纹不一致');
    }
    const adAssets = adsLoaded.assets.filter(asset => asset.role === 'AD_INSERT');
    if (!adAssets.length) throw new AdInsertionPersistenceError(409, '没有已登记的广告素材');
    const directories = new Set<string>([policy.targetDirectory]);
    const selectedCount = Math.min(adAssets.length, policy.count ?? adAssets.length);
    for (const file of inputLoaded.assets) {
        const segments = file.relativePath.slice(policy.targetDirectory ? policy.targetDirectory.length + 1 : 0).split('/');
        for (let depth = 1; depth < segments.length && depth <= policy.maxDepth; depth++) {
            directories.add(segments.slice(0, depth).join('/'));
            if (directories.size * selectedCount > 2000) throw new AdInsertionPersistenceError(413, '同步植入暂限 2000 条决策');
        }
    }
    const policySnapshot = {
        targetDirectory: policy.targetDirectory, maxDepth: policy.maxDepth, directoryKeywords: policy.directoryKeywords,
        selection: policy.selection, count: policy.count, conflictPolicy: policy.conflictPolicy,
    };
    const result = planAdInsertion({ ...policySnapshot, files: inputLoaded.assets, adAssets, count: policy.count ?? undefined });
    const resultSnapshot = { ...result, inputManifestFingerprint: inputLoaded.manifest.contentFingerprint,
        adManifestFingerprint: adsLoaded.manifest.contentFingerprint };
    const token = planToken({ candidateId, assetSetId, adAssetSetId, inputManifest: inputLoaded.manifest.contentFingerprint,
        adManifest: adsLoaded.manifest.contentFingerprint, policySnapshot, result: resultSnapshot });
    return { resultSnapshot, token, files: inputLoaded.assets, adAssets };
}

function decisionRows(plan: AdInsertionPlan, adAssetSetId: string) {
    return [...plan.additions, ...plan.skipped].map(item => ({
        source_asset_set_id: adAssetSetId, source_asset_id: item.sourceAssetId,
        destination_path: item.relativePath, replaced_asset_id: item.replacedAssetId ?? null,
        action: item.conflictResult === 'SKIPPED' ? 'SKIP' : item.conflictResult === 'REPLACED' ? 'REPLACE' : 'INSERT',
    })).sort((left, right) => left.destination_path < right.destination_path ? -1 : left.destination_path > right.destination_path ? 1 : 0);
}

export async function createPersistedAdInsertionPlan(input: {
    candidateId: unknown;
    assetSetId: unknown;
    adAssetSetId: unknown;
    idempotencyKey: unknown;
    targetDirectory: unknown;
    maxDepth: unknown;
    directoryKeywords?: unknown;
    selection: unknown;
    count?: unknown;
    conflictPolicy: unknown;
}, database: Pool = pool) {
    const candidateId = validateUuid(input.candidateId, '候选 ID');
    const assetSetId = validateUuid(input.assetSetId, '输入资产集 ID');
    const adAssetSetId = validateUuid(input.adAssetSetId, '广告资产集 ID');
    const idempotencyKey = validateIdempotencyKey(input.idempotencyKey);
    if (typeof input.targetDirectory !== 'string' || !Number.isSafeInteger(input.maxDepth)
        || !Array.isArray(input.directoryKeywords) && input.directoryKeywords !== undefined
        || (input.directoryKeywords !== undefined && (input.directoryKeywords.length > 100 || input.directoryKeywords.some(keyword => typeof keyword !== 'string')))
        || (input.selection !== 'ALL' && input.selection !== 'RANDOM')
        || (input.conflictPolicy !== 'SKIP' && input.conflictPolicy !== 'RENAME' && input.conflictPolicy !== 'REPLACE')
        || (input.count !== undefined && !Number.isSafeInteger(input.count))) {
        throw new AdInsertionPersistenceError(400, '广告植入规划参数无效');
    }

    const policySnapshot: InsertionPolicy = {
        targetDirectory: input.targetDirectory, maxDepth: input.maxDepth as number, directoryKeywords: input.directoryKeywords ?? [],
        selection: input.selection, count: (input.count as number | undefined) ?? null, conflictPolicy: input.conflictPolicy,
    };
    const client = await database.connect();
    try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`ad-insertion:${idempotencyKey}`]);
        const prior = await client.query(
            `SELECT id, job_id, candidate_id, input_set_id, ad_asset_set_id, plan_version_token, result_snapshot, state, policy_snapshot
             FROM resource_ad_insertion_plans WHERE idempotency_key = $1`, [idempotencyKey],
        );
        if (prior.rows[0]) {
            const row = prior.rows[0];
            if (row.candidate_id !== candidateId || row.input_set_id !== assetSetId || row.ad_asset_set_id !== adAssetSetId
                || !isDeepStrictEqual(row.policy_snapshot, policySnapshot)) {
                throw new AdInsertionPersistenceError(409, 'Idempotency-Key 已用于不同的植入请求');
            }
            await client.query('COMMIT');
            return { insertionPlanId: row.id, processingTaskId: row.job_id, planVersion: row.plan_version_token, state: row.state,
                idempotent: true, policySnapshot, result: row.result_snapshot };
        }

        const { resultSnapshot, token } = await preparePlan(client, candidateId, assetSetId, adAssetSetId, policySnapshot, false);
        const taskId = randomUUID();
        const transferTaskId = `resource-processing:${taskId}`;
        const policyId = randomUUID();
        await client.query(
            `INSERT INTO resource_processing_policies (id, candidate_id, insert_enabled, insert_rules)
             VALUES ($1, $2, true, $3::jsonb)`, [policyId, candidateId, JSON.stringify(policySnapshot)],
        );
        await client.query(
            `INSERT INTO transfer_tasks (source_type, id, kind, title, status, stage, payload)
             VALUES ('resource_processing', $1, 'resource_processing', $2, 'pending', 'waiting', $3::jsonb)`,
            [transferTaskId, `广告植入 ${assetSetId}`, JSON.stringify({ assetSetId, adAssetSetId, operation: 'ad_insertion_plan' })],
        );
        await client.query(
            `INSERT INTO resource_processing_jobs (id, candidate_id, input_set_id, policy_id, policy_snapshot,
                transfer_task_id, state)
             VALUES ($1, $2, $3, $4, $5::jsonb, $6, 'WAITING_APPROVAL')`,
            [taskId, candidateId, assetSetId, policyId, JSON.stringify(policySnapshot), transferTaskId],
        );
        const planId = randomUUID();
        await client.query(
            `INSERT INTO resource_ad_insertion_plans
                (id, candidate_id, input_set_id, ad_asset_set_id, job_id, idempotency_key, plan_version_token,
                 policy_snapshot, result_snapshot)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb)`,
            [planId, candidateId, assetSetId, adAssetSetId, taskId, idempotencyKey, token,
                JSON.stringify(policySnapshot), JSON.stringify(resultSnapshot)],
        );
        await client.query(
            `INSERT INTO resource_ad_insertion_items (plan_id, source_asset_set_id, source_asset_id, destination_path, action, replaced_asset_id)
             SELECT $1, source_asset_set_id, source_asset_id, destination_path, action, replaced_asset_id
             FROM jsonb_to_recordset($2::jsonb) AS plan_item(
                source_asset_set_id uuid, source_asset_id uuid, destination_path text, action text, replaced_asset_id uuid)`,
            [planId, JSON.stringify(decisionRows(resultSnapshot, adAssetSetId))],
        );
        await client.query('COMMIT');
        return { insertionPlanId: planId, processingTaskId: taskId, state: 'WAITING_APPROVAL', planVersion: token,
            idempotent: false, policySnapshot, result: resultSnapshot };
    } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        if (error instanceof AdInsertionPersistenceError) throw error;
        if (error instanceof TypeError || error instanceof RangeError) throw new AdInsertionPersistenceError(400, error.message);
        if ((error as { code?: string })?.code === '23505') throw new AdInsertionPersistenceError(409, '植入计划存在重复的目标路径');
        throw error;
    } finally { client.release(); }
}

export async function getPersistedAdInsertionPlan(planIdInput: unknown, database: Pool = pool) {
    const planId = validateUuid(planIdInput, '广告植入计划 ID');
    const result = await database.query(
        `SELECT p.*, j.output_set_id, j.state AS job_state FROM resource_ad_insertion_plans p
         JOIN resource_processing_jobs j ON j.id = p.job_id WHERE p.id = $1`, [planId],
    );
    const row = result.rows[0];
    if (!row) throw new AdInsertionPersistenceError(404, '广告植入计划不存在');
    return { insertionPlanId: row.id, candidateId: row.candidate_id, assetSetId: row.input_set_id,
        adAssetSetId: row.ad_asset_set_id, processingTaskId: row.job_id, planVersion: row.plan_version_token,
        policySnapshot: row.policy_snapshot, result: row.result_snapshot, state: row.state,
        outputAssetSetId: row.output_set_id, processingState: row.job_state, createdAt: row.created_at, updatedAt: row.updated_at };
}

export async function approvePersistedAdInsertionPlan(input: {
    planId: unknown; planVersion: unknown; confirmedReplacementAssetIds?: unknown;
}, database: Pool = pool) {
    const planId = validateUuid(input.planId, '广告植入计划 ID');
    if (typeof input.planVersion !== 'string') throw new AdInsertionPersistenceError(400, '计划版本无效');
    const client = await database.connect();
    try {
        await client.query('BEGIN');
        const result = await client.query(
            `SELECT p.*, j.state AS job_state, j.output_set_id, j.transfer_task_id, j.policy_snapshot AS job_policy
             FROM resource_ad_insertion_plans p
             JOIN resource_processing_jobs j ON j.id = p.job_id
             WHERE p.id = $1 FOR UPDATE OF p, j`, [planId],
        );
        const row = result.rows[0];
        if (!row) throw new AdInsertionPersistenceError(404, '广告植入计划不存在');
        if (input.planVersion !== row.plan_version_token) throw new AdInsertionPersistenceError(409, '植入计划已过期');
        const response = { insertionPlanId: planId, processingTaskId: row.job_id, state: 'APPROVED', processingState: 'READY',
            planVersion: row.plan_version_token, policySnapshot: row.policy_snapshot };
        if (row.state === 'APPROVED' && row.job_state === 'READY' && row.output_set_id) {
            const output = await client.query('SELECT version FROM resource_asset_sets WHERE id = $1 FOR SHARE', [row.output_set_id]);
            const { manifest } = await loadAssets(client, row.output_set_id);
            await client.query('COMMIT');
            return { ...response, outputAssetSetId: row.output_set_id, outputVersion: output.rows[0].version, manifest, idempotent: true };
        }
        if (row.state !== 'WAITING_APPROVAL' || row.job_state !== 'WAITING_APPROVAL' || row.output_set_id
            || !isDeepStrictEqual(row.job_policy, row.policy_snapshot)) throw new AdInsertionPersistenceError(409, '计划不在待审核状态或策略已变更');
        const { token, resultSnapshot, files, adAssets } = await preparePlan(client, row.candidate_id, row.input_set_id,
            row.ad_asset_set_id, row.policy_snapshot, true);
        if (token !== row.plan_version_token || !isDeepStrictEqual(resultSnapshot, row.result_snapshot)) {
            throw new AdInsertionPersistenceError(409, '植入快照已变化，请重新规划');
        }
        const decisions = await client.query(
            `SELECT source_asset_set_id, source_asset_id, destination_path, action, replaced_asset_id
             FROM resource_ad_insertion_items WHERE plan_id = $1 FOR SHARE`, [planId],
        );
        decisions.rows.sort((left, right) => left.destination_path < right.destination_path ? -1 : left.destination_path > right.destination_path ? 1 : 0);
        if (!isDeepStrictEqual(decisions.rows, decisionRows(resultSnapshot, row.ad_asset_set_id))) {
            throw new AdInsertionPersistenceError(409, '植入明细与快照不一致');
        }
        const confirmed = input.confirmedReplacementAssetIds ?? [];
        if (!Array.isArray(confirmed) || !isDeepStrictEqual([...confirmed].sort(), resultSnapshot.replacedAssetIds)) {
            throw new AdInsertionPersistenceError(409, '必须逐项确认被替换的资产 ID');
        }
        const replaced = new Set(resultSnapshot.replacedAssetIds);
        const adsById = new Map(adAssets.map(asset => [asset.assetId, asset]));
        const outputs = [
            ...files.filter(asset => !replaced.has(asset.assetId)),
            ...resultSnapshot.additions.map(item => ({ ...adsById.get(item.sourceAssetId)!, relativePath: item.relativePath })),
        ];
        if (outputs.length > 2000) throw new AdInsertionPersistenceError(413, '同步植入暂限输出 2000 个文件');
        const manifest = buildManifest(outputs);
        const output = await client.query(
            `INSERT INTO resource_asset_sets (candidate_id, parent_set_id, kind, version, manifest_version, content_fingerprint)
             SELECT $1, $2, 'BRANDED', COALESCE(MAX(version), 0) + 1, $3, $4 FROM resource_asset_sets WHERE candidate_id = $1
             RETURNING id, version`, [row.candidate_id, row.input_set_id, manifest.manifestVersion, manifest.contentFingerprint],
        );
        const { id: outputAssetSetId, version: outputVersion } = output.rows[0];
        const inserted = await client.query(
            `INSERT INTO resource_assets (asset_set_id, file_id, relative_path, file_name, mime_type, size_bytes, sha256, role, source_ref)
             SELECT $1, source.file_id, dest.path, substring(dest.path FROM '[^/]+$'), source.mime_type, source.size_bytes,
                    source.sha256, source.role, source.source_ref
             FROM jsonb_to_recordset($2::jsonb) AS dest(id uuid, path text)
             JOIN resource_assets source ON source.id = dest.id`,
            [outputAssetSetId, JSON.stringify(outputs.map(asset => ({ id: asset.assetId, path: asset.relativePath })))],
        );
        if (inserted.rowCount !== manifest.fileCount) throw new AdInsertionPersistenceError(409, '资产清单已变化');
        await client.query('UPDATE resource_asset_sets SET is_current = false WHERE id = $1', [row.input_set_id]);
        await client.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [outputAssetSetId]);
        await invalidateStaleDistributionOutputs(client, row.candidate_id);
        await client.query(`UPDATE resource_processing_jobs SET state = 'READY', output_set_id = $2, updated_at = now() WHERE id = $1`,
            [row.job_id, outputAssetSetId]);
        await client.query(`UPDATE resource_ad_insertion_plans SET state = 'APPROVED', updated_at = now() WHERE id = $1`, [planId]);
        const task = await client.query(
            `UPDATE transfer_tasks SET status = 'completed', stage = 'completed', progress = 100, finished_at = now(), updated_at = now(),
                total_items = $2, completed_items = $2, snapshot_version = snapshot_version + 1
             WHERE source_type = 'resource_processing' AND id = $1 AND status = 'pending' AND NOT cancel_requested AND lease_token IS NULL`,
            [row.transfer_task_id, resultSnapshot.additions.length],
        );
        if (!task.rowCount) throw new AdInsertionPersistenceError(409, '植入任务已取消或状态已变更');
        await client.query('COMMIT');
        return { ...response, outputAssetSetId, outputVersion, manifest, idempotent: false };
    } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        if (error instanceof TypeError || error instanceof RangeError) throw new AdInsertionPersistenceError(409, '植入清单无效，请重新规划');
        throw error;
    } finally { client.release(); }
}
