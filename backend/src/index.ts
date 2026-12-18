import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';

import filesRouter, { legacyMediaHandler } from './routes/files.js';
import scopedFolderOperationsRouter from './routes/folderOperations.js';
import uploadRouter, { apiRouter as apiUploadRouter } from './routes/upload.js';
import storageRouter from './routes/storage.js';
import chunkedUploadRouter from './routes/chunkedUpload.js';
import tasksRouter from './routes/tasks.js';
import subscriptionsRouter from './routes/subscriptions.js';
import qbittorrentRouter from './routes/qbittorrent.js';
import { startQbTasks, stopQbTasks } from './services/qbittorrentTasks.js';
import authRouter, { requireAuth } from './routes/auth.js';
import { createSystemRouter } from './routes/system.js';
import { requireAuthOrSignedUrl } from './middleware/signedUrl.js';
import { initTelegramBot, stopTelegramBot, sendUpdateNotificationToUser } from './services/telegramBot.js';
import { applyEffectiveTelegramBotConfig } from './services/telegramBotConfig.js';
import { classifyTelegramBotStartupError, getTelegramBotStatus, markTelegramBotError, resetTelegramBotStatus, telegramBotBlocksReadiness } from './services/telegramBotStatus.js';
import { createInitialTelegramRecovery } from './services/telegramInitialRecovery.js';
import { isTelegramUserClientReady, restoreEnabledTelegramUserAccountsAfterRestart } from './services/telegramUserClient.js';
import { installTelegramMultiAccountRuntimeAdapters } from './services/telegramMultiAccountRuntime.js';
import { shutdownTelegramUserClientPool, getTelegramUserClientPoolState } from './services/telegramUserClientPool.js';
import { isInitialSetupRequired } from './utils/authSettings.js';
import { get2FAReadiness } from './utils/security.js';
import { assertDatabaseCurrent, pool } from './db/index.js';
import helmet from 'helmet';
import crypto from 'node:crypto';
import { normalizeRequestId } from './services/operationalEvents.js';
import { markTransferTasksAfterRestart } from './services/transferTasks.js';

import { recoverMediaDerivativeJobs } from './services/mediaDerivatives.js';
import { applyPersistedOrphanCleanupSetting, startPeriodicCleanup } from './services/orphanCleanup.js';
import { loadFileDownloadConcurrencySetting } from './services/telegramFileConcurrency.js';
import { logRuntimeConfigSummary, validateRuntimeConfig } from './utils/runtimeConfig.js';
import { APP_VERSION } from './services/appVersion.js';
import { createUpdateChecker } from './services/updateChecker.js';
import { mcpRouter, mcpAdminRouter } from './routes/mcp.js';
import { recoverMcpUploads, stopMcpUploads } from './mcp/uploads.js';
import { cleanupMcpRecords } from './mcp/operations.js';
import { closeMcpLockPools } from './mcp/lockPool.js';
import { recoverMcpFileBatches, stopMcpFileBatches } from './mcp/fileBatches.js';
import resourceSourcesRouter from './routes/resourceSources.js';
import resourceAutomationRouter from './routes/resourceAutomation.js';
import resourceCandidatesRouter from './routes/resourceCandidates.js';
import resourcePublishRouter from './routes/resourcePublish.js';
import resourcePublicationRouter from './routes/resourcePublication.js';
import resourceOperationsRouter from './routes/resourceOperations.js';
import resourceLifecycleRouter from './routes/resourceLifecycle.js';
import { HaloSyncManager } from './services/resource/haloSyncManager.js';
import { haloRouter } from './routes/haloSync.js';
import { startCloudShares } from './services/resource/ownShareWorker.js';
import { syncApprovedResources } from './services/resource/autoDistribution.js';
import resourceProcessingRouter from './routes/resourceProcessing.js';
import resourceVideoRouter from './routes/resourceVideo.js';
import { startVideoBrandingWorker } from './services/resource/videoBrandingWorker.js';
import resourceAdInsertionRouter from './routes/resourceAdInsertion.js';
import resourceBrandAssetsRouter from './routes/resourceBrandAssets.js';
import resourceAiRouter from './routes/resourceAi.js';
import resourceImagesRouter from './routes/resourceImages.js';
import resourceCostsRouter from './routes/resourceCosts.js';
import resourceCollectorWebhooksRouter from './routes/resourceCollectorWebhooks.js';
import { aiManager } from './services/resource/aiManager.js';
import { assertPreviewPublic } from './services/resource/imagePublicPreviewService.js';
import resourceAssetsRouter from './routes/resourceAssets.js';
import resourceDistributionsRouter from './routes/resourceDistributions.js';
import resourceMastersRouter from './routes/resourceMasters.js';
import resourceDeliveryRouter from './routes/resourceDelivery.js';
import resourceCollectionRouter from './routes/resourceCollection.js';
import resourceChainRouter from './routes/resourceChain.js';
import { startCollectionScheduler } from './services/resource/collectionScheduler.js';
import { startParseWorker } from './services/resource/parseWorker.js';
import { cloudSaveRouter } from './routes/resourceCloudSaves.js';
import { configuredDrives } from './services/pan/cloudSave.js';
import { DriveAccounts } from './services/pan/driveAccounts.js';
import { quarkNative } from './services/pan/quarkNative.js';
import { baiduNative } from './services/pan/baiduNative.js';
import { startCloudSaves } from './services/resource/cloudSaveWorker.js';
import { startDistributionScheduler } from './services/resource/distributionScheduler.js';
import type { DistributionAccount } from './services/resource/distributionHealth.js';
import { prepareAcceptanceAccounts } from './services/pan/acceptancePanProvider.js';
import { resolveProductionDistributionAccounts } from './services/pan/productionPanProvider.js';
import { registerProductionPanProviders } from './services/pan/productionPanProviderRegistration.js';
import { snapshotOperationsMetrics } from './services/resource/operationsMetricsService.js';
import { startInspectionScheduler, stopInspectionScheduler } from './services/resource/inspectionScheduler.js';
import { startEditionTrackingWorker, stopEditionTrackingWorker } from './services/resource/editionTrackingWorker.js';

