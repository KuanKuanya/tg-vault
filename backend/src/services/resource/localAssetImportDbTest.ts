import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { unzipSync } from 'fflate';
import type { Pool } from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import { LocalStorageProvider } from '../storage/localStorageProvider.js';
import { approvePersistedAdInsertionPlan, createPersistedAdInsertionPlan } from './adInsertionPersistenceService.js';
import { confirmPersistedAdScan, createPersistedAdScan } from './adScanPersistenceService.js';
import { withAssetExport } from './assetExport.js';
import { importLocalAsset, importLocalAssetBatch, readLocalFile } from './localAssetImport.js';
import { getCurrentAssetSets, searchIndexedLocalFiles } from './localAssetQueries.js';
import { buildManifest } from './manifestService.js';
import { reviewResourceCandidate } from './resourceService.js';

const payload = Buffer.from('fixture content');
const sha256 = createHash('sha256').update(payload).digest('hex');

async function withFixture(operation: (database: Pool, uploadDir: string, input: { candidateId: string; fileId: string }) => Promise<void>) {
    const temporary = await mkdtemp(join(tmpdir(), 'tgvault-local-import-'));
    const uploadDir = join(temporary, 'uploads');
    try {
        await mkdir(uploadDir);
        const path = join(uploadDir, 'stored.bin');
        await writeFile(path, payload);
        await withScratchDatabase(async database => {
            const source = await database.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', 'import') RETURNING id`);
            const candidate = await database.query(`INSERT INTO resource_candidates (source_id, external_key, title, status)
                VALUES ($1, 'test', 'Local import', 'approved') RETURNING id`, [source.rows[0].id]);
            const file = await database.query(`INSERT INTO files (name, stored_name, type, size, path, mime_type)
                VALUES ('example.txt', 'stored.bin', 'document', $1, $2, 'text/plain') RETURNING id`, [payload.length, path]);
            await operation(database, uploadDir, { candidateId: candidate.rows[0].id, fileId: file.rows[0].id });
        });
    } finally {
        await rm(temporary, { recursive: true, force: true });
    }
}

async function addLocalFile(database: Pool, uploadDir: string, name: string) {
    const storedName = randomUUID();
    const path = join(uploadDir, storedName);
    await writeFile(path, payload);
    const { rows } = await database.query<{ id: string }>(`INSERT INTO files (name, stored_name, type, size, path, mime_type)
        VALUES ($1, $2, 'document', $3, $4, 'text/plain') RETURNING id`, [name, storedName, payload.length, path]);
    return rows[0].id;
}

