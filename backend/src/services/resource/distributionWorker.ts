import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { transaction } from '../../db/transaction.js';
import { PanError, requireConfirmationId } from '../pan/panErrors.js';
import type { PanProvider, PanRequest, ResolvedShare, ShareReceipt, TransferMode } from '../pan/panProvider.js';
import { cancelPendingTargets, invalidateStaleDistributionOutputs, readDistributionFiles, type DistributionAssetSet } from './distributionEligibility.js';
import {
    DISTRIBUTION_ACCOUNT_WRITABLE_PREDICATE,
    readDistributionAccountGateByTarget,
    type DistributionAccountGate,
} from './distributionAccountGate.js';
import { findEffectiveFreezes, resolveCandidateFreezeScopes } from './freezeGate.js';
import { transitionTarget, type DistributionTarget } from './distributionStateMachine.js';
import {
    assertRouteAllowsWrite,
    computeEffectKey,
    confirmOperation,
    DistributionExecutionError,
    hasBlockingOperation,
    readRoute,
    type ExecutionAction,
    type ExecutionContext,
    type ExecutionRoute,
} from './distributionExecutionService.js';
import {
    buildDistributionExecutionContext,
    DEFAULT_SHARE_AUDIENCE,
    digestObjectRefs,
    DISTRIBUTION_SHARE_PURPOSE,
    joinTargetFolder,
    runExecutionPipeline,
    verifyExternalWrite,
    type VerificationExpectation,
} from './executionPipeline.js';
import {
    assertWriteAllowed,
    commitReservation,
    DEFAULT_VOLUME_KEY,
    getStorageConfig,
    releaseReservation,
    reserveStorage,
    StorageGovernanceError,
} from './storageGovernanceService.js';

export type DistributionProvider = Pick<PanProvider, 'name' | 'capabilities' | 'uploadFile' | 'getTransferStatus'
    | 'remoteTransfer' | 'verifyTarget' | 'checkShare' | 'createShare'>
    & Partial<Pick<PanProvider, 'listTargetFiles'>>;
type ReadFile = (fileId: string, offset: number, signal: AbortSignal) => AsyncIterable<Uint8Array>;
type Stage = 'TRANSFERRING' | 'VERIFYING' | 'CREATING_SHARE';
interface Work {
    id: string;
    plan_id: string;
    storage_account_id: string;
    transfer_task_id: string;
    transfer_operation_id: string;
    share_operation_id: string;
    provider_item_id: string | null;
    provider_task_id: string | null;
    file_count: number | null;
    total_size_bytes: string | null;
    content_fingerprint: string | null;
    completed_items: number;
    transferred_bytes: string;
    target_folder: string;
    transfer_mode: TransferMode;
    source_ref: ResolvedShare & { fileId?: string };
    state: DistributionTarget['state'];
    stage: Stage | 'TRANSFERRED' | null;
    retry_count: number;
    recovering: boolean;
    cancelled: boolean;
    provider: DistributionProvider['name'];
    candidate_source_id: string;
    candidate_id: string;
}

interface Result {
    state: DistributionTarget['state'];
    itemId?: string;
    taskId?: string;
    verifiedAt?: string;
    receipt?: ShareReceipt;
    error?: PanError;
}

interface FileCheckpoint {
    assetId: string;
    fileId: string | null;
    relativePath: string;
    sizeBytes: number;
    sha256: string;
    operationId: string;
    itemId: string | null;
}

interface Checkpoint {
    fileCount: number;
    totalBytes: number;
    file?: FileCheckpoint;
    verifiedIds: string[];
}

async function lockEligibleAsset(client: PoolClient, targetId: string, provider: DistributionProvider['name']) {
    const { rows } = await client.query<DistributionAssetSet & { candidate_id: string; candidate_status: string }>(`
        SELECT aset.id, aset.kind, aset.status, aset.is_current, aset.manifest_version, aset.content_fingerprint,
            candidate.id AS candidate_id, candidate.status AS candidate_status
        FROM resource_distribution_targets target
        JOIN resource_distribution_plans plan ON plan.id = target.plan_id
        JOIN resource_candidates candidate ON candidate.id = plan.candidate_id
        JOIN resource_asset_sets aset ON aset.id = plan.asset_set_id
        WHERE target.id = $1 AND target.provider = $2 AND plan.state IN ('QUEUED','RUNNING','PARTIAL_READY')
        FOR SHARE OF candidate, aset`, [targetId, provider]);
    const asset = rows[0];
    if (!asset) return null;
    if (asset.candidate_status !== 'approved' || asset.status !== 'READY' || !asset.is_current) {
        await invalidateStaleDistributionOutputs(client, asset.candidate_id);
        return null;
    }
    return asset;
}

export async function updatePlanState(client: PoolClient, planId: string) {
    await client.query(`UPDATE resource_distribution_plans SET state = (
        SELECT CASE WHEN bool_and(state = 'READY') THEN 'READY_FOR_REVIEW'
            WHEN bool_or(state = 'READY') THEN 'PARTIAL_READY'
            WHEN bool_and(state IN ('FAILED_FINAL','BROKEN')) THEN 'FAILED' ELSE 'RUNNING' END
        FROM resource_distribution_targets WHERE plan_id = $1), updated_at = now()
        WHERE id = $1 AND state NOT IN ('CANCELLED','PAUSED')`, [planId]);
}

async function cancelTask(client: PoolClient, work: Work) {
    await cancelPendingTargets(client, work.plan_id, 'TASK_CANCELLED', work.id);
    await updatePlanState(client, work.plan_id);
}

const eligible = `FROM resource_distribution_targets target
    JOIN transfer_tasks task ON (task.source_type, task.id) = (target.transfer_task_source_type, target.transfer_task_id)
    JOIN resource_distribution_plans plan ON plan.id = target.plan_id
    JOIN resource_candidates candidate ON candidate.id = plan.candidate_id
    JOIN storage_accounts account ON account.id = target.storage_account_id AND account.type = target.provider
    WHERE target.id = $1 AND plan.state IN ('QUEUED','RUNNING','PARTIAL_READY')
      AND task.status IN ('pending','running','failed','cancelled')
      AND ${DISTRIBUTION_ACCOUNT_WRITABLE_PREDICATE}`;

