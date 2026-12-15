import { isDeepStrictEqual } from 'node:util';
import type { Pool } from 'pg';
import { transaction } from '../../db/transaction.js';
import { hashStream } from '../resource/manifestService.js';
import type { DistributionAccount } from '../resource/distributionHealth.js';
import type { DistributionProvider } from '../resource/distributionWorker.js';
import type { PanProviderName, PanRequest } from './panProvider.js';
import { PanError } from './panErrors.js';

interface Item {
    folder: string;
    name: string;
    size: number;
    sha256: string;
}

const demoAccounts = [
    { id: '856fe737-730f-42f1-9335-565cf5d43601', name: '百度 · 本机模拟', provider: 'baidu' },
    { id: '856fe737-730f-42f1-9335-565cf5d43602', name: '夸克 · 本机模拟', provider: 'quark' },
] as const;

function demoProvider(db: Pool, accountId: string, name: PanProviderName): DistributionProvider {
    function validate(request: PanRequest) {
        request.signal.throwIfAborted();
        if (request.accountRef !== accountId) throw new PanError('ACCESS_DENIED', request.requestId);
    }
    async function save(request: PanRequest & { operationId: string }, kind: 'item' | 'share', data: Item | string[]) {
        validate(request);
        const { rows: [record] } = await db.query(`INSERT INTO pan_demo.receipts (account_id, operation_id, kind, data)
            VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT (account_id, operation_id) DO UPDATE SET operation_id = EXCLUDED.operation_id
            RETURNING id, kind, data`, [accountId, request.operationId, kind, JSON.stringify(data)]);
        if (record.kind !== kind || !isDeepStrictEqual(record.data, data)) throw new PanError('CONFLICT', request.requestId);
        return String(record.id);
    }
    function share(shareId: string) {
        return { shareId, shareUrl: `https://${name}.invalid/s/${shareId}`, revision: '1', extractionCode: null };
    }
    return {
        name,
        capabilities: { remoteCopy: false, multipartUpload: false, resumeUpload: false, share: true,
            sharePassword: false, shareExpiration: false, providerHash: true },
        async remoteTransfer(input) { throw new PanError('PROVIDER_REJECTED', input.requestId); },
        async uploadFile(input) {
            validate(input);
            const digest = await hashStream(input.readFrom(0), input.signal);
            if (digest.sha256 !== input.sha256 || digest.sizeBytes !== input.sizeBytes) throw new PanError('HASH_MISMATCH', input.requestId);
            const itemId = await save(input, 'item', { folder: input.targetFolder, name: input.name, size: digest.sizeBytes, sha256: digest.sha256 });
            return { operationId: input.operationId, itemId };
        },
        async getTransferStatus(input) {
            validate(input);
            const result = await db.query(`SELECT id FROM pan_demo.receipts WHERE account_id = $1 AND operation_id = $2 AND kind = 'item'`,
                [accountId, input.operationId]);
            if (!result.rowCount) throw new PanError('UNKNOWN_REMOTE_STATE', input.requestId);
            return { state: 'COMPLETED', itemIds: [result.rows[0].id] };
        },
        async verifyTarget(input) {
            validate(input);
            const { rows: [record] } = await db.query<{ data: Item }>(`SELECT data FROM pan_demo.receipts
                WHERE account_id = $1 AND id = $2 AND kind = 'item'`, [accountId, input.itemId]);
            if (!record) throw new PanError('TARGET_NOT_FOUND', input.requestId);
            const item = record.data;
            if (item.folder !== input.targetFolder || item.name !== input.name || item.size !== input.sizeBytes
                || item.sha256 !== input.sha256) throw new PanError('HASH_MISMATCH', input.requestId);
            return { verifiedAt: new Date().toISOString(), file: { itemId: input.itemId, parentId: null, name: item.name,
                relativePath: item.name, sizeBytes: item.size, providerHash: item.sha256, revision: '1', isDirectory: false } };
        },
        async createShare(input) {
            validate(input);
            const result = await db.query(`SELECT id FROM pan_demo.receipts WHERE account_id = $1 AND kind = 'item' AND id = ANY($2::uuid[])`,
                [accountId, input.itemIds]);
            if (!result.rowCount || result.rowCount !== input.itemIds.length) throw new PanError('TARGET_NOT_FOUND', input.requestId);
            return share(await save(input, 'share', input.itemIds));
        },
        async checkShare(input) {
            validate(input);
            const byShare = 'shareId' in input;
            const { rows: [record] } = await db.query<{ id: string; state: 'HEALTHY' | 'EXPIRED' | 'REVOKED' }>(
                `SELECT id, state FROM pan_demo.receipts WHERE account_id = $1 AND kind = 'share'
                AND ${byShare ? 'id' : 'operation_id'} = $2`, [accountId, byShare ? input.shareId : input.operationId]);
            if (!record) throw new PanError('SHARE_INVALID', input.requestId);
            return { state: record.state, receipt: share(record.id) };
        },
    };
}

export async function prepareAcceptanceAccounts(db: Pool): Promise<DistributionAccount[]> {
    const connection = new URL(process.env.DATABASE_URL ?? '');
    if (connection.host !== 'postgres:5432' || connection.pathname !== '/acceptance' || connection.username !== 'acceptance'
        || process.env.HALO_PUBLISH_ENABLED === 'true') throw new Error('模拟分发仅可用于独立的本机验收站');
    await transaction(db, async client => {
        await client.query(`CREATE SCHEMA IF NOT EXISTS pan_demo;
            CREATE TABLE IF NOT EXISTS pan_demo.receipts (
                id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id uuid NOT NULL, operation_id uuid NOT NULL,
                kind text NOT NULL CHECK (kind IN ('item','share')), data jsonb NOT NULL,
                state text NOT NULL DEFAULT 'HEALTHY' CHECK (state IN ('HEALTHY','EXPIRED','REVOKED')),
                UNIQUE (account_id, operation_id)
            )`);
        for (const account of demoAccounts) {
            await client.query(`INSERT INTO storage_accounts (id, type, name, config) VALUES ($1, $2, $3, '{"localDemo":true}')
                ON CONFLICT (id) DO NOTHING`, [account.id, account.provider, account.name]);
            const found = await client.query(`SELECT 1 FROM storage_accounts WHERE id = $1 AND type = $2 AND config = '{"localDemo":true}'`,
                [account.id, account.provider]);
            if (!found.rowCount) throw new Error('本机模拟账号标识冲突');
        }
    });
    return demoAccounts.map(account => ({ id: account.id, name: account.name, provider: demoProvider(db, account.id, account.provider) }));
}
