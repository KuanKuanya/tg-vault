import type { Pool, PoolClient } from 'pg';
import { pool } from '../../db/index.js';
import { resolveDistributionAccountState } from './distributionAccountGate.js';

/**
 * M7-S2 多账号配额服务（总方案 §15.1 M7 规模化运营、§10.1 多网盘分发、§10.5 配额与预算、§15.2 通用门禁）。
 *
 * 职责边界：
 * - 只做「挑选账号 / 预留配额 / 释放配额 / 可写性断言」四件事，全部落在既有表上：
 *   `storage_accounts`（唯一账号表）与 `resource_account_quota_ledger`（每日配额台账）；
 * - 不新建第二套分发状态机：`resource_distribution_plans` / `resource_distribution_targets` /
 *   `resource_distribution_files` 仍是唯一的分发状态机，本服务只提供账号侧的容量闸门；
 * - 只做数据库操作，绝不在事务里调用网盘远端接口（服务层与执行层分离）；
 * - **不接入撤回 / 下架 / 清理 / 对账路径**（总方案 §15.2：预算或容量不足时只暂停相关任务/写入，
 *   紧急撤回/投诉/清理优先）。本文件没有任何撤回/下架/清理调用点。
 *
 * 硬约束：
 * - 没有证据不是好证据：账号缺失、状态不对、配额不足一律抛带稳定错误码的错误，绝不静默放行；
 * - 凭据、分享链接与提取码不得进入本服务的返回值、错误信息与日志（`storage_accounts.config` 的内容
 *   在本服务里从不读取，只读配额与状态列）。
 */

/** 稳定错误码：调用方与运维台账按这些码分流，不依赖错误文案。 */
export type StorageAccountQuotaCode =
    | 'ACCOUNT_NOT_FOUND'
    | 'ACCOUNT_DISABLED'
    | 'ACCOUNT_DRAINING'
    | 'ACCOUNT_QUOTA_EXHAUSTED'
    | 'ACCOUNT_DAILY_QUOTA_EXHAUSTED'
    | 'ACCOUNT_TARGET_LIMIT_EXCEEDED'
    | 'NO_PROVIDER_ACCOUNT'
    | 'INVALID_QUOTA_REQUEST'
    | 'ACCOUNT_LIMIT_CONFIG_MISSING';

/** 不可分配的原因（稳定错误码 + 脱敏说明）。 */
export interface AccountSelectionFailure {
    accountId: string | null;
    accountName: string | null;
    provider: string;
    reasonCode: StorageAccountQuotaCode;
    detail: string;
}

/** 服务层错误：携带机器可读 `code` 与 HTTP `statusCode`。 */
export class StorageAccountQuotaError extends Error {
    readonly statusCode: number;
    /** 不可分配的原因清单（挑选失败时附带全部被拒账号的原因）。 */
    readonly failures: AccountSelectionFailure[];

    constructor(message: string, readonly code: StorageAccountQuotaCode, statusCode = 409,
        failures: AccountSelectionFailure[] = []) {
        super(message);
        this.name = 'StorageAccountQuotaError';
        this.statusCode = statusCode;
        this.failures = failures;
    }
}

/** 账号在配额视角下的原始列（不包含 config，避免凭据进入内存与日志）。 */
export interface StorageAccountQuotaRow {
    id: string;
    name: string;
    type: string;
    is_active: boolean | null;
    status: string | null;
    priority: number | null;
    max_concurrent_targets: number | null;
    quota_bytes: string | number | null;
    used_bytes: string | number | null;
    daily_transfer_quota_bytes: string | number | null;
    daily_transfer_used_bytes: string | number | null;
    daily_quota_reset_at: string | Date | null;
}

/** 可参与分发的账号（按挑选顺序）。 */
export interface DistributionAccountCandidate {
    accountId: string;
    accountName: string;
    provider: string;
    priority: number;
    maxConcurrentTargets: number;
    quotaBytes: number | null;
    usedBytes: number;
    remainingBytes: number | null;
    dailyTransferQuotaBytes: number | null;
    dailyTransferUsedBytes: number;
    remainingDailyBytes: number | null;
}

export interface AccountSelectionResult {
    accounts: DistributionAccountCandidate[];
    failures: AccountSelectionFailure[];
}

/** 预留结果（供调用方写进自己的台账；不含任何凭据）。 */
export interface AccountQuotaReservation {
    accountId: string;
    bytes: number;
    quotaDate: string;
    usedBytes: number;
    dailyTransferUsedBytes: number;
}

