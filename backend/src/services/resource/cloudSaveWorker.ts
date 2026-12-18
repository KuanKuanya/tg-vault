import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { digest, DriveError, type Drive, type Drives, type Proof } from '../pan/cloudSave.js';
import { DriveAccounts } from '../pan/driveAccounts.js';
import { SessionExpired } from '../pan/nativeDrive.js';
import { sharesFor } from './cloudSaveQueue.js';
import {
    assertWriteAllowed,
    commitReservation,
    DEFAULT_VOLUME_KEY,
    getStorageConfig,
    releaseReservation,
    reserveStorage,
    StorageGovernanceError,
} from './storageGovernanceService.js';

type Relay = { provider: Drive; account: string };
interface Task {
    id: string;
    target_provider: Drive;
    target_folder: string;
    stage: string;
    lease_token: string;
    execution_generation: string | number;
    payload: { account: string; candidateId: string; shareHash: string; rule?: string; proof?: Proof; receipt?: boolean;
        relay?: Relay; autoShare?: boolean };
}

function relayRoot() {
    const configured = process.env.CLOUD_SAVE_RELAY_DIR?.trim();
    if (configured) return configured;
    return process.platform !== 'win32' && existsSync('/data') ? '/data/relay' : join(tmpdir(), 'tg-vault-relay');
}

function failureCode(error: unknown, fallback: string) {
    return error instanceof DriveError ? error.code : fallback;
}

function reasonOf(error: unknown) {
    return error instanceof Error ? error.message : String(error);
}

async function execute(client: PoolClient, task: Task, drives: Drives, expire?: (provider: Drive) => Promise<void>) {
    const { id, target_provider: provider, target_folder: folder, payload, lease_token: lease } = task;
    const drive = drives[provider];
    const checking = task.stage === 'checking';
    async function finish(status: string, error?: string) {
        if (status === 'completed' && payload.autoShare) {
            await client.query(`WITH done AS (
                UPDATE transfer_tasks SET status=$3::varchar, stage=$3::varchar, error=$4, retryable=$3::text='failed',
                    completed_items=CASE WHEN $3::text='completed' THEN 1 ELSE 0 END,
                    progress=CASE WHEN $3::text='completed' THEN 100 ELSE 0 END, finished_at=now(),
                    lease_token=NULL, lease_expires_at=NULL
                WHERE source_type='resource_cloud_save' AND id=$1 AND lease_token=$2
                RETURNING id, target_provider, target_folder, payload)
                INSERT INTO resource_cloud_shares (candidate_id, provider, account_label, folder, task_id)
                SELECT (payload->>'candidateId')::uuid, target_provider, payload->>'account', target_folder, id
                FROM done
                WHERE payload->>'candidateId' IS NOT NULL AND payload->>'account' IS NOT NULL
                    AND EXISTS (SELECT 1 FROM resource_candidates c
                        WHERE c.id = (payload->>'candidateId')::uuid AND c.status = 'approved')
                ON CONFLICT (candidate_id, provider) DO NOTHING`, [id, lease, status, error]);
            return;
        }
        await client.query(`UPDATE transfer_tasks SET status=$3::varchar, stage=$3::varchar, error=$4, retryable=$3::text='failed',
            completed_items=CASE WHEN $3::text='completed' THEN 1 ELSE 0 END,
            progress=CASE WHEN $3::text='completed' THEN 100 ELSE 0 END, finished_at=now(), lease_token=NULL, lease_expires_at=NULL
            WHERE source_type='resource_cloud_save' AND id=$1 AND lease_token=$2`, [id, lease, status, error]);
    }
    if (!drive || drive.label !== payload.account) return finish(checking ? 'unknown' : 'failed', 'account');
    if (payload.relay) return executeRelay(client, task, drives, expire, finish);
    let proof = payload.proof;
    if (!checking) {
        const { rows: [candidate] } = await client.query(`SELECT normalized_data->'sources' AS sources FROM resource_candidates c
            WHERE c.id=$1 AND c.status NOT IN ('rejected','duplicate') AND ($2::uuid IS NULL OR EXISTS (
                SELECT 1 FROM resource_cloud_save_rules rule JOIN resource_sources source ON source.id=rule.source_id
                WHERE rule.source_id=c.source_id AND rule.revision=$2 AND source.enabled))`, [payload.candidateId, payload.rule]);
        const share = sharesFor(candidate?.sources, provider).find(item => digest(item) === payload.shareHash);
        if (!share) return finish('cancelled', 'changed');
        try {
            proof = await drive.inspect(share, folder);
        } catch (error) {
            if (error instanceof SessionExpired && expire) {
                await expire(provider);
                await client.query(`UPDATE transfer_tasks SET status='pending', stage='waiting', lease_token=NULL,
                    lease_expires_at=NULL, error='account' WHERE source_type='resource_cloud_save' AND id=$1 AND lease_token=$2`, [id, lease]);
                return;
            }
            console.error('网盘转存检查失败:', id, failureCode(error, 'inspect'), reasonOf(error));
            return finish('failed', failureCode(error, 'inspect'));
        }
        const marked = await client.query(`UPDATE transfer_tasks SET payload=payload || $3::jsonb, stage='saving'
            WHERE source_type='resource_cloud_save' AND id=$1 AND lease_token=$2 AND lease_expires_at>now()`, [id, lease, { proof }]);
        if (!marked.rowCount) return;
        try {
            await drive.save(share, folder, proof);
            await client.query(`UPDATE transfer_tasks SET payload=payload || '{"receipt":true}'::jsonb, stage='checking'
                WHERE source_type='resource_cloud_save' AND id=$1 AND lease_token=$2`, [id, lease]);
        } catch (error) {
            if (error instanceof SessionExpired) await expire?.(provider);
            return finish('unknown', 'receipt');
        }
    }
    if (!proof || (checking && provider === 'baidu' && !proof.digest && !payload.receipt)) return finish('unknown', 'receipt');
    const verified = await drive.verify(folder, proof).catch(async error => {
        if (error instanceof SessionExpired) await expire?.(provider);
        return false;
    });
    return verified ? finish('completed') : finish('unknown', 'verify');
}

