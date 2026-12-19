import type { Pool } from 'pg';
import { createHaloImportPublisher } from './haloImportPublisher.js';
import { readHaloConfig, isLocalHaloOrigin } from './haloSyncSettings.js';
import { configuredHaloPublisher, createBindingPublicationClient, configuredBindingPublicationClient, startHaloPublishWorker } from './haloPublishWorker.js';
import type { HaloPublisher } from './haloPublishOutbox.js';
import type { HaloPublicationClient } from './haloPublicationClient.js';

type RunningWorker = ReturnType<typeof startHaloPublishWorker>;

function reasonOf(error: unknown) {
    return error instanceof Error ? error.message : String(error);
}

export class HaloSyncManager {
    private worker: RunningWorker | null = null;
    private generation = 0;
    private closed = false;

    constructor(private readonly db: Pool, private readonly onChange: (running: boolean) => void = () => undefined) {}

    get running() {
        return this.worker !== null;
    }

    async reload(): Promise<boolean> {
        const generation = ++this.generation;
        await this.stopWorker();
        if (this.closed || generation !== this.generation) return false;
        let publisher: HaloPublisher | null = null;
        // 发布绑定协议客户端与旧导入客户端共用同一个站点地址与服务凭据。
        let bindingClient: HaloPublicationClient | null = null;
        try {
            const config = await readHaloConfig(this.db);
            if (config) {
                if (config.enabled) {
                    publisher = createHaloImportPublisher({
                        origin: config.origin,
                        allowLoopbackHttp: isLocalHaloOrigin(config.origin),
                        autoArticle: config.autoArticle,
                        readToken: () => config.importToken,
                        readPlatformToken: () => config.platformToken,
                    });
                    bindingClient = createBindingPublicationClient({
                        origin: config.origin,
                        allowLoopbackHttp: isLocalHaloOrigin(config.origin),
                        readToken: () => config.importToken,
                        // Halo 的 `/apis/**` 受平台鉴权保护：只带服务凭据会被 302 到登录页。
                        readPlatformToken: () => config.platformToken,
                    });
                }
            } else {
                publisher = configuredHaloPublisher(process.env);
                bindingClient = configuredBindingPublicationClient(process.env);
            }
        } catch (error) {
            console.error('Halo 同步配置加载失败，发布 worker 未启动:', reasonOf(error));
            publisher = null;
            bindingClient = null;
        }
        if (this.closed || generation !== this.generation) return false;
        if (!publisher) {
            this.onChange(false);
            return false;
        }
        this.worker = startHaloPublishWorker(publisher, this.db, { bindingClient });
        this.onChange(true);
        return true;
    }

    private async stopWorker() {
        const worker = this.worker;
        this.worker = null;
        this.onChange(false);
        if (!worker) return;
        try {
            await worker.stop();
        } catch (error) {
            console.error('停止 Halo 发布 worker 失败:', reasonOf(error));
        }
    }

    async stop() {
        this.closed = true;
        this.generation++;
        await this.stopWorker();
    }
}