dotenv.config();
const runtimeConfigSummary = validateRuntimeConfig();
logRuntimeConfigSummary(runtimeConfigSummary);

const app = express();
app.set('trust proxy', process.env.TRUST_PROXY || 'loopback');
const PORT = process.env.PORT || 51947;
const updateCheckEnabled = !/^(0|false|no|off)$/i.test(process.env.UPDATE_CHECK_ENABLED || 'true');
const updateChecker = createUpdateChecker({
    currentVersion: APP_VERSION,
    repository: process.env.UPDATE_CHECK_REPOSITORY || 'hicocos/tg-vault',
    enabled: updateCheckEnabled,
    sendBotMessage: sendUpdateNotificationToUser,
});
let updateCheckTimer: ReturnType<typeof setInterval> | null = null;
let metricsSnapshotTimer: ReturnType<typeof setInterval> | null = null;
let distributionWorker: ReturnType<typeof startDistributionScheduler> | undefined;
const cloudDrives = new DriveAccounts(pool, configuredDrives(), { quark: quarkNative, baidu: baiduNative });
const haloManager = new HaloSyncManager(pool, running => { app.locals.haloPublishWorkerEnabled = running; });
let cloudWorker: ReturnType<typeof startCloudSaves>;
let cloudSharesWorker: ReturnType<typeof startCloudShares> | undefined;
let videoWorker: ReturnType<typeof startVideoBrandingWorker> | undefined;
let collectionWorker: ReturnType<typeof startCollectionScheduler> | undefined;
let parseWorker: ReturnType<typeof startParseWorker> | undefined;
let inspectionWorker: ReturnType<typeof startInspectionScheduler> | undefined;
let editionTrackingWorker: ReturnType<typeof startEditionTrackingWorker> | undefined;
let distributionAccounts: DistributionAccount[] = [];
let readinessProbeTimer: ReturnType<typeof setInterval> | null = null;

interface DependencyReadinessSnapshot {
    ready: boolean;
    checkedAt: string | null;
    error: string | null;
}

let dependencyReadiness: DependencyReadinessSnapshot = { ready: false, checkedAt: null, error: '依赖尚未检查' };

async function refreshDependencyReadiness(): Promise<DependencyReadinessSnapshot> {
    try {
        await assertDatabaseCurrent();
        await pool.query('SELECT 1');
        const { storageManager } = await import('./services/storage.js');
        await storageManager.assertReady();
        const twoFactor = await get2FAReadiness();
        if (!twoFactor.ready) throw new Error('2FA 密钥不可读取');
        dependencyReadiness = { ready: true, checkedAt: new Date().toISOString(), error: null };
    } catch (error) {
        dependencyReadiness = {
            ready: false,
            checkedAt: new Date().toISOString(),
            error: error instanceof Error ? error.message : String(error),
        };
    }
    return dependencyReadiness;
}

