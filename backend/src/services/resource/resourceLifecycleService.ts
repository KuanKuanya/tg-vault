import type { Pool } from 'pg';
import { pool } from '../../db/index.js';

/**
 * M3 资源生命周期统一视图（只读派生）。
 *
 * 对应[总方案](../../../../docs/automated-resource-operations-platform-plan.md) §12.4「资源生命周期统一视图」：
 * 底层各领域保持各自状态机，后台通过只读派生视图给出统一生命周期，
 * **不新增可写的第二套状态机**；视图只做聚合与解释（例如"为什么还没上线"），
 * 操作仍调用各域现有 API。
 *
 * 阶段判定顺序（§12.4 表格，自上而下先命中先用）：
 * 1. 修复/下架/归档 → REPAIR_TAKEDOWN_ARCHIVED；
 * 2. 无候选 → DISCOVERED；
 * 3. 候选待审核或存在待决策案例/人工锁 → PENDING_REVIEW；
 * 4. 存在加工任务 → PROCESSING；
 * 5. 存在分发目标 → DISTRIBUTING；
 * 6. 文章下载组件关闭/隐藏 → FULLY_BROKEN（先于"可发布"判定：文章已关闭下载时用户拿不到内容）；
 * 7. 有 READY 目标但尚未上线 → READY_TO_PUBLISH（没有 READY 目标时阻塞原因 TARGET_NOT_READY）；
 * 8. 已上线：已应用版本与回读一致 → PUBLISHED；旧版在线而新版未应用时并列给出线上与待发版本；
 *    线上资源存在失效目标/分享时归入 PARTIALLY_BROKEN（§12.4「部分失效」= 仍上线但部分入口失效）；
 * 9. 无可用分享入口 → FULLY_BROKEN；
 * 10. 其余（已确认但未开始处理）→ CONFIRMED。
 *
 * 安全约束：
 * - 只读：全部语句都是 SELECT，不得写入任何表；
 * - 不下发凭据、完整分享链接与提取码，只给入口数量与受限引用（shareRef / 任务 ID）；
 * - 数据缺失显式表达：未知用 null + dataStatus（'fresh' | 'unknown'），禁止用 0 冒充未知。
 */

/** 可传入的数据库句柄（只读）。 */
export type LifecycleDb = Pick<Pool, 'query'>;

/** 生命周期阶段。 */
export type LifecycleStage =
    | 'DISCOVERED'
    | 'PENDING_REVIEW'
    | 'CONFIRMED'
    | 'PROCESSING'
    | 'DISTRIBUTING'
    | 'READY_TO_PUBLISH'
    | 'PUBLISHED'
    | 'PARTIALLY_BROKEN'
    | 'FULLY_BROKEN'
    | 'REPAIR_TAKEDOWN_ARCHIVED';

/** 阶段聚合顺序：越靠前越"靠前"（越需要关注），master 级阶段取各发行版本中最靠前者。 */
const STAGE_ORDER: readonly LifecycleStage[] = [
    'REPAIR_TAKEDOWN_ARCHIVED',
    'FULLY_BROKEN',
    'PARTIALLY_BROKEN',
    'PUBLISHED',
    'READY_TO_PUBLISH',
    'DISTRIBUTING',
    'PROCESSING',
    'PENDING_REVIEW',
    'CONFIRMED',
    'DISCOVERED',
];

/** 加工中的任务状态（总方案 §12.4「加工中」）。 */
const PROCESSING_ACTIVE_STATES: ReadonlySet<string> = new Set([
    'QUEUED', 'RUNNING', 'SCANNING', 'CLEANING', 'INSERTING', 'VERIFYING', 'WAITING_APPROVAL',
]);

/** 分发中的目标状态（总方案 §12.4「分发中」，含重试等待）。 */
const DISTRIBUTING_ACTIVE_STATES: ReadonlySet<string> = new Set([
    'WAITING', 'TRANSFERRING', 'TRANSFERRED', 'VERIFYING', 'CREATING_SHARE', 'FAILED_RETRYABLE',
]);

/** 失效的分发目标状态。 */
const BROKEN_TARGET_STATES: ReadonlySet<string> = new Set(['BROKEN', 'FAILED_FINAL']);

/** 未关闭的下架工单状态。 */
const OPEN_TAKEDOWN_STATES: readonly string[] = ['open', 'verified', 'frozen', 'takedown_in_progress'];

/**
 * 单次列表扫描的主档上限。
 *
 * 生命周期聚合要把每个主档的候选、任务、目标与入口全部展开，
 * 因此这里限制一次扫描的主档数量（按最近更新排序），避免全表聚合拖垮只读接口。
 */
const MASTER_SCAN_LIMIT = 500;

/** 生命周期派生输入。 */
export interface LifecycleDerivationInput {
    masterId: string;
    hasCandidate: boolean;
    candidateStatuses: string[];
    hasPendingCase: boolean;
    hasActiveCandidate: boolean;
    processingStates: string[];
    distributionStates: string[];
    publication?: {
        publishRevision: number;
        appliedRevision: number;
        state: string;
        manualUnpublished: boolean;
        frozen: boolean;
        readbackVerified: boolean | null;
    } | null;
    takedownOpen: boolean;
    masterArchived: boolean;
    repairRequired: boolean;
    shareHealth?: { healthyCount: number; brokenCount: number; hiddenCount: number } | null;
    /** 人工锁：候选存在被锁字段（工作台契约 §3.2「人工锁只限制相应字段」）。 */
    hasManualLock?: boolean;
    /**
     * 权威冻结台账中存在生效冻结（主档 / 发行版本 / 候选范围）。
     *
     * 冻结的权威事实来自 `resource_freeze_records`，不再由发布绑定一列推导；
     * 没有冻结记录时不得凭其它列臆造冻结状态。
     */
    scopeFrozen?: boolean;
}