async function readCheckpoint(client: PoolClient, work: Work, asset: DistributionAssetSet, stage: Stage): Promise<Checkpoint | null> {
    const fileCount = work.file_count ?? 1;
    if (fileCount === 1) {
        const manifest = await readDistributionFiles(client, asset, work.transfer_mode === 'REMOTE_COPY');
        if (manifest.error || manifest.files.length !== 1) return null;
        return {
            fileCount, totalBytes: manifest.totalSizeBytes,
            file: { ...manifest.files[0], operationId: work.transfer_operation_id, itemId: work.provider_item_id },
            verifiedIds: work.provider_item_id ? [work.provider_item_id] : [],
        };
    }
    if (fileCount < 2 || work.transfer_mode !== 'STAGED_TRANSFER' || work.content_fingerprint !== asset.content_fingerprint
        || work.total_size_bytes === null) return null;
    const totalBytes = Number(work.total_size_bytes);
    if (stage === 'CREATING_SHARE') {
        const { rows } = await client.query<{ provider_item_id: string }>(`SELECT checkpoint.provider_item_id
            FROM resource_distribution_files checkpoint JOIN resource_assets asset ON asset.id = checkpoint.asset_id
            WHERE checkpoint.target_id = $1 AND asset.asset_set_id = $2 AND checkpoint.verified_at IS NOT NULL
            ORDER BY checkpoint.asset_id`, [work.id, asset.id]);
        if (rows.length !== fileCount) return null;
        return { fileCount, totalBytes, verifiedIds: rows.map(row => row.provider_item_id) };
    }
    const { rows: [file] } = await client.query<FileCheckpoint>(`SELECT checkpoint.asset_id AS "assetId",
        checkpoint.transfer_operation_id AS "operationId", checkpoint.provider_item_id AS "itemId",
        indexed.id AS "fileId", asset.relative_path AS "relativePath", asset.size_bytes::float8 AS "sizeBytes", asset.sha256
        FROM resource_distribution_files checkpoint JOIN resource_assets asset ON asset.id = checkpoint.asset_id
        LEFT JOIN files indexed ON indexed.id = asset.file_id AND indexed.storage_account_id IS NULL AND indexed.size = asset.size_bytes
        WHERE checkpoint.target_id = $1 AND asset.asset_set_id = $2 AND checkpoint.verified_at IS NULL
        ORDER BY checkpoint.asset_id LIMIT 1`, [work.id, asset.id]);
    if (!file || (stage === 'TRANSFERRING' && file.itemId)) return null;
    return { fileCount, totalBytes, file, verifiedIds: [] };
}

async function claim(database: Pool, targetId: string, provider: DistributionProvider) {
    return transaction(database, async client => {
        const asset = await lockEligibleAsset(client, targetId, provider.name);
        if (!asset) return null;
        const { rows } = await client.query<Work>(`SELECT target.*, plan.source_ref, task.completed_items, task.transferred_bytes,
            task.lease_token IS NOT NULL AS recovering, task.cancel_requested OR task.status = 'cancelled' AS cancelled,
            candidate.source_id AS candidate_source_id, candidate.id AS candidate_id
            ${eligible} AND target.provider = $2 AND target.state NOT IN ('READY','BROKEN','FAILED_FINAL')
              AND (task.cancel_requested OR task.status = 'cancelled' OR task.lease_token IS NULL OR task.lease_expires_at <= clock_timestamp())
            FOR UPDATE OF plan, target, task`, [targetId, provider.name]);
        const work = rows[0];
        if (!work) return null;
        if (work.cancelled) {
            await cancelTask(client, work);
            return null;
        }
        const current = work.stage ?? work.state;
        const stage: Stage = current === 'TRANSFERRED' || current === 'VERIFYING' ? 'VERIFYING' :
            current === 'CREATING_SHARE' ? 'CREATING_SHARE' : 'TRANSFERRING';
        const checkpoint = await readCheckpoint(client, work, asset, stage);
        const lease = await client.query(`UPDATE transfer_tasks SET execution_generation = execution_generation + 1,
            lease_token = gen_random_uuid(), lease_expires_at = clock_timestamp() + interval '60 seconds',
            status = 'running', stage = $2, started_at = coalesce(started_at, now()), updated_at = now()
            WHERE source_type = 'resource_distribution' AND id = $1 RETURNING lease_token, execution_generation`,
        [work.transfer_task_id, stage.toLowerCase()]);
        await client.query(`UPDATE resource_distribution_targets SET state = $2, stage = $2, updated_at = now() WHERE id = $1`,
            [targetId, stage]);
        await client.query(`UPDATE resource_distribution_plans SET state = 'RUNNING', updated_at = now()
            WHERE id = $1 AND state = 'QUEUED'`, [work.plan_id]);
        return { ...work, stage, checkpoint, content_fingerprint: asset.content_fingerprint,
            token: String(lease.rows[0].lease_token), generation: String(lease.rows[0].execution_generation) };
    });
}

type Claim = NonNullable<Awaited<ReturnType<typeof claim>>>;

/** 预留结果：成功给出预留 ID，失败给出可写入错误码的原因。 */
type ReservationOutcome = { ok: true; id: string } | { ok: false; code: string };

/**
 * 记录存储侧暂停原因。
 *
 * 只标注没有在跑的任务（有活跃租约的任务由它的执行者负责），错误码写明是存储高水位，
 * 不能伪装成远端失败（远端失败会触发重试与对账，存储暂停只应等待）。
 */
async function recordStoragePause(database: Pool, targetId: string, code: string) {
    await database.query(`UPDATE transfer_tasks SET error = $2, retryable = true, updated_at = now()
        WHERE source_type = 'resource_distribution'
          AND id = (SELECT transfer_task_id FROM resource_distribution_targets WHERE id = $1)
          AND (lease_token IS NULL OR lease_expires_at <= clock_timestamp())`,
    [targetId, code]);
    await database.query(`UPDATE resource_distribution_targets SET last_error_code = $2, last_error = $2, updated_at = now()
        WHERE id = $1 AND state NOT IN ('READY', 'BROKEN', 'FAILED_FINAL')`,
    [targetId, code]);
}

