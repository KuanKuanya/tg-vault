import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { link, mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import type { Pool } from 'pg';
import { composeVideo, parseVideoProbe, type VideoCommandRunner, VideoComposerError } from '../media/videoComposer.js';
import { readLocalFile } from './localAssetImportFile.js';
import { buildManifest, hashStream } from './manifestService.js';
import { resolveVideoLimits, resolveVideoScopeForCandidate, VideoBrandingError, type VideoSnapshot } from './videoBranding.js';
import type { VideoBrandingLimits } from './videoBrandingLimits.js';

const execute = promisify(execFile);
const localMp4 = ['-protocol_whitelist', 'file', '-f', 'mov'];

/**
 * 受限执行器：按生效配额限制输出体积与各段时长。
 *
 * 之前的时长上限（正片 120 秒 / 广告 30 秒 / 成片 151 秒）与 `-fs` 字节上限都写死在这里，
 * 现在改为由调用方按生效配额构造。
 */
export function createLimitedRunner(limits: VideoBrandingLimits): VideoCommandRunner {
    return {
        async run({ executable, args, cwd, signal, timeoutMs }) {
            const isProbe = executable === 'ffprobe';
            const command = isProbe ? [...localMp4, ...args] : [
                ...args.slice(0, -1).flatMap(arg => arg === '-i' ? [...localMp4, '-threads', '2', arg] : [arg]),
                '-threads', '2', '-fs', String(limits.maxVideoBytes), args.at(-1)!,
            ];
            const { stdout, stderr } = await execute(executable, command, {
                cwd, signal, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 512 * 1024, windowsHide: true,
                env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
            });
            if (isProbe) {
                const probe = parseVideoProbe(stdout);
                const name = basename(args.at(-1)!);
                const maxDuration = name === 'source.mp4'
                    ? limits.maxSourceDurationSeconds
                    : name === 'ad.mp4'
                        ? limits.maxAdDurationSeconds
                        : limits.maxOutputDurationSeconds;
                if (probe.durationSeconds > maxDuration || probe.frameRate > 60 || probe.width * probe.height > 1920 * 1080) {
                    throw new VideoComposerError('INVALID_MEDIA');
                }
            }
            return { stdout, stderr, exitCode: 0 };
        },
    };
}

export interface VideoOptions {
    uploadDir?: string;
    signal?: AbortSignal;
    commandRunner?: VideoCommandRunner;
}

export async function renderVideo(db: Pool, snapshot: VideoSnapshot, token: string, signal: AbortSignal, options: VideoOptions) {
    const root = resolve(options.uploadDir ?? (process.env.UPLOAD_DIR || './data/uploads'));
    const limits = await resolveVideoLimits(db, await resolveVideoScopeForCandidate(db, snapshot.candidateId));
    const workspace = await mkdtemp(join(await realpath(root), '.video-branding-'));
    async function stage(asset: VideoSnapshot['source'], name: string) {
        const path = join(workspace, name);
        const hash = createHash('sha256');
        let remaining = asset.sizeBytes;
        async function* checkedInput() {
            for await (const chunk of readLocalFile(asset.fileId, 0, signal, db, { uploadDir: root })) {
                remaining -= chunk.byteLength;
                if (remaining < 0) throw new VideoBrandingError(409, 'VIDEO_INPUT_CHANGED');
                hash.update(chunk);
                yield chunk;
            }
            if (remaining !== 0 || hash.digest('hex') !== asset.sha256) throw new VideoBrandingError(409, 'VIDEO_INPUT_CHANGED');
        }
        await pipeline(checkedInput(), createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal });
        return path;
    }
    try {
        const sourcePath = await stage(snapshot.source, 'source.mp4');
        const adPath = await stage(snapshot.ad, 'ad.mp4');
        const { outputPath, probe } = await composeVideo({
            workspaceDirectory: workspace, outputDirectory: workspace, sourcePath, taskId: token,
            ads: [{ path: adPath, insertAtSeconds: snapshot.insertAtSeconds }], signal, timeoutMs: 60_000,
        }, { commandRunner: options.commandRunner ?? createLimitedRunner(limits) });
        if ((await stat(outputPath)).size >= limits.maxVideoBytes) throw new VideoBrandingError(413, 'VIDEO_TOO_LARGE');
        const digest = await hashStream(createReadStream(outputPath, { signal }), signal);
        const manifest = buildManifest([{ ...digest, role: 'FILE', relativePath: snapshot.source.relativePath }]);
        const storedName = `${token}.mp4`;
        const path = join(root, storedName);
        signal.throwIfAborted();
        await link(outputPath, path);
        return { path, storedName, name: basename(snapshot.source.relativePath), probe, manifest, ...digest };
    } finally {
        await rm(workspace, { recursive: true, force: true }).catch(() => console.error('视频任务临时文件清理失败'));
    }
}
