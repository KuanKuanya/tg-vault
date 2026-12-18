import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { baiduNative } from './baiduNative.js';
import { SessionExpired } from './nativeDrive.js';
import { DriveError, type Share } from './cloudSave.js';

const share: Share = { provider: 'baidu', key: '1example', url: 'https://pan.baidu.com/s/1example', code: 'abcd' };
const credential = 'BDUSS=test-only';
const profile = { errno: 0, result: { uk: 12345, bdstoken: 'test' } };
const folder = '/TG Vault/Example';

function simulate(context: TestContext, reply: (url: URL, request: RequestInit) => Response | Promise<Response>) {
    context.mock.method(globalThis, 'fetch', (url: URL, request: RequestInit) => {
        assert.equal(request.redirect, 'manual');
        assert.equal(url.protocol, 'https:');
        assert.match(url.hostname, /^(?:[a-z0-9-]+\.)*baidu\.com$/);
        return Promise.resolve(reply(url, request));
    });
}

function simulateLogin(context: TestContext, events: object[]) {
    simulate(context, (url, request) => {
        const cookies = new Headers(request.headers).get('cookie') ?? '';
        switch (url.hostname + url.pathname) {
            case 'passport.baidu.com/v2/api/getqrcode':
                return Response.json({ errno: 0, sign: 'test-qr', imgurl: 'https://example.invalid/' },
                    { headers: { 'Set-Cookie': 'BAIDUID=first; Path=/' } });
            case 'passport.baidu.com/v2/api/qrcode':
                assert.equal(url.searchParams.get('sign'), 'test-qr');
                return new Response(Buffer.from('89504e470d0a1a0a00', 'hex'));
            case 'passport.baidu.com/channel/unicast': {
                assert.match(cookies, /BAIDUID=first/);
                assert.equal(url.searchParams.get('channel_id'), 'test-qr');
                const event = events.shift()!;
                const data = 'errno' in event ? event : { errno: 0, channel_v: JSON.stringify(event) };
                return new Response(`callback(${JSON.stringify(data)});`);
            }
            case 'passport.baidu.com/v3/login/main/qrbdusslogin': {
                assert.equal(url.searchParams.get('bduss'), 'test-ticket');
                assert.equal(url.searchParams.get('u'), 'https://www.baidu.com/');
                assert.equal(new Headers(request.headers).get('referer'), 'https://www.baidu.com/');
                const headers = new Headers({ Location: 'https://www.baidu.com/' });
                headers.append('Set-Cookie', 'BDUSS_BFESS=test-only; HttpOnly');
                headers.append('Set-Cookie', 'STOKEN=passport-only; HttpOnly');
                return new Response(null, { status: 302, headers });
            }
            case 'www.baidu.com/': {
                assert.match(cookies, /BAIDUID=first/);
                assert.match(cookies, /BDUSS_BFESS=test-only/);
                assert.match(cookies, /STOKEN=passport-only/);
                return new Response('', { headers: { 'Set-Cookie': 'BDUSS=test-only; HttpOnly; Secure' } });
            }
            case 'passport.baidu.com/center': {
                assert.match(cookies, /BDUSS=test-only/);
                assert.doesNotMatch(cookies, /STOKEN=/);
                const headers = new Headers();
                headers.append('Set-Cookie', 'PTOKEN=passport-ptoken; HttpOnly');
                headers.append('Set-Cookie', 'STOKEN=center-stoken-wrong; HttpOnly');
                return new Response('', { headers });
            }
            case 'tieba.baidu.com/': {
                assert.match(cookies, /PTOKEN=passport-ptoken/);
                assert.match(cookies, /BDUSS=test-only/);
                assert.doesNotMatch(cookies, /STOKEN=/);
                const headers = new Headers();
                headers.append('Set-Cookie', 'TIEBAUID=tb-uid; Path=/');
                headers.append('Set-Cookie', 'TIEBA_SID=tb-sid; Path=/');
                headers.append('Set-Cookie', 'STOKEN=tieba-stoken-wrong; Path=/');
                return new Response('', { headers });
            }
            case 'pan.baidu.com/disk/main': {
                assert.match(cookies, /PANWEB=1/);
                assert.match(cookies, /TIEBAUID=tb-uid/);
                assert.match(cookies, /TIEBA_SID=tb-sid/);
                assert.doesNotMatch(cookies, /STOKEN=passport-only|center-stoken-wrong|tieba-stoken-wrong/);
                if (!url.searchParams.has('_at_')) {
                    return new Response(null, { status: 302, headers: {
                        'Set-Cookie': 'PANPSC=panpsc-val; Path=/',
                        Location: 'https://pan.baidu.com/disk/main?_at_=1',
                    } });
                }
                assert.match(cookies, /PANPSC=panpsc-val/);
                return new Response('<html></html>');
            }
            case 'pcs.baidu.com/rest/2.0/pcs/file': {
                assert.equal(url.searchParams.get('method'), 'plantcookie');
                assert.equal(new Headers(request.headers).get('referer'), 'https://pan.baidu.com/disk/main');
                if (url.searchParams.get('type') === 'ett') {
                    assert.match(cookies, /BDUSS=test-only/);
                    assert.match(cookies, /PANWEB=1/);
                    return new Response('', { headers: { 'Set-Cookie': 'pcsett=ett-456' } });
                }
                assert.equal(url.searchParams.get('source'), 'pcs');
                assert.doesNotMatch(cookies, /passport-only|center-stoken-wrong|tieba-stoken-wrong/);
                if (!url.searchParams.has('planted')) {
                    return new Response(null, { status: 302, headers: {
                        'Set-Cookie': 'STOKEN=drive-only; Secure',
                        Location: 'https://pcs.baidu.com/rest/2.0/pcs/file?method=plantcookie&type=stoken&source=pcs&planted=1',
                    } });
                }
                return new Response('');
            }
            case 'pan.baidu.com/api/gettemplatevariable': {
                if (!url.searchParams.has('channel')) {
                    assert.deepEqual(JSON.parse(url.searchParams.get('fields') ?? ''), ['bdstoken', 'token', 'uk', 'isdocuser', 'servertime']);
                    assert.match(cookies, /STOKEN=drive-only/);
                    assert.match(cookies, /BDUSS=test-only/);
                    assert.match(cookies, /PTOKEN=passport-ptoken/);
                    assert.match(cookies, /TIEBAUID=tb-uid/);
                    assert.match(cookies, /pcsett=ett-456/);
                    assert.match(cookies, /PANWEB=1/);
                    assert.doesNotMatch(cookies, /passport-only|center-stoken-wrong|tieba-stoken-wrong/);
                }
                return Response.json(profile);
            }
            case 'pan.baidu.com/rest/2.0/xpan/nas':
                assert.equal(url.searchParams.get('method'), 'uinfo');
                assert.match(cookies, /STOKEN=drive-only/);
                return Response.json({ errno: 0, uk: 12345, netdisk_name: 'Test' });
            default: throw new Error('Unexpected Baidu route');
        }
    });
}

