import type { Pool, PoolClient } from 'pg';
import {
    findEffectiveFreezes,
    resolveCandidateFreezeScopes,
    type FreezeScope,
} from './freezeGate.js';
import { readDistributionAccountGate } from './distributionAccountGate.js';
import { assertAccountWritable, StorageAccountQuotaError } from './storageAccountQuotaService.js';

/**
 * P0-02 统一写入闸门（总方案 §16.2 通用门禁）。
 *
 * 本模块是「能不能发起新的对外写入」的**薄封装**：判定逻辑一律来自既有真相源，
 * 这里只负责把各真相源的结论收敛成**同一套稳定错误码**，供调用方分流与落台账。
 *
 * 真相源（不得在本模块重复实现）：
 * - 冻结：`freezeGate.ts`（`resource_freeze_records`，只有 `state = 'frozen'` 生效）；
 * - 账号状态：`distributionAccountGate.ts`（暂停 / 排空 / 禁用 / 未确认启用）；
 * - 账号配额：`storageAccountQuotaService.ts`（容量上限与当日转存上限）；
 * - automation gate：`resource_automation_gate_events`（`mode = 'paused'`）；
 * - 来源暂停：`resource_sources.enabled`。
 *
 * 硬约束：
 * - 没有证据不是好证据：读不到事实一律按「不可写」处理，绝不静默放行；
 * - 闸门只管**新增写入**。撤回、下架、清理与对账路径不受本闸门限制（总方案 §15.2）；
 * - 本模块只读状态列，绝不读取 `storage_accounts.config`（凭据不进内存与日志）。
 */

/** 可传入的数据库句柄：连接池或事务客户端。 */
export type WriteGateDb = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

/**
 * 写入阻断的稳定错误码。
 *
 * 调用方与运维台账按这些码分流，不依赖错误文案；新增码必须显式列出。
 */
export type WriteBlockCode =
    // 冻结（候选 / 主档 / 发行版本 / 来源）
    | 'FROZEN_BLOCKED'
    // 来源侧暂停
    | 'SOURCE_PAUSED'
    | 'AUTOMATION_GATE_PAUSED'
    // 执行路由
    | 'ROUTE_PAUSED'
    | 'ROUTE_DRAINING'
    // 账号状态
    | 'ACCOUNT_NOT_FOUND'
    | 'ACCOUNT_PAUSED'
    | 'ACCOUNT_NOT_VERIFIED'
    | 'ACCOUNT_DRAINING'
    | 'ACCOUNT_DISABLED'
    // 账号配额
    | 'ACCOUNT_QUOTA_EXHAUSTED'
    | 'ACCOUNT_DAILY_QUOTA_EXHAUSTED'
    // legacy 网盘账号（system_settings 账号体系）
    | 'LEGACY_ACCOUNT_NOT_FOUND'
    | 'LEGACY_ACCOUNT_NOT_WRITABLE';

/** 闸门错误：携带稳定错误码与脱敏说明。 */
export class WriteGateError extends Error {
    readonly statusCode = 409;

    constructor(readonly code: WriteBlockCode, message: string, readonly detail: Record<string, unknown> = {}) {
        super(message);
        this.name = 'WriteGateError';
    }
}

/** 稳定错误码对应的脱敏说明（不泄露凭据、分享链接与提取码）。 */
export function writeBlockDetail(code: WriteBlockCode): string {
    switch (code) {
        case 'FROZEN_BLOCKED': return '内容已被冻结，不得继续写入';
        case 'SOURCE_PAUSED': return '来源已暂停，不得继续写入';
        case 'AUTOMATION_GATE_PAUSED': return '自动化闸门处于暂停状态，不得继续写入';
        case 'ROUTE_PAUSED': return '执行路由已暂停，不得继续写入';
        case 'ROUTE_DRAINING': return '执行路由正在切换（draining），不得继续写入';
        case 'ACCOUNT_NOT_FOUND': return '存储账号不存在';
        case 'ACCOUNT_PAUSED': return '存储账号已暂停：不接收新的写入';
        case 'ACCOUNT_NOT_VERIFIED': return '存储账号尚未确认启用：不接收新的写入';
        case 'ACCOUNT_DRAINING': return '存储账号正在排空：不接收新的写入';
        case 'ACCOUNT_DISABLED': return '存储账号已禁用：不参与写入';
        case 'ACCOUNT_QUOTA_EXHAUSTED': return '账号容量上限已用尽';
        case 'ACCOUNT_DAILY_QUOTA_EXHAUSTED': return '账号当日转存流量上限已用尽';
        case 'LEGACY_ACCOUNT_NOT_FOUND': return '网盘账号未登记';
        case 'LEGACY_ACCOUNT_NOT_WRITABLE': return '网盘账号未连接，不得继续写入';
        default: return '写入被闸门阻断';
    }
}

