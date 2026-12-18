import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { pool } from '../../db/index.js';
import { transaction } from '../../db/transaction.js';
import { fingerprintFile, type IndexedFile, localFileSize, LocalAssetImportError } from './localAssetImportFile.js';
import { attachAssetSetToEdition, resolveEditionForCandidate } from './masterReadService.js';
import { buildManifest, type ManifestEntry, normalizeRelativePath } from './manifestService.js';

export { LocalAssetImportError, readLocalFile } from './localAssetImportFile.js';

const uuid = z.uuid().toLowerCase();
const inputSchema = z.strictObject({ candidateId: uuid, fileId: uuid });
const batchSchema = z.strictObject({
    candidateId: uuid,
    expectedReviewVersion: z.string().regex(/^\d{1,10}$/).optional(),
    files: z.array(z.strictObject({ fileId: uuid, relativePath: z.string().max(2048).optional() })).min(1).max(100),
    purpose: z.enum(['CONTENT', 'AD_INSERT']).default('CONTENT'),
});
const maxSyncBytes = 64 * 1024 * 1024;
type BatchInput = z.infer<typeof batchSchema>;
type ImportOptions = { uploadDir?: string; signal?: AbortSignal };
type RegisteredAsset = { assetId: string; fileId: string; relativePath: string };
type ExistingSet = { id: string; version: number; kind: string; status: string; content_fingerprint: string };

function staleImport() {
    return new LocalAssetImportError(409, 'IMPORT_STALE', 'Candidate or file changed, refresh and retry');
}

function existingAssetSet() {
    return new LocalAssetImportError(409, 'ASSET_SET_EXISTS', 'Candidate already has a different asset set');
}

function destination(name: string, relativePath?: string) {
    try {
        const indexedName = normalizeRelativePath(name);
        if (indexedName.includes('/')) throw new TypeError();
        return relativePath === undefined ? indexedName : normalizeRelativePath(relativePath);
    } catch {
        throw new LocalAssetImportError(400, 'INVALID_FILE_NAME', 'Invalid indexed filename or relative path');
    }
}

async function prepareBatch(input: BatchInput, database: Pool, signal: AbortSignal, uploadDir?: string) {
    const fileIds = input.files.map(entry => entry.fileId);
    if (new Set(fileIds).size !== fileIds.length) throw new LocalAssetImportError(400, 'INVALID_IMPORT', 'Duplicate file ID');
    const { rows: [candidate] } = await database.query<{ status: string; revision: string }>(
        'SELECT status, xmin::text AS revision FROM resource_candidates WHERE id = $1', [input.candidateId],
    );
    if (!candidate) throw new LocalAssetImportError(404, 'CANDIDATE_NOT_FOUND', 'Candidate does not exist');
    if (candidate.status !== 'approved') throw new LocalAssetImportError(409, 'CANDIDATE_NOT_APPROVED', 'Candidate must be approved');
    if (input.expectedReviewVersion !== undefined && input.expectedReviewVersion !== candidate.revision) throw staleImport();
    const indexed = await database.query<IndexedFile>(`SELECT id, xmin::text AS revision, path, name, size, mime_type, storage_account_id
        FROM files WHERE id = ANY($1::uuid[]) ORDER BY id`, [fileIds]);
    if (indexed.rows.length !== fileIds.length) throw new LocalAssetImportError(404, 'FILE_NOT_FOUND', 'File does not exist');
    const size = indexed.rows.reduce((total, file) => total + localFileSize(file), 0);
    if (size > maxSyncBytes) throw new LocalAssetImportError(413, 'FILE_TOO_LARGE', 'Synchronous imports support up to 64 MiB in total');
    const names = new Map(input.files.map(entry => [entry.fileId, entry.relativePath]));
    const role = input.purpose === 'AD_INSERT' ? 'AD_INSERT' : 'FILE';
    const entries: (ManifestEntry & { fileId: string; revision: string })[] = [];
    for (const file of indexed.rows) {
        const relativePath = destination(file.name, names.get(file.id));
        const digest = await fingerprintFile(file, signal, uploadDir);
        entries.push({ fileId: file.id, revision: file.revision, relativePath, ...digest, role });
    }
    try {
        return { entries, revision: candidate.revision, manifest: buildManifest(entries) };
    } catch {
        throw new LocalAssetImportError(400, 'INVALID_IMPORT', 'Duplicate or conflicting manifest paths');
    }
}

type PreparedBatch = Awaited<ReturnType<typeof prepareBatch>>;

async function lockBatch(client: PoolClient, candidateId: string, batch: PreparedBatch) {
    const locked = await client.query(`SELECT id FROM resource_candidates WHERE id = $1 AND status = 'approved'
        AND xmin::text = $2 FOR UPDATE`, [candidateId, batch.revision]);
    if (!locked.rowCount) throw staleImport();
    const files = await client.query(`SELECT indexed.id FROM files indexed
        JOIN unnest($1::uuid[], $2::text[]) AS batch(id, revision) ON indexed.id = batch.id AND indexed.xmin::text = batch.revision
        WHERE indexed.storage_account_id IS NULL ORDER BY indexed.id FOR SHARE OF indexed`,
    [batch.entries.map(entry => entry.fileId), batch.entries.map(entry => entry.revision)]);
    if (files.rowCount !== batch.entries.length) throw staleImport();
}