test('Baidu QR retains scanned state across long polls and checks the signed-in account', async context => {
    simulateLogin(context, [{ errno: 1 }, { status: 1 }, { errno: 1 }, { status: 0, v: 'test-ticket' }]);
    const session = await baiduNative.start();
    assert.match(session.qrImage, /^data:image\/png;base64,/);
    assert.deepEqual(await session.poll(), { status: 'waiting' });
    assert.deepEqual(await session.poll(), { status: 'scanned' });
    assert.deepEqual(await session.poll(), { status: 'scanned' });
    const result = await session.poll();
    assert.equal(result.status, 'confirmed');
    assert.match(result.credential, /STOKEN=drive-only/);
    assert.match(result.credential, /BDUSS=test-only/);
    assert.match(result.credential, /PANWEB=1/);
    assert.doesNotMatch(result.credential, /passport-only|center-stoken-wrong|tieba-stoken-wrong/);
    assert.deepEqual(await baiduNative.identify(result.credential), { id: '12345', name: 'Test' });
});

test('Baidu QR expiry and missing confirmation ticket', async context => {
    simulateLogin(context, [{ status: 2 }, { status: 0 }]);
    assert.deepEqual(await (await baiduNative.start()).poll(), { status: 'expired' });
    await assert.rejects((await baiduNative.start()).poll(), /Missing Baidu confirmation/);
});

