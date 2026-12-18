import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import QRCode from 'qrcode';
import { z } from 'zod';
import { digest, DriveError, manifest, type CloudDrive, type Proof } from './cloudSave.js';
import { SessionExpired, type NativeProvider, type QrSession } from './nativeDrive.js';
import { downloadToFile, hashFile, httpDate, mimeForPath, readRange, validEntryName } from './relayFiles.js';

const accountUrl = 'https://pan.quark.cn/account/info';
const loginUrl = 'https://uop.quark.cn/cas/ajax/';
const driveUrl = 'https://drive-pc.quark.cn/1/clouddrive/';
const userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36';
const text = z.string().min(1);
const record = z.record(z.string(), z.unknown());
const entrySchema = z.object({
    fid: text,
    file_name: text,
    dir: z.boolean().optional(),
    file: z.boolean().optional(),
    size: z.int().nonnegative().nullish(),
    share_fid_token: z.string().nullish(),
}).transform(entry => ({
    fid: entry.fid,
    file_name: entry.file_name,
    dir: entry.dir ?? !z.boolean().parse(entry.file),
    size: entry.size ?? undefined,
    token: entry.share_fid_token,
}));
type Entry = z.output<typeof entrySchema>;
type Params = Record<string, string>;
type Payload = Record<string, unknown>;

class QuarkHttpError extends Error {
    constructor(readonly status: number, readonly apiCode: unknown, message: string) {
        super(message);
    }
}

function quarkFailure(code: unknown, message: string) {
    const numeric = typeof code === 'number' ? code : Number(code);
    if (numeric === 41011 || (/分享/.test(message) && /失效|过期|不存在|取消/.test(message))) {
        return new DriveError('share_expired', message || 'Quark share expired');
    }
    if (/提取码|密码/.test(message)) return new DriveError('share_code', message);
    if (/分享/.test(message)) return new DriveError('share_unavailable', message);
    return new Error(`Quark refused request${Number.isFinite(numeric) ? ` (${numeric})` : ''}${message ? `: ${message}` : ''}`);
}

function confirmedId(value: Payload | undefined): string | undefined {
    if (!value) return undefined;
    for (const field of ['fid', 'file_id']) {
        const item = value[field];
        if (typeof item === 'string' && item && item !== '0' && item !== '-1') return item;
        if (typeof item === 'number' && Number.isSafeInteger(item) && item > 0) return String(item);
    }
    const file = value.file;
    if (file && typeof file === 'object' && !Array.isArray(file)) return confirmedId(record.parse(file));
    return undefined;
}

class QuarkSession {
    private readonly cookies = new Map<string, string>();
    private readonly deadline = Date.now() + 360_000;

    constructor(credential = '') {
        for (const pair of credential.split('; ')) this.updateCookie(pair);
    }

    private updateCookie(pair: string) {
        const separator = pair.indexOf('=');
        if (separator < 1) return;
        const name = pair.slice(0, separator);
        const value = pair.slice(separator + 1);
        if (value) this.cookies.set(name, value);
        else this.cookies.delete(name);
    }

