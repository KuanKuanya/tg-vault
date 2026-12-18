import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import { transaction } from '../../db/transaction.js';
import { DriveError, parseShare, quarkDrive, type CloudDrive } from '../pan/cloudSave.js';
import { createResourceCandidate } from './resourceService.js';
import { manualSaves, queueNewTelegramShares } from './cloudSaveQueue.js';
import { runNextSave } from './cloudSaveWorker.js';

const destination = { account: 'test', provider: 'quark' as const, folder: '/TG Vault' };
const link = { url: 'https://pan.quark.cn/s/fixture', extractionCode: 'aB12' };

test('only accept canonical shares with unambiguous codes for the selected drive', () => {
    assert.equal(parseShare(link, 'quark')?.code, 'aB12');
    assert.equal(parseShare(link, 'baidu'), null);
    assert.equal(parseShare({ ...link, url: `${link.url}?pwd=2222` }, 'quark'), null);
    assert.equal(parseShare({ url: `${link.url}#/list/subdir` }, 'quark'), null);
    assert.equal(parseShare({ url: `${link.url}?pwd=ab123456` }, 'quark')?.code, 'ab123456');
    assert.equal(parseShare({ url: 'https://pan.baidu.com/s/1A-B_C?pwd=123' }, 'baidu'), null);
    assert.equal(parseShare({ url: 'https://pan.quark.cn.example.org/s/fixture' }, 'quark'), null);
    assert.equal(parseShare({ url: 'https://pan.baidu.com/s/1A-B_C?pwd=a123' }, 'baidu')?.code, 'a123');
    assert.equal(parseShare({ url: 'https://pan.baidu.com/s/1A-B_C' }, 'baidu'), null);
});

