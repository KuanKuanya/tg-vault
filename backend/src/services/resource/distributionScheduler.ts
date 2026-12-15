import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import type { Pool } from 'pg';
import { checkDistributionShare, queueShareRepair, type DistributionAccount } from './distributionHealth.js';
import { processDistributionStep } from './distributionWorker.js';
import { readLocalFile } from './localAssetImport.js';

type FileReader = Parameters<typeof processDistributionStep>[3];

async function dueTarget(database: Pool, account: DistributionAccount) {
    const result = await database.query<{ id: string }>(`SELECT target.id
        FROM resource_distribution_targets target
        JOIN resource_distribution_plans plan ON plan.id = target.plan_id
        JOIN transfer_tasks task ON task.source_type = target.transfer_task_source_type AND task.id = target.transfer_task_id
        WHERE target.storage_account_id = $1 AND target.provider = $2
            AND plan.state IN ('QUEUED','RUNNING','PARTIAL_READY')
            AND target.state NOT IN ('READY','BROKEN','FAILED_FINAL')
            AND task.status IN ('pending','running','failed','cancelled')
            AND (task.cancel_requested OR task.status = 'cancelled' OR (target.next_attempt_at <= now()
                AND (task.lease_token IS NULL OR task.lease_expires_at <= now())))
        ORDER BY task.cancel_requested DESC, target.next_attempt_at, target.updated_at, target.id LIMIT 1`,
    [account.id, account.provider.name]);
    return result.rows[0];
}

async function dueShare(database: Pool, account: DistributionAccount) {
    const result = await database.query<{ id: string; state: string }>(`SELECT target.id, link.state
        FROM resource_distribution_targets target
        JOIN resource_distribution_plans plan ON plan.id = target.plan_id
        JOIN resource_candidates candidate ON candidate.id = plan.candidate_id
        JOIN resource_asset_sets assets ON assets.id = plan.asset_set_id
        CROSS JOIN LATERAL (SELECT state, last_checked_at, check_expires_at FROM resource_share_links
            WHERE target_id = target.id ORDER BY created_at DESC, id DESC LIMIT 1) link
        WHERE target.storage_account_id = $1 AND target.provider = $2
            AND candidate.status = 'approved' AND assets.is_current AND assets.status = 'READY'
            AND plan.state NOT IN ('PAUSED','CANCELLED') AND (link.check_expires_at IS NULL OR link.check_expires_at <= now())
            AND ((target.state = 'READY' AND link.state IN ('READY','CHECK_FAILED')
                AND link.last_checked_at <= now() - CASE WHEN link.state = 'READY' THEN interval '6 hours' ELSE interval '10 minutes' END)
                OR (target.state = 'BROKEN' AND link.state = 'EXPIRED'))
        ORDER BY link.last_checked_at, target.id LIMIT 1`, [account.id, account.provider.name]);
    return result.rows[0];
}

export async function runDistributionTick(database: Pool, account: DistributionAccount, readFile: FileReader = readLocalFile) {
    const token = randomUUID();
    const acquired = await database.query(`INSERT INTO resource_distribution_schedule AS schedule
        (account_id, lease_token, lease_expires_at) VALUES ($1, $2, clock_timestamp() + interval '70 seconds')
        ON CONFLICT (account_id) DO UPDATE SET lease_token = EXCLUDED.lease_token, lease_expires_at = EXCLUDED.lease_expires_at
        WHERE schedule.available_at <= now() AND (schedule.lease_token IS NULL OR schedule.lease_expires_at <= now())`,
    [account.id, token]);
    if (!acquired.rowCount) return 'busy';
    let pauseUntil: Date | null = null;
    try {
        const share = await dueShare(database, account);
        if (share) {
            if (share.state === 'EXPIRED') return (await queueShareRepair(database, account, share.id, true)).state;
            const checked = await checkDistributionShare(database, account, share.id);
            if (checked.errorCode === 'RATE_LIMITED') pauseUntil = new Date(Date.now() + 60_000);
            return checked.state;
        }
        const target = await dueTarget(database, account);
        if (!target) return 'idle';
        const state = await processDistributionStep(database, target.id, account.provider, readFile);
        if (state === 'FAILED_RETRYABLE' || state === 'FAILED_FINAL') {
            const result = await database.query(`SELECT greatest(next_attempt_at, now() + interval '2 seconds') AS until
                FROM resource_distribution_targets WHERE id = $1 AND last_error_code = 'RATE_LIMITED'`, [target.id]);
            pauseUntil = result.rows[0]?.until ?? null;
        }
        return state;
    } finally {
        await database.query(`UPDATE resource_distribution_schedule SET lease_token = NULL, lease_expires_at = NULL,
            available_at = COALESCE($3, now()) WHERE account_id = $1 AND lease_token = $2`, [account.id, token, pauseUntil]);
    }
}

export function startDistributionScheduler(database: Pool, accounts: DistributionAccount[]) {
    const controller = new AbortController();
    const { signal } = controller;
    async function run(account: DistributionAccount) {
        let backoff = 1000;
        while (!signal.aborted) {
            let delay: number;
            try {
                const state = await runDistributionTick(database, account);
                delay = state === 'idle' || state === 'busy' ? 2000 : 250;
                backoff = 1000;
            } catch {
                console.error('网盘调度暂时失败，将退避重试', account.provider.name);
                delay = backoff;
                backoff = Math.min(backoff * 2, 60_000);
            }
            if (!signal.aborted) await wait(delay, undefined, { signal, ref: false }).catch(() => undefined);
        }
    }
    const workers = accounts.map(run);
    return { accounts, async stop() { controller.abort(); await Promise.all(workers); } };
}
