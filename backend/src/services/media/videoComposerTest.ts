import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
    buildVideoComposerArgs, composeVideo, createVideoPreviewPlan, parseVideoProbe, uniqueVideoOutputPath,
    VideoComposerError, type VideoCommandRunner, type VideoProbe,
} from './videoComposer.js';

const sourceProbe: VideoProbe = { durationSeconds: 120, width: 1920, height: 1080, frameRate: 30, videoStreams: 1, audioStreams: 1 };
const adProbe: VideoProbe = { durationSeconds: 5, width: 1280, height: 720, frameRate: 25, videoStreams: 1, audioStreams: 0 };

test('preview plan preserves source order and bounds inserted duration and segment count', () => {
    const plan = createVideoPreviewPlan({ sourceDurationSeconds: 120, ads: [
        { durationSeconds: 5, insertAtSeconds: 20, hasAudio: false },
        { durationSeconds: 7, insertAtSeconds: 80, hasAudio: true },
    ] });
    assert.deepEqual(plan.segments.map(segment => [segment.kind, segment.startSeconds, segment.durationSeconds]), [
        ['CONTENT', 0, 20], ['AD', 0, 5], ['CONTENT', 20, 60], ['AD', 0, 7], ['CONTENT', 80, 40],
    ]);
    assert.equal(plan.expectedDurationSeconds, 132);
    for (const input of [
        { sourceDurationSeconds: 0, ads: [{ durationSeconds: 1, insertAtSeconds: 0, hasAudio: false }] },
        { sourceDurationSeconds: 10, ads: [{ durationSeconds: 1, insertAtSeconds: 0, hasAudio: false }] },
        { sourceDurationSeconds: 10, ads: [{ durationSeconds: 1, insertAtSeconds: 5, hasAudio: false }, { durationSeconds: 1, insertAtSeconds: 5, hasAudio: false }] },
        { sourceDurationSeconds: 100, ads: Array.from({ length: 11 }, (_, index) => ({ durationSeconds: 1, insertAtSeconds: index * 5 + 1, hasAudio: false })) },
    ]) assert.throws(() => createVideoPreviewPlan(input), { code: 'INVALID_MEDIA' });
});

test('FFmpeg arguments are positional, normalize tracks and never enable overwrite or shell execution', () => {
    const sourcePath = resolve(tmpdir(), 'safe dir', 'source; echo nope.mp4');
    const adPath = resolve(tmpdir(), 'safe dir', 'ad one.mp4');
    const outputPath = resolve(tmpdir(), 'safe dir', 'generated.mp4');
    const args = buildVideoComposerArgs({
        sourcePath,
        ads: [{ path: adPath, insertAtSeconds: 30, durationSeconds: 5, hasAudio: false }],
        sourceProbe,
        adProbes: [adProbe],
        outputPath,
    });
    assert.equal(args[0], '-hide_banner');
    assert.ok(args.includes('-n'));
    assert.ok(!args.includes('-y'));
    assert.deepEqual(args.slice(args.indexOf('-i'), args.indexOf('-filter_complex')), [
        '-i', sourcePath, '-i', adPath,
    ]);
    assert.ok(args.includes('libx264'));
    assert.ok(args.includes('aac'));
    assert.ok(String(args[args.indexOf('-filter_complex') + 1]).includes('anullsrc'));
    assert.ok(String(args[args.indexOf('-filter_complex') + 1]).includes('concat=n=3:v=1:a=1'));
    assert.equal(args.at(-1), outputPath);
    assert.throws(() => buildVideoComposerArgs({
        sourcePath: '-protocol_whitelist=file', outputPath: '/out.mp4', ads: [], sourceProbe, adProbes: [],
    }), { code: 'INVALID_MEDIA' });
});