export interface ReleaseQuotaInput {
    accountId: string;
    bytes: number;
    /** true = 远端已真实写入（占用量保留）；false = 未写入（预留额度归还）。 */
    committed: boolean;
    /** 预留发生时的配额日期；默认按今天处理。跨日释放时必须传入，否则当日计数会被错扣。 */
    quotaDate?: string;
}

const ACCOUNT_COLUMNS = `id, name, type, is_active, status, priority, max_concurrent_targets,
    quota_bytes, used_bytes, daily_transfer_quota_bytes, daily_transfer_used_bytes, daily_quota_reset_at`;

const LEDGER_COLUMNS = 'transferred_bytes, reserved_bytes, used_bytes';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function invalid(message: string): StorageAccountQuotaError {
    return new StorageAccountQuotaError(message, 'INVALID_QUOTA_REQUEST', 400);
}

function accountId(value: unknown): string {
    if (typeof value !== 'string' || !UUID_PATTERN.test(value.trim())) {
        throw invalid('accountId is invalid');
    }
    return value.trim().toLowerCase();
}

function bytes(value: unknown): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
        throw invalid('bytes must be a positive integer');
    }
    return value;
}

/** bigint 列在 pg 里默认是字符串：统一转成安全整数，超范围按不合法处理不得静默截断。 */
function toCount(value: string | number | null | undefined): number | null {
    if (value === null || value === undefined) return null;
    const parsed = typeof value === 'number' ? value : Number(value);
    if (!Number.isSafeInteger(parsed)) throw invalid('storage account quota value is out of range');
    return parsed;
}

function toRequiredCount(value: string | number | null | undefined): number {
    const parsed = toCount(value);
    if (parsed === null) throw invalid('storage account quota value is missing');
    return parsed;
}

/** 每日配额窗口按 UTC 自然日计算（与 `quota_date` 的口径一致）。 */
export function today(): string {
    return new Date().toISOString().slice(0, 10);
}

/** 每日配额是否已过期：`daily_quota_reset_at` 落在今天之前即视为过期（当日计数应清零）。 */
export function isDailyQuotaExpired(resetAt: string | Date | null, currentDay: string): boolean {
    if (!resetAt) return true;
    const value = resetAt instanceof Date ? resetAt : new Date(resetAt);
    if (Number.isNaN(value.getTime())) return true;
    return value.toISOString().slice(0, 10) < currentDay;
}

/**
 * 账号可分配性判定（纯函数，便于单测）。
 *
 * 判定顺序固定：状态 → 启用位 → 容量上限 → 每日流量上限。
 * 返回 null 表示可分配；否则返回稳定原因码。
 */
export function classifyAccountAvailability(row: StorageAccountQuotaRow, currentDay: string): StorageAccountQuotaCode | null {
    // 账号状态判定统一由 `distributionAccountGate` 提供（P0-01 单一真相源）。
    const state = resolveDistributionAccountState(row);
    if (state === 'draining') return 'ACCOUNT_DRAINING';
    if (state === 'disabled') return 'ACCOUNT_DISABLED';
    if (state === 'paused') return 'ACCOUNT_DISABLED';
    // 'unverified'：启用位从未写过，按「未探测过不算停用」处理（既有语义不变）。
    const quota = toCount(row.quota_bytes);
    const used = toRequiredCount(row.used_bytes);
    if (quota !== null && used >= quota) return 'ACCOUNT_QUOTA_EXHAUSTED';
    const dailyQuota = toCount(row.daily_transfer_quota_bytes);
    const dailyUsed = isDailyQuotaExpired(row.daily_quota_reset_at, currentDay)
        ? 0
        : toRequiredCount(row.daily_transfer_used_bytes);
    if (dailyQuota !== null && dailyUsed >= dailyQuota) return 'ACCOUNT_DAILY_QUOTA_EXHAUSTED';
    return null;
}

function candidateOf(row: StorageAccountQuotaRow, currentDay: string): DistributionAccountCandidate {
    const quota = toCount(row.quota_bytes);
    const used = toRequiredCount(row.used_bytes);
    const dailyQuota = toCount(row.daily_transfer_quota_bytes);
    const dailyUsed = isDailyQuotaExpired(row.daily_quota_reset_at, currentDay)
        ? 0
        : toRequiredCount(row.daily_transfer_used_bytes);
    return {
        accountId: String(row.id),
        accountName: String(row.name),
        provider: String(row.type),
        priority: toRequiredCount(row.priority),
        maxConcurrentTargets: toRequiredCount(row.max_concurrent_targets),
        quotaBytes: quota,
        usedBytes: used,
        remainingBytes: quota === null ? null : quota - used,
        dailyTransferQuotaBytes: dailyQuota,
        dailyTransferUsedBytes: dailyUsed,
        remainingDailyBytes: dailyQuota === null ? null : dailyQuota - dailyUsed,
    };
}

