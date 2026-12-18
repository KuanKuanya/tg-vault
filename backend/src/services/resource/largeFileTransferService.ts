import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

/**
 * M7 大文件流式传输骨架（总方案 §10.6 存储成本与清理、§15.1 M7「大文件流式与断点」）。
 *
 * 背景：总方案 §10.6 指出，大文件资源在「原件 / 清洗版 / 植入版 / 上传暂存」同时存在时
 * 峰值占用可达输入的 3～4 倍；§15.1 要求「大文件/电影/游戏优先流式与断点续传，
 * 不依赖浏览器 ZIP」。本模块提供三件事：
 *
 * 1. `planLargeFileTransfer`：**先算账再开工**。按「输入 × 倍数」算出必须预留的空间，
 *    预留不足直接抛 `STORAGE_RESERVATION_REQUIRED`；超过单次传输上限抛 `TRANSFER_TOO_LARGE`。
 *    算账是纯函数，可以在没有文件的情况下先做闸门判断。
 * 2. `chunkFileForTransfer`：**按块流式切分**。用 `createReadStream({ start, end, highWaterMark })`
 *    逐块读、逐块写、逐块算 sha256，**绝不把整个文件读进内存**；支持断点续传
 *    （已完成的块跳过，不重复读取与计算）。
 * 3. `assembleChunks`：**按序拼回并校验**。拼接后再算一次整文件 sha256，
 *    与期望值不一致直接抛 `TRANSFER_CHUNK_MISMATCH`，绝不产出「看起来成功」的残缺文件。
 *
 * 约定：
 * - 本模块**只做本地文件搬运与校验**，不发起任何网络请求，也不写数据库；
 *   真正的远端转存由 `services/pan` 负责，避免在本层混入选址与凭据；
 * - 所有失败都带稳定错误码，调用方按码分流，不得吞掉；
 * - 分块大小上限取自生效配额（`max_chunk_bytes`），默认 8 MiB。
 */

/** 稳定错误码。 */
export type LargeFileTransferErrorCode =
    | 'STORAGE_RESERVATION_REQUIRED'
    | 'TRANSFER_TOO_LARGE'
    | 'TRANSFER_CHUNK_MISMATCH'
    | 'TRANSFER_SOURCE_MISSING'
    | 'TRANSFER_CHUNK_INVALID';

/** 大文件传输失败：带稳定错误码与 HTTP 状态。 */
export class LargeFileTransferError extends Error {
    constructor(
        readonly code: LargeFileTransferErrorCode,
        message: string,
        readonly statusCode = 400,
    ) {
        super(message);
        this.name = 'LargeFileTransferError';
    }
}

/** 默认分块大小（8 MiB）：与视频配额的 `max_chunk_bytes` 默认值一致。 */
export const DEFAULT_LARGE_FILE_CHUNK_BYTES = 8 * 1024 * 1024;

/** 默认预留倍数：原件 + 输出（清洗/植入版）至少各一份。 */
export const DEFAULT_LARGE_FILE_RESERVATION_MULTIPLIER = 2;

/* -------------------------------------------------------------------------- */
/* 1. 先算账：传输计划                                                          */
/* -------------------------------------------------------------------------- */

/** 生成传输计划的入参。 */
export interface LargeFileTransferPlanInput {
    /** 待传输文件的总字节数。 */
    totalBytes: number;
    /** 单块字节上限（一般取配额 `max_chunk_bytes`）。 */
    chunkSize?: number | null;
    /** 当前已预留的存储字节数。 */
    reservedBytes: number;
    /**
     * 需要的预留倍数：输入 × 倍数 = 必须预留的空间。
     * 默认 2（原件 + 一份输出）；原件 + 清洗版 + 植入版 + 暂存副本的场景应传 3～4。
     */
    reservationMultiplier?: number | null;
    /** 单次传输字节上限（配额 `max_video_bytes` 等）；为 null 表示不限制。 */
    maxTransferBytes?: number | null;
}

/** 传输计划。 */
export interface LargeFileTransferPlan {
    totalBytes: number;
    chunkSize: number;
    chunkCount: number;
    /** 必须预留的字节数（totalBytes × 倍数）。 */
    requiredReservationBytes: number;
    /** 调用方给出的已预留字节数。 */
    reservedBytes: number;
    /** 每块的起始偏移（长度 = chunkCount）。 */
    chunkOffsets: number[];
    /** 每块的字节长度（最后一块可能不足 chunkSize）。 */
    chunkLengths: number[];
}

function positiveInteger(value: number, label: string): number {
    if (!Number.isSafeInteger(value) || value <= 0) {
        throw new LargeFileTransferError('TRANSFER_CHUNK_INVALID', `${label}必须是正整数`, 400);
    }
    return value;
}