test('batch import preserves nested names, supports idempotent ad registration and produces a usable insertion set', async () => {
    await withFixture(async (database, uploadDir, { candidateId, fileId }) => {
        const promo = await addLocalFile(database, uploadDir, 'promo.txt');
        const notice = await addLocalFile(database, uploadDir, 'notice.txt');
        const options = { uploadDir };
        const ads = { candidateId, purpose: 'AD_INSERT', files: [{ fileId: notice }] };
        assert.deepEqual(await getCurrentAssetSets(candidateId, database), { candidateId, current: null, adSets: [] });
        await assert.rejects(importLocalAssetBatch(ads, database, options), { code: 'ASSET_SET_REQUIRED' });
        const files = [{ fileId, relativePath: 'manual/guide.txt' }, { fileId: promo }];
        const imports = await Promise.all([files, [...files].reverse()].map(items =>
            importLocalAssetBatch({ candidateId, files: items }, database, options)));
        assert.equal(imports.filter(result => !result.idempotent).length, 1);
        assert.equal(imports[0].assetSetId, imports[1].assetSetId);
        const registrations = await Promise.all([1, 2].map(() => importLocalAssetBatch(ads, database, options)));
        assert.equal(registrations.filter(result => !result.idempotent).length, 1);
        const state = await getCurrentAssetSets(candidateId, database);
        assert.equal(state.current?.assetSetId, imports[0].assetSetId);
        assert.deepEqual(state.current.files.map(file => file.relativePath), ['manual/guide.txt', 'promo.txt']);
        assert.equal(state.adSets.length, 1);
        assert.equal(state.adSets[0].files[0].role, 'AD_INSERT');
        assert.doesNotMatch(JSON.stringify(state), /tgvault-local-import|stored\.bin|source_ref/);
        const scan = await createPersistedAdScan({ assetSetId: state.current.assetSetId, policySnapshot: {
            rules: [{ id: 'promo', mode: 'contains', value: 'promo', action: 'REVIEW' }],
            allowlist: [], allowedExtensions: ['txt'], maxDepth: 2,
        } }, database);
        const cleaned = await confirmPersistedAdScan({ taskId: scan.processingTaskId, scanVersion: scan.scanVersion,
            selectedAssetIds: [state.current.files[1].assetId], action: 'QUARANTINE' }, database);
        const plan = await createPersistedAdInsertionPlan({ candidateId, assetSetId: cleaned.outputAssetSetId,
            adAssetSetId: state.adSets[0].assetSetId, targetDirectory: '', maxDepth: 0, selection: 'ALL',
            conflictPolicy: 'SKIP', idempotencyKey: randomUUID() }, database);
        await approvePersistedAdInsertionPlan({ planId: plan.insertionPlanId, planVersion: plan.planVersion }, database);
        const { current } = await getCurrentAssetSets(candidateId, database);
        assert.equal(current?.kind, 'BRANDED');
        assert.equal(current.version, 4);
        assert.deepEqual(current.files.map(file => [file.relativePath, file.fileId]), [['manual/guide.txt', fileId], ['notice.txt', notice]]);
        await assert.rejects(withAssetExport({ candidateId, assetSetId: cleaned.outputAssetSetId },
            async () => assert.fail('A previous version cannot be exported'), database, options), { code: 'EXPORT_NOT_READY' });
        await withAssetExport({ candidateId, assetSetId: current.assetSetId }, async archive => {
            const files = unzipSync(await readFile(archive.path));
            assert.deepEqual(Object.keys(files).sort(), ['manual/guide.txt', 'notice.txt']);
            assert.deepEqual(Buffer.from(files['manual/guide.txt']), payload);
            assert.deepEqual(Buffer.from(files['notice.txt']), payload);
        }, database, options);
    });
});

test('ZIP export validates approval, current version and local bytes before sending and discards temporary files', async () => {
    await withFixture(async (database, uploadDir, { candidateId, fileId }) => {
        const options = { uploadDir };
        const relativePath = '资料/演示/使用说明.txt';
        const original = await importLocalAssetBatch({ candidateId, files: [{ fileId, relativePath }] }, database, options);
        const disallow = async () => assert.fail('Invalid or incomplete ZIP must not reach the download handler');
        await assert.rejects(withAssetExport({ candidateId, assetSetId: original.assetSetId }, disallow, database, options),
            { code: 'EXPORT_NOT_READY' });
        const scan = await createPersistedAdScan({ assetSetId: original.assetSetId, policySnapshot: {
            rules: [{ id: 'unused', mode: 'contains', value: 'absent', action: 'REVIEW' }],
            allowlist: [], allowedExtensions: ['txt'], maxDepth: 5,
        } }, database);
        const cleaned = await confirmPersistedAdScan({ taskId: scan.processingTaskId, scanVersion: scan.scanVersion,
            selectedAssetIds: [], action: 'KEEP_ALL' }, database);
        const query = { candidateId, assetSetId: cleaned.outputAssetSetId };
        await assert.rejects(withAssetExport({ ...query, path: 'file' }, disallow, database, options), { code: 'INVALID_EXPORT' });
        await assert.rejects(withAssetExport({ ...query, candidateId: randomUUID() }, disallow, database, options), { code: 'EXPORT_NOT_READY' });
        await assert.rejects(withAssetExport(query, disallow, database, { ...options, signal: AbortSignal.abort() }), { name: 'AbortError' });
        let temporary = '';
        await withAssetExport(query, async archive => {
            temporary = archive.path;
            assert.equal(archive.filename, `resource-${query.assetSetId}-v2.zip`);
            const bytes = await readFile(archive.path);
            assert.equal(bytes.length, archive.sizeBytes);
            const files = unzipSync(bytes);
            assert.deepEqual(Object.keys(files), [relativePath]);
            assert.deepEqual(Buffer.from(files[relativePath]), payload);
        }, database, options);
        await assert.rejects(readFile(temporary), { code: 'ENOENT' });
        await assert.rejects(withAssetExport(query, async archive => {
            temporary = archive.path;
            throw new Error('cancel download');
        }, database, options), /cancel download/);
        await assert.rejects(readFile(temporary), { code: 'ENOENT' });
        await writeFile(join(uploadDir, 'stored.bin'), Buffer.alloc(payload.length));
        await assert.rejects(withAssetExport(query, disallow, database, options), { code: 'FILE_CHANGED' });
        await database.query(`UPDATE files SET size = 1 WHERE id = $1`, [fileId]);
        await assert.rejects(withAssetExport(query, disallow, database, options), { code: 'LOCAL_FILE_REQUIRED' });
        await database.query(`UPDATE resource_candidates SET status = 'reviewing' WHERE id = $1`, [candidateId]);
        await assert.rejects(withAssetExport(query, disallow, database, options), { code: 'EXPORT_NOT_READY' });
    });
});