test('Baidu QR login follows redirects and only falls back to the passport STOKEN when PCS plants none', async context => {
    simulate(context, (url, request) => {
        const cookies = new Headers(request.headers).get('cookie') ?? '';
        switch (url.hostname + url.pathname) {
            case 'passport.baidu.com/v2/api/getqrcode':
                return Response.json({ errno: 0, sign: 'sign' });
            case 'passport.baidu.com/v2/api/qrcode':
                return new Response(Buffer.from('89504e470d0a1a0a00', 'hex'));
            case 'passport.baidu.com/channel/unicast':
                return new Response(JSON.stringify({ errno: 0, channel_v: { status: 0, v: 'ticket' } }));
            case 'passport.baidu.com/v3/login/main/qrbdusslogin': {
                const headers = new Headers({ Location: 'https://www.baidu.com/' });
                headers.append('Set-Cookie', 'STOKEN=passport-fallback; Path=/');
                return new Response(null, { status: 302, headers });
            }
            case 'www.baidu.com/':
                return new Response('', { headers: { 'Set-Cookie': 'BDUSS=recoverable; Path=/' } });
            case 'passport.baidu.com/center':
                assert.match(cookies, /BDUSS=recoverable/);
                return new Response('', { headers: { 'Set-Cookie': 'PTOKEN=ptoken; Path=/' } });
            case 'tieba.baidu.com/':
                return new Response('', { headers: { 'Set-Cookie': 'TIEBAUID=tbu; Path=/' } });
            case 'pan.baidu.com/disk/main':
                assert.doesNotMatch(cookies, /STOKEN=/);
                return new Response('');
            case 'pcs.baidu.com/rest/2.0/pcs/file':
                if (url.searchParams.get('type') === 'stoken') {
                    return new Response(null, { status: 302, headers: { Location: 'https://pan.baidu.com/disk/home' } });
                }
                return new Response('');
            case 'pan.baidu.com/disk/home':
                return new Response('');
            case 'pan.baidu.com/api/gettemplatevariable':
                return Response.json({ errno: 0 });
            default: throw new Error('Unexpected Baidu route');
        }
    });
    const result = await (await baiduNative.start()).poll();
    assert.equal(result.status, 'confirmed');
    assert.match(result.credential, /STOKEN=passport-fallback/);
    assert.match(result.credential, /BDUSS=recoverable/);
    assert.match(result.credential, /PANWEB=1/);
});

test('Baidu rejects expired credentials', async context => {
    simulate(context, () => Response.json({ errno: -6 }));
    await assert.rejects(baiduNative.identify(credential), SessionExpired);
});

function simulateTransfer(context: TestContext, receipt: object) {
    let saved = 0;
    let size = 12;
    simulate(context, (url, request) => {
        const form = request.body as URLSearchParams;
        switch (url.pathname) {
            case '/api/gettemplatevariable': return Response.json(profile);
            case '/share/verify':
                assert.equal(url.searchParams.get('surl'), 'example');
                assert.equal(form.get('pwd'), 'abcd');
                return Response.json({ errno: 0, randsk: 'a%2Bb' });
            case '/share/list':
                assert.equal(url.searchParams.get('sekey'), 'a+b');
                return new Response('{"errno":0,"uk":234,"share_id":123,"list":[{"server_filename":"movie","size":12,"isdir":0,"fs_id":923456789123456789}]}');
            case '/api/create':
                if (form.get('path') === '/TG Vault') return Response.json({ errno: -8 });
                assert.equal(form.get('path'), folder);
                return Response.json({ errno: 0, fs_id: 923456789123456789 });
            case '/share/transfer':
                saved++;
                assert.equal(form.get('path'), folder);
                assert.equal(form.get('fsidlist'), '[923456789123456789]');
                return Response.json(receipt);
            case '/api/list':
                assert.equal(url.searchParams.get('dir'), folder);
                return Response.json({ errno: 0, list: [{ server_filename: 'movie', isdir: 0, size: size++, fs_id: 456 }] });
            default: throw new Error('Unexpected Baidu route');
        }
    });
    return () => saved;
}

test('Baidu saves an exact 64-bit file ID once and verifies file name and size', async context => {
    const writes = simulateTransfer(context, { errno: 0, extra: { list: [{ to: `${folder}/movie`, to_fs_id: 456 }] } });
    const drive = baiduNative.drive('Baidu', credential);
    const proof = await drive.inspect(share, folder);
    await drive.save(share, folder, proof);
    await assert.rejects(drive.save(share, folder, proof), /inspection changed/);
    assert.equal(writes(), 1);
    assert.equal(await drive.verify(folder, proof), true);
    assert.equal(await drive.verify(folder, proof), false);
});