/**
 * 计算大文件传输计划（纯函数，不碰文件系统）。
 *
 * 失败口径：
 * - 超过单次传输上限 → `TRANSFER_TOO_LARGE`；
 * - 已预留空间不足 → `STORAGE_RESERVATION_REQUIRED`；
 * - 参数非法（负数、非整数） → `TRANSFER_CHUNK_INVALID`。
 *
 * 顺序：先判硬上限，再判预留。两者都不满足时，硬上限更贴近「这个文件压根不该传」。
 */
export function planLargeFileTransfer(input: LargeFileTransferPlanInput): LargeFileTransferPlan {
    const totalBytes = Number(input.totalBytes);
    if (!Number.isSafeInteger(totalBytes) || totalBytes < 0) {
        throw new LargeFileTransferError('TRANSFER_CHUNK_INVALID', '总字节数非法', 400);
    }
    const chunkSize = positiveInteger(
        Math.trunc(input.chunkSize ?? DEFAULT_LARGE_FILE_CHUNK_BYTES),
        '分块大小',
    );
    const reservedBytes = Number(input.reservedBytes);
    if (!Number.isFinite(reservedBytes) || reservedBytes < 0) {
        throw new LargeFileTransferError('TRANSFER_CHUNK_INVALID', '已预留字节数非法', 400);
    }
    const multiplier = Number(input.reservationMultiplier ?? DEFAULT_LARGE_FILE_RESERVATION_MULTIPLIER);
    if (!Number.isFinite(multiplier) || multiplier <= 0) {
        throw new LargeFileTransferError('TRANSFER_CHUNK_INVALID', '预留倍数非法', 400);
    }
    const maxTransferBytes = input.maxTransferBytes ?? null;
    if (maxTransferBytes !== null && (!Number.isSafeInteger(maxTransferBytes) || maxTransferBytes <= 0)) {
        throw new LargeFileTransferError('TRANSFER_CHUNK_INVALID', '单次传输上限非法', 400);
    }

    if (maxTransferBytes !== null && totalBytes > maxTransferBytes) {
        throw new LargeFileTransferError(
            'TRANSFER_TOO_LARGE',
            `文件 ${totalBytes} 字节超过单次传输上限 ${maxTransferBytes} 字节`,
            413,
        );
    }

    const requiredReservationBytes = Math.ceil(totalBytes * multiplier);
    if (reservedBytes < requiredReservationBytes) {
        throw new LargeFileTransferError(
            'STORAGE_RESERVATION_REQUIRED',
            `预留空间不足：需要 ${requiredReservationBytes} 字节，已预留 ${reservedBytes} 字节`,
            507,
        );
    }

    const chunkCount = totalBytes === 0 ? 0 : Math.ceil(totalBytes / chunkSize);
    const chunkOffsets: number[] = [];
    const chunkLengths: number[] = [];
    for (let index = 0; index < chunkCount; index += 1) {
        const offset = index * chunkSize;
        chunkOffsets.push(offset);
        chunkLengths.push(Math.min(chunkSize, totalBytes - offset));
    }
    return {
        totalBytes,
        chunkSize,
        chunkCount,
        requiredReservationBytes,
        reservedBytes,
        chunkOffsets,
        chunkLengths,
    };
}

/* -------------------------------------------------------------------------- */
/* 2. 按块流式切分（支持断点续传）                                              */
/* -------------------------------------------------------------------------- */

/** 分块文件命名：`chunk-0000.part`。 */
export function largeFileChunkName(index: number): string {
    return `chunk-${String(index).padStart(4, '0')}.part`;
}

/** 切分入参。 */
export interface ChunkLargeFileInput {
    /** 源文件绝对路径。 */
    filePath: string;
    /** 单块字节上限。 */
    chunkSize: number;
    /** 分块输出目录（不存在则创建）。 */
    outputDirectory: string;
    /**
     * 已完成的块序号（断点续传）：这些块**不会重新读取与计算**。
     * 但如果对应的分块文件已经不存在（被清理），仍会重新生成 —— 断点续传不能凭空造出数据。
     */
    completedChunks?: readonly number[] | null;
    signal?: AbortSignal;
}

/** 切分结果。 */
export interface ChunkLargeFileResult {
    chunkCount: number;
    chunkSize: number;
    totalBytes: number;
    /** 本次实际写出的分块。 */
    written: Array<{ index: number; path: string; offset: number; length: number; sha256: string }>;
    /** 因断点续传而跳过的分块序号。 */
    skipped: number[];
}

/** 以流的方式读取文件的某个字节区间。 */
async function* readRange(
    filePath: string,
    start: number,
    end: number,
    highWaterMark: number,
    signal?: AbortSignal,
): AsyncGenerator<Buffer> {
    const stream = createReadStream(filePath, { start, end, highWaterMark, signal });
    for await (const chunk of stream) yield chunk as Buffer;
}

