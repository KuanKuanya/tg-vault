import type { Api } from 'telegram';
import { extractFileInfo } from './telegramMedia.js';
import { filterTelegramBatchMessages, getTelegramBatchFileType, TELEGRAM_BATCH_FILE_TYPES, type TelegramBatchFileType } from './telegramBatchMediaFilter.js';

export interface TelegramSubscriptionFileFilter {
    fileFilterMode: 'all' | 'include' | 'exclude';
    fileFilterTypes: TelegramBatchFileType[];
    imageMinWidth: number | null;
    imageMinHeight: number | null;
}

export function parseTelegramSubscriptionFileFilter(input: Record<string, unknown>): TelegramSubscriptionFileFilter {
    const mode = input.fileFilterMode;
    if (mode !== 'all' && mode !== 'include' && mode !== 'exclude') {
        throw new Error('fileFilterMode 必须是 all、include 或 exclude');
    }
    if (!Array.isArray(input.fileFilterTypes) || input.fileFilterTypes.some(type => typeof type !== 'string' || !TELEGRAM_BATCH_FILE_TYPES.includes(type as TelegramBatchFileType))) {
        throw new Error('fileFilterTypes 必须是有效的文件类型数组');
    }
    const types: TelegramBatchFileType[] = [];
    for (const type of input.fileFilterTypes as TelegramBatchFileType[]) {
        if (!types.includes(type)) types.push(type);
    }
    if (mode !== 'all' && types.length === 0) throw new Error('include/exclude 模式必须选择至少一种文件类型');
    const parseDimension = (value: unknown, field: string): number | null => {
        if (value === undefined || value === null || value === '') return null;
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 100000) throw new Error(`${field} 必须是 1 到 100000 之间的整数`);
        return parsed;
    };
    const imageMinWidth = parseDimension(input.imageMinWidth, 'imageMinWidth');
    const imageMinHeight = parseDimension(input.imageMinHeight, 'imageMinHeight');
    if ((imageMinWidth === null) !== (imageMinHeight === null)) throw new Error('图片最低宽度和最低高度必须同时填写');
    return { fileFilterMode: mode, fileFilterTypes: mode === 'all' ? [] : types, imageMinWidth, imageMinHeight };
}

export function filterTelegramSubscriptionFiles(
    messages: Api.Message[],
    preferences: TelegramSubscriptionFileFilter,
    skipTelegramPhotos: boolean,
): Api.Message[] {
    const typeFiltered = preferences.fileFilterMode === 'all'
        ? filterTelegramBatchMessages(messages, skipTelegramPhotos)
        : messages.filter(message => {
            const fileInfo = extractFileInfo(message);
            if (!fileInfo) return false;
            const selected = preferences.fileFilterTypes.includes(getTelegramBatchFileType(fileInfo));
            return preferences.fileFilterMode === 'include' ? selected : !selected;
        });
    return typeFiltered.filter(message => {
        const fileInfo = extractFileInfo(message);
        if (!fileInfo?.mimeType.startsWith('image/') || preferences.imageMinWidth === null || preferences.imageMinHeight === null) return true;
        return Number(fileInfo.width || 0) >= preferences.imageMinWidth && Number(fileInfo.height || 0) >= preferences.imageMinHeight;
    });
}
