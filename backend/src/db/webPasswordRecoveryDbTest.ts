import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { withScratchDatabase } from './scratchDatabase.js';
import { transaction } from './transaction.js';
import { changeWebPasswordAndRevokeSessionsWithClient, createInitialAdminCredentialsWithClient, recoverWebPasswordFromConsole } from '../utils/authSettings.js';

test('console recovery replaces only the web password and revokes web sessions atomically', async () => {
    process.env.STORAGE_CREDENTIALS_SECRET = randomBytes(32).toString('hex');
    await withScratchDatabase(async database => {
        const reset = (password: string) => transaction(database, client => recoverWebPasswordFromConsole(client, password));
        const settings = async () => (await database.query('SELECT key, value FROM system_settings ORDER BY key')).rows;
        const sessions = async () => (await database.query('SELECT token_hash FROM web_sessions')).rowCount;
        const original = randomBytes(16).toString('hex');
        const replacement = randomBytes(16).toString('hex');
        await assert.rejects(reset(replacement), /尚未初始化/);
        await transaction(database, client => createInitialAdminCredentialsWithClient(client, original, '1234'));
        await database.query(`INSERT INTO web_sessions (token_hash, expires_at) VALUES ('test', now() + interval '1 hour')`);
        const before = await settings();
        await assert.rejects(reset('short'), /至少/);
        await assert.rejects(reset(original), /相同/);
        assert.deepEqual(await settings(), before);
        assert.equal(await sessions(), 1);
        await reset(replacement);
        assert.equal(await sessions(), 0);
        const after = await settings();
        const other = (row: { key: string }) => row.key !== 'admin_password_hash';
        assert.deepEqual(after.filter(other), before.filter(other));
        assert.match(after.find(row => row.key === 'admin_password_hash').value, /^enc:v1:/);
        const change = (password: string) => transaction(database, client =>
            changeWebPasswordAndRevokeSessionsWithClient(client, password, randomBytes(16).toString('hex')));
        await assert.rejects(change(original), /不正确/);
        await change(replacement);
    });
});