async function executeRelay(client: PoolClient, task: Task, drives: Drives, expire: ((provider: Drive) => Promise<void>) | undefined,
    finish: (status: string, error?: string) => Promise<void>) {
    const { id, target_provider: provider, target_folder: folder, payload, lease_token: lease } = task;
    const relay = payload.relay!;
    const target = drives[provider];
    let stage = task.stage;
    let proof = payload.proof;
    if (stage === 'checking') {
        if (!target) return finish('unknown', 'account');
        if (!proof) return finish('unknown', 'receipt');
        const verified = await target.verify(folder, proof).catch(async error => {
            if (error instanceof SessionExpired) await expire?.(provider);
            return false;
        });
        return verified ? finish('completed') : finish('unknown', 'verify');
    }
    const source = drives[relay.provider];
    if (!source || source.label !== relay.account) return finish('failed', 'source_account');
    if (!source.inspect || !source.save || typeof source.download !== 'function' || typeof source.remove !== 'function'
        || typeof target!.prepareTarget !== 'function' || typeof target!.upload !== 'function' || typeof target!.remove !== 'function'
        || typeof target!.verify !== 'function') {
        return finish('failed', 'account');
    }
    const { rows: [candidate] } = await client.query(`SELECT normalized_data->'sources' AS sources FROM resource_candidates c
        WHERE c.id=$1 AND c.status NOT IN ('rejected','duplicate') AND ($2::uuid IS NULL OR EXISTS (
            SELECT 1 FROM resource_cloud_save_rules rule JOIN resource_sources source ON source.id=rule.source_id
            WHERE rule.source_id=c.source_id AND rule.revision=$2 AND source.enabled))`, [payload.candidateId, payload.rule]);
    const share = sharesFor(candidate?.sources, relay.provider).find(item => digest(item) === payload.shareHash);
    if (!share) return finish('cancelled', 'changed');
    const tempFolder = `/_tg-vault-relay-${id.slice(0, 16)}-${String(task.execution_generation)}`;
    if (stage !== 'saving' && stage !== 'relaying') {
        try {
            proof = await source.inspect(share, tempFolder);
        } catch (error) {
            await source.remove?.(tempFolder).catch(() => undefined);
            if (error instanceof SessionExpired) {
                await expire?.(relay.provider);
                return finish('failed', 'source_account');
            }
            console.error('跨网盘中转检查失败:', id, failureCode(error, 'inspect'), reasonOf(error));
            return finish('failed', failureCode(error, 'inspect'));
        }
        try {
            await target!.prepareTarget!(folder);
        } catch (error) {
            await source.remove?.(tempFolder).catch(() => undefined);
            if (error instanceof SessionExpired) {
                await expire?.(provider);
                return finish('failed', 'account');
            }
            console.error('跨网盘中转目标检查失败:', id, failureCode(error, 'target'), reasonOf(error));
            return finish('failed', failureCode(error, 'target'));
        }
        const marked = await client.query(`UPDATE transfer_tasks SET payload=payload || $3::jsonb, stage='saving'
            WHERE source_type='resource_cloud_save' AND id=$1 AND lease_token=$2 AND lease_expires_at>now()`, [id, lease, { proof }]);
        if (!marked.rowCount) return;
        payload.proof = proof;
        stage = 'saving';
    }
    if (stage === 'saving') {
        try {
            await source.save(share, tempFolder, proof);
        } catch (error) {
            await source.remove?.(tempFolder).catch(() => undefined);
            await target!.remove!(folder).catch(() => undefined);
            if (error instanceof SessionExpired) {
                await expire?.(relay.provider);
                return finish('failed', 'source_account');
            }
            console.error('跨网盘中转保存源分享失败:', id, failureCode(error, 'relay_save'), reasonOf(error));
            return finish('failed', 'relay_save');
        }
        const marked = await client.query(`UPDATE transfer_tasks SET stage='relaying'
            WHERE source_type='resource_cloud_save' AND id=$1 AND lease_token=$2 AND lease_expires_at>now()`, [id, lease]);
        if (!marked.rowCount) return;
        stage = 'relaying';
    }
    const localDir = join(relayRoot(), `${id.slice(0, 16)}-${String(task.execution_generation)}`);
    try {
        await mkdir(localDir, { recursive: true });
        try {
            await source.download!(tempFolder, localDir);
        } catch (error) {
            await source.remove?.(tempFolder).catch(() => undefined);
            if (error instanceof SessionExpired) {
                await expire?.(relay.provider);
                return finish('failed', 'source_account');
            }
            console.error('跨网盘中转下载失败:', id, failureCode(error, 'relay_download'), reasonOf(error));
            return finish('failed', failureCode(error, 'relay_download'));
        }
        await source.remove!(tempFolder).catch(() => undefined);
        try {
            await target!.upload!(folder, localDir);
        } catch (error) {
            let cleaned = true;
            await target!.remove!(folder).catch(() => { cleaned = false; });
            if (error instanceof SessionExpired) {
                await expire?.(provider);
                return finish(cleaned ? 'failed' : 'unknown', 'account');
            }
            console.error('跨网盘中转上传失败:', id, failureCode(error, 'relay_upload'), reasonOf(error));
            return finish(cleaned ? 'failed' : 'unknown', failureCode(error, 'relay_upload'));
        }
        const marked = await client.query(`UPDATE transfer_tasks SET payload=payload || '{"receipt":true}'::jsonb, stage='checking'
            WHERE source_type='resource_cloud_save' AND id=$1 AND lease_token=$2`, [id, lease]);
        if (!marked.rowCount) return;
        stage = 'checking';
    } finally {
        await rm(localDir, { recursive: true, force: true }).catch(() => undefined);
    }
    if (!proof || (provider === 'baidu' && !proof.digest && !payload.receipt)) return finish('unknown', 'receipt');
    const verified = await target!.verify(folder, proof).catch(async error => {
        if (error instanceof SessionExpired) await expire?.(provider);
        return false;
    });
    return verified ? finish('completed') : finish('unknown', 'verify');
}

