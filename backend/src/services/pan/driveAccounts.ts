import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { transaction } from '../../db/transaction.js';
import { decryptCredential, encryptCredential, isEncryptedCredential } from '../../utils/credentialCrypto.js';
import { digest, type Drive, type Drives } from './cloudSave.js';
import { SessionExpired, type NativeProvider, type QrSession } from './nativeDrive.js';

type Database = Pool | PoolClient;
type Connection = { label: string; status: 'connected' | 'expired' | 'legacy' };
type Account = Connection & { identity: string; revision: string; secret: string };
type Flow = {
    owner: string;
    provider: Drive;
    revision?: string;
    expires: number;
    session: QrSession;
    polling: boolean;
};
const providers = ['quark', 'baidu'] as const;
const setting = (provider: Drive) => `resource_cloud_account_${provider}`;

export class ConnectionError extends Error {
    constructor(readonly code: 'DRIVE_BUSY' | 'ACCOUNT_CHANGED' | 'FLOW_EXPIRED' | 'LOGIN_FAILED' | 'DRIVE_UNAVAILABLE') {
        super(code);
    }
}

async function load(database: Database, provider: Drive, lock = false): Promise<Account | undefined> {
    const result = await database.query(`SELECT value FROM system_settings WHERE key=$1 ${lock ? 'FOR UPDATE' : ''}`, [setting(provider)]);
    if (result.rowCount) return JSON.parse(result.rows[0].value);
}

/** Native accounts that are currently connected may act as relay sources. */
export async function connectedAccounts(database: Database): Promise<Partial<Record<Drive, string>>> {
    const accounts: Partial<Record<Drive, string>> = {};
    for (const provider of providers) {
        const account = await load(database, provider);
        if (account?.status === 'connected') accounts[provider] = account.label;
    }
    return accounts;
}

function readSecret(account: Account) {
    if (!isEncryptedCredential(account.secret)) throw new SessionExpired();
    try {
        return decryptCredential(account.secret);
    } catch {
        throw new SessionExpired();
    }
}

export class DriveAccounts {
    private readonly flows = new Map<string, Flow>();

    constructor(private readonly pool: Pool, private readonly legacy: Drives,
        private readonly native: Record<Drive, NativeProvider>) {}

    async overview() {
        const accounts: Partial<Record<Drive, string>> = {};
        const connections: Partial<Record<Drive, Connection>> = {};
        for (const provider of providers) {
            const account = await load(this.pool, provider);
            const fallback = this.legacy[provider];
            if (account) {
                connections[provider] = { label: account.label, status: account.status };
                if (account.status === 'connected') accounts[provider] = account.label;
            } else if (fallback) {
                connections[provider] = { label: fallback.label, status: 'legacy' };
                accounts[provider] = fallback.label;
            }
        }
        return { accounts, connections };
    }

    async target(client: PoolClient, provider: Drive) {
        const account = await load(client, provider, true);
        if (!account) return this.legacy[provider]?.label;
        return account.status === 'connected' ? account.label : undefined;
    }

    async connected(client: PoolClient) {
        return connectedAccounts(client);
    }

    async drives(client: PoolClient) {
        const drives = { ...this.legacy };
        const snapshots: Partial<Record<Drive, Account>> = {};
        for (const provider of providers) {
            const account = await load(client, provider);
            if (!account) continue;
            delete drives[provider];
            if (account.status !== 'connected') continue;
            try {
                drives[provider] = this.native[provider].drive(account.label, readSecret(account));
                snapshots[provider] = account;
            } catch (error) {
                if (!(error instanceof SessionExpired)) throw error;
                await this.setStatus(client, provider, account, 'expired');
            }
        }
        return { drives, expire: async (provider: Drive) => {
            const snapshot = snapshots[provider];
            if (snapshot) await this.setStatus(client, provider, snapshot, 'expired');
        } };
    }

    private async setStatus(database: Database, provider: Drive, account: Account, status: 'connected' | 'expired') {
        return database.query(`UPDATE system_settings SET value=$1, updated_at=now() WHERE key=$2 AND value=$3`,
            [JSON.stringify({ ...account, status }), setting(provider), JSON.stringify(account)]);
    }

