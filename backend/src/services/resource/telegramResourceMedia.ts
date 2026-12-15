import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { TelegramClient } from 'telegram';
import sharp from 'sharp';
import { getDownloadableMedia, isTelegramPhotoMedia } from '../../utils/telegramMedia.js';

const THUMBNAIL_DIR = path.resolve(process.env.THUMBNAIL_DIR || './data/thumbnails');
const MAX_SOURCE_THUMBNAIL_BYTES = 12 * 1024 * 1024;

export type TelegramResourceMedia = {
    kind: 'image' | 'video';
    mimeType: string;
    coverUrl: string;
    width: number | null;
    height: number | null;
    bytes: number;
};

function mediaDocument(message: any): any | null {
    return message?.document || message?.media?.document || null;
}

function mediaPhoto(message: any): any | null {
    return message?.photo || message?.media?.photo || null;
}

function thumbnailIndex(message: any): number | undefined {
    const photo = mediaPhoto(message);
    const document = mediaDocument(message);
    const thumbs = photo?.sizes || document?.thumbs;
    return Array.isArray(thumbs) && thumbs.length > 0 ? thumbs.length - 1 : undefined;
}

function mediaKind(message: any, media: any): 'image' | 'video' {
    const document = mediaDocument(message);
    const mimeType = String(document?.mimeType || '').toLowerCase();
    const hasVideoAttribute = Array.isArray(document?.attributes)
        && document.attributes.some((attribute: any) => attribute?.className === 'DocumentAttributeVideo');
    return message?.video || hasVideoAttribute || mimeType.startsWith('video/') ? 'video' : isTelegramPhotoMedia(media) ? 'image' : 'image';
}

function mediaMimeType(message: any, kind: 'image' | 'video'): string {
    const document = mediaDocument(message);
    const mimeType = String(document?.mimeType || '').trim();
    if (mimeType) return mimeType;
    return kind === 'video' ? 'video/mp4' : 'image/jpeg';
}

function dimensions(message: any): { width: number | null; height: number | null } {
    const photo = mediaPhoto(message);
    const document = mediaDocument(message);
    const sizes = photo?.sizes || document?.thumbs || [];
    const size = Array.isArray(sizes)
        ? sizes.filter((item: any) => Number.isFinite(Number(item?.w)) && Number.isFinite(Number(item?.h)))
            .sort((left: any, right: any) => Number(right.w) * Number(right.h) - Number(left.w) * Number(left.h))[0]
        : null;
    return size ? { width: Number(size.w), height: Number(size.h) } : { width: null, height: null };
}

function stableCoverName(source: string, messageId: number): string {
    const digest = crypto.createHash('sha256').update(source + ':' + messageId).digest('hex').slice(0, 24);
    return 'resource_' + digest + '.webp';
}

export async function captureTelegramResourceMedia(
    client: TelegramClient,
    message: any,
    source: string,
): Promise<TelegramResourceMedia | null> {
    const media = getDownloadableMedia(message);
    const thumb = thumbnailIndex(message);
    const messageId = Number(message?.id || 0);
    if (!media || thumb === undefined || !Number.isSafeInteger(messageId) || messageId <= 0) return null;

    const coverName = stableCoverName(source, messageId);
    const coverPath = path.join(THUMBNAIL_DIR, coverName);
    const sourcePath = path.join(THUMBNAIL_DIR, '.resource-source-' + process.pid + '-' + Date.now() + '.tmp');
    await fs.mkdir(THUMBNAIL_DIR, { recursive: true });
    try {
        await fs.access(coverPath);
    } catch {
        try {
            const downloaded = await client.downloadMedia(message, { thumb, outputFile: sourcePath });
            const sourceBuffer = Buffer.isBuffer(downloaded)
                ? downloaded
                : await fs.readFile(typeof downloaded === 'string' ? downloaded : sourcePath);
            if (sourceBuffer.length === 0 || sourceBuffer.length > MAX_SOURCE_THUMBNAIL_BYTES) return null;
            const cover = await sharp(sourceBuffer)
                .resize(480, 640, { fit: 'cover', position: 'attention', withoutEnlargement: true })
                .webp({ quality: 82 })
                .toBuffer();
            const temporaryPath = coverPath + '.' + process.pid + '.' + Date.now() + '.tmp';
            await fs.writeFile(temporaryPath, cover, { flag: 'wx' });
            await fs.rename(temporaryPath, coverPath);
        } finally {
            await fs.rm(sourcePath, { force: true }).catch(() => undefined);
        }
    }

    const size = dimensions(message);
    const kind = mediaKind(message, media);
    return {
        kind,
        mimeType: mediaMimeType(message, kind),
        coverUrl: '/thumbnails/' + coverName,
        width: size.width,
        height: size.height,
        bytes: (await fs.stat(coverPath)).size,
    };
}
