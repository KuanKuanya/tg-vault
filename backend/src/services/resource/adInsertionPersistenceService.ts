import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Pool, PoolClient } from 'pg';
import { pool } from '../../db/index.js';
import { invalidateStaleDistributionOutputs } from './distributionEligibility.js';
import { attachAssetSetToEdition, resolveEditionForCandidate } from './masterReadService.js';
import { buildManifest } from './manifestService.js';
import { planAdInsertion, type AdInsertionPlan, type InsertionAsset, type PlanAdInsertionInput } from './adInsertService.js';
import {
    BrandAssetError,
    planDisclaimerInsertion,
    renderDisclaimerTemplate,
    validateDisclaimerTemplatePlaceholders,
    type DisclaimerInsertionDecision,
    type RenderedDisclaimer,
} from './brandAssetService.js';
import { getDisclaimerSiteConfig } from './brandAssetPersistenceService.js';
import { validateBrandedAssetSet, type BrandedValidationAsset, type BrandedValidationItem } from './brandedValidationService.js';
import { materializeDisclaimer, readStoredTextFile } from './disclaimerFileService.js';
import {
    DEFAULT_VOLUME_KEY,
    assertWriteAllowed,
    commitReservation,
    getStorageConfig,
    releaseReservation,
    reserveStorage,
} from './storageGovernanceService.js';

/**
 * 通用植入计划（总方案 §8.4 / §8.5）。
 *
 * 复用既有 `resource_ad_insertion_plans` / `resource_ad_insertion_items` 与既有状态机
 * （WAITING_APPROVAL → APPROVED / STALE / CANCELLED），只做三处扩展：
 *
 * 1. `plan_kind` 三态：AD_INSERT（只插广告）/ DISCLAIMER_INSERT（只插免责声明）/ MIXED（两者都插）；
 * 2. `items.insert_role` 区分广告条目与免责声明条目——免责声明来自品牌资产，不来自既有资产行；
 * 3. 产出 BRANDED 成品后立即做成品校验，未通过校验的成品不得分发或发布。
 *
 * 存储闸门（总方案 §10.6）：规划前检查写入闸门，产出前预留卷空间，产出后提交预留，失败释放预留。
 */

export class AdInsertionPersistenceError extends Error {
    constructor(readonly statusCode: number, message: string, readonly code?: string) {
        super(message);
        this.name = 'AdInsertionPersistenceError';
    }
}

/** 植入计划种类（通用植入计划三态）。 */
export type InsertionPlanKind = 'AD_INSERT' | 'DISCLAIMER_INSERT' | 'MIXED';

const PLAN_KINDS: readonly InsertionPlanKind[] = ['AD_INSERT', 'DISCLAIMER_INSERT', 'MIXED'];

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

/** 计划结果快照：广告决策 + 免责声明决策。 */
interface InsertionResultSnapshot extends AdInsertionPlan {
    inputManifestFingerprint: string;
    adManifestFingerprint: string | null;
    planKind?: InsertionPlanKind;
    disclaimerDecisions?: DisclaimerInsertionDecision[];
    disclaimerSha256?: string;
    disclaimerSizeBytes?: number;
    brandAssetId?: string;
    brandAssetVersion?: number;
    /** 渲染时间戳：规划时冻结，确认时按同一时间戳重渲染，保证计划快照稳定可复现。 */
    disclaimerGeneratedAt?: string;
}

/** 免责声明上下文（规划阶段渲染一次，计划快照保存渲染哈希）。 */
interface PreparedDisclaimer {
    brandAssetId: string;
    brandAssetVersion: number;
    brandAssetSha256: string | null;
    rendered: RenderedDisclaimer;
    decisions: DisclaimerInsertionDecision[];
}

interface PreparePlanParams {
    candidateId: string;
    assetSetId: string;
    adAssetSetId: string | null;
    brandAssetId: string | null;
    planKind: InsertionPlanKind;
    policy: InsertionPolicy;
    confirming: boolean;
    /** 复现既有计划时使用的渲染时间戳（冻结在计划快照里）。 */
    disclaimerGeneratedAt?: string | null;
}

interface PreparedPlan {
    resultSnapshot: InsertionResultSnapshot;
    token: string;
    files: InsertionAsset[];
    adAssets: InsertionAsset[];
    disclaimer: PreparedDisclaimer | null;
}

/**
 * 读取启用的免责声明品牌资产并渲染。
 *
 * 约束（总方案 §8.4）：
 * - 品牌资产必须处于启用状态、角色为 DISCLAIMER、且在有效期内；
 * - 历史计划引用旧版本不被覆盖：渲染结果与版本号一起写进计划快照；
 * - 站点公开联系方式来自受限配置，配置缺失时明确失败，不用占位值渲染声明。
 */
