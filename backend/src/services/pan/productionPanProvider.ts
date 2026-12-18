import type { Pool } from 'pg';
import type { DistributionAccount } from '../resource/distributionHealth.js';
import { resolveDistributionAccountState } from '../resource/distributionAccountGate.js';
import type { PanProvider } from './panProvider.js';

/**
 * 生产分发账号解析（M2 #9：解除 `DISTRIBUTION_ACCEPTANCE_DEMO` 单一门控；M7-S2 补齐可追溯失败）。
 *
 * 分发能力不再由一个环境变量决定「有或没有」：
 * - 验收站（`DISTRIBUTION_ACCEPTANCE_DEMO=true`）使用本机模拟账号，链路完全隔离；
 * - 生产站按真实存储账号解析：账号来自 `storage_accounts`，提供方实现来自工厂注册表。
 *
 * **没有提供方能力就不假装能分发**：当前仓库只有假提供方与验收模拟实现，
 * 因此生产站解析出的账号列表为空——调度器仍然启动（租约回收照常运行），
 * 但不会发起任何远端写入。接入真实网盘实现时只需注册对应工厂，无需再改门控。
 *
 * M7-S2 变化：
 * - 账号筛选同时看 `status`（active/draining/disabled）与 `is_active`：
 *   `draining` 不接新任务但保留在途，`disabled` 完全退出；
 * - 没有工厂、工厂构造失败、账号状态不可用都产出**可追溯的失败记录**（稳定原因码 + 账号标识），
 *   不再只打一条 console.warn 后静默跳过。
 */

/** 生产提供方工厂：按存储账号构造 PanProvider；返回 null 表示该账号暂不可用。 */
export type PanProviderFactory = (account: {
    id: string;
    name: string;
    type: string;
    config: Record<string, unknown>;
}) => PanProvider | null;

/** 提供方工厂注册表：键为存储账号的 `type`（网盘类型）。 */
const PROVIDER_FACTORIES = new Map<string, PanProviderFactory>();

/** 未注册工厂的类型：记录「为什么没有实现」，便于运维排查（不含任何凭据）。 */
const PROVIDER_IMPLEMENTATION_STATUS = new Map<string, { reasonCode: string; detail: string }>();

/** 生产账号解析失败原因码（稳定，可追溯）。 */
export type ProductionAccountFailureCode =
    | 'PROVIDER_NOT_IMPLEMENTED'
    | 'PROVIDER_FACTORY_FAILED'
    | 'ACCOUNT_DISABLED'
    | 'ACCOUNT_DRAINING';

/** 单个账号不可用于生产分发的失败记录。 */
export interface ProductionAccountFailure {
    accountId: string;
    accountName: string;
    type: string;
    reasonCode: ProductionAccountFailureCode;
    detail: string;
}

/** 生产账号解析结果：可用账号 + 失败记录。 */
export interface ProductionDistributionResolution {
    accounts: DistributionAccount[];
    failures: ProductionAccountFailure[];
}

/**
 * 注册生产提供方工厂。
 *
 * 注册后该类型的启用账号会自动进入分发调度，无需再改启动门控。
 */
export function registerPanProviderFactory(type: string, factory: PanProviderFactory): void {
    const key = String(type ?? '').trim().toLowerCase();
    if (!key) throw new Error('提供方类型不能为空');
    if (typeof factory !== 'function') throw new Error('提供方工厂必须是函数');
    PROVIDER_FACTORIES.set(key, factory);
}

/**
 * 记录某个网盘类型「没有生产实现」的原因（由生产工厂注册入口写入）。
 *
 * 重复写入以最后一次为准；只保存稳定原因码与脱敏说明，绝不保存凭据、分享链接或提取码。
 */
export function registerProviderImplementationStatus(type: string, status: { reasonCode: string; detail: string }): void {
    const key = String(type ?? '').trim().toLowerCase();
    if (!key) throw new Error('提供方类型不能为空');
    PROVIDER_IMPLEMENTATION_STATUS.set(key, { reasonCode: status.reasonCode, detail: status.detail });
}