    async start(owner: string, provider: Drive) {
        const account = await load(this.pool, provider);
        if (!account && this.legacy[provider]) throw new ConnectionError('ACCOUNT_CHANGED');
        const session = await this.native[provider].start();
        for (const [id, previous] of this.flows) {
            if (previous.owner === owner && previous.provider === provider) this.flows.delete(id);
        }
        const flowId = randomUUID();
        const lifetime = 120_000;
        const expires = Date.now() + lifetime;
        this.flows.set(flowId, { owner, provider, session, revision: account?.revision, expires, polling: false });
        setTimeout(() => this.flows.delete(flowId), lifetime).unref();
        return { flowId, qrImage: session.qrImage, expiresAt: new Date(expires).toISOString() };
    }

    cancel(owner: string, flowId: string) {
        if (this.flows.get(flowId)?.owner === owner) this.flows.delete(flowId);
    }

    private current(owner: string, flowId: string) {
        const flow = this.flows.get(flowId);
        if (!flow || flow.owner !== owner || flow.expires <= Date.now()) throw new ConnectionError('FLOW_EXPIRED');
        return flow;
    }

    async poll(owner: string, flowId: string) {
        const flow = this.current(owner, flowId);
        if (flow.polling) throw new ConnectionError('DRIVE_BUSY');
        flow.polling = true;
        try {
            const result = await flow.session.poll();
            this.current(owner, flowId);
            if (result.status === 'expired') this.flows.delete(flowId);
            if (result.status !== 'confirmed') return { status: result.status };
            const { provider } = flow;
            if (!result.credential.trim() || isEncryptedCredential(result.credential)) throw new ConnectionError('LOGIN_FAILED');
            let user;
            try {
                user = await this.native[provider].identify(result.credential);
            } catch (error) {
                if (error instanceof SessionExpired) throw new ConnectionError('LOGIN_FAILED');
                throw error;
            }
            if (!user.id.trim()) throw new ConnectionError('LOGIN_FAILED');
            const identity = digest([provider, user.id]);
            const name = user.name.trim().slice(0, 40) || provider;
            await transaction(this.pool, async client => {
                const previous = await load(client, provider, true);
                this.current(owner, flowId);
                if (previous?.revision !== flow.revision || (previous && previous.identity !== identity)) {
                    throw new ConnectionError('ACCOUNT_CHANGED');
                }
                const account: Account = {
                    identity, label: previous?.label ?? `${name} · ${identity.slice(0, 12)}`,
                    revision: randomUUID(), status: 'connected', secret: encryptCredential(result.credential),
                };
                const saved = previous
                    ? await client.query('UPDATE system_settings SET value=$2,updated_at=now() WHERE key=$1', [setting(provider), JSON.stringify(account)])
                    : await client.query('INSERT INTO system_settings(key,value) VALUES ($1,$2) ON CONFLICT DO NOTHING', [setting(provider), JSON.stringify(account)]);
                if (!saved.rowCount) throw new ConnectionError('ACCOUNT_CHANGED');
            });
            this.flows.delete(flowId);
            return { status: 'connected' };
        } catch (error) {
            this.flows.delete(flowId);
            throw error;
        } finally {
            flow.polling = false;
        }
    }

    async probe(provider: Drive, label: string) {
        const account = await load(this.pool, provider);
        if (!account || account.label !== label) throw new ConnectionError('ACCOUNT_CHANGED');
        let valid = false;
        try {
            const user = await this.native[provider].identify(readSecret(account));
            valid = digest([provider, user.id]) === account.identity;
        } catch (error) {
            if (!(error instanceof SessionExpired)) throw error;
        }
        const updated = await this.setStatus(this.pool, provider, account, valid ? 'connected' : 'expired');
        if (!updated.rowCount) throw new ConnectionError('ACCOUNT_CHANGED');
        if (!valid) throw new SessionExpired();
    }

    async disconnect(provider: Drive, label: string) {
        await transaction(this.pool, async client => {
            const lock = await client.query(`SELECT pg_try_advisory_xact_lock(hashtext('resource_cloud_save')) AS locked`);
            if (!lock.rows[0].locked) throw new ConnectionError('DRIVE_BUSY');
            const account = await load(client, provider, true);
            if (!account || account.label !== label) throw new ConnectionError('ACCOUNT_CHANGED');
            await client.query('DELETE FROM system_settings WHERE key=$1', [setting(provider)]);
            await client.query('DELETE FROM resource_cloud_save_rules WHERE provider=$1 AND account_label=$2', [provider, label]);
            await client.query(`UPDATE transfer_tasks SET status='cancelled', stage='cancelled', finished_at=now()
                WHERE source_type='resource_cloud_save' AND target_provider=$1 AND payload->>'account'=$2
                AND status='pending' AND stage='waiting' AND payload ? 'rule'`, [provider, label]);
        });
    }
}