async function prepareDisclaimer(
    client: PoolClient,
    candidateId: string,
    brandAssetId: string,
    now: Date,
    generatedAt?: string | null,
): Promise<PreparedDisclaimer> {
    const asset = await client.query<{
        id: string; version: number; role: string; content_template: string | null; sha256: string | null;
        enabled: boolean; effective_from: Date | null; effective_until: Date | null;
    }>(
        `SELECT id, version, role, content_template, sha256, enabled, effective_from, effective_until
         FROM resource_brand_assets WHERE id = $1 FOR SHARE`, [brandAssetId],
    );
    const row = asset.rows[0];
    if (!row) throw new AdInsertionPersistenceError(404, '免责声明品牌资产不存在', 'BRAND_ASSET_NOT_FOUND');
    if (row.role !== 'DISCLAIMER') throw new AdInsertionPersistenceError(409, '品牌资产角色不是免责声明', 'BRAND_ASSET_ROLE_INVALID');
    if (!row.enabled) throw new AdInsertionPersistenceError(409, '免责声明品牌资产未启用', 'BRAND_ASSET_NOT_ENABLED');
    if (row.effective_from && new Date(row.effective_from).getTime() > now.getTime()) {
        throw new AdInsertionPersistenceError(409, '免责声明品牌资产尚未生效', 'BRAND_ASSET_NOT_EFFECTIVE');
    }
    if (row.effective_until && new Date(row.effective_until).getTime() <= now.getTime()) {
        throw new AdInsertionPersistenceError(409, '免责声明品牌资产已失效', 'BRAND_ASSET_EXPIRED');
    }
    if (!row.content_template) throw new AdInsertionPersistenceError(409, '免责声明模板缺失', 'DISCLAIMER_TEMPLATE_REQUIRED');

    // 模板自身的占位符问题先于站点配置暴露，避免配置缺失掩盖真正的模板错误。
    try {
        validateDisclaimerTemplatePlaceholders(row.content_template);
    } catch (error) {
        if (error instanceof BrandAssetError) {
            throw new AdInsertionPersistenceError(409, error.message, error.code);
        }
        throw error;
    }

    const config = await getDisclaimerSiteConfig(client as unknown as Pool);
    if (!config) {
        throw new AdInsertionPersistenceError(409, '尚未配置免责声明站点信息，无法渲染声明', 'DISCLAIMER_CONFIG_MISSING');
    }
    const source = await client.query<{ source_kind: string | null }>(
        `SELECT s.kind AS source_kind FROM resource_candidates c
         JOIN resource_sources s ON s.id = c.source_id WHERE c.id = $1`, [candidateId],
    );

    let rendered: RenderedDisclaimer;
    try {
        rendered = renderDisclaimerTemplate(row.content_template, {
            siteName: config.siteName,
            contactChannel: config.contactChannel,
            sourceKinds: source.rows[0]?.source_kind ? [String(source.rows[0].source_kind)] : [],
            templateVersion: Number(row.version),
            generatedAt: generatedAt ?? now.toISOString(),
        });
    } catch (error) {
        if (error instanceof BrandAssetError) {
            throw new AdInsertionPersistenceError(409, error.message, error.code);
        }
        throw error;
    }
    return {
        brandAssetId: String(row.id),
        brandAssetVersion: Number(row.version),
        brandAssetSha256: row.sha256 ?? null,
        rendered,
        decisions: [],
    };
}

