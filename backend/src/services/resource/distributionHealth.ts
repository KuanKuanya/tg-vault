import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { transaction } from '../../db/transaction.js';
import { PanError } from '../pan/panErrors.js';
import { DistributionPlanError } from './distributionPlanService.js';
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
    return transaction(database, async client => {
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
        return { targetId, state: 'CREATING_SHARE' };
    });
}