/**
 * 把大文件按块流式切分到输出目录。
 *
 * - 全程走 `createReadStream` + `pipeline`，**不会把整个文件读进内存**；
 * - 每块单独算 sha256，便于断点续传时校验已完成块的完整性；
 * - 已在 `completedChunks` 中且文件仍在的块会被跳过。
 */
export async function chunkFileForTransfer(input: ChunkLargeFileInput): Promise<ChunkLargeFileResult> {
    const chunkSize = positiveInteger(Math.trunc(input.chunkSize), '分块大小');
    const completed = new Set(input.completedChunks ?? []);
    let totalBytes: number;
    try {
        totalBytes = (await stat(input.filePath)).size;
    } catch {
        throw new LargeFileTransferError('TRANSFER_SOURCE_MISSING', '源文件不存在或不可读', 404);
    }
    await mkdir(input.outputDirectory, { recursive: true });
    const chunkCount = totalBytes === 0 ? 0 : Math.ceil(totalBytes / chunkSize);

    const written: ChunkLargeFileResult['written'] = [];
    const skipped: number[] = [];
    for (let index = 0; index < chunkCount; index += 1) {
        const offset = index * chunkSize;
        const length = Math.min(chunkSize, totalBytes - offset);
        const chunkPath = join(input.outputDirectory, largeFileChunkName(index));
        if (completed.has(index)) {
            // 断点续传：已完成且分块文件仍在 → 跳过，不重复读取与计算。
            const existing = await stat(chunkPath).catch(() => null);
            if (existing?.isFile() && existing.size === length) {
                skipped.push(index);
                continue;
            }
        }
        const hash = createHash('sha256');
        const source = (async function* () {
            for await (const chunk of readRange(input.filePath, offset, offset + length - 1, chunkSize, input.signal)) {
                hash.update(chunk);
                yield chunk;
            }
        })();
        await pipeline(source, createWriteStream(chunkPath, { mode: 0o600 }), { signal: input.signal });
        written.push({ index, path: chunkPath, offset, length, sha256: hash.digest('hex') });
    }
    return { chunkCount, chunkSize, totalBytes, written, skipped };
}

/* -------------------------------------------------------------------------- */
/* 3. 拼回并校验                                                                */
/* -------------------------------------------------------------------------- */

/** 拼回入参。 */
export interface AssembleLargeFileChunksInput {
    /** 按顺序排列的分块文件路径。 */
    chunkPaths: readonly string[];
    /** 输出文件路径。 */
    outputPath: string;
    /** 期望的整文件 sha256；给了就必须匹配。 */
    expectedSha256?: string | null;
    /** 期望的整文件字节数；给了就必须匹配。 */
    expectedSize?: number | null;
    signal?: AbortSignal;
}

/** 拼回结果。 */
export interface AssembleLargeFileChunksResult {
    outputPath: string;
    totalBytes: number;
    sha256: string;
}

/**
 * 按顺序把分块拼回整文件并校验 sha256。
 *
 * 校验不通过时**删除半成品**并抛 `TRANSFER_CHUNK_MISMATCH`：
 * 绝不能留下一个「看起来成功」的残缺文件给下游使用。
 */
export async function assembleChunks(
    input: AssembleLargeFileChunksInput,
): Promise<AssembleLargeFileChunksResult> {
    const hash = createHash('sha256');
    let totalBytes = 0;
    const parts = (async function* () {
        for (const chunkPath of input.chunkPaths) {
            const stream = createReadStream(chunkPath, { highWaterMark: DEFAULT_LARGE_FILE_CHUNK_BYTES, signal: input.signal });
            for await (const chunk of stream) {
                const buffer = chunk as Buffer;
                totalBytes += buffer.byteLength;
                hash.update(buffer);
                yield buffer;
            }
        }
    })();
    try {
        await pipeline(parts, createWriteStream(input.outputPath, { mode: 0o600 }), { signal: input.signal });
    } catch (error) {
        await rm(input.outputPath, { force: true }).catch(() => undefined);
        throw error;
    }
    const sha256 = hash.digest('hex');
    const expectedSha = input.expectedSha256?.trim().toLowerCase();
    const expectedSize = input.expectedSize ?? null;
    const sizeMismatch = expectedSize !== null && Number(expectedSize) !== totalBytes;
    if ((expectedSha && expectedSha !== sha256) || sizeMismatch) {
        await rm(input.outputPath, { force: true }).catch(() => undefined);
        throw new LargeFileTransferError(
            'TRANSFER_CHUNK_MISMATCH',
            sizeMismatch
                ? `拼回文件字节数不符：期望 ${expectedSize}，实际 ${totalBytes}`
                : '拼回文件 sha256 与期望不符',
            409,
        );
    }
    return { outputPath: input.outputPath, totalBytes, sha256 };
}