/** 生命周期派生结果。 */
export interface LifecycleDerivation {
    stage: LifecycleStage;
    reasonCodes: string[];
    blockers: string[];
    /** 当前线上生效的发布版本（未上线时为 null）。 */
    onlineRevision: number | null;
    /** 待应用的新版本（已应用时为 null）。 */
    pendingRevision: number | null;
}

/** 生命周期读模型错误。 */
export class LifecycleServiceError extends Error {
    constructor(message: string, readonly statusCode = 400, readonly code = 'INVALID_REQUEST') {
        super(message);
        this.name = 'LifecycleServiceError';
    }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function requireUuid(value: unknown, field: string): string {
    if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
        throw new LifecycleServiceError(`${field}无效`, 400, 'INVALID_REQUEST');
    }
    return value.toLowerCase();
}

function clampLimit(value: unknown, fallback: number, max: number): number {
    const parsed = value === undefined || value === null ? fallback : Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 1) return fallback;
    return Math.min(parsed, max);
}

function clampOffset(value: unknown): number {
    const parsed = value === undefined || value === null ? 0 : Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 0) return 0;
    return parsed;
}

/**
 * 纯函数：派生生命周期阶段。
 *
 * 判定顺序固定（总方案 §12.4），每条分支给出稳定的机器可读原因码与阻塞项。
 * 阶段与原因码都是纯函数输出：同一输入两次调用结果完全一致。
 */
export function deriveLifecycleStage(input: LifecycleDerivationInput): LifecycleDerivation {
    const reasonCodes: string[] = [];
    const blockers: string[] = [];
    const publication = input?.publication ?? null;
    const onlineRevision = publication && publication.appliedRevision > 0 ? publication.appliedRevision : null;
    const pendingRevision = publication && publication.publishRevision > publication.appliedRevision
        ? publication.publishRevision
        : null;

    // 1. 修复/下架/归档优先。
    if (input?.takedownOpen) reasonCodes.push('TAKEDOWN_OPEN');
    if (publication?.frozen) reasonCodes.push('PUBLICATION_FROZEN');
    // 权威冻结台账中的生效冻结（主档 / 发行版本 / 候选）：冻结存在即需要人工处置。
    if (input?.scopeFrozen) reasonCodes.push('FREEZE_ACTIVE');
    if (input?.masterArchived) reasonCodes.push('MASTER_ARCHIVED');
    if (input?.repairRequired) reasonCodes.push('REPAIR_REQUIRED');
    if (reasonCodes.length) {
        // 需要修复时也要说明「坏在哪」：失效目标、失效分享与被隐藏的入口一并给出原因码，
        // 否则运营只知道要修，不知道修什么（工作台契约 §4.1「展示最后已知事实与下一项检查」）。
        const brokenStates = input?.distributionStates ?? [];
        if (brokenStates.some(state => BROKEN_TARGET_STATES.has(state))) reasonCodes.push('PARTIAL_TARGET_FAILURE');
        if (input?.shareHealth && input.shareHealth.brokenCount > 0) reasonCodes.push('SHARE_BROKEN');
        if (input?.shareHealth && input.shareHealth.hiddenCount > 0) reasonCodes.push('ENTRY_HIDDEN');
        return { stage: 'REPAIR_TAKEDOWN_ARCHIVED', reasonCodes, blockers, onlineRevision, pendingRevision };
    }

    // 2. 尚未形成候选。
    if (!input?.hasCandidate) {
        return { stage: 'DISCOVERED', reasonCodes: ['NO_CANDIDATE'], blockers, onlineRevision, pendingRevision };
    }

    // 3. 待审核 / 待决策 / 人工锁。
    const candidateStatuses = input.candidateStatuses ?? [];
    const awaitingReview = candidateStatuses.some(status => status === 'draft' || status === 'reviewing');
    const manualLock = input.hasManualLock === true;
    const pendingCase = input.hasPendingCase === true || manualLock;
    const approved = input.hasActiveCandidate === true || candidateStatuses.includes('approved');
    if (awaitingReview || pendingCase || !approved) {
        if (awaitingReview) reasonCodes.push('AWAITING_REVIEW');
        if (pendingCase) reasonCodes.push('PENDING_DECISION');
        if (manualLock) reasonCodes.push('MANUAL_LOCK');
        if (!awaitingReview && !pendingCase) reasonCodes.push('CANDIDATE_NOT_APPROVED');
        if (!approved) blockers.push('AWAITING_APPROVED_CANDIDATE');
        return { stage: 'PENDING_REVIEW', reasonCodes, blockers, onlineRevision, pendingRevision };
    }

    // 4. 加工中。
    const processingStates = input.processingStates ?? [];
    if (processingStates.some(state => PROCESSING_ACTIVE_STATES.has(state))) {
        return { stage: 'PROCESSING', reasonCodes: ['PROCESSING_ACTIVE'], blockers, onlineRevision, pendingRevision };
    }

    // 5. 分发中。
    const distributionStates = input.distributionStates ?? [];
    if (distributionStates.some(state => DISTRIBUTING_ACTIVE_STATES.has(state))) {
        return { stage: 'DISTRIBUTING', reasonCodes: ['DISTRIBUTION_ACTIVE'], blockers, onlineRevision, pendingRevision };
    }

    const manualUnpublished = publication?.manualUnpublished === true;
    const readyTarget = distributionStates.includes('READY');
    const brokenTargets = distributionStates.filter(state => BROKEN_TARGET_STATES.has(state)).length;
    const totalTargets = distributionStates.length;
    const shareHealth = input.shareHealth ?? null;
    // 文章下载组件关闭/隐藏：用户拿不到任何入口，等待修复（总方案 §12.4「全部失效」）。
    const downloadDisabled = !!publication
        && (publication.state === 'hidden' || publication.state === 'unpublished' || publication.manualUnpublished);
    // 线上：确有生效版本，且没有被手工下架或隐藏。
    const onlineLive = !!publication
        && publication.appliedRevision > 0
        && !manualUnpublished
        && publication.state !== 'hidden'
        && publication.state !== 'unpublished';

    // 6. 全部失效（下载组件关闭/隐藏）：必须先于"可发布"判定 ——
    //    文章已关闭下载时不能算作"可发布"，用户侧确实拿不到内容。
    if (downloadDisabled) {
        reasonCodes.push('DOWNLOAD_DISABLED');
        const allBroken = totalTargets > 0 && brokenTargets === totalTargets;
        if (allBroken && shareHealth !== null && shareHealth.healthyCount === 0) reasonCodes.push('NO_AVAILABLE_SHARE');
        return { stage: 'FULLY_BROKEN', reasonCodes, blockers, onlineRevision, pendingRevision };
    }

    // 7. 可发布：有 READY 目标但尚未上线。
    if (!onlineLive) {
        if (readyTarget) {
            return { stage: 'READY_TO_PUBLISH', reasonCodes: ['READY_NOT_PUBLISHED'], blockers, onlineRevision, pendingRevision };
        }
        blockers.push('TARGET_NOT_READY');
    }

    // 8. 已上线：先判定线上版本，再按失效情况细化（总方案 §12.4 表格：
    //    「部分失效」= 仍上线但部分目标/分享 BROKEN/FAILED_FINAL 或入口被隐藏）。
    if (onlineLive && publication) {
        const onlineReasons: string[] = [];
        if (publication.appliedRevision === publication.publishRevision && publication.readbackVerified === true) {
            // 已应用版本与回读一致：最新版本已上线。
            onlineReasons.push('PUBLISHED_CURRENT');
        } else if (publication.appliedRevision < publication.publishRevision) {
            // 旧版仍在线，新版未应用：并列给出线上版本与待发版本。
            onlineReasons.push('PUBLISH_REVISION_BEHIND');
        } else {
            // 已写入但未回读确认：不得宣称最新版本已上线（总方案 §12.4、工作台契约 §3.1）。
            onlineReasons.push('PUBLISH_READBACK_PENDING');
        }
        const partial: string[] = [];
        if (brokenTargets > 0) partial.push('PARTIAL_TARGET_FAILURE');
        if (shareHealth && shareHealth.brokenCount > 0) partial.push('SHARE_BROKEN');
        if (shareHealth && shareHealth.hiddenCount > 0) partial.push('ENTRY_HIDDEN');
        if (partial.length) {
            return {
                stage: 'PARTIALLY_BROKEN',
                reasonCodes: [...onlineReasons, ...partial],
                blockers,
                onlineRevision,
                pendingRevision,
            };
        }
        return { stage: 'PUBLISHED', reasonCodes: onlineReasons, blockers, onlineRevision, pendingRevision };
    }

    // 9. 全部失效：无可用分享入口（所有目标都 BROKEN/FAILED_FINAL 且分享健康为 0）。
    const allTargetsBroken = totalTargets > 0 && brokenTargets === totalTargets;
    const shareHealthyZero = shareHealth !== null && shareHealth.healthyCount === 0;
    if (allTargetsBroken && shareHealthyZero) {
        return { stage: 'FULLY_BROKEN', reasonCodes: ['NO_AVAILABLE_SHARE'], blockers, onlineRevision, pendingRevision };
    }
    if (allTargetsBroken && shareHealth === null) {
        // 分享健康未知：没有证据不等于失效（工作台契约 §2.2「无法确认的数量显示未知」）。
        blockers.push('SHARE_HEALTH_UNKNOWN');
    }

    // 10. 其余：已确认但未开始处理。
    return { stage: 'CONFIRMED', reasonCodes, blockers, onlineRevision, pendingRevision };
}