function failureOf(row: StorageAccountQuotaRow, reasonCode: StorageAccountQuotaCode): AccountSelectionFailure {
    return {
        accountId: String(row.id),
        accountName: String(row.name),
        provider: String(row.type),
        reasonCode,
        detail: detailOf(reasonCode),
    };
}

function detailOf(reasonCode: StorageAccountQuotaCode): string {
    switch (reasonCode) {
        case 'ACCOUNT_DRAINING': return '账号正在排空：不接新任务，保留在途任务';
        case 'ACCOUNT_DISABLED': return '账号已停用：不参与分发';
        case 'ACCOUNT_QUOTA_EXHAUSTED': return '账号容量上限已用尽';
        case 'ACCOUNT_DAILY_QUOTA_EXHAUSTED': return '账号当日转存流量上限已用尽';
        case 'NO_PROVIDER_ACCOUNT': return '没有登记任何该网盘类型的存储账号';
        case 'ACCOUNT_TARGET_LIMIT_EXCEEDED': return '账号并发分发目标数已达上限';
        case 'ACCOUNT_NOT_FOUND': return '存储账号不存在';
        case 'ACCOUNT_LIMIT_CONFIG_MISSING': return '账号并发/配额配置缺失';
        default: return '请求参数不合法';
    }
}

async function withTransaction<T>(db: Pool, operation: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await db.connect();
    try {
        await client.query('BEGIN');
        const result = await operation(client);
        await client.query('COMMIT');
        return result;
    } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
    } finally {
        client.release();
    }
}

/**
 * 每日配额重置：当日窗口过期时清零当日计数并推进重置时间。
 *
 * 只在持有账号行锁的事务里调用，保证并发预留不会把已清零的计数再次写脏。
 * 返回 true 表示本次确实重置过。
 */
async function resetExpiredDailyQuota(client: PoolClient, row: StorageAccountQuotaRow, currentDay: string): Promise<boolean> {
    if (!isDailyQuotaExpired(row.daily_quota_reset_at, currentDay)) return false;
    const updated = await client.query(`UPDATE storage_accounts
        SET daily_transfer_used_bytes = 0,
            daily_quota_reset_at = date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
        WHERE id = $1 AND (daily_quota_reset_at AT TIME ZONE 'UTC')::date < $2::date`,
    [row.id, currentDay]);
    if (!updated.rowCount) return false;
    row.daily_transfer_used_bytes = 0;
    row.daily_quota_reset_at = new Date();
    return true;
}

/**
 * 挑选可用于分发的存储账号。
 *
 * 规则（固定顺序）：
 * 1. `type` 匹配网盘类型；
 * 2. `status = 'active'` 且 `is_active = true`（`draining` 保留在途但不接新任务，`disabled` 完全退出）；
 * 3. `priority` 数值小者优先，同优先级按创建时间与 ID 稳定排序；
 * 4. 容量上限与当日转存流量上限都还有剩余（上限为 NULL 表示不限）。
 *
 * 没有任何可分配账号时抛错并给出稳定原因码（绝不静默返回空列表）。
 */
export async function selectAccountsForDistribution(
    db: Pool = pool,
    input: { provider: string; count: number },
): Promise<AccountSelectionResult> {
    const provider = typeof input?.provider === 'string' ? input.provider.trim().toLowerCase() : '';
    if (!provider || provider.length > 50) throw invalid('provider is invalid');
    if (!Number.isSafeInteger(input?.count) || input.count < 1 || input.count > 64) throw invalid('count must be an integer between 1 and 64');
    const day = today();
    const rows = await withTransaction(db, async client => {
        const locked = await client.query<StorageAccountQuotaRow>(
            `SELECT ${ACCOUNT_COLUMNS} FROM storage_accounts WHERE type = $1
             ORDER BY priority ASC, created_at ASC, id ASC FOR UPDATE`, [provider]);
        for (const row of locked.rows) await resetExpiredDailyQuota(client, row, day);
        return locked.rows;
    });
    if (!rows.length) {
        const failure: AccountSelectionFailure = {
            accountId: null, accountName: null, provider, reasonCode: 'NO_PROVIDER_ACCOUNT', detail: detailOf('NO_PROVIDER_ACCOUNT'),
        };
        throw new StorageAccountQuotaError(detailOf('NO_PROVIDER_ACCOUNT'), 'NO_PROVIDER_ACCOUNT', 409, [failure]);
    }
    const accounts: DistributionAccountCandidate[] = [];
    const failures: AccountSelectionFailure[] = [];
    for (const row of rows) {
        const reason = classifyAccountAvailability(row, day);
        if (reason) failures.push(failureOf(row, reason));
        else accounts.push(candidateOf(row, day));
    }
    if (!accounts.length) {
        const primary = failures[0]?.reasonCode ?? 'NO_PROVIDER_ACCOUNT';
        throw new StorageAccountQuotaError(detailOf(primary), primary, 409, failures);
    }
    return { accounts: accounts.slice(0, input.count), failures };
}

