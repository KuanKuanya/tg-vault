import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { quarkNative } from './quarkNative.js';
import { SessionExpired } from './nativeDrive.js';
import { DriveError, type Share } from './cloudSave.js';

const share: Share = { key: 'example', url: 'https://pan.quark.cn/s/example', code: '1234', provider: 'quark' };
const folder = '/TG Vault/Example';
const source = { fid: 'source', file_name: 'Movie', size: 987, file: true, share_fid_token: 'file-token' };

function intercept(context: TestContext, handle: (url: URL, headers: Headers, body: Record<string, unknown>) => Response) {
    context.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
        assert.equal(options.redirect, 'error');
        assert.equal(url.protocol, 'https:');
        assert.ok(['uop.quark.cn', 'pan.quark.cn', 'drive-pc.quark.cn'].includes(url.host));
        return handle(url, new Headers(options.headers), options.body ? JSON.parse(String(options.body)) : {});
    });
}

function driveResult(data: object, total = 0) {
    return Response.json({ code: 0, status: 200, data, metadata: { _total: total } });
}

test('Quark QR reuses the request ID, waits, exchanges once and verifies drive access', async context => {
    let requestId: string | null = null;
    let polled = false;
    intercept(context, (url, headers) => {
        switch (url.pathname) {
            case '/cas/ajax/getTokenForQrcodeLogin':
                requestId = url.searchParams.get('request_id');
                assert.ok(requestId);
                return Response.json({ status: 2000000, data: { members: { token: 'pending' } } });
            case '/cas/ajax/getServiceTicketByQrcodeToken':
                assert.equal(url.searchParams.get('request_id'), requestId);
                assert.equal(url.searchParams.get('token'), 'pending');
                if (polled) return Response.json({ status: 2000000, data: { members: { service_ticket: 'confirmed' } } });
                polled = true;
                return Response.json({ status: 50004001 });
            case '/account/info':
                if (url.searchParams.has('st')) {
                    assert.equal(url.searchParams.get('st'), 'confirmed');
                    return Response.json({ success: true }, { headers: { 'Set-Cookie': '__uid=101; Secure' } });
                }
                return Response.json({ success: true, data: { nickname: 'Demo' } });
            case '/1/clouddrive/config': {
                assert.equal(headers.get('Cookie'), '__uid=101');
                const config = driveResult({});
                config.headers.append('Set-Cookie', '__puus=abc==; HttpOnly');
                return config;
            }
            case '/1/clouddrive/file/sort':
                assert.equal(headers.get('Cookie'), '__uid=101; __puus=abc==');
                return driveResult({ list: [] });
            default: throw new Error('Unexpected request');
        }
    });
    const session = await quarkNative.start();
    assert.match(session.qrImage, /^data:image\/png;base64,/);
    assert.deepEqual(await session.poll(), { status: 'waiting' });
    const result = await session.poll();
    assert.equal(result.status, 'confirmed');
    assert.deepEqual(await quarkNative.identify(result.credential), { id: '101', name: 'Demo' });
});

test('Quark QR expiration and stale web sessions produce separate states', async context => {
    intercept(context, url => {
        if (url.pathname.endsWith('getTokenForQrcodeLogin')) {
            return Response.json({ status: 2000000, data: { members: { token: 'expired' } } });
        }
        if (url.hostname === 'uop.quark.cn') return Response.json({ status: -1 });
        return Response.json({ success: true, data: null });
    });
    const session = await quarkNative.start();
    assert.deepEqual(await session.poll(), { status: 'expired' });
    await assert.rejects(quarkNative.identify('__uid=101'), SessionExpired);
});

function simulateDrive(context: TestContext, receipt: string[]) {
    const folders = new Map<string, { fid: string; file_name: string; dir: true }>();
    const files: (typeof source)[] = [];
    intercept(context, (url, headers, body) => {
        assert.equal(headers.get('Cookie'), '__uid=101');
        const parent = url.searchParams.get('pdir_fid') as string;
        switch (url.pathname) {
            case '/1/clouddrive/share/sharepage/token':
                assert.deepEqual(body, { pwd_id: share.key, passcode: share.code });
                return driveResult({ stoken: 'share-token' });
            case '/1/clouddrive/share/sharepage/detail':
                assert.equal(url.searchParams.get('stoken'), 'share-token');
                return driveResult({ list: [source] }, 1);
            case '/1/clouddrive/file/sort': {
                const list = parent === 'Example' ? files : folders.has(parent) ? [folders.get(parent)] : [];
                return driveResult({ list }, list.length);
            }
            case '/1/clouddrive/file': {
                const name = String(body.file_name);
                folders.set(String(body.pdir_fid), { fid: name, file_name: name, dir: true });
                return driveResult({ fid: name });
            }
            case '/1/clouddrive/share/sharepage/save':
                assert.equal(body.to_pdir_fid, 'Example');
                assert.deepEqual(body.fid_list, ['source']);
                assert.deepEqual(body.fid_token_list, ['file-token']);
                return driveResult({ task_id: 'task' });
            case '/1/clouddrive/task':
                assert.equal(url.searchParams.get('task_id'), 'task');
                files.push({ ...source, fid: 'target' });
                return driveResult({ status: 2, save_as: { save_as_top_fids: receipt } });
            default: throw new Error('Unexpected request');
        }
    });
    return { files, folders, drive: quarkNative.drive('example', '__uid=101') };
}

