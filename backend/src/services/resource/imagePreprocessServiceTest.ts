import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import {
    computePhash,
    detectImageFormat,
    ImagePreprocessError,
    preprocessImage,
} from './imagePreprocessService.js';
import { hammingDistance } from './imageDedupService.js';

/**
 * M6 图片预处理单元验收。
 *
 * 覆盖：伪造扩展名拒绝、像素预算、损坏图片隔离、EXIF 方向纠正、EXIF/GPS 剥离。
 */

/** 伪造的 zip 内容（ZIP 本地文件头 + 垃圾数据），扩展名却写成 .png。 */
function fakeZipPayload(): Buffer {
    const header = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00]);
    return Buffer.concat([header, Buffer.alloc(256, 0x41)]);
}

async function samplePng(width = 64, height = 32): Promise<Buffer> {
    return sharp({
        create: { width, height, channels: 3, background: { r: 20, g: 140, b: 200 } },
    }).png().toBuffer();
}

test('M6 预处理：按魔数识别真实格式，不信任扩展名', () => {
    assert.equal(detectImageFormat(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]))?.format, 'png');
    assert.equal(detectImageFormat(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]))?.format, 'jpeg');
    assert.equal(detectImageFormat(fakeZipPayload()), null);
});

test('M6 预处理：伪造扩展名（.png 实为 zip）必须被拒', async () => {
    const fake = fakeZipPayload();
    await assert.rejects(
        () => preprocessImage(fake, { declaredExtension: 'png' }),
        (error: unknown) => {
            assert.ok(error instanceof ImagePreprocessError);
            assert.equal(error.code, 'IMAGE_FORMAT_MISMATCH');
            return true;
        },
    );
});

test('M6 预处理：像素总量超预算报 IMAGE_PIXEL_BUDGET_EXCEEDED', async () => {
    const png = await samplePng(200, 200);
    await assert.rejects(
        () => preprocessImage(png, { maxPixels: 1_000, maxEdge: 10_000 }),
        (error: unknown) => {
            assert.ok(error instanceof ImagePreprocessError);
            assert.equal(error.code, 'IMAGE_PIXEL_BUDGET_EXCEEDED');
            return true;
        },
    );
});

test('M6 预处理：损坏图片进入隔离（quarantined），不判失败', async () => {
    const broken = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(512, 0x7f)]);
    const result = await preprocessImage(broken);
    assert.equal(result.state, 'quarantined');
    assert.equal(result.derivative, null);
    assert.ok(result.reason);
});

test('M6 预处理：按 EXIF Orientation 纠正方向并剥离 EXIF/GPS', async () => {
    const source = await sharp({
        create: { width: 64, height: 32, channels: 3, background: { r: 10, g: 120, b: 220 } },
    }).jpeg().withMetadata({ orientation: 6 }).toBuffer();
    const result = await preprocessImage(source, { derivativeMaxEdge: 1024 });
    assert.equal(result.state, 'ready');
    assert.ok(result.derivative);
    // Orientation=6 表示旋转 90°：派生图宽高互换。
    assert.equal(result.derivative.width, 32);
    assert.equal(result.derivative.height, 64);
    const metadata = await sharp(result.derivative.buffer).metadata();
    assert.equal(metadata.exif, undefined);
    assert.equal(metadata.orientation, undefined);
});

test('M6 预处理：产出受控派生图并给出摘要与感知哈希', async () => {
    const png = await samplePng();
    const result = await preprocessImage(png, { derivativeMaxEdge: 64, quality: 70 });
    assert.equal(result.state, 'ready');
    assert.match(result.sha256, /^[0-9a-f]{64}$/);
    assert.equal(result.derivative?.format, 'webp');
    assert.match(result.derivative?.sha256 ?? '', /^[0-9a-f]{64}$/);
    assert.ok(result.derivative && result.derivative.sizeBytes > 0);
    assert.match(result.phash ?? '', /^[0-9a-f]{16}$/);
    assert.equal(result.phashVersion, 'phash-dct-v1');
});

test('M6 预处理：感知哈希对同图不同尺寸保持稳定', async () => {
    const pattern = Buffer.alloc(32 * 32 * 3);
    for (let index = 0; index < pattern.length; index += 1) {
        pattern[index] = (index * 37 + (index % 11) * 13) % 256;
    }
    const small = await sharp(pattern, { raw: { width: 32, height: 32, channels: 3 } }).png().toBuffer();
    const large = await sharp(pattern, { raw: { width: 32, height: 32, channels: 3 } }).resize(96, 96).png().toBuffer();
    const smallHash = await computePhash(small);
    const largeHash = await computePhash(large);
    assert.ok(smallHash);
    assert.ok(largeHash);
    // 同图不同尺寸：感知哈希应高度接近（可聚类），但不是逐字节相同。
    assert.ok(hammingDistance(smallHash, largeHash) <= 10, '同图不同尺寸的感知哈希距离必须落在聚类阈值内');
});
