import { Router, type Request, type Response } from 'express';
import { getAuthToken, requireAuth } from './auth.js';
import { pool } from '../db/index.js';
import { hashWebSessionToken } from '../services/webSessionStore.js';
import {
    BrandAssetPersistenceError,
    createBrandAssetVersion,
    disableBrandAssetVersion,
    enableBrandAssetVersion,
    getBrandAsset,
    getDisclaimerSiteConfig,
    listBrandAssets,
    setDisclaimerSiteConfig,
} from '../services/resource/brandAssetPersistenceService.js';
import { BrandAssetError, renderDisclaimerTemplate } from '../services/resource/brandAssetService.js';

/**
 * 品牌资产库 HTTP 入口（总方案 §4.3.4 / §8.3）。
 *
 * 只暴露版本化品牌资产与受限站点配置的读写；不提供品牌素材二进制的直接上传通道
 * （二进制素材复用既有 files 行，文件本体走既有上传链路）。
 */

const router = Router();
router.use(requireAuth);
router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

function actorOf(req: Request): string {
    const token = getAuthToken(req);
    return token ? `web:${hashWebSessionToken(token)}` : 'web:anonymous';
}

function sendError(res: Response, error: unknown) {
    if (error instanceof BrandAssetPersistenceError) {
        return res.status(error.statusCode).json({ error: error.message, code: error.code });
    }
    if (error instanceof BrandAssetError) {
        return res.status(400).json({ error: error.message, code: error.code });
    }
    console.error('品牌资产库操作失败');
    return res.status(500).json({ error: '品牌资产库操作失败' });
}

/** 品牌资产列表。 */
router.get('/', async (req: Request, res: Response) => {
    try {
        const assets = await listBrandAssets({
            assetKey: typeof req.query.assetKey === 'string' ? req.query.assetKey : undefined,
            role: typeof req.query.role === 'string' ? req.query.role : undefined,
            language: typeof req.query.language === 'string' ? req.query.language : undefined,
            enabledOnly: req.query.enabledOnly === 'true',
        }, pool);
        return res.json({ assets });
    } catch (error) { return sendError(res, error); }
});

/** 受限站点配置（免责声明渲染上下文）。 */
router.get('/disclaimer-config', async (_req: Request, res: Response) => {
    try {
        const config = await getDisclaimerSiteConfig(pool);
        return res.json({ config });
    } catch (error) { return sendError(res, error); }
});

router.put('/disclaimer-config', async (req: Request, res: Response) => {
    try {
        const config = await setDisclaimerSiteConfig({
            siteName: req.body?.siteName,
            contactChannel: req.body?.contactChannel,
            siteKey: req.body?.siteKey,
        }, pool);
        return res.json({ config });
    } catch (error) { return sendError(res, error); }
});

/** 渲染预览（只读，不落库）。 */
router.post('/preview', async (req: Request, res: Response) => {
    try {
        const asset = await getBrandAsset(req.body?.brandAssetId, pool);
        if (asset.role !== 'DISCLAIMER' || !asset.contentTemplate) {
            throw new BrandAssetPersistenceError(409, 'BRAND_ASSET_ROLE_INVALID', '只有免责声明品牌资产可以预览');
        }
        const config = await getDisclaimerSiteConfig(pool);
        if (!config) throw new BrandAssetPersistenceError(409, 'DISCLAIMER_CONFIG_MISSING', '尚未配置免责声明站点信息');
        const sourceKinds = Array.isArray(req.body?.sourceKinds)
            ? req.body.sourceKinds.filter((item: unknown): item is string => typeof item === 'string')
            : [];
        const rendered = renderDisclaimerTemplate(asset.contentTemplate, {
            siteName: typeof req.body?.siteName === 'string' && req.body.siteName.trim() ? req.body.siteName.trim() : config.siteName,
            contactChannel: typeof req.body?.contactChannel === 'string' && req.body.contactChannel.trim()
                ? req.body.contactChannel.trim() : config.contactChannel,
            sourceKinds,
            templateVersion: asset.version,
            generatedAt: new Date().toISOString(),
        });
        return res.json({ brandAssetId: asset.id, version: asset.version, ...rendered });
    } catch (error) { return sendError(res, error); }
});

/** 新建品牌资产版本（版本只增，不覆盖历史版本）。 */
router.post('/', async (req: Request, res: Response) => {
    try {
        const asset = await createBrandAssetVersion({
            assetKey: req.body?.assetKey,
            role: req.body?.role,
            language: req.body?.language,
            title: req.body?.title,
            contentTemplate: req.body?.contentTemplate,
            fileId: req.body?.fileId,
            relativePath: req.body?.relativePath,
            fileName: req.body?.fileName,
            sha256: req.body?.sha256,
            mimeType: req.body?.mimeType,
            sizeBytes: req.body?.sizeBytes,
            scope: req.body?.scope,
            enabled: req.body?.enabled,
            effectiveFrom: req.body?.effectiveFrom,
            effectiveUntil: req.body?.effectiveUntil,
            actor: actorOf(req),
        }, pool);
        return res.status(201).json({ asset });
    } catch (error) { return sendError(res, error); }
});

/** 单个品牌资产版本。 */
router.get('/:brandAssetId', async (req: Request, res: Response) => {
    try {
        return res.json({ asset: await getBrandAsset(req.params.brandAssetId, pool) });
    } catch (error) { return sendError(res, error); }
});

/** 启用某个版本（同键启用版本唯一）。 */
router.post('/:brandAssetId/enable', async (req: Request, res: Response) => {
    try {
        return res.json({ asset: await enableBrandAssetVersion(req.params.brandAssetId, pool) });
    } catch (error) { return sendError(res, error); }
});

/** 停用某个版本（历史版本保留）。 */
router.post('/:brandAssetId/disable', async (req: Request, res: Response) => {
    try {
        return res.json({ asset: await disableBrandAssetVersion(req.params.brandAssetId, pool) });
    } catch (error) { return sendError(res, error); }
});

export default router;
