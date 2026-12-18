import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveFfmpegExecutable, resolveFfprobeExecutable, resolveMediaToolPaths } from './ffmpegPath.js';

/**
 * M7-S6 FFmpeg 定位统一（总方案 §15.1 M7 视频处理）。
 *
 * 覆盖：
 * - 未设置环境变量时回落默认命令名；
 * - 设置环境变量时按其取值；
 * - 空白字符串视为未设置；
 * - 一次取全两个工具路径。
 */
test('FFMPEG_PATH 未设置时回落 ffmpeg', () => {
    assert.equal(resolveFfmpegExecutable({}), 'ffmpeg');
    assert.equal(resolveFfmpegExecutable({ FFMPEG_PATH: '' }), 'ffmpeg');
    assert.equal(resolveFfmpegExecutable({ FFMPEG_PATH: '   ' }), 'ffmpeg');
});

test('FFMPEG_PATH 设置时按其取值', () => {
    assert.equal(resolveFfmpegExecutable({ FFMPEG_PATH: '/opt/ffmpeg/bin/ffmpeg' }), '/opt/ffmpeg/bin/ffmpeg');
    assert.equal(resolveFfmpegExecutable({ FFMPEG_PATH: '  /opt/ffmpeg  ' }), '/opt/ffmpeg');
});

test('FFPROBE_PATH 未设置时回落 ffprobe', () => {
    assert.equal(resolveFfprobeExecutable({}), 'ffprobe');
    assert.equal(resolveFfprobeExecutable({ FFPROBE_PATH: '  ' }), 'ffprobe');
    assert.equal(resolveFfprobeExecutable({ FFPROBE_PATH: '/opt/ffprobe' }), '/opt/ffprobe');
});

test('resolveMediaToolPaths 一次取全两个路径', () => {
    assert.deepEqual(resolveMediaToolPaths({}), { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' });
    assert.deepEqual(
        resolveMediaToolPaths({ FFMPEG_PATH: '/a/ffmpeg', FFPROBE_PATH: '/b/ffprobe' }),
        { ffmpeg: '/a/ffmpeg', ffprobe: '/b/ffprobe' },
    );
});

test('两个工具路径互相独立，不串用', () => {
    const paths = resolveMediaToolPaths({ FFMPEG_PATH: '/a/ffmpeg' });
    assert.equal(paths.ffmpeg, '/a/ffmpeg');
    assert.equal(paths.ffprobe, 'ffprobe');
});