/**
 * 记录写入阻断原因（P0-01 账号闸门 / P0-02 冻结闸门共用）。
 *
 * 只标注没有在跑的任务（有活跃租约的任务由它的执行者负责），错误码写明阻断来源，
 * 不能伪装成远端失败（远端失败会触发重试与对账，闸门阻断只应等待）。
 */
async function recordWriteBlocked(database: Pool, targetId: string, code: string) {
    await database.query(`UPDATE transfer_tasks SET error = $2, retryable = true, updated_at = now()
        WHERE source_type = 'resource_distribution'
          AND id = (SELECT transfer_task_id FROM resource_distribution_targets WHERE id = $1)
          AND (lease_token IS NULL OR lease_expires_at <= clock_timestamp())`,
    [targetId, code]);
    await database.query(`UPDATE resource_distribution_targets SET last_error_code = $2, last_error = $2, updated_at = now()
        WHERE id = $1 AND state NOT IN ('READY','BROKEN','FAILED_FINAL')`,
    [targetId, code]);
}

/** 账号侧写入阻断（暂停 / 排空 / 禁用）。 */
async function recordAccountWriteBlocked(database: Pool, targetId: string, gate: DistributionAccountGate) {
    await recordWriteBlocked(database, targetId, gate.code ?? 'ACCOUNT_DISABLED');
}

/**
 * 按分发目标读取候选标识：冻结范围解析（候选 + 主档 + 版本）以候选为入口。
 *
 * 目标不存在或没有候选时返回 null——没有候选就没有冻结范围可查，不当成被冻结。
 */
async function readCandidateIdByTarget(database: Pool, targetId: string): Promise<string | null> {
    const result = await database.query<{ candidate_id: string | null }>(
        `SELECT plan.candidate_id
           FROM resource_distribution_targets target
           JOIN resource_distribution_plans plan ON plan.id = target.plan_id
          WHERE target.id = $1`, [targetId]);
    const candidateId = result.rows[0]?.candidate_id;
    return candidateId ? String(candidateId) : null;
}

/**
 * 领取之后立刻预留卷空间（总方案 §10.6「任务预留」）。
 *
 * - 幂等键 `distribution:<目标 id>`：**不含执行代数**——同一目标的反复调度只占一次空间，
 *   冻结任务被反复领取也不会让有效预留单调增长（P1-01）；
 * - 单任务预留额度是策略下限：估算不足时把差额计入最坏输出，保证预留不低于配置额度；
 * - 预留失败不发起远端写入，由调用方撤销领取。
 */
async function reserveDistributionStorage(database: Pool, work: Claim): Promise<ReservationOutcome> {
    const config = await getStorageConfig(DEFAULT_VOLUME_KEY, database);
    const fileBytes = Math.max(0, Math.trunc(Number(work.checkpoint?.file?.sizeBytes ?? work.total_size_bytes ?? 0) || 0));
    const estimatedInputBytes = fileBytes;
    const estimatedOutputBytes = Math.max(fileBytes, Math.max(0, config.perTaskReservationBytes - fileBytes));
    try {
        const reservation = await reserveStorage({
            volumeKey: DEFAULT_VOLUME_KEY,
            ownerType: 'distribution',
            ownerId: work.id,
            estimatedInputBytes,
            estimatedOutputBytes,
            idempotencyKey: `distribution:${work.id}`,
        }, database);
        return { ok: true, id: reservation.id };
    } catch (error) {
        return { ok: false, code: error instanceof StorageGovernanceError ? error.code : 'STORAGE_RESERVATION_FAILED' };
    }
}

/** 预留失败：撤销领取，任务回到等待队列，错误码写明是存储侧原因。 */
async function releaseClaimedWork(database: Pool, work: Claim, code: string) {
    await database.query(`UPDATE transfer_tasks SET status = 'pending', stage = 'waiting', error = $2, retryable = true,
        lease_token = NULL, lease_expires_at = NULL, updated_at = now()
        WHERE source_type = 'resource_distribution' AND id = $1`,
    [work.transfer_task_id, code]);
    // 目标状态回到领取前的样子：续传进度由清单检查点决定，不靠这里的阶段字段。
    await database.query(`UPDATE resource_distribution_targets SET state = $2, stage = $3,
        last_error_code = $4, last_error = $4, updated_at = now() WHERE id = $1`,
    [work.id, work.state, work.stage, code]);
}

/** 分发链路的执行者（共用操作的所有者）。 */
const EXECUTION_OWNER = 'distribution';
/** 分发链路的执行身份（服务端事实）。 */
const EXECUTION_ACTOR = { identity: 'service:distribution-worker', role: 'operator' } as const;

/** 读取来源与动作的执行路由：未接管的来源仍走旧路径（网盘契约 §4.2 的接管模型）。 */
async function readExecutionRoute(database: Pool, work: Claim, action: ExecutionAction): Promise<ExecutionRoute | null> {
    return readRoute(database, { sourceType: 'resource_source', sourceId: work.candidate_source_id, action });
}

/** 授权判定输入：候选、来源修订、交付选择、资产集、策略修订与门禁全部来自服务端事实。 */
async function buildWorkerContext(database: Pool, work: Claim, targetPath: string): Promise<ExecutionContext> {
    return buildDistributionExecutionContext({
        db: database,
        targetId: work.id,
        accountId: work.storage_account_id,
        provider: work.provider,
        targetPath,
        actor: EXECUTION_ACTOR,
    });
}

/** 独立核验所需的只读能力；缺少目录回读能力时不得确认远端写入。 */
function requireReadOnlyProvider(provider: DistributionProvider, requestId: string) {
    if (!provider.listTargetFiles) throw new PanError('PROVIDER_UNAVAILABLE', requestId);
    return provider as DistributionProvider & { listTargetFiles: NonNullable<DistributionProvider['listTargetFiles']> };
}