test('Baidu rejects task IDs alone and prevents cross-provider and stale saves', async context => {
    const writes = simulateTransfer(context, { errno: 0, taskid: 111 });
    const drive = baiduNative.drive('Baidu', credential);
    await assert.rejects(drive.inspect({ ...share, provider: 'quark' }, folder), /Invalid Baidu target/);
    const proof = await drive.inspect(share, folder);
    await assert.rejects(drive.save(share, folder, proof), /Unconfirmed Baidu receipt/);
    await drive.inspect(share, folder);
    await assert.rejects(drive.save(share, folder, { count: 1, digest: 'changed' }), /inspection changed/);
    assert.equal(writes(), 1);
});

test('Baidu rejects an occupied target before saving and fails closed on duplicate pages', async context => {
    let duplicatePage = false;
    simulate(context, url => {
        switch (url.pathname) {
            case '/api/gettemplatevariable': return Response.json(profile);
            case '/share/verify': return Response.json({ errno: 0, randsk: 'test' });
            case '/share/list':
                return Response.json({ errno: 0, uk: 234, share_id: 123, has_more: Number(duplicatePage),
                    list: [{ server_filename: 'folder', isdir: 1, fs_id: 1234 }] });
            case '/api/create': return Response.json({ errno: -8 });
            case '/api/list':
                assert.equal(url.searchParams.get('dir'), folder);
                return Response.json({ errno: 0, list: [{ server_filename: 'existing', isdir: 0, size: 1, fs_id: 777 }] });
            default: throw new Error('Unexpected Baidu route');
        }
    });
    const drive = baiduNative.drive('Baidu', credential);
    await assert.rejects(drive.inspect(share, folder), /not empty/);
    duplicatePage = true;
    await assert.rejects(drive.inspect(share, folder), /Duplicate Baidu file/);
    await assert.rejects(drive.save(share, folder), /inspection changed/);
});

test('Baidu reuses an existing empty target folder when create omits path', async context => {
    let saved = 0;
    simulate(context, (url, request) => {
        const form = request.body as URLSearchParams;
        switch (url.pathname) {
            case '/api/gettemplatevariable': return Response.json(profile);
            case '/share/verify': return Response.json({ errno: 0, randsk: 'test' });
            case '/share/list':
                return Response.json({ errno: 0, uk: 234, share_id: 123,
                    list: [{ server_filename: 'movie', isdir: 0, size: 12, fs_id: 923456789123456789 }] });
            case '/api/create':
                assert.equal(form.get('isdir'), '1');
                return Response.json({ errno: -8, fs_id: 123 });
            case '/api/list':
                assert.equal(url.searchParams.get('dir'), folder);
                return Response.json({ errno: 0, list: [] });
            case '/share/transfer':
                saved++;
                return Response.json({ errno: 0, extra: { list: [{ to: `${folder}/movie`, to_fs_id: 456 }] } });
            default: throw new Error('Unexpected Baidu route');
        }
    });
    const drive = baiduNative.drive('Baidu', credential);
    const proof = await drive.inspect(share, folder);
    await drive.save(share, folder, proof);
    assert.equal(saved, 1);
});

test('Baidu share failures are classified for the task history', async context => {
    simulate(context, url => {
        switch (url.pathname) {
            case '/api/gettemplatevariable': return Response.json(profile);
            case '/share/verify': return Response.json({ errno: 0, randsk: 'test' });
            case '/share/list': return Response.json({ errno: 115, show_msg: '分享链接已失效' });
            default: throw new Error('Unexpected Baidu route');
        }
    });
    const drive = baiduNative.drive('Baidu', credential);
    await assert.rejects(drive.inspect(share, folder),
        error => error instanceof DriveError && error.code === 'share_expired');
});