test('Quark saves into a new nested directory and checks target IDs and file metadata', async context => {
    const { drive, files, folders } = simulateDrive(context, ['target']);
    const proof = await drive.inspect(share, folder);
    assert.equal(folders.size, 0);
    await assert.rejects(drive.save(share, '/elsewhere', proof));
    await drive.save(share, folder, proof);
    assert.equal(folders.size, 2);
    assert.equal(await drive.verify(folder, proof), true);
    files[0].fid = 'unexpected';
    assert.equal(await drive.verify(folder, proof), false);
    files[0].fid = 'target';
    files[0].size++;
    assert.equal(await drive.verify(folder, proof), false);
    await assert.rejects(drive.inspect(share, folder), /occupied/);
});

test('Quark task lacking confirmed target IDs fails even if the file is present', async context => {
    const { drive } = simulateDrive(context, []);
    const proof = await drive.inspect(share, folder);
    await assert.rejects(drive.save(share, folder, proof));
});

test('Quark paginates the full source and destination, preserving each batch of ID and token pairs', async context => {
    const originals = Array.from({ length: 101 }, (_, index) => ({
        ...source, fid: `source-${index}`, share_fid_token: `token-${index}`, file_name: `episode-${index}`,
    }));
    const copies: typeof originals = [];
    const batches: number[] = [];
    let created = false;
    intercept(context, (url, headers, body) => {
        const offset = (Number(url.searchParams.get('_page')) - 1) * 50;
        switch (url.pathname) {
            case '/1/clouddrive/share/sharepage/token': return driveResult({ stoken: 'share-token' });
            case '/1/clouddrive/share/sharepage/detail':
                return driveResult({ list: originals.slice(offset, offset + 50) }, originals.length);
            case '/1/clouddrive/file/sort':
                if (url.searchParams.get('pdir_fid') === '0') {
                    const list = created ? [{ fid: 'directory', file_name: 'Series', dir: true }] : [];
                    return driveResult({ list }, list.length);
                }
                return driveResult({ list: copies.slice(offset, offset + 50) }, copies.length);
            case '/1/clouddrive/file':
                created = true;
                return driveResult({ fid: 'directory' });
            case '/1/clouddrive/share/sharepage/save': {
                const batch = originals.slice(copies.length, copies.length + 100);
                assert.deepEqual(body.fid_list, batch.map(file => file.fid));
                assert.deepEqual(body.fid_token_list, batch.map(file => file.share_fid_token));
                const targets = batch.map(file => ({ ...file, fid: `target-${file.fid}` }));
                copies.push(...targets);
                batches.push(targets.length);
                return driveResult({ save_as_top_fids: targets.map(file => file.fid) });
            }
            default: throw new Error('Unexpected request');
        }
    });
    const drive = quarkNative.drive('example', '__uid=101');
    const proof = await drive.inspect(share, '/Series');
    assert.equal(proof.count, 101);
    await drive.save(share, '/Series', proof);
    assert.deepEqual(batches, [100, 1]);
    assert.equal(await drive.verify('/Series', proof), true);
});

test('Quark expired shares map to a specific failure code', async context => {
    intercept(context, () => Response.json({ status: 404, code: 41011, message: '分享地址已失效' }, { status: 404 }));
    const drive = quarkNative.drive('example', '__uid=101');
    await assert.rejects(drive.inspect(share, folder),
        error => error instanceof DriveError && error.code === 'share_expired');
});