/**
 * 预留账号配额（原子）。
 *
 * - 同时占用容量上限与当日转存流量上限，避免超卖；
 * - 台账与账号计数在同一事务里更新，并发预留通过账号行锁串行化；
 * - 当日窗口过期时先重置再判断（重置后当日计数归零）。
 */
export async function reserveAccountQuota(
    db: Pool = pool,
    input: { accountId: string; bytes: number },
): Promise<AccountQuotaReservation> {
    const id = accountId(input?.accountId);
    const size = bytes(input?.bytes);
    const day = today();
    return withTransaction(db, async client => {
        const locked = await client.query<StorageAccountQuotaRow>(
            `SELECT ${ACCOUNT_COLUMNS} FROM storage_accounts WHERE id = $1 FOR UPDATE`, [id]);
        const row = locked.rows[0];
        if (!row) throw new StorageAccountQuotaError(detailOf('ACCOUNT_NOT_FOUND'), 'ACCOUNT_NOT_FOUND', 404);
        await resetExpiredDailyQuota(client, row, day);
        const reason = classifyAccountAvailability(row, day);
        if (reason) throw new StorageAccountQuotaError(detailOf(reason), reason, 409);
        const quota = toCount(row.quota_bytes);
        const used = toRequiredCount(row.used_bytes);
        const dailyQuota = toCount(row.daily_transfer_quota_bytes);
        const dailyUsed = toRequiredCount(row.daily_transfer_used_bytes);
        if (quota !== null && used + size > quota) {
            throw new StorageAccountQuotaError(detailOf('ACCOUNT_QUOTA_EXHAUSTED'), 'ACCOUNT_QUOTA_EXHAUSTED', 409);
        }
        if (dailyQuota !== null && dailyUsed + size > dailyQuota) {
            throw new StorageAccountQuotaError(detailOf('ACCOUNT_DAILY_QUOTA_EXHAUSTED'), 'ACCOUNT_DAILY_QUOTA_EXHAUSTED', 409);
        }
        const ledger = await client.query<{ transferred_bytes: string; reserved_bytes: string; used_bytes: string }>(
            `SELECT ${LEDGER_COLUMNS} FROM resource_account_quota_ledger
             WHERE account_id = $1 AND quota_date = $2::date FOR UPDATE`, [id, day]);
        const current = ledger.rows[0];
        const reserved = (current ? toRequiredCount(current.reserved_bytes) : 0) + size;
        const ledgerUsed = (current ? toRequiredCount(current.used_bytes) : 0) + size;
        await client.query(`INSERT INTO resource_account_quota_ledger
            (account_id, quota_date, transferred_bytes, reserved_bytes, used_bytes)
            VALUES ($1, $2::date, 0, $3::bigint, $4::bigint)
            ON CONFLICT (account_id, quota_date) DO UPDATE SET
                reserved_bytes = EXCLUDED.reserved_bytes,
                used_bytes = EXCLUDED.used_bytes,
                updated_at = now()`, [id, day, String(reserved), String(ledgerUsed)]);
        await client.query(`UPDATE storage_accounts SET used_bytes = used_bytes + $2::bigint,
            daily_transfer_used_bytes = daily_transfer_used_bytes + $2::bigint WHERE id = $1`, [id, String(size)]);
        return {
            accountId: id,
            bytes: size,
            quotaDate: day,
            usedBytes: used + size,
            dailyTransferUsedBytes: dailyUsed + size,
        };
    });
}