/** 分享入口摘要。 */
export interface ShareSummary {
    total: number;
    healthy: number;
    degraded: number;
    broken: number;
    hidden: number;
}

/** 分发目标摘要。 */
export interface DistributionSummary {
    total: number;
    ready: number;
    failed: number;
    unknown: number;
}

/** 生命周期列表项（每个发行版本一行）。 */
export interface LifecycleItem {
    masterId: string;
    title: string;
    editionId: string;
    editionKey: string;
    stage: LifecycleStage;
    masterStage: LifecycleStage;
    reasonCodes: string[];
    blockers: string[];
    candidateCount: number;
    onlineRevision: number | null;
    pendingRevision: number | null;
    appliedRevision: number | null;
    publishRevision: number | null;
    readbackVerified: boolean | null;
    shareSummary: ShareSummary;
    distributionSummary: DistributionSummary;
    takedownOpen: boolean;
    lastUpdatedAt: string;
    dataStatus: 'fresh' | 'unknown';
    updateStatus: string;
    episodeCount: number | null;
    latestEpisode: number | null;
    missingEpisodes: number[];
    lastEpisodeAt: string | null;
}

/** 生命周期详情。 */
export interface LifecycleDetail {
    masterId: string;
    title: string;
    masterStatus: string;
    masterStage: LifecycleStage;
    siteKey: string | null;
    dataStatus: 'fresh' | 'unknown';
    online: {
        siteKey: string | null;
        url: string | null;
        visibility: string | null;
        appliedRevision: number | null;
        publishRevision: number | null;
        onlineRevision: number | null;
        pendingRevision: number | null;
        readbackVerified: boolean | null;
        lastReadbackAt: string | null;
        manualUnpublished: boolean;
        frozen: boolean;
    } | null;
    editions: Array<LifecycleItem & {
        label: string;
        candidates: Array<{ candidateId: string; status: string; locked: boolean }>;
        coverage: Array<{ candidateId: string; episodeCount: number | null; missingEpisodes: number[]; isComplete: boolean }>;
    }>;
    entries: ShareSummary;
    blockers: string[];
    taskRefs: {
        bindingId: string | null;
        processingJobIds: string[];
        distributionTargetIds: string[];
    };
    lastUpdatedAt: string;
}