/** 复制写入的效果键：提供方 + 账号 UUID + 规范化目标路径。 */
function copyEffectKey(work: Claim, targetPath: string) {
    return computeEffectKey({
        kind: 'copy',
        provider: work.provider,
        accountId: work.storage_account_id,
        targetPath,
    });
}

/** 分享写入的效果键：提供方 + 账号 + 已核验对象 + 分享用途。 */
function shareEffectKey(work: Claim, itemIds: readonly string[]) {
    return computeEffectKey({
        kind: 'share',
        provider: work.provider,
        accountId: work.storage_account_id,
        objectRef: digestObjectRefs(itemIds),
        sharePurpose: DISTRIBUTION_SHARE_PURPOSE,
    });
}

/**
 * 写入前的阻塞检查（网盘契约 §3 末段）。
 *
 * 同一效果键上存在未决操作（`reserved/sending/unknown/reconciling`）时不得发起新的远端写入；
 * 调度、重排与手工重试都经过这一个入口。
 */
async function assertNotBlocked(database: Pool, effectKey: string, requestId: string): Promise<void> {
    const blocking = await hasBlockingOperation(database, { effectKey });
    if (blocking) throw new PanError('UNKNOWN_REMOTE_STATE', requestId);
}

/** 授权判定与台账错误映射：明确拒绝为终态，临时等待可重试，冲突维持阻塞。 */
function mapExecutionError(error: unknown, requestId: string): PanError {
    if (error instanceof PanError) return error;
    if (error instanceof DistributionExecutionError) {
        if (error.code === 'EXECUTION_DENIED') return new PanError('ACCESS_DENIED', requestId);
        if (error.code === 'EXECUTION_WAIT') return new PanError('RATE_LIMITED', requestId);
        if (error.code === 'OPERATION_CONFLICT') return new PanError('UNKNOWN_REMOTE_STATE', requestId);
        if (error.code === 'EXECUTION_ROUTE_CHANGED' || error.code === 'EXECUTION_ROUTE_NOT_MANAGED') {
            return new PanError('CONFLICT', requestId);
        }
        return new PanError('UNKNOWN_REMOTE_STATE', requestId);
    }
    return new PanError('UNKNOWN_REMOTE_STATE', requestId);
}

/** 分享核验的期望清单：目标目录下的每个文件都按清单回读（网盘契约 §3.5）。 */
async function shareExpectations(database: Pool, work: Claim, verifiedIds: readonly string[]): Promise<VerificationExpectation[]> {
    const { rows } = await database.query<{
        relative_path: string; size_bytes: string; sha256: string; provider_item_id: string | null;
    }>(`SELECT asset.relative_path, asset.size_bytes, asset.sha256, checkpoint.provider_item_id
        FROM resource_distribution_targets target
        JOIN resource_distribution_plans plan ON plan.id = target.plan_id
        JOIN resource_assets asset ON asset.asset_set_id = plan.asset_set_id
        LEFT JOIN resource_distribution_files checkpoint
          ON checkpoint.asset_id = asset.id AND checkpoint.target_id = target.id AND checkpoint.verified_at IS NOT NULL
        WHERE target.id = $1 ORDER BY asset.relative_path`, [work.id]);
    return rows.map((row, index) => {
        const relativePath = row.relative_path.normalize('NFC');
        return {
            name: relativePath.split('/').pop()!,
            sizeBytes: Number(row.size_bytes),
            sha256: row.sha256,
            itemId: row.provider_item_id ?? verifiedIds[index] ?? null,
            targetFolder: joinTargetFolder(work.target_folder, relativePath),
        };
    });
}

/** 已登记的分享收据（受限引用之外的产品数据）。 */
async function readShareReceipt(database: Pool, targetId: string): Promise<ShareReceipt | null> {
    const { rows } = await database.query<{
        share_id: string; share_url: string; extraction_code: string | null; share_revision: string | null;
    }>(`SELECT share_id, share_url, extraction_code, share_revision FROM resource_share_links
        WHERE target_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`, [targetId]);
    const row = rows[0];
    if (!row) return null;
    return { shareId: row.share_id, shareUrl: row.share_url, extractionCode: row.extraction_code, revision: row.share_revision };
}

/** 目标已登记的分享代数：分享重建时递增，进入业务幂等键。 */
async function countShareLinks(database: Pool, targetId: string): Promise<number> {
    const { rows } = await database.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM resource_share_links WHERE target_id = $1', [targetId]);
    return Number(rows[0]?.count ?? 0);
}

/**
 * 受台账约束的转存写入（网盘契约 §2、§3）。
 *
 * 写入经过共用操作：创建意图 → 领取 → 发送前复核 → 远端写入 → 保存结果 → 独立核验 → 确认。
 * 同一目标路径的重复执行复用同一条共用操作，不会产生第二次远端写入。
 */