// 确保上传目录存在
const UPLOAD_DIR = process.env.UPLOAD_DIR || './data/uploads';
const THUMBNAIL_DIR = process.env.THUMBNAIL_DIR || './data/thumbnails';
const PREVIEW_DIR = process.env.PREVIEW_DIR || './data/previews';
const CHUNK_DIR = process.env.CHUNK_DIR || './data/chunks';

if (!fs.existsSync(UPLOAD_DIR)) {
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    console.log(`📁 创建上传目录: ${UPLOAD_DIR}`);
}

if (!fs.existsSync(THUMBNAIL_DIR)) {
    fs.mkdirSync(THUMBNAIL_DIR, { recursive: true });
    console.log(`📁 创建缩略图目录: ${THUMBNAIL_DIR}`);
}

if (!fs.existsSync(PREVIEW_DIR)) {
    fs.mkdirSync(PREVIEW_DIR, { recursive: true });
    console.log(`🎞️ 创建预览目录: ${PREVIEW_DIR}`);
}

if (!fs.existsSync(CHUNK_DIR)) {
    fs.mkdirSync(CHUNK_DIR, { recursive: true });
    console.log(`📁 创建分块目录: ${CHUNK_DIR}`);
}

const configuredCorsOrigin = process.env.CORS_ORIGIN || '';
const allowedOrigins = configuredCorsOrigin
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean);
const allowAnyOrigin = allowedOrigins.includes('*');

app.use(cors({
    origin: allowAnyOrigin
        ? true
        : (origin, callback) => {
            if (!origin || allowedOrigins.includes(origin)) {
                return callback(null, true);
            }
            return callback(null, false);
        },
    credentials: !allowAnyOrigin,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH'],
    allowedHeaders: ['Content-Type', 'X-API-Key', 'X-Upload-Id', 'X-Chunk-Index', 'X-Chunk-Size', 'X-Chunk-Sha256', 'X-Content-SHA256', 'Content-Range', 'X-Confirmation-Token', 'X-MCP-Upload-Ticket', 'Authorization', 'MCP-Protocol-Version', 'MCP-Session-Id', 'Last-Event-ID', 'Idempotency-Key'],
    exposedHeaders: ['MCP-Session-Id', 'WWW-Authenticate', 'Retry-After', 'X-Request-Id', 'Idempotency-Replayed'],
}));

app.use((req, res, next) => {
    const provided = normalizeRequestId(req.headers['x-request-id']);
    const requestId = provided || crypto.randomUUID();
    res.locals.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    // 文件列表、下载地址和账户设置都可能包含私密数据。媒体响应按需单独指定缓存策略。
    res.setHeader('Cache-Control', 'private, no-store');
    next();
});

// Browser-side CSRF/origin guard for state-changing requests. Non-browser API clients
// often omit Origin; those requests still require normal authentication/API keys.
app.use((req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const origin = req.headers.origin;
    if (!origin) return next();
    if (!allowAnyOrigin && !allowedOrigins.includes(origin)) {
        return res.status(403).json({ error: 'Origin not allowed' });
    }
    next();
});

// 安全头部
app.use(helmet({
    contentSecurityPolicy: {
        useDefaults: true,
        directives: {
            "default-src": ["'self'"],
            "img-src": ["'self'", "data:", "blob:", "https:"],
            "media-src": ["'self'", "blob:", "https:"],
            "connect-src": ["'self'", "https:"],
            "style-src": ["'self'", "'unsafe-inline'"],
            "script-src": ["'self'"],
        },
    },
    crossOriginResourcePolicy: { policy: "cross-origin" },
    hsts: { maxAge: 31536000, includeSubDomains: true },
}));

// M6 Webhook 采集入口：必须挂在全局 express.json() 之前，
// 否则原始请求体已被 JSON 解析，HMAC 校验拿不到签名字节。
app.use('/api/resource-webhooks', resourceCollectorWebhooksRouter);

