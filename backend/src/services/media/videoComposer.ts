import { spawn } from 'node:child_process';
import { link, lstat, mkdtemp, open, realpath, rm, rmdir } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolveFfmpegExecutable, resolveFfprobeExecutable } from '../../utils/ffmpegPath.js';

const MAX_ADS = 10;
const MAX_DURATION_SECONDS = 24 * 60 * 60;
const MAX_DIMENSION = 8192;
const MAX_FPS = 120;
const MAX_OUTPUT_BYTES = 128 * 1024 * 1024;

export class VideoComposerError extends Error {
    constructor(readonly code: 'INVALID_MEDIA' | 'UNSAFE_PATH' | 'OUTPUT_EXISTS' | 'COMMAND_FAILED' | 'COMMAND_TIMEOUT' | 'CANCELLED' | 'OUTPUT_INVALID') {
        super(code);
        this.name = 'VideoComposerError';
    }
}

export interface VideoProbe {
    durationSeconds: number;
    width: number;
    height: number;
    frameRate: number;
    videoStreams: number;
    audioStreams: number;
}

export interface VideoAdSegment {
    durationSeconds: number;
    insertAtSeconds: number;
    hasAudio: boolean;
}

export interface VideoPreviewSegment {
    kind: 'CONTENT' | 'AD';
    sourceIndex: number;
    startSeconds: number;
    durationSeconds: number;
}

export interface VideoPreviewPlan {
    segments: VideoPreviewSegment[];
    sourceDurationSeconds: number;
    expectedDurationSeconds: number;
}

function finiteRange(value: number, min: number, max: number): boolean {
    return Number.isFinite(value) && value >= min && value <= max;
}

function validateProbe(probe: VideoProbe): VideoProbe {
    if (!probe || !finiteRange(probe.durationSeconds, 0.01, MAX_DURATION_SECONDS)
        || !Number.isSafeInteger(probe.width) || !finiteRange(probe.width, 2, MAX_DIMENSION)
        || !Number.isSafeInteger(probe.height) || !finiteRange(probe.height, 2, MAX_DIMENSION)
        || probe.width % 2 !== 0 || probe.height % 2 !== 0
        || !finiteRange(probe.frameRate, 1, MAX_FPS)
        || !Number.isSafeInteger(probe.videoStreams) || probe.videoStreams < 1 || probe.videoStreams > 8
        || !Number.isSafeInteger(probe.audioStreams) || probe.audioStreams < 0 || probe.audioStreams > 16) {
        throw new VideoComposerError('INVALID_MEDIA');
    }
    return probe;
}

function parseFrameRate(value: unknown): number {
    if (typeof value !== 'string' || value.length > 32) return 0;
    const match = value.match(/^([0-9]+)(?:\/([0-9]+))?$/);
    if (!match) return 0;
    const numerator = Number(match[1]);
    const denominator = Number(match[2] || 1);
    return denominator > 0 ? numerator / denominator : 0;
}

export function parseVideoProbe(json: string): VideoProbe {
    if (json.length > MAX_OUTPUT_BYTES) throw new VideoComposerError('INVALID_MEDIA');
    try {
        const data = JSON.parse(json) as {
            streams?: Array<{ codec_type?: unknown; width?: unknown; height?: unknown; avg_frame_rate?: unknown; r_frame_rate?: unknown; duration?: unknown }>;
            format?: { duration?: unknown };
        };
        const streams = Array.isArray(data.streams) ? data.streams : [];
        const videos = streams.filter(stream => stream.codec_type === 'video');
        const audios = streams.filter(stream => stream.codec_type === 'audio');
        const video = videos[0];
        if (!video) throw new VideoComposerError('INVALID_MEDIA');
        const streamDurations = streams.map(stream => Number(stream.duration)).filter(value => finiteRange(value, 0.01, MAX_DURATION_SECONDS));
        const formatDuration = Number(data.format?.duration);
        const durationSeconds = finiteRange(formatDuration, 0.01, MAX_DURATION_SECONDS)
            ? formatDuration : streamDurations.length ? Math.max(...streamDurations) : 0;
        return validateProbe({
            durationSeconds,
            width: Number(video.width),
            height: Number(video.height),
            frameRate: parseFrameRate(video.avg_frame_rate) || parseFrameRate(video.r_frame_rate),
            videoStreams: videos.length,
            audioStreams: audios.length,
        });
    } catch (error) {
        if (error instanceof VideoComposerError) throw error;
        throw new VideoComposerError('INVALID_MEDIA');
    }
}

