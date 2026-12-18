import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { transaction } from '../../db/transaction.js';
import { PanError } from '../pan/panErrors.js';
import { DistributionPlanError } from './distributionPlanService.js';
import { buildShareKey, classifyShareCheckOutcome, recordShareHealthCheck } from './shareHealthService.js';
import { recordIncident, createActionReceipt } from './operationIncidentService.js';
import { updatePlanState, type DistributionProvider } from './distributionWorker.js';

export interface DistributionAccount {
    id: string;
    name: string;
    provider: DistributionProvider;
}

interface ShareTarget {
    id: string;
    candidate_id: string;
    plan_id: string;
    task_id: string;
    state: string;
    link_id: string;
    share_id: string;
    share_url: string;
    extraction_code: string | null;
    share_state: string;
    check_token: string | null;
    busy: boolean;
}

function conflict() {
    return new DistributionPlanError('分享状态已变化或检查正在进行，请刷新', 409, 'SHARE_STATE_CONFLICT');
}

async function lockTarget(client: PoolClient, targetId: string, account: DistributionAccount) {
    const result = await client.query<ShareTarget>(`SELECT target.id, plan.candidate_id, target.plan_id,
        target.transfer_task_id AS task_id, target.state, link.id AS link_id, link.share_id, link.share_url,
        link.extraction_code, link.state AS share_state, link.check_token, link.check_expires_at > clock_timestamp() AS busy
        FROM resource_distribution_targets target
        JOIN resource_distribution_plans plan ON plan.id = target.plan_id
        JOIN resource_candidates candidate ON candidate.id = plan.candidate_id
        JOIN resource_asset_sets assets ON assets.id = plan.asset_set_id
        JOIN resource_share_links link ON link.id = (SELECT id FROM resource_share_links WHERE target_id = target.id
            ORDER BY created_at DESC, id DESC LIMIT 1)
        WHERE target.id = $1 AND target.storage_account_id = $2 AND target.provider = $3
            AND candidate.status = 'approved' AND assets.status = 'READY' AND assets.is_current
            AND plan.state NOT IN ('CANCELLED', 'PAUSED') AND target.verified_at IS NOT NULL
        FOR UPDATE OF candidate, assets, plan, target, link`, [targetId, account.id, account.provider.name]);
    if (!result.rows[0]) throw conflict();
    return result.rows[0];
}

async function recordChange(client: PoolClient, target: ShareTarget, action: string, state: string) {
    const changes = { targetId: target.id, planId: target.plan_id, previous: target.share_state, state };
    await client.query(`INSERT INTO resource_reviews (candidate_id, action, changes, from_status, to_status)
        VALUES ($1, $2, $3, 'approved', 'approved')`,
        [target.candidate_id, action, changes]);
}

async function inspectShare(account: DistributionAccount, target: ShareTarget) {
    const timeoutMs = 15_000;
    try {
        const result = await account.provider.checkShare({ accountRef: account.id, requestId: randomUUID(),
            signal: AbortSignal.timeout(timeoutMs), timeoutMs, shareId: target.share_id });
        const { receipt } = result;
        if (receipt.shareId !== target.share_id || receipt.shareUrl !== target.share_url
            || receipt.extractionCode !== target.extraction_code) {
            return { state: 'CHECK_FAILED', error: 'SHARE_RECEIPT_MISMATCH' } as const;
        }
        return { state: result.state === 'HEALTHY' ? 'READY' : result.state, error: null } as const;
    } catch (error) {
        return { state: 'CHECK_FAILED', error: error instanceof PanError ? error.code : 'PROVIDER_UNAVAILABLE' } as const;
    }
}

/**
 * 把检查结论写进分享健康台账（分享健康的唯一权威）。
 *
 * 边界：
 * - 在分发状态事务提交之后写，避免在事务里嵌套写旁路账本；
 * - 台账是旁路账本：写失败只记日志，不得把整个检查判为失败；
 * - 只写结构化事实（状态、目标 ID、候选 ID、错误码），绝不写分享链接或提取码。
 */
async function recordShareHealthOutcome(
    database: Pool,
    account: DistributionAccount,
    target: ShareTarget,
    result: { state: string; error: string | null },
) {
    // 检查异常按「结果未知」处理：没有证据不是坏证据，不得判成终态失效。
    const outcome = classifyShareCheckOutcome({ state: result.state, errorCode: result.error });
    try {
        await recordShareHealthCheck({
            shareKey: buildShareKey({
                scope: 'DISTRIBUTION',
                provider: account.provider.name,
                targetId: target.id,
            }),
            shareScope: 'DISTRIBUTION',
            provider: account.provider.name,
            accountId: account.id,
            targetId: target.id,
            candidateId: target.candidate_id,
            result: outcome.result,
            retryable: outcome.retryable,
            failureClass: outcome.failureClass,
            errorCode: outcome.errorCode,
            detail: {
                state: result.state,
                target_id: target.id,
                candidate_id: target.candidate_id,
                reason: result.error ?? undefined,
            },
            actor: 'service:distribution-health',
        }, database);
    } catch (error) {
        console.error('分享健康台账写入失败:', target.id, error instanceof Error ? error.message : String(error));
    }
}