async function transferWithLedger(database: Pool, work: Claim, provider: DistributionProvider, request: PanRequest,
    requestId: string, readFile: ReadFile, file: FileCheckpoint, name: string, targetFolder: string): Promise<Result> {
    const effect = copyEffectKey(work, targetFolder);
    await assertNotBlocked(database, effect.key, requestId);
    if (work.transfer_mode === 'REMOTE_COPY'
        && (!provider.capabilities.remoteCopy || work.source_ref.provider !== provider.name || !work.source_ref.fileId)) {
        throw new PanError('PROVIDER_REJECTED', requestId);
    }
    const context = await buildWorkerContext(database, work, targetFolder);
    const outcome = await runExecutionPipeline({
        db: database,
        sourceType: 'resource_source',
        sourceId: work.candidate_source_id,
        action: 'COPY',
        target: {
            targetId: work.id,
            accountId: work.storage_account_id,
            provider: work.provider,
            effectKind: 'copy',
            targetPath: targetFolder,
        },        intent: {
            manifestFingerprint: work.content_fingerprint,
            targetContentVersion: work.content_fingerprint,
            authorizationScope: `source:${work.candidate_source_id}`,
        },
        context,
        owner: EXECUTION_OWNER,
        requestId,
        attemptSourceType: 'resource_distribution',
        attemptTaskId: work.transfer_task_id,
        write: async () => {
            if (work.transfer_mode === 'REMOTE_COPY') {
                const result = await provider.remoteTransfer({ ...request, operationId: file.operationId,
                    share: work.source_ref, itemIds: [work.source_ref.fileId!], targetFolder });
                if (result.operationId !== file.operationId) throw new PanError('UNKNOWN_REMOTE_STATE', requestId);
                if (!result.itemIds.length) {
                    // 已受理但尚未给出对象：记录任务 ID，之后只读轮询，不重新提交。
                    if (!result.providerTaskId) throw new PanError('UNKNOWN_REMOTE_STATE', requestId);
                    return { kind: 'accepted', providerTaskId: result.providerTaskId, receipt: { acceptedAt: result.acceptedAt } };
                }
                return { kind: 'succeeded', receipt: { itemIds: result.itemIds }, providerTaskId: result.providerTaskId };
            }
            const fileId = file.fileId;
            if (!fileId) throw new PanError('SOURCE_NOT_FOUND', requestId);
            const upload = await provider.uploadFile({ ...request, name, targetFolder, sizeBytes: file.sizeBytes,
                sha256: file.sha256, operationId: file.operationId, readFrom: offset => readFile(fileId, offset, request.signal) });
            if (upload.operationId !== file.operationId) throw new PanError('UNKNOWN_REMOTE_STATE', requestId);
            return { kind: 'succeeded', receipt: { itemIds: [upload.itemId] } };
        },
        verify: async context2 => {
            const itemIds = Array.isArray(context2.receipt?.itemIds) ? context2.receipt.itemIds.map(String) : [];
            return verifyExternalWrite({
                provider: requireReadOnlyProvider(provider, requestId),
                request: { accountRef: work.storage_account_id, requestId, signal: request.signal, timeoutMs: request.timeoutMs },
                targetFolder,
                expected: [{ name, sizeBytes: file.sizeBytes, sha256: file.sha256, itemId: itemIds[0] ?? null, targetFolder }],
            });
        },
    });
    const itemIds = Array.isArray(outcome.receipt?.itemIds) ? outcome.receipt.itemIds.map(String) : [];
    if (outcome.kind === 'confirmed' || outcome.kind === 'reused') {
        if (itemIds.length !== 1) throw new PanError('UNKNOWN_REMOTE_STATE', requestId);
        return { state: 'TRANSFERRED', itemId: requireConfirmationId(itemIds[0], requestId) };
    }
    if (outcome.kind === 'accepted') {
        if (!outcome.providerTaskId) throw new PanError('UNKNOWN_REMOTE_STATE', requestId);
        return { state: 'TRANSFERRING', taskId: requireConfirmationId(outcome.providerTaskId, requestId) };
    }
    if (outcome.kind === 'failed') throw new PanError('PROVIDER_REJECTED', requestId);
    throw new PanError('UNKNOWN_REMOTE_STATE', requestId);
}

/**
 * 只读轮询后的台账收尾（网盘契约 §3.5）。
 *
 * 远端转存已受理时共用操作停留在 `sending`；轮询拿到对象后按清单独立核验，
 * 核验通过才确认共用操作并释放同效果键的阻塞。
 */
async function completeLedgerCopy(database: Pool, work: Claim, provider: DistributionProvider, request: PanRequest,
    requestId: string, file: FileCheckpoint, name: string, targetFolder: string, itemIds: readonly string[]): Promise<void> {
    const effect = copyEffectKey(work, targetFolder);
    const blocking = await hasBlockingOperation(database, { effectKey: effect.key });
    if (!blocking?.operationId) return;
    if (itemIds.length !== 1) throw new PanError('UNKNOWN_REMOTE_STATE', requestId);
    const verification = await verifyExternalWrite({
        provider: requireReadOnlyProvider(provider, requestId),
        request: { accountRef: work.storage_account_id, requestId, signal: request.signal, timeoutMs: request.timeoutMs },
        targetFolder,
        expected: [{ name, sizeBytes: file.sizeBytes, sha256: file.sha256, itemId: itemIds[0], targetFolder }],
    });
    if (verification.state !== 'verified') throw new PanError('UNKNOWN_REMOTE_STATE', requestId);
    await confirmOperation(database, {
        operationId: blocking.operationId,
        receiptRef: { itemIds: [...itemIds] },
        verifiedAt: verification.verifiedAt,
        verification: verification.summary,
    });
}

/**
 * 受台账约束的分享创建（网盘契约 §3 第 5 步）。
 *
 * 分享创建后必须走独立核验（目标清单回读 + 分享可用性）才能标记成功；核验不通过不得确认。
 */
