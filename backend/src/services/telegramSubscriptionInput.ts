import { query } from '../db/index.js';
import { getConfiguredTelegramAllowedUsers } from '../utils/authSettings.js';
import { sanitizeCustomStoragePath } from '../utils/telegramPathSettings.js';
import { parseTelegramSubscriptionFileFilter } from '../utils/telegramSubscriptionFileFilter.js';
import {
    defaultTelegramResourceCollectionConfig,
    type TelegramResourceCollectionConfig,
} from './resource/telegramResourceCollection.js';
import type { TelegramSubscriptionConfiguration } from './telegramChannelJobs.js';

export async function listSubscriptionRecipients(): Promise<Array<{ userId: string }>> {
    const allowedUsers = await getConfiguredTelegramAllowedUsers();
    const result = await query(`SELECT user_id FROM telegram_auth
        WHERE ($1::bigint[] IS NULL OR user_id=ANY($1::bigint[])) ORDER BY user_id`,
        [allowedUsers.length ? allowedUsers : null]);
    return result.rows.filter(row => Number.isSafeInteger(Number(row.user_id)) && Number(row.user_id) > 0)
        .map(row => ({ userId: String(row.user_id) }));
}

export function parseSubscriptionConfiguration(body: unknown): TelegramSubscriptionConfiguration {
    if (!body || typeof body !== 'object') throw new Error('请提交订阅配置');
    const input = body as Record<string, unknown>;
    if (input.folderOverride !== null && typeof input.folderOverride !== 'string') throw new Error('folderOverride 必须是路径字符串或 null');
    const folderOverride = typeof input.folderOverride === 'string' && input.folderOverride.trim()
        ? sanitizeCustomStoragePath(input.folderOverride) : null;
    if (input.targetMode !== 'follow_global' && input.targetMode !== 'fixed') throw new Error('targetMode 必须是 follow_global 或 fixed');
    if (input.adFilterMode !== 'off' && input.adFilterMode !== 'conservative' && input.adFilterMode !== 'aggressive') {
        throw new Error('adFilterMode 必须是 off、conservative 或 aggressive');
    }
    let targetProvider: string | null = null;
    let targetAccountId: string | null = null;
    if (input.targetMode === 'fixed') {
        if (typeof input.targetProvider !== 'string' || !input.targetProvider.trim()) throw new Error('固定订阅目标必须指定存储提供商');
        targetProvider = input.targetProvider.trim();
        if (input.targetAccountId !== null) {
            if (typeof input.targetAccountId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.targetAccountId.trim())) {
                throw new Error('无效的存储账户 ID');
            }
            targetAccountId = input.targetAccountId.trim();
        }
        if (targetProvider === 'local' && targetAccountId) throw new Error('本地存储目标不能绑定云存储账户');
        if (targetProvider !== 'local' && !targetAccountId) throw new Error('固定云存储目标必须指定存储账户');
    }
    return { folderOverride, targetMode: input.targetMode, targetProvider, targetAccountId,
        adFilterMode: input.adFilterMode, ...parseTelegramSubscriptionFileFilter(input) };
}

const RESOURCE_COLLECTION_FIELDS = new Set([
    'enabled',
    'parserProfile',
    'includeKeywords',
    'excludeKeywords',
    'resourceTypes',
    'captureMedia',
    'splitCatalogMessages',
    'preserveUnknownLinks',
    'sourceName',
]);
const RESOURCE_TYPES = new Set(['影视', '游戏', '小说', '课程', '软件', '通用资源']);

function parseResourceCollectionStringList(value: unknown, field: string, fallback: string[]): string[] {
    if (value === undefined) return fallback;
    if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
        throw new Error(`${field} 必须是字符串数组`);
    }
    const result: string[] = [];
    for (const item of value as string[]) {
        const normalized = item.trim();
        if (!normalized) continue;
        if (normalized.length > 200) throw new Error(`${field} 中的单项不能超过 200 个字符`);
        if (!result.includes(normalized)) result.push(normalized);
    }
    if (result.length > 50) throw new Error(`${field} 最多支持 50 项`);
    return result;
}

function parseResourceCollectionBoolean(value: unknown, field: string, fallback: boolean): boolean {
    if (value === undefined) return fallback;
    if (typeof value !== 'boolean') throw new Error(`${field} 必须是布尔值`);
    return value;
}

export function parseTelegramResourceCollectionConfiguration(body: unknown): TelegramResourceCollectionConfig & { sourceName?: string | null } {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('请提交资源采集配置');
    const input = body as Record<string, unknown>;
    const unknownField = Object.keys(input).find(field => !RESOURCE_COLLECTION_FIELDS.has(field));
    if (unknownField) throw new Error(`不支持的资源采集配置字段: ${unknownField}`);

    const parserProfile = input.parserProfile === undefined ? defaultTelegramResourceCollectionConfig.parserProfile : input.parserProfile;
    if (parserProfile !== 'auto') throw new Error('parserProfile 目前仅支持 auto');

    let sourceName: string | null | undefined;
    if (input.sourceName !== undefined) {
        if (input.sourceName !== null && typeof input.sourceName !== 'string') throw new Error('sourceName 必须是字符串或 null');
        sourceName = input.sourceName === null ? null : input.sourceName.trim();
        if (sourceName && sourceName.length > 200) throw new Error('sourceName 不能超过 200 个字符');
    }

    const resourceTypes = parseResourceCollectionStringList(input.resourceTypes, 'resourceTypes', defaultTelegramResourceCollectionConfig.resourceTypes);
    if (resourceTypes.some(type => !RESOURCE_TYPES.has(type))) throw new Error('resourceTypes 包含不支持的资源类型');
    return {
        enabled: parseResourceCollectionBoolean(input.enabled, 'enabled', defaultTelegramResourceCollectionConfig.enabled),
        parserProfile,
        includeKeywords: parseResourceCollectionStringList(input.includeKeywords, 'includeKeywords', defaultTelegramResourceCollectionConfig.includeKeywords),
        excludeKeywords: parseResourceCollectionStringList(input.excludeKeywords, 'excludeKeywords', defaultTelegramResourceCollectionConfig.excludeKeywords),
        resourceTypes,
        captureMedia: parseResourceCollectionBoolean(input.captureMedia, 'captureMedia', defaultTelegramResourceCollectionConfig.captureMedia),
        splitCatalogMessages: parseResourceCollectionBoolean(input.splitCatalogMessages, 'splitCatalogMessages', defaultTelegramResourceCollectionConfig.splitCatalogMessages),
        preserveUnknownLinks: parseResourceCollectionBoolean(input.preserveUnknownLinks, 'preserveUnknownLinks', defaultTelegramResourceCollectionConfig.preserveUnknownLinks),
        ...(sourceName !== undefined ? { sourceName } : {}),
    };
}