async function preparePlan(client: PoolClient, params: PreparePlanParams): Promise<PreparedPlan> {
    const { candidateId, assetSetId, adAssetSetId, brandAssetId, planKind, policy, confirming } = params;    const candidate = await client.query(
        `SELECT status FROM resource_candidates WHERE id = $1 ${confirming ? 'FOR UPDATE' : 'FOR SHARE'}`, [candidateId],
    );
    const setIds = [assetSetId, ...(adAssetSetId ? [adAssetSetId] : [])];
    const sets = await client.query(
        `SELECT id, candidate_id, kind, manifest_version, content_fingerprint, status, is_current
         FROM resource_asset_sets WHERE id = ANY($1::uuid[]) ORDER BY id ${confirming ? 'FOR UPDATE' : 'FOR SHARE'}`,
        [setIds],
    );
    if (sets.rows.length !== setIds.length || sets.rows.some(row => row.candidate_id !== candidateId || row.status !== 'READY')) {
        throw new AdInsertionPersistenceError(confirming ? 409 : 404, 'READY 候选资产集不存在');
    }
    const inputSet = sets.rows.find(row => row.id === assetSetId)!;
    const adSet = adAssetSetId ? sets.rows.find(row => row.id === adAssetSetId) : undefined;
    if (!inputSet.is_current || !['CLEANED', 'BRANDED'].includes(inputSet.kind)) {
        throw new AdInsertionPersistenceError(409, '植入必须基于当前已清洗或已处理资产集');
    }
    if (adSet && adSet.kind !== 'ORIGINAL') throw new AdInsertionPersistenceError(409, '广告素材必须来自原始登记资产集');
    if (candidate.rows[0]?.status !== 'approved') throw new AdInsertionPersistenceError(409, '候选尚未通过审核');

    const inputLoaded = await loadAssets(client, assetSetId);
    const adsLoaded = adSet ? await loadAssets(client, adSet.id) : null;
    if (inputLoaded.manifest.contentFingerprint !== inputSet.content_fingerprint
        || inputLoaded.manifest.manifestVersion !== inputSet.manifest_version) {
        throw new AdInsertionPersistenceError(409, '资产清单与已登记指纹不一致');
    }
    if (adsLoaded && adSet && (adsLoaded.manifest.contentFingerprint !== adSet.content_fingerprint
        || adsLoaded.manifest.manifestVersion !== adSet.manifest_version)) {
        throw new AdInsertionPersistenceError(409, '资产清单与已登记指纹不一致');
    }
    const adAssets = (adsLoaded?.assets ?? []).filter(asset => asset.role === 'AD_INSERT');
    if (adAssetSetId && !adAssets.length) throw new AdInsertionPersistenceError(409, '没有已登记的广告素材');

    const policySnapshot = {
        targetDirectory: policy.targetDirectory, maxDepth: policy.maxDepth, directoryKeywords: policy.directoryKeywords,
        selection: policy.selection, count: policy.count, conflictPolicy: policy.conflictPolicy,
    };

    // 广告决策：没有广告素材集时为空决策集。
    const adPlan: AdInsertionPlan = adAssetSetId
        ? planAdInsertion({ ...policySnapshot, files: inputLoaded.assets, adAssets, count: policy.count ?? undefined })
        : { additions: [], skipped: [], replacedAssetIds: [] };

    // 免责声明决策：基于品牌资产模板渲染，落点与广告目标目录一致。
    let disclaimer: PreparedDisclaimer | null = null;
    if (brandAssetId) {
        const prepared = await prepareDisclaimer(client, candidateId, brandAssetId, new Date(), params.disclaimerGeneratedAt);
        const decisions = planDisclaimerInsertion({
            files: inputLoaded.assets.map(asset => ({ relativePath: asset.relativePath })),
            targetDirectory: policy.targetDirectory,
            maxDepth: policy.maxDepth,
            directoryKeywords: policy.directoryKeywords,
            occupiedPaths: adPlan.additions.map(item => item.relativePath),
        });
        disclaimer = { ...prepared, decisions };
    }

    const baseSnapshot: InsertionResultSnapshot = {
        ...adPlan,
        inputManifestFingerprint: inputLoaded.manifest.contentFingerprint,
        adManifestFingerprint: adsLoaded?.manifest.contentFingerprint ?? null,
    };
    const resultSnapshot: InsertionResultSnapshot = disclaimer
        ? {
            ...baseSnapshot,
            planKind,
            disclaimerDecisions: disclaimer.decisions,
            disclaimerSha256: disclaimer.rendered.sha256,
            disclaimerSizeBytes: disclaimer.rendered.sizeBytes,
            disclaimerGeneratedAt: disclaimer.rendered.generatedAt,
            brandAssetId: disclaimer.brandAssetId,
            brandAssetVersion: disclaimer.brandAssetVersion,
        }
        : baseSnapshot;

    const tokenInput = {
        candidateId, assetSetId, adAssetSetId,
        inputManifest: inputLoaded.manifest.contentFingerprint,
        adManifest: adsLoaded?.manifest.contentFingerprint ?? null,
        policySnapshot,
        result: resultSnapshot,
    };
    // 广告植入计划保持既有版本令牌口径（历史计划不因 M4 扩展失效）；
    // 免责声明与混合计划把计划种类与品牌资产版本计入令牌。
    const token = planToken(disclaimer
        ? { ...tokenInput, planKind, brandAssetId: disclaimer.brandAssetId, brandAssetVersion: disclaimer.brandAssetVersion }
        : tokenInput);
    return { resultSnapshot, token, files: inputLoaded.assets, adAssets, disclaimer };
}

