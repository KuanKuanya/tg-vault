/**
 * M3 巡检调度器。
 *
 * 依据：总方案 §11.5「回读与巡检」——定时巡检分享健康、链接失效、Halo 文章与绑定漂移；
 * 依据：总方案 §10.4「分享创建、健康检查与失效处理」——独立健康检查、周期从每日一次起、失败指数退避；
 * 依据：总方案 §10.5「对账、恢复与预算」——周期对账只产出结论与补偿建议，不静默改历史。
 *
 * 边界：
 * - 巡检只通过 `recordShareHealthCheck` 写分享健康台账，绝不改写 `resource_share_links.state`
 *   或其它领域表的历史状态；
 * - 结论统一走 `shareHealthService` 的分类规则：只有远端明确答复失效才算终态，
 *   检查失败/没有可用能力一律落「结果未知」（没有证据不是坏证据）；
 * - 巡检器可停止、不重叠执行，单轮异常只记日志不让调度器挂掉。
 */

import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { DriveError, type Drive, type Drives, type OwnShare } from '../pan/cloudSave.js';
import { DriveAccounts } from '../pan/driveAccounts.js';
import {
    classifyShareCheckOutcome,
    listDueShareHealthChecks,
    recordShareHealthCheck,
    type ShareCheckOutcome,
} from './shareHealthService.js';
import {
    runReconciliation,
    type ReconciliationChecker,
    type ReconciliationTargetListing,
} from './reconciliationService.js';

/**
 * 巡检用到的分享检查能力：只要求 checkShare，便于注入假实现。
 *
 * `checkShare` 除了远端状态，还可能带回远端分享版本（收据修订号）；
 * 提供方具备目录清单能力（`listTargetFiles`）时，对账才能核对远端目标与内容摘要。
 */
export interface InspectionShareProvider {
    readonly name: string;
    /** 提供方能力（`providerHash` 决定能否比对远端内容摘要）。 */
    readonly capabilities?: { providerHash?: boolean } | null;
    checkShare(input: {
        accountRef: string;
        requestId: string;
        signal: AbortSignal;
        timeoutMs: number;
        shareId: string;
    }): Promise<InspectionShareHealth>;
    /** 列出目标目录下的远端条目（只读）。 */
    listTargetFiles?(input: {
        accountRef: string;
        requestId: string;
        signal: AbortSignal;
        timeoutMs: number;
        targetFolder: string;
    }): Promise<InspectionProviderFile[]>;
}

/** 巡检拿到的远端分享结论。 */
export interface InspectionShareHealth {
    state: 'HEALTHY' | 'EXPIRED' | 'REVOKED';
    /** 远端分享版本（部分提供方直接给出）。 */
    revision?: string | null;
    /** 远端分享收据（部分提供方在收据里给出版本）。 */
    receipt?: { revision?: string | null } | null;
}

/** 巡检拿到的远端目标条目。 */
export interface InspectionProviderFile {
    itemId: string;
    /** 远端内容摘要（provider hash）。 */
    providerHash?: string | null;
    /** 远端条目版本。 */
    revision?: string | null;
}

/** 巡检用的分发账号（账号 ID + 提供方能力）。 */
export interface InspectionAccount {
    id: string;
    name: string;
    provider: InspectionShareProvider;
}

/** 巡检调度器参数。 */
export interface InspectionSchedulerOptions {
    /** 巡检周期（毫秒），默认 5 分钟。 */
    intervalMs?: number;
    /** 单轮最多检查的到期分享数，默认 50。 */
    limit?: number;
    /** 单次远端检查超时（毫秒），默认 15 秒。 */
    timeoutMs?: number;
    /** 分发账号与分享检查能力；缺省时无法检查分发分享（结果未知）。 */
    accounts?: InspectionAccount[];
    /** 网盘实例（可直接传 `DriveAccounts`，与自有分享 worker 同一实例）；缺省时无法检查网盘分享（结果未知）。 */
    drives?: Drives | DriveAccounts;
}