/** 抛出统一的闸门错误。 */
export function writeGateError(code: WriteBlockCode, detail: Record<string, unknown> = {}): WriteGateError {
    return new WriteGateError(code, writeBlockDetail(code), detail);
}

// ---------------------------------------------------------------------------
// 冻结
// ---------------------------------------------------------------------------

/**
 * 候选的写入冻结范围：候选 + 主档 + 发行版本 + 来源。
 *
 * 与 `freezeGate.candidateFrozenPredicate` 的 SQL 口径一致（该谓词覆盖来源范围），
 * 这里把同一口径显式展开，供需要逐条查询的调用方使用。
 */
export async function resolveWriteFreezeScopes(db: WriteGateDb, candidateId: string): Promise<FreezeScope[]> {
    const scopes = await resolveCandidateFreezeScopes(db, candidateId);
    const result = await db.query<{ source_id: string | null }>(
        'SELECT source_id FROM resource_candidates WHERE id = $1', [candidateId]);
    const sourceId = result.rows[0]?.source_id;
    if (sourceId) scopes.push({ scopeType: 'source', scopeId: String(sourceId) });
    return scopes;
}

/**
 * 候选级冻结判定：命中返回 `FROZEN_BLOCKED`，否则返回 null。
 *
 * 判定事实来自 `resource_freeze_records`（`state = 'frozen'`），与 `freezeGate` 完全一致。
 */
export async function readCandidateFreezeBlock(db: WriteGateDb, candidateId: string): Promise<WriteBlockCode | null> {
    if (!candidateId) return null;
    const blocks = await findEffectiveFreezes(db, await resolveWriteFreezeScopes(db, candidateId));
    return blocks.length ? 'FROZEN_BLOCKED' : null;
}

/** 断言候选未被冻结。 */
export async function assertCandidateNotFrozen(db: WriteGateDb, candidateId: string): Promise<void> {
    const block = await readCandidateFreezeBlock(db, candidateId);
    if (block) throw writeGateError(block, { candidateId });
}

// ---------------------------------------------------------------------------
// 来源暂停 + automation gate
// ---------------------------------------------------------------------------

/**
 * 来源写入闸门：来源被暂停（`resource_sources.enabled = false`）或 automation gate
 * 的 global / site:default / source 三层作用域任一为 `paused` 即阻断。
 *
 * automation gate 的判定与 `distributionExecutionService.assertNotPaused` 使用同一张
 * 台账与同一套作用域键（head 指向当前代次的事件）。
 */
export async function readSourceWriteBlock(db: WriteGateDb, sourceId: string): Promise<WriteBlockCode | null> {
    if (!sourceId) return null;
    const scopes = ['global', 'site:default', `source:${sourceId}`];
    const gates = await db.query<{ scope_key: string; mode: string }>(
        `SELECT head.scope_key, event.mode FROM resource_automation_gate_heads head
         JOIN resource_automation_gate_events event
           ON event.scope_key = head.scope_key AND event.gate_version = head.gate_version
         WHERE head.scope_key = ANY($1::text[])`, [scopes]);
    if (gates.rows.some(row => row.mode === 'paused')) return 'AUTOMATION_GATE_PAUSED';
    const source = await db.query<{ enabled: boolean }>(
        'SELECT enabled FROM resource_sources WHERE id = $1', [sourceId]);
    // 来源不存在同样按「不可写」处理：没有证据证明可写时不得发起对外写入。
    if (!source.rows[0]) return 'SOURCE_PAUSED';
    return source.rows[0].enabled ? null : 'SOURCE_PAUSED';
}

/** 断言来源允许新的对外写入。 */
export async function assertSourceAllowsWrite(db: WriteGateDb, sourceId: string): Promise<void> {
    const block = await readSourceWriteBlock(db, sourceId);
    if (block) throw writeGateError(block, { sourceId });
}

// ---------------------------------------------------------------------------
// 账号状态与配额
// ---------------------------------------------------------------------------

/**
 * 账号配额闸门：容量上限或当日转存上限用尽即阻断。
 *
 * 账号状态判定不在这里做（由 `distributionAccountGate` 负责），本函数只回答「配额够不够」。
 */