async function findExisting(client: PoolClient, candidateId: string, isAd: boolean, fingerprint: string) {
    const { rows: [current] } = await client.query<ExistingSet>(`SELECT id, kind, version, status, content_fingerprint
        FROM resource_asset_sets WHERE candidate_id = $1 AND is_current FOR SHARE NOWAIT`, [candidateId]);
    if (!isAd) return current;
    if (!current) throw new LocalAssetImportError(409, 'ASSET_SET_REQUIRED', 'Import candidate content before registering ads');
    const result = await client.query<ExistingSet>(`SELECT id, kind, version, status, content_fingerprint FROM resource_asset_sets
        WHERE candidate_id = $1 AND NOT is_current AND status = 'READY' AND kind = 'ORIGINAL' AND content_fingerprint = $2
        ORDER BY version DESC LIMIT 1 FOR SHARE NOWAIT`, [candidateId, fingerprint]);
    return result.rows[0];
}

async function saveBatch(client: PoolClient, input: BatchInput, batch: PreparedBatch, signal: AbortSignal) {
    const { candidateId } = input;
    const isAd = input.purpose === 'AD_INSERT';
    const { entries, manifest } = batch;
    const { contentFingerprint, manifestVersion } = manifest;
    await lockBatch(client, candidateId, batch);
    signal.throwIfAborted();
    const existing = await findExisting(client, candidateId, isAd, contentFingerprint);
    let assetSetId: string;
    let version: number;
    if (existing) {
        if (existing.kind !== 'ORIGINAL' || existing.status !== 'READY' || existing.content_fingerprint !== contentFingerprint) {
            throw existingAssetSet();
        }
        assetSetId = existing.id;
        version = existing.version;
    } else {
        const created = await client.query<{ id: string; version: number }>(`INSERT INTO resource_asset_sets
            (candidate_id, kind, version, manifest_version, content_fingerprint)
            SELECT $1, 'ORIGINAL', COALESCE(MAX(version), 0) + 1, $2, $3 FROM resource_asset_sets WHERE candidate_id = $1
            RETURNING id, version`, [candidateId, manifestVersion, contentFingerprint]);
        assetSetId = created.rows[0].id;
        version = created.rows[0].version;
        await client.query(`INSERT INTO resource_assets (asset_set_id, file_id, relative_path, file_name, mime_type, size_bytes, sha256, role)
            SELECT $1, source.id, batch."relativePath", substring(batch."relativePath" FROM '[^/]+$'), source.mime_type,
                source.size, batch.sha256, batch.role
            FROM jsonb_to_recordset($2::jsonb) AS batch("fileId" uuid, "relativePath" text, sha256 text, role text)
            JOIN files source ON source.id = batch."fileId"`, [assetSetId, JSON.stringify(entries)]);
        await client.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = $2, updated_at = now() WHERE id = $1`,
            [assetSetId, !isAd]);
    }
    const { rows: files } = await client.query<RegisteredAsset>(`SELECT id AS "assetId", file_id AS "fileId", relative_path AS "relativePath"
        FROM resource_assets WHERE asset_set_id = $1 ORDER BY file_id`, [assetSetId]);
    if (files.length !== entries.length || files.some((file, index) =>
        file.fileId !== entries[index].fileId || file.relativePath !== entries[index].relativePath)) throw existingAssetSet();
    // 资产归属：候选绑定到发行版本后，资产集挂到该发行版本并推进资产指针。
    const ownership = await resolveEditionForCandidate(client, candidateId);
    if (ownership) {
        await attachAssetSetToEdition(client, { assetSetId, editionId: ownership.editionId, kind: 'ORIGINAL' });
    }
    signal.throwIfAborted();
    return {
        candidateId,
        assetSetId,
        kind: 'ORIGINAL',
        status: 'READY',
        version,
        contentFingerprint,
        idempotent: !!existing,
        files,
        editionId: ownership?.editionId ?? null,
    };
}

export async function importLocalAssetBatch(input: unknown, database: Pool = pool, options: ImportOptions = {}) {
    const parsed = batchSchema.safeParse(input);
    if (!parsed.success) throw new LocalAssetImportError(400, 'INVALID_IMPORT', 'Supply a candidate ID and 1–100 indexed files');
    const signal = options.signal ?? AbortSignal.timeout(60_000);
    signal.throwIfAborted();
    const batch = await prepareBatch(parsed.data, database, signal, options.uploadDir);
    signal.throwIfAborted();
    try {
        return await transaction(database, client => saveBatch(client, parsed.data, batch, signal));
    } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === '55P03') throw staleImport();
        if (code === '23505') throw existingAssetSet();
        throw error;
    }
}

export async function importLocalAsset(input: unknown, database: Pool = pool, options: ImportOptions = {}) {
    const parsed = inputSchema.safeParse(input);
    if (!parsed.success) throw new LocalAssetImportError(400, 'INVALID_IMPORT', 'Supply only candidateId and fileId as UUIDs');
    const { candidateId, fileId } = parsed.data;
    const { files, ...result } = await importLocalAssetBatch({ candidateId, files: [{ fileId }] }, database, options);
    return { ...result, fileId, assetId: files[0].assetId };
}