/** 单轮巡检结果。 */
export interface InspectionCycleResult {
    /** 本轮处理的到期分享数。 */
    checked: number;
    /** 本轮写回健康台账的结论数。 */
    written: number;
    /** 周期对账运行 ID。 */
    reconciliationRunId: string | null;
    /** 周期对账发现的漂移数。 */
    reconciliationDriftCount: number;
}

const DEFAULT_INTERVAL_MS = 5 * 60_000;
const DEFAULT_LIMIT = 50;
const DEFAULT_TIMEOUT_MS = 15_000;

/** 探针结果：远端明确答复的状态，或「没有明确答复」的失败。 */
interface ProbeOutcome {
    /** 远端明确答复的状态；null 表示没有明确答复（检查异常）。 */
    state: 'HEALTHY' | 'EXPIRED' | 'REVOKED' | null;
    errorCode: string | null;
    /** 失败是否来自远端对分享本身的明确答复（据此才允许判终态失效）。 */
    explicitFailure: boolean;
    /** 远端分享收据版本；null 表示本轮没有取到版本。 */
    revision: string | null;
}

/** 对账探针返回值。 */
interface CheckerResult {
    healthy: boolean;
    errorCode?: string | null;
    /** 远端实际状态；null 表示本轮没有拿到远端答复。 */
    remoteState?: string | null;
    /** 远端分享版本；null 表示本轮没有取到版本。 */
    remoteRevision?: string | null;
}

/** 远端分享版本：部分提供方直接给出，部分放在收据里。 */
function revisionOf(health: InspectionShareHealth | null | undefined): string | null {
    const direct = typeof health?.revision === 'string' ? health.revision.trim() : '';
    if (direct) return direct;
    const nested = typeof health?.receipt?.revision === 'string' ? health.receipt.revision.trim() : '';
    return nested || null;
}

function reasonOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function errorCodeOf(error: unknown, fallback: string): string {
    if (error instanceof DriveError) return error.code;
    const code = (error as { code?: unknown } | null)?.code;
    return typeof code === 'string' && code.trim() ? code.trim() : fallback;
}

/** 探针结果 → 健康台账结论。 */
function outcomeOfProbe(probe: ProbeOutcome): ShareCheckOutcome {
    if (probe.state) return classifyShareCheckOutcome({ state: probe.state });
    // 没有明确答复时按错误码分类；检查异常只落结果未知，不得判成终态失效。
    return classifyShareCheckOutcome({
        state: 'CHECK_FAILED',
        errorCode: probe.errorCode,
        errorIsException: !probe.explicitFailure,
    });
}

/** 探针结果 → 对账探针返回值。 */
function checkerResultOf(probe: ProbeOutcome): CheckerResult {
    if (probe.state === 'HEALTHY') return { healthy: true, remoteState: 'HEALTHY', remoteRevision: probe.revision };
    if (probe.state === 'EXPIRED') {
        return { healthy: false, errorCode: 'SHARE_EXPIRED', remoteState: 'EXPIRED', remoteRevision: probe.revision };
    }
    if (probe.state === 'REVOKED') {
        return { healthy: false, errorCode: 'SHARE_INVALID', remoteState: 'REVOKED', remoteRevision: probe.revision };
    }
    // 探针异常：结果未知，只报提醒不触发重建。
    return { healthy: false, errorCode: 'PROBE_UNAVAILABLE', remoteState: null, remoteRevision: null };
}

function findAccount(
    accounts: readonly InspectionAccount[],
    provider: string | null,
    accountId: string | null,
): InspectionAccount | null {
    if (accountId) {
        const exact = accounts.find(account => account.id === accountId);
        if (exact) return exact;
    }
    if (!provider) return null;
    return accounts.find(account => account.provider.name === provider) ?? null;
}

/**
 * 检查分发分享：按账号调用提供方的 checkShare。
 *
 * 没有可用能力（没有账号、没有分享记录）时结果未知，不是健康也不是终态失效。
 */
