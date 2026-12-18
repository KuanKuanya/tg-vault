import { createHash, randomInt, randomUUID } from 'node:crypto';
import { mkdir, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { digest, DriveError, manifest, type CloudDrive, type Share } from './cloudSave.js';
import { SessionExpired, type NativeProvider, type QrSession } from './nativeDrive.js';
import { baiduNetdiskUserAgent, downloadToFile, readRange, validEntryName } from './relayFiles.js';

const passport = 'https://passport.baidu.com';
const pan = 'https://pan.baidu.com';
const pcs = 'https://pcs.baidu.com';
const tieba = 'https://tieba.baidu.com';
const web = { channel: 'chunlei', web: '1', app_id: '250528', clienttype: '0' };
const templateFields = JSON.stringify(['bdstoken', 'token', 'uk', 'isdocuser', 'servertime']);
type Params = Record<string, string>;
type Payload = Record<string, unknown>;
type CookieValue = string | null;
type Form = Params | URLSearchParams;

class BaiduApiError extends Error {
    constructor(readonly errnoValue: unknown, message: string) {
        super(message);
    }
}

function baiduShareFailure(error: BaiduApiError) {
    const detail = error.message;
    if (Number(error.errnoValue) === -9 || /提取码|密码/.test(detail)) return new DriveError('share_code', detail);
    if (/失效|过期|不存在|取消/.test(detail)) return new DriveError('share_expired', detail);
    return error;
}

function baiduFileId(payload: Payload): string | undefined {
    for (const candidate of [payload, payload.info && typeof payload.info === 'object' && !Array.isArray(payload.info) ? payload.info as Payload : undefined]) {
        if (!candidate) continue;
        const value = candidate.fs_id;
        if (typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value)) return value;
        if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
    }
    return undefined;
}

