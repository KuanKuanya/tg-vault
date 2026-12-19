import { setTimeout as delay } from 'node:timers/promises';
import type { Pool } from 'pg';
import { DriveError, type Drive, type Drives, type OwnShare } from '../pan/cloudSave.js';
import { DriveAccounts } from '../pan/driveAccounts.js';
import { SessionExpired } from '../pan/nativeDrive.js';
import { createHaloPublishEvent } from './haloPublishOutbox.js';
import { isHaloSyncEnabled } from './haloSyncSettings.js';
import {
    buildShareKey,
    classifyShareOutcome,
    recordShareHealthCheck,
    type ShareCheckOutcome,
} from './shareHealthService.js';
import { assertNotFrozen, FreezeBlockedError, resolveCandidateFreezeScopes } from './freezeGate.js';
import { readLegacyAccountWriteBlock, readSourceWriteBlock } from './writeGate.js';

interface ShareRow {
    id: string;
    candidate_id: string;
    provider: Drive;
    account_label: string;
    folder: string;
    task_id: string;
    state: string;
    share_url: string | null;
    share_id: string | null;
    extraction_code: string | null;
    attempts: number;
    lease_token: string;
}

function failureCode(error: unknown, fallback: string) {
    return error instanceof DriveError ? error.code : fallback;
}

function reasonOf(error: unknown) {
    return error instanceof Error ? error.message : String(error);
}

/**
 * 自有分享失败时的默认健康结论。
 *
 * 规则：结果未知（unknown/unverified）只降级；明确失败按错误码分类，
 * 只有远端明确答复失效才落终态——失败绝不写健康（总方案 §10.4、§10.5）。
 */
function defaultShareHealth(state: string, code: string | null): ShareCheckOutcome | null {
    // 候选未通过审核：分享从未创建，没有可检查的对象。
    if (state === 'removed') return null;
    if (state === 'unknown' || state === 'unverified') {
        return { result: 'UNKNOWN', retryable: true, failureClass: 'RETRYABLE', errorCode: code ?? null };
    }
    const classified = classifyShareOutcome({ healthy: false, errorCode: code });
    return {
        result: classified.result,
        retryable: classified.retryable,
        failureClass: classified.failureClass,
        errorCode: code ?? null,
    };
}

/**
 * 把自有分享的健康结论写进分享健康台账（分享健康的唯一权威）。
 *
 * 边界：台账是旁路账本，写失败只记日志，不得让分享任务失败；
 * 只写结构化事实（状态、候选 ID、错误码），绝不写分享链接或提取码。
 */
async function recordOwnShareHealth(
    database: Pool,
    share: { provider: Drive; candidate_id: string },
    outcome: ShareCheckOutcome,
    detail: Record<string, unknown>,
): Promise<void> {
    try {
        await recordShareHealthCheck({
            shareKey: buildShareKey({
                scope: 'CLOUD',
                provider: share.provider,
                candidateId: share.candidate_id,
            }),
            shareScope: 'CLOUD',
            provider: share.provider,
            candidateId: share.candidate_id,
            result: outcome.result,
            retryable: outcome.retryable,
            failureClass: outcome.failureClass,
            errorCode: outcome.errorCode,
            detail,
            actor: 'service:own-share-worker',
        }, database);
    } catch (error) {
        console.error('自有分享健康台账写入失败:', share.candidate_id, reasonOf(error));
    }
}