/** 列表筛选条件。 */
export interface LifecycleFilters {
    masterId?: string;
    siteKey?: string;
    stage?: LifecycleStage;
    limit?: number;
    offset?: number;
}

type MasterRow = {
    id: string;
    title: string;
    status: string;
    updated_at: Date;
};

type EditionRow = {
    id: string;
    master_id: string;
    edition_key: string;
    label: string;
    update_status: string;
    episode_count: number | null;
    latest_episode: number | null;
    missing_episodes: unknown;
    last_episode_at: Date | null;
    updated_at: Date;
};

type CandidateRow = {
    edition_id: string;
    id: string;
    status: string;
    locked_fields: unknown;
};

type ProcessingRow = { id: string; candidate_id: string; state: string };

type TargetRow = {
    id: string;
    candidate_id: string;
    provider: string;
    state: string;
    link_state: string | null;
};

type BindingRow = {
    id: string;
    site_key: string;
    master_id: string;
    state: string;
    publish_revision: string;
    applied_revision: string;
    manual_unpublished_at: Date | null;
    frozen_at: Date | null;
    last_readback_at: Date | null;
    last_readback_result: unknown;
    canonical_url: string | null;
};

type TakedownRow = { scope_type: string; scope_id: string; state: string };

/**
 * 生效冻结记录行（权威冻结台账 `resource_freeze_records`）。
 *
 * 冻结的权威事实只来自这张表：`state='frozen'` 才算生效，
 * `released` 的历史记录不代表当前被冻结。
 */
type FreezeRow = { scope_type: string; scope_id: string };

type CoverageRow = {
    edition_id: string;
    candidate_id: string;
    episode_count: number | null;
    missing_episodes: unknown;
    is_complete: boolean;
};

type PendingCaseRow = { candidate_id: string };

/**
 * 分享健康行（来自 2026121607 迁移的权威健康台账）。
 *
 * 生命周期视图的「可用入口」以这张表为准：HEALTHY 计入可用，
 * BROKEN/EXPIRED/REVOKED 计入失效，entry_hidden 计入入口被隐藏，
 * rebuild_required 计入需要修复。没有健康记录时才回退到分享链接记录的推导。
 */
type ShareHealthRow = {
    edition_id: string | null;
    candidate_id: string | null;
    state: string;
    entry_hidden: boolean;
    rebuild_required: boolean;
};

interface EditionAggregate {
    edition: EditionRow;
    candidates: CandidateRow[];
    processingStates: string[];
    processingJobIds: string[];
    distributionStates: string[];
    distributionTargetIds: string[];
    share: { total: number; healthy: number; degraded: number; broken: number; hidden: number };
    /** 权威分享健康记录；非空时覆盖 share 的推导结果。 */
    shareHealth: ShareHealthRow[];
    coverage: CoverageRow[];
}

interface MasterAggregate {
    master: MasterRow;
    editions: Map<string, EditionAggregate>;
    binding: BindingRow | null;
    takedownOpen: boolean;
    takedownEditionIds: Set<string>;
    repairRequired: boolean;
    pendingCaseCandidateIds: Set<string>;
    manualLockCandidateIds: Set<string>;
    /** 生效冻结的主档 ID（权威冻结台账）。 */
    frozenMasterIds: Set<string>;
    /** 生效冻结的发行版本 ID（权威冻结台账）。 */
    frozenEditionIds: Set<string>;
    /** 生效冻结的候选 ID（权威冻结台账）。 */
    frozenCandidateIds: Set<string>;
    /** 生效冻结的发布绑定 ID（权威冻结台账）。 */
    frozenBindingIds: Set<string>;
}

/** 读取回读结果里的下载可用性；没有回读记录时返回 null（未回读禁止当成成功）。 */
function readbackVerifiedFrom(result: unknown): boolean | null {
    if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
    const source = result as Record<string, unknown>;
    const downloadEnabled = source.downloadEnabled;
    if (typeof downloadEnabled !== 'boolean') return null;
    const visible = typeof source.visible === 'string' ? source.visible : null;
    if (visible && /hidden|unpublish|disable|closed/i.test(visible)) return false;
    return downloadEnabled;
}

function readEpisodeNumbers(raw: unknown): number[] {
    if (!Array.isArray(raw)) return [];
    const values: unknown[] = [];
    for (const item of raw) {
        if (item === null || item === undefined) continue;
        if (typeof item === 'object' && !Array.isArray(item)) {
            const source = item as Record<string, unknown>;
            values.push(source.key ?? source.index ?? source.number ?? source.episode);
            continue;
        }
        values.push(item);
    }
    const numbers = new Set<number>();
    for (const value of values) {
        const parsed = typeof value === 'number' ? value : Number(value);
        if (Number.isSafeInteger(parsed) && parsed >= 1) numbers.add(parsed);
    }
    return [...numbers].sort((left, right) => left - right);
}

function isLocked(fields: unknown): boolean {
    return Array.isArray(fields) && fields.length > 0;
}