test('Quark relay upload sends verified multipart parts and commits the upload', async context => {
    const root = await mkdtemp(join(tmpdir(), 'quark-upload-test-'));
    const sourceDir = join(root, 'upload');
    await mkdir(sourceDir, { recursive: true });
    const content = Buffer.from('0123456789');
    await writeFile(join(sourceDir, 'movie.bin'), content);
    const folders = new Map<string, object[]>([['0', []]]);
    const partSizes: number[] = [];
    const authMetas: string[] = [];
    let committedXml = '';
    let finished = false;
    try {
        context.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
            assert.equal(options.redirect, 'error');
            assert.equal(url.protocol, 'https:');
            const headers = new Headers(options.headers);
            if (url.hostname === 'bucket-test.files.aliyuncs.com') {
                assert.match(headers.get('authorization') ?? '', /^key-/);
                assert.equal(headers.get('x-oss-user-agent'), 'aliyun-sdk-js/6.6.1 Chrome 98.0.4758.80 on Windows 10 64-bit');
                if (options.method === 'PUT') {
                    assert.equal(url.searchParams.get('uploadId'), 'up/1');
                    partSizes.push((options.body as Uint8Array).byteLength);
                    return new Response('', { status: 200, headers: { etag: `"abcd${url.searchParams.get('partNumber')}"` } });
                }
                assert.equal(options.method, 'POST');
                committedXml = String(options.body);
                assert.equal(headers.get('content-md5'),
                    createHash('md5').update(committedXml).digest('base64'));
                return new Response('', { status: 200 });
            }
            assert.equal(url.hostname, 'drive-pc.quark.cn');
            assert.equal(headers.get('cookie'), '__uid=101');
            const body = options.body ? JSON.parse(String(options.body)) : {};
            switch (url.pathname) {
                case '/1/clouddrive/file/sort': {
                    const list = folders.get(url.searchParams.get('pdir_fid') ?? '') ?? [];
                    return Response.json({ code: 0, status: 200, data: { list }, metadata: { _total: list.length } });
                }
                case '/1/clouddrive/file': {
                    const name = String(body.file_name);
                    const node = { fid: `folder-${name}`, file_name: name, dir: true };
                    folders.get(String(body.pdir_fid))!.push(node);
                    folders.set(node.fid, []);
                    return driveResult({ fid: node.fid });
                }
                case '/1/clouddrive/file/upload/pre': {
                    assert.equal(body.pdir_fid, 'folder-Target');
                    assert.equal(body.file_name, 'movie.bin');
                    assert.equal(body.size, 10);
                    return Response.json({ code: 0, status: 200, metadata: { part_size: 4 }, data: {
                        task_id: 'task', upload_id: 'up/1', obj_key: 'obj/a b', bucket: 'bucket-test',
                        upload_url: 'https://files.aliyuncs.com', auth_info: 'auth', callback: { callbackUrl: 'https://cb' },
                    } });
                }
                case '/1/clouddrive/file/update/hash':
                    assert.equal(body.md5, createHash('md5').update(content).digest('hex'));
                    assert.equal(body.sha1, createHash('sha1').update(content).digest('hex'));
                    return driveResult({ finish: false });
                case '/1/clouddrive/file/upload/auth': {
                    authMetas.push(String(body.auth_meta));
                    return driveResult({ auth_key: `key-${authMetas.length}` });
                }
                case '/1/clouddrive/file/upload/finish':
                    assert.deepEqual(body, { obj_key: 'obj/a b', task_id: 'task' });
                    finished = true;
                    return driveResult({ fid: 'final-fid' });
                default: throw new Error(`Unexpected request ${url.pathname}`);
            }
        });
        const drive = quarkNative.drive('example', '__uid=101');
        await drive.prepareTarget!('/Target');
        await drive.upload!('/Target', sourceDir);
        assert.deepEqual(partSizes, [4, 4, 2]);
        assert.equal(finished, true);
        assert.equal(authMetas.length, 4);
        assert.match(authMetas[0], /^PUT\n\napplication\/octet-stream\n.+\nx-oss-date:.+\nx-oss-user-agent:aliyun-sdk-js\/6\.6\.1 .+\n\/bucket-test\/obj\/a b\?partNumber=1&uploadId=up\/1$/);
        assert.match(authMetas[3], /^POST\n.+\napplication\/xml\n.+\nx-oss-callback:.+\nx-oss-date:.+\nx-oss-user-agent:.+\n\/bucket-test\/obj\/a b\?uploadId=up\/1$/);
        assert.match(committedXml, /<PartNumber>3<\/PartNumber><ETag>"abcd3"<\/ETag>/);
        assert.equal(folders.get('folder-Target')?.length, 0);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('Quark relay downloads files without sending account cookies to signed CDN links', async context => {
    const root = await mkdtemp(join(tmpdir(), 'quark-download-test-'));
    const destination = join(root, 'download');
    try {
        context.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
            assert.equal(url.protocol, 'https:');
            const headers = new Headers(options.headers);
            if (url.hostname === 'cdn.example.test') {
                assert.equal(options.redirect, 'manual');
                assert.equal(headers.get('cookie'), null);
                assert.equal(headers.get('referer'), 'https://pan.quark.cn/');
                return new Response('0123456789');
            }
            assert.equal(options.redirect, 'error');
            assert.equal(url.hostname, 'drive-pc.quark.cn');
            assert.equal(headers.get('cookie'), '__uid=101');
            if (url.pathname === '/1/clouddrive/file/sort') {
                const parent = url.searchParams.get('pdir_fid');
                const list = parent === '0'
                    ? [{ fid: 'folder-source', file_name: 'Source', dir: true }]
                    : [{ fid: 'file-1', file_name: 'movie.bin', file: true, size: 10 }];
                return Response.json({ code: 0, status: 200, data: { list }, metadata: { _total: list.length } });
            }
            if (url.pathname === '/1/clouddrive/file/download') {
                assert.deepEqual(JSON.parse(String(options.body)), { fids: ['file-1'] });
                return Response.json({ code: 0, status: 200, data: [{ download_url: 'https://cdn.example.test/signed' }], metadata: {} });
            }
            throw new Error(`Unexpected request ${url.pathname}`);
        });
        const drive = quarkNative.drive('example', '__uid=101');
        await drive.download!('/Source', destination);
        assert.equal(await readFile(join(destination, 'movie.bin'), 'utf8'), '0123456789');
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
