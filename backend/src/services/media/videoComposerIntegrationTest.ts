import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { composeVideo, probeVideo } from './videoComposer.js';

const execute = promisify(execFile);

async function ffmpeg(args: string[]) {
    const result = await execute('ffmpeg', ['-nostdin', '-loglevel', 'error', '-n', ...args], {
        timeout: 30_000, windowsHide: true, encoding: 'buffer',
    });
    return result.stdout;
}

test('real FFmpeg inserts a silent clip between two source segments and preserves audio and dimensions', async () => {
    const workspace = await realpath(await mkdtemp(join(tmpdir(), 'video-integration-')));
    try {
        const sourcePath = join(workspace, 'blue source.mp4');
        const adPath = join(workspace, 'red ad.mp4');
        const outputDirectory = join(workspace, 'result');
        await mkdir(outputDirectory);
        await ffmpeg(['-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=24:d=2', '-f', 'lavfi', '-i',
            'sine=frequency=440:sample_rate=48000:duration=2', '-c:v', 'libx264', '-c:a', 'aac', sourcePath]);
        await ffmpeg(['-f', 'lavfi', '-i', 'color=c=red:s=160x120:r=20:d=1', '-c:v', 'libx264', '-an', adPath]);
        const taskId = randomUUID();
        const { outputPath, probe } = await composeVideo({ workspaceDirectory: workspace, sourcePath,
            ads: [{ path: adPath, insertAtSeconds: 1 }], outputDirectory, taskId, timeoutMs: 30_000 });
        assert.deepEqual(await readdir(outputDirectory), [`${taskId}.mp4`]);
        assert.deepEqual(await probeVideo(outputPath, { cwd: workspace }), probe);
        assert.deepEqual([probe.width, probe.height, probe.videoStreams, probe.audioStreams], [320, 180, 1, 1]);
        assert.ok(Math.abs(probe.durationSeconds - 3) < 0.15);
        for (const [timestamp, expectedChannel] of [[0.5, 2], [1.5, 0], [2.5, 2]]) {
            const frame = await ffmpeg(['-ss', String(timestamp), '-i', outputPath, '-frames:v', '1', '-vf', 'crop=2:2',
                '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1']);
            assert.equal(frame.length, 12);
            assert.ok(frame[expectedChannel] > 200 && frame[2 - expectedChannel] < 50, `Unexpected center pixel at ${timestamp}s`);
        }
    } finally {
        await rm(workspace, { recursive: true, force: true });
    }
});