/**
 * 释放账号配额（原子）。
 *
 * - `committed = true`：远端已真实写入，占用量保留（台账记入 transferred，账号已用容量不变）；
 * - `committed = false`：未写入，预留额度归还（容量与当日计数都回落）；
 * - 跨日释放时按预留日期结算台账，当日计数只在预留日等于今天时才回落。
 *
 * P0-02 幂等与跨日保护：
 * - **幂等**：只释放当日台账里仍然挂着的预留额度（`reserved_bytes`）。同一笔预留被重复释放
 *   不会二次扣减账号计数，也不会二次累加台账的 transferred；
 * - **跨日**：预留日不等于今天时，只归还容量计数，不动当日流量计数（否则会错扣今天的额度）。
 */
export async function releaseAccountQuota(db: Pool = pool, input: ReleaseQuotaInput): Promise<void> {
    const id = accountId(input?.accountId);
    const size = bytes(input?.bytes);
    const day = input?.quotaDate ?? today();
    await withTransaction(db, async client => {
        const locked = await client.query<StorageAccountQuotaRow>(
            `SELECT ${ACCOUNT_COLUMNS} FROM storage_accounts WHERE id = $1 FOR UPDATE`, [id]);
        if (!locked.rows[0]) throw new StorageAccountQuotaError(detailOf('ACCOUNT_NOT_FOUND'), 'ACCOUNT_NOT_FOUND', 404);
        const ledger = await client.query<{ transferred_bytes: string; reserved_bytes: string; used_bytes: string }>(
            `SELECT ${LEDGER_COLUMNS} FROM resource_account_quota_ledger
             WHERE account_id = $1 AND quota_date = $2::date FOR UPDATE`, [id, day]);
        const current = ledger.rows[0];
        // 幂等保护：只释放仍然挂着的预留额度，重复释放不会二次扣减。
        const outstanding = current ? toRequiredCount(current.reserved_bytes) : 0;
        const releasable = Math.min(size, outstanding);
        const transferred = (current ? toRequiredCount(current.transferred_bytes) : 0) + (input.committed ? releasable : 0);
        const reserved = Math.max(0, outstanding - releasable);
        const ledgerUsed = Math.max(0, (current ? toRequiredCount(current.used_bytes) : 0) + (input.committed ? 0 : -releasable));
        await client.query(`INSERT INTO resource_account_quota_ledger
            (account_id, quota_date, transferred_bytes, reserved_bytes, used_bytes)
            VALUES ($1, $2::date, $3::bigint, $4::bigint, $5::bigint)
            ON CONFLICT (account_id, quota_date) DO UPDATE SET
                transferred_bytes = EXCLUDED.transferred_bytes,
                reserved_bytes = EXCLUDED.reserved_bytes,
                used_bytes = EXCLUDED.used_bytes,
                updated_at = now()`, [id, day, String(transferred), String(reserved), String(ledgerUsed)]);
        if (!input.committed && releasable > 0) {
            // 跨日保护：当日流量计数只在预留日等于今天时才回落。
            await client.query(`UPDATE storage_accounts SET
                used_bytes = GREATEST(0, used_bytes - $2::bigint),
                daily_transfer_used_bytes = CASE WHEN $3::date = $4::date
                    THEN GREATEST(0, daily_transfer_used_bytes - $2::bigint)
                    ELSE daily_transfer_used_bytes END
                WHERE id = $1`, [id, String(releasable), day, today()]);
        }
    });
}

/**
 * 断言账号可写（不预留配额）。
 *
 * 任何不满足的条件都抛带稳定错误码的错误：账号不存在、已停用、排空中、容量或当日流量已满。
 * 只读断言不修改任何计数；当日窗口过期时按「当日计数为零」判断（不写库）。
 *
 * P0-02：断言是纯只读操作，因此接受连接池、事务客户端或任何只提供 `query` 的句柄
 * （调用方可能已在事务里，也可能传入窄接口的测试替身）。
 */
export async function assertAccountWritable(
    db: Pool | PoolClient | Pick<Pool, 'query'> | Pick<PoolClient, 'query'> = pool,
    target: string | { accountId: string },
): Promise<DistributionAccountCandidate> {
    const id = accountId(typeof target === 'string' ? target : target?.accountId);
    const day = today();
    const result = await (db as Pick<Pool, 'query'>).query<StorageAccountQuotaRow>(
        `SELECT ${ACCOUNT_COLUMNS} FROM storage_accounts WHERE id = $1`, [id]);
    const row = result.rows[0];
    if (!row) throw new StorageAccountQuotaError(detailOf('ACCOUNT_NOT_FOUND'), 'ACCOUNT_NOT_FOUND', 404);
    const reason = classifyAccountAvailability(row, day);
    if (reason) throw new StorageAccountQuotaError(detailOf(reason), reason, 409);
    return candidateOf(row, day);
}