async function probeDistributionShare(
    database: Pool,
    options: InspectionSchedulerOptions,
    provider: string | null,
    targetId: string | null,
    accountId: string | null,
    shareId: string | null = null,
): Promise<ProbeOutcome> {
    if (!targetId) return { state: null, errorCode: 'TARGET_UNKNOWN', explicitFailure: false, revision: null };
    const link = await database.query<{ share_id: string | null; storage_account_id: string | null }>(
        `SELECT link.share_id, target.storage_account_id
         FROM resource_distribution_targets target
         LEFT JOIN LATERAL (
            SELECT share_id FROM resource_share_links WHERE target_id = target.id
            ORDER BY created_at DESC, id DESC LIMIT 1
         ) link ON true
         WHERE target.id = $1`,
        [targetId],
    );
    const row = link.rows[0];
    // 对账指定了具体分享条目时只核这一条：同一目标可能登记了多条分享记录。
    const resolvedShareId = shareId ?? row?.share_id ?? null;
    if (!resolvedShareId) return { state: null, errorCode: 'SHARE_NOT_FOUND', explicitFailure: false, revision: null };
    const account = findAccount(options.accounts ?? [], provider, accountId ?? row.storage_account_id);
    if (!account) return { state: null, errorCode: 'NO_CAPABILITY', explicitFailure: false, revision: null };
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    try {
        const health = await account.provider.checkShare({
            accountRef: account.id,
            requestId: randomUUID(),
            signal: AbortSignal.timeout(timeoutMs),
            timeoutMs,
            shareId: resolvedShareId,
        });
        const revision = revisionOf(health);
        if (health.state === 'HEALTHY') {
            return { state: 'HEALTHY', errorCode: null, explicitFailure: true, revision };
        }
        if (health.state === 'EXPIRED') {
            return { state: 'EXPIRED', errorCode: 'SHARE_EXPIRED', explicitFailure: true, revision };
        }
        return { state: 'REVOKED', errorCode: 'SHARE_INVALID', explicitFailure: true, revision };
    } catch (error) {
        // 探针异常不是远端明确答复：结果未知。
        return { state: null, errorCode: errorCodeOf(error, 'PROVIDER_UNAVAILABLE'), explicitFailure: false, revision: null };
    }
}

/**
 * 解析本轮可用的网盘实例。
 *
 * `DriveAccounts` 需要一个连接才能读出当前已连接的网盘，因此每轮解析一次，
 * 巡检过程中复用同一批实例。
 */
async function resolveDrives(database: Pool, source: Drives | DriveAccounts | undefined): Promise<Drives> {
    if (!source) return {};
    if (!(source instanceof DriveAccounts)) return source;
    const client = await database.connect();
    try {
        const resolved = await source.drives(client);
        return resolved.drives;
    } finally {
        client.release();
    }
}

/**
 * 检查网盘自有分享：用网盘的 verifyOwnShare 回读分享。
 *
 * 没有可用能力（没有网盘实例、不会校验）时结果未知。
 */
async function probeCloudShare(
    database: Pool,
    drives: Drives,
    provider: string | null,
    candidateId: string | null,
): Promise<ProbeOutcome> {
    if (!candidateId || !provider) {
        return { state: null, errorCode: 'NO_CAPABILITY', explicitFailure: false, revision: null };
    }
    const drive = drives[provider as Drive];
    if (!drive || typeof drive.verifyOwnShare !== 'function') {
        return { state: null, errorCode: 'NO_CAPABILITY', explicitFailure: false, revision: null };
    }
    const row = await database.query<{
        share_url: string | null; share_id: string | null; extraction_code: string | null;
    }>(
        `SELECT share_url, share_id, extraction_code FROM resource_cloud_shares
         WHERE candidate_id = $1 AND provider = $2 ORDER BY created_at DESC, id DESC LIMIT 1`,
        [candidateId, provider],
    );
    const share = row.rows[0];
    if (!share?.share_url) {
        return { state: null, errorCode: 'SHARE_NOT_CREATED', explicitFailure: false, revision: null };
    }
    const own: OwnShare = {
        provider: provider as Drive,
        url: share.share_url,
        shareId: share.share_id,
        extractionCode: share.extraction_code,
    };
    try {
        await drive.verifyOwnShare(own);
        return { state: 'HEALTHY', errorCode: null, explicitFailure: true, revision: null };
    } catch (error) {
        // 网盘明确答复分享不可用时按终态失效处理，其余按结果未知。
        return { state: null, errorCode: errorCodeOf(error, 'share_verify'), explicitFailure: true, revision: null };
    }
}