export async function runNextSave(pool: Pool, source: Drives | DriveAccounts) {
    const client = await pool.connect();
    let locked = false;
    let discard = false;
    try {
        locked = (await client.query(`SELECT pg_try_advisory_lock(hashtext('resource_cloud_save')) AS locked`)).rows[0].locked;
        if (!locked) return;
        const { drives, expire } = source instanceof DriveAccounts ? await source.drives(client) : { drives: source, expire: undefined };
        await client.query(`UPDATE transfer_tasks SET status='unknown', stage='unknown', error='receipt', lease_token=NULL,
            lease_expires_at=NULL, finished_at=now() WHERE source_type='resource_cloud_save' AND status='running' AND lease_expires_at<=now()`);
        // 存储闸门：高水位只暂停新的写入，任务不被领取，原因记在错误码上（不是远端失败）。
        // 没有观测记录时闸门放行：没有证据不等于高水位。
        const allowance = await assertWriteAllowed('distribution', client);
        if (!allowance.allowed) {
            await client.query(`UPDATE transfer_tasks SET error=$1, retryable=true, updated_at=now()
                WHERE source_type='resource_cloud_save' AND status='pending'
                  AND (lease_token IS NULL OR lease_expires_at<=now())`,
            [allowance.code ?? 'STORAGE_WRITE_PAUSED']);
            return;
        }
        const { rows: [task] } = await client.query<Task>(`UPDATE transfer_tasks SET status='running',
            stage=CASE WHEN stage='recheck' THEN 'checking' ELSE 'inspecting' END, started_at=now(),
            execution_generation=execution_generation+1, error=NULL, lease_token=gen_random_uuid(), lease_expires_at=now()+interval '8 minutes'
            WHERE source_type='resource_cloud_save' AND id=(SELECT id FROM transfer_tasks WHERE source_type='resource_cloud_save'
                AND status='pending' AND target_provider=ANY($1::text[])
                AND (payload->'relay' IS NULL OR payload->'relay'->>'provider'=ANY($1::text[]))
                ORDER BY updated_at,id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`, [Object.keys(drives)]);
        if (!task) return;
        // 领取之后预留卷空间：幂等键带执行代数，同一次执行不会重复占用。
        const reservation = await reserveCloudSaveStorage(client, task);
        if (!reservation.ok) {
            await client.query(`UPDATE transfer_tasks SET status='pending', stage='waiting', error=$2, retryable=true,
                lease_token=NULL, lease_expires_at=NULL, updated_at=now()
                WHERE source_type='resource_cloud_save' AND id=$1 AND lease_token=$3`,
            [task.id, reservation.code, task.lease_token]);
            return;
        }
        const heartbeat = setInterval(() => {
            void client.query(`UPDATE transfer_tasks SET lease_expires_at=now()+interval '8 minutes'
                WHERE source_type='resource_cloud_save' AND id=$1 AND lease_token=$2 AND status='running'`,
            [task.id, task.lease_token]).catch(() => undefined);
        }, 60_000);
        heartbeat.unref();
        try {
            await execute(client, task, drives, expire);
        } finally {
            clearInterval(heartbeat);
        }
        const { rows: [settled] } = await client.query<{ status: string }>(
            `SELECT status FROM transfer_tasks WHERE source_type='resource_cloud_save' AND id=$1`, [task.id]);
        if (settled?.status === 'completed') {
            await commitReservation(reservation.id, client);
        } else {
            await releaseReservation(reservation.id, client, { reason: `cloud_save_${settled?.status ?? 'unknown'}` })
                .catch(() => undefined);
        }
    } finally {
        if (locked) await client.query(`SELECT pg_advisory_unlock(hashtext('resource_cloud_save'))`).catch(() => { discard = true; });
        client.release(discard);
    }
}