export async function checkDistributionShare(database: Pool, account: DistributionAccount, targetId: string) {
    const token = randomUUID();
    const target = await transaction(database, async client => {
        const row = await lockTarget(client, targetId, account);
        if (row.state !== 'READY' || row.busy || !['READY', 'CHECK_FAILED'].includes(row.share_state)) throw conflict();
        await client.query(`UPDATE resource_share_links SET check_token = $2,
            check_expires_at = clock_timestamp() + interval '30 seconds' WHERE id = $1`, [row.link_id, token]);
        return row;
    });
    const result = await inspectShare(account, target);
    const checked = await transaction(database, async client => {
        const current = await lockTarget(client, targetId, account);
        if (current.state !== 'READY' || current.link_id !== target.link_id || current.check_token !== token || !current.busy) throw conflict();
        await client.query(`UPDATE resource_share_links SET state = $2, last_checked_at = clock_timestamp(),
            revoked_at = CASE WHEN $2 = 'REVOKED' THEN now() END, last_check_error = $3,
            check_token = NULL, check_expires_at = NULL WHERE id = $1`, [target.link_id, result.state, result.error]);
        if (result.state === 'EXPIRED' || result.state === 'REVOKED') {
            await client.query(`UPDATE resource_distribution_targets SET state = 'BROKEN', last_error_code = 'SHARE_INVALID',
                updated_at = now() WHERE id = $1`, [targetId]);
            await client.query(`UPDATE resource_halo_publish_outbox SET state = 'superseded', updated_at = now()
                WHERE candidate_id = $1 AND state IN ('pending','failed') AND payload->'sources' @> $2::jsonb`,
            [target.candidate_id, JSON.stringify([{ provider: account.provider.name, shareId: target.share_id }])]);
            await updatePlanState(client, target.plan_id);
        }
        if (result.state !== current.share_state) await recordChange(client, current, 'share_health', result.state);
        return { targetId, state: result.state, errorCode: result.error };
    });
    // 健康台账是分享健康的唯一权威：状态事务提交后再写，不在事务里嵌套写。
    await recordShareHealthOutcome(database, account, target, result);
    // 异常中心统一接线：远端明确答复失效（终态）才登记运维事件；
    // 检查异常属于「结果未知」，不得登记成失效事件。
    if (result.state === 'EXPIRED' || result.state === 'REVOKED') {
        await recordShareInvalidIncident(database, account, target, result);
    }
    return checked;
}

/**
 * 分享失效 → 运维事件（异常中心统一接线）。
 *
 * - `stage='SHARE_HEALTH'` 是恢复核验支持的环节：成员按 `share` 登记，
 *   `scopeRef` 为分享内部键，恢复核验据此回读健康台账；
 * - 只有远端**明确答复**失效才登记：检查异常属于结果未知，不得当成失效；
 * - 事件写入失败不得影响检查结论本身。
 */
async function recordShareInvalidIncident(
    database: Pool,
    account: DistributionAccount,
    target: ShareTarget,
    result: { state: string; error: string | null },
): Promise<void> {
    try {
        const shareKey = buildShareKey({
            scope: 'DISTRIBUTION',
            provider: account.provider.name,
            targetId: target.id,
        });
        await recordIncident({
            stage: 'SHARE_HEALTH',
            category: 'SHARE_INVALID',
            title: '分享已失效，需要重建',
            reasonCode: result.error ?? 'SHARE_INVALID',
            reasonDetail: `分享状态 ${result.state}`,
            severity: 'warn',
            scopeRef: shareKey,
            members: [{
                scopeType: 'share',
                scopeId: target.id,
                scopeRef: shareKey,
                impactKind: 'unavailable',
                detail: {
                    state: result.state,
                    provider: account.provider.name,
                    candidateId: target.candidate_id,
                    errorCode: result.error ?? null,
                },
            }],
        }, database);
    } catch (error) {
        console.error('分享失效事件登记失败:', target.id, error instanceof Error ? error.message : String(error));
    }
}

export async function queueShareRepair(database: Pool, account: DistributionAccount, targetId: string, automatic = false) {
    return transaction(database, async client => {
        const target = await lockTarget(client, targetId, account);
        if (target.state !== 'BROKEN' || target.busy || !['BROKEN', 'EXPIRED', 'REVOKED'].includes(target.share_state)
            || (automatic && target.share_state !== 'EXPIRED')) throw conflict();
        const result = await client.query(`UPDATE transfer_tasks SET status = 'pending', stage = 'creating_share',
            error = NULL, retryable = false, progress = 85, finished_at = NULL, updated_at = now(),
            snapshot_version = snapshot_version + 1 WHERE source_type = 'resource_distribution' AND id = $1
            AND status = 'completed' AND NOT cancel_requested AND lease_token IS NULL`, [target.task_id]);
        if (!result.rowCount) throw conflict();
        await client.query(`UPDATE resource_distribution_targets SET state = 'CREATING_SHARE', stage = 'CREATING_SHARE',
            share_operation_id = gen_random_uuid(), retry_count = 0, last_error_code = NULL, last_error = NULL,
            next_attempt_at = now(), updated_at = now() WHERE id = $1`, [targetId]);
        await updatePlanState(client, target.plan_id);
        await recordChange(client, target, automatic ? 'share_auto_repair' : 'share_repair', 'CREATING_SHARE');
        // 操作收据：重建分享是外部写入，重复点击必须复用同一张收据（工作台契约 §7.2）。
        // 收据键与目标绑定：同一目标的同一份修复只登记一次，后续可在工作台凭键回查进度。
        const receipt = await createActionReceipt({
            receiptKey: `repair-share:${targetId}`,
            actionCode: 'REPAIR_SHARE',
            actor: automatic ? 'system' : 'web:operator',
            scopeType: 'share',
            scopeId: targetId,
            idempotencyKey: `repair-share:${targetId}`,
            requestSummary: { provider: account.provider, shareState: target.share_state },
            affectedCount: 1,
        }, client);
        return { targetId, state: 'CREATING_SHARE', receiptKey: receipt.receipt.receiptKey, receiptCreated: receipt.created };
    });
}
