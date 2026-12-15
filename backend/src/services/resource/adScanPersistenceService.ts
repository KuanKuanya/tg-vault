import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { pool } from '../../db/index.js';
import {
    confirmAdScan,
    scanResourceAssets,
    type AdScanPolicy,
    type AdScanResult,
} from './adScanService.js';
import { invalidateStaleDistributionOutputs } from './distributionEligibility.js';
import { buildManifest } from './manifestService.js';

export class AdScanPersistenceError extends Error {
    constructor(readonly statusCode: number, message: string) {
        super(message);
        this.name = 'AdScanPersistenceError';
    }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function validateUuid(value: unknown, field: string): string {
    if (typeof value !== 'string' || !UUID_PATTERN.test(value)) throw new AdScanPersistenceError(400, `${field} 无效`);
    return value;
}

function asScanResult(value: unknown): AdScanResult {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AdScanPersistenceError(500, '扫描结果快照无效');
    return value as AdScanResult;
}

export async function createPersistedAdScan(input: { assetSetId: unknown; policySnapshot: AdScanPolicy }, database: Pool = pool) {
    const assetSetId = validateUuid(input.assetSetId, '资产集 ID');
    const client = await database.connect();
    try {
        await client.query('BEGIN');
        const setResult = await client.query(
            `SELECT s.id, s.candidate_id, s.kind, s.version FROM resource_candidates c
             JOIN resource_asset_sets s ON s.candidate_id = c.id
             WHERE s.id = $1 AND s.status = 'READY' AND s.is_current AND c.status = 'approved' FOR SHARE OF c, s`, [assetSetId],
        );
        if (!setResult.rows[0]) throw new AdScanPersistenceError(404, 'READY 资产集不存在');
        const assetSet = setResult.rows[0] as { id: string; candidate_id: string; kind: string; version: number };
        const assetResult = await client.query(
            `SELECT id, relative_path FROM resource_assets WHERE asset_set_id = $1 ORDER BY relative_path, id LIMIT 2001`, [assetSetId],
        );
        if (assetResult.rows.length > 2_000) throw new AdScanPersistenceError(413, '同步扫描暂限 2000 个文件，请拆分资产集');
        const scan = scanResourceAssets({
            assetSetId,
            assets: assetResult.rows.map(row => ({ assetId: String(row.id), relativePath: String(row.relative_path) })),
            policySnapshot: input.policySnapshot,
        });
        const jobId = randomUUID();
        const transferTaskId = `resource-processing:${jobId}`;
        const policyId = randomUUID();
        await client.query(
            `INSERT INTO resource_processing_policies (id, candidate_id, clean_enabled, clean_rules)
             VALUES ($1, $2, true, $3::jsonb)`,
            [policyId, assetSet.candidate_id, JSON.stringify(scan.policySnapshot)],
        );
        await client.query(
            `INSERT INTO transfer_tasks (source_type, id, kind, title, status, stage, payload)
             VALUES ('resource_processing', $1, 'resource_processing', $2, 'pending', 'waiting', $3::jsonb)`,
            [transferTaskId, `广告扫描 ${assetSetId}`, JSON.stringify({ assetSetId, operation: 'ad_scan' })],
        );
        await client.query(
            `INSERT INTO resource_processing_jobs
                (id, candidate_id, input_set_id, policy_id, policy_snapshot, transfer_task_id, state,
                 scan_version_token, scan_result_snapshot)
             VALUES ($1, $2, $3, $4, $5::jsonb, $6, 'WAITING_APPROVAL', $7, $8::jsonb)`,
            [jobId, assetSet.candidate_id, assetSetId, policyId, JSON.stringify(scan.policySnapshot), transferTaskId,
                scan.scanVersion, JSON.stringify(scan)],
        );
        const persistedItems = scan.items.map(item => ({
            asset_id: item.assetId,
            action: item.disposition === 'QUARANTINE' ? 'QUARANTINE' : 'KEEP',
            reason_code: item.reasonCode,
            rule_id: item.ruleId,
            status: item.disposition === 'QUARANTINE' ? 'PENDING' : 'SKIPPED',
        }));
        await client.query(
            `INSERT INTO resource_processing_items
                (job_id, input_set_id, input_asset_id, scan_version, action, reason_code, rule_id, status)
             SELECT $1, $2, asset_id, 1, action, reason_code, rule_id, status
             FROM jsonb_to_recordset($3::jsonb) AS scan_item(
                asset_id uuid, action text, reason_code text, rule_id text, status text)`,
            [jobId, assetSetId, JSON.stringify(persistedItems)],
        );
        await client.query('COMMIT');
        return { processingTaskId: jobId, assetSetKind: assetSet.kind, assetSetVersion: assetSet.version, ...scan };
    } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        if (error instanceof AdScanPersistenceError) throw error;
        if (error instanceof TypeError || error instanceof RangeError) throw new AdScanPersistenceError(400, error.message);
        if (error instanceof Error && !('code' in error)) throw new AdScanPersistenceError(400, error.message);
        throw error;
    } finally { client.release(); }
}