test('batch import rejects untrusted paths, conflicting names, stale candidates and oversized or missing inputs atomically', async () => {
    await withFixture(async (database, uploadDir, { candidateId, fileId }) => {
        const other = await addLocalFile(database, uploadDir, 'example.txt');
        const run = (files: unknown[], expectedReviewVersion?: string) =>
            importLocalAssetBatch({ candidateId, files, expectedReviewVersion }, database, { uploadDir });
        await assert.rejects(run([{ fileId }], '0'), { code: 'IMPORT_STALE' });
        await assert.rejects(run([{ fileId, path: 'denied' }]), { code: 'INVALID_IMPORT' });
        await assert.rejects(run([{ fileId }, { fileId }]), { code: 'INVALID_IMPORT' });
        await assert.rejects(run([{ fileId }, { fileId: randomUUID() }]), { code: 'FILE_NOT_FOUND' });
        for (const relativePath of ['../invalid', 'C:/uploads/file', '/file.txt']) {
            await assert.rejects(run([{ fileId }, { fileId: other, relativePath }]), { code: 'INVALID_FILE_NAME' });
        }
        for (const relativePath of ['EXAMPLE.txt', 'example.txt/sub.txt']) {
            await assert.rejects(run([{ fileId }, { fileId: other, relativePath }]), { code: 'INVALID_IMPORT' });
        }
        await database.query('UPDATE files SET size = 67108864 WHERE id = $1', [other]);
        await assert.rejects(run([{ fileId }, { fileId: other }]), { code: 'FILE_TOO_LARGE' });
        assert.equal((await database.query('SELECT id FROM resource_asset_sets')).rowCount, 0);
    });
});