/**
 * 检查人工分享：人工分享是本地记录，用 `resource_manual_shares.expires_at`
 * 与数据库时钟比较判定是否到期（本地可验证的事实，不是臆造）。
 */
async function probeManualShare(
    database: Pool,
    candidateId: string | null,
): Promise<ProbeOutcome> {
    if (!candidateId) return { state: null, errorCode: 'NO_CAPABILITY', explicitFailure: false, revision: null };
    const row = await database.query<{ expired: boolean }>(
        `SELECT (expires_at <= now()) AS expired FROM resource_manual_shares
         WHERE candidate_id = $1 ORDER BY expires_at ASC LIMIT 1`,
        [candidateId],
    );
    if (!row.rows[0]) return { state: null, errorCode: 'SHARE_NOT_FOUND', explicitFailure: false, revision: null };
    return row.rows[0].expired
        ? { state: 'EXPIRED', errorCode: 'SHARE_EXPIRED', explicitFailure: true, revision: null }
        : { state: 'HEALTHY', errorCode: null, explicitFailure: true, revision: null };
}

/** 按分享内部键分派到对应的真实检查逻辑。 */
async function probeByKey(
    database: Pool,
    options: InspectionSchedulerOptions,
    drives: Drives,
    entry: { shareKey: string; provider: string | null; targetId: string | null; candidateId: string | null; shareId?: string | null },
    accountId: string | null = null,
): Promise<ProbeOutcome> {
    if (entry.shareKey.startsWith('dist:')) {
        return probeDistributionShare(database, options, entry.provider, entry.targetId, accountId, entry.shareId ?? null);
    }
    if (entry.shareKey.startsWith('cloud:')) {
        return probeCloudShare(database, drives, entry.provider, entry.candidateId);
    }
    if (entry.shareKey.startsWith('manual:')) {
        return probeManualShare(database, entry.candidateId);
    }
    return { state: null, errorCode: 'PROBE_UNAVAILABLE', explicitFailure: false, revision: null };
}

/** 巡检到期分享：按范围做真实检查并把结论写回健康台账。 */
async function runDueShareChecks(
    database: Pool,
    options: InspectionSchedulerOptions,
    drives: Drives,
): Promise<{ checked: number; written: number }> {
    const limit = options.limit ?? DEFAULT_LIMIT;
    const due = await listDueShareHealthChecks(database, { limit });
    let written = 0;
    for (const state of due) {
        try {
            const probe = await probeByKey(database, options, drives, {
                shareKey: state.shareKey,
                provider: state.provider,
                targetId: state.targetId,
                candidateId: state.candidateId,
            }, state.accountId);
            const outcome = outcomeOfProbe(probe);
            await recordShareHealthCheck({
                shareKey: state.shareKey,
                shareScope: state.shareScope,
                provider: state.provider,
                accountId: state.accountId,
                targetId: state.targetId,
                candidateId: state.candidateId,
                masterId: state.masterId,
                editionId: state.editionId,
                result: outcome.result,
                retryable: outcome.retryable,
                failureClass: outcome.failureClass,
                errorCode: outcome.errorCode,
                detail: {
                    state: probe.state ?? 'UNKNOWN',
                    reason: probe.errorCode ?? undefined,
                    source: 'inspection-scheduler',
                },
                actor: 'service:inspection-scheduler',
            }, database);
            written += 1;
        } catch (error) {
            // 单个分享失败不影响本轮其它分享。
            console.error('巡检分享健康失败:', state.shareKey, reasonOf(error));
        }
    }
    return { checked: due.length, written };
}

/**
 * 回读远端目标目录清单（只读）。
 *
 * 提供方没有 `listTargetFiles` 能力或本轮读不到清单时，返回
 * `capabilityAvailable=false`：对账据此记为「本轮未核对」，
 * 既不判目标缺失，也不判无漂移（没有证据不是好证据）。
 */