const parseJson = express.json({ limit: process.env.JSON_BODY_LIMIT || '2mb' });
// One MiB of text can expand to six MiB when JSON escapes control characters.
const parseMcpJson = express.json({ limit: '7mb' });
app.use((req, res, next) => {
    const parse = req.path === '/mcp' || req.path === '/mcp/' ? parseMcpJson : parseJson;
    parse(req, res, (error?: { status?: number }) => {
        // 解析异常可能携带完整请求体（含密码或密钥），不能把它写入日志。
        if (!error) return next();
        if (error.status === 413) return res.status(413).json({ error: 'JSON 请求体过大', code: 'PAYLOAD_TOO_LARGE' });
        if (error.status === 415) return res.status(415).json({ error: '不支持的请求编码', code: 'UNSUPPORTED_ENCODING' });
        if (error.status === 400) return res.status(400).json({ error: 'JSON 请求体无效', code: 'INVALID_JSON' });
        next(error);
    });
});

// 认证路由（不需要认证）
app.use('/api/auth', authRouter);
app.use('/mcp', mcpRouter);
app.use('/api/mcp/admin', mcpAdminRouter);

// 旧的静态链接也必须隔离上传内容，并在复用缓存前检查登录状态。
app.use('/uploads', requireAuth, legacyMediaHandler(UPLOAD_DIR));
// 资源封面由公开 Halo 站点直接引用；仅放行 TG Vault 生成的只读封面文件，其余缩略图仍需登录。
const PUBLIC_RESOURCE_COVER = /^\/resource_[a-f0-9]{24}\.webp$/;
app.use('/thumbnails', async (req, res, next) => {
    if ((req.method !== 'GET' && req.method !== 'HEAD') || !PUBLIC_RESOURCE_COVER.test(req.path)) {
        return requireAuth(req, res, next);
    }
    // M6：文件名白名单之外再查一次库——公开预览必须 active + authorized，且其 usage 仍为 approved；
    // 任何数据库异常一律失败关闭（不得回落到「只凭文件名放行」）。
    const token = req.path.replace(/^\//, '').replace(/\.webp$/, '');
    try {
        await assertPreviewPublic(pool, token);
    } catch {
        return requireAuth(req, res, next);
    }
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return next();
}, legacyMediaHandler(THUMBNAIL_DIR));

// API 路由（需要认证）
// 文件夹操作路由仅提供更具体的 batch-delete/rename-folder/move-folder 端点，需先挂载。
// 不能在挂载点套 requireAuth，否则会抢先拦截 /api/files/:id/thumbnail 这类签名 URL。
app.use('/api/files', scopedFolderOperationsRouter);
app.use('/api/files', requireAuthOrSignedUrl, filesRouter);
app.use('/api/upload', requireAuth, uploadRouter);
app.use('/api/v1/upload', apiUploadRouter);
app.use('/api/chunked', requireAuth, chunkedUploadRouter);
app.use('/api/tasks', tasksRouter);
app.use('/api/subscriptions', subscriptionsRouter);
app.use('/api/storage', storageRouter);
app.use('/api/qbittorrent', qbittorrentRouter);
app.use('/api/system', createSystemRouter(updateChecker));
app.use('/api/resource-sources', resourceSourcesRouter);
app.use('/api', resourceAutomationRouter);
app.use('/api/resource-candidates', resourceCandidatesRouter);
app.use('/api/resource-publish', resourcePublishRouter);
app.use('/api/resource-publication', resourcePublicationRouter);
app.use('/api/resource-operations', resourceOperationsRouter);
app.use('/api/resource-lifecycle', resourceLifecycleRouter);
app.use('/api/resource-processing', resourceProcessingRouter);
app.use('/api/resource-processing', resourceVideoRouter);
app.use('/api/resource-processing', resourceAdInsertionRouter);
app.use('/api/resource-brand-assets', resourceBrandAssetsRouter);
app.use('/api/resource-ai', resourceAiRouter);
app.use('/api/resource-images', resourceImagesRouter);
app.use('/api/resource-costs', resourceCostsRouter);
app.use('/api/resource-assets', resourceAssetsRouter);
app.use('/api/resource-distributions', resourceDistributionsRouter);
app.use('/api/resource-masters', resourceMastersRouter);
app.use('/api/resource-delivery', resourceDeliveryRouter);
app.use('/api/resource-collection', resourceCollectionRouter);
app.use('/api/resource-chain', resourceChainRouter);
app.use('/api/resource-cloud-saves', cloudSaveRouter(pool, cloudDrives));
app.use('/api/halo-sync', haloRouter(pool, haloManager));

// 健康检查（不需要认证）
let applicationReady = false;
let readinessError: string | null = null;
app.get('/livez', (_req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
});
app.get('/readyz', (_req, res) => {
    try {
        if (!applicationReady) throw new Error(readinessError || '应用仍在初始化');
        if (!dependencyReadiness.ready) throw new Error(dependencyReadiness.error || '依赖未就绪');
        const bot = getTelegramBotStatus();
        if (telegramBotBlocksReadiness(bot)) {
            throw new Error(`Telegram Bot 未就绪：${bot.status}${bot.action ? `；${bot.action}` : ''}`);
        }
        res.json({
            status: bot.degraded ? 'degraded' : 'ready',
            timestamp: new Date().toISOString(),
            components: { dependencies: dependencyReadiness, telegramBot: bot, telegramUsers: getTelegramUserClientPoolState() },
        });
    } catch (error) {
        res.status(503).json({ status: 'not_ready', error: error instanceof Error ? error.message : String(error) });
    }
});
app.get('/deepz', async (_req, res) => {
    const dependencies = await refreshDependencyReadiness();
    const bot = getTelegramBotStatus();
    const ready = dependencies.ready && applicationReady && !telegramBotBlocksReadiness(bot);
    res.status(ready ? 200 : 503).json({
        status: ready ? (bot.degraded ? 'degraded' : 'ready') : 'not_ready',
        timestamp: new Date().toISOString(),
        components: { dependencies, telegramBot: bot, telegramUsers: getTelegramUserClientPoolState() },
    });
});
// Backward-compatible liveness alias. Deployments should route traffic based on /readyz.
app.get('/health', (_req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// 错误处理
app.use((err: Error, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) return next(err);
    console.error('❌ 请求处理失败', res.locals.requestId, err.stack || err.name);
    res.status(500).json({ error: '服务器内部错误' });
});

let server: ReturnType<typeof app.listen> | null = null;

const recoverInitialUsers = createInitialTelegramRecovery(restoreEnabledTelegramUserAccountsAfterRestart);

async function startTelegramRuntime(telegramConfig: Awaited<ReturnType<typeof applyEffectiveTelegramBotConfig>>): Promise<void> {
    // Schedule once, even on required/optional Bot failure; never shorten the
    // safety window because a Bot authorization failed quickly.
    const configuredDelay = Number(process.env.TELEGRAM_BOT_USER_ISOLATION_MS);
    const isolationMs = Number.isFinite(configuredDelay) && configuredDelay >= 60_000 ? Math.min(configuredDelay, 600_000) : 120_000;
    if (!telegramConfig.configured || !telegramConfig.enabled) {
        resetTelegramBotStatus(false);
        void recoverInitialUsers(0).catch(error => console.error('Initial Telegram user recovery failed:', error));
        return;
    }
    try {
        await initTelegramBot();
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // The serialized supervisor owns runtime status; never overwrite a
        // newer manual/config attempt from this out-of-lock boot catch.
        if (telegramConfig.required) {
            console.error('Telegram Bot 是必需组件，readiness 保持未就绪:', message);
            return;
        }
        console.warn('Telegram Bot 可选组件启动失败，应用以 degraded 状态继续:', message);
        return;
    } finally {
        // Count the isolation window after initial authorization has settled,
        // including failure. Manual/retry readiness never invokes this callback.
        void recoverInitialUsers(isolationMs).catch(error => console.error('Initial Telegram user recovery failed:', error));
    }
}

async function initializeApplication(): Promise<void> {
    await assertDatabaseCurrent();
    // Recovery belongs to application startup, never to read-only schema checks.
    // No previous-process download attempt can remain live before workers start.
    await pool.query(`UPDATE telegram_download_attempts
        SET status = 'cancelled', error = '服务重启，旧下载执行已结束', finished_at = NOW()
        WHERE status = 'running'`);
    await loadFileDownloadConcurrencySetting();
    const telegramConfig = await applyEffectiveTelegramBotConfig();
    const telegramEnabled = telegramConfig.configured && telegramConfig.enabled;
    await installTelegramMultiAccountRuntimeAdapters();
    await markTransferTasksAfterRestart();
    const { storageManager } = await import('./services/storage.js');
    await storageManager.init();
    await cleanupMcpRecords();
    await recoverMcpUploads();
    await recoverMcpFileBatches();
    startQbTasks();
    await applyPersistedOrphanCleanupSetting();
    startPeriodicCleanup();
    const twoFactor = await get2FAReadiness();
    if (!twoFactor.ready) throw new Error('2FA 已启用但密钥不可读取');

    // The HTTP listener is independent from Telegram. Start optional/required
    // Telegram work after the API is accepting traffic; /readyz expresses the
    // configured required dependency separately.
    applicationReady = true;
    readinessError = null;
    void startTelegramRuntime(telegramConfig).catch(error => {
        console.error('Telegram 运行时启动任务失败:', error);
    });

    await recoverMediaDerivativeJobs();
    const dependencies = await refreshDependencyReadiness();
    if (!dependencies.ready) throw new Error(dependencies.error || '依赖就绪检查失败');
    if (process.env.DISTRIBUTION_ACCEPTANCE_DEMO === 'true') {
        // 验收站：使用本机模拟账号，链路完全隔离（模拟实现自带硬校验）。
        distributionAccounts = await prepareAcceptanceAccounts(pool);
        app.locals.distributionMode = distributionAccounts.length ? 'demo' : 'disabled';
    } else {
        // 生产站：按真实存储账号解析分发账号（M2 #9：不再由单一环境变量决定分发能力）。
        // 没有可用的生产提供方实现时账号列表为空：调度器仍然启动（租约回收照常运行），
        // 但不会发起任何远端写入。
        // M7-S2：先注册生产提供方工厂（运行时审计真实导出的契约，不符合契约的实现被拒绝注册）。
        registerProductionPanProviders();
        distributionAccounts = await resolveProductionDistributionAccounts(pool);
        app.locals.distributionMode = distributionAccounts.length ? 'active' : 'disabled';
    }
    distributionWorker = startDistributionScheduler(pool, distributionAccounts);
    app.locals.distributionAccounts = distributionAccounts;
    const haloRunning = await haloManager.reload();
    videoWorker = startVideoBrandingWorker();
    cloudWorker = startCloudSaves(pool, cloudDrives);
    cloudSharesWorker = startCloudShares(pool, cloudDrives);
    // M1 真实链路：采集调度器负责收件与游标推进，解析 Worker 负责异步解析与候选晋升。
    collectionWorker = startCollectionScheduler(pool, { intervalMs: 5_000 });
    parseWorker = startParseWorker(pool, { intervalMs: 3_000 });
    // M5 AI 助手：默认关闭时轮询立即跳过（零外部请求），开启后才领取任务。
    await aiManager.start();
    // M3 巡检：分享健康到期检查 + 周期对账（对账必须注入 checker），以及断更巡检。
    inspectionWorker = startInspectionScheduler(pool, {
        accounts: distributionAccounts,
        drives: cloudDrives,
    });
    editionTrackingWorker = startEditionTrackingWorker(pool);
    app.locals.haloPublishWorkerEnabled = haloRunning;
    void syncApprovedResources({ retryFailed: false }).then(summary => {
        if (summary.queued || summary.events || summary.errors) {
            console.log(`已审核资源自动同步完成: queued=${summary.queued}, events=${summary.events}, errors=${summary.errors}`);
        }
    }).catch(error => console.error('已审核资源启动同步失败:', error instanceof Error ? error.message : String(error)));
    readinessProbeTimer = setInterval(() => { void refreshDependencyReadiness(); }, 60_000);
    readinessProbeTimer.unref?.();
    // M3 指标固化：每小时检查一次，当天已固化则跳过。
    void ensureDailyMetricsSnapshot();
    metricsSnapshotTimer = setInterval(() => { void ensureDailyMetricsSnapshot(); }, 60 * 60 * 1000);
    metricsSnapshotTimer.unref?.();
    if (updateCheckEnabled) {
        const configuredInitialDelayMs = Number(process.env.UPDATE_CHECK_INITIAL_DELAY_MS || 30_000);
        const configuredIntervalMs = Number(process.env.UPDATE_CHECK_INTERVAL_MS || 6 * 60 * 60 * 1000);
        const initialDelayMs = Number.isFinite(configuredInitialDelayMs) ? Math.max(5_000, configuredInitialDelayMs) : 30_000;
        const intervalMs = Number.isFinite(configuredIntervalMs) ? Math.max(60 * 60 * 1000, configuredIntervalMs) : 6 * 60 * 60 * 1000;
        const initialTimer = setTimeout(() => {
            void updateChecker.checkNow();
        }, initialDelayMs);
        initialTimer.unref?.();
        updateCheckTimer = setInterval(() => {
            void updateChecker.checkNow();
        }, intervalMs);
        updateCheckTimer.unref?.();
    }
}

/**
 * 每日固化运营指标快照（总方案 §12.3「指标口径可回溯」）。
 *
 * - 统计日一律取数据库时钟（UTC 日），不用应用时钟；
 * - 同一天只固化一次：先看快照表有没有当天的行，没有才写入；
 * - 写入失败只记录日志，不影响服务启动与其它常驻任务。
 */
async function ensureDailyMetricsSnapshot(): Promise<void> {
    try {
        const day = await pool.query<{ day: string }>(
            `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day`);
        const snapshotDate = String(day.rows[0]?.day ?? '');
        if (!snapshotDate) return;
        const existing = await pool.query(
            `SELECT 1 FROM resource_operational_metric_snapshots WHERE snapshot_date = $1::date LIMIT 1`,
            [snapshotDate]);
        if (existing.rowCount) return;
        const written = await snapshotOperationsMetrics(snapshotDate, pool);
        console.log(`已固化运营指标快照: ${snapshotDate} · ${written} 项`);
    } catch (error) {
        console.error('固化运营指标快照失败:', error instanceof Error ? error.message : String(error));
    }
}

async function startApplication(): Promise<void> {
    await initializeApplication();
    server = app.listen(PORT, async () => {
        const telegramConfig = await applyEffectiveTelegramBotConfig();
        const telegramEnabled = telegramConfig.configured && telegramConfig.enabled;
        const initialSetupRequired = await isInitialSetupRequired();
        console.log(`
🚀 TG Vault 后端服务已启动
🏷️  版本: v${APP_VERSION}
📍 端口: ${PORT}
📁 上传目录: ${path.resolve(UPLOAD_DIR)}
🖼️  缩略图目录: ${path.resolve(THUMBNAIL_DIR)}
🎞️  预览目录: ${path.resolve(PREVIEW_DIR)}
🔐 密码保护: ${initialSetupRequired ? '待首次初始化' : '已启用'}
🤖 Telegram Bot: ${telegramEnabled ? '已启用 (最大 2GB，账号级下载器不受此限制)' : '未启用'}
👤 Telegram User Download: ${isTelegramUserClientReady() ? '已启用' : '未启用'}
        `);
    });
}

void startApplication().catch(error => {
    applicationReady = false;
    readinessError = error instanceof Error ? error.message : String(error);
    console.error('应用初始化失败，拒绝监听业务端口:', error);
    process.exitCode = 1;
});

let shuttingDown = false;
async function shutdown(signal: string) {
    if (shuttingDown) return;
    shuttingDown = true;
    applicationReady = false;
    readinessError = `正在因 ${signal} 停机`;
    if (updateCheckTimer) clearInterval(updateCheckTimer);
    updateCheckTimer = null;
    if (readinessProbeTimer) clearInterval(readinessProbeTimer);
    readinessProbeTimer = null;
    if (metricsSnapshotTimer) clearInterval(metricsSnapshotTimer);
    metricsSnapshotTimer = null;
    const forceTimer = setTimeout(() => process.exit(1), 30_000);
    forceTimer.unref();
    stopMcpUploads();
    stopMcpFileBatches();
    await Promise.allSettled([
        stopTelegramBot(), shutdownTelegramUserClientPool(), stopQbTasks(), haloManager.stop(), distributionWorker?.stop(),
        videoWorker?.stop(), cloudWorker?.stop(), cloudSharesWorker?.stop(),
        collectionWorker?.stop(), parseWorker?.stop(),
        stopInspectionScheduler(), stopEditionTrackingWorker(), aiManager.stop(),
    ]);
    if (server) {
        server.close(async () => {
            try {
                await closeMcpLockPools();
                await pool.end();
                process.exit(0);
            } catch (error) {
                console.error('优雅停机失败:', error);
                process.exit(1);
            }
        });
    } else {
        await closeMcpLockPools();
        await pool.end().catch(() => undefined);
        process.exit(0);
    }
}
process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
process.once('SIGINT', () => { void shutdown('SIGINT'); });

export default app;
