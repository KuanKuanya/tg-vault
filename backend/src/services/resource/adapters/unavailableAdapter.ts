import {
    CollectorError,
    type CollectInput,
    type CollectResult,
    type CollectorAdapter,
    type CollectorContext,
    type CollectorSourceKind,
    type ConfigValidation,
    type SourceHealth,
} from './collectorTypes.js';

/**
 * 尚未在本期实现的来源类型适配器占位。
 *
 * 来源类型登记表先登记（默认关闭、逐项灰度），但**能力缺失必须显式失败**，
 * 不得静默成功或返回空批次。调用方据此知道该来源类型还没有可用采集实现。
 */
export const SOURCE_ADAPTER_NOT_IMPLEMENTED = 'SOURCE_ADAPTER_NOT_IMPLEMENTED';

/** 推送型来源（Webhook）没有拉取语义，只能由推送驱动。 */
export const SOURCE_ADAPTER_PUSH_ONLY = 'SOURCE_ADAPTER_PUSH_ONLY';

export function createUnavailableAdapter(
    kind: CollectorSourceKind,
    options: { code?: string; message?: string } = {},
): CollectorAdapter {
    const code = options.code ?? SOURCE_ADAPTER_NOT_IMPLEMENTED;
    const message = options.message ?? `来源类型 ${kind} 的采集适配器尚未实现`;
    return {
        kind,
        validateConfig(_config: unknown): ConfigValidation {
            return { ok: false, errors: [message] };
        },
        async healthCheck(): Promise<SourceHealth> {
            return { ok: false, code, message };
        },
        async collect(_input: CollectInput, _ctx: CollectorContext): Promise<CollectResult> {
            throw new CollectorError(message, 501, code);
        },
    };
}
