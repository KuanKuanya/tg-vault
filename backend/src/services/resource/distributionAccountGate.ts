import type { Pool, PoolClient } from 'pg';

/**
 * P0-01 统一分发写入检查（总方案 §10.1 多网盘分发、§10.5 配额与预算、§15.2 通用门禁）。
 *
 * 这是「账号能不能接收新的远端写入」的**唯一真相源**：
 * - 状态判定只有这一处实现（`resolveDistributionAccountState`）；
 * - SQL 判定只有这一处实现（`DISTRIBUTION_ACCOUNT_WRITABLE_PREDICATE`）；
 * - 断言只有这一处实现（`assertDistributionAccountWritable`）。
 *
 * 三种「不接新写入」的账号状态：
 * - `paused`   账号被暂停（`is_active = false`）：不接新任务，不影响在途任务；
 * - `draining` 账号在排空（`status = 'draining'`）：不接新任务，保留在途任务；
 * - `disabled` 账号已禁用（`status = 'disabled'`）：完全退出。
 *
 * 硬约束：
 * - 没有证据不是好证据：账号状态不可写时一律明确失败并给稳定错误码，绝不静默放行；
 * - 本闸门只管**新增写入**。撤回、下架、清理、对账路径不受本闸门限制（总方案 §15.2：
 *   「预算或容量不足时只暂停相关任务/写入，紧急撤回/投诉/清理优先」）；
 * - 本模块只读账号的状态与启用位，绝不读取 `storage_accounts.config`（凭据不进内存与日志）。
 */

/** 账号在写入视角下的状态。 */
export type DistributionAccountState =
    | 'active'      // 可接收新写入
    | 'paused'      // 暂停：is_active = false
    | 'unverified'  // 未启用位（NULL）：没有证据证明可写
    | 'draining'    // 排空：status = 'draining'
    | 'disabled';   // 禁用：status 为其它值

/** 写入闸门的稳定错误码。 */
export type DistributionAccountBlockCode =
    | 'ACCOUNT_NOT_FOUND'
    | 'ACCOUNT_PAUSED'
    | 'ACCOUNT_NOT_VERIFIED'
    | 'ACCOUNT_DRAINING'
    | 'ACCOUNT_DISABLED';

/** 闸门判定需要的最小列集合（不含 config，避免凭据进入内存）。 */
export interface DistributionAccountGateRow {
    id: string;
    name: string;
    type: string;
    status: string | null;
    is_active: boolean | null;
}

/** 判定结果。 */
export interface DistributionAccountGate {
    accountId: string;
    accountName: string;
    provider: string;
    state: DistributionAccountState;
    /** true 表示可接收新的远端写入。 */
    writable: boolean;
    /** 不可写时的稳定原因码；可写时为 null。 */
    code: DistributionAccountBlockCode | null;
    /** 不可写时的脱敏说明。 */
    detail: string | null;
}

/**
 * SQL 判定谓词：可接收新写入的账号。
 *
 * 直接嵌进分发 worker 的领取 SQL，保证「账号在运行期被暂停/排空/禁用后，
 * 已排队的目标也不会被领取」，而不是只在建计划时拦一次。
 *
 * 注意语义：`is_active` 必须为 true。NULL（从未启用过）同样不可写——
 * 没有证据证明账号可用时不得发起远端写入。
 */
export const DISTRIBUTION_ACCOUNT_WRITABLE_PREDICATE =
    `account.status = 'active' AND account.is_active = true`;

/** 稳定错误码对应的脱敏说明（不泄露凭据、分享链接与提取码）。 */
export function distributionAccountBlockDetail(code: DistributionAccountBlockCode): string {
    switch (code) {
        case 'ACCOUNT_NOT_FOUND': return '存储账号不存在';
        case 'ACCOUNT_PAUSED': return '存储账号已暂停：不接收新的分发写入';
        case 'ACCOUNT_NOT_VERIFIED': return '存储账号尚未确认启用：不接收新的分发写入';
        case 'ACCOUNT_DRAINING': return '存储账号正在排空：不接收新的分发写入，保留在途任务';
        case 'ACCOUNT_DISABLED': return '存储账号已禁用：不参与分发';
        default: return '存储账号不可写';
    }
}

/**
 * 账号状态判定（纯函数）。
 *
 * 判定顺序固定：`status` → 启用位。
 * - `status = 'draining'` → draining（排空：不接新任务但保留在途）；
 * - `status` 缺省按 active 处理；其它取值 → disabled；
 * - `is_active = false` → paused；`is_active = null` → unverified。
 */