function extractDlink(payload: Payload) {
    for (const key of ['list', 'info']) {
        const entries = payload[key];
        if (!Array.isArray(entries) || !entries.length) continue;
        const first = entries[0];
        if (!first || typeof first !== 'object' || Array.isArray(first)) continue;
        const link = (first as Payload).dlink;
        if (typeof link === 'string' && /^https?:\/\//.test(link)) return link;
    }
    return undefined;
}

function cookiePair(header: string): { name: string; value: CookieValue } | undefined {
    const pair = header.split(';', 1)[0];
    const index = pair.indexOf('=');
    if (index < 1) return undefined;
    const value = pair.slice(index + 1);
    const expired = !value || /;\s*max-age=0(?:;|$)/i.test(header);
    return { name: pair.slice(0, index), value: expired ? null : value };
}

function baiduUrl(url: URL) {
    return url.protocol === 'https:' && (url.hostname === 'baidu.com' || url.hostname.endsWith('.baidu.com'));
}

function object(value: unknown): Payload {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Baidu response');
    return value as Payload;
}

function parse(text: string): Payload {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    try {
        return object(JSON.parse(text.slice(start, end + 1), (_key, value: unknown, context?: { source?: string }) => {
            if (typeof value === 'number' && !Number.isSafeInteger(value)) return context?.source;
            return value;
        }));
    } catch {
        throw new Error('Invalid Baidu response');
    }
}

function id(value: unknown) {
    if (!/^[1-9]\d{0,19}$/.test(String(value)) || !['string', 'number'].includes(typeof value)) {
        throw new Error('Invalid Baidu ID');
    }
    return String(value);
}

function success(data: Payload) {
    if (Number(data.errno) === -6) throw new SessionExpired();
    if (data.errno !== 0 && data.errno !== '0') {
        const detail = [data.show_msg, data.errmsg, data.error_msg].find(value => typeof value === 'string' && value) as string | undefined;
        throw new BaiduApiError(data.errno, `Baidu request rejected (${String(data.errno)})${detail ? `: ${detail}` : ''}`);
    }
    return data;
}

const baiduShareCodeAlphabet = 'abcdefghijkmnpqrstuvwxyz23456789';

function generateBaiduShareCode() {
    let code = '';
    for (let index = 0; index < 4; index++) code += baiduShareCodeAlphabet[randomInt(baiduShareCodeAlphabet.length)];
    return code;
}

class BaiduClient {
    private readonly cookies = new Map<string, string>();
    private readonly deadline = Date.now() + 360_000;
    private passportStoken?: string;

    constructor(credential?: string) {
        if (credential !== undefined) {
            for (const pair of credential.split('; ')) this.merge(pair);
            if (!this.cookies.get('BDUSS')) throw new SessionExpired();
        }
    }

    private merge(header: string, fromPassport = false) {
        const pair = cookiePair(header);
        if (!pair) return;
        if (fromPassport && pair.name === 'STOKEN') {
            this.passportStoken = pair.value ?? undefined;
            return;
        }
        if (pair.value === null) this.cookies.delete(pair.name);
        else this.cookies.set(pair.name, pair.value);
    }

    private apply(cookies: Map<string, CookieValue>, accept: (name: string) => boolean = () => true) {
        for (const [name, value] of cookies) {
            if (!accept(name)) continue;
            if (value === null) this.cookies.delete(name);
            else this.cookies.set(name, value);
        }
    }

    private credential() {
        return Array.from(this.cookies, ([key, value]) => `${key}=${value}`).join('; ');
    }

    async request(origin: typeof passport | typeof pcs | typeof pan, path: string, query: Params,
        signal: AbortSignal, form?: Form, extraHeaders?: Params) {
        const url = new URL(origin + path);
        url.search = new URLSearchParams(query).toString();
        const headers = new Headers({ Referer: `${pan}/` });
        if (origin !== passport) {
            headers.set('Referer', path.startsWith('/share/') ? `${pan}/share/` : `${pan}/disk/main`);
            headers.set('X-Requested-With', 'XMLHttpRequest');
        }
        if (this.cookies.size) headers.set('Cookie', this.credential());
        for (const [name, value] of Object.entries(extraHeaders ?? {})) headers.set(name, value);
        const response = await fetch(url, { method: form ? 'POST' : 'GET', headers, signal, redirect: 'manual',
            body: form ? (form instanceof URLSearchParams ? form : new URLSearchParams(form)) : undefined });
        for (const header of response.headers.getSetCookie()) this.merge(header, origin === passport);
        if (response.status === 401) throw new SessionExpired();
        if (!response.ok) throw new Error(`Baidu unavailable: ${path} HTTP ${response.status}`);
        return response;
    }

    private async visit(url: URL, headers: Params, signal: AbortSignal) {
        if (!baiduUrl(url)) throw new Error('Invalid Baidu address');
        const jar = new Map(this.cookies);
        const captured = new Map<string, CookieValue>();
        const visited = new Set<string>();
        let current = url;
        for (let hop = 0; hop <= 6; hop++) {
            const key = current.toString();
            if (!baiduUrl(current) || visited.has(key)) throw new Error('Invalid Baidu redirect');
            visited.add(key);
            const hopHeaders = new Headers(headers);
            if (jar.size) hopHeaders.set('Cookie', Array.from(jar, ([name, value]) => `${name}=${value}`).join('; '));
            const response = await fetch(current, { method: 'GET', headers: hopHeaders, signal, redirect: 'manual' });
            for (const header of response.headers.getSetCookie()) {
                const pair = cookiePair(header);
                if (!pair) continue;
                if (pair.value === null) {
                    jar.delete(pair.name);
                    captured.set(pair.name, null);
                } else {
                    jar.set(pair.name, pair.value);
                    captured.set(pair.name, pair.value);
                }
            }
            const location = response.headers.get('location');
            if ([301, 302, 303, 307, 308].includes(response.status) && location && hop < 6) {
                await response.body?.cancel();
                current = new URL(location, current);
                continue;
            }
            return { status: response.status, text: await response.text(), cookies: captured };
        }
        throw new Error('Baidu redirect limit');
    }

    async api(path: string, query: Params, form?: Form, extraHeaders?: Params) {
        const timeout = Math.min(20_000, this.deadline - Date.now());
        if (timeout <= 0) throw new Error('Baidu timeout');
        const response = await this.request(pan, path, { ...web, ...query }, AbortSignal.timeout(timeout), form, extraHeaders);
        return parse(await response.text());
    }

    get cookieHeader() {
        return this.credential();
    }

    private remoteFilePath(folder: string, name: string) {
        if (!validEntryName(name)) throw new DriveError('relay_upload', 'Invalid Baidu file name');
        if (!folder.startsWith('/') || folder.slice(1).split('/').some(segment => !segment || segment === '.' || segment === '..')) {
            throw new DriveError('target', 'Invalid Baidu folder');
        }
        return `${folder.replace(/\/+$/, '')}/${name}`;
    }

    private async isEmptyFolder(folder: string) {
        const listed = success(await this.api('/api/list', {
            dir: folder, page: '1', num: '1', order: 'name', desc: '0', showempty: '1',
        }));
        if (!Array.isArray(listed.list)) throw new Error('Missing Baidu file list');
        return listed.list.length === 0;
    }

    async ensureFolder(folder: string) {
        if (!folder.startsWith('/')) throw new DriveError('target', 'Invalid Baidu folder');
        const segments = folder.slice(1).split('/');
        if (segments.some(segment => !segment || segment === '.' || segment === '..')) throw new DriveError('target', 'Invalid Baidu folder');
        const { bdstoken } = await this.token();
        let path = '';
        for (const [index, segment] of segments.entries()) {
            path += `/${segment}`;
            const created = await this.api('/api/create', { a: 'commit', bdstoken }, { path, isdir: '1', block_list: '[]' });
            if (Number(created.errno) === -6) throw new SessionExpired();
            if (Number(created.errno) === -8) {
                if (index === segments.length - 1 && !await this.isEmptyFolder(folder)) {
                    throw new DriveError('target', 'Baidu target folder occupied');
                }
                continue;
            }
            if (Number(created.errno) !== 0) throw new DriveError('target', 'Baidu folder unavailable');
        }
    }

    async deletePath(path: string) {
        const { bdstoken } = await this.token();
        const result = await this.api('/api/filemanager', { opera: 'delete', async: '2', onnest: 'fail', bdstoken },
            { filelist: JSON.stringify([path]) });
        if (Number(result.errno) === -6) throw new SessionExpired();
        if (Number(result.errno) !== 0) throw new Error(`Baidu delete rejected (${String(result.errno)})`);
    }

    async listFolder(folder: string) {
        return listing(page => this.api('/api/list', { dir: folder, page, num: '100', order: 'name', desc: '0', showempty: '1' }));
    }

    async downloadLink(fileId: string, path: string) {
        try {
            const metadata = await this.api('/api/filemetas', { fsids: `[${fileId}]`, dlink: '1', web: '5' });
            if (Number(metadata.errno) === 0) {
                const link = extractDlink(metadata);
                if (link) return link;
            } else if (Number(metadata.errno) === -6) {
                throw new SessionExpired();
            }
        } catch (error) {
            if (error instanceof SessionExpired) throw error;
        }
        try {
            const response = await this.request(pan, '/rest/2.0/pcs/file',
                { app_id: '250528', method: 'locatedownload', path, ver: '4.0' },
                AbortSignal.timeout(20_000), undefined, { 'Accept-Encoding': 'identity' });
            const payload = parse(await response.text());
            const errorCode = payload.error_code ?? payload.errno ?? 0;
            if (Number(errorCode) !== 0) {
                throw new DriveError('relay_download', `Baidu locatedownload failed (${String(errorCode)})`);
            }
            const first = Array.isArray(payload.urls) ? payload.urls[0] : undefined;
            const link = typeof first === 'string' ? first : typeof payload.dlink === 'string' ? payload.dlink : '';
            if (/^https?:\/\//.test(link)) return link;
        } catch (error) {
            if (error instanceof SessionExpired || error instanceof DriveError) throw error;
        }
        throw new DriveError('relay_download', 'Baidu download link unavailable');
    }

    async uploadFile(localPath: string, folder: string, name: string) {
        const remotePath = this.remoteFilePath(folder, name);
        const size = (await stat(localPath)).size;
        const chunkSize = 4 * 1024 * 1024;
        const sliceSize = 256 * 1024;
        const blocks: string[] = [];
        const full = createHash('md5');
        let sliceMd5 = '';
        for (let offset = 0; offset < size; offset += chunkSize) {
            const chunk = await readRange(localPath, offset, Math.min(chunkSize, size - offset));
            if (!sliceMd5) sliceMd5 = createHash('md5').update(chunk.subarray(0, Math.min(chunk.length, sliceSize))).digest('hex');
            full.update(chunk);
            blocks.push(createHash('md5').update(chunk).digest('hex'));
        }
        let contentMd5 = full.digest('hex');
        if (!blocks.length) {
            blocks.push(contentMd5);
            sliceMd5 = contentMd5;
        }
        const { bdstoken } = await this.token();
        const now = String(Math.floor(Date.now() / 1000));
        const blockJson = JSON.stringify(blocks);
        const pre = await this.api('/api/precreate', { bdstoken }, {
            path: remotePath, size: String(size), isdir: '0', autoinit: '1', rtype: '0', block_list: blockJson,
            local_ctime: now, local_mtime: now, 'content-md5': contentMd5, 'slice-md5': sliceMd5,
        }, { 'User-Agent': baiduNetdiskUserAgent });
        if (Number(pre.errno) === -6) throw new SessionExpired();
        if (Number(pre.errno) !== 0) {
            throw new DriveError('relay_upload', `Baidu precreate rejected (${String(pre.errno)}): ${String(pre.show_msg ?? pre.errmsg ?? '')}`);
        }
        if (Number(pre.return_type) === 2) {
            const id = baiduFileId(pre);
            if (!id) throw new DriveError('relay_upload', 'Baidu rapid upload missing file id');
            return id;
        }
        const uploadId = typeof pre.uploadid === 'string' || typeof pre.uploadid === 'number' ? String(pre.uploadid) : '';
        if (!uploadId) throw new DriveError('relay_upload', 'Baidu upload session missing');
        let requested: number[];
        if (!('block_list' in pre) || pre.block_list === undefined || pre.block_list === null) {
            requested = blocks.map((_, index) => index);
        } else {
            if (!Array.isArray(pre.block_list)) throw new DriveError('relay_upload', 'Invalid Baidu part list');
            const parts = new Set<number>();
            for (const part of pre.block_list) {
                const index = typeof part === 'number' ? part : Number(part);
                if (!Number.isInteger(index) || index < 0 || index >= blocks.length) throw new DriveError('relay_upload', 'Invalid Baidu part index');
                parts.add(index);
            }
            requested = [...parts].sort((left, right) => left - right);
        }
        for (const seq of requested) {
            const chunk = await readRange(localPath, seq * chunkSize, Math.min(chunkSize, size - seq * chunkSize));
            const formData = new FormData();
            formData.append('file', new Blob([new Uint8Array(chunk)]), name);
            const url = new URL('https://d.pcs.baidu.com/rest/2.0/pcs/superfile2');
            url.search = new URLSearchParams({ method: 'upload', app_id: '250528', channel: 'chunlei', web: '1',
                path: remotePath, uploadid: uploadId, partseq: String(seq) }).toString();
            const response = await fetch(url, {
                method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10 * 60 * 1000),
                headers: { Cookie: this.credential(), Referer: `${pan}/disk/main`, 'User-Agent': baiduNetdiskUserAgent },
                body: formData,
            });
            if (!response.ok) {
                await response.body?.cancel();
                throw new DriveError('relay_upload', `Baidu part upload failed (HTTP ${response.status})`);
            }
            const payload = parse(await response.text());
            const error = payload.error_code ?? payload.errno ?? 0;
            if (Number(error) === -6) throw new SessionExpired();
            if (Number(error) !== 0) throw new DriveError('relay_upload', `Baidu part ${seq} rejected (${String(error)})`);
            const returned = typeof payload.md5 === 'string' ? payload.md5 : '';
            if (returned.toLowerCase() !== blocks[seq].toLowerCase()) {
                throw new DriveError('relay_upload', `Baidu part ${seq} md5 mismatch`);
            }
        }
        const created = await this.api('/api/create', { isdir: '0', rtype: '0', bdstoken }, {
            path: remotePath, size: String(size), isdir: '0', rtype: '0', uploadid: uploadId,
            block_list: blockJson, local_ctime: now, local_mtime: now,
        }, { 'User-Agent': baiduNetdiskUserAgent });
        if (Number(created.errno) === -6) throw new SessionExpired();
        if (Number(created.errno) !== 0) {
            throw new DriveError('relay_upload', `Baidu create rejected (${String(created.errno)}): ${String(created.show_msg ?? created.errmsg ?? '')}`);
        }
        const id = baiduFileId(created);
        if (!id) throw new DriveError('relay_upload', 'Baidu upload confirmation missing');
        return id;
    }

    async token() {
        const profile = object(success(await this.api('/api/gettemplatevariable', { fields: templateFields })).result);
        if (!profile.uk || profile.uk === '0' || typeof profile.bdstoken !== 'string' || !profile.bdstoken) throw new SessionExpired();
        return { id: id(profile.uk), bdstoken: profile.bdstoken };
    }

    async identity() {
        const { id: userId, bdstoken } = await this.token();
        const name = await this.accountName(userId);
        return { id: userId, name, bdstoken };
    }

    private async accountName(userId: string) {
        try {
            const timeout = Math.min(12_000, this.deadline - Date.now());
            if (timeout <= 0) throw new Error('Baidu timeout');
            const response = await this.request(pan, '/rest/2.0/xpan/nas', { method: 'uinfo' }, AbortSignal.timeout(timeout));
            const info = parse(await response.text());
            if (Number(info.errno) === 0) {
                for (const key of ['netdisk_name', 'baidu_name']) {
                    if (typeof info[key] === 'string' && info[key].trim()) return info[key].trim();
                }
            }
        } catch (error) {
            if (error instanceof SessionExpired) throw error;
        }
        return `百度网盘 · ${userId.slice(-4)}`;
    }

    async confirm(ticket: string, signal: AbortSignal) {
        const tt = String(Date.now());
        const loginUrl = new URL(passport + '/v3/login/main/qrbdusslogin');
        loginUrl.search = new URLSearchParams({
            v: tt, bduss: ticket, u: 'https://www.baidu.com/', loginVersion: 'v4', qrcode: '1', tpl: 'netdisk',
            apiver: 'v3', tt, time: tt.slice(0, -3), alg: 'v3', callback: `bd__cbs__${randomUUID().slice(0, 6)}`,
        }).toString();
        const login = await this.visit(loginUrl, { Referer: 'https://www.baidu.com/' }, signal);
        for (const [name, value] of login.cookies) {
            if (name === 'STOKEN') {
                this.passportStoken = value ?? undefined;
            } else if (value === null) {
                this.cookies.delete(name);
            } else {
                this.cookies.set(name, value);
            }
        }
        if (!this.cookies.get('BDUSS')) {
            try {
                const payload = parse(login.text);
                const session = object(object(payload.data ?? {}).session ?? payload);
                const bduss = session.bduss ?? payload.bduss;
                const ptoken = session.ptoken ?? payload.ptoken;
                if (typeof bduss === 'string' && /^[!-~]+$/.test(bduss) && !bduss.includes(';')) this.cookies.set('BDUSS', bduss);
                if (typeof ptoken === 'string' && /^[!-~]+$/.test(ptoken) && !ptoken.includes(';') && !this.cookies.has('PTOKEN')) {
                    this.cookies.set('PTOKEN', ptoken);
                }
            } catch {
                // The JSONP body is optional when cookies are already set.
            }
        }
        if (!this.cookies.get('BDUSS')) throw new Error(`Baidu login rejected: HTTP ${login.status}`);
        if (!this.cookies.has('PTOKEN')) {
            for (const path of ['/center', '/']) {
                try {
                    const center = await this.visit(new URL(passport + path), { Referer: 'https://www.baidu.com/' }, signal);
                    this.apply(center.cookies, name => name !== 'STOKEN');
                    if (this.cookies.has('PTOKEN')) break;
                } catch (error) {
                    if (signal.aborted) throw error;
                }
            }
        }
        for (const url of [new URL(tieba + '/'), new URL(tieba + '/f/like/mylike?pn=1')]) {
            try {
                const profile = await this.visit(url, { Referer: `${tieba}/` }, signal);
                this.apply(profile.cookies, name => name === 'TIEBAUID' || name === 'TIEBA_SID');
                if (this.cookies.has('TIEBAUID')) break;
            } catch (error) {
                if (signal.aborted) throw error;
            }
        }
        this.cookies.set('PANWEB', '1');
        for (const path of ['/disk/main', '/disk/home', '/']) {
            try {
                const home = await this.visit(new URL(pan + path), { Referer: 'https://www.baidu.com/' }, signal);
                this.apply(home.cookies);
                break;
            } catch (error) {
                if (signal.aborted) throw error;
            }
        }
        const plant = (params: Params) => {
            const url = new URL(pcs + '/rest/2.0/pcs/file');
            url.search = new URLSearchParams({ method: 'plantcookie', ...params }).toString();
            return url;
        };
        const pcsHeaders = { Referer: `${pan}/disk/main` };
        try {
            const ett = await this.visit(plant({ type: 'ett' }), pcsHeaders, signal);
            this.apply(ett.cookies);
        } catch (error) {
            if (signal.aborted) throw error;
        }
        if (!this.cookies.has('STOKEN')) {
            try {
                const stoken = await this.visit(plant({ type: 'stoken', source: 'pcs' }), pcsHeaders, signal);
                this.apply(stoken.cookies);
            } catch (error) {
                if (signal.aborted) throw error;
            }
        }
        const variables = new URL(pan + '/api/gettemplatevariable');
        variables.search = new URLSearchParams({ fields: templateFields }).toString();
        try {
            const response = await this.visit(variables, {
                Referer: `${pan}/disk/main`, Accept: 'application/json, text/plain, */*', 'X-Requested-With': 'XMLHttpRequest',
            }, signal);
            this.apply(response.cookies);
        } catch (error) {
            if (signal.aborted) throw error;
        }
        if (!this.cookies.has('STOKEN') && this.passportStoken) this.cookies.set('STOKEN', this.passportStoken);
        this.cookies.set('PANWEB', '1');
        return this.credential();
    }

    async shareKey(share: Share, bdstoken: string) {
        this.cookies.delete('BDCLND');
        if (!share.code) return '';
        const verified = success(await this.api('/share/verify', {
            surl: share.key.slice(1), t: String(Date.now()), bioc: '1', bdstoken,
        }, { pwd: share.code }));
        const key = verified.randsk || verified.sekey || this.cookies.get('BDCLND');
        if (typeof key !== 'string' || !key) throw new Error('Missing Baidu share key');
        const decoded = decodeURIComponent(key);
        this.cookies.set('BDCLND', encodeURIComponent(decoded));
        return decoded;
    }
}

async function start(): Promise<QrSession> {
    const client = new BaiduClient();
    const gid = randomUUID().toUpperCase();
    const signal = AbortSignal.timeout(12_000);
    const qr = { lp: 'pc', qrloginfrom: 'pc' };
    const response = await client.request(passport, '/v2/api/getqrcode', {
        ...qr, gid, apiver: 'v3', tt: String(Date.now()), tpl: 'netdisk',
    }, signal);
    const data = success(parse(await response.text()));
    const sign = data.sign;
    if (typeof sign !== 'string' || !sign) throw new Error('Missing Baidu QR');
    const image = await client.request(passport, '/v2/api/qrcode', { sign, ...qr }, signal);
    const bytes = Buffer.from(await image.arrayBuffer());
    if (bytes.length > 256_000 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('Invalid Baidu QR');
    let status: 'waiting' | 'scanned' = 'waiting';
    return {
        qrImage: `data:image/png;base64,${bytes.toString('base64')}`,
        async poll() {
            const tt = String(Date.now());
            const timeout = AbortSignal.timeout(5_000);
            let event: Payload;
            try {
                const poll = await client.request(passport, '/channel/unicast', {
                    channel_id: String(data.channel_id || sign), gid, tpl: 'netdisk', _sdkFrom: '1',
                    callback: `tangram_guid_${tt}`, apiver: 'v3', tt, _: tt,
                }, timeout);
                event = parse(await poll.text());
            } catch (error) {
                if (timeout.aborted) return { status };
                throw error;
            }
            if (Number(event.errno) === 1) return { status };
            success(event);
            if (!event.channel_v) return { status };
            const details = typeof event.channel_v === 'string' ? parse(event.channel_v) : object(event.channel_v);
            if (Number(details.status) === 2) return { status: 'expired' };
            if (Number(details.status) === 1) status = 'scanned';
            if (details.status !== 0 && details.status !== '0') return { status };
            if (typeof details.v !== 'string' || !details.v) throw new Error('Missing Baidu confirmation');
            return { status: 'confirmed', credential: await client.confirm(details.v, AbortSignal.timeout(30_000)) };
        },
    };
}

type FileEntry = { fileId: string; file_name: string; dir: boolean; size?: number };

function fileEntry(item: unknown): FileEntry {
    const file = object(item);
    const name = file.server_filename || file.file_name;
    const dir = file.isdir === 1 || file.isdir === '1';
    if (typeof name !== 'string' || !name || name.includes('/') || (!dir && file.isdir !== 0 && file.isdir !== '0')) {
        throw new Error('Invalid Baidu file');
    }
    if (!dir && !/^\d+$/.test(String(file.size))) throw new Error('Invalid Baidu file size');
    return { fileId: id(file.fs_id), file_name: name, dir, size: dir ? undefined : Number(file.size) };
}

async function listing(fetchPage: (page: string) => Promise<Payload>) {
    const files: FileEntry[] = [];
    const seen = new Set<string>();
    for (let page = 1; page <= 11; page++) {
        const data = success(await fetchPage(String(page)));
        if (!Array.isArray(data.list)) throw new Error('Missing Baidu file list');
        for (const item of data.list) {
            const file = fileEntry(item);
            if (seen.has(file.fileId)) throw new Error('Duplicate Baidu file');
            seen.add(file.fileId);
            files.push(file);
        }
        if (files.length > 1000) break;
        if (data.list.length < 100 && Number(data.has_more) !== 1 && !(Number(data.total) > files.length)) return files;
    }
    throw new Error('Incomplete Baidu file list');
}

function validateReceipt(result: Payload, folder: string, files: FileEntry[]) {
    const entries = object(result.extra ?? {}).list ?? result.list ?? [];
    const paths = new Set(files.map(file => `${folder}/${file.file_name}`));
    const destinationIds = new Set<string>();
    const destinations = new Set<string>();
    if (!Array.isArray(entries)) throw new Error('Invalid Baidu receipt');
    for (const entry of entries) {
        const saved = object(entry);
        const targetId = saved.to_fs_id ?? saved.dst_fs_id;
        if (targetId !== undefined) destinationIds.add(id(targetId));
        if (typeof saved.to === 'string') {
            if (!paths.has(saved.to)) throw new Error('Baidu destination mismatch');
            destinations.add(saved.to);
        }
    }
    const count = Number(result.file_count ?? result.saved_count ?? 0);
    if (Math.max(count, destinationIds.size, destinations.size) !== files.length) throw new Error('Unconfirmed Baidu receipt');
}

async function downloadBaiduFolder(client: BaiduClient, folder: string, localDir: string) {
    await mkdir(localDir, { recursive: true });
    const files = await client.listFolder(folder);
    const names = new Set<string>();
    for (const file of files) {
        if (!validEntryName(file.file_name) || names.has(file.file_name)) {
            throw new DriveError('relay_download', 'Invalid or duplicate Baidu entry name');
        }
        names.add(file.file_name);
        const target = join(localDir, file.file_name);
        if (file.dir) {
            await downloadBaiduFolder(client, `${folder.replace(/\/+$/, '')}/${file.file_name}`, target);
        } else {
            const link = await client.downloadLink(file.fileId, `${folder.replace(/\/+$/, '')}/${file.file_name}`);
            await downloadToFile(link, target, file.size, {
                provider: 'baidu', cookie: client.cookieHeader, referer: `${pan}/disk/main`,
            });
        }
    }
}

async function uploadBaiduFolder(client: BaiduClient, localDir: string, remoteDir: string) {
    for (const entry of await readdir(localDir, { withFileTypes: true })) {
        if (!validEntryName(entry.name) || entry.isSymbolicLink()) throw new DriveError('relay_upload', 'Invalid local entry');
        if (entry.isDirectory()) {
            const child = `${remoteDir}/${entry.name}`;
            await client.ensureFolder(child);
            await uploadBaiduFolder(client, join(localDir, entry.name), child);
        } else if (entry.isFile()) {
            await client.uploadFile(join(localDir, entry.name), remoteDir, entry.name);
        } else {
            throw new DriveError('relay_upload', 'Unsupported local entry');
        }
    }
}

function drive(label: string, credential: string): CloudDrive {
    const client = new BaiduClient(credential);
    let pending: { files: FileEntry[]; params: Params; folder: string; key: string } | undefined;
    return {
        label,
        async inspect(share, folder) {
            pending = undefined;
            if (share.provider !== 'baidu' || !/^1[\w-]+$/.test(share.key) || !folder.startsWith('/')) throw new Error('Invalid Baidu target');
            const { bdstoken } = await client.token();
            const params: Params = { bdstoken };
            let files: FileEntry[] = [];
            try {
                const sekey = await client.shareKey(share, bdstoken);
                params.sekey = sekey;
                files = await listing(async page => {
                    const data = success(await client.api('/share/list', {
                        shorturl: share.key.slice(1), dir: '/', root: '1', page, num: '100', order: 'time', desc: '1', showempty: '0', bdstoken, sekey,
                    }));
                    const shareId = id(data.share_id ?? data.shareid);
                    const from = id(data.uk);
                    if (page !== '1' && (params.shareid !== shareId || params.from !== from)) throw new Error('Baidu share changed');
                    params.shareid = shareId;
                    params.from = from;
                    return data;
                });
            } catch (error) {
                if (error instanceof SessionExpired || error instanceof DriveError) throw error;
                if (error instanceof BaiduApiError) throw baiduShareFailure(error);
                throw error;
            }
            const proof = manifest(files);
            const segments = folder.slice(1).split('/');
            if (segments.some(segment => !segment || segment === '..' || segment === '.')) throw new Error('Invalid Baidu folder');
            let path = '';
            for (const [index, segment] of segments.entries()) {
                path += `/${segment}`;
                const created = await client.api('/api/create', { a: 'commit', bdstoken }, { path, isdir: '1', block_list: '[]' });
                if (Number(created.errno) === -6) throw new SessionExpired();
                if (Number(created.errno) === -8) {
                    if (index === segments.length - 1) {
                        const listed = success(await client.api('/api/list', {
                            dir: folder, page: '1', num: '1', order: 'name', desc: '0', showempty: '1',
                        }));
                        if (!Array.isArray(listed.list)) throw new Error('Missing Baidu file list');
                        if (listed.list.length) throw new DriveError('inspect', 'Baidu target folder is not empty');
                    }
                    continue;
                }
                if (Number(created.errno) !== 0) {
                    const detail = [created.show_msg, created.errmsg, created.error_msg]
                        .find(value => typeof value === 'string' && value) as string | undefined;
                    throw new BaiduApiError(created.errno,
                        `Baidu request rejected (${String(created.errno)})${detail ? `: ${detail}` : ''}`);
                }
            }
            pending = { files, params, folder, key: digest(share) };
            return proof;
        },
        async save(share, folder, expected) {
            const prepared = pending;
            pending = undefined;
            if (!prepared || prepared.key !== digest(share) || prepared.folder !== folder
                || prepared.files.length !== expected?.count || manifest(prepared.files).digest !== expected.digest) {
                throw new Error('Baidu inspection changed');
            }
            const fsidlist = `[${prepared.files.map(file => file.fileId).join(',')}]`;
            const saved = success(await client.api('/share/transfer', {
                ...prepared.params, logid: String(Date.now()), async: '1', ondup: 'newcopy',
            }, { fsidlist, path: folder }));
            validateReceipt(saved, folder, prepared.files);
        },
        async verify(folder, expected) {
            const files = await listing(page => client.api('/api/list', {
                dir: folder, page, num: '100', order: 'name', desc: '0', showempty: '1',
            }));
            return files.length === expected.count && manifest(files).digest === expected.digest;
        },
        async prepareTarget(folder) {
            try {
                await client.ensureFolder(folder);
            } catch (error) {
                if (error instanceof SessionExpired || error instanceof DriveError) throw error;
                throw new DriveError('target', error instanceof Error ? error.message : 'Baidu target unavailable');
            }
        },
        async download(folder, destination) {
            if (!folder.startsWith('/')) throw new DriveError('relay_download', 'Invalid Baidu relay source');
            try {
                await downloadBaiduFolder(client, folder, destination);
            } catch (error) {
                if (error instanceof SessionExpired || error instanceof DriveError) throw error;
                throw new DriveError('relay_download', error instanceof Error ? error.message : 'Baidu download failed');
            }
        },
        async upload(folder, source) {
            try {
                await uploadBaiduFolder(client, source, folder);
            } catch (error) {
                if (error instanceof SessionExpired || error instanceof DriveError) throw error;
                throw new DriveError('relay_upload', error instanceof Error ? error.message : 'Baidu upload failed');
            }
        },
        async remove(folder) {
            if (!folder.startsWith('/')) return;
            await client.deletePath(folder);
        },
        async createOwnShare(folder, _title) {
            const normalized = folder.replace(/\/+$/, '') || '/';
            const segments = normalized.slice(1).split('/');
            if (!normalized.startsWith('/') || segments.some(segment => !segment || segment === '.' || segment === '..')) {
                throw new DriveError('share_create', 'Invalid Baidu folder');
            }
            let fileId: string;
            let bdstoken: string;
            try {
                const items = await client.listFolder(normalized);
                if (!items.length) throw new DriveError('share_create', 'Baidu folder empty');
                const parent = segments.length > 1 ? `/${segments.slice(0, -1).join('/')}` : '/';
                const name = segments[segments.length - 1];
                const entry = (await client.listFolder(parent)).find(item => item.file_name === name && item.dir);
                if (!entry) throw new DriveError('share_create', 'Baidu folder missing');
                fileId = entry.fileId;
                ({ bdstoken } = await client.token());
            } catch (error) {
                if (error instanceof SessionExpired || error instanceof DriveError) throw error;
                throw new DriveError('share_create', error instanceof Error ? error.message : 'Baidu share creation failed');
            }
            const requestedPwd = generateBaiduShareCode();
            let result: Payload;
            try {
                const form = new URLSearchParams({
                    fid_list: `[${fileId}]`,
                    schannel: '4',
                    channel_list: '[]',
                    period: '0',
                    pwd: requestedPwd,
                    public: '0',
                    is_knowledge: '0',
                    eflag_disable: 'true',
                    linkOrQrcode: 'link',
                });
                const response = await client.request(pan, '/share/pset', { bdstoken, channel: 'chunlei' },
                    AbortSignal.timeout(20_000), form);
                result = parse(await response.text());
            } catch (error) {
                if (error instanceof SessionExpired) throw error;
                throw new DriveError('share_create_unknown', error instanceof Error ? error.message : 'Baidu share creation failed');
            }
            if (Number(result.errno) === -6) throw new SessionExpired();
            if (Number(result.errno) !== 0) {
                const detail = [result.show_msg, result.errmsg, result.error_msg]
                    .find(value => typeof value === 'string' && value) as string | undefined;
                throw new DriveError('share_create',
                    `Baidu share rejected (${String(result.errno)})${detail ? `: ${detail}` : ''}`);
            }
            const rawLink = typeof result.link === 'string' ? result.link : '';
            if (!rawLink) throw new DriveError('share_create_unknown', 'Baidu share link missing');
            let url: URL;
            try { url = new URL(rawLink.startsWith('/') ? `${pan}${rawLink}` : rawLink); }
            catch { throw new DriveError('share_create_unknown', 'Unexpected Baidu share URL'); }
            if ((url.protocol !== 'https:' && url.protocol !== 'http:')
                || !['pan.baidu.com', 'yun.baidu.com'].includes(url.hostname)) {
                throw new DriveError('share_create_unknown', 'Unexpected Baidu share URL');
            }
            let key: string | null = null;
            const direct = /^\/s\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
            if (direct) key = direct[1];
            else if (url.pathname === '/share/init') {
                const surl = url.searchParams.get('surl') ?? '';
                if (surl) key = surl.startsWith('1') ? surl : `1${surl}`;
            }
            if (!key || !/^1[A-Za-z0-9_-]{1,30}$/.test(key)) {
                throw new DriveError('share_create_unknown', 'Unexpected Baidu share link');
            }
            const returnedPwd = [
                url.searchParams.get('pwd'),
                typeof result.pwd === 'string' ? result.pwd : '',
                typeof result.password === 'string' ? result.password : '',
            ].find(value => typeof value === 'string' && value) ?? '';
            const password = returnedPwd || requestedPwd;
            if (!/^[A-Za-z0-9]{4}$/.test(password)) {
                throw new DriveError('share_create_unknown', 'Unexpected Baidu extraction code');
            }
            return { provider: 'baidu', url: `https://pan.baidu.com/s/${key}`, shareId: null, extractionCode: password };
        },
        async verifyOwnShare(share) {
            if (share.provider !== 'baidu') throw new DriveError('share_verify', 'Wrong drive');
            let url: URL;
            try { url = new URL(share.url); }
            catch { throw new DriveError('share_verify', 'Invalid Baidu share URL'); }
            const match = /^\/s\/(1[A-Za-z0-9_-]{1,30})$/.exec(url.pathname);
            if (url.protocol !== 'https:' || url.hostname !== 'pan.baidu.com' || !match) {
                throw new DriveError('share_verify', 'Invalid Baidu share URL');
            }
            const key = match[1];
            try {
                const { bdstoken } = await client.token();
                let sekey = '';
                if (share.extractionCode) {
                    sekey = await client.shareKey({ provider: 'baidu', key, url: share.url, code: share.extractionCode }, bdstoken);
                }
                const result = await client.api('/share/list', {
                    shorturl: key.slice(1), dir: '/', root: '1', page: '1', num: '1',
                    order: 'time', desc: '1', showempty: '0', bdstoken, sekey,
                });
                if (Number(result.errno) === -6) throw new SessionExpired();
                if (Number(result.errno) !== 0) {
                    const detail = [result.show_msg, result.errmsg, result.error_msg]
                        .find(value => typeof value === 'string' && value) as string | undefined;
                    throw new DriveError('share_verify',
                        `Baidu share lookup rejected (${String(result.errno)})${detail ? `: ${detail}` : ''}`);
                }
                if (!Array.isArray(result.list) || result.list.length === 0) {
                    throw new DriveError('share_verify', 'Baidu share is empty');
                }
            } catch (error) {
                if (error instanceof SessionExpired || error instanceof DriveError) throw error;
                throw new DriveError('share_verify', error instanceof Error ? error.message : 'Baidu share verification failed');
            }
        },
    };
}

export const baiduNative: NativeProvider = {
    start, drive,
    async identify(credential) {
        const { id, name } = await new BaiduClient(credential).identity();
        return { id, name };
    },
};