export async function getPersistedAdScan(taskIdInput: unknown, database: Pool = pool) {
    const taskId = validateUuid(taskIdInput, '处理任务 ID');
    const result = await database.query(
        `SELECT id, input_set_id, state, scan_version_token, scan_result_snapshot, created_at
         FROM resource_processing_jobs WHERE id = $1`, [taskId],
    );
    const row = result.rows[0];
    if (!row || !row.scan_result_snapshot) throw new AdScanPersistenceError(404, '扫描任务不存在');
    return {
        processingTaskId: row.id,
        assetSetId: row.input_set_id,
        state: row.state,
        scanVersion: row.scan_version_token,
        createdAt: row.created_at,
        scan: asScanResult(row.scan_result_snapshot),
    };
}

export async function confirmPersistedAdScan(input: {
    taskId: unknown;
    scanVersion: unknown;
    selectedAssetIds: unknown;
    action: unknown;
}, database: Pool = pool) {
    const taskId = validateUuid(input.taskId, '处理任务 ID');
    if (typeof input.scanVersion !== 'string' || !Array.isArray(input.selectedAssetIds) || typeof input.action !== 'string') {
        throw new AdScanPersistenceError(400, '确认参数无效');
    }
    if (input.selectedAssetIds.length > 20_000) throw new AdScanPersistenceError(400, '所选资产超出处理上限');
    const client = await database.connect();
    try {
        await client.query('BEGIN');
        const jobResult = await client.query(
            `SELECT j.*, s.status AS input_set_status, s.is_current, c.status AS candidate_status
             FROM resource_candidates c
             JOIN resource_processing_jobs j ON j.candidate_id = c.id
             JOIN resource_asset_sets s ON s.id = j.input_set_id
             WHERE j.id = $1 FOR UPDATE OF c, j, s`, [taskId],
        );
        const job = jobResult.rows[0];
        if (!job || !job.scan_result_snapshot) throw new AdScanPersistenceError(404, '扫描任务不存在');
        if (job.candidate_status !== 'approved') throw new AdScanPersistenceError(409, '候选不再处于已通过状态');
        if (job.state !== 'WAITING_APPROVAL') throw new AdScanPersistenceError(409, '扫描任务已确认或不在待审核状态');
        if (job.input_set_status !== 'READY') throw new AdScanPersistenceError(409, '输入资产集已不再 READY');
        if (!job.is_current) throw new AdScanPersistenceError(409, '资产集已更新，请重新扫描当前版本');
        if (input.scanVersion !== job.scan_version_token) throw new AdScanPersistenceError(409, '扫描结果已过期，请重新扫描');
        const storedScan = asScanResult(job.scan_result_snapshot);
        if (storedScan.scanVersion !== job.scan_version_token) throw new AdScanPersistenceError(409, '扫描快照与版本标记不一致');
        const liveAssets = await client.query(
            `SELECT id, relative_path FROM resource_assets WHERE asset_set_id = $1 ORDER BY relative_path, id`, [job.input_set_id],
        );
        const recomputed = scanResourceAssets({
            assetSetId: String(job.input_set_id),
            assets: liveAssets.rows.map(row => ({ assetId: String(row.id), relativePath: String(row.relative_path) })),
            policySnapshot: storedScan.policySnapshot,
        });
        if (recomputed.scanVersion !== job.scan_version_token) throw new AdScanPersistenceError(409, '扫描结果已过期，请重新扫描');
        const confirmation = confirmAdScan({
            scan: storedScan,
            currentScanVersion: recomputed.scanVersion,
            selectedAssetIds: input.selectedAssetIds as string[],
            action: input.action,
        });
        const selectedIds = new Set(confirmation.assetIds);
        const fullAssets = await client.query(
            `SELECT id, relative_path, size_bytes, sha256, role, file_id, file_name, mime_type, source_ref
             FROM resource_assets WHERE asset_set_id = $1 ORDER BY relative_path, id`, [job.input_set_id],
        );
        const outputRows = fullAssets.rows.filter(row => !selectedIds.has(String(row.id)));
        if (!outputRows.length) throw new AdScanPersistenceError(409, '隔离操作不能移除资产集中的所有文件');
        const manifest = buildManifest(outputRows.map(row => ({
            relativePath: String(row.relative_path), sizeBytes: Number(row.size_bytes), sha256: String(row.sha256),
            role: String(row.role) as 'FILE' | 'COVER' | 'AD_INSERT',
        })));
        const versionResult = await client.query(
            'SELECT COALESCE(MAX(version), 0)::int + 1 AS version FROM resource_asset_sets WHERE candidate_id = $1', [job.candidate_id],
        );
        const outputVersion = Number(versionResult.rows[0].version);
        const outputResult = await client.query(
            `INSERT INTO resource_asset_sets (candidate_id, parent_set_id, kind, version, manifest_version, content_fingerprint, status)
             VALUES ($1, $2, 'CLEANED', $3, $4, $5, 'BUILDING') RETURNING id`,
            [job.candidate_id, job.input_set_id, outputVersion, manifest.manifestVersion, manifest.contentFingerprint],
        );
        const outputSetId = String(outputResult.rows[0].id);
        const insertedAssets = await client.query(
            `INSERT INTO resource_assets
                (asset_set_id, file_id, relative_path, file_name, mime_type, size_bytes, sha256, role, source_ref)
             SELECT $1, file_id, relative_path, file_name, mime_type, size_bytes, sha256, role, source_ref
             FROM resource_assets WHERE asset_set_id = $2 AND NOT (id = ANY($3::uuid[]))
             ORDER BY relative_path, id`,
            [outputSetId, job.input_set_id, confirmation.assetIds],
        );
        if (insertedAssets.rowCount !== outputRows.length) throw new AdScanPersistenceError(409, '资产集在确认期间发生变化');
        await client.query('UPDATE resource_asset_sets SET status = $2 WHERE id = $1', [outputSetId, 'READY']);
        await client.query('UPDATE resource_asset_sets SET is_current = false WHERE candidate_id = $1 AND is_current', [job.candidate_id]);
        await client.query('UPDATE resource_asset_sets SET is_current = true WHERE id = $1', [outputSetId]);
        await invalidateStaleDistributionOutputs(client, job.candidate_id);
        await client.query(
            `UPDATE resource_processing_jobs SET output_set_id = $2, state = 'READY', updated_at = now() WHERE id = $1`,
            [taskId, outputSetId],
        );
        await client.query(
            `UPDATE resource_processing_items AS item SET
                output_set_id = CASE WHEN item.input_asset_id = ANY($2::uuid[]) THEN NULL ELSE $3 END,
                output_asset_id = CASE WHEN item.input_asset_id = ANY($2::uuid[]) THEN NULL ELSE output_asset.id END,
                action = CASE WHEN item.input_asset_id = ANY($2::uuid[]) THEN 'QUARANTINE' ELSE 'KEEP' END,
                status = 'SUCCEEDED'
             FROM resource_assets AS input_asset
             LEFT JOIN resource_assets AS output_asset
                ON output_asset.asset_set_id = $3 AND output_asset.relative_path = input_asset.relative_path
             WHERE item.job_id = $1 AND input_asset.id = item.input_asset_id`,
            [taskId, confirmation.assetIds, outputSetId],
        );
        await client.query(
            `UPDATE transfer_tasks SET status = 'completed', stage = 'completed', progress = 100, finished_at = now(), updated_at = now()
             WHERE source_type = 'resource_processing' AND id = $1`, [job.transfer_task_id],
        );
        await client.query('COMMIT');
        return { processingTaskId: taskId, inputAssetSetId: job.input_set_id, outputAssetSetId: outputSetId,
            outputVersion, quarantinedAssetIds: confirmation.assetIds, manifest };
    } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        if (error instanceof AdScanPersistenceError) throw error;
        if (error instanceof TypeError || error instanceof RangeError) throw new AdScanPersistenceError(400, error.message);
        if (error instanceof Error && !('code' in error)) throw new AdScanPersistenceError(400, error.message);
        throw error;
    } finally { client.release(); }
}