/** 计划条目行（写入与回读共用同一形状，保证逐项比对成立）。 */
interface DecisionRow {
    source_asset_set_id: string | null;
    source_asset_id: string | null;
    destination_path: string;
    action: 'INSERT' | 'SKIP' | 'REPLACE';
    replaced_asset_id: string | null;
    insert_role: 'AD' | 'DISCLAIMER';
    brand_asset_id: string | null;
    expected_sha256: string | null;
}

function decisionRows(
    plan: InsertionResultSnapshot,
    adAssetSetId: string | null,
    brandAssetId: string | null,
    renderedSha256: string | null,
): DecisionRow[] {
    const adRows: DecisionRow[] = [...plan.additions, ...plan.skipped].map(item => ({
        source_asset_set_id: adAssetSetId, source_asset_id: item.sourceAssetId,
        destination_path: item.relativePath, replaced_asset_id: item.replacedAssetId ?? null,
        action: item.conflictResult === 'SKIPPED' ? 'SKIP' : item.conflictResult === 'REPLACED' ? 'REPLACE' : 'INSERT',
        insert_role: 'AD', brand_asset_id: null, expected_sha256: null,
    }));
    const disclaimerRows: DecisionRow[] = (plan.disclaimerDecisions ?? []).map(decision => ({
        source_asset_set_id: null, source_asset_id: null,
        destination_path: decision.relativePath, replaced_asset_id: null,
        action: 'INSERT', insert_role: 'DISCLAIMER', brand_asset_id: brandAssetId, expected_sha256: renderedSha256,
    }));
    return [...adRows, ...disclaimerRows]
        .sort((left, right) => left.destination_path < right.destination_path ? -1 : left.destination_path > right.destination_path ? 1 : 0);
}

/** 解析并校验计划种类与素材引用的一致性。 */
function resolvePlanKind(input: { planKind?: unknown; adAssetSetId?: unknown; brandAssetId?: unknown }): {
    planKind: InsertionPlanKind; adAssetSetId: string | null; brandAssetId: string | null;
} {
    const planKind = (input.planKind === undefined || input.planKind === null ? 'AD_INSERT' : input.planKind) as InsertionPlanKind;
    if (!PLAN_KINDS.includes(planKind)) throw new AdInsertionPersistenceError(400, '植入计划种类无效', 'PLAN_KIND_INVALID');
    const adAssetSetId = input.adAssetSetId === undefined || input.adAssetSetId === null || input.adAssetSetId === ''
        ? null : validateUuid(input.adAssetSetId, '广告资产集 ID');
    const brandAssetId = input.brandAssetId === undefined || input.brandAssetId === null || input.brandAssetId === ''
        ? null : validateUuid(input.brandAssetId, '品牌资产 ID');
    if (planKind === 'AD_INSERT' && (!adAssetSetId || brandAssetId)) {
        throw new AdInsertionPersistenceError(400, '广告植入计划必须提供广告资产集且不得提供品牌资产', 'PLAN_KIND_MISMATCH');
    }
    if (planKind === 'DISCLAIMER_INSERT' && (adAssetSetId || !brandAssetId)) {
        throw new AdInsertionPersistenceError(400, '免责声明植入计划必须提供品牌资产且不得提供广告资产集', 'PLAN_KIND_MISMATCH');
    }
    if (planKind === 'MIXED' && (!adAssetSetId || !brandAssetId)) {
        throw new AdInsertionPersistenceError(400, '混合植入计划必须同时提供广告资产集与品牌资产', 'PLAN_KIND_MISMATCH');
    }
    return { planKind, adAssetSetId, brandAssetId };
}

