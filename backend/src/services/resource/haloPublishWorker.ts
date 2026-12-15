import { setTimeout as delay } from 'node:timers/promises';
import type { Pool } from 'pg';
import { pool } from '../../db/index.js';
import { createHaloImportPublisher } from './haloImportPublisher.js';
import { processOneHaloPublishEvent, type HaloPublisher } from './haloPublishOutbox.js';

export function configuredHaloPublisher(env: NodeJS.ProcessEnv): HaloPublisher | null {
    if (env.HALO_PUBLISH_ENABLED !== 'true') return null;
    const { HALO_ORIGIN: origin, HALO_IMPORT_TOKEN: token, HALO_PLATFORM_TOKEN: platformToken } = env;
    if (!origin || !token || !platformToken || token === platformToken
        || !/^[\x21-\x7e]+$/.test(token) || !/^[\x21-\x7e]+$/.test(platformToken)) {
        throw new Error('HALO_INVALID_CONFIGURATION');
    }
    return createHaloImportPublisher({ origin, readToken: () => token, readPlatformToken: () => platformToken });
}

export function startHaloPublishWorker(publisher: HaloPublisher, db: Pool = pool) {
    const controller = new AbortController();
    const { signal } = controller;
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
            return running;
        },
    };
}