/** 阶段聚合：取各发行版本中最靠前的阶段。 */
function aggregateStage(stages: readonly LifecycleStage[]): LifecycleStage {
    let best: LifecycleStage = 'DISCOVERED';
    let bestRank = STAGE_ORDER.length;
    for (const stage of stages) {
        const rank = STAGE_ORDER.indexOf(stage);
        if (rank >= 0 && rank < bestRank) {
            best = stage;
            bestRank = rank;
        }
    }
    return best;
}

/** 收集主档及其发行版本的全部只读事实。 */
async function collectMasters(masterIds: string[], siteKey: string | null, db: LifecycleDb): Promise<Map<string, MasterAggregate>> {
    const aggregates = new Map<string, MasterAggregate>();
    if (!masterIds.length) return aggregates;

    const masterResult = await db.query<MasterRow>(
        `SELECT id, title, status, updated_at FROM resource_masters WHERE id = ANY($1::uuid[])`,
        [masterIds],
    );
    const editionResult = await db.query<EditionRow>(
        `SELECT id, master_id, edition_key, label, update_status, episode_count, latest_episode,
                missing_episodes, last_episode_at, updated_at
         FROM resource_editions WHERE master_id = ANY($1::uuid[]) ORDER BY master_id, edition_key`,
        [masterIds],
    );
    const editionIds = editionResult.rows.map(row => row.id);
    const candidateResult = editionIds.length
        ? await db.query<CandidateRow>(
            `SELECT binding.edition_id, candidate.id, candidate.status, candidate.locked_fields
             FROM resource_master_bindings binding JOIN resource_candidates candidate ON candidate.id = binding.candidate_id
             WHERE binding.state = 'active' AND binding.edition_id = ANY($1::uuid[])`,
            [editionIds],
        )
        : { rows: [] as CandidateRow[] };
    const candidateIds = candidateResult.rows.map(row => row.id);
    const processingResult = candidateIds.length
        ? await db.query<ProcessingRow>(
            `SELECT id, candidate_id, state FROM resource_processing_jobs WHERE candidate_id = ANY($1::uuid[])`,
            [candidateIds],
        )
        : { rows: [] as ProcessingRow[] };
    const targetResult = candidateIds.length
        ? await db.query<TargetRow>(
            `SELECT target.id, plan.candidate_id, target.provider, target.state,
                    (SELECT link.state FROM resource_share_links link WHERE link.target_id = target.id
                        ORDER BY link.created_at DESC, link.id DESC LIMIT 1) AS link_state
             FROM resource_distribution_targets target
             JOIN resource_distribution_plans plan ON plan.id = target.plan_id
             WHERE plan.candidate_id = ANY($1::uuid[])`,
            [candidateIds],
        )
        : { rows: [] as TargetRow[] };
    const coverageResult = editionIds.length
        ? await db.query<CoverageRow>(
            `SELECT edition_id, candidate_id, episode_count, missing_episodes, is_complete
             FROM resource_edition_source_coverage WHERE edition_id = ANY($1::uuid[])`,
            [editionIds],
        )
        : { rows: [] as CoverageRow[] };
    // 权威分享健康台账：有健康记录时，入口可用性不再由分享链接记录推导。
    const shareHealthResult = candidateIds.length
        ? await db.query<ShareHealthRow>(
            `SELECT edition_id, candidate_id, state, entry_hidden, rebuild_required
             FROM resource_share_health_states WHERE candidate_id = ANY($1::uuid[])`,
            [candidateIds],
        )
        : { rows: [] as ShareHealthRow[] };
    const bindingResult = await db.query<BindingRow>(
        `SELECT id, site_key, master_id, state, publish_revision, applied_revision, manual_unpublished_at,
                frozen_at, last_readback_at, last_readback_result, canonical_url
         FROM resource_publication_bindings
         WHERE master_id = ANY($1::uuid[]) AND ($2::text IS NULL OR site_key = $2)`,
        [masterIds, siteKey],
    );
    const takedownResult = await db.query<TakedownRow>(
        `SELECT scope_type, scope_id, state FROM resource_takedown_requests
         WHERE ((scope_type = 'master' AND scope_id = ANY($1::uuid[]))
             OR (scope_type = 'edition' AND scope_id = ANY($2::uuid[])))
           AND state = ANY($3::text[])`,
        [masterIds, editionIds, OPEN_TAKEDOWN_STATES],
    );
    // 待决策案例：未决的重复聚类（同一候选仍在聚类里等待裁决）。
    const pendingCaseResult = candidateIds.length
        ? await db.query<PendingCaseRow>(
            `SELECT DISTINCT member.member_id AS candidate_id FROM resource_duplicate_cluster_members member
             JOIN resource_duplicate_clusters cluster ON cluster.id = member.cluster_id
             WHERE cluster.state = 'open' AND member.member_type = 'CANDIDATE'
               AND member.member_id = ANY($1::uuid[])`,
            [candidateIds],
        )
        : { rows: [] as PendingCaseRow[] };
    // 权威冻结台账：只有 state='frozen' 的记录代表当前生效的冻结。
    const bindingIds = bindingResult.rows.map(row => row.id);
    const freezeResult = await db.query<FreezeRow>(
        `SELECT scope_type, scope_id FROM resource_freeze_records
         WHERE state = 'frozen'
           AND ((scope_type = 'master' AND scope_id = ANY($1::uuid[]))
             OR (scope_type = 'edition' AND scope_id = ANY($2::uuid[]))
             OR (scope_type = 'candidate' AND scope_id = ANY($3::uuid[]))
             OR (scope_type = 'publication' AND scope_id = ANY($4::uuid[])))`,
        [masterIds, editionIds, candidateIds, bindingIds],
    );

    const frozenMasterIds = new Set<string>();
    const frozenEditionIds = new Set<string>();
    const frozenCandidateIds = new Set<string>();
    const frozenBindingIds = new Set<string>();
    for (const row of freezeResult.rows) {
        if (row.scope_type === 'master') frozenMasterIds.add(row.scope_id);
        else if (row.scope_type === 'edition') frozenEditionIds.add(row.scope_id);
        else if (row.scope_type === 'candidate') frozenCandidateIds.add(row.scope_id);
        else if (row.scope_type === 'publication') frozenBindingIds.add(row.scope_id);
    }

    const bindingsByMaster = new Map<string, BindingRow[]>();
    for (const row of bindingResult.rows) {
        const list = bindingsByMaster.get(row.master_id) ?? [];
        list.push(row);
        bindingsByMaster.set(row.master_id, list);
    }

    const takedownMasters = new Set<string>();
    const takedownEditions = new Set<string>();
    for (const row of takedownResult.rows) {
        if (row.scope_type === 'master') takedownMasters.add(row.scope_id);
        else takedownEditions.add(row.scope_id);
    }

    const pendingCaseCandidateIds = new Set(pendingCaseResult.rows.map(row => row.candidate_id));
    const manualLockCandidateIds = new Set(
        candidateResult.rows.filter(row => isLocked(row.locked_fields)).map(row => row.id),
    );

    for (const master of masterResult.rows) {
        aggregates.set(master.id, {
            master,
            editions: new Map(),
            binding: pickBinding(bindingsByMaster.get(master.id) ?? []),
            takedownOpen: takedownMasters.has(master.id),
            takedownEditionIds: takedownEditions,
            repairRequired: false,
            pendingCaseCandidateIds,
            manualLockCandidateIds,
            frozenMasterIds,
            frozenEditionIds,
            frozenCandidateIds,
            frozenBindingIds,
        });
    }

    for (const edition of editionResult.rows) {
        const aggregate = aggregates.get(edition.master_id);
        if (!aggregate) continue;
        aggregate.editions.set(edition.id, {
            edition,
            candidates: [],
            processingStates: [],
            processingJobIds: [],
            distributionStates: [],
            distributionTargetIds: [],
            share: { total: 0, healthy: 0, degraded: 0, broken: 0, hidden: 0 },
            shareHealth: [],
            coverage: [],
        });
    }

    for (const row of candidateResult.rows) {
        const editionAggregate = findEditionAggregate(aggregates, row.edition_id);
        if (!editionAggregate) continue;
        editionAggregate.candidates.push(row);
    }
    for (const row of processingResult.rows) {
        for (const aggregate of aggregates.values()) {
            for (const editionAggregate of aggregate.editions.values()) {
                if (!editionAggregate.candidates.some(candidate => candidate.id === row.candidate_id)) continue;
                editionAggregate.processingStates.push(row.state);
                editionAggregate.processingJobIds.push(row.id);
            }
        }
    }
    for (const row of targetResult.rows) {
        for (const aggregate of aggregates.values()) {
            for (const editionAggregate of aggregate.editions.values()) {
                if (!editionAggregate.candidates.some(candidate => candidate.id === row.candidate_id)) continue;
                editionAggregate.distributionStates.push(row.state);
                editionAggregate.distributionTargetIds.push(row.id);
                editionAggregate.share.total += 1;
                if (row.link_state === 'READY') editionAggregate.share.healthy += 1;
                else if (row.link_state === 'CHECKING' || row.link_state === 'CHECK_FAILED') {
                    editionAggregate.share.degraded += 1;
                } else if (row.link_state === 'BROKEN' || row.link_state === 'EXPIRED' || row.link_state === 'REVOKED') {
                    editionAggregate.share.broken += 1;
                }
            }
        }
    }
    for (const row of coverageResult.rows) {
        const editionAggregate = findEditionAggregate(aggregates, row.edition_id);
        if (!editionAggregate) continue;
        editionAggregate.coverage.push(row);
    }
    // 分享健康台账覆盖推导结果：入口可用、失效与隐藏都以健康记录为准。
    for (const row of shareHealthResult.rows) {
        const targets = row.edition_id
            ? [findEditionAggregate(aggregates, row.edition_id)].filter((item): item is EditionAggregate => item !== null)
            : [...aggregates.values()]
                .flatMap(aggregate => [...aggregate.editions.values()])
                .filter(editionAggregate => editionAggregate.candidates.some(candidate => candidate.id === row.candidate_id));
        for (const target of targets) target.shareHealth.push(row);
    }
    for (const aggregate of aggregates.values()) {
        for (const editionAggregate of aggregate.editions.values()) {
            if (!editionAggregate.shareHealth.length) continue;
            const summary = { total: editionAggregate.shareHealth.length, healthy: 0, degraded: 0, broken: 0, hidden: 0 };
            for (const row of editionAggregate.shareHealth) {
                if (row.state === 'HEALTHY') summary.healthy += 1;
                else if (row.state === 'BROKEN' || row.state === 'EXPIRED' || row.state === 'REVOKED') summary.broken += 1;
                else summary.degraded += 1;
                if (row.entry_hidden) summary.hidden += 1;
            }
            editionAggregate.share = summary;
        }
    }
    for (const aggregate of aggregates.values()) {
        // 修复/重建任务：处理任务失败、分发目标终态失败，或分享需要重建，都需要人工或自动修复。
        aggregate.repairRequired = [...aggregate.editions.values()].some(editionAggregate =>
            editionAggregate.processingStates.some(state => state === 'FAILED')
            || editionAggregate.distributionStates.some(state => state === 'FAILED_FINAL')
            || editionAggregate.shareHealth.some(row => row.rebuild_required));
    }

    return aggregates;
}

