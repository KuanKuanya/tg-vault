import {
    CollectorError,
    type CollectInput,
    type CollectResult,
    type CollectorAdapter,
    type CollectorContext,
    type CollectedRawItem,
    type ConfigValidation,
    type SourceHealth,
} from './collectorTypes.js';
import { sha256Hex } from './adapterUtil.js';

/**
 * 手动导入适配器（总方案 §5.3「手动导入 / 批量」）。
 *
 * 原始条目由操作者投喂（任务参数 `items`），外部键形如 `manual:{uuid}`。
 * 与既有 M1 手动投喂路径保持同一套校验语义。
 */

function requiredText(value: unknown, field: string, maxLength = 500): string {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
        throw new CollectorError(`${field} 无效`, 400, 'INVALID_INPUT');
    }
    return value.trim();
}

function optionalText(value: unknown, field: string, maxLength = 500): string | null {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string' || value.length > maxLength) {
        throw new CollectorError(`${field} 无效`, 400, 'INVALID_INPUT');
    }
    return value;
}

/** 解析手动投喂条目。 */
export function parseManualItems(raw: unknown): CollectedRawItem[] {
    if (!Array.isArray(raw)) {
        throw new CollectorError('手动采集任务缺少原始条目', 400, 'INVALID_INPUT');
    }
    const items: CollectedRawItem[] = [];
    for (const entry of raw) {
        if (!entry || typeof entry !== 'object') {
            throw new CollectorError('原始条目无效', 400, 'INVALID_INPUT');
        }
        const record = entry as Record<string, unknown>;
        const title = optionalText(record.title, '标题', 2_000);
        const body = optionalText(record.body, '正文', 200_000);
        const payload = record.payload && typeof record.payload === 'object' && !Array.isArray(record.payload)
            ? record.payload as Record<string, unknown>
            : {};
        const media = Array.isArray(record.mediaRefs) ? record.mediaRefs : [];
        items.push({
            externalKey: requiredText(record.externalKey, '外部键', 500),
            contentType: (optionalText(record.contentType, '内容类型', 100) ?? 'manual') as CollectedRawItem['contentType'],
            title: title ?? undefined,
            body: body ?? undefined,
            capturedAt: optionalText(record.capturedAt, '采集时间', 100) ?? new Date().toISOString(),
            payload,
            media: media as CollectedRawItem['media'],
            sourceOrder: (record.sourceOrder ?? null) as CollectedRawItem['sourceOrder'],
            rawHash: sha256Hex(`${title ?? ''}\n${body ?? ''}\n${JSON.stringify(payload)}`),
        });
    }
    return items;
}

export const manualAdapter: CollectorAdapter = {
    kind: 'manual',

    validateConfig(config: unknown): ConfigValidation {
        return { ok: true, errors: [] };
    },

    async healthCheck(): Promise<SourceHealth> {
        return { ok: true };
    },

    async collect(_input: CollectInput, ctx: CollectorContext): Promise<CollectResult> {
        const items = parseManualItems(ctx.params?.items);
        const cursorAfter = ctx.params?.cursorAfter ?? null;
        return { items, cursorAfter };
    },
};
