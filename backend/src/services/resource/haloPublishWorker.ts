import { setTimeout as delay } from 'node:timers/promises';
import type { Pool } from 'pg';
import { pool } from '../../db/index.js';
import { createHaloImportPublisher } from './haloImportPublisher.js';
import { processOneHaloPublishEvent, type HaloPublisher } from './haloPublishOutbox.js';
import { startHaloBindingPublishWorker } from './haloBindingPublishWorker.js';
import { createHaloPublicationClient, type HaloPublicationClient } from './haloPublicationClient.js';
import { isLocalHaloOrigin, readHaloConfig } from './haloSyncSettings.js';

export function configuredHaloPublisher(env: NodeJS.ProcessEnv): HaloPublisher | null {
    if (env.HALO_PUBLISH_ENABLED !== 'true') return null;
    const { HALO_ORIGIN: origin, HALO_IMPORT_TOKEN: token, HALO_PLATFORM_TOKEN: platformToken } = env;
    if (!origin || !token || !platformToken || token === platformToken
        || !/^[\x21-\x7e]+$/.test(token) || !/^[\x21-\x7e]+$/.test(platformToken)) {
        throw new Error('HALO_INVALID_CONFIGURATION');
    }
    return createHaloImportPublisher({ origin, readToken: () => token, readPlatformToken: () => platformToken });
}

/**
 * 创建发布绑定协议客户端（发布契约 §3）。
 *
 * 与旧导入客户端共用同一个站点地址与服务凭据；凭据只由读取函数提供，不进入日志与返回对象。
 * 配置不合法时返回 null：没有客户端就没有新版自动写入，旧路径不受影响。
 */
export function createBindingPublicationClient(options: {
    origin: string;
    readToken: () => string;
    /** 站点平台令牌（PAT）；Halo 的 `/apis/**` 受平台鉴权保护，缺少平台身份会被 302 到登录页。 */
    readPlatformToken?: () => string;
    allowLoopbackHttp?: boolean;
}): HaloPublicationClient | null {
    try {
        return createHaloPublicationClient({
            origin: options.origin,
            readToken: options.readToken,
            ...(options.readPlatformToken ? { readPlatformToken: options.readPlatformToken } : {}),
            allowLoopbackHttp: options.allowLoopbackHttp === true,
        });
    } catch {
        return null;
    }
}

/** 按环境变量创建发布绑定协议客户端；未启用发布或配置缺失时返回 null。 */
export function configuredBindingPublicationClient(env: NodeJS.ProcessEnv): HaloPublicationClient | null {
    if (env.HALO_PUBLISH_ENABLED !== 'true') return null;
    const { HALO_ORIGIN: origin, HALO_IMPORT_TOKEN: token, HALO_PLATFORM_TOKEN: platformToken } = env;
    if (!origin || !token || !/^[\x21-\x7e]+$/.test(token)) return null;
    return createBindingPublicationClient({
        origin,
        readToken: () => token,
        ...(platformToken && /^[\x21-\x7e]+$/.test(platformToken) ? { readPlatformToken: () => platformToken } : {}),
    });
}

/**
 * 解析当前生效的发布绑定协议客户端（数据库设置优先，其次环境变量）。
 *
 * 与 `HaloSyncManager` 使用同一套配置来源，保证 worker 与只读核验走的是同一个站点与同一份凭据。
 * 配置缺失或非法时返回 null：调用方必须据此拒绝执行远端核验，不得降级为人工说明放行。
 */
export async function resolveBindingPublicationClient(db: Pool = pool): Promise<HaloPublicationClient | null> {
    try {
        const config = await readHaloConfig(db);
        if (config) {
            if (!config.enabled) return null;
            return createBindingPublicationClient({
                origin: config.origin,
                allowLoopbackHttp: isLocalHaloOrigin(config.origin),
                readToken: () => config.importToken,
                readPlatformToken: () => config.platformToken,
            });
        }
    } catch {
        return null;
    }
    return configuredBindingPublicationClient(process.env);
}

/**
 * 启动 Halo 发布 worker。
 *
 * 旧候选协议路径（`protocol_version = 1`）行为完全不变。
 * 传入 `options.bindingClient` 时额外启动新版发布绑定协议 worker（`protocol_version >= 2`），
 * 两条路径按事件协议版本互斥领取，互不干扰。
 */
export function startHaloPublishWorker(
    publisher: HaloPublisher,
    db: Pool = pool,
    options: { bindingClient?: HaloPublicationClient | null } = {},
) {
    const controller = new AbortController();
    const { signal } = controller;
    const bindingWorker = options.bindingClient
        ? startHaloBindingPublishWorker(options.bindingClient, db)
        : null;
    async function run() {
        let failureDelay = 1000;
        while (!signal.aborted) {
            let waitMs: number;
            try {
                const outcome = await processOneHaloPublishEvent(publisher, { db });
                waitMs = outcome === 'empty' ? 2000 : 100;
                failureDelay = 1000;
            } catch {
                console.error('Halo 发布队列处理失败，稍后重试');
                waitMs = failureDelay;
                failureDelay = Math.min(30_000, failureDelay * 2);
            }
            if (!signal.aborted) await delay(waitMs, undefined, { signal, ref: false }).catch(() => undefined);
        }
    }
    const running = run();
    return {
        stop() {
            controller.abort();
            bindingWorker?.stop();
            return running;
        },
    };
}