test('QAS runs a single temporary task and verifies the destination against the top-level manifest', async () => {
    const requests: string[] = [];
    const entries = [{ file_name: 'sample.mp4', dir: false, size: 1234 }, { file_name: 'collection', dir: true }];
    let submitted: unknown;
    const server = createServer(async (req, res) => {
        const url = new URL(req.url!, 'http://localhost');
        requests.push(url.pathname);
        if (url.searchParams.get('token') !== 'test') return res.writeHead(401).end();
        if (url.pathname === '/run_script_now') {
            let body = '';
            for await (const chunk of req) body += chunk;
            submitted = JSON.parse(body);
            res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end('data: [DONE]\n\n');
        } else {
            res.end(JSON.stringify({ success: true, data: { list: url.searchParams.get('path') === '/TG Vault' ? [] : entries } }));
        }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
        const address = server.address();
        assert.ok(address && typeof address !== 'string');
        const drive = quarkDrive('test', `http://127.0.0.1:${address.port}`, 'test');
        const share = parseShare(link, 'quark')!;
        const folder = '/TG Vault/sample';
        const proof = await drive.inspect(share, folder);
        await drive.save(share, folder);
        assert.deepEqual(submitted, { tasklist: [{ taskname: 'sample', savepath: folder, shareurl: `${link.url}?pwd=aB12`, pattern: '', replace: '' }] });
        assert.equal(await drive.verify(folder, proof), true);
        entries[0].size = 0;
        assert.equal(await drive.verify(folder, proof), false);
        assert.deepEqual(requests, ['/get_savepath_detail', '/get_share_detail', '/run_script_now', '/get_savepath_detail', '/get_savepath_detail']);
    } finally { server.close(); }
});

test('preview, concurrent submission, reconciliation, stale inputs and Telegram rules', () => withScratchDatabase(async pool => {
    const { rows: [source] } = await pool.query(`INSERT INTO resource_sources(kind,name) VALUES ('telegram','test') RETURNING id`);
    const { rows: [subscription] } = await pool.query(`INSERT INTO telegram_channel_subscriptions
        (user_id,source,resource_collection_enabled,resource_source_id) VALUES (1,'https://t.me/test',true,$1) RETURNING id`, [source.id]);
    const collect = (messageId: number, url: string) => createResourceCandidate({
        sourceId: source.id, externalKey: `telegram:test:${messageId}`, title: 'Sample', normalizedData: { sources: [{ ...link, url }] },
        rawContent: { contentType: 'telegram_message', body: 'sample' },
    }, pool, { subscriptionId: subscription.id, messageId, partIndex: 0, parserVersion: 'test' });
    const { candidate } = await collect(1, link.url);
    const duplicate = await collect(2, link.url);
    const manual = (confirmation?: string) => transaction(pool, client => manualSaves(client,
        [String(candidate.id), String(duplicate.candidate.id)], destination, confirmation));
    const tasks = async () => (await pool.query(`SELECT * FROM transfer_tasks WHERE source_type='resource_cloud_save' ORDER BY created_at`)).rows;
    const preview = await manual();
    assert.equal(preview?.items.length, 1);
    assert.equal(preview?.skipped.duplicate, 1);
    assert.equal(await manual('expired'), null);
    assert.equal((await tasks()).length, 0);
    const submitted = await Promise.all([manual(preview!.token), manual(preview!.token)]);
    assert.equal(submitted[0]!.queued + submitted[1]!.queued, 1);
    assert.doesNotMatch(JSON.stringify(await tasks()), /aB12|pan\.quark/);
    let writes = 0;
    const drive: CloudDrive = { label: 'test', inspect: async () => ({ count: 1 }),
        save: async () => { writes++; throw new Error('timeout'); }, verify: async () => true };
    await Promise.all([runNextSave(pool, { quark: drive }), runNextSave(pool, { quark: drive })]);
    assert.equal((await tasks())[0].status, 'unknown');
    await pool.query(`UPDATE transfer_tasks SET status='pending', stage='recheck' WHERE source_type='resource_cloud_save'`);
    await runNextSave(pool, { quark: drive });
    assert.equal((await tasks())[0].status, 'completed');
    assert.equal(writes, 1);
    await pool.query(`INSERT INTO resource_cloud_save_rules(source_id, provider, account_label, folder) VALUES ($1,'quark','test','/TG Vault')`, [source.id]);
    await collect(1, `${link.url}revised`);
    assert.equal((await tasks()).length, 1);
    await collect(3, `${link.url}new`);
    await collect(3, `${link.url}new`);
    assert.equal((await tasks()).length, 2);
    await collect(3, `${link.url}changed`);
    await runNextSave(pool, { quark: drive });
    assert.equal((await tasks())[1].status, 'cancelled');
    assert.equal(writes, 1);
    assert.equal((await pool.query('SELECT 1 FROM resource_halo_publish_outbox')).rowCount, 0);
}));

test('cross-drive relay plans, downloads to the server, uploads to the target and cleans temporary files', () => withScratchDatabase(async pool => {
    const { rows: [source] } = await pool.query(`INSERT INTO resource_sources(kind,name) VALUES ('telegram','relay') RETURNING id`);
    const { rows: [candidate] } = await pool.query(`INSERT INTO resource_candidates (source_id, external_key, title, normalized_data)
        VALUES ($1, 'relay', 'Relay Sample', $2) RETURNING id`,
        [source.id, { sources: [{ url: 'https://pan.baidu.com/s/1RelayKey?pwd=abcd' }] }]);
    const target = { account: 'quark-main', provider: 'quark' as const, folder: '/TG Vault' };
    const withoutRelay = await transaction(pool, client => manualSaves(client, [String(candidate.id)], target));
    assert.equal(withoutRelay?.items.length, 0);
    assert.equal(withoutRelay?.skipped.invalid, 1);
    const preview = await transaction(pool, client => manualSaves(client, [String(candidate.id)], target, undefined,
        { baidu: 'baidu-main' }));
    assert.equal(preview?.items.length, 1);
    assert.equal(preview?.relayed, 1);
    assert.equal(preview?.items[0].relay?.provider, 'baidu');
    assert.equal(preview?.skipped.invalid, 0);
    const submitted = await transaction(pool, client => manualSaves(client, [String(candidate.id)], target,
        preview!.token, { baidu: 'baidu-main' }));
    assert.equal(submitted?.queued, 1);
    const task = (await pool.query(`SELECT * FROM transfer_tasks WHERE source_type='resource_cloud_save'`)).rows[0];
    assert.equal(task.target_provider, 'quark');
    assert.equal(task.payload.relay.provider, 'baidu');
    assert.equal(task.payload.relay.account, 'baidu-main');
    assert.doesNotMatch(JSON.stringify(task.payload), /RelayKey|abcd/);

    const localRoot = await mkdtemp(join(tmpdir(), 'tgvault-relay-test-'));
    const previous = process.env.CLOUD_SAVE_RELAY_DIR;
    process.env.CLOUD_SAVE_RELAY_DIR = localRoot;
    try {
        const calls: string[] = [];
        const sourceDrive: CloudDrive = {
            label: 'baidu-main',
            async inspect(share, folder) {
                calls.push(`src-inspect:${folder}`);
                assert.equal(share.provider, 'baidu');
                return { count: 1, digest: 'proof' };
            },
            async save(_share, folder) { calls.push(`src-save:${folder}`); },
            async verify() { return false; },
            async download(folder, destination) {
                calls.push(`src-download:${folder}`);
                assert.ok(destination.startsWith(localRoot));
                await mkdir(join(destination, 'nested'), { recursive: true });
                await writeFile(join(destination, 'nested', 'movie.mp4'), 'video-bytes');
            },
            async remove(folder) { calls.push(`src-remove:${folder}`); },
        };
        let uploaded = false;
        const targetDrive: CloudDrive = {
            label: 'quark-main',
            async inspect() { throw new Error('direct inspect should not run'); },
            async save() { throw new Error('direct save should not run'); },
            async prepareTarget(folder) { calls.push(`dst-prepare:${folder}`); },
            async upload(folder, directory) {
                calls.push(`dst-upload:${folder}`);
                assert.equal(await readFile(join(directory, 'nested', 'movie.mp4'), 'utf8'), 'video-bytes');
                uploaded = true;
            },
            async verify(folder, expected) {
                calls.push(`dst-verify:${folder}`);
                return uploaded && expected.digest === 'proof';
            },
            async remove(folder) { calls.push(`dst-remove:${folder}`); },
        };
        await runNextSave(pool, { quark: targetDrive, baidu: sourceDrive });
        const done = (await pool.query(`SELECT status, error, stage, payload FROM transfer_tasks WHERE source_type='resource_cloud_save'`)).rows[0];
        assert.equal(done.status, 'completed');
        assert.equal(done.stage, 'completed');
        assert.equal(done.error, null);
        assert.equal(done.payload.receipt, true);
        const tempFolder = `/_tg-vault-relay-${task.id.slice(0, 16)}-1`;
        assert.deepEqual(calls, [
            `src-inspect:${tempFolder}`,
            `dst-prepare:${task.target_folder}`,
            `src-save:${tempFolder}`,
            `src-download:${tempFolder}`,
            `src-remove:${tempFolder}`,
            `dst-upload:${task.target_folder}`,
            `dst-verify:${task.target_folder}`,
        ]);
        assert.deepEqual(await readdir(localRoot), []);
    } finally {
        if (previous === undefined) delete process.env.CLOUD_SAVE_RELAY_DIR;
        else process.env.CLOUD_SAVE_RELAY_DIR = previous;
        await rm(localRoot, { recursive: true, force: true });
    }
}));

test('cross-drive relay records the specific share failure and does not touch the target', () => withScratchDatabase(async pool => {
    const { rows: [source] } = await pool.query(`INSERT INTO resource_sources(kind,name) VALUES ('telegram','relay-fail') RETURNING id`);
    const { rows: [candidate] } = await pool.query(`INSERT INTO resource_candidates (source_id, external_key, title, normalized_data)
        VALUES ($1, 'relay-fail', 'Expired Sample', $2) RETURNING id`,
        [source.id, { sources: [{ url: 'https://pan.quark.cn/s/expiredkey' }] }]);
    const target = { account: 'baidu-main', provider: 'baidu' as const, folder: '/TG Vault' };
    const preview = await transaction(pool, client => manualSaves(client, [String(candidate.id)], target, undefined,
        { quark: 'quark-main' }));
    assert.equal(preview?.relayed, 1);
    await transaction(pool, client => manualSaves(client, [String(candidate.id)], target, preview!.token,
        { quark: 'quark-main' }));
    let prepared = false;
    const sourceDrive: CloudDrive = {
        label: 'quark-main',
        async inspect() { throw new DriveError('share_expired', 'share expired'); },
        async save() {},
        async verify() { return false; },
        async download() {},
        async remove() {},
    };
    const targetDrive: CloudDrive = {
        label: 'baidu-main',
        async inspect() { return { count: 1 }; },
        async save() {},
        async verify() { return true; },
        async prepareTarget() { prepared = true; },
        async upload() {},
        async remove() {},
    };
    await runNextSave(pool, { baidu: targetDrive, quark: sourceDrive });
    const done = (await pool.query(`SELECT status, error FROM transfer_tasks WHERE source_type='resource_cloud_save'`)).rows[0];
    assert.equal(done.status, 'failed');
    assert.equal(done.error, 'share_expired');
    assert.equal(prepared, false);
}));

test('automatic save rules also queue cross-drive relay when the other account is connected', () => withScratchDatabase(async pool => {
    await pool.query(`INSERT INTO system_settings(key, value) VALUES
        ('resource_cloud_account_quark', $1), ('resource_cloud_account_baidu', $2)`,
        [JSON.stringify({ status: 'connected', label: 'quark-main' }), JSON.stringify({ status: 'connected', label: 'baidu-main' })]);
    const { rows: [source] } = await pool.query(`INSERT INTO resource_sources(kind,name) VALUES ('telegram','auto-relay') RETURNING id`);
    await pool.query(`INSERT INTO resource_cloud_save_rules(source_id, provider, account_label, folder)
        VALUES ($1, 'quark', 'quark-main', '/Auto Relay')`, [source.id]);
    const { rows: [candidate] } = await pool.query(`INSERT INTO resource_candidates (source_id, external_key, title, normalized_data)
        VALUES ($1, 'auto-relay', 'Auto Relay', $2) RETURNING id`,
        [source.id, { sources: [{ url: 'https://pan.baidu.com/s/1AutoRelay?pwd=abcd' }] }]);
    await transaction(pool, client => queueNewTelegramShares(client, String(source.id), {
        id: String(candidate.id), title: 'Auto Relay', status: 'draft',
        sources: [{ url: 'https://pan.baidu.com/s/1AutoRelay?pwd=abcd' }],
    }));
    const task = (await pool.query(`SELECT target_provider, target_folder, payload FROM transfer_tasks
        WHERE source_type='resource_cloud_save'`)).rows[0];
    assert.equal(task.target_provider, 'quark');
    assert.match(task.target_folder, /^\/Auto Relay\//);
    assert.equal(task.payload.relay.provider, 'baidu');
    assert.equal(task.payload.relay.account, 'baidu-main');
    assert.match(task.payload.rule, /^[0-9a-f-]{36}$/);
}));