export function createVideoPreviewPlan(input: { sourceDurationSeconds: number; ads: readonly VideoAdSegment[] }): VideoPreviewPlan {
    if (!finiteRange(input.sourceDurationSeconds, 0.01, MAX_DURATION_SECONDS)
        || !Array.isArray(input.ads) || input.ads.length === 0 || input.ads.length > MAX_ADS) {
        throw new VideoComposerError('INVALID_MEDIA');
    }
    let cursor = 0;
    let totalDuration = input.sourceDurationSeconds;
    const segments: VideoPreviewSegment[] = [];
    for (const [index, ad] of input.ads.entries()) {
        if (!finiteRange(ad.durationSeconds, 0.01, 600) || !finiteRange(ad.insertAtSeconds, 0, input.sourceDurationSeconds)
            || typeof ad.hasAudio !== 'boolean' || ad.insertAtSeconds <= cursor
            || ad.insertAtSeconds >= input.sourceDurationSeconds) {
            throw new VideoComposerError('INVALID_MEDIA');
        }
        const contentDuration = ad.insertAtSeconds - cursor;
        if (contentDuration > 0) segments.push({ kind: 'CONTENT', sourceIndex: 0, startSeconds: cursor, durationSeconds: contentDuration });
        segments.push({ kind: 'AD', sourceIndex: index + 1, startSeconds: 0, durationSeconds: ad.durationSeconds });
        cursor = ad.insertAtSeconds;
        totalDuration += ad.durationSeconds;
    }
    const tail = input.sourceDurationSeconds - cursor;
    if (tail > 0) segments.push({ kind: 'CONTENT', sourceIndex: 0, startSeconds: cursor, durationSeconds: tail });
    if (segments.length > MAX_ADS * 2 + 1 || !finiteRange(totalDuration, 0.01, MAX_DURATION_SECONDS)) {
        throw new VideoComposerError('INVALID_MEDIA');
    }
    return { segments, sourceDurationSeconds: input.sourceDurationSeconds, expectedDurationSeconds: totalDuration };
}

function seconds(value: number): string {
    return value.toFixed(3).replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
}

