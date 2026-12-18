import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { computePhash } from './imagePreprocessService.js';
import {
    chooseRepresentative,
    clusterByPhash,
    hammingDistance,
    representativeScore,
    type PhashEntry,
} from './imageDedupService.js';

/**
 * M6 图片去重单元验收。
 *
 * 覆盖：同图不同尺寸按 pHash 聚类、不同图不聚类、代表图按质量择优、
 * 以及「相似不等于相同」——聚类只是建议，不做合并判定。
 */

function pattern(seed: number): Buffer {
    const data = Buffer.alloc(32 * 32 * 3);
    for (let index = 0; index < data.length; index += 1) {
        data[index] = (index * 37 + seed * 13) % 256;
    }
    return data;
}

async function hashOf(seed: number, size: number): Promise<string> {
    const png = await sharp(pattern(seed), { raw: { width: 32, height: 32, channels: 3 } })
        .resize(size, size)
        .png()
        .toBuffer();
    const hash = await computePhash(png);
    assert.ok(hash);
    return hash;
}

test('M6 去重：同图不同尺寸按 pHash 聚为一簇', async () => {
    const smallHash = await hashOf(1, 48);
    const largeHash = await hashOf(1, 160);
    const clusters = clusterByPhash([
        { id: 'blob-small', phash: smallHash, width: 48, height: 48 },
        { id: 'blob-large', phash: largeHash, width: 160, height: 160 },
    ]);
    assert.equal(clusters.length, 1);
    assert.equal(clusters[0].members.length, 2);
    assert.ok(clusters[0].minDistance <= 10);
});

test('M6 去重：不同图片不聚类', async () => {
    const first = await hashOf(1, 64);
    const second = await hashOf(9, 64);
    const clusters = clusterByPhash([
        { id: 'blob-a', phash: first, width: 64, height: 64 },
        { id: 'blob-b', phash: second, width: 64, height: 64 },
    ]);
    assert.equal(clusters.length, 0);
});

test('M6 去重：代表图按质量择优（水印与敏感内容降权）', () => {
    const members: PhashEntry[] = [
        { id: 'blob-watermark', phash: 'a', width: 1920, height: 1080, qualityScore: 0.9, watermarkFlag: true },
        { id: 'blob-clean', phash: 'a', width: 1280, height: 720, qualityScore: 0.8, watermarkFlag: false },
        { id: 'blob-nsfw', phash: 'a', width: 3840, height: 2160, qualityScore: 1, nsfwLabel: 'explicit' },
    ];
    assert.equal(chooseRepresentative(members).id, 'blob-clean');
    assert.ok(representativeScore(members[1]) > representativeScore(members[0]));
    assert.ok(representativeScore(members[1]) > representativeScore(members[2]));
});

test('M6 去重：相似不等于相同——聚类只给建议，不做合并判定', () => {
    const clusters = clusterByPhash([
        { id: 'blob-a', phash: 'ffffffff00000000' },
        { id: 'blob-b', phash: 'ffffffff00000001' },
    ], 4);
    assert.equal(clusters.length, 1);
    // 簇内保留全部成员：既不丢弃也不合并，交给人工确认。
    assert.equal(clusters[0].members.length, 2);
    assert.equal(hammingDistance('ffffffff00000000', 'ffffffff00000001'), 1);
});

test('M6 去重：没有感知哈希的 blob 不参与聚类', () => {
    const clusters = clusterByPhash([
        { id: 'blob-a', phash: '' },
        { id: 'blob-b', phash: 'ffffffff00000000' },
    ]);
    assert.equal(clusters.length, 0);
});