async function createShareWithLedger(database: Pool, work: Claim, provider: DistributionProvider, request: PanRequest,
    requestId: string, checkpoint: Checkpoint): Promise<Result> {
    const effect = shareEffectKey(work, checkpoint.verifiedIds);
    await assertNotBlocked(database, effect.key, requestId);
    const context = await buildWorkerContext(database, work, work.target_folder);
    const rebuildGeneration = await countShareLinks(database, work.id);
    let created: ShareReceipt | null = null;
    const outcome = await runExecutionPipeline({
        db: database,
        sourceType: 'resource_source',
        sourceId: work.candidate_source_id,
        action: 'CREATE_SHARE',
        target: {
            targetId: work.id,
            accountId: work.storage_account_id,
            provider: work.provider,
            effectKind: 'share',
            objectRef: digestObjectRefs(checkpoint.verifiedIds),
            sharePurpose: DISTRIBUTION_SHARE_PURPOSE,
        },
        intent: {
            manifestFingerprint: work.content_fingerprint,
            targetContentVersion: work.content_fingerprint,
            shareAudience: DEFAULT_SHARE_AUDIENCE,
            authorizationScope: `source:${work.candidate_source_id}`,
            rebuildGeneration,
        },
        context,
        owner: EXECUTION_OWNER,
        requestId,
        attemptSourceType: 'resource_distribution',
        attemptTaskId: work.transfer_task_id,
        write: async () => {
            created = await provider.createShare({ ...request, operationId: work.share_operation_id, itemIds: checkpoint.verifiedIds });
            return { kind: 'succeeded', receipt: { shareId: created.shareId, shareRevision: created.revision } };
        },
        verify: async writeContext => {
            const shareId = typeof writeContext.receipt?.shareId === 'string' ? writeContext.receipt.shareId : null;
            return verifyExternalWrite({
                provider: requireReadOnlyProvider(provider, requestId),
                request: { accountRef: work.storage_account_id, requestId, signal: request.signal, timeoutMs: request.timeoutMs },
                targetFolder: work.target_folder,
                expected: await shareExpectations(database, work, checkpoint.verifiedIds),
                share: shareId ? { shareId } : null,
            });
        },
    });
    if (outcome.kind === 'confirmed') {
        if (!created) throw new PanError('UNKNOWN_REMOTE_STATE', requestId);
        return { state: 'READY', receipt: created };
    }
    if (outcome.kind === 'reused') {
        const receipt = await readShareReceipt(database, work.id);
        if (!receipt) throw new PanError('UNKNOWN_REMOTE_STATE', requestId);
        return { state: 'READY', receipt };
    }
    if (outcome.kind === 'failed') throw new PanError('PROVIDER_REJECTED', requestId);
    throw new PanError('UNKNOWN_REMOTE_STATE', requestId);
}

/**
 * 未知结果的只读对账（网盘契约 §3.5）。
 *
 * 先按回执与任务 ID 查询分享对象，再列精确目标目录核验清单；核验通过后确认共用操作并释放阻塞。
 */
async function reconcileShareWithLedger(database: Pool, work: Claim, provider: DistributionProvider, request: PanRequest,
    requestId: string, checkpoint: Checkpoint): Promise<Result> {
    const effect = shareEffectKey(work, checkpoint.verifiedIds);
    const health = await provider.checkShare({ ...request, operationId: work.share_operation_id });
    if (health.state !== 'HEALTHY' || !health.receipt.shareUrl.trim() || !health.receipt.shareId.trim()) {
        throw new PanError('SHARE_INVALID', requestId);
    }
    const verification = await verifyExternalWrite({
        provider: requireReadOnlyProvider(provider, requestId),
        request: { accountRef: work.storage_account_id, requestId, signal: request.signal, timeoutMs: request.timeoutMs },
        targetFolder: work.target_folder,
        expected: await shareExpectations(database, work, checkpoint.verifiedIds),
        share: { shareId: health.receipt.shareId },
    });
    if (verification.state !== 'verified') throw new PanError('UNKNOWN_REMOTE_STATE', requestId);
    const blocking = await hasBlockingOperation(database, { effectKey: effect.key });
    if (blocking?.operationId) {
        await confirmOperation(database, {
            operationId: blocking.operationId,
            receiptRef: { shareId: health.receipt.shareId },
            verifiedAt: verification.verifiedAt,
            verification: verification.summary,
        });
    }
    return { state: 'READY', receipt: health.receipt };
}

