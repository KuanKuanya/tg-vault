import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { pool } from '../db/index.js';
import { checkDatabaseCurrent } from '../db/migrations.js';
import { transaction } from '../db/transaction.js';
import { getStoredWebPasswordHash, recoverWebPasswordFromConsole, validateWebPassword } from '../utils/authSettings.js';
import { getExistingPersistentSecret } from '../utils/secretStore.js';

async function recover() {
    if (!process.stdin.isTTY || !process.stdout.isTTY || process.argv.length !== 2) {
        throw new Error('请在本机交互终端运行，不支持参数或管道输入。');
    }
    if (!process.env.DATABASE_URL || (!process.env.STORAGE_CREDENTIALS_SECRET && !getExistingPersistentSecret('storage_credentials_secret'))) {
        throw new Error('缺少数据库或已有加密密钥，请检查后端配置。');
    }
    await checkDatabaseCurrent(pool, new URL('../', import.meta.url));
    if (!await getStoredWebPasswordHash()) throw new Error('管理员尚未初始化，请使用首次设置页面。');

    const terminal = createInterface({
        input: process.stdin,
        output: new Writable({ write(_chunk, _encoding, done) { done(); } }),
        terminal: true,
        historySize: 0,
    });
    const abort = new AbortController();
    terminal.once('SIGINT', () => abort.abort());
    terminal.once('close', () => abort.abort());
    async function prompt(label: string) {
        process.stdout.write(label);
        try {
            return await terminal.question('', { signal: abort.signal });
        } finally {
            process.stdout.write('\n');
        }
    }
    try {
        console.log('TG Vault · 重置网页管理员密码。成功后所有网页会话将退出。按 Ctrl+C 取消。');
        const password = await prompt('新密码（至少 8 位，输入不显示）：');
        const error = validateWebPassword(password);
        if (error) throw new Error(error);
        if (password !== await prompt('再次输入新密码：')) throw new Error('两次输入不一致。');
        abort.signal.throwIfAborted();
        terminal.close();
        await transaction(pool, client => recoverWebPasswordFromConsole(client, password));
        console.log('网页管理员密码已更新，请使用新密码登录。');
    } finally {
        terminal.close();
    }
}

try {
    await recover();
} catch (error) {
    console.error(error instanceof Error && error.name === 'AbortError' ? '已取消。' : error instanceof Error ? error.message : '密码重置失败。');
    process.exitCode = 1;
} finally {
    await pool.end();
}