test('Baidu creates an own share with a four-character extraction code and verifies it', async context => {
    let requestedPwd = '';
    simulate(context, (url, request) => {
        const form = request.body instanceof URLSearchParams ? request.body : null;
        if (url.pathname === '/api/gettemplatevariable') return Response.json(profile);
        if (url.pathname === '/api/list') {
            if (url.searchParams.get('dir') === folder) {
                return Response.json({ errno: 0, list: [{ server_filename: 'movie', isdir: 0, size: 12, fs_id: 923456789123456789 }] });
            }
            assert.equal(url.searchParams.get('dir'), '/TG Vault');
            return Response.json({ errno: 0, list: [{ server_filename: 'Example', isdir: 1, fs_id: 555 }] });
        }
        switch (url.pathname) {
            case '/share/pset': {
                assert.equal(form?.get('fid_list'), '[555]');
                assert.equal(form?.get('schannel'), '4');
                assert.equal(form?.get('channel_list'), '[]');
                assert.equal(form?.get('period'), '0');
                assert.equal(form?.get('public'), '0');
                assert.equal(form?.get('eflag_disable'), 'true');
                assert.equal(url.searchParams.get('bdstoken'), 'test');
                assert.equal(url.searchParams.get('channel'), 'chunlei');
                requestedPwd = form?.get('pwd') ?? '';
                assert.match(requestedPwd, /^[a-z0-9]{4}$/);
                return Response.json({ errno: 0, link: `https://pan.baidu.com/s/1AbCdEf123?pwd=${requestedPwd}` });
            }
            case '/share/verify':
                assert.equal(url.searchParams.get('surl'), 'AbCdEf123');
                assert.equal(form?.get('pwd'), requestedPwd);
                return Response.json({ errno: 0, randsk: 'a%2Bb' });
            case '/share/list':
                assert.equal(url.searchParams.get('shorturl'), 'AbCdEf123');
                assert.equal(url.searchParams.get('sekey'), 'a+b');
                return Response.json({ errno: 0, uk: 234, share_id: 123,
                    list: [{ server_filename: 'movie', isdir: 0, size: 12, fs_id: 923456789123456789 }] });
            default: throw new Error(`Unexpected Baidu route ${url.pathname}`);
        }
    });
    const drive = baiduNative.drive('Baidu', credential);
    const created = await drive.createOwnShare!(folder, 'Example');
    assert.deepEqual(created, {
        provider: 'baidu', url: 'https://pan.baidu.com/s/1AbCdEf123', shareId: null, extractionCode: requestedPwd,
    });
    await drive.verifyOwnShare!(created);
});

test('Baidu own share keeps the requested code when the link omits pwd and rejects unsafe links', async context => {
    let requestedPwd = '';
    let link = '';
    simulate(context, (url, request) => {
        const form = request.body instanceof URLSearchParams ? request.body : null;
        if (url.pathname === '/api/gettemplatevariable') return Response.json(profile);
        if (url.pathname === '/api/list') {
            if (url.searchParams.get('dir') === folder) {
                return Response.json({ errno: 0, list: [{ server_filename: 'movie', isdir: 0, size: 12, fs_id: 923456789123456789 }] });
            }
            return Response.json({ errno: 0, list: [{ server_filename: 'Example', isdir: 1, fs_id: 555 }] });
        }
        assert.equal(url.pathname, '/share/pset');
        requestedPwd = form?.get('pwd') ?? '';
        return Response.json(link ? { errno: 0, link } : { errno: 2, show_msg: 'pwd length param error' });
    });
    const drive = baiduNative.drive('Baidu', credential);
    await assert.rejects(drive.createOwnShare!(folder, 'Example'),
        error => error instanceof DriveError && error.code === 'share_create' && /\(2\)/.test(error.message));
    link = 'https://pan.baidu.com/share/init?surl=AbCdEf';
    const created = await drive.createOwnShare!(folder, 'Example');
    assert.equal(created.url, 'https://pan.baidu.com/s/1AbCdEf');
    assert.equal(created.extractionCode, requestedPwd);
    link = 'https://pan.baidu.com/s/1AbCdEf?pwd=toolong';
    await assert.rejects(drive.createOwnShare!(folder, 'Example'),
        error => error instanceof DriveError && error.code === 'share_create_unknown');
    link = 'https://evil.example/s/1AbCdEf';
    await assert.rejects(drive.createOwnShare!(folder, 'Example'),
        error => error instanceof DriveError && error.code === 'share_create_unknown');
});