async function perform(work: Claim, provider: DistributionProvider, readFile: ReadFile, database: Pool): Promise<Result> {
    const requestId = randomUUID();
    const signal = AbortSignal.timeout(50_000);
    const request = { accountRef: work.storage_account_id, requestId, signal, timeoutMs: 50_000 };
    const reconcile = work.recovering || work.state === 'UNKNOWN_REQUIRES_RECONCILIATION';
    const checkpoint = work.checkpoint;
    if (!checkpoint) return { state: 'FAILED_FINAL', error: new PanError('CONFLICT', requestId) };
    const confirmed = (ids: string[]): Result => {
        if (ids.length !== 1) throw new PanError('MISSING_CONFIRMATION_ID', requestId);
        return { state: 'TRANSFERRED', itemId: requireConfirmationId(ids[0], requestId) };
    };
    try {
        if (work.stage === 'CREATING_SHARE') {
            const shareRequest = { ...request, operationId: work.share_operation_id };
            if (checkpoint.verifiedIds.length !== checkpoint.fileCount) throw new PanError('CONFLICT', requestId);
            const route = await readExecutionRoute(database, work, 'CREATE_SHARE');
            if (route?.routeState === 'managed') {
                return reconcile
                    ? await reconcileShareWithLedger(database, work, provider, request, requestId, checkpoint)
                    : await createShareWithLedger(database, work, provider, request, requestId, checkpoint);
            }
            if (!reconcile) {
                // 旧路径同样受共用台账的阻塞约束：同一效果键存在未决写入时不得发起新的远端写入。
                await assertNotBlocked(database, shareEffectKey(work, checkpoint.verifiedIds).key, requestId);
            }
            const created = reconcile ? null : await provider.createShare({ ...shareRequest, itemIds: checkpoint.verifiedIds });
            const health = await provider.checkShare(created ? { ...request, shareId: requireConfirmationId(created.shareId, requestId) } : shareRequest);
            if (health.state !== 'HEALTHY' || !health.receipt.shareUrl.trim() || !health.receipt.shareId.trim()
                || (created && created.shareId !== health.receipt.shareId)) throw new PanError('SHARE_INVALID', requestId);
            return { state: 'READY', receipt: health.receipt };
        }
        const file = checkpoint.file;
        if (!file) throw new PanError('CONFLICT', requestId);
        const operationId = file.operationId;
        const segments = file.relativePath.normalize('NFC').split('/');
        const name = segments.pop()!;
        const targetFolder = segments.length ? `${work.target_folder === '/' ? '' : work.target_folder}/${segments.join('/')}` : work.target_folder;
        const metadata = { name, sizeBytes: file.sizeBytes, sha256: file.sha256, targetFolder };
        if (work.stage === 'TRANSFERRING') {
            if (reconcile || work.provider_task_id) {
                const result = await provider.getTransferStatus({ ...request, operationId, providerTaskId: work.provider_task_id ?? undefined });
                if (result.state === 'COMPLETED') {
                    const route = await readExecutionRoute(database, work, 'COPY');
                    if (route?.routeState === 'managed') {
                        await completeLedgerCopy(database, work, provider, request, requestId, file, name, targetFolder, result.itemIds);
                    }
                    return confirmed(result.itemIds);
                }
                return { state: 'TRANSFERRING', taskId: requireConfirmationId(result.providerTaskId, requestId) };
            }
            const route = await readExecutionRoute(database, work, 'COPY');
            if (route?.routeState === 'managed') {
                return await transferWithLedger(database, work, provider, request, requestId, readFile, file, name, targetFolder);
            }
            // 旧路径同样受共用台账的阻塞约束：同一效果键存在未决写入时不得发起新的远端写入。
            await assertNotBlocked(database, copyEffectKey(work, targetFolder).key, requestId);
            if (work.transfer_mode === 'REMOTE_COPY') {
                if (!provider.capabilities.remoteCopy || work.source_ref.provider !== provider.name || !work.source_ref.fileId) {
                    throw new PanError('PROVIDER_REJECTED', requestId);
                }
                const result = await provider.remoteTransfer({ ...request, operationId, share: work.source_ref,
                    itemIds: [work.source_ref.fileId], targetFolder });
                if (result.operationId !== operationId) throw new PanError('UNKNOWN_REMOTE_STATE', requestId);
                return result.itemIds.length ? confirmed(result.itemIds) :
                    { state: 'TRANSFERRING', taskId: requireConfirmationId(result.providerTaskId, requestId) };
            }
            const fileId = file.fileId;
            if (!fileId) throw new PanError('SOURCE_NOT_FOUND', requestId);
            const upload = await provider.uploadFile({ ...request, ...metadata, operationId,
                readFrom: offset => readFile(fileId, offset, signal) });
            if (upload.operationId !== operationId) throw new PanError('UNKNOWN_REMOTE_STATE', requestId);
            return confirmed([upload.itemId]);
        }
        const itemId = requireConfirmationId(file.itemId, requestId);
        const verified = await provider.verifyTarget({ ...request, ...metadata, itemId });
        if (verified.file.itemId !== itemId || verified.file.isDirectory || verified.file.sizeBytes !== file.sizeBytes
            || verified.file.name !== name || !Number.isFinite(Date.parse(verified.verifiedAt))) throw new PanError('HASH_MISMATCH', requestId);
        const state = work.completed_items + 1 < checkpoint.fileCount ? 'WAITING' : 'CREATING_SHARE';
        return { state, verifiedAt: verified.verifiedAt };
    } catch (cause) {
        const error = cause instanceof PanError ? cause : mapExecutionError(cause, requestId);
        const active: DistributionTarget = work.stage === 'TRANSFERRING'
            ? { state: work.stage, providerTaskId: work.provider_task_id ?? undefined }
            : { state: work.stage, itemIds: [work.provider_item_id!] };
        const failure = transitionTarget(active, { type: 'FAILED', error });
        if ((reconcile && work.stage !== 'VERIFYING') || (work.stage === 'CREATING_SHARE' && error.retryable)) {
            return { state: 'UNKNOWN_REQUIRES_RECONCILIATION', error };
        }
        return { state: failure.state === 'FAILED_RETRYABLE' && work.retry_count >= 4 ? 'FAILED_FINAL' : failure.state, error };
    }
}

function nextAttemptDelay(result: Result, retryCount: number) {
    if (result.state === 'FAILED_RETRYABLE') return Math.max(result.error?.retryAfterMs ?? 0, 2 ** retryCount * 2000);
    if (result.state === 'UNKNOWN_REQUIRES_RECONCILIATION') return 30_000;
    if (result.state === 'TRANSFERRING') return 3000;
    return 0;
}

async function recordBatchFile(client: PoolClient, work: Claim, result: Result): Promise<Result> {
    const checkpoint = work.checkpoint;
    if (!checkpoint?.file || checkpoint.fileCount === 1 || (!result.itemId && !result.verifiedAt)) return result;
    const updated = await client.query(`UPDATE resource_distribution_files file
        SET provider_item_id = coalesce(file.provider_item_id, $3), verified_at = $4
        WHERE file.target_id = $1 AND file.asset_id = $2 AND file.verified_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM resource_distribution_files previous
                WHERE previous.target_id = $1 AND previous.provider_item_id = $3 AND previous.asset_id <> $2)`,
    [work.id, checkpoint.file.assetId, result.itemId, result.verifiedAt]);
    if (updated.rowCount === 1) return result;
    return { state: 'FAILED_FINAL', error: new PanError('CONFLICT', randomUUID()) };
}