export async function readAccountQuotaBlock(db: WriteGateDb, accountId: string): Promise<WriteBlockCode | null> {
    if (!accountId) return null;
    try {
        await assertAccountWritable(db, accountId);
        return null;
    } catch (error) {
        if (error instanceof StorageAccountQuotaError) {
            if (error.code === 'ACCOUNT_QUOTA_EXHAUSTED' || error.code === 'ACCOUNT_DAILY_QUOTA_EXHAUSTED') {
                return error.code;
            }
            if (error.code === 'ACCOUNT_NOT_FOUND') return 'ACCOUNT_NOT_FOUND';
            return 'ACCOUNT_DISABLED';
        }
        throw error;
    }
}

/**
 * 账号写入闸门：账号状态（暂停 / 排空 / 禁用 / 未确认启用）与配额任一不满足即阻断。
 *
 * 状态判定来自 `distributionAccountGate`（P0-01 单一真相源），配额判定来自
 * `storageAccountQuotaService`（M7-S2 单一真相源）。
 */
export async function readAccountWriteBlock(db: WriteGateDb, accountId: string): Promise<WriteBlockCode | null> {
    if (!accountId) return null;
    const gate = await readDistributionAccountGate(db, accountId);
    if (!gate.writable) return (gate.code ?? 'ACCOUNT_DISABLED') as WriteBlockCode;
    return readAccountQuotaBlock(db, accountId);
}

/** 断言账号可以接收新的对外写入。 */
export async function assertAccountWriteAllowed(db: WriteGateDb, accountId: string): Promise<void> {
    const block = await readAccountWriteBlock(db, accountId);
    if (block) throw writeGateError(block, { accountId });
}

// ---------------------------------------------------------------------------
// legacy 网盘账号（system_settings 账号体系）
// ---------------------------------------------------------------------------

/** legacy 账号的设置键：`resource_cloud_account_{provider}`。 */
export function legacyAccountSettingKey(provider: string): string {
    return `resource_cloud_account_${provider.trim().toLowerCase()}`;
}

/**
 * legacy 网盘账号的可写判定。
 *
 * legacy 账号登记在 `system_settings['resource_cloud_account_{provider}']`（label / identity / status），
 * 与 `storage_accounts` 是两套账号体系——在 `storage_accounts` 上暂停账号对旧路径原本无效。
 * 判定顺序：
 * 1. 先在 `storage_accounts` 里按同 provider + 同 label（或同 identity）找登记账号：
 *    找到就按账号闸门（暂停 / 排空 / 禁用）与配额判定，**暂停 `storage_accounts` 上的账号对旧路径同样生效**；
 * 2. 找不到登记账号时按 `resource_cloud_account_*` 的 status 判定：只有 `connected` 才可写；
 * 3. 设置本身也不存在 = 内置 legacy 网盘账号（没有账号登记表），驱动实例本身是权威，放行。
 *
 * `storage_accounts.config` 只在 SQL 谓词里参与匹配，凭据不进入进程内存。
 */
export async function readLegacyAccountWriteBlock(
    db: WriteGateDb,
    input: { provider: string; label: string },
): Promise<WriteBlockCode | null> {
    const provider = String(input?.provider ?? '').trim().toLowerCase();
    const label = String(input?.label ?? '').trim();
    if (!provider || !label) return 'LEGACY_ACCOUNT_NOT_FOUND';
    const setting = await db.query<{ value: string }>(
        'SELECT value FROM system_settings WHERE key = $1', [legacyAccountSettingKey(provider)]);
    let status: string | null = null;
    let identity: string | null = null;
    if (setting.rows[0]) {
        try {
            const parsed = JSON.parse(setting.rows[0].value) as { status?: string; identity?: string };
            status = String(parsed?.status ?? '').trim().toLowerCase() || null;
            identity = typeof parsed?.identity === 'string' && parsed.identity.trim() ? parsed.identity.trim() : null;
        } catch {
            return 'LEGACY_ACCOUNT_NOT_WRITABLE';
        }
    }
    const registered = await db.query<{ id: string }>(
        `SELECT id FROM storage_accounts WHERE type = $1
           AND (name = $2 OR ($3::text IS NOT NULL AND config->>'identity' = $3))
         ORDER BY created_at, id LIMIT 1`,
        [provider, label, identity]);
    const accountId = registered.rows[0]?.id ? String(registered.rows[0].id) : null;
    if (accountId) return readAccountWriteBlock(db, accountId);
    if (!setting.rows[0]) return null;
    return status === 'connected' ? null : 'LEGACY_ACCOUNT_NOT_WRITABLE';
}

/** 断言 legacy 网盘账号可以接收新的对外写入。 */
export async function assertLegacyAccountWritable(
    db: WriteGateDb,
    input: { provider: string; label: string },
): Promise<void> {
    const block = await readLegacyAccountWriteBlock(db, input);
    if (block) throw writeGateError(block, { provider: input?.provider, accountLabel: input?.label });
}