function findEditionAggregate(aggregates: Map<string, MasterAggregate>, editionId: string): EditionAggregate | null {
    for (const aggregate of aggregates.values()) {
        const editionAggregate = aggregate.editions.get(editionId);
        if (editionAggregate) return editionAggregate;
    }
    return null;
}

/** 同一主档多站点绑定时，取发布版本最高的一条（没有站点过滤时以最近推进的绑定为准）。 */
function pickBinding(bindings: readonly BindingRow[]): BindingRow | null {
    if (!bindings.length) return null;
    return [...bindings].sort((left, right) => {
        const leftRevision = Number(left.publish_revision);
        const rightRevision = Number(right.publish_revision);
        if (leftRevision !== rightRevision) return rightRevision - leftRevision;
        return left.site_key.localeCompare(right.site_key);
    })[0];
}

/** 由聚合事实构造派生输入。 */
function toDerivationInput(
    aggregate: MasterAggregate,
    editionAggregate: EditionAggregate,
): LifecycleDerivationInput {
    const binding = aggregate.binding;
    const candidateStatuses = editionAggregate.candidates.map(candidate => candidate.status);
    const share = editionAggregate.share;
    const hasShareEvidence = share.total > 0;
    // 冻结的权威事实来自冻结台账：主档 / 发行版本 / 候选任一被冻结即视为该发行版本被冻结。
    const scopeFrozen = aggregate.frozenMasterIds.has(aggregate.master.id)
        || aggregate.frozenEditionIds.has(editionAggregate.edition.id)
        || editionAggregate.candidates.some(candidate => aggregate.frozenCandidateIds.has(candidate.id));
    return {
        masterId: aggregate.master.id,
        hasCandidate: editionAggregate.candidates.length > 0,
        candidateStatuses,
        hasPendingCase: editionAggregate.candidates.some(candidate => aggregate.pendingCaseCandidateIds.has(candidate.id)),
        hasActiveCandidate: candidateStatuses.includes('approved'),
        hasManualLock: editionAggregate.candidates.some(candidate => aggregate.manualLockCandidateIds.has(candidate.id)),
        processingStates: editionAggregate.processingStates,
        distributionStates: editionAggregate.distributionStates,
        publication: binding
            ? {
                publishRevision: Number(binding.publish_revision),
                appliedRevision: Number(binding.applied_revision),
                state: binding.state,
                manualUnpublished: binding.manual_unpublished_at !== null,
                // 发布绑定的冻结同样以冻结台账为准，绑定列只作为历史兼容回退。
                frozen: binding.frozen_at !== null || aggregate.frozenBindingIds.has(binding.id),
                readbackVerified: readbackVerifiedFrom(binding.last_readback_result),
            }
            : null,
        scopeFrozen,
        takedownOpen: aggregate.takedownOpen || aggregate.takedownEditionIds.has(editionAggregate.edition.id),
        masterArchived: aggregate.master.status === 'archived',
        repairRequired: aggregate.repairRequired,
        shareHealth: hasShareEvidence
            ? { healthyCount: share.healthy, brokenCount: share.broken, hiddenCount: share.hidden }
            : null,
    };
}