export function resolveDistributionAccountState(row: { status?: string | null; is_active?: boolean | null }): DistributionAccountState {
    const status = String(row?.status ?? 'active').trim().toLowerCase();
    if (status === 'draining') return 'draining';
    if (status !== 'active') return 'disabled';
    if (row?.is_active === false) return 'paused';
    if (row?.is_active === null || row?.is_active === undefined) return 'unverified';
    return 'active';
}

/** 状态 → 写入闸门错误码（可写状态返回 null）。 */
export function distributionAccountBlockCode(state: DistributionAccountState): DistributionAccountBlockCode | null {
    switch (state) {
        case 'active': return null;
        case 'paused': return 'ACCOUNT_PAUSED';
        case 'unverified': return 'ACCOUNT_NOT_VERIFIED';
        case 'draining': return 'ACCOUNT_DRAINING';
        case 'disabled': return 'ACCOUNT_DISABLED';
        default: return 'ACCOUNT_DISABLED';
    }
}

const ACCOUNT_COLUMNS = 'id, name, type, status, is_active';

function gateOf(row: DistributionAccountGateRow): DistributionAccountGate {
    const state = resolveDistributionAccountState(row);
    const code = distributionAccountBlockCode(state);
    return {
        accountId: String(row.id),
        accountName: String(row.name),
        provider: String(row.type),
        state,
        writable: code === null,
        code,
        detail: code ? distributionAccountBlockDetail(code) : null,
    };
}

/**
 * 按已读出的账号行判定写入闸门（纯函数）。
 *
 * 调用方已经拿到账号行时直接用它，避免再查一次库。
 */
export function distributionAccountGateOf(row: DistributionAccountGateRow): DistributionAccountGate {
    return gateOf(row);
}

/** 闸门错误：携带稳定错误码与 HTTP 状态码。 */
export class DistributionAccountGateError extends Error {
    readonly statusCode: number;

    constructor(message: string, readonly code: DistributionAccountBlockCode, readonly accountId: string,
        readonly accountName: string | null = null, statusCode = 409) {
        super(message);
        this.name = 'DistributionAccountGateError';
        this.statusCode = statusCode;
    }
}

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

/** 读取账号状态行；账号不存在时返回 null（由调用方决定是 404 还是跳过）。 */
export async function readDistributionAccountRow(db: Queryable, accountId: string): Promise<DistributionAccountGateRow | null> {
    const result = await db.query<DistributionAccountGateRow>(
        `SELECT ${ACCOUNT_COLUMNS} FROM storage_accounts WHERE id = $1`, [accountId]);
    return result.rows[0] ?? null;
}

/** 读取账号的写入闸门判定结果。账号不存在时返回不可写 + `ACCOUNT_NOT_FOUND`。 */
export async function readDistributionAccountGate(db: Queryable, accountId: string): Promise<DistributionAccountGate> {
    const row = await readDistributionAccountRow(db, accountId);
    if (!row) {
        return {
            accountId, accountName: '', provider: '', state: 'disabled',
            writable: false, code: 'ACCOUNT_NOT_FOUND', detail: distributionAccountBlockDetail('ACCOUNT_NOT_FOUND'),
        };
    }
    return gateOf(row);
}

/**
 * 断言账号可接收新的远端写入。
 *
 * 不可写时抛 `DistributionAccountGateError`（带稳定错误码），绝不静默放行。
 * 读库失败会直接抛出（没有证据不是好证据，不得回落成「可写」）。
 */
export async function assertDistributionAccountWritable(db: Queryable, accountId: string): Promise<DistributionAccountGate> {
    const gate = await readDistributionAccountGate(db, accountId);
    if (!gate.writable) {
        throw new DistributionAccountGateError(gate.detail ?? '存储账号不可写', gate.code!, gate.accountId,
            gate.accountName || null, gate.code === 'ACCOUNT_NOT_FOUND' ? 404 : 409);
    }
    return gate;
}

/**
 * 按分发目标读取写入闸门判定结果。
 *
 * 目标不存在时返回 null（调用方按「目标不存在」处理，不当成账号不可写）。
 */
export async function readDistributionAccountGateByTarget(db: Queryable, targetId: string): Promise<DistributionAccountGate | null> {
    const result = await db.query<{ storage_account_id: string }>(
        `SELECT storage_account_id FROM resource_distribution_targets WHERE id = $1`, [targetId]);
    const accountId = result.rows[0]?.storage_account_id;
    if (!accountId) return null;
    return readDistributionAccountGate(db, String(accountId));
}
