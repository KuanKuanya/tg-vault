import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Zip, ZipPassThrough } from 'fflate';
import type { Pool } from 'pg';
import { z } from 'zod';
import { pool } from '../../db/index.js';
import { transaction } from '../../db/transaction.js';
import { readDistributionFiles, type DistributionAssetSet } from './distributionEligibility.js';
import { readLocalFile } from './localAssetImport.js';
import type { ManifestEntry } from './manifestService.js';

const querySchema = z.strictObject({ candidateId: z.uuid(), assetSetId: z.uuid() });
const maxBytes = 256 * 1024 * 1024;
const maxConcurrent = 2;
let activeExports = 0;

type ExportQuery = z.infer<typeof querySchema>;
type ExportFile = ManifestEntry & { fileId: string };
interface ExportSet extends DistributionAssetSet {
    version: number;
    candidate_revision: string;
    set_revision: string;
}

interface Archive {
    path: string;
    filename: string;
    sizeBytes: number;
    signal: AbortSignal;
}

export class AssetExportError extends Error {
    constructor(readonly statusCode: number, readonly code: string, message: string) {
        super(message);
    }
}

async function snapshot(database: Pool, query: ExportQuery) {
    return transaction(database, async client => {
        const { rows: [set] } = await client.query<ExportSet>(`SELECT aset.id, aset.kind, aset.version, aset.status,
                aset.is_current, aset.manifest_version, aset.content_fingerprint, aset.xmin::text AS set_revision,
                candidate.xmin::text AS candidate_revision
            FROM resource_candidates candidate JOIN resource_asset_sets aset ON aset.candidate_id = candidate.id
            WHERE candidate.id = $1 AND aset.id = $2 AND candidate.status = 'approved'
                AND aset.status = 'READY' AND aset.is_current AND aset.kind IN ('CLEANED', 'BRANDED')
            FOR SHARE OF candidate, aset`, [query.candidateId, query.assetSetId]);
        if (!set) throw new AssetExportError(409, 'EXPORT_NOT_READY', 'A current approved processed asset set is required');
        const manifest = await readDistributionFiles(client, set, false);
        if (manifest.error) throw new AssetExportError(409, manifest.error, 'Invalid asset manifest or unsupported file count');
        if (manifest.totalSizeBytes > maxBytes) throw new AssetExportError(413, 'EXPORT_TOO_LARGE', 'Export exceeds 256 MiB');
        const files: ExportFile[] = manifest.files.map(file => {
            if (!file.fileId) throw new AssetExportError(409, 'LOCAL_FILE_REQUIRED', 'A local file is missing or changed');
            return { ...file, fileId: file.fileId };
        });
        return { set, files };
    });
}

async function* zipFiles(files: ExportFile[], database: Pool, signal: AbortSignal, uploadDir?: string) {
    const chunks: Uint8Array[] = [];
    const zip = new Zip((error, chunk) => {
        if (error) throw error;
        chunks.push(chunk);
    });
    try {
        for (const file of files) {
            signal.throwIfAborted();
            const entry = new ZipPassThrough(file.relativePath);
            zip.add(entry);
            const digest = createHash('sha256');
            let remaining = file.sizeBytes;
            for await (const chunk of readLocalFile(file.fileId, 0, signal, database, { uploadDir })) {
                remaining -= chunk.byteLength;
                if (remaining < 0) throw new AssetExportError(409, 'FILE_CHANGED', 'File exceeds the indexed size');
                digest.update(chunk);
                entry.push(chunk);
                yield* chunks.splice(0);
            }
            if (remaining !== 0 || digest.digest('hex') !== file.sha256) {
                throw new AssetExportError(409, 'FILE_CHANGED', 'File no longer matches the manifest');
            }
            entry.push(new Uint8Array(), true);
            yield* chunks.splice(0);
        }
        signal.throwIfAborted();
        zip.end();
        yield* chunks;
    } finally {
        zip.terminate();
    }
}

export async function withAssetExport(input: unknown, send: (archive: Archive) => Promise<void>,
    database: Pool = pool, options: { signal?: AbortSignal; uploadDir?: string } = {}) {
    const query = querySchema.safeParse(input);
    if (!query.success) throw new AssetExportError(400, 'INVALID_EXPORT', 'Supply candidateId and assetSetId as UUIDs');
    const signal = options.signal ?? AbortSignal.timeout(180_000);
    signal.throwIfAborted();
    if (activeExports >= maxConcurrent) throw new AssetExportError(429, 'EXPORT_BUSY', 'Too many simultaneous exports');
    activeExports++;
    try {
        const { set, files } = await snapshot(database, query.data);
        signal.throwIfAborted();
        const workspace = await mkdtemp(join(tmpdir(), 'tg-vault-export-'));
        try {
            const filename = `resource-${set.id}-v${set.version}.zip`;
            const path = join(workspace, filename);
            await pipeline(zipFiles(files, database, signal, options.uploadDir),
                createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal });
            const { size } = await stat(path);
            const { set: latest } = await snapshot(database, query.data);
            if (set.candidate_revision !== latest.candidate_revision || set.set_revision !== latest.set_revision) {
                throw new AssetExportError(409, 'EXPORT_STALE', 'Review or asset version changed during export');
            }
            signal.throwIfAborted();
            await send({ path, filename, sizeBytes: size, signal });
        } finally {
            await rm(workspace, { recursive: true, force: true });
        }
    } finally {
        activeExports--;
    }
}
