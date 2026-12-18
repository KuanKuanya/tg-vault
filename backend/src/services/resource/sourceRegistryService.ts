import type { Pool, PoolClient } from 'pg';
import { decryptCredential, encryptCredential, isEncryptedCredential } from '../../utils/credentialCrypto.js';
import { CollectorError } from './adapters/collectorTypes.js';

/**
 * M6 来源注册表与配置脱敏（总方案 §5.4「凭据与配置」）。
 *
 * 来源类型以 `resource_collector_source_kinds` 为唯一权威清单；
 * 来源配置中的密钥一律加密保存，接口只返回脱敏视图。
 */

export type SourceKindDb = Pool | PoolClient;

/** 需要加密的来源配置键（大小写不敏感）。 */
export const SENSITIVE_SOURCE_CONFIG_KEYS: readonly string[] = [
    'token',
    'accessToken',
    'refreshToken',
    'apiKey',
    'apiSecret',
    'clientSecret',
    'secret',
    'webhookSecret',
    'password',
    'passphrase',
    'cookie',
    'cookies',
    'sessionKey',
    'authorization',
    'appSecret',
    'appId',
    'privateKey',
    'credentials',
];

const SENSITIVE_KEY_SET = new Set(SENSITIVE_SOURCE_CONFIG_KEYS.map(key => key.toLowerCase()));

/** 来源类型注册项。 */
export interface SourceKindRecord {
    kind: string;
    adapterKey: string;
    displayName: string;
    enabled: boolean;
    requiresCredentials: boolean;
}

type SourceKindRow = {
    kind: string;
    adapter_key: string;
    display_name: string;
    enabled: boolean;
    requires_credentials: boolean;
};

/** 列出全部来源类型（含禁用项）。 */
export async function listSourceKinds(db: SourceKindDb): Promise<SourceKindRecord[]> {
    const result = await db.query<SourceKindRow>(
        `SELECT kind, adapter_key, display_name, enabled, requires_credentials
           FROM resource_collector_source_kinds
          ORDER BY kind`,
    );
    return result.rows.map(row => ({
        kind: row.kind,
        adapterKey: row.adapter_key,
        displayName: row.display_name,
        enabled: row.enabled,
        requiresCredentials: row.requires_credentials,
    }));
}

/** 读取来源类型；不存在抛 `SOURCE_KIND_UNSUPPORTED`（400）。 */
export async function getSourceKind(db: SourceKindDb, kind: string): Promise<SourceKindRecord> {
    if (typeof kind !== 'string' || !kind.trim()) {
        throw new CollectorError('来源类型无效', 400, 'INVALID_INPUT');
    }
    const result = await db.query<SourceKindRow>(
        `SELECT kind, adapter_key, display_name, enabled, requires_credentials
           FROM resource_collector_source_kinds WHERE kind = $1`,
        [kind.trim()],
    );
    const row = result.rows[0];
    if (!row) {
        throw new CollectorError(`不支持的来源类型：${kind}`, 400, 'SOURCE_KIND_UNSUPPORTED');
    }
    return {
        kind: row.kind,
        adapterKey: row.adapter_key,
        displayName: row.display_name,
        enabled: row.enabled,
        requiresCredentials: row.requires_credentials,
    };
}

/** 校验来源类型受支持；不支持抛 `SOURCE_KIND_UNSUPPORTED`（400）。 */
export async function validateSourceKind(db: SourceKindDb, kind: string): Promise<SourceKindRecord> {
    return getSourceKind(db, kind);
}

/** 断言来源类型已启用；未启用抛 `SOURCE_KIND_DISABLED`（409）。 */
export async function assertSourceEnabled(db: SourceKindDb, kind: string): Promise<SourceKindRecord> {
    const record = await getSourceKind(db, kind);
    if (!record.enabled) {
        throw new CollectorError(`来源类型 ${record.kind} 尚未启用`, 409, 'SOURCE_KIND_DISABLED');
    }
    return record;
}

function isSensitiveKey(key: string): boolean {
    return SENSITIVE_KEY_SET.has(key.toLowerCase());
}

/** 加密来源配置中的密钥字段（已加密的值不重复加密）。 */
export function encryptSourceConfig<T extends Record<string, unknown>>(config: T): T {
    const result: Record<string, unknown> = { ...config };
    for (const key of Object.keys(result)) {
        const value = result[key];
        if (isSensitiveKey(key) && typeof value === 'string' && value && !isEncryptedCredential(value)) {
            result[key] = encryptCredential(value);
        }
    }
    return result as T;
}

/** 解密来源配置中的密钥字段（仅服务端内部使用）。 */
export function decryptSourceConfig<T extends Record<string, unknown>>(config: T): T {
    const result: Record<string, unknown> = { ...config };
    for (const key of Object.keys(result)) {
        const value = result[key];
        if (isSensitiveKey(key) && typeof value === 'string' && value && isEncryptedCredential(value)) {
            result[key] = decryptCredential(value);
        }
    }
    return result as T;
}

/** 脱敏视图：密钥字段一律替换为掩码，接口不得返回明文。 */
export function redactSourceConfig<T extends Record<string, unknown>>(config: T): T {
    const result: Record<string, unknown> = { ...config };
    for (const key of Object.keys(result)) {
        const value = result[key];
        if (isSensitiveKey(key)) {
            result[key] = typeof value === 'string' && value ? '***' : value;
        }
    }
    return result as T;
}

/** 判断来源配置是否含未加密的密钥字段。 */
export function sourceConfigNeedsEncryption(config: Record<string, unknown>): boolean {
    return Object.entries(config).some(([key, value]) => (
        isSensitiveKey(key)
        && typeof value === 'string'
        && value.length > 0
        && !isEncryptedCredential(value)
    ));
}