export async function runNextCloudShare(pool: Pool, source: Drives | DriveAccounts) {
    const client = await pool.connect();
    let locked = false;
    let discard = false;
    try {
        locked = (await client.query(`SELECT pg_try_advisory_lock(hashtext('resource_cloud_share')) AS locked`)).rows[0].locked;
        if (!locked) return;
        const { drives, expire } = source instanceof DriveAccounts ? await source.drives(client) : { drives: source, expire: undefined };
        await client.query(`UPDATE resource_cloud_shares SET state=CASE WHEN share_url IS NULL THEN 'unknown' ELSE 'unverified' END,
            last_error_code=COALESCE(last_error_code, 'receipt'), available_at=CASE WHEN share_url IS NULL THEN available_at ELSE now() END,
            lease_token=NULL, lease_expires_at=NULL, updated_at=now()
            WHERE state='creating' AND lease_expires_at<=now()`);
        const { rows: [claimed] } = await client.query<ShareRow>(`UPDATE resource_cloud_shares SET state='creating',
            attempts=attempts+1, lease_token=gen_random_uuid(), lease_expires_at=now()+interval '4 minutes',
            last_error_code=NULL, last_error=NULL, updated_at=now()
            WHERE id = (SELECT id FROM resource_cloud_shares WHERE state IN ('pending', 'unverified') AND available_at<=now()
                ORDER BY available_at, created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED)
            RETURNING *`);
        if (!claimed) return;
        const lease = claimed.lease_token;
        const release = async (state: string, code: string | null, message: string | null, waitMs = 0,
            health?: ShareCheckOutcome) => {
            await client.query(`UPDATE resource_cloud_shares SET state=$3, lease_token=NULL, lease_expires_at=NULL,
                last_error_code=$4, last_error=$5,
                available_at=CASE WHEN $6::bigint > 0 THEN now() + ($6::bigint * interval '1 millisecond') ELSE available_at END,
                updated_at=now() WHERE id=$1 AND lease_token=$2`,
            [claimed.id, lease, state, code, message, waitMs]);
            // 失败出口统一落健康结论：结果未知或终态失效，绝不写健康。
            const outcome = health ?? defaultShareHealth(state, code);
            if (outcome) {
                await recordOwnShareHealth(pool, claimed, outcome, {
                    state,
                    candidate_id: claimed.candidate_id,
                    reason: code ?? undefined,
                });
            }
        };
        const drive = drives[claimed.provider];
        if (!drive || drive.label !== claimed.account_label
            || typeof drive.createOwnShare !== 'function' || typeof drive.verifyOwnShare !== 'function') {
            // 没有可用能力：结果未知（可重试），不是终态失效。
            await release('failed', 'account', 'drive', 0,
                { result: 'UNKNOWN', retryable: true, failureClass: 'RETRYABLE', errorCode: 'account' });
            return;
        }
        const { rows: [candidate] } = await client.query<{ title: string; status: string; source_id: string | null }>(
            'SELECT title, status, source_id FROM resource_candidates WHERE id=$1', [claimed.candidate_id]);
        if (!candidate || candidate.status !== 'approved') {
            await release('removed', 'candidate', 'Candidate is not approved');
            return;
        }
        // P0-02：冻结的内容不得继续创建自有分享（已排队但尚未创建的分享同样阻断）。
        try {
            await assertNotFrozen(client, await resolveCandidateFreezeScopes(client, claimed.candidate_id));
        } catch (error) {
            if (error instanceof FreezeBlockedError) {
                await release('failed', 'FROZEN_BLOCKED', 'Content is frozen', 0,
                    { result: 'UNKNOWN', retryable: true, failureClass: 'RETRYABLE', errorCode: 'FROZEN_BLOCKED' });
                return;
            }
            throw error;
        }
        // P0-02：来源暂停闸门。来源被暂停（enabled = false）或 automation gate 为 paused 时，
        // 已排队但尚未创建的分享同样不得发起远端写入。
        if (candidate.source_id) {
            const paused = await readSourceWriteBlock(client, candidate.source_id);
            if (paused) {
                await release('unverified', paused, 'Source is paused', 60_000,
                    { result: 'UNKNOWN', retryable: true, failureClass: 'RETRYABLE', errorCode: paused });
                return;
            }
        }
        // P0-02：账号可写性闸门。自有分享的账号登记在 `system_settings['resource_cloud_account_*']`，
        // 与 `storage_accounts` 是两套账号体系——在 `storage_accounts` 上暂停账号对旧路径同样生效。
        const accountBlocked = await readLegacyAccountWriteBlock(client, {
            provider: claimed.provider, label: claimed.account_label,
        });
        if (accountBlocked) {
            await release('unverified', accountBlocked, 'Storage account cannot accept new writes', 60_000,
                { result: 'UNKNOWN', retryable: true, failureClass: 'RETRYABLE', errorCode: accountBlocked });
            return;
        }
        let share: OwnShare | null = claimed.share_url
            ? { provider: claimed.provider, url: claimed.share_url, shareId: claimed.share_id, extractionCode: claimed.extraction_code }
            : null;
        if (!share) {
            try {
                share = await drive.createOwnShare(claimed.folder, candidate.title);
            } catch (error) {
                if (error instanceof SessionExpired) {
                    await expire?.(claimed.provider);
                    // 账号会话失效：终态失效类（总方案 §10.4 的四类失效之一）。
                    await release('failed', 'account', 'drive', 0,
                        { result: 'SESSION_EXPIRED', retryable: false, failureClass: 'FINAL', errorCode: 'account' });
                    return;
                }
                const code = failureCode(error, 'share_create');
                const message = reasonOf(error);
                console.error('自有分享创建失败:', claimed.id, code, message);
                await release(code === 'share_create_unknown' ? 'unknown' : 'failed', code, message);
                return;
            }
            const saved = await client.query(`UPDATE resource_cloud_shares SET share_url=$3, share_id=$4,
                extraction_code=$5, share_revision=gen_random_uuid(), updated_at=now()
                WHERE id=$1 AND lease_token=$2`, [claimed.id, lease, share.url, share.shareId, share.extractionCode]);
            if (!saved.rowCount) return;
        }
        let verified = false;
        let verifyError: unknown;
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                await drive.verifyOwnShare(share);
                verified = true;
                break;
            } catch (error) {
                verifyError = error;
                if (error instanceof SessionExpired) {
                    await expire?.(claimed.provider);
                    break;
                }
                if (attempt < 2) await delay(1_000 * (attempt + 1));
            }
        }
        if (!verified) {
            if (verifyError instanceof SessionExpired) {
                await expire?.(claimed.provider);
                // 账号会话失效：终态失效类。
                await release('failed', 'account', 'drive', 0,
                    { result: 'SESSION_EXPIRED', retryable: false, failureClass: 'FINAL', errorCode: 'account' });
                return;
            }
            const code = failureCode(verifyError, 'share_verify');
            const message = reasonOf(verifyError);
            console.error('自有分享校验失败:', claimed.id, code, message);
            if (claimed.attempts >= 5) {
                await release('failed', code, message);
            } else {
                const waitMs = Math.min(30 * 60_000, 30_000 * 2 ** Math.max(0, claimed.attempts - 1));
                await release('unverified', code, message, waitMs);
            }
            return;
        }
        const ready = await client.query(`UPDATE resource_cloud_shares SET state='ready', verified_at=now(),
            lease_token=NULL, lease_expires_at=NULL, last_error_code=NULL, last_error=NULL, updated_at=now()
            WHERE id=$1 AND lease_token=$2 AND state='creating'`, [claimed.id, lease]);
        if (!ready.rowCount) return;
        // 校验通过：把健康结论写进分享健康台账（唯一权威）。
        await recordOwnShareHealth(pool, claimed,
            { result: 'HEALTHY', retryable: false, failureClass: 'NONE', errorCode: null },
            { state: 'ready', candidate_id: claimed.candidate_id });
        try {
            if (await isHaloSyncEnabled(client)) await createHaloPublishEvent(claimed.candidate_id, pool);
        } catch (error) {
            console.error('Halo 发布入队失败:', claimed.id, reasonOf(error));
        }
    } finally {
        if (locked) await client.query(`SELECT pg_advisory_unlock(hashtext('resource_cloud_share'))`).catch(() => { discard = true; });
        client.release(discard);
    }
}

export function startCloudShares(pool: Pool, drives: DriveAccounts) {
    let running: Promise<void> | undefined;
    const timer = setInterval(() => {
        if (!running) running = runNextCloudShare(pool, drives)
            .catch(error => console.error('自有分享任务执行异常:', reasonOf(error)))
            .finally(() => { running = undefined; });
    }, 5_000);
    timer.unref();
    return { stop: async () => { clearInterval(timer); await running; } };
}
