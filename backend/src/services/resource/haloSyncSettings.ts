import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Pool, PoolClient } from 'pg';
import { pool } from '../../db/index.js';
import { decryptCredential, encryptCredential } from '../../utils/credentialCrypto.js';

type Database = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;
const SETTING_KEY = 'halo_sync_config';
const SECRET_NAME = 'resource-download-import-credential';
const CONFIGMAP_NAME = 'resource-download-config';
const LOCAL_HTTP_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1', 'host.docker.internal']);
const tokenPattern = /^[\x21-\x7e]+$/;

export interface HaloSyncConfig {
    enabled: boolean;
    origin: string;
    platformToken: string;
    importToken: string;
    autoArticle: boolean;
}

export class HaloSyncError extends Error {
    constructor(readonly code: string, message: string, readonly statusCode = 400) {
        super(message);
        this.name = 'HaloSyncError';
    }
}

export function normalizeHaloOrigin(value: string) {
    let url: URL;
    try {
        url = new URL(value.trim());
    } catch {
        throw new HaloSyncError('HALO_INVALID_ORIGIN', 'Halo 站点地址无效');
    }
    if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
        throw new HaloSyncError('HALO_INVALID_ORIGIN', 'Halo 站点地址只能包含协议、主机和端口');
    }
    const localHttp = url.protocol === 'http:' && LOCAL_HTTP_HOSTS.has(url.hostname);
    if (url.protocol !== 'https:' && !localHttp) {
        throw new HaloSyncError('HALO_INSECURE_ORIGIN', 'Halo 站点必须使用 HTTPS；仅本机回环或 host.docker.internal 允许 HTTP');
    }
    return url.origin;
}

export function isLocalHaloOrigin(origin: string) {
    try {
        const url = new URL(origin);
        return url.protocol === 'http:' && LOCAL_HTTP_HOSTS.has(url.hostname);
    } catch {
        return false;
    }
}

function parseConfig(value: string): HaloSyncConfig {
    let parsed: unknown;
    try { parsed = JSON.parse(value); }
    catch { throw new HaloSyncError('HALO_CONFIG_CORRUPTED', 'Halo 同步配置无法读取，请重新保存', 500); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new HaloSyncError('HALO_CONFIG_CORRUPTED', 'Halo 同步配置无法读取，请重新保存', 500);
    }
    const record = parsed as Record<string, unknown>;
    if (typeof record.enabled !== 'boolean' || typeof record.origin !== 'string'
        || typeof record.platformToken !== 'string' || typeof record.importToken !== 'string'
        || typeof record.autoArticle !== 'boolean') {
        throw new HaloSyncError('HALO_CONFIG_CORRUPTED', 'Halo 同步配置无法读取，请重新保存', 500);
    }
    return {
        enabled: record.enabled,
        origin: record.origin,
        platformToken: record.platformToken,
        importToken: record.importToken,
        autoArticle: record.autoArticle,
    };
}

export async function readHaloConfig(database: Database = pool): Promise<HaloSyncConfig | null> {
    const result = await database.query('SELECT value FROM system_settings WHERE key = $1', [SETTING_KEY]);
    if (!result.rowCount) return null;
    return parseConfig(decryptCredential(result.rows[0].value));
}

export async function isHaloSyncEnabled(database: Database = pool) {
    try {
        return (await readHaloConfig(database))?.enabled === true;
    } catch {
        return false;
    }
}

export function publicHaloConfig(config: HaloSyncConfig | null) {
    return {
        configured: Boolean(config),
        enabled: config?.enabled ?? false,
        origin: config?.origin ?? '',
        autoArticle: config?.autoArticle ?? true,
        hasPlatformToken: Boolean(config?.platformToken),
        hasImportToken: Boolean(config?.importToken),
    };
}