/** 构造单个发行版本的生命周期列表项（列表与详情共用同一口径）。 */
function buildEditionItem(aggregate: MasterAggregate, editionAggregate: EditionAggregate): LifecycleItem {
    const binding = aggregate.binding;
    const derivation = deriveLifecycleStage(toDerivationInput(aggregate, editionAggregate));
    const readbackVerified = binding ? readbackVerifiedFrom(binding.last_readback_result) : null;
    const distributionStates = editionAggregate.distributionStates;
    return {
        masterId: aggregate.master.id,
        title: aggregate.master.title,
        editionId: editionAggregate.edition.id,
        editionKey: editionAggregate.edition.edition_key,
        stage: derivation.stage,
        masterStage: derivation.stage,
        reasonCodes: derivation.reasonCodes,
        blockers: derivation.blockers,
        candidateCount: editionAggregate.candidates.length,
        onlineRevision: derivation.onlineRevision,
        pendingRevision: derivation.pendingRevision,
        appliedRevision: binding ? Number(binding.applied_revision) : null,
        publishRevision: binding ? Number(binding.publish_revision) : null,
        readbackVerified,
        shareSummary: { ...editionAggregate.share },
        distributionSummary: {
            total: distributionStates.length,
            ready: distributionStates.filter(state => state === 'READY').length,
            failed: distributionStates.filter(state => BROKEN_TARGET_STATES.has(state)).length,
            unknown: distributionStates.filter(state => state === 'UNKNOWN_REQUIRES_RECONCILIATION').length,
        },
        takedownOpen: aggregate.takedownOpen || aggregate.takedownEditionIds.has(editionAggregate.edition.id),
        lastUpdatedAt: editionAggregate.edition.updated_at.toISOString(),
        dataStatus: readbackVerified === null ? 'unknown' : 'fresh',
        updateStatus: editionAggregate.edition.update_status,
        episodeCount: editionAggregate.edition.episode_count,
        latestEpisode: editionAggregate.edition.latest_episode,
        missingEpisodes: readEpisodeNumbers(editionAggregate.edition.missing_episodes),
        lastEpisodeAt: editionAggregate.edition.last_episode_at?.toISOString() ?? null,
    };
}

/**
 * 列出资源生命周期（只读聚合）。
 *
 * 一个主档有多个发行版本时按发行版本各出一行；master 级阶段取各版本中最靠前的阶段；
 * `stage` 过滤按 master 级阶段生效。**不写入任何表。**
 */