test('local index search and resumable reads exclude cloud files and never return physical paths', async () => {
    await withFixture(async (database, uploadDir, { candidateId, fileId }) => {
        const other = await addLocalFile(database, uploadDir, 'example%extra.txt');
        const page = await searchIndexedLocalFiles({ search: 'EXAMPLE', limit: '1' }, database);
        assert.equal(page.hasMore, true);
        assert.equal(page.items.length, 1);
        const search = await searchIndexedLocalFiles({ search: '%' }, database);
        assert.deepEqual(search.items, [{ fileId: other, name: 'example%extra.txt', sizeBytes: payload.length, mimeType: 'text/plain' }]);
        const read = async (offset: number, signal = new AbortController().signal) => {
            const chunks: Uint8Array[] = [];
            for await (const chunk of readLocalFile(fileId, offset, signal, database, { uploadDir })) chunks.push(chunk);
            return Buffer.concat(chunks);
        };
        assert.deepEqual(await read(3), payload.subarray(3));
        assert.equal((await read(payload.length)).length, 0);
        await assert.rejects(read(payload.length + 1), { code: 'INVALID_READ' });
        await assert.rejects(read(0, AbortSignal.abort()), { name: 'AbortError' });
        const outside = join(uploadDir, '..', 'outside.bin');
        await writeFile(outside, payload);
        await database.query(`UPDATE files SET path = $2 WHERE id = $1`, [fileId, outside]);
        await assert.rejects(read(0), { code: 'FILE_UNAVAILABLE' });
        const account = await database.query(`INSERT INTO storage_accounts (type, name, config) VALUES ('quark', 'remote', '{}') RETURNING id`);
        await database.query('UPDATE files SET storage_account_id = $2 WHERE id = $1', [fileId, account.rows[0].id]);
        await assert.rejects(read(0), { code: 'NOT_LOCAL' });
        assert.equal((await searchIndexedLocalFiles({}, database)).items.length, 1);
        await database.query(`UPDATE resource_candidates SET status = 'reviewing' WHERE id = $1`, [candidateId]);
        await assert.rejects(getCurrentAssetSets(candidateId, database), { code: 'CANDIDATE_NOT_APPROVED' });
    });
});

