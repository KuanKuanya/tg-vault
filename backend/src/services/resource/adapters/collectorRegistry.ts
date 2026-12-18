import {
    CollectorError,
    type CollectorAdapter,
    type CollectorSourceKind,
} from './collectorTypes.js';

/**
 * M6 采集适配器注册表（总方案 §5.1）。
 *
 * 注册表按**来源类型**（source kind）索引，而不是按触发方式（task kind）：
 * `task_kind` 只表示 manual / scheduled / backfill 的触发方式，
 * 真正决定“数据从哪来”的是来源类型。
 *
 * Telegram 不在此注册：Telegram 采集沿用既有订阅扫描 + `runCollectionTaskWithItems` 路径，
 * 由 Telegram 服务自己领取任务并收件，避免调度器与 Telegram 服务争抢同一租约。
 */

const registry = new Map<CollectorSourceKind, CollectorAdapter>();

/** 注册采集适配器。同类型重复注册以最后一次为准（测试与灰度切换使用）。 */
export function registerCollectorAdapter(kind: CollectorSourceKind, adapter: CollectorAdapter): void {
    if (!adapter || typeof adapter.collect !== 'function' || typeof adapter.healthCheck !== 'function') {
        throw new CollectorError('采集适配器无效', 500, 'ADAPTER_INVALID');
    }
    registry.set(kind, adapter);
}

/** 注销采集适配器（仅供测试与灰度回退）。 */
export function unregisterCollectorAdapter(kind: CollectorSourceKind): void {
    registry.delete(kind);
}

/** 取适配器；未注册时抛 `NO_ADAPTER`（409）。 */
export function getCollectorAdapter(kind: CollectorSourceKind): CollectorAdapter {
    const adapter = registry.get(kind);
    if (!adapter) {
        throw new CollectorError(`没有可用于 ${kind} 的采集适配器`, 409, 'NO_ADAPTER');
    }
    return adapter;
}

/** 取适配器，未注册返回 null（不抛错）。 */
export function tryGetCollectorAdapter(kind: CollectorSourceKind): CollectorAdapter | null {
    return registry.get(kind) ?? null;
}

/** 已注册的来源类型列表。 */
export function listCollectorAdapterKinds(): CollectorSourceKind[] {
    return [...registry.keys()];
}

/** 断言来源类型已注册适配器；未注册抛 `NO_ADAPTER`（409）。 */
export function assertAdapterRegistered(kind: CollectorSourceKind): void {
    getCollectorAdapter(kind);
}