/**
 * 网盘转存的卷预留。
 *
 * - 幂等键 `distribution:cloud-save:<任务 id>:<执行代数>`：同一次执行重复调用不会重复占用；
 * - 转存前的真实体积不可知，按单任务预留额度作为最坏输出估算；
 * - 预留失败不发起远端写入，由调用方把任务放回等待队列。
 */
async function reserveCloudSaveStorage(client: PoolClient, task: Task): Promise<{ ok: true; id: string } | { ok: false; code: string }> {
    const config = await getStorageConfig(DEFAULT_VOLUME_KEY, client);
    try {
        const reservation = await reserveStorage({
            volumeKey: DEFAULT_VOLUME_KEY,
            ownerType: 'distribution',
            ownerId: task.id,
            estimatedInputBytes: 0,
            estimatedOutputBytes: Math.max(0, config.perTaskReservationBytes),
            idempotencyKey: `distribution:cloud-save:${task.id}:${task.execution_generation}`,
        }, client);
        return { ok: true, id: reservation.id };
    } catch (error) {
        return { ok: false, code: error instanceof StorageGovernanceError ? error.code : 'STORAGE_RESERVATION_FAILED' };
    }
}

export function startCloudSaves(pool: Pool, drives: DriveAccounts) {
    let running: Promise<void> | undefined;
    const timer = setInterval(() => {
        if (!running) running = runNextSave(pool, drives).catch(error => console.error('网盘转存任务执行异常:', reasonOf(error)))
            .finally(() => { running = undefined; });
    }, 15_000);
    timer.unref();
    return { stop: async () => { clearInterval(timer); await running; } };
}