test('local asset imports only accept two UUIDs and support cancellation before access', async () => {
    const input = { candidateId: randomUUID(), fileId: randomUUID() };
    await assert.rejects(importLocalAsset({ ...input, path: 'anything' }), { code: 'INVALID_IMPORT' });
    await assert.rejects(importLocalAsset({ ...input, fileId: '../file' }), { code: 'INVALID_IMPORT' });
    await assert.rejects(importLocalAsset(input, undefined, { signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('concurrent local imports create one immutable current ORIGINAL and never replace another current version', async () => {
    await withFixture(async (database, uploadDir, input) => {
        const run = () => importLocalAsset(input, database, { uploadDir });
        const results = await Promise.all([run(), run(), run()]);
        assert.equal(results.filter(result => !result.idempotent).length, 1);
        assert.equal(new Set(results.map(result => result.assetId)).size, 1);
        assert.equal(new Set(results.map(result => result.assetSetId)).size, 1);
        const imported = results[0];
        const manifest = buildManifest([{ relativePath: 'example.txt', sizeBytes: payload.length, role: 'FILE', sha256 }]);
        assert.equal(imported.contentFingerprint, manifest.contentFingerprint);
        assert.doesNotMatch(JSON.stringify(imported), /stored\.bin|example\.txt|tgvault-local-import/);
        const assets = await database.query(`SELECT sets.kind, sets.status, sets.is_current, sets.version, asset.file_id,
            asset.relative_path, asset.mime_type, asset.sha256 FROM resource_assets asset JOIN resource_asset_sets sets ON sets.id = asset.asset_set_id`);
        assert.deepEqual(assets.rows, [{ kind: 'ORIGINAL', status: 'READY', is_current: true, version: 1, file_id: input.fileId,
            relative_path: 'example.txt', mime_type: 'text/plain', sha256 }]);
        assert.deepEqual(await readFile(join(uploadDir, 'stored.bin')), payload);
        await writeFile(join(uploadDir, 'stored.bin'), Buffer.alloc(payload.length));
        await assert.rejects(run(), { code: 'ASSET_SET_EXISTS' });
        await writeFile(join(uploadDir, 'stored.bin'), payload);
        const next = await database.query(`INSERT INTO resource_asset_sets (candidate_id, parent_set_id, kind, version, content_fingerprint)
            VALUES ($1, $2, 'CLEANED', 2, $3) RETURNING id`, [input.candidateId, imported.assetSetId, imported.contentFingerprint]);
        await database.query(`INSERT INTO resource_assets (asset_set_id, file_id, relative_path, file_name, size_bytes, sha256)
            VALUES ($1, $2, 'example.txt', 'example.txt', $3, $4)`, [next.rows[0].id, input.fileId, payload.length, sha256]);
        await database.query('UPDATE resource_asset_sets SET is_current = false WHERE id = $1', [imported.assetSetId]);
        await database.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [next.rows[0].id]);
        await assert.rejects(run(), { code: 'ASSET_SET_EXISTS' });
        assert.equal((await database.query('SELECT id FROM resource_asset_sets WHERE is_current')).rows[0].id, next.rows[0].id);
        await reviewResourceCandidate(input.candidateId, { status: 'rejected' }, database);
        await assert.rejects(run(), { code: 'CANDIDATE_NOT_APPROVED' });
        await reviewResourceCandidate(input.candidateId, { status: 'approved' }, database);
        const reimports = await Promise.all([run(), run(), run()]);
        assert.equal(reimports.filter(result => !result.idempotent).length, 1);
        assert.equal(new Set(reimports.map(result => result.assetSetId)).size, 1);
        assert.ok(reimports.every(result => result.version === 3));
        const history = await database.query('SELECT version, is_current FROM resource_asset_sets ORDER BY version');
        assert.deepEqual(history.rows, [{ version: 1, is_current: false }, { version: 2, is_current: false }, { version: 3, is_current: true }]);
    });
});

test('local import rejects unapproved candidates, cloud accounts, stale sizes and paths outside the upload directory', async () => {
    await withFixture(async (database, uploadDir, input) => {
        const run = () => importLocalAsset(input, database, { uploadDir });
        await assert.rejects(importLocalAsset({ ...input, fileId: randomUUID() }, database, { uploadDir }), { code: 'FILE_NOT_FOUND' });
        await database.query(`UPDATE resource_candidates SET status = 'reviewing' WHERE id = $1`, [input.candidateId]);
        await assert.rejects(run(), { code: 'CANDIDATE_NOT_APPROVED' });
        await database.query(`UPDATE resource_candidates SET status = 'approved' WHERE id = $1`, [input.candidateId]);
        const account = await database.query(`INSERT INTO storage_accounts (type, name, config) VALUES ('quark', 'remote', '{}') RETURNING id`);
        await database.query('UPDATE files SET storage_account_id = $2 WHERE id = $1', [input.fileId, account.rows[0].id]);
        await assert.rejects(run(), { code: 'NOT_LOCAL' });
        await database.query('UPDATE files SET storage_account_id = NULL, size = 67108865 WHERE id = $1', [input.fileId]);
        await assert.rejects(run(), { statusCode: 413 });
        await database.query('UPDATE files SET size = 1 WHERE id = $1', [input.fileId]);
        await assert.rejects(run(), { code: 'FILE_CHANGED' });
        const outside = join(uploadDir, '..', 'outside.bin');
        await writeFile(outside, payload);
        await database.query('UPDATE files SET size = $2, path = $3 WHERE id = $1', [input.fileId, payload.length, outside]);
        await assert.rejects(run(), { code: 'FILE_UNAVAILABLE' });
        assert.equal((await database.query('SELECT id FROM resource_asset_sets')).rowCount, 0);
    });
});

test('index or candidate updates during streaming invalidate the transaction', async context => {
    await withFixture(async (database, uploadDir, input) => {
        const storage = new LocalStorageProvider(uploadDir);
        const open = storage.getFileStream.bind(storage);
        const changes = [
            () => database.query(`UPDATE files SET name = 'updated.txt' WHERE id = $1`, [input.fileId]),
            () => database.query(`UPDATE resource_candidates SET status = 'rejected' WHERE id = $1`, [input.candidateId]),
        ];
        context.mock.method(LocalStorageProvider.prototype, 'getFileStream', async (path: string) => {
            await changes.shift()!();
            return open(path);
        });
        const run = () => importLocalAsset(input, database, { uploadDir });
        await assert.rejects(run(), { code: 'IMPORT_STALE' });
        await assert.rejects(run(), { code: 'IMPORT_STALE' });
        assert.equal((await database.query('SELECT id FROM resource_asset_sets')).rowCount, 0);
    });
});