export async function createPersistedAdInsertionPlan(input: {
    candidateId: unknown;
    assetSetId: unknown;
    adAssetSetId?: unknown;
    brandAssetId?: unknown;
    planKind?: unknown;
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
    const { planKind, adAssetSetId, brandAssetId } = resolvePlanKind(input);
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

    // 存储闸门：高水位暂停时不允许新的植入规划（总方案 §10.6）。
    const allowance = await assertWriteAllowed('processing', database);
    if (!allowance.allowed) {
        throw new AdInsertionPersistenceError(409, `存储处于${allowance.reason ?? '暂停'}状态，暂不允许植入规划`, allowance.code ?? 'STORAGE_WRITE_PAUSED');
    }

    const client = await database.connect();
    try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`ad-insertion:${idempotencyKey}`]);
        const prior = await client.query(
            `SELECT id, job_id, candidate_id, input_set_id, ad_asset_set_id, brand_asset_id, plan_kind,
                    plan_version_token, result_snapshot, state, policy_snapshot
             FROM resource_ad_insertion_plans WHERE idempotency_key = $1`, [idempotencyKey],
        );
        if (prior.rows[0]) {
            const row = prior.rows[0];
            if (row.candidate_id !== candidateId || row.input_set_id !== assetSetId || row.ad_asset_set_id !== adAssetSetId
                || row.brand_asset_id !== brandAssetId || row.plan_kind !== planKind
                || !isDeepStrictEqual(row.policy_snapshot, policySnapshot)) {
                throw new AdInsertionPersistenceError(409, 'Idempotency-Key 已用于不同的植入请求');
            }
            await client.query('COMMIT');
            return { insertionPlanId: row.id, processingTaskId: row.job_id, planVersion: row.plan_version_token, state: row.state,
                planKind: row.plan_kind, idempotent: true, policySnapshot, result: row.result_snapshot };
        }

        const { resultSnapshot, token, disclaimer } = await preparePlan(client, {
            candidateId, assetSetId, adAssetSetId, brandAssetId, planKind, policy: policySnapshot, confirming: false,
        });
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
            [transferTaskId, `植入 ${assetSetId}`, JSON.stringify({ assetSetId, adAssetSetId, brandAssetId, planKind, operation: 'ad_insertion_plan' })],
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
                 policy_snapshot, result_snapshot, plan_kind, brand_asset_id, brand_asset_version, brand_asset_sha256,
                 disclaimer_template_version, rendered_disclaimer_sha256, target_folder)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11::uuid, $12, $13, $14, $15, $16)`,
            [planId, candidateId, assetSetId, adAssetSetId, taskId, idempotencyKey, token,
                JSON.stringify(policySnapshot), JSON.stringify(resultSnapshot), planKind, brandAssetId,
                disclaimer?.brandAssetVersion ?? null, disclaimer?.brandAssetSha256 ?? null,
                disclaimer?.brandAssetVersion ?? null, disclaimer?.rendered.sha256 ?? null,
                policySnapshot.targetDirectory || null],
        );
        await client.query(
            `INSERT INTO resource_ad_insertion_items
                (plan_id, source_asset_set_id, source_asset_id, destination_path, action, replaced_asset_id,
                 insert_role, brand_asset_id, expected_sha256)
             SELECT $1, source_asset_set_id, source_asset_id, destination_path, action, replaced_asset_id,
                    insert_role, brand_asset_id, expected_sha256
             FROM jsonb_to_recordset($2::jsonb) AS plan_item(
                source_asset_set_id uuid, source_asset_id uuid, destination_path text, action text, replaced_asset_id uuid,
                insert_role text, brand_asset_id uuid, expected_sha256 text)`,
            [planId, JSON.stringify(decisionRows(resultSnapshot, adAssetSetId, brandAssetId, disclaimer?.rendered.sha256 ?? null))],
        );
        await client.query('COMMIT');
        return { insertionPlanId: planId, processingTaskId: taskId, state: 'WAITING_APPROVAL', planVersion: token,
            planKind, idempotent: false, policySnapshot, result: resultSnapshot };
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
        adAssetSetId: row.ad_asset_set_id, brandAssetId: row.brand_asset_id, brandAssetVersion: row.brand_asset_version,
        planKind: row.plan_kind, disclaimerTemplateVersion: row.disclaimer_template_version,
        renderedDisclaimerSha256: row.rendered_disclaimer_sha256,
        processingTaskId: row.job_id, planVersion: row.plan_version_token,
        policySnapshot: row.policy_snapshot, result: row.result_snapshot, state: row.state,
        validationState: row.validation_state, validationDetail: row.validation_detail, validatedAt: row.validated_at,
        outputAssetSetId: row.output_set_id, processingState: row.job_state, createdAt: row.created_at, updatedAt: row.updated_at };
}

export async function approvePersistedAdInsertionPlan(input: {
    planId: unknown; planVersion: unknown; confirmedReplacementAssetIds?: unknown;
}, database: Pool = pool) {
    const planId = validateUuid(input.planId, '广告植入计划 ID');
    if (typeof input.planVersion !== 'string') throw new AdInsertionPersistenceError(400, '计划版本无效');
    const client = await database.connect();
    let reservationId: string | null = null;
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
        const planKind = (row.plan_kind ?? 'AD_INSERT') as InsertionPlanKind;
        const response = { insertionPlanId: planId, processingTaskId: row.job_id, state: 'APPROVED', processingState: 'READY',
            planVersion: row.plan_version_token, policySnapshot: row.policy_snapshot, planKind };
        if (row.state === 'APPROVED' && row.job_state === 'READY' && row.output_set_id) {
            const output = await client.query(
                'SELECT version, validation_state, validation_summary FROM resource_asset_sets WHERE id = $1 FOR SHARE',
                [row.output_set_id],
            );
            const { manifest } = await loadAssets(client, row.output_set_id);
            await client.query('COMMIT');
            return { ...response, outputAssetSetId: row.output_set_id, outputVersion: output.rows[0].version,
                validationState: output.rows[0].validation_state,
                validationSummary: output.rows[0].validation_summary ?? {}, manifest, idempotent: true };
        }
        if (row.state !== 'WAITING_APPROVAL' || row.job_state !== 'WAITING_APPROVAL' || row.output_set_id
            || !isDeepStrictEqual(row.job_policy, row.policy_snapshot)) throw new AdInsertionPersistenceError(409, '计划不在待审核状态或策略已变更');
        const { token, resultSnapshot, files, adAssets, disclaimer } = await preparePlan(client, {
            candidateId: String(row.candidate_id), assetSetId: String(row.input_set_id),
            adAssetSetId: row.ad_asset_set_id, brandAssetId: row.brand_asset_id,
            planKind, policy: row.policy_snapshot, confirming: true,
            disclaimerGeneratedAt: (row.result_snapshot as InsertionResultSnapshot | null)?.disclaimerGeneratedAt ?? null,
        });
        if (token !== row.plan_version_token || !isDeepStrictEqual(resultSnapshot, row.result_snapshot)) {
            throw new AdInsertionPersistenceError(409, '植入快照已变化，请重新规划');
        }
        const decisions = await client.query(
            `SELECT source_asset_set_id, source_asset_id, destination_path, action, replaced_asset_id,
                    insert_role, brand_asset_id, expected_sha256
             FROM resource_ad_insertion_items WHERE plan_id = $1 FOR SHARE`, [planId],
        );
        decisions.rows.sort((left, right) => left.destination_path < right.destination_path ? -1 : left.destination_path > right.destination_path ? 1 : 0);
        if (!isDeepStrictEqual(decisions.rows, decisionRows(resultSnapshot, row.ad_asset_set_id, row.brand_asset_id, row.rendered_disclaimer_sha256))) {
            throw new AdInsertionPersistenceError(409, '植入明细与快照不一致');
        }
        const confirmed = input.confirmedReplacementAssetIds ?? [];
        if (!Array.isArray(confirmed) || !isDeepStrictEqual([...confirmed].sort(), resultSnapshot.replacedAssetIds)) {
            throw new AdInsertionPersistenceError(409, '必须逐项确认被替换的资产 ID');
        }
        const replaced = new Set(resultSnapshot.replacedAssetIds);
        const adsById = new Map(adAssets.map(asset => [asset.assetId, asset]));
        const adOutputs = [
            ...files.filter(asset => !replaced.has(asset.assetId)),
            ...resultSnapshot.additions.map(item => ({ ...adsById.get(item.sourceAssetId)!, relativePath: item.relativePath })),
        ];

        // 免责声明成品：渲染内容落到暂存存储区并建立 files 行（声明文件必须真实可读）。
        let disclaimerFile: { fileId: string; storedPath: string; sizeBytes: number; sha256: string } | null = null;
        if (disclaimer) {
            disclaimerFile = await materializeDisclaimer(client, {
                candidateId: String(row.candidate_id),
                content: disclaimer.rendered.content,
                sha256: disclaimer.rendered.sha256,
            });
        }

        // 存储预留：产出前预留卷空间，产出后提交，失败释放（总方案 §10.6）。
        const storageConfig = await getStorageConfig(DEFAULT_VOLUME_KEY, client);
        const inputBytes = files.reduce((total, asset) => total + asset.sizeBytes, 0);
        const outputBytes = adOutputs.reduce((total, asset) => total + asset.sizeBytes, 0) + (disclaimerFile?.sizeBytes ?? 0);
        const reservation = await reserveStorage({
            volumeKey: DEFAULT_VOLUME_KEY,
            ownerType: 'processing',
            ownerId: String(row.job_id),
            estimatedInputBytes: inputBytes,
            estimatedOutputBytes: Math.max(outputBytes, Math.max(0, storageConfig.perTaskReservationBytes - inputBytes)),
            idempotencyKey: `processing:ad-insertion:${planId}`,
        }, client);
        reservationId = reservation.id;

        const outputs = [
            ...adOutputs,
            ...(disclaimer
                ? disclaimer.decisions.map(decision => ({
                    relativePath: decision.relativePath,
                    sizeBytes: disclaimerFile!.sizeBytes,
                    sha256: disclaimerFile!.sha256,
                    role: 'DISCLAIMER' as const,
                }))
                : []),
        ];
        if (outputs.length > 2000) throw new AdInsertionPersistenceError(413, '同步植入暂限输出 2000 个文件');
        const manifest = buildManifest(outputs);
        const output = await client.query(
            `INSERT INTO resource_asset_sets (candidate_id, parent_set_id, kind, version, manifest_version, content_fingerprint)
             SELECT $1, $2, 'BRANDED', COALESCE(MAX(version), 0) + 1, $3, $4 FROM resource_asset_sets WHERE candidate_id = $1
             RETURNING id, version`, [row.candidate_id, row.input_set_id, manifest.manifestVersion, manifest.contentFingerprint],
        );
        const { id: outputAssetSetId, version: outputVersion } = output.rows[0];
        // 资产归属：成品集继承原资产集的发行版本，并推进 BRANDED 资产指针。
        const ownership = await resolveEditionForCandidate(client, String(row.candidate_id));
        if (ownership) {
            await attachAssetSetToEdition(client, { assetSetId: outputAssetSetId, editionId: ownership.editionId, kind: 'BRANDED' });
        }
        const inserted = await client.query(
            `INSERT INTO resource_assets (asset_set_id, file_id, relative_path, file_name, mime_type, size_bytes, sha256, role, source_ref)
             SELECT $1, source.file_id, dest.path, substring(dest.path FROM '[^/]+$'), source.mime_type, source.size_bytes,
                    source.sha256, source.role, source.source_ref
             FROM jsonb_to_recordset($2::jsonb) AS dest(id uuid, path text)
             JOIN resource_assets source ON source.id = dest.id`,
            [outputAssetSetId, JSON.stringify(adOutputs.map(asset => ({ id: asset.assetId, path: asset.relativePath })))],
        );
        if (inserted.rowCount !== adOutputs.length) throw new AdInsertionPersistenceError(409, '资产清单已变化');
        if (disclaimerFile && disclaimer) {
            await client.query(
                `INSERT INTO resource_assets (asset_set_id, file_id, relative_path, file_name, mime_type, size_bytes, sha256, role, source_ref)
                 SELECT $1, $2, dest.path, substring(dest.path FROM '[^/]+$'), 'text/plain; charset=utf-8', $3, $4, 'DISCLAIMER', $5::jsonb
                 FROM jsonb_to_recordset($6::jsonb) AS dest(path text)`,
                [outputAssetSetId, disclaimerFile.fileId, disclaimerFile.sizeBytes, disclaimerFile.sha256,
                    JSON.stringify({ brandAssetId: disclaimer.brandAssetId, brandAssetVersion: disclaimer.brandAssetVersion }),
                    JSON.stringify(disclaimer.decisions.map(decision => ({ path: decision.relativePath })))],
            );
        }
        await client.query('UPDATE resource_asset_sets SET is_current = false WHERE id = $1', [row.input_set_id]);
        await client.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [outputAssetSetId]);
        await invalidateStaleDistributionOutputs(client, row.candidate_id);
        await client.query(`UPDATE resource_processing_jobs SET state = 'READY', output_set_id = $2, updated_at = now() WHERE id = $1`,
            [row.job_id, outputAssetSetId]);
        await client.query(`UPDATE resource_ad_insertion_plans SET state = 'APPROVED', output_set_id = $2, updated_at = now() WHERE id = $1`,
            [planId, outputAssetSetId]);

        // 成品校验（总方案 §8.5）：未通过校验的 BRANDED 成品不得分发或发布。
        const validation = await validateBrandedOutput(client, {
            planId, outputAssetSetId, planKind, resultSnapshot, policy: row.policy_snapshot,
        });
        await client.query(
            `UPDATE resource_asset_sets SET validation_state = $2, validation_summary = $3::jsonb, validated_at = now() WHERE id = $1`,
            [outputAssetSetId, validation.state, JSON.stringify(validation.summary)],
        );
        await client.query(
            `UPDATE resource_ad_insertion_plans SET validation_state = $2, validation_detail = $3::jsonb, validated_at = now() WHERE id = $1`,
            [planId, validation.state, JSON.stringify({ summary: validation.summary, failures: validation.failures })],
        );

        const task = await client.query(
            `UPDATE transfer_tasks SET status = 'completed', stage = 'completed', progress = 100, finished_at = now(), updated_at = now(),
                total_items = $2, completed_items = $2, snapshot_version = snapshot_version + 1
             WHERE source_type = 'resource_processing' AND id = $1 AND status = 'pending' AND NOT cancel_requested AND lease_token IS NULL`,
            [row.transfer_task_id, resultSnapshot.additions.length + (resultSnapshot.disclaimerDecisions?.length ?? 0)],
        );
        if (!task.rowCount) throw new AdInsertionPersistenceError(409, '植入任务已取消或状态已变更');
        await commitReservation(reservation.id, client);
        reservationId = null;
        await client.query('COMMIT');
        return { ...response, outputAssetSetId, outputVersion, manifest, validationState: validation.state,
            validationSummary: validation.summary, idempotent: false };
    } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        if (reservationId) await releaseReservation(reservationId, database, { reason: 'insertion_failed' }).catch(() => undefined);
        if (error instanceof TypeError || error instanceof RangeError) throw new AdInsertionPersistenceError(409, '植入清单无效，请重新规划');
        throw error;
    } finally { client.release(); }
}

/**
 * BRANDED 成品校验（总方案 §8.5）。
 *
 * 校验对象是真实落库的成品清单与计划明细：路径存在性、指纹一致性、路径穿越、重复冲突、
 * 括号编码文件名、数量与位置策略、声明文件可读性与敏感凭据。
 */
async function validateBrandedOutput(
    client: PoolClient,
    params: {
        planId: string;
        outputAssetSetId: string;
        planKind: InsertionPlanKind;
        resultSnapshot: InsertionResultSnapshot;
        policy: InsertionPolicy;
    },
) {
    const items = await client.query<{
        destination_path: string; action: 'INSERT' | 'SKIP' | 'REPLACE'; insert_role: 'AD' | 'DISCLAIMER';
        expected_sha256: string | null; source_asset_id: string | null;
    }>(
        `SELECT destination_path, action, insert_role, expected_sha256, source_asset_id
         FROM resource_ad_insertion_items WHERE plan_id = $1 ORDER BY destination_path`, [params.planId],
    );
    const assets = await client.query<{
        relative_path: string; sha256: string | null; size_bytes: string | null; role: string;
    }>(
        `SELECT relative_path, sha256, size_bytes, role FROM resource_assets WHERE asset_set_id = $1 ORDER BY relative_path`,
        [params.outputAssetSetId],
    );
    const sourceIds = items.rows.map(row => row.source_asset_id).filter((id): id is string => Boolean(id));
    const sourceDigests = await client.query<{ id: string; sha256: string | null }>(
        `SELECT id, sha256 FROM resource_assets WHERE id = ANY($1::uuid[])`,
        [sourceIds],
    );
    const digestById = new Map(sourceDigests.rows.map(row => [String(row.id), row.sha256]));

    const disclaimerContents: Record<string, string> = {};
    for (const item of items.rows) {
        if (item.insert_role !== 'DISCLAIMER') continue;
        const asset = assets.rows.find(row => row.relative_path === item.destination_path);
        if (!asset) continue;
        const file = await client.query<{ path: string }>(
            `SELECT f.path FROM resource_assets a JOIN files f ON f.id = a.file_id
             WHERE a.asset_set_id = $1 AND a.relative_path = $2`, [params.outputAssetSetId, item.destination_path],
        );
        const storedPath = file.rows[0]?.path;
        if (!storedPath) continue;
        const content = await readStoredTextFile(storedPath);
        if (typeof content === 'string') disclaimerContents[item.destination_path] = content;
    }

    const validationItems: BrandedValidationItem[] = items.rows.map(item => ({
        destinationPath: item.destination_path,
        action: item.action,
        insertRole: item.insert_role,
        expectedSha256: item.insert_role === 'DISCLAIMER'
            ? item.expected_sha256
            : (item.source_asset_id ? digestById.get(item.source_asset_id) ?? null : null),
    }));
    const validationAssets: BrandedValidationAsset[] = assets.rows.map(row => ({
        relativePath: row.relative_path,
        sha256: row.sha256,
        sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes),
        role: row.role as BrandedValidationAsset['role'],
    }));
    const policy = params.policy;
    return validateBrandedAssetSet({
        planKind: params.planKind,
        items: validationItems,
        assets: validationAssets,
        policy: {
            targetDirectory: String(policy.targetDirectory ?? ''),
            maxDepth: Number(policy.maxDepth ?? 0),
            selection: policy.selection,
            expectedAdItems: (params.resultSnapshot.additions ?? []).filter(item => item.conflictResult !== 'SKIPPED').length,
            expectedDisclaimerItems: (params.resultSnapshot.disclaimerDecisions ?? []).length,
        },
        disclaimerContents,
    });
}