export async function listResourceLifecycle(
    filters: LifecycleFilters = {},
    db: LifecycleDb = pool,
): Promise<LifecycleItem[]> {
    const masterId = filters?.masterId ? requireUuid(filters.masterId, '主档 ID') : null;
    const siteKey = filters?.siteKey && String(filters.siteKey).trim() ? String(filters.siteKey).trim() : null;
    const limit = clampLimit(filters?.limit, 50, 200);
    const offset = clampOffset(filters?.offset);

    const masterResult = await db.query<MasterRow>(
        `SELECT id, title, status, updated_at FROM resource_masters
         WHERE ($1::uuid IS NULL OR id = $1)
           AND ($2::text IS NULL OR EXISTS (SELECT 1 FROM resource_publication_bindings binding
                WHERE binding.master_id = resource_masters.id AND binding.site_key = $2))
         ORDER BY updated_at DESC, id
         LIMIT $3`,
        [masterId, siteKey, MASTER_SCAN_LIMIT],
    );
    const masterIds = masterResult.rows.map(row => row.id);
    const aggregates = await collectMasters(masterIds, siteKey, db);

    const items: LifecycleItem[] = [];
    for (const aggregate of aggregates.values()) {
        const editionItems: LifecycleItem[] = [];
        for (const editionAggregate of aggregate.editions.values()) {
            editionItems.push(buildEditionItem(aggregate, editionAggregate));
        }
        const masterStage = aggregateStage(editionItems.map(item => item.stage));
        for (const item of editionItems) item.masterStage = masterStage;
        items.push(...editionItems);
    }

    const filtered = filters?.stage ? items.filter(item => item.masterStage === filters.stage) : items;
    return filtered.slice(offset, offset + limit);
}

/**
 * 读取单个主档的生命周期详情（只读）。
 *
 * 包含各发行版本的生命周期、线上现状、本次进度、阻塞项、可用入口摘要、
 * 最后用户验证时间与任务引用；**不返回完整分享链接或提取码**，只给入口数量与受限引用。
 */
export async function getResourceLifecycle(
    masterId: string,
    db: LifecycleDb = pool,
    options: { siteKey?: string } = {},
): Promise<LifecycleDetail> {
    const parsedMasterId = requireUuid(masterId, '主档 ID');
    const siteKey = options?.siteKey && String(options.siteKey).trim() ? String(options.siteKey).trim() : null;
    const aggregates = await collectMasters([parsedMasterId], siteKey, db);
    const aggregate = aggregates.get(parsedMasterId);
    if (!aggregate) throw new LifecycleServiceError('主档不存在', 404, 'MASTER_NOT_FOUND');
    const binding = aggregate.binding;

    const editionItems: LifecycleDetail['editions'] = [];
    const editionItemsPlain: LifecycleItem[] = [];
    for (const editionAggregate of aggregate.editions.values()) {
        const item = buildEditionItem(aggregate, editionAggregate);
        editionItemsPlain.push(item);
        editionItems.push({
            ...item,
            label: editionAggregate.edition.label,
            candidates: editionAggregate.candidates.map(candidate => ({
                candidateId: candidate.id,
                status: candidate.status,
                locked: isLocked(candidate.locked_fields),
            })),
            coverage: editionAggregate.coverage.map(row => ({
                candidateId: row.candidate_id,
                episodeCount: row.episode_count,
                missingEpisodes: readEpisodeNumbers(row.missing_episodes),
                isComplete: row.is_complete,
            })),
        });
    }
    const masterStage = aggregateStage(editionItemsPlain.map(item => item.stage));
    for (const item of editionItems) item.masterStage = masterStage;

    const entrySummary: ShareSummary = { total: 0, healthy: 0, degraded: 0, broken: 0, hidden: 0 };
    for (const item of editionItemsPlain) {
        entrySummary.total += item.shareSummary.total;
        entrySummary.healthy += item.shareSummary.healthy;
        entrySummary.degraded += item.shareSummary.degraded;
        entrySummary.broken += item.shareSummary.broken;
        entrySummary.hidden += item.shareSummary.hidden;
    }
    const blockers = [...new Set(editionItemsPlain.flatMap(item => item.blockers))];
    const readbackVerified = binding ? readbackVerifiedFrom(binding.last_readback_result) : null;

    return {
        masterId: aggregate.master.id,
        title: aggregate.master.title,
        masterStatus: aggregate.master.status,
        masterStage,
        siteKey: binding?.site_key ?? siteKey,
        dataStatus: readbackVerified === null ? 'unknown' : 'fresh',
        online: binding
            ? {
                siteKey: binding.site_key,
                url: binding.canonical_url,
                visibility: binding.state,
                appliedRevision: Number(binding.applied_revision),
                publishRevision: Number(binding.publish_revision),
                onlineRevision: Number(binding.applied_revision) > 0 ? Number(binding.applied_revision) : null,
                pendingRevision: Number(binding.publish_revision) > Number(binding.applied_revision)
                    ? Number(binding.publish_revision)
                    : null,
                readbackVerified,
                lastReadbackAt: binding.last_readback_at?.toISOString() ?? null,
                manualUnpublished: binding.manual_unpublished_at !== null,
                frozen: binding.frozen_at !== null,
            }
            : null,
        editions: editionItems,
        entries: entrySummary,
        blockers,
        taskRefs: {
            bindingId: binding?.id ?? null,
            processingJobIds: editionItemsPlain.flatMap(item =>
                aggregate.editions.get(item.editionId)?.processingJobIds ?? []),
            distributionTargetIds: editionItemsPlain.flatMap(item =>
                aggregate.editions.get(item.editionId)?.distributionTargetIds ?? []),
        },
        lastUpdatedAt: aggregate.master.updated_at.toISOString(),
    };
}