test('ffprobe JSON rejects missing streams, malformed rates and unreasonable media metadata', () => {
    const valid = JSON.stringify({
        streams: [{ codec_type: 'video', width: 1920, height: 1080, avg_frame_rate: '30000/1001', duration: '20' },
            { codec_type: 'audio' }], format: { duration: '20.0' },
    });
    assert.deepEqual(parseVideoProbe(valid), {
        durationSeconds: 20, width: 1920, height: 1080, frameRate: 30000 / 1001, videoStreams: 1, audioStreams: 1,
    });
    for (const json of ['{}', JSON.stringify({ streams: [{ codec_type: 'video', width: 1919, height: 1080, avg_frame_rate: '30/1' }], format: { duration: '1' } }),
        JSON.stringify({ streams: [{ codec_type: 'video', width: 1920, height: 1080, avg_frame_rate: '999/1' }], format: { duration: '1' } }), '{']) {
        assert.throws(() => parseVideoProbe(json), { code: 'INVALID_MEDIA' });
    }
});

test('unique output paths require a UUID task and resolve only under the requested directory', () => {
    const taskId = 'f8eefad6-a4f6-40e2-a9ca-8650aa5a1630';
    assert.equal(uniqueVideoOutputPath('/work/out', taskId), resolve('/work/out', `${taskId}.mp4`));
    assert.throws(() => uniqueVideoOutputPath('/work/out', '../../source'), { code: 'UNSAFE_PATH' });
});

test('composition probes inputs, reserves a unique output, and validates encoded tracks and duration', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'video-composer-'));
    const inputs = join(workspace, 'inputs');
    const output = join(workspace, 'output');
    await mkdir(inputs);
    await mkdir(output);
    const sourcePath = join(inputs, 'source.mp4');
    const adPath = join(inputs, 'ad.mp4');
    await writeFile(sourcePath, 'source');
    await writeFile(adPath, 'ad');
    const taskId = '4a4b02f8-4be0-48df-9a10-a133a7e7211b';
    const probes: VideoProbe[] = [sourceProbe, adProbe, { ...sourceProbe, durationSeconds: 125, audioStreams: 1 }];
    const calls: Array<{ executable: string; args: readonly string[]; cwd: string }> = [];
    const commandRunner: VideoCommandRunner = {
        async run(input) {
            calls.push(input);
            if (input.executable === 'ffprobe-test') {
                const probe = probes.shift();
                if (!probe) throw new Error('unexpected probe');
                return { exitCode: 0, stderr: '', stdout: JSON.stringify({
                    streams: [{ codec_type: 'video', width: probe.width, height: probe.height, avg_frame_rate: `${probe.frameRate}/1`, duration: String(probe.durationSeconds) },
                        ...(probe.audioStreams ? [{ codec_type: 'audio' }] : [])],
                    format: { duration: String(probe.durationSeconds) },
                }) };
            }
            await writeFile(String(input.args.at(-1)), 'encoded output');
            return { exitCode: 0, stdout: '', stderr: '' };
        },
    };
    try {
        const result = await composeVideo({
            workspaceDirectory: workspace, sourcePath, ads: [{ path: adPath, insertAtSeconds: 30 }],
            outputDirectory: output, taskId, timeoutMs: 20_000,
        }, { ffmpegExecutable: 'ffmpeg-test', ffprobeExecutable: 'ffprobe-test', commandRunner });
        assert.equal(result.outputPath, join(output, `${taskId}.mp4`));
        assert.equal((await readFile(result.outputPath, 'utf8')), 'encoded output');
        assert.equal(calls.filter(call => call.executable === 'ffprobe-test').length, 3);
        assert.ok(calls.every(call => call.cwd === workspace));
        assert.notEqual(calls[2].args.at(-1), result.outputPath);
        assert.equal(calls[2].args.at(-1), calls[3].args.at(-1));
        assert.deepEqual(await readdir(output), [`${taskId}.mp4`]);
        await assert.rejects(composeVideo({
            workspaceDirectory: workspace, sourcePath, ads: [{ path: adPath, insertAtSeconds: 30 }], outputDirectory: output,
            taskId,
        }, { ffprobeExecutable: 'ffprobe-test', commandRunner }), { code: 'OUTPUT_EXISTS' });
        assert.equal(await readFile(result.outputPath, 'utf8'), 'encoded output');
    } finally {
        await rm(workspace, { recursive: true, force: true });
    }
});

