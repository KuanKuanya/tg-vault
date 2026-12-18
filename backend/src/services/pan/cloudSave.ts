import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';

export type Drive = 'quark' | 'baidu';
export type Share = { provider: Drive; key: string; url: string; code: string };
export type Proof = { count: number; digest?: string };
export class DriveError extends Error {
    constructor(readonly code: string, message?: string) {
        super(message ?? code);
    }
}
export type OwnShare = {
    provider: Drive;
    url: string;
    shareId: string | null;
    extractionCode: string | null;
};
export interface CloudDrive {
    label: string;
    inspect(share: Share, folder: string): Promise<Proof>;
    save(share: Share, folder: string, expected?: Proof): Promise<void>;
    verify(folder: string, expected: Proof): Promise<boolean>;
    /** Cross-drive relay operations. Only native drives implement these. */
    prepareTarget?(folder: string): Promise<void>;
    download?(folder: string, destination: string): Promise<void>;
    upload?(folder: string, source: string): Promise<void>;
    remove?(folder: string): Promise<void>;
    /** Native cloud drives can create and verify shares for a saved folder. */
    createOwnShare?(folder: string, title: string): Promise<OwnShare>;
    verifyOwnShare?(share: OwnShare): Promise<void>;
}

export function digest(value: unknown) {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function parseShare(source: unknown, provider: Drive): Share | null {
    if (!source || typeof source !== 'object' || !('url' in source) || typeof source.url !== 'string') return null;
    const match = /^https?:\/\/pan\.(quark\.cn|baidu\.com)\/s\/([A-Za-z0-9_-]+)\/?(?:\?([^#\s]*))?$/.exec(source.url);
    if (!match || provider !== (match[1] === 'quark.cn' ? 'quark' : 'baidu')) return null;
    const key = match[2];
    const query = new URLSearchParams(match[3]);
    if ([...query.keys()].some(name => name !== 'pwd')) return null;
    const codes = new Set(query.getAll('pwd'));
    if ('extractionCode' in source && source.extractionCode != null) {
        if (typeof source.extractionCode !== 'string') return null;
        if (source.extractionCode.trim()) codes.add(source.extractionCode.trim());
    }
    const code = [...codes][0] ?? '';
    if (codes.size > 1 || (codes.size && !/^[a-zA-Z0-9]{3,16}$/.test(code))) return null;
    if (provider === 'baidu' ? !/^[a-zA-Z0-9]{4}$/.test(code) || !/^1[\w-]{1,22}$/.test(key) : !/^\w{1,31}$/.test(key)) return null;
    return { provider, key, code, url: `https://pan.${match[1]}/s/${key}` };
}

interface QuarkEntry { file_name: string; dir: boolean; size?: number }

export function manifest(entries: QuarkEntry[]): Proof {
    if (!entries.length) throw new Error('empty');
    const items = entries.map(entry => {
        if (!entry.file_name || typeof entry.dir !== 'boolean' || (!entry.dir && !Number.isSafeInteger(entry.size))) throw new Error('entry');
        return JSON.stringify([entry.file_name, entry.dir, entry.dir ? null : entry.size]);
    });
    return { count: items.length, digest: digest(items.sort()) };
}

export function quarkDrive(label: string, endpoint: string, token: string): CloudDrive {
    const base = new URL(endpoint);
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw new Error('Invalid QAS URL');
    const shareUrl = (share: Share) => share.url + (share.code ? `?pwd=${share.code}` : '');
    async function request(path: string, body?: object, folder?: string) {
        const url = new URL(path, base);
        url.searchParams.set('token', token);
        if (folder) url.searchParams.set('path', folder);
        const response = await fetch(url, { method: body ? 'POST' : 'GET', redirect: 'error',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
            signal: AbortSignal.timeout(path === '/run_script_now' ? 180_000 : 25_000) });
        if (!response.ok) throw new Error('qas');
        return response;
    }
    async function list(path: string, body?: object, folder?: string) {
        const result = await (await request(path, body, folder)).json() as { success: boolean; data?: { list: QuarkEntry[] } };
        if (!result.success || !Array.isArray(result.data?.list)) throw new Error('list');
        return result.data.list;
    }
    return {
        label,
        async inspect(share, folder) {
            const root = folder.slice(0, folder.lastIndexOf('/'));
            const existing = await list('/get_savepath_detail', undefined, root);
            if (existing.some(entry => entry.file_name === folder.slice(root.length + 1))) throw new Error('occupied');
            return manifest(await list('/get_share_detail', { shareurl: shareUrl(share) }));
        },
        async save(share, folder) {
            const response = await request('/run_script_now', { tasklist: [{ taskname: folder.split('/').at(-1),
                shareurl: shareUrl(share), savepath: folder, pattern: '', replace: '' }] });
            if (!response.headers.get('content-type')?.startsWith('text/event-stream') ||
                !(await response.text()).trimEnd().endsWith('data: [DONE]')) throw new Error('incomplete');
        },
        async verify(folder, expected) {
            const actual = manifest(await list('/get_savepath_detail', undefined, folder));
            return actual.digest === expected.digest;
        },
    };
}

const runFile = promisify(execFile);
export function baiduDrive(label: string, binary: string, config: string): CloudDrive {
    async function run(...args: string[]) {
        const { stdout } = await runFile(binary, args, { timeout: 45_000, windowsHide: true,
            env: { PATH: process.env.PATH, HOME: process.env.HOME, BAIDUPCS_GO_CONFIG_DIR: config } });
        return stdout.trim();
    }
    return {
        label,
        async inspect(_share, folder) {
            const created = await run('mkdir', folder);
            if (created !== `创建目录成功: ${folder}`) {
                const contents = await run('ls', folder);
                const totals = /文件总数:\s*(\d+),\s*目录总数:\s*(\d+)/.exec(contents);
                if (!contents.startsWith(`当前目录: ${folder}\n`) || !totals || Number(totals[1]) + Number(totals[2]) !== 0) throw new Error('mkdir');
            }
            await run('cd', folder);
            if (await run('pwd') !== folder) throw new Error('cwd');
            return { count: 1 };
        },
        async save(share) {
            const receipt = await run('transfer', share.url, share.code);
            if (!/^分享链接转存到网盘成功, 保存了.+到当前目录$/s.test(receipt)) throw new Error('receipt');
        },
        async verify(folder) {
            const listing = await run('ls', folder);
            const totals = /文件总数:\s*(\d+),\s*目录总数:\s*(\d+)/.exec(listing);
            return listing.startsWith(`当前目录: ${folder}\n`) && !!totals && Number(totals[1]) + Number(totals[2]) > 0;
        },
    };
}

export type Drives = Partial<Record<Drive, CloudDrive>>;
export function configuredDrives(env = process.env): Drives {
    const drives: Drives = {};
    const { CLOUD_SAVE_QAS_URL, CLOUD_SAVE_QAS_TOKEN, CLOUD_SAVE_QUARK_ACCOUNT,
        CLOUD_SAVE_PCS_BIN, CLOUD_SAVE_PCS_CONFIG, CLOUD_SAVE_BAIDU_ACCOUNT } = env;
    if (CLOUD_SAVE_QAS_URL && CLOUD_SAVE_QAS_TOKEN && CLOUD_SAVE_QUARK_ACCOUNT) {
        drives.quark = quarkDrive(CLOUD_SAVE_QUARK_ACCOUNT, CLOUD_SAVE_QAS_URL, CLOUD_SAVE_QAS_TOKEN);
    }
    if (CLOUD_SAVE_PCS_BIN && CLOUD_SAVE_PCS_CONFIG && CLOUD_SAVE_BAIDU_ACCOUNT && isAbsolute(CLOUD_SAVE_PCS_BIN) && isAbsolute(CLOUD_SAVE_PCS_CONFIG)) {
        drives.baidu = baiduDrive(CLOUD_SAVE_BAIDU_ACCOUNT, CLOUD_SAVE_PCS_BIN, CLOUD_SAVE_PCS_CONFIG);
    }
    return drives;
}