    get credential() {
        return [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
    }

    get uid() {
        return this.cookies.get('__uid');
    }

    async request(endpoint: string, params: Params, body?: object) {
        const url = new URL(endpoint);
        url.search = new URLSearchParams(params).toString();
        const timeout = Math.min(12_000, this.deadline - Date.now());
        if (timeout <= 0) throw new Error('Quark timeout');
        const headers = new Headers({ Referer: 'https://pan.quark.cn/', 'User-Agent': userAgent });
        if (this.credential) headers.set('Cookie', this.credential);
        if (body) headers.set('Content-Type', 'application/json');
        const response = await fetch(url, {
            method: body ? 'POST' : 'GET', headers, body: JSON.stringify(body),
            redirect: 'error', signal: AbortSignal.timeout(timeout),
        });
        if (response.status === 401) throw new SessionExpired();
        if (!response.ok) {
            let payload: Payload | undefined;
            try {
                payload = record.parse(await response.json());
            } catch {
                payload = undefined;
            }
            throw new QuarkHttpError(response.status, payload?.code, typeof payload?.message === 'string' ? payload.message : '');
        }
        for (const cookie of response.headers.getSetCookie()) this.updateCookie(cookie.split(';', 1)[0]);
        return record.parse(await response.json());
    }

    private async driveResult(path: string, params: Params, body?: object) {
        let result: Payload;
        try {
            result = await this.request(driveUrl + path, { pr: 'ucpro', fr: 'pc', uc_param_str: '', ...params }, body);
        } catch (error) {
            if (error instanceof QuarkHttpError) throw quarkFailure(error.apiCode, error.message);
            throw error;
        }
        if (result.status === 401 || result.code === 31001) throw new SessionExpired();
        if (result.status !== 200 || result.code !== 0) {
            throw quarkFailure(result.code, typeof result.message === 'string' ? result.message : '');
        }
        return result;
    }

    async drive(path: string, params: Params = {}, body?: object) {
        const result = await this.driveResult(path, params, body);
        return { data: record.parse(result.data), metadata: result.metadata };
    }

    async exchange(ticket: string) {
        const response = await this.request(accountUrl, { lw: 'scan', st: ticket });
        if (response.success === false || !this.credential) throw new SessionExpired();
        if (!this.cookies.has('__puus')) await this.request(driveUrl + 'config', { pr: 'ucpro', fr: 'pc' });
        return this.credential;
    }

    async list(parent: string, share?: { pwd_id: string; stoken: string }) {
        const entries = new Map<string, Entry>();
        let total: number | undefined;
        for (let page = 1; ; page++) {
            const params = { pdir_fid: parent, _page: String(page), _size: '50', _fetch_total: '1', _sort: 'file_type:asc,updated_at:desc' };
            const result = share
                ? await this.drive('share/sharepage/detail', { ...params, ...share, force: '0', _fetch_share: '0', ver: '2' })
                : await this.drive('file/sort', { ...params, _fetch_sub_dirs: '0', fetch_all_file: '1', fetch_risk_file_name: '1' });
            const count = z.int().nonnegative().parse(record.parse(result.metadata)._total);
            total ??= count;
            const items = z.array(entrySchema).parse(result.data.list);
            if (total !== count || entries.size + items.length > total) throw new Error('Quark listing changed');
            for (const item of items) {
                if (entries.has(item.fid)) throw new Error('Duplicate Quark entry');
                entries.set(item.fid, item);
            }
            if (entries.size === total) return [...entries.values()];
            if (!items.length) throw new Error('Incomplete Quark listing');
        }
    }

    async resolve(folder: string, mode: 'inspect' | 'create' | 'verify') {
        const segments = folder.split('/').slice(1);
        if (!folder.startsWith('/') || segments.some(name => !name || name === '.' || name === '..')) throw new Error('Invalid path');
        let parent = '0';
        for (const [index, name] of segments.entries()) {
            const matches = (await this.list(parent)).filter(item => item.file_name === name);
            if (matches.length) {
                if (matches.length !== 1 || !matches[0].dir || (index === segments.length - 1 && mode !== 'verify')) {
                    throw new Error('Path occupied');
                }
                parent = matches[0].fid;
            } else if (mode === 'create') {
                const { data } = await this.drive('file', {}, { pdir_fid: parent, file_name: name, dir_path: '', dir_init_lock: false });
                parent = text.parse(data.fid);
            } else if (mode === 'inspect') return;
            else throw new Error('Path missing');
        }
        return parent;
    }

    private async waitTask(taskId: string) {
        const until = Date.now() + 30_000;
        for (let attempt = 0; ; attempt++) {
            if (Date.now() >= until) throw new Error('Quark task timeout');
            const { data } = await this.drive('task', { task_id: taskId, retry_index: String(attempt) });
            if (data.status === 2) return data;
            if (data.status !== 0 && data.status !== 1) throw new Error('Quark task failed');
            await delay(Math.min(500 * 2 ** attempt, 2000));
        }
    }

    async transfer(body: object) {
        let { data } = await this.drive('share/sharepage/save', { app: 'clouddrive' }, body);
        if (data.task_id) data = await this.waitTask(text.parse(data.task_id));
        if (data.status !== undefined && data.status !== 2) throw new Error('Quark task incomplete');
        const receipt = record.parse(data.save_as ?? data);
        return z.array(text).nonempty().parse(receipt.save_as_top_fids ?? receipt.save_as_select_top_fids);
    }

    async delete(fids: string[]) {
        const { data } = await this.drive('file/delete', {}, { action_type: 2, filelist: fids, exclude_fids: [] });
        if (data.task_id) await this.waitTask(text.parse(data.task_id));
        else if (data.status !== undefined && data.status !== 2) throw new Error('Quark task incomplete');
    }

    async downloadUrl(fid: string) {
        const result = await this.driveResult('file/download', {}, { fids: [fid] });
        const entries = z.array(record).nonempty().parse(result.data);
        const url = text.parse(entries[0].download_url);
        if (!/^https?:\/\//.test(url)) throw new DriveError('relay_download', 'Invalid Quark download address');
        return url;
    }

    async uploadFile(localPath: string, parent: string, name: string) {
        if (!validEntryName(name)) throw new DriveError('relay_upload', 'Invalid upload name');
        const size = (await stat(localPath)).size;
        const mime = mimeForPath(name);
        const now = Date.now();
        const pre = await this.drive('file/upload/pre', {}, {
            ccp_hash_update: true, dir_name: '', file_name: name, format_type: mime,
            l_created_at: now, l_updated_at: now, pdir_fid: parent, size,
        });
        const data = pre.data;
        const taskId = text.parse(data.task_id);
        const uploadId = text.parse(data.upload_id);
        const obj = text.parse(data.obj_key);
        const bucket = text.parse(data.bucket);
        const uploadUrlRaw = text.parse(data.upload_url);
        const authInfo = text.parse(data.auth_info);
        if (data.callback === undefined) throw new DriveError('relay_upload', 'Missing upload callback');
        const callback = data.callback;
        const partSize = z.int().positive().max(128 * 1024 * 1024).parse(record.parse(pre.metadata).part_size);
        const endpoint = uploadUrlRaw.replace(/^https?:\/\//, '').replace(/\/+$/, '');
        if (!endpoint || endpoint.includes('/') || !endpoint.endsWith('.aliyuncs.com') || !/^[A-Za-z0-9-]+$/.test(bucket)) {
            throw new DriveError('relay_upload', 'Invalid upload endpoint');
        }
        const uploadUrl = `https://${bucket}.${endpoint}/${obj.split('/').map(encodeURIComponent).join('/')}`;
        const confirm = (payload: Payload, prepared: Payload) => confirmedId(payload) ?? confirmedId(prepared);
        const hashes = await hashFile(localPath, ['md5', 'sha1']);
        const hash = await this.drive('file/update/hash', {}, { md5: hashes.md5, sha1: hashes.sha1, task_id: taskId });
        if (hash.data.finish === true) {
            const id = confirm(hash.data, data);
            if (!id) throw new DriveError('relay_upload', 'Missing upload confirmation');
            return id;
        }
        const sdk = 'aliyun-sdk-js/6.6.1 Chrome 98.0.4758.80 on Windows 10 64-bit';
        const etags: string[] = [];
        const count = Math.ceil(size / partSize);
        for (let index = 1; index <= count; index++) {
            const part = await readRange(localPath, (index - 1) * partSize, Math.min(partSize, size - (index - 1) * partSize));
            if (!part.length) break;
            const date = httpDate();
            const meta = `PUT\n\n${mime}\n${date}\nx-oss-date:${date}\nx-oss-user-agent:${sdk}\n/${bucket}/${obj}?partNumber=${index}&uploadId=${uploadId}`;
            const auth = await this.drive('file/upload/auth', {}, { auth_info: authInfo, auth_meta: meta, task_id: taskId });
            const key = text.parse(auth.data.auth_key);
            const headers = new Headers({ Authorization: key, 'Content-Type': mime, Referer: 'https://pan.quark.cn/',
                'x-oss-date': date, 'x-oss-user-agent': sdk });
            const partUrl = new URL(uploadUrl);
            partUrl.searchParams.set('partNumber', String(index));
            partUrl.searchParams.set('uploadId', uploadId);
            const response = await fetch(partUrl, {
                method: 'PUT', headers, body: new Uint8Array(part), redirect: 'error',
                signal: AbortSignal.timeout(30 * 60 * 1000),
            });
            if (!response.ok) {
                await response.body?.cancel();
                throw new DriveError('relay_upload', `Quark part upload failed (HTTP ${response.status})`);
            }
            const etag = (response.headers.get('etag') ?? '').trim().replace(/^"|"$/g, '');
            await response.body?.cancel();
            if (!/^[0-9a-f]+$/i.test(etag)) throw new DriveError('relay_upload', 'Invalid upload ETag');
            etags.push(etag);
        }
        const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<CompleteMultipartUpload>\n${
            etags.map((etag, index) => `<Part><PartNumber>${index + 1}</PartNumber><ETag>"${etag}"</ETag></Part>\n`).join('')
        }</CompleteMultipartUpload>`;
        const contentMd5 = createHash('md5').update(xml).digest('base64');
        const callbackHeader = Buffer.from(JSON.stringify(callback)).toString('base64');
        const date = httpDate();
        const meta = `POST\n${contentMd5}\napplication/xml\n${date}\nx-oss-callback:${callbackHeader}\nx-oss-date:${date}\nx-oss-user-agent:${sdk}\n/${bucket}/${obj}?uploadId=${uploadId}`;
        const auth = await this.drive('file/upload/auth', {}, { auth_info: authInfo, auth_meta: meta, task_id: taskId });
        const key = text.parse(auth.data.auth_key);
        const commitHeaders = new Headers({ Authorization: key, 'Content-MD5': contentMd5, 'Content-Type': 'application/xml',
            Referer: 'https://pan.quark.cn/', 'x-oss-callback': callbackHeader, 'x-oss-date': date, 'x-oss-user-agent': sdk });
        const commitUrl = new URL(uploadUrl);
        commitUrl.searchParams.set('uploadId', uploadId);
        const commit = await fetch(commitUrl, {
            method: 'POST', headers: commitHeaders, body: xml, redirect: 'error',
            signal: AbortSignal.timeout(30 * 60 * 1000),
        });
        if (!commit.ok) {
            await commit.body?.cancel();
            throw new DriveError('relay_upload', `Quark upload commit failed (HTTP ${commit.status})`);
        }
        await commit.body?.cancel();
        const finished = await this.drive('file/upload/finish', {}, { obj_key: obj, task_id: taskId });
        const id = confirm(finished.data, data);
        if (!id) throw new DriveError('relay_upload', 'Missing upload confirmation');
        return id;
    }
}

async function start(): Promise<QrSession> {
    const login = new QuarkSession();
    const params = { client_id: '532', v: '1.2', request_id: randomUUID() };
    const initial = await login.request(loginUrl + 'getTokenForQrcodeLogin', params);
    if (initial.status !== 2000000) throw new Error('Quark QR unavailable');
    const token = text.parse(record.parse(record.parse(initial.data).members).token);
    const query = new URLSearchParams({ token, client_id: params.client_id, ssb: 'weblogin', uc_param_str: '',
        uc_biz_str: 'S:custom|OPT:SAREA@0|OPT:IMMERSIVE@1|OPT:BACK_BTN_STYLE@0' });
    const qrImage = await QRCode.toDataURL(`https://su.quark.cn/4_eMHBJ?${query}`, { width: 360 });
    return {
        qrImage,
        async poll() {
            const result = await login.request(loginUrl + 'getServiceTicketByQrcodeToken', { ...params, token });
            const status = z.int().parse(result.status);
            if (status < 0) return { status: 'expired' };
            if (status !== 2000000) return { status: 'waiting' };
            const ticket = text.parse(record.parse(record.parse(result.data).members).service_ticket);
            return { status: 'confirmed', credential: await new QuarkSession().exchange(ticket) };
        },
    };
}

async function identify(credential: string) {
    const session = new QuarkSession(credential);
    const profile = await session.request(accountUrl, { fr: 'pc', platform: 'pc' });
    if (!profile.data || profile.success === false) throw new SessionExpired();
    const data = record.parse(profile.data);
    const id = typeof data.uid === 'string' || Number.isSafeInteger(data.uid) ? data.uid : session.uid;
    if (!id) throw new Error('Quark identity unavailable');
    const { data: root } = await session.drive('file/sort', { pdir_fid: '0', _page: '1', _size: '1', _fetch_total: '1' });
    if (!Array.isArray(root.list)) throw new Error('Quark drive unavailable');
    const nickname = typeof data.nickname === 'string' ? data.nickname.trim() : '';
    return { id: String(id), name: nickname || 'Quark' };
}

async function downloadFolder(session: QuarkSession, parent: string, localDir: string) {
    await mkdir(localDir, { recursive: true });
    const items = await session.list(parent);
    const names = new Set<string>();
    for (const item of items) {
        if (!validEntryName(item.file_name) || names.has(item.file_name)) {
            throw new DriveError('relay_download', 'Invalid or duplicate Quark entry name');
        }
        names.add(item.file_name);
        const target = join(localDir, item.file_name);
        if (item.dir) {
            await downloadFolder(session, item.fid, target);
        } else {
            const url = await session.downloadUrl(item.fid);
            await downloadToFile(url, target, item.size, {
                provider: 'quark', cookie: session.credential, referer: 'https://pan.quark.cn/',
            });
        }
    }
}

async function uploadFolder(session: QuarkSession, localDir: string, remoteDir: string, remoteFid: string) {
    for (const entry of await readdir(localDir, { withFileTypes: true })) {
        if (!validEntryName(entry.name) || entry.isSymbolicLink()) throw new DriveError('relay_upload', 'Invalid local entry');
        if (entry.isDirectory()) {
            const childDir = `${remoteDir}/${entry.name}`;
            const child = await session.resolve(childDir, 'create');
            if (!child) throw new DriveError('relay_upload', 'Could not create Quark folder');
            await uploadFolder(session, join(localDir, entry.name), childDir, child);
        } else if (entry.isFile()) {
            await session.uploadFile(join(localDir, entry.name), remoteFid, entry.name);
        } else {
            throw new DriveError('relay_upload', 'Unsupported local entry');
        }
    }
}

function drive(label: string, credential: string): CloudDrive {
    const session = new QuarkSession(credential);
    let prepared: { key: string; stoken: string; files: Entry[]; proof: Proof } | undefined;
    const saved = new Set<string>();
    return {
        label,
        async inspect(share, folder) {
            if (share.provider !== 'quark') throw new Error('Wrong drive');
            let tokenData: Payload;
            try {
                tokenData = (await session.drive('share/sharepage/token', {}, { pwd_id: share.key, passcode: share.code })).data;
            } catch (error) {
                if (error instanceof SessionExpired || error instanceof DriveError) throw error;
                throw new DriveError('share_unavailable', 'Quark share lookup failed');
            }
            if (typeof tokenData.stoken !== 'string' || !tokenData.stoken) {
                throw new DriveError('share_code', 'Quark share token missing');
            }
            const stoken = tokenData.stoken;
            const files = await session.list('0', { pwd_id: share.key, stoken });
            if (files.some(file => !file.token)) throw new Error('Incomplete share');
            const proof = manifest(files);
            await session.resolve(folder, 'inspect');
            prepared = { key: digest([share, folder]), stoken, files, proof };
            return { ...proof };
        },
        async save(share, folder, expected) {
            if (!prepared || prepared.key !== digest([share, folder]) || (expected &&
                (expected.digest !== prepared.proof.digest || expected.count !== prepared.proof.count))) throw new Error('Share changed');
            const { stoken, files } = prepared;
            prepared = undefined;
            const target = await session.resolve(folder, 'create');
            if (!target || (await session.list(target)).length) throw new Error('Path occupied');
            for (let offset = 0; offset < files.length; offset += 100) {
                const batch = files.slice(offset, offset + 100);
                const ids = await session.transfer({
                    fid_list: batch.map(file => file.fid), fid_token_list: batch.map(file => file.token),
                    to_pdir_fid: target, pwd_id: share.key, stoken, pdir_fid: '0', scene: 'link',
                });
                for (const id of ids) saved.add(id);
                if (ids.length !== batch.length || saved.size !== offset + batch.length) throw new Error('Incomplete receipt');
            }
        },
        async verify(folder, expected) {
            const target = await session.resolve(folder, 'verify');
            if (!target) return false;
            const items = await session.list(target);
            if (items.length !== expected.count || (saved.size && items.some(item => !saved.has(item.fid)))) return false;
            return manifest(items).digest === expected.digest;
        },
        async prepareTarget(folder) {
            if (!folder.startsWith('/')) throw new DriveError('target', 'Invalid target folder');
            try {
                await session.resolve(folder, 'create');
            } catch (error) {
                if (error instanceof SessionExpired) throw error;
                throw new DriveError('target', error instanceof Error ? error.message : 'Quark target unavailable');
            }
        },
        async download(folder, destination) {
            const target = await session.resolve(folder, 'verify');
            if (!target) throw new DriveError('relay_download', 'Quark relay source folder missing');
            try {
                await downloadFolder(session, target, destination);
            } catch (error) {
                if (error instanceof SessionExpired || error instanceof DriveError) throw error;
                throw new DriveError('relay_download', error instanceof Error ? error.message : 'Quark download failed');
            }
        },
        async upload(folder, source) {
            const target = await session.resolve(folder, 'verify');
            if (!target) throw new DriveError('relay_upload', 'Quark relay target folder missing');
            try {
                await uploadFolder(session, source, folder, target);
            } catch (error) {
                if (error instanceof SessionExpired || error instanceof DriveError) throw error;
                throw new DriveError('relay_upload', error instanceof Error ? error.message : 'Quark upload failed');
            }
        },
        async remove(folder) {
            const target = await session.resolve(folder, 'verify');
            if (target) await session.delete([target]);
        },
        async createOwnShare(folder, title) {
            let target: string;
            try {
                const resolved = await session.resolve(folder, 'verify');
                if (!resolved) throw new DriveError('share_create', 'Quark folder missing');
                target = resolved;
                const items = await session.list(target);
                if (!items.length) throw new DriveError('share_create', 'Quark folder empty');
            } catch (error) {
                if (error instanceof SessionExpired || error instanceof DriveError) throw error;
                throw new DriveError('share_create', error instanceof Error ? error.message : 'Quark share creation failed');
            }
            try {
                const { data } = await session.drive('share', {},
                    { fid_list: [target], title: title.trim().slice(0, 120) || 'TG Vault', url_type: 1, expired_type: 1, passcode: '' });
                const nested = (value: unknown): Payload | undefined => {
                    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
                    return value as Payload;
                };
                let shareId = typeof data.share_id === 'string' && data.share_id ? data.share_id : undefined;
                const taskResp = nested(data.task_resp);
                if (!shareId && taskResp) {
                    const taskData = nested(taskResp.data);
                    if (taskData && typeof taskData.share_id === 'string' && taskData.share_id) shareId = taskData.share_id;
                }
                const taskId = typeof data.task_id === 'string' && data.task_id ? data.task_id : undefined;
                if (!shareId && taskId) {
                    const until = Date.now() + 30_000;
                    for (let attempt = 0; Date.now() < until; attempt++) {
                        const result = await session.drive('task', { task_id: taskId, retry_index: String(attempt) });
                        const taskData = result.data;
                        if (typeof taskData.share_id === 'string' && taskData.share_id) {
                            shareId = taskData.share_id;
                            break;
                        }
                        if (taskData.status !== undefined && taskData.status !== 0 && taskData.status !== 1 && taskData.status !== 2) {
                            throw new DriveError('share_create', 'Quark share task failed');
                        }
                        if (taskData.status === 2) break;
                        await delay(Math.min(500 * 2 ** attempt, 2000));
                    }
                }
                if (!shareId) throw new DriveError('share_create', 'Quark share id missing');
                const { data: pwdData } = await session.drive('share/password', {}, { share_id: shareId });
                const rawUrl = text.parse(pwdData.share_url);
                const url = new URL(rawUrl);
                if (url.protocol !== 'https:' || url.hostname !== 'pan.quark.cn' || !/^\/s\/[A-Za-z0-9_-]+$/.test(url.pathname)) {
                    throw new DriveError('share_create', 'Unexpected Quark share URL');
                }
                const passcode = typeof pwdData.passcode === 'string' ? pwdData.passcode.trim() : '';
                if (passcode && !/^[A-Za-z0-9]{1,16}$/.test(passcode)) {
                    throw new DriveError('share_create', 'Unexpected Quark extraction code');
                }
                return { provider: 'quark', url: `https://pan.quark.cn${url.pathname}`, shareId, extractionCode: passcode || null };
            } catch (error) {
                if (error instanceof SessionExpired) throw error;
                const message = error instanceof Error ? error.message : 'Quark share creation failed';
                if (error instanceof DriveError && error.code !== 'share_create') throw new DriveError('share_create', message);
                if (error instanceof Error && error.message.startsWith('Quark refused request')) throw new DriveError('share_create', message);
                throw new DriveError('share_create_unknown', message);
            }
        },
        async verifyOwnShare(share) {
            if (share.provider !== 'quark') throw new DriveError('share_verify', 'Wrong drive');
            let url: URL;
            try { url = new URL(share.url); }
            catch { throw new DriveError('share_verify', 'Invalid Quark share URL'); }
            const match = /^\/s\/([A-Za-z0-9_-]{1,64})$/.exec(url.pathname);
            if (url.protocol !== 'https:' || url.hostname !== 'pan.quark.cn' || !match) {
                throw new DriveError('share_verify', 'Invalid Quark share URL');
            }
            try {
                const { data } = await session.drive('share/sharepage/token', {},
                    { pwd_id: match[1], passcode: share.extractionCode ?? '' });
                if (typeof data.stoken !== 'string' || !data.stoken) throw new DriveError('share_verify', 'Quark share token missing');
                const files = await session.list('0', { pwd_id: match[1], stoken: data.stoken });
                if (!files.length) throw new DriveError('share_verify', 'Quark share is empty');
            } catch (error) {
                if (error instanceof SessionExpired || error instanceof DriveError) throw error;
                throw new DriveError('share_verify', error instanceof Error ? error.message : 'Quark share verification failed');
            }
        },
    };
}

export const quarkNative: NativeProvider = { start, identify, drive };