export function buildVideoComposerArgs(input: {
    sourcePath: string;
    ads: ReadonlyArray<VideoAdSegment & { path: string }>;
    sourceProbe: VideoProbe;
    adProbes: readonly VideoProbe[];
    outputPath: string;
}): string[] {
    const sourceProbe = validateProbe(input.sourceProbe);
    if (input.ads.length === 0 || input.ads.length > MAX_ADS || input.adProbes.length !== input.ads.length
        || !isAbsolute(input.sourcePath) || !isAbsolute(input.outputPath)) {
        throw new VideoComposerError('INVALID_MEDIA');
    }
    const probes = input.adProbes.map(validateProbe);
    const plan = createVideoPreviewPlan({
        sourceDurationSeconds: sourceProbe.durationSeconds,
        ads: input.ads,
    });
    input.ads.forEach((ad, index) => {
        if (!isAbsolute(ad.path) || ad.durationSeconds > probes[index].durationSeconds) throw new VideoComposerError('INVALID_MEDIA');
    });
    const filters: string[] = [];
    const concatLabels: string[] = [];
    let adIndex = 0;
    for (const [segmentIndex, segment] of plan.segments.entries()) {
        const inputIndex = segment.kind === 'CONTENT' ? 0 : segment.sourceIndex;
        const hasAudio = segment.kind === 'CONTENT' ? sourceProbe.audioStreams > 0 : input.ads[adIndex].hasAudio;
        const videoLabel = `v${segmentIndex}`;
        const audioLabel = `a${segmentIndex}`;
        const trim = `start=${seconds(segment.startSeconds)}:duration=${seconds(segment.durationSeconds)}`;
        filters.push(`[${inputIndex}:v:0]trim=${trim},setpts=PTS-STARTPTS,scale=${sourceProbe.width}:${sourceProbe.height}:force_original_aspect_ratio=decrease,pad=${sourceProbe.width}:${sourceProbe.height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${seconds(sourceProbe.frameRate)},format=yuv420p[${videoLabel}]`);
        if (hasAudio) {
            filters.push(`[${inputIndex}:a:0]atrim=${trim},asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[${audioLabel}]`);
        } else {
            filters.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${seconds(segment.durationSeconds)},asetpts=PTS-STARTPTS[${audioLabel}]`);
        }
        concatLabels.push(`[${videoLabel}][${audioLabel}]`);
        if (segment.kind === 'AD') adIndex += 1;
    }
    filters.push(`${concatLabels.join('')}concat=n=${plan.segments.length}:v=1:a=1[outv][outa]`);
    return [
        '-hide_banner', '-nostdin', '-loglevel', 'error', '-n', '-i', input.sourcePath,
        ...input.ads.flatMap(ad => ['-i', ad.path]),
        '-filter_complex', filters.join(';'), '-map', '[outv]', '-map', '[outa]',
        '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-f', 'mp4', input.outputPath,
    ];
}

interface CommandResult {
    exitCode: number;
    stdout: string;
    stderr: string;
}

export interface VideoCommandRunner {
    run(input: { executable: string; args: readonly string[]; cwd: string; signal?: AbortSignal; timeoutMs: number }): Promise<CommandResult>;
}

const runner: VideoCommandRunner = {
    run({ executable, args, cwd, signal, timeoutMs }) {
        return new Promise((resolvePromise, rejectPromise) => {
            if (signal?.aborted) return rejectPromise(new VideoComposerError('CANCELLED'));
            const env: NodeJS.ProcessEnv = {};
            for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP']) {
                if (process.env[key]) env[key] = process.env[key];
            }
            const child = spawn(executable, [...args], { cwd, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
            let stdout = '';
            let stderr = '';
            let settled = false;
            let timedOut = false;
            let overflow = false;
            let forceTimer: NodeJS.Timeout | undefined;
            const kill = () => {
                if (forceTimer || child.exitCode != null || child.signalCode != null) return;
                child.kill('SIGTERM');
                forceTimer = setTimeout(() => child.kill('SIGKILL'), 1000);
                forceTimer.unref();
            };
            const abort = () => kill();
            signal?.addEventListener('abort', abort, { once: true });
            const timeout = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
            timeout.unref();
            const collect = (current: string, chunk: Buffer, max: number) => {
                if (Buffer.byteLength(current) + chunk.byteLength > max) {
                    overflow = true;
                    kill();
                    return current;
                }
                return current + chunk.toString('utf8');
            };
            child.stdout.on('data', (chunk: Buffer) => { stdout = collect(stdout, chunk, MAX_OUTPUT_BYTES); });
            child.stderr.on('data', (chunk: Buffer) => { stderr = collect(stderr, chunk, 64 * 1024); });
            child.once('error', () => {
                if (settled) return;
                settled = true;
                clearTimeout(timeout);
                if (forceTimer) clearTimeout(forceTimer);
                signal?.removeEventListener('abort', abort);
                rejectPromise(new VideoComposerError('COMMAND_FAILED'));
            });
            child.once('close', (code: number | null) => {
                if (settled) return;
                settled = true;
                clearTimeout(timeout);
                if (forceTimer) clearTimeout(forceTimer);
                signal?.removeEventListener('abort', abort);
                if (signal?.aborted) return rejectPromise(new VideoComposerError('CANCELLED'));
                if (timedOut) return rejectPromise(new VideoComposerError('COMMAND_TIMEOUT'));
                if (overflow || code !== 0) return rejectPromise(new VideoComposerError('COMMAND_FAILED'));
                resolvePromise({ exitCode: code ?? 1, stdout, stderr });
            });
        });
    },
};

export async function probeVideo(path: string, options: {
    executable?: string;
    cwd: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    commandRunner?: VideoCommandRunner;
}): Promise<VideoProbe> {
    if (!isAbsolute(path)) throw new VideoComposerError('UNSAFE_PATH');
    const result = await (options.commandRunner || runner).run({
        executable: options.executable || resolveFfprobeExecutable(),
        args: ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', path],
        cwd: options.cwd,
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? 30_000,
    });
    if (options.signal?.aborted) throw new VideoComposerError('CANCELLED');
    if (result.exitCode !== 0) throw new VideoComposerError('COMMAND_FAILED');
    return parseVideoProbe(result.stdout);
}

function within(root: string, path: string): boolean {
    const pathRelative = relative(root, path);
    return pathRelative === '' || (!pathRelative.startsWith(`..${sep}`) && pathRelative !== '..' && !isAbsolute(pathRelative));
}

async function checkedFile(workspace: string, path: string): Promise<string> {
    if (!isAbsolute(path)) throw new VideoComposerError('UNSAFE_PATH');
    let file: string;
    try { file = await realpath(path); }
    catch { throw new VideoComposerError('UNSAFE_PATH'); }
    if (!within(workspace, file)) throw new VideoComposerError('UNSAFE_PATH');
    try {
        if (!(await lstat(file)).isFile()) throw new VideoComposerError('UNSAFE_PATH');
    } catch (error) {
        if (error instanceof VideoComposerError) throw error;
        throw new VideoComposerError('UNSAFE_PATH');
    }
    return file;
}

export async function composeVideo(input: {
    workspaceDirectory: string;
    sourcePath: string;
    ads: ReadonlyArray<{ path: string; insertAtSeconds: number }>;
    outputDirectory: string;
    taskId: string;
    signal?: AbortSignal;
    timeoutMs?: number;
}, options: {
    ffmpegExecutable?: string;
    ffprobeExecutable?: string;
    commandRunner?: VideoCommandRunner;
} = {}): Promise<{ outputPath: string; probe: VideoProbe }> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.taskId)
        || input.ads.length === 0 || input.ads.length > MAX_ADS) throw new VideoComposerError('INVALID_MEDIA');
    if (input.signal?.aborted) throw new VideoComposerError('CANCELLED');
    const root = await realpath(input.workspaceDirectory).catch(() => { throw new VideoComposerError('UNSAFE_PATH'); });
    const outputDirectory = await realpath(input.outputDirectory).catch(() => { throw new VideoComposerError('UNSAFE_PATH'); });
    if (!within(root, outputDirectory)) throw new VideoComposerError('UNSAFE_PATH');
    const sourcePath = await checkedFile(root, input.sourcePath);
    const ads = await Promise.all(input.ads.map(async ad => ({ ...ad, path: await checkedFile(root, ad.path) })));
    if (new Set([sourcePath, ...ads.map(ad => ad.path)]).size !== ads.length + 1) throw new VideoComposerError('INVALID_MEDIA');
    const outputPath = resolve(outputDirectory, `${input.taskId}.mp4`);
    if (!within(root, outputPath) || [sourcePath, ...ads.map(ad => ad.path)].includes(outputPath)) throw new VideoComposerError('UNSAFE_PATH');
    const lockPath = `${outputPath}.lock`;
    let lockHandle;
    try {
        lockHandle = await open(lockPath, 'wx', 0o600);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new VideoComposerError('OUTPUT_EXISTS');
        throw new VideoComposerError('UNSAFE_PATH');
    }
    let stagingDirectory: string | undefined;
    const commandRunner = options.commandRunner || runner;
    try {
        const existing = await lstat(outputPath).catch(error => {
            if (error.code !== 'ENOENT') throw new VideoComposerError('UNSAFE_PATH');
            return null;
        });
        if (existing) throw new VideoComposerError('OUTPUT_EXISTS');
        const sourceProbe = await probeVideo(sourcePath, { cwd: root, signal: input.signal, timeoutMs: input.timeoutMs, executable: options.ffprobeExecutable, commandRunner });
        const adsWithProbe = await Promise.all(ads.map(async ad => ({
            ...ad,
            probe: await probeVideo(ad.path, { cwd: root, signal: input.signal, timeoutMs: input.timeoutMs, executable: options.ffprobeExecutable, commandRunner }),
        })));
        stagingDirectory = await mkdtemp(`${outputPath}.staging-`);
        const stagedPath = resolve(stagingDirectory, 'encoded.mp4');
        const args = buildVideoComposerArgs({
            sourcePath,
            ads: adsWithProbe.map(ad => ({ path: ad.path, insertAtSeconds: ad.insertAtSeconds, durationSeconds: ad.probe.durationSeconds, hasAudio: ad.probe.audioStreams > 0 })),
            sourceProbe,
            adProbes: adsWithProbe.map(ad => ad.probe),
            outputPath: stagedPath,
        });
        const encoded = await commandRunner.run({ executable: options.ffmpegExecutable || resolveFfmpegExecutable(), args, cwd: root, signal: input.signal, timeoutMs: input.timeoutMs ?? 3_600_000 });
        if (input.signal?.aborted) throw new VideoComposerError('CANCELLED');
        if (encoded.exitCode !== 0) throw new VideoComposerError('COMMAND_FAILED');
        const outputInfo = await lstat(stagedPath).catch(() => null);
        if (!outputInfo?.isFile() || outputInfo.size === 0) throw new VideoComposerError('OUTPUT_INVALID');
        const outputProbe = await probeVideo(stagedPath, { cwd: root, signal: input.signal, timeoutMs: input.timeoutMs, executable: options.ffprobeExecutable, commandRunner });
        const expectedDuration = sourceProbe.durationSeconds + adsWithProbe.reduce((sum, ad) => sum + ad.probe.durationSeconds, 0);
        if (outputProbe.videoStreams < 1 || outputProbe.audioStreams < 1
            || outputProbe.width !== sourceProbe.width || outputProbe.height !== sourceProbe.height
            || Math.abs(outputProbe.durationSeconds - expectedDuration) > 1) {
            throw new VideoComposerError('OUTPUT_INVALID');
        }
        if (input.signal?.aborted) throw new VideoComposerError('CANCELLED');
        await link(stagedPath, outputPath).catch(error => {
            if (error.code === 'EEXIST') throw new VideoComposerError('OUTPUT_EXISTS');
            throw error;
        });
        return { outputPath, probe: outputProbe };
    } catch (error) {
        if (input.signal?.aborted) throw new VideoComposerError('CANCELLED');
        if (error instanceof VideoComposerError) throw error;
        throw new VideoComposerError('COMMAND_FAILED');
    } finally {
        if (stagingDirectory) {
            await rm(resolve(stagingDirectory, 'encoded.mp4'), { force: true }).catch(() => undefined);
            await rmdir(stagingDirectory).catch(() => undefined);
        }
        await lockHandle.close().catch(() => undefined);
        await rm(lockPath, { force: true }).catch(() => undefined);
    }
}

export function uniqueVideoOutputPath(outputDirectory: string, taskId: string = randomUUID()): string {
    if (!isAbsolute(outputDirectory) || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(taskId)) {
        throw new VideoComposerError('UNSAFE_PATH');
    }
    return resolve(outputDirectory, `${taskId}.mp4`);
}