test('Baidu relay upload hashes blocks, uploads parts and confirms the created file', async context => {
    const root = await mkdtemp(join(tmpdir(), 'baidu-upload-test-'));
    const sourceDir = join(root, 'upload');
    await mkdir(sourceDir, { recursive: true });
    const content = Buffer.from('0123456789');
    await writeFile(join(sourceDir, 'movie.bin'), content);
    const md5 = createHash('md5').update(content).digest('hex');
    let partUploaded = false;
    let created = false;
    try {
        simulate(context, async (url, request) => {
            const headers = new Headers(request.headers);
            const form = request.body instanceof URLSearchParams ? request.body : null;
            switch (url.hostname + url.pathname) {
                case 'pan.baidu.com/api/gettemplatevariable': return Response.json(profile);
                case 'pan.baidu.com/api/create':
                    if (form?.get('path') === '/Target') {
                        assert.equal(form.get('isdir'), '1');
                        return Response.json({ errno: 0, fs_id: 555 });
                    }
                    assert.equal(form?.get('path'), '/Target/movie.bin');
                    assert.equal(form?.get('uploadid'), 'up-1');
                    assert.equal(form?.get('block_list'), JSON.stringify([md5]));
                    created = true;
                    return new Response('{"errno":0,"fs_id":123456789012345678}');
                case 'pan.baidu.com/api/precreate':
                    assert.equal(form?.get('path'), '/Target/movie.bin');
                    assert.equal(form?.get('size'), '10');
                    assert.equal(form?.get('block_list'), JSON.stringify([md5]));
                    assert.equal(form?.get('content-md5'), md5);
                    assert.equal(form?.get('slice-md5'), md5);
                    return Response.json({ errno: 0, return_type: 1, uploadid: 'up-1', block_list: [0] });
                case 'd.pcs.baidu.com/rest/2.0/pcs/superfile2': {
                    assert.equal(url.searchParams.get('path'), '/Target/movie.bin');
                    assert.equal(url.searchParams.get('uploadid'), 'up-1');
                    assert.equal(url.searchParams.get('partseq'), '0');
                    assert.match(headers.get('cookie') ?? '', /BDUSS=test-only/);
                    assert.equal(headers.get('referer'), 'https://pan.baidu.com/disk/main');
                    assert.match(headers.get('user-agent') ?? '', /^netdisk;/);
                    assert.ok(request.body instanceof FormData);
                    const file = request.body.get('file') as Blob;
                    assert.deepEqual(Buffer.from(await file.arrayBuffer()), content);
                    partUploaded = true;
                    return Response.json({ error_code: 0, md5 });
                }
                default: throw new Error(`Unexpected Baidu route ${url.hostname}${url.pathname}`);
            }
        });
        const drive = baiduNative.drive('Baidu', credential);
        await drive.prepareTarget!('/Target');
        await drive.upload!('/Target', sourceDir);
        assert.equal(partUploaded, true);
        assert.equal(created, true);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('Baidu relay downloads files through a resolved link with account headers', async context => {
    const root = await mkdtemp(join(tmpdir(), 'baidu-download-test-'));
    const destination = join(root, 'download');
    try {
        simulate(context, (url, request) => {
            const headers = new Headers(request.headers);
            switch (url.hostname + url.pathname) {
                case 'pan.baidu.com/api/list':
                    assert.equal(url.searchParams.get('dir'), '/Source');
                    return Response.json({ errno: 0, list: [{ server_filename: 'movie.bin', isdir: 0, size: 10, fs_id: 456 }] });
                case 'pan.baidu.com/api/filemetas':
                    assert.equal(url.searchParams.get('web'), '5');
                    assert.equal(url.searchParams.get('fsids'), '[456]');
                    return Response.json({ errno: 0, list: [{ dlink: 'https://d.pcs.baidu.com/file/xyz?sign=1' }] });
                case 'd.pcs.baidu.com/file/xyz':
                    assert.match(headers.get('cookie') ?? '', /BDUSS=test-only/);
                    assert.equal(headers.get('referer'), 'https://pan.baidu.com/disk/main');
                    assert.match(headers.get('user-agent') ?? '', /^netdisk;/);
                    return new Response('0123456789');
                default: throw new Error(`Unexpected Baidu route ${url.hostname}${url.pathname}`);
            }
        });
        const drive = baiduNative.drive('Baidu', credential);
        await drive.download!('/Source', destination);
        assert.equal(await readFile(join(destination, 'movie.bin'), 'utf8'), '0123456789');
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