test('composition rejects paths outside the worker workspace and removes unverified output', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'video-composer-'));
    const outside = await mkdtemp(join(tmpdir(), 'video-external-'));
    const output = join(workspace, 'output');
    const input = join(workspace, 'input.mp4');
    const ad = join(workspace, 'ad.mp4');
    await mkdir(output);
    await writeFile(input, 'source');
    await writeFile(ad, 'ad');
    const taskId = '767774bf-5996-4145-9c53-c7938ecfd5b3';
    const badOutput: VideoCommandRunner = { async run({ executable, args }) {
        if (executable === 'probe') return { exitCode: 0, stdout: JSON.stringify({
            streams: [{ codec_type: 'video', width: 1920, height: 1080, avg_frame_rate: '30/1', duration: '120' }], format: { duration: '120' },
        }), stderr: '' };
        await writeFile(String(args.at(-1)), 'not media');
        return { exitCode: 0, stdout: '', stderr: '' };
    } };
    try {
        await assert.rejects(composeVideo({
            workspaceDirectory: workspace, sourcePath: join(outside, 'missing'), ads: [{ path: ad, insertAtSeconds: 30 }],
            outputDirectory: output, taskId,
        }), { code: 'UNSAFE_PATH' });
        await assert.rejects(composeVideo({
            workspaceDirectory: workspace, sourcePath: input, ads: [{ path: ad, insertAtSeconds: 30 }],
            outputDirectory: output, taskId,
        }, { ffprobeExecutable: 'probe', commandRunner: badOutput }), { code: 'OUTPUT_INVALID' });
        await assert.rejects(readFile(join(output, `${taskId}.mp4`)), { code: 'ENOENT' });
        assert.deepEqual(await readdir(output), []);
    } finally {
        await rm(workspace, { recursive: true, force: true });
        await rm(outside, { recursive: true, force: true });
    }
});

test('failed and cancelled encodes remove only their own partial files and release the task lock', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'video-interrupted-'));
    try {
        const outputDirectory = join(workspace, 'output');
        const sourcePath = join(workspace, 'source.mp4');
        const adPath = join(workspace, 'ad.mp4');
        await mkdir(outputDirectory);
        await writeFile(sourcePath, 'source');
        await writeFile(adPath, 'ad');
        const taskId = 'f8eefad6-a4f6-40e2-a9ca-8650aa5a1630';
        const finalPath = join(outputDirectory, `${taskId}.mp4`);
        const input = { workspaceDirectory: workspace, sourcePath, ads: [{ path: adPath, insertAtSeconds: 1 }], outputDirectory, taskId };
        for (const code of ['COMMAND_FAILED', 'COMMAND_TIMEOUT', 'CANCELLED', 'OUTPUT_EXISTS'] as const) {
            const controller = new AbortController();
            const commandRunner: VideoCommandRunner = { async run({ executable, args }) {
                const path = String(args.at(-1));
                if (executable === 'ffprobe') {
                    const duration = path === sourcePath ? 2 : path === adPath ? 1 : 3;
                    return { exitCode: 0, stderr: '', stdout: JSON.stringify({
                        streams: [{ codec_type: 'video', width: 320, height: 180, avg_frame_rate: '25/1' }, { codec_type: 'audio' }],
                        format: { duration },
                    }) };
                }
                await writeFile(path, 'unfinished');
                await assert.rejects(composeVideo(input, { commandRunner }), { code: 'OUTPUT_EXISTS' });
                await assert.rejects(readFile(finalPath), { code: 'ENOENT' });
                if (code === 'COMMAND_TIMEOUT') throw new VideoComposerError(code);
                if (code === 'CANCELLED') controller.abort();
                if (code === 'OUTPUT_EXISTS') await writeFile(finalPath, 'another writer', { flag: 'wx' });
                return { exitCode: code === 'COMMAND_FAILED' ? 1 : 0, stdout: '', stderr: '' };
            } };
            await assert.rejects(composeVideo({ ...input, signal: controller.signal }, { commandRunner }), { code });
            assert.deepEqual(await readdir(outputDirectory), code === 'OUTPUT_EXISTS' ? [`${taskId}.mp4`] : []);
        }
        assert.equal(await readFile(finalPath, 'utf8'), 'another writer');
        assert.equal(await readFile(sourcePath, 'utf8'), 'source');
        assert.equal(await readFile(adPath, 'utf8'), 'ad');
    } finally {
        await rm(workspace, { recursive: true, force: true });
    }
});
