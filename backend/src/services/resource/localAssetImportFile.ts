import { constants, type BigIntStats } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import type { Pool } from 'pg';
import { z } from 'zod';
import { pool } from '../../db/index.js';
import { isPathInside } from '../../utils/localPath.js';
import { LocalStorageProvider } from '../storage/localStorageProvider.js';
import { hashStream } from './manifestService.js';

export class LocalAssetImportError extends Error {
    constructor(readonly statusCode: number, readonly code: string, message: string) {
        super(message);
    }
}

export interface IndexedFile {
    id: string;
    revision: string;
    path: string;
    name: string;
    size: string;
    mime_type: string | null;
    storage_account_id: string | null;
}

export function localFileSize(file: IndexedFile): number {
    if (file.storage_account_id !== null) throw new LocalAssetImportError(409, 'NOT_LOCAL', 'Only local files are supported');
    const size = Number(file.size);
    if (!Number.isSafeInteger(size) || size < 0) throw changedFile();
    return size;
}

function changedFile() {
    return new LocalAssetImportError(409, 'FILE_CHANGED', 'The indexed file changed');
}

function sameFile(before: BigIntStats, after: BigIntStats) {
    return before.dev === after.dev && before.ino === after.ino && before.mtimeNs === after.mtimeNs
        && before.ctimeNs === after.ctimeNs && before.size === after.size;
}

async function locateFile(file: IndexedFile, uploadDir?: string) {
    const base = resolve(uploadDir ?? (process.env.UPLOAD_DIR || './data/uploads'));
    if (!isAbsolute(file.path) || !isPathInside(base, file.path)) throw new Error();
    const root = await realpath(base);
    const location = await realpath(file.path);
    if (!isPathInside(root, location)) throw new Error();
    const before = await stat(location, { bigint: true });
    if (!before.isFile() || before.size !== BigInt(file.size)) throw changedFile();
    return { root, location, before };
}

function rethrowReadError(error: unknown, signal: AbortSignal): never {
    signal.throwIfAborted();
    if (error instanceof LocalAssetImportError) throw error;
    throw new LocalAssetImportError(409, 'FILE_UNAVAILABLE', 'The indexed local file is unavailable');
}

async function* readIndexedBytes(stream: NodeJS.ReadableStream, remaining: number): AsyncIterable<Uint8Array> {
    for await (const chunk of stream) {
        if (!(chunk instanceof Uint8Array) || chunk.byteLength > remaining) throw changedFile();
        remaining -= chunk.byteLength;
        yield chunk;
    }
    if (remaining !== 0) throw changedFile();
}

export async function fingerprintFile(file: IndexedFile, signal: AbortSignal, uploadDir?: string) {
    signal.throwIfAborted();
    const size = localFileSize(file);
    try {
        const { root, location, before } = await locateFile(file, uploadDir);
        const stream = await new LocalStorageProvider(root).getFileStream(location, { signal });
        const digest = await hashStream(readIndexedBytes(stream, size), signal);
        if (!sameFile(before, await stat(location, { bigint: true })) || await realpath(file.path) !== location) throw changedFile();
        return digest;
    } catch (error) {
        rethrowReadError(error, signal);
    }
}

export async function* readLocalFile(fileId: string, offset: number, signal: AbortSignal,
    database: Pool = pool, options: { uploadDir?: string } = {}): AsyncIterable<Uint8Array> {
    signal.throwIfAborted();
    if (!z.uuid().safeParse(fileId).success || !Number.isSafeInteger(offset) || offset < 0) {
        throw new LocalAssetImportError(400, 'INVALID_READ', 'Invalid file ID or offset');
    }
    const { rows: [file] } = await database.query<IndexedFile>(`SELECT id, xmin::text AS revision, path, name, size, mime_type,
        storage_account_id FROM files WHERE id = $1`, [fileId]);
    if (!file) throw new LocalAssetImportError(404, 'FILE_NOT_FOUND', 'File does not exist');
    const size = localFileSize(file);
    if (offset > size) throw new LocalAssetImportError(400, 'INVALID_READ', 'Offset exceeds file size');
    try {
        const { location, before } = await locateFile(file, options.uploadDir);
        const handle = await open(location, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
            if (!sameFile(before, await handle.stat({ bigint: true })) || await realpath(file.path) !== location) throw changedFile();
            signal.throwIfAborted();
            const stream = handle.createReadStream({ start: offset, signal });
            yield* readIndexedBytes(stream, size - offset);
            if (!sameFile(before, await stat(location, { bigint: true })) || await realpath(file.path) !== location) throw changedFile();
        } finally {
            await handle.close();
        }
    } catch (error) {
        rethrowReadError(error, signal);
    }
    const indexed = await database.query(`SELECT id FROM files WHERE id = $1 AND storage_account_id IS NULL AND xmin::text = $2`,
        [fileId, file.revision]);
    if (!indexed.rowCount) throw changedFile();
    signal.throwIfAborted();
}