async function probeProviderTargets(
    options: InspectionSchedulerOptions,
    input: { accountId: string | null; provider: string | null; targetFolder: string },
): Promise<ReconciliationTargetListing> {
    const account = findAccount(options.accounts ?? [], input.provider, input.accountId);
    if (!account) {
        return { entries: [], capabilityAvailable: false, digestComparable: false, reasonCode: 'NO_CAPABILITY' };
    }
    const listFiles = account.provider.listTargetFiles;
    if (typeof listFiles !== 'function') {
        return { entries: [], capabilityAvailable: false, digestComparable: false, reasonCode: 'PROVIDER_NO_LIST_CAPABILITY' };
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const digestComparable = account.provider.capabilities?.providerHash === true;
    try {
        const files = await listFiles.call(account.provider, {
            accountRef: account.id,
            requestId: randomUUID(),
            signal: AbortSignal.timeout(timeoutMs),
            timeoutMs,
            targetFolder: input.targetFolder,
        });
        const entries = (files ?? []).map(file => ({
            targetId: file.itemId,
            fingerprint: file.providerHash ?? null,
            revision: file.revision ?? null,
        }));
        return { entries, capabilityAvailable: true, digestComparable, reasonCode: null };
    } catch (error) {
        // 读不到清单不是「目标不存在」：如实记为未核对。
        return {
            entries: [],
            capabilityAvailable: false,
            digestComparable: false,
            reasonCode: errorCodeOf(error, 'PROVIDER_UNAVAILABLE'),
        };
    }
}

/**
 * 执行一轮巡检：到期分享健康检查 + 周期对账。
 *
 * 对账必须注入 checker：没有探针时所有分享只能按「无台账记录」处理，
 * 巡检就失去了核对能力（总方案 §10.5）。
 *
 * 目标清单探针必须真正注入：没有清单能力时本轮记为「未核对」，
 * 不得让 TARGETS 范围整段跳过只写一行备注。
 */
export async function runInspectionCycle(
    database: Pool,
    options: InspectionSchedulerOptions = {},
): Promise<InspectionCycleResult> {
    // 网盘实例每轮解析一次：本轮所有检查复用同一批实例。
    const drives = await resolveDrives(database, options.drives);
    const checks = await runDueShareChecks(database, options, drives);
    const checker: ReconciliationChecker = {
        async checkShare(entry) {
            try {
                const probe = await probeByKey(database, options, drives, entry);
                return checkerResultOf(probe);
            } catch (error) {
                // 探针异常按「结果未知」处理，只报提醒不触发重建。
                console.error('对账探针失败:', entry.shareKey, reasonOf(error));
                return { healthy: false, errorCode: 'PROBE_UNAVAILABLE', remoteState: null, remoteRevision: null };
            }
        },
        async listProviderTargets(input) {
            return probeProviderTargets(options, input);
        },
    };
    const run = await runReconciliation({
        scope: 'ALL',
        actor: 'service:inspection-scheduler',
        checker,
    }, database);
    return {
        checked: checks.checked,
        written: checks.written,
        reconciliationRunId: run.runId,
        reconciliationDriftCount: run.driftCount,
    };
}

/** 最近一次启动的巡检调度器（供 `stopInspectionScheduler` 停止）。 */
let activeScheduler: { stop: () => Promise<void> } | null = null;

/**
 * 启动巡检调度器。
 *
 * 同一时刻只跑一轮（不重叠执行）；单轮异常只记日志；返回的 `stop` 可停止调度器。
 */
export function startInspectionScheduler(
    database: Pool,
    options: InspectionSchedulerOptions = {},
): { stop: () => Promise<void> } {
    const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    let running: Promise<unknown> | undefined;
    const timer = setInterval(() => {
        if (running) return;
        running = runInspectionCycle(database, options)
            .catch(error => console.error('巡检轮次失败:', reasonOf(error)))
            .finally(() => { running = undefined; });
    }, intervalMs);
    timer.unref();
    const handle = {
        stop: async () => {
            clearInterval(timer);
            if (running) await running;
        },
    };
    activeScheduler = handle;
    return handle;
}

/** 停止最近一次启动的巡检调度器（未启动时为空操作）。 */
export async function stopInspectionScheduler(): Promise<void> {
    if (!activeScheduler) return;
    const current = activeScheduler;
    activeScheduler = null;
    await current.stop();
}
