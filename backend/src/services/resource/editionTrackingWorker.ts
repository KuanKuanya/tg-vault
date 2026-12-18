/**
 * M3 断更巡检 worker。
 *
 * 依据：总方案 §7.5「连载追踪与增量更新」——ongoing 且超过配置天数无新增集时标记为 stale
 * 并生成运维事件提醒，不自动删除已有内容或取消发布，来源恢复更新后回到 ongoing；
 * 依据：总方案 §12.2「异常处置与恢复验证」——断更按根因聚合成运维事件，
 * 恢复必须由事件中心的真实核验器确认，不允许用人工说明代替真实核对。
 *
 * 边界：
 * - 只写 `resource_stale_episode_alerts`（由 `evaluateStaleness` 负责）与运维事件，
 *   不动发布绑定、不删除资源；
 * - worker 不直接改事件状态：断更恢复后由 `POST /incidents/:id/recover` 走
 *   `verifyEditionTrackingRecovery` 核验；
 * - 时间一律用数据库时钟；事件与影响摘要里不写分享链接或凭据。
 */

import type { Pool } from 'pg';
import { evaluateStaleness } from './editionTrackingService.js';
import { recordIncident } from './operationIncidentService.js';

/** 断更巡检参数。 */
export interface EditionTrackingWorkerOptions {
    /** 巡检周期（毫秒），默认 1 小时。 */
    intervalMs?: number;
    /** 单轮最多检查的发行版本数，默认 50。 */
    limit?: number;
    /** 断更阈值（天）；缺省时按追更配置（发行版本 → 来源 → 全局）解析。 */
    staleDays?: number;
    /** 来源范围（用于解析追更配置）。 */
    sourceId?: string | null;
}

/** 单轮断更巡检结果。 */
export interface EditionTrackingCycleResult {
    /** 本轮检查的发行版本数。 */
    checked: number;
    /** 判定为断更的发行版本数。 */
    stale: number;
    /** 本轮登记的运维事件数（同一根因只更新原事件）。 */
    incidents: number;
}

const DEFAULT_INTERVAL_MS = 60 * 60_000;
const DEFAULT_LIMIT = 50;

function reasonOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * 执行一轮断更巡检。
 *
 * 只扫描处于 `ongoing` 的发行版本；追更追踪是否启用由 `evaluateStaleness`
 * 按配置（发行版本 → 来源 → 全局）解析，关闭时直接跳过。
 */
export async function runEditionTrackingCycle(
    database: Pool,
    options: EditionTrackingWorkerOptions = {},
): Promise<EditionTrackingCycleResult> {
    const limit = options.limit ?? DEFAULT_LIMIT;
    // 时间一律用数据库时钟，不用应用时钟做持久化时间戳。
    const clock = await database.query<{ now: Date }>('SELECT now() AS now');
    const now = clock.rows[0]?.now ?? new Date();
    const editions = await database.query<{ id: string; label: string; master_title: string }>(
        `SELECT edition.id, edition.label, master.title AS master_title
         FROM resource_editions edition
         JOIN resource_masters master ON master.id = edition.master_id
         WHERE edition.update_status = 'ongoing'
         ORDER BY edition.id ASC LIMIT $1`,
        [limit],
    );
    let stale = 0;
    let incidents = 0;
    for (const edition of editions.rows) {
        try {
            const evaluation = await evaluateStaleness(edition.id, database, {
                now,
                staleDays: options.staleDays,
                sourceId: options.sourceId ?? null,
            });
            if (!evaluation.stale) continue;
            stale += 1;
            // 断更只提醒：登记运维事件，不取消发布、不删除内容。
            // 同一发行版本的断更按 fingerprint 命中未关闭周期 → 更新原事件，不新开事件。
            await recordIncident({
                stage: 'EDITION_TRACKING',
                category: 'STALE_UPDATE',
                title: `发行版本断更：${edition.master_title || edition.label}`,
                reasonCode: 'EDITION_STALE',
                reasonDetail: `超过 ${evaluation.thresholdDays} 天无新增集`,
                severity: 'warn',
                impact: { affectedWorks: 1, delayedUpdates: 1 },
                scopeRef: edition.id,
                members: [{
                    scopeType: 'edition',
                    scopeId: edition.id,
                    scopeRef: edition.id,
                    impactKind: 'delayed',
                }],
            }, database);
            incidents += 1;
        } catch (error) {
            // 单个发行版本失败不影响本轮其它发行版本。
            console.error('断更巡检失败:', edition.id, reasonOf(error));
        }
    }
    return { checked: editions.rows.length, stale, incidents };
}

/** 最近一次启动的断更 worker（供 `stopEditionTrackingWorker` 停止）。 */
let activeWorker: { stop: () => Promise<void> } | null = null;

/**
 * 启动断更巡检 worker。
 *
 * 同一时刻只跑一轮（不重叠执行）；单轮异常只记日志；返回的 `stop` 可停止 worker。
 */
export function startEditionTrackingWorker(
    database: Pool,
    options: EditionTrackingWorkerOptions = {},
): { stop: () => Promise<void> } {
    const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    let running: Promise<unknown> | undefined;
    const timer = setInterval(() => {
        if (running) return;
        running = runEditionTrackingCycle(database, options)
            .catch(error => console.error('断更巡检轮次失败:', reasonOf(error)))
            .finally(() => { running = undefined; });
    }, intervalMs);
    timer.unref();
    const handle = {
        stop: async () => {
            clearInterval(timer);
            if (running) await running;
        },
    };
    activeWorker = handle;
    return handle;
}

/** 停止最近一次启动的断更 worker（未启动时为空操作）。 */
export async function stopEditionTrackingWorker(): Promise<void> {
    if (!activeWorker) return;
    const current = activeWorker;
    activeWorker = null;
    await current.stop();
}
