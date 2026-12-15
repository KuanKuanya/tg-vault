import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Router, type Request, type Response } from 'express';
import { AssetExportError, withAssetExport } from '../services/resource/assetExport.js';
import { importLocalAsset, importLocalAssetBatch, LocalAssetImportError } from '../services/resource/localAssetImport.js';
import { getCurrentAssetSets, searchIndexedLocalFiles } from '../services/resource/localAssetQueries.js';
import { requireAuth } from './auth.js';

const router = Router();
router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
router.use(requireAuth);

function sendError(res: Response, error: unknown, requestId?: string) {
    if (error instanceof LocalAssetImportError) {
        return res.status(error.statusCode).json({ error: error.message, code: error.code, retryable: false, requestId });
    }
    console.error('Local asset operation failed', { requestId });
    return res.status(500).json({ error: 'Local asset operation failed', code: 'IMPORT_FAILED', retryable: true, requestId });
}

router.get('/local-files', async (req, res) => {
    try { return res.json(await searchIndexedLocalFiles(req.query)); }
    catch (error) { return sendError(res, error); }
});

router.get('/current', async (req, res) => {
    try { return res.json(await getCurrentAssetSets(req.query.candidateId)); }
    catch (error) { return sendError(res, error); }
});

router.get('/export', async (req, res) => {
    const disconnected = new AbortController();
    const abort = () => disconnected.abort();
    res.once('close', abort);
    const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(180_000)]);
    try {
        await withAssetExport(req.query, async archive => {
            res.attachment(archive.filename);
            res.setHeader('Content-Length', archive.sizeBytes);
            await pipeline(createReadStream(archive.path), res, { signal: archive.signal });
        }, undefined, { signal });
    } catch (error) {
        if (disconnected.signal.aborted || res.destroyed) return;
        if (res.headersSent) return res.destroy();
        res.removeHeader('Content-Disposition');
        res.removeHeader('Content-Length');
        res.removeHeader('Content-Type');
        if (signal.aborted) return res.status(504).json({ error: 'Export timed out', code: 'EXPORT_TIMEOUT' });
        if (error instanceof AssetExportError || error instanceof LocalAssetImportError) {
            return res.status(error.statusCode).json({ error: error.message, code: error.code });
        }
        console.error('Asset export failed');
        return res.status(500).json({ error: 'Export failed', code: 'EXPORT_FAILED' });
    } finally {
        res.off('close', abort);
    }
});

async function handleImport(req: Request, res: Response, importer: typeof importLocalAsset | typeof importLocalAssetBatch) {
    const incoming = req.get('X-Request-Id');
    const requestId = incoming && /^[A-Za-z0-9._:-]{1,128}$/.test(incoming) ? incoming : randomUUID();
    res.setHeader('X-Request-Id', requestId);
    const disconnected = new AbortController();
    const abort = () => disconnected.abort();
    res.once('close', abort);
    const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(60_000)]);
    try {
        const result = await importer(req.body, undefined, { signal });
        return res.status(result.idempotent ? 200 : 201).json({ ...result, requestId });
    } catch (error) {
        if (disconnected.signal.aborted) return;
        if (signal.aborted) return res.status(504).json({ error: 'Import timed out', code: 'IMPORT_TIMEOUT', retryable: true, requestId });
        return sendError(res, error, requestId);
    } finally {
        res.off('close', abort);
    }
}

router.post('/import-local', (req, res) => handleImport(req, res, importLocalAsset));
router.post('/import-local-batch', (req, res) => handleImport(req, res, importLocalAssetBatch));

export default router;