/** 查询某个网盘类型的实现状态；未登记时返回 null。 */
export function providerImplementationStatus(type: string): { reasonCode: string; detail: string } | null {
    return PROVIDER_IMPLEMENTATION_STATUS.get(String(type ?? '').trim().toLowerCase()) ?? null;
}

/** 当前已注册的生产提供方类型。 */
export function registeredPanProviderTypes(): string[] {
    return [...PROVIDER_FACTORIES.keys()].sort();
}

/**
 * 解析生产分发账号（含失败记录）。
 *
 * 只取启用且状态为 active 的存储账号；账号没有可用的生产提供方实现时记录失败并跳过，
 * 绝不因为「账号存在」就假设「可以远端写入」。
 */
export async function resolveProductionDistributionAccountsWithFailures(db: Pool): Promise<ProductionDistributionResolution> {
    const result = await db.query<{ id: string; name: string; type: string; config: unknown; status: string | null; is_active: boolean | null }>(
        `SELECT id, name, type, config, status, is_active FROM storage_accounts ORDER BY created_at, id`,
    );
    const accounts: DistributionAccount[] = [];
    const failures: ProductionAccountFailure[] = [];
    for (const row of result.rows) {
        const type = String(row.type ?? '').trim().toLowerCase();
        // P0-01：账号状态判定统一由 `distributionAccountGate` 提供（单一真相源）。
        const state = resolveDistributionAccountState({ status: row.status, is_active: row.is_active });
        if (state === 'draining') {
            failures.push({
                accountId: String(row.id), accountName: row.name, type,
                reasonCode: 'ACCOUNT_DRAINING',
                detail: '账号正在排空：不接新任务，保留在途任务',
            });
            continue;
        }
        if (state !== 'active') {
            failures.push({
                accountId: String(row.id), accountName: row.name, type, reasonCode: 'ACCOUNT_DISABLED',
                detail: state === 'paused' ? '账号已暂停：不参与分发' : '账号未启用：不参与分发',
            });
            continue;
        }
        const factory = PROVIDER_FACTORIES.get(type);
        if (!factory) {
            const known = providerImplementationStatus(type);
            failures.push({
                accountId: String(row.id), accountName: row.name, type,
                reasonCode: 'PROVIDER_NOT_IMPLEMENTED',
                detail: known?.detail ?? `网盘类型 ${type || '(未填写)'} 没有注册生产提供方工厂：不会发起远端写入`,
            });
            continue;
        }
        const config = row.config && typeof row.config === 'object' && !Array.isArray(row.config)
            ? row.config as Record<string, unknown>
            : {};
        let provider: PanProvider | null = null;
        try {
            provider = factory({ id: String(row.id), name: row.name, type, config });
        } catch (error) {
            failures.push({
                accountId: String(row.id), accountName: row.name, type, reasonCode: 'PROVIDER_FACTORY_FAILED',
                detail: '生产提供方构造失败',
            });
            console.error(`存储账号「${row.name}」的生产提供方构造失败:`, error instanceof Error ? error.message : String(error));
            continue;
        }
        if (!provider) {
            failures.push({
                accountId: String(row.id), accountName: row.name, type, reasonCode: 'PROVIDER_NOT_IMPLEMENTED',
                detail: '生产提供方工厂没有为该账号构造出可用实现',
            });
            continue;
        }
        accounts.push({ id: String(row.id), name: row.name, provider });
    }
    if (failures.length) {
        // 只记录结构化事实（原因码 + 账号标识），绝不记录凭据、分享链接或提取码。
        console.warn(`生产分发账号解析：${failures.length} 个账号不可用`,
            JSON.stringify(failures.map(failure => ({
                accountId: failure.accountId, type: failure.type, reasonCode: failure.reasonCode,
            }))));
    }
    return { accounts, failures };
}

/**
 * 解析生产分发账号（只返回可用账号）。
 *
 * 兼容既有调用方；需要失败原因时改用 `resolveProductionDistributionAccountsWithFailures`。
 */
export async function resolveProductionDistributionAccounts(db: Pool): Promise<DistributionAccount[]> {
    return (await resolveProductionDistributionAccountsWithFailures(db)).accounts;
}