async function haloRequest(config: HaloSyncConfig, method: string, path: string, body?: unknown, timeoutMs = 10_000) {
    const signal = AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
        response = await fetch(new URL(path, config.origin), {
            method, redirect: 'manual', signal,
            headers: {
                Accept: 'application/json',
                Authorization: `Bearer ${config.platformToken}`,
                ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
    } catch (error) {
        throw new HaloSyncError('HALO_UNAVAILABLE',
            `无法连接 Halo（${config.origin}）。Docker 中的后端访问本机 Halo 请使用 http://host.docker.internal:8090`, 502);
    }
    const text = await response.text().catch(() => '');
    let json: unknown;
    if (text) {
        try { json = JSON.parse(text); } catch { json = undefined; }
    }
    return { status: response.status, json, text };
}

function assertHaloWrite(response: { status: number; text: string }, action: string) {
    if (response.status === 401 || response.status === 403) {
        throw new HaloSyncError('HALO_AUTH_FAILED', 'Halo 令牌无效或缺少系统设置管理权限', 409);
    }
    if (response.status === 429) {
        throw new HaloSyncError('HALO_RATE_LIMITED', 'Halo 请求过于频繁，请稍后再试', 429);
    }
    if (response.status < 200 || response.status >= 300) {
        throw new HaloSyncError('HALO_CONFIGURE_FAILED', `Halo ${action}失败（HTTP ${response.status}）`, 502);
    }
}

async function ensureSecret(config: HaloSyncConfig) {
    const path = `/api/v1alpha1/secrets/${SECRET_NAME}`;
    const current = await haloRequest(config, 'GET', path);
    if (current.status === 401 || current.status === 403) assertHaloWrite(current, '读取导入凭据');
    const encoded = Buffer.from(config.importToken, 'utf8').toString('base64');
    if (current.status === 404) {
        const created = await haloRequest(config, 'POST', '/api/v1alpha1/secrets', {
            apiVersion: 'v1alpha1',
            kind: 'Secret',
            metadata: { name: SECRET_NAME },
            type: 'Opaque',
            data: { token: encoded },
            stringData: { token: config.importToken },
        });
        assertHaloWrite(created, '创建导入凭据');
        return;
    }
    if (current.status !== 200 || !current.json || typeof current.json !== 'object' || Array.isArray(current.json)) {
        throw new HaloSyncError('HALO_CONFIGURE_FAILED', `Halo 读取导入凭据失败（HTTP ${current.status}）`, 502);
    }
    const existing = current.json as Record<string, unknown>;
    const existingData = existing.data && typeof existing.data === 'object' && !Array.isArray(existing.data)
        ? existing.data as Record<string, unknown> : {};
    const updated = await haloRequest(config, 'PUT', path, {
        ...existing,
        apiVersion: 'v1alpha1',
        kind: 'Secret',
        metadata: { ...(existing.metadata && typeof existing.metadata === 'object' ? existing.metadata as object : {}), name: SECRET_NAME },
        type: typeof existing.type === 'string' && existing.type ? existing.type : 'Opaque',
        data: { ...existingData, token: encoded },
        stringData: { token: config.importToken },
    });
    assertHaloWrite(updated, '更新导入凭据');
}

async function ensureConfigMap(config: HaloSyncConfig) {
    const path = `/api/v1alpha1/configmaps/${CONFIGMAP_NAME}`;
    const current = await haloRequest(config, 'GET', path);
    if (current.status === 401 || current.status === 403) assertHaloWrite(current, '读取导入配置');
    const importSetting = JSON.stringify({ credentialSecretName: SECRET_NAME });
    if (current.status === 404) {
        const created = await haloRequest(config, 'POST', '/api/v1alpha1/configmaps', {
            apiVersion: 'v1alpha1',
            kind: 'ConfigMap',
            metadata: { name: CONFIGMAP_NAME },
            data: { import: importSetting },
        });
        assertHaloWrite(created, '创建导入配置');
        return;
    }
    if (current.status !== 200 || !current.json || typeof current.json !== 'object' || Array.isArray(current.json)) {
        throw new HaloSyncError('HALO_CONFIGURE_FAILED', `Halo 读取导入配置失败（HTTP ${current.status}）`, 502);
    }
    const existing = current.json as Record<string, unknown>;
    const existingData = existing.data && typeof existing.data === 'object' && !Array.isArray(existing.data)
        ? existing.data as Record<string, unknown> : {};
    const updated = await haloRequest(config, 'PUT', path, {
        ...existing,
        apiVersion: 'v1alpha1',
        kind: 'ConfigMap',
        metadata: { ...(existing.metadata && typeof existing.metadata === 'object' ? existing.metadata as object : {}), name: CONFIGMAP_NAME },
        data: { ...existingData, import: importSetting },
    });
    assertHaloWrite(updated, '更新导入配置');
}

async function verifyPlatformToken(config: HaloSyncConfig) {
    const response = await haloRequest(config, 'GET', '/apis/api.console.halo.run/v1alpha1/users/-');
    if (response.status === 401 || response.status === 403 || response.status >= 300) {
        throw new HaloSyncError('HALO_AUTH_FAILED', 'Halo 管理员个人访问令牌无效', 409);
    }
    const body = response.json as { user?: { metadata?: { name?: string } } } | undefined;
    const name = body?.user?.metadata?.name;
    if (!name || name === 'anonymousUser') {
        throw new HaloSyncError('HALO_AUTH_FAILED', 'Halo 管理员个人访问令牌无效', 409);
    }
    return name;
}

async function probeImportEndpoint(config: HaloSyncConfig) {
    let lastStatus = 0;
    for (let attempt = 0; attempt < 6; attempt++) {
        const signal = AbortSignal.timeout(5_000);
        let response: Response;
        try {
            response = await fetch(new URL('/apis/api.resource.halo.run/v1alpha1/resources/import', config.origin), {
                method: 'POST', redirect: 'manual', signal,
                headers: {
                    'Content-Type': 'application/json', Accept: 'application/json',
                    'X-Resource-Download-Import-Token': config.importToken,
                    Authorization: `Bearer ${config.platformToken}`,
                },
                body: '{}',
            });
        } catch {
            throw new HaloSyncError('HALO_UNAVAILABLE', '无法连接 Halo 资源导入插件', 502);
        }
        lastStatus = response.status;
        await response.body?.cancel().catch(() => undefined);
        if (response.status === 400) return;
        if (response.status === 401) {
            throw new HaloSyncError('HALO_IMPORT_TOKEN_REJECTED', 'Halo 插件未接受导入令牌，请确认插件已启用且导入凭据已生效', 409);
        }
        if (response.status === 403) {
            throw new HaloSyncError('HALO_AUTH_FAILED', 'Halo 拒绝了管理员令牌', 409);
        }
        if (response.status === 404) {
            throw new HaloSyncError('HALO_PLUGIN_UNAVAILABLE', 'Halo 未启用资源下载插件或导入接口不可用', 409);
        }
        if (response.status !== 503) break;
        await delay(400 * (attempt + 1));
    }
    if (lastStatus === 503) {
        throw new HaloSyncError('HALO_PLUGIN_NOT_CONFIGURED', 'Halo 插件尚未加载导入配置，请稍后重试', 502);
    }
    throw new HaloSyncError('HALO_PLUGIN_REJECTED', `Halo 插件导入接口响应异常（HTTP ${lastStatus}）`, 502);
}

export async function saveHaloConfig(input: {
    origin?: unknown;
    platformToken?: unknown;
    enabled?: unknown;
    autoArticle?: unknown;
}, database: Database = pool) {
    let existing: HaloSyncConfig | null;
    try {
        existing = await readHaloConfig(database);
    } catch (error) {
        if (error instanceof HaloSyncError && error.code === 'HALO_CONFIG_CORRUPTED') existing = null;
        else throw error;
    }
    const originInput = input.origin === undefined ? existing?.origin : typeof input.origin === 'string' ? input.origin : null;
    if (originInput === undefined || originInput === null) throw new HaloSyncError('HALO_INVALID_ORIGIN', '请填写 Halo 站点地址');
    const origin = normalizeHaloOrigin(originInput);
    const platformInput = typeof input.platformToken === 'string' && input.platformToken.trim()
        ? input.platformToken.trim() : existing?.platformToken;
    if (!platformInput || !tokenPattern.test(platformInput) || platformInput.length > 4096) {
        throw new HaloSyncError('HALO_INVALID_TOKEN', '请填写有效的 Halo 管理员个人访问令牌');
    }
    const importToken = existing?.importToken && tokenPattern.test(existing.importToken)
        ? existing.importToken : randomBytes(32).toString('hex');
    if (platformInput === importToken) {
        throw new HaloSyncError('HALO_INVALID_TOKEN', '管理员令牌不能与导入令牌相同');
    }
    const enabled = input.enabled === undefined ? existing?.enabled ?? true : input.enabled;
    if (typeof enabled !== 'boolean') throw new HaloSyncError('INVALID_REQUEST', '启用状态无效');
    const autoArticle = input.autoArticle === undefined ? existing?.autoArticle ?? true : input.autoArticle;
    if (typeof autoArticle !== 'boolean') throw new HaloSyncError('INVALID_REQUEST', '文章同步设置无效');
    const config: HaloSyncConfig = { enabled, origin, platformToken: platformInput, importToken, autoArticle };
    if (config.enabled) {
        await verifyPlatformToken(config);
        await ensureSecret(config);
        await ensureConfigMap(config);
        await probeImportEndpoint(config);
    }
    await database.query(`INSERT INTO system_settings (key, value) VALUES ($1, $2)
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [SETTING_KEY, encryptCredential(JSON.stringify(config))]);
    return config;
}
