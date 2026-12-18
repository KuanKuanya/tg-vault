import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname, extname } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DriveError, type Drive } from './cloudSave.js';

export const baiduNetdiskUserAgent = 'netdisk;1.4.3;PC;PC-Windows;10.0.19045;WindowsBaiduYunGuanJia';

export function validEntryName(name: string) {
    return !!name && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\') && !name.includes('\0');
}

export function host(url: URL) {
    return url.hostname.toLowerCase();
}

export function within(hostname: string, domain: string) {
    const value = hostname.toLowerCase();
    return value === domain || value.endsWith(`.${domain}`);
}

export function mimeForPath(path: string) {
    switch (extname(path).slice(1).toLowerCase()) {
        case 'png': return 'image/png';
        case 'jpg': case 'jpeg': return 'image/jpeg';
        case 'gif': return 'image/gif';
        case 'webp': return 'image/webp';
        case 'bmp': return 'image/bmp';
        case 'svg': return 'image/svg+xml';
        case 'ico': return 'image/x-icon';
        case 'heic': return 'image/heic';
        case 'mp4': case 'm4v': return 'video/mp4';
        case 'mkv': return 'video/x-matroska';
        case 'avi': return 'video/x-msvideo';
        case 'mov': return 'video/quicktime';
        case 'flv': return 'video/x-flv';
        case 'wmv': return 'video/x-ms-wmv';
        case 'webm': return 'video/webm';
        case 'ts': case 'm2ts': return 'video/mp2t';
        case 'rmvb': return 'application/vnd.rn-realmedia-vbr';
        case 'mp3': return 'audio/mpeg';
        case 'flac': return 'audio/flac';
        case 'wav': return 'audio/wav';
        case 'aac': return 'audio/aac';
        case 'm4a': return 'audio/mp4';
        case 'ogg': return 'audio/ogg';
        case 'wma': return 'audio/x-ms-wma';
        case 'zip': return 'application/zip';
        case 'rar': return 'application/vnd.rar';
        case '7z': return 'application/x-7z-compressed';
        case 'tar': return 'application/x-tar';
        case 'gz': return 'application/gzip';
        case 'pdf': return 'application/pdf';
        case 'doc': return 'application/msword';
        case 'docx': return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
        case 'xls': return 'application/vnd.ms-excel';
        case 'xlsx': return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
        case 'ppt': return 'application/vnd.ms-powerpoint';
        case 'pptx': return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
        case 'txt': return 'text/plain';
        case 'md': return 'text/markdown';
        case 'csv': return 'text/csv';
        case 'json': return 'application/json';
        case 'xml': return 'application/xml';
        case 'html': case 'htm': return 'text/html';
        case 'css': return 'text/css';
        case 'js': return 'application/javascript';
        case 'woff': return 'font/woff';
        case 'woff2': return 'font/woff2';
        case 'ttf': return 'font/ttf';
        case 'otf': return 'font/otf';
        default: return 'application/octet-stream';
    }
}

export function httpDate() {
    return new Date().toUTCString();
}

export async function hashFile(path: string, algorithms: Array<'md5' | 'sha1'>) {
    const hashes = algorithms.map(name => ({ name, hash: createHash(name) }));
    const handle = await open(path, 'r');
    try {
        const buffer = Buffer.allocUnsafe(1024 * 1024);
        for (;;) {
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
            if (!bytesRead) break;
            for (const entry of hashes) entry.hash.update(buffer.subarray(0, bytesRead));
        }
    } finally {
        await handle.close();
    }
    return Object.fromEntries(hashes.map(entry => [entry.name, entry.hash.digest('hex')])) as Record<'md5' | 'sha1', string>;
}

export async function readRange(path: string, start: number, length: number) {
    const handle = await open(path, 'r');
    try {
        const buffer = Buffer.alloc(length);
        let filled = 0;
        while (filled < length) {
            const { bytesRead } = await handle.read(buffer, filled, length - filled, start + filled);
            if (!bytesRead) break;
            filled += bytesRead;
        }
        return filled === length ? buffer : buffer.subarray(0, filled);
    } finally {
        await handle.close();
    }
}

type DownloadRule = { provider: Drive; cookie: string; referer: string };

/** Download a provider link without forwarding account cookies to signed CDN hosts. */
export async function downloadToFile(url: string, destination: string, expectedSize: number | undefined, rule: DownloadRule) {
    await mkdir(dirname(destination), { recursive: true });
    const part = `${destination}.part`;
    let current: URL;
    try {
        current = new URL(url);
    } catch {
        throw new DriveError('relay_download', 'Invalid download URL');
    }
    const signal = AbortSignal.timeout(12 * 60 * 60 * 1000);
    const visited = new Set<string>();
    for (let hop = 0; hop <= 6; hop++) {
        if (!['http:', 'https:'].includes(current.protocol)) throw new DriveError('relay_download', 'Invalid download protocol');
        const key = current.toString();
        if (visited.has(key)) throw new DriveError('relay_download', 'Download redirect loop');
        visited.add(key);
        const headers = new Headers();
        const hostname = host(current);
        const signedBaidu = rule.provider === 'baidu' && within(hostname, 'baidupcs.com');
        if (!signedBaidu) {
            const providerDomain = rule.provider === 'baidu' ? 'baidu.com' : 'quark.cn';
            if (current.protocol === 'https:' && within(hostname, providerDomain)) headers.set('Cookie', rule.cookie);
            headers.set('Referer', rule.referer);
            if (rule.provider === 'baidu') headers.set('User-Agent', baiduNetdiskUserAgent);
        }
        const response = await fetch(current, { method: 'GET', headers, redirect: 'manual', signal });
        const location = response.headers.get('location');
        if ([301, 302, 303, 307, 308].includes(response.status) && location && hop < 6) {
            await response.body?.cancel();
            current = new URL(location, current);
            continue;
        }
        if (response.status !== 200 || !response.body) {
            await response.body?.cancel();
            throw new DriveError('relay_download', `Download failed with HTTP ${response.status}`);
        }
        let bytes = 0;
        const counter = new Transform({
            transform(chunk: Buffer, _encoding, callback) {
                bytes += chunk.length;
                callback(null, chunk);
            },
        });
        try {
            await pipeline(Readable.fromWeb(response.body as never), counter, createWriteStream(part));
            if (expectedSize !== undefined && bytes !== expectedSize) {
                throw new DriveError('relay_download', `Downloaded size mismatch: ${bytes}/${expectedSize}`);
            }
            await rename(part, destination);
        } catch (error) {
            await rm(part, { force: true }).catch(() => undefined);
            if (error instanceof DriveError) throw error;
            if (signal.aborted) throw new DriveError('relay_download', 'Download timed out');
            throw new DriveError('relay_download', 'Download stream failed');
        }
        return bytes;
    }
    throw new DriveError('relay_download', 'Download redirect limit');
}