async function settle(client: PoolClient, work: Claim, outcome: Result) {
    if (!await lockEligibleAsset(client, work.id, work.provider)) return 'lease_lost' as const;
    const valid = await client.query<{ cancelled: boolean }>(`SELECT task.cancel_requested OR task.status = 'cancelled' AS cancelled
        ${eligible} AND task.lease_token = $2 AND task.execution_generation = $3
        AND task.lease_expires_at > clock_timestamp() AND target.state = $4 FOR UPDATE OF plan, target, task`,
    [work.id, work.token, work.generation, work.stage]);
    if (!valid.rowCount) return 'lease_lost' as const;
    if (valid.rows[0].cancelled) {
        await cancelTask(client, work);
        return 'lease_lost' as const;
    }
    const result = await recordBatchFile(client, work, outcome);
    const { receipt, state, error } = result;
    if (receipt) {
        await client.query(`INSERT INTO resource_share_links
            (target_id, provider, share_id, share_url, extraction_code, share_revision, state, last_checked_at)
            SELECT id, provider, $2, $3, $4, $5, 'READY', now() FROM resource_distribution_targets WHERE id = $1`,
        [work.id, receipt.shareId, receipt.shareUrl, receipt.extractionCode, receipt.revision]);
    }
    const count = work.checkpoint?.fileCount ?? work.file_count ?? 0;
    const totalBytes = work.checkpoint?.totalBytes ?? Number(work.total_size_bytes);
    const completed = receipt ? count : work.completed_items + (result.verifiedAt ? 1 : 0);
    const transferred = receipt ? totalBytes : Number(work.transferred_bytes) + (result.itemId ? work.checkpoint!.file!.sizeBytes : 0);
    const progress = receipt ? 100 : Math.floor((completed * 85 + (result.itemId ? 65 : 0)) / Math.max(1, count));
    await client.query(`UPDATE resource_distribution_targets SET state = $2, stage = $3,
        provider_task_id = CASE WHEN $2 = 'WAITING' THEN NULL ELSE coalesce($4, provider_task_id) END,
        provider_item_id = coalesce(provider_item_id, $5),
        verified_at = coalesce($6, verified_at), last_error_code = $7, last_error = $8,
        retry_count = retry_count + CASE WHEN $2 = 'FAILED_RETRYABLE' THEN 1 ELSE 0 END,
        file_count = $9, total_size_bytes = $10, content_fingerprint = $11, updated_at = now(),
        next_attempt_at = clock_timestamp() + $12::bigint * interval '1 millisecond' WHERE id = $1`,
    [work.id, state, error ? work.stage : null, result.taskId, result.itemId, state === 'CREATING_SHARE' ? result.verifiedAt : null,
        error?.code, error?.message, count, totalBytes, work.content_fingerprint, nextAttemptDelay(result, work.retry_count)]);
    const status = state === 'READY' ? 'completed' : error ? 'failed' : 'pending';
    await client.query(`UPDATE transfer_tasks SET status = $2, stage = $3, error = $4, retryable = $5,
        progress = greatest(progress, $6), lease_token = NULL, lease_expires_at = NULL, snapshot_version = snapshot_version + 1,
        total_items = $8, total_bytes = $9, completed_items = $10, transferred_bytes = $11,
        finished_at = CASE WHEN $7 THEN now() ELSE NULL END, updated_at = now()
        WHERE source_type = 'resource_distribution' AND id = $1`,
    [work.transfer_task_id, status, state.toLowerCase(), error?.code, state === 'FAILED_RETRYABLE',
        progress, state === 'READY' || state === 'FAILED_FINAL', count, totalBytes, completed, transferred]);
    await updatePlanState(client, work.plan_id);
    return state;
}

export async function processDistributionStep(database: Pool, targetId: string, provider: DistributionProvider, readFile: ReadFile) {
    // 存储闸门：高水位只暂停新写入，撤回、下架、清理与对账不受影响（总方案 §10.6、§16.2）。
    // 没有观测记录时闸门放行：没有证据不等于高水位。
    const allowance = await assertWriteAllowed('distribution', database);
    if (!allowance.allowed) {
        await recordStoragePause(database, targetId, allowance.code ?? 'STORAGE_WRITE_PAUSED');
        return 'idle' as const;
    }
    // P0-01 统一分发写入检查（第一道）：账号被暂停 / 排空 / 禁用时，
    // 已排队但尚未领取的目标也不得继续推进，更不得发起远端写入。
    const gate = await readDistributionAccountGateByTarget(database, targetId);
    if (gate && !gate.writable) {
        await recordAccountWriteBlocked(database, targetId, gate);
        return 'idle' as const;
    }
    // P1-01：冻结闸门前置到领取与预留**之前**。
    // 冻结任务被反复调度时不得先占住卷空间再放弃——否则有效预留会单调增长。
    const targetCandidate = await readCandidateIdByTarget(database, targetId);
    if (targetCandidate) {
        const frozenBeforeClaim = await findEffectiveFreezes(database, await resolveCandidateFreezeScopes(database, targetCandidate));
        if (frozenBeforeClaim.length) {
            await recordWriteBlocked(database, targetId, 'FROZEN_BLOCKED');
            return 'idle' as const;
        }
    }
    const work = await claim(database, targetId, provider);
    if (!work) return 'idle' as const;
    const reservation = await reserveDistributionStorage(database, work);
    if (!reservation.ok) {
        // 预留失败不发起远端写入：撤销领取并把存储侧原因写进错误码。
        await releaseClaimedWork(database, work, reservation.code);
        return 'idle' as const;
    }
    // P0-01 统一分发写入检查（第二道）：领取与远端写入之间账号状态可能已经变化，
    // 远端写入前再核一次，保证「新增写入为零」。
    const preflight = await readDistributionAccountGateByTarget(database, targetId);
    if (preflight && !preflight.writable) {
        // P1-01：阻断分支必须归还预留，否则反复调度会把卷空间吃光。
        await releaseReservation(reservation.id, database, { reason: 'account_not_writable' })
            .catch(() => undefined);
        await releaseClaimedWork(database, work, preflight.code ?? 'ACCOUNT_DISABLED');
        await recordAccountWriteBlocked(database, targetId, preflight);
        return 'idle' as const;
    }
    // P0-02 冻结闸门：冻结的内容不得继续分发写入（已排队的目标同样阻断）。
    const frozen = await findEffectiveFreezes(database, await resolveCandidateFreezeScopes(database, work.candidate_id));
    if (frozen.length) {
        // P1-01：同上，冻结分支归还预留。
        await releaseReservation(reservation.id, database, { reason: 'frozen_blocked' })
            .catch(() => undefined);
        await releaseClaimedWork(database, work, 'FROZEN_BLOCKED');
        await recordWriteBlocked(database, targetId, 'FROZEN_BLOCKED');
        return 'idle' as const;
    }
    let result: Result;
    try {
        result = await perform(work, provider, readFile, database);
    } catch (error) {
        await releaseReservation(reservation.id, database, { reason: 'transfer_failed' }).catch(() => undefined);
        throw error;
    }
    if (result.state === 'READY') {
        await commitReservation(reservation.id, database);
    } else {
        await releaseReservation(reservation.id, database, { reason: `transfer_${result.state.toLowerCase()}` })
            .catch(() => undefined);
    }
    return transaction(database, client => settle(client, work, result));
}
