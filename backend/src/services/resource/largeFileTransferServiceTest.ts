import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
    assembleChunks,
    chunkFileForTransfer,
    LargeFileTransferError,
    largeFileChunkName,
    planLargeFileTransfer,
} from './largeFileTransferService.js';

/**
 * M7-S6 大文件流式与断点续传骨架（总方案 §10.6 存储成本与清理、§15.1 M7）。
 *
 * 覆盖：
 * - 先算账再开工：预留不足 → STORAGE_RESERVATION_REQUIRED；超上限 → TRANSFER_TOO_LARGE；
 * - 按块流式切分（真实临时文件），每块带 sha256；
 * - 断点续传：已完成的块被跳过，不重复读取；
 * - 拼回后校验 sha256，不匹配 → TRANSFER_CHUNK_MISMATCH 且不留下半成品。
 */

async function withTempDir(operation: (dir: string) => Promise<void>): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), 'large-file-transfer-'));
    try {
        await operation(dir);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

function sha256(buffer: Buffer): string {
    return createHash('sha256').update(buffer).digest('hex');
}

test('计划：按倍数算出必须预留的空间与分块布局', () => {
    const plan = planLargeFileTransfer({
        totalBytes: 2500,
        chunkSize: 1000,
        reservedBytes: 5000,
        reservationMultiplier: 2,
    });
    assert.equal(plan.totalBytes, 2500);
    assert.equal(plan.chunkSize, 1000);
    assert.equal(plan.chunkCount, 3);
    assert.equal(plan.requiredReservationBytes, 5000);
    assert.deepEqual(plan.chunkOffsets, [0, 1000, 2000]);
    assert.deepEqual(plan.chunkLengths, [1000, 1000, 500]);
});

test('计划：预留不足时明确失败', () => {
    assert.throws(
        () => planLargeFileTransfer({ totalBytes: 2500, chunkSize: 1000, reservedBytes: 4999 }),
        (error: unknown) => error instanceof LargeFileTransferError && error.code === 'STORAGE_RESERVATION_REQUIRED',
    );
});

test('计划：超过单次传输上限时明确失败', () => {
    assert.throws(
        () => planLargeFileTransfer({ totalBytes: 100, chunkSize: 10, reservedBytes: 1000, maxTransferBytes: 99 }),
        (error: unknown) => error instanceof LargeFileTransferError && error.code === 'TRANSFER_TOO_LARGE',
    );
});

test('计划：非法分块大小被拒绝', () => {
    assert.throws(
        () => planLargeFileTransfer({ totalBytes: 100, chunkSize: 0, reservedBytes: 1000 }),
        (error: unknown) => error instanceof LargeFileTransferError && error.code === 'TRANSFER_CHUNK_INVALID',
    );
});

test('切分与拼回：分块字节数正确，拼回后 sha256 与原文件一致', async () => {
    await withTempDir(async dir => {
        const payload = Buffer.alloc(2600);
        for (let index = 0; index < payload.length; index += 1) payload[index] = index % 251;
        const source = join(dir, 'source.bin');
        await writeFile(source, payload);

        const chunksDir = join(dir, 'chunks');
        const result = await chunkFileForTransfer({ filePath: source, chunkSize: 1000, outputDirectory: chunksDir });
        assert.equal(result.chunkCount, 3);
        assert.equal(result.totalBytes, 2600);
        assert.equal(result.written.length, 3);
        assert.deepEqual(result.written.map(item => item.length), [1000, 1000, 600]);
        assert.equal(result.written[0].path, join(chunksDir, largeFileChunkName(0)));
        for (const chunk of result.written) {
            const bytes = await readFile(chunk.path);
            assert.equal(bytes.length, chunk.length);
            assert.equal(sha256(bytes), chunk.sha256);
        }

        const output = join(dir, 'restored.bin');
        const assembled = await assembleChunks({
            chunkPaths: result.written.map(item => item.path),
            outputPath: output,
            expectedSha256: sha256(payload),
            expectedSize: payload.length,
        });
        assert.equal(assembled.totalBytes, 2600);
        assert.equal(assembled.sha256, sha256(payload));
        assert.deepEqual(await readFile(output), payload);
    });
});

test('断点续传：已完成的块被跳过，不重复读取', async () => {
    await withTempDir(async dir => {
        const payload = Buffer.alloc(2500, 7);
        const source = join(dir, 'source.bin');
        await writeFile(source, payload);
        const chunksDir = join(dir, 'chunks');

        const first = await chunkFileForTransfer({ filePath: source, chunkSize: 1000, outputDirectory: chunksDir });
        assert.equal(first.written.length, 3);

        const second = await chunkFileForTransfer({
            filePath: source,
            chunkSize: 1000,
            outputDirectory: chunksDir,
            completedChunks: [0, 1],
        });
        assert.deepEqual(second.skipped, [0, 1]);
        assert.equal(second.written.length, 1);
        assert.equal(second.written[0].index, 2);

        const output = join(dir, 'restored.bin');
        const assembled = await assembleChunks({
            chunkPaths: [
                join(chunksDir, largeFileChunkName(0)),
                join(chunksDir, largeFileChunkName(1)),
                join(chunksDir, largeFileChunkName(2)),
            ],
            outputPath: output,
            expectedSha256: sha256(payload),
        });
        assert.equal(assembled.sha256, sha256(payload));
    });
});

test('断点续传：标记为完成但分块文件已丢失时会重新生成', async () => {
    await withTempDir(async dir => {
        const payload = Buffer.alloc(1500, 3);
        const source = join(dir, 'source.bin');
        await writeFile(source, payload);
        const chunksDir = join(dir, 'chunks');
        const first = await chunkFileForTransfer({ filePath: source, chunkSize: 1000, outputDirectory: chunksDir });
        await rm(first.written[0].path, { force: true });

        const second = await chunkFileForTransfer({
            filePath: source,
            chunkSize: 1000,
            outputDirectory: chunksDir,
            completedChunks: [0, 1],
        });
        assert.deepEqual(second.skipped, [1]);
        assert.equal(second.written.length, 1);
        assert.equal(second.written[0].index, 0);
    });
});

test('拼回：sha256 不匹配时明确失败且不留下半成品', async () => {
    await withTempDir(async dir => {
        const payload = Buffer.alloc(1200, 9);
        const source = join(dir, 'source.bin');
        await writeFile(source, payload);
        const chunksDir = join(dir, 'chunks');
        const result = await chunkFileForTransfer({ filePath: source, chunkSize: 600, outputDirectory: chunksDir });

        const output = join(dir, 'restored.bin');
        await assert.rejects(
            () => assembleChunks({
                chunkPaths: result.written.map(item => item.path),
                outputPath: output,
                expectedSha256: '0'.repeat(64),
            }),
            (error: unknown) => error instanceof LargeFileTransferError && error.code === 'TRANSFER_CHUNK_MISMATCH',
        );
        await assert.rejects(() => readFile(output));
    });
});

test('拼回：字节数不符时明确失败', async () => {
    await withTempDir(async dir => {
        const payload = Buffer.alloc(1200, 9);
        const source = join(dir, 'source.bin');
        await writeFile(source, payload);
        const chunksDir = join(dir, 'chunks');
        const result = await chunkFileForTransfer({ filePath: source, chunkSize: 600, outputDirectory: chunksDir });

        await assert.rejects(
            () => assembleChunks({
                chunkPaths: result.written.map(item => item.path),
                outputPath: join(dir, 'restored.bin'),
                expectedSize: 999,
            }),
            (error: unknown) => error instanceof LargeFileTransferError && error.code === 'TRANSFER_CHUNK_MISMATCH',
        );
    });
});

test('切分：源文件不存在时明确失败', async () => {
    await withTempDir(async dir => {
        await assert.rejects(
            () => chunkFileForTransfer({
                filePath: join(dir, 'missing.bin'),
                chunkSize: 100,
                outputDirectory: join(dir, 'chunks'),
            }),
            (error: unknown) => error instanceof LargeFileTransferError && error.code === 'TRANSFER_SOURCE_MISSING',
        );
    });
});
