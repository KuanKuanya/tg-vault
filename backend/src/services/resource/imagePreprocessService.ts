import crypto from 'node:crypto';
import sharp, { type Metadata } from 'sharp';

/**
 * M6 图片预处理（总方案 §9.3「图片资产登记与预处理」、§9.7「安全解码」）。
 *
 * - 真实格式按魔数判定，不信任扩展名（伪造扩展名必须被拒）；
 * - 像素总量预算拦截解压炸弹；
 * - 按 EXIF Orientation 纠正方向，剥离 EXIF/GPS 等隐私元数据；
 * - 只产出受控派生图（WebP/JPEG，尺寸与质量可配），原图单独保留；
 * - 无法安全解码的图片进入隔离（quarantined），不直接判失败。
 */

export const PHASH_VERSION = 'phash-dct-v1';
export const PREPROCESS_VERSION = 'image-preprocess-v1';

/** 默认可控派生参数。 */
export const DEFAULT_MAX_EDGE = 8_192;
export const DEFAULT_MAX_PIXELS = 40_000_000;
export const DEFAULT_DERIVATIVE_MAX_EDGE = 1_024;
export const DEFAULT_DERIVATIVE_QUALITY = 82;

/** 图片处理错误（带稳定错误码）。 */
export class ImagePreprocessError extends Error {
    constructor(message: string, readonly statusCode = 400, readonly code = 'IMAGE_PREPROCESS_FAILED') {
        super(message);
        this.name = 'ImagePreprocessError';
    }
}

/** 识别出的图片格式。 */
export interface DetectedImageFormat {
    format: string;
    mime: string;
}

const FORMAT_TABLE: Array<{ format: string; mime: string; test: (buffer: Buffer) => boolean }> = [
    {
        format: 'png',
        mime: 'image/png',
        test: buffer => buffer.length > 8
            && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
            && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a,
    },
    {
        format: 'jpeg',
        mime: 'image/jpeg',
        test: buffer => buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff,
    },
    {
        format: 'gif',
        mime: 'image/gif',
        test: buffer => buffer.length > 6
            && buffer.subarray(0, 3).toString('latin1') === 'GIF'
            && ['87a', '89a'].includes(buffer.subarray(3, 6).toString('latin1')),
    },
    {
        format: 'webp',
        mime: 'image/webp',
        test: buffer => buffer.length > 12
            && buffer.subarray(0, 4).toString('latin1') === 'RIFF'
            && buffer.subarray(8, 12).toString('latin1') === 'WEBP',
    },
    {
        format: 'bmp',
        mime: 'image/bmp',
        test: buffer => buffer.length > 2 && buffer[0] === 0x42 && buffer[1] === 0x4d,
    },
    {
        format: 'tiff',
        mime: 'image/tiff',
        test: buffer => buffer.length > 4
            && ((buffer[0] === 0x49 && buffer[1] === 0x49 && buffer[2] === 0x2a && buffer[3] === 0x00)
                || (buffer[0] === 0x4d && buffer[1] === 0x4d && buffer[2] === 0x00 && buffer[3] === 0x2a)),
    },
    {
        format: 'avif',
        mime: 'image/avif',
        test: buffer => buffer.length > 12
            && buffer.subarray(4, 8).toString('latin1') === 'ftyp'
            && ['avif', 'avis'].includes(buffer.subarray(8, 12).toString('latin1')),
    },
    {
        format: 'heic',
        mime: 'image/heic',
        test: buffer => buffer.length > 12
            && buffer.subarray(4, 8).toString('latin1') === 'ftyp'
            && ['heic', 'heix', 'mif1'].includes(buffer.subarray(8, 12).toString('latin1')),
    },
];

/**
 * 按魔数判定图片格式；不是图片时返回 null。
 *
 * 不信任扩展名：伪造的 `.png`（实际是 zip）会在这里被识别为非图片。
 */
export function detectImageFormat(buffer: Buffer): DetectedImageFormat | null {
    if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
    for (const entry of FORMAT_TABLE) {
        if (entry.test(buffer)) return { format: entry.format, mime: entry.mime };
    }
    return null;
}

const EXTENSION_FORMATS: Record<string, string> = {
    png: 'png',
    jpg: 'jpeg',
    jpeg: 'jpeg',
    gif: 'gif',
    webp: 'webp',
    bmp: 'bmp',
    tif: 'tiff',
    tiff: 'tiff',
    avif: 'avif',
    heic: 'heic',
    heif: 'heic',
};

export interface ImagePreprocessOptions {
    /** 单边像素上限。 */
    maxEdge?: number;
    /** 像素总量上限（防解压炸弹）。 */
    maxPixels?: number;
    /** 派生图最大边。 */
    derivativeMaxEdge?: number;
    /** 派生图质量（1-100）。 */
    quality?: number;
    /** 派生图格式。 */
    derivativeFormat?: 'webp' | 'jpeg';
    /** 声明的文件扩展名（用于识别伪造扩展名）。 */
    declaredExtension?: string | null;
}

/** 预处理结果。 */
export interface ImagePreprocessResult {
    /** ready：可登记；quarantined：无法安全解码，进入隔离。 */
    state: 'ready' | 'quarantined';
    format: string;
    mime: string;
    width: number | null;
    height: number | null;
    sizeBytes: number;
    sha256: string;
    phash: string | null;
    phashVersion: string;
    preprocessVersion: string;
    derivative: {
        buffer: Buffer;
        format: 'webp' | 'jpeg';
        mime: string;
        width: number;
        height: number;
        sizeBytes: number;
        sha256: string;
    } | null;
    /** 隔离原因。 */
    reason: string | null;
}

function sha256(buffer: Buffer): string {
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * 计算感知哈希（pHash）。
 *
 * 32×32 灰度 → 二维 DCT → 取左上 8×8 低频（去掉直流分量）→ 中位数阈值 → 64 bit 十六进制。
 */
export async function computePhash(input: Buffer): Promise<string | null> {
    try {
        const { data } = await sharp(input)
            .rotate()
            .grayscale()
            .resize(32, 32, { fit: 'fill' })
            .raw()
            .toBuffer({ resolveWithObject: true });
        const size = 32;
        const coefficients = dct2d(data, size);
        const lowFrequency: number[] = [];
        for (let y = 0; y < 8; y += 1) {
            for (let x = 0; x < 8; x += 1) {
                lowFrequency.push(coefficients[y * size + x]);
            }
        }
        // 去掉直流分量后取中位数，避免整体亮度影响。
        const withoutDc = lowFrequency.slice(1).slice().sort((a, b) => a - b);
        const median = withoutDc[Math.floor(withoutDc.length / 2)] ?? 0;
        let bits = '';
        for (const value of lowFrequency) {
            bits += value > median ? '1' : '0';
        }
        let hex = '';
        for (let index = 0; index < 64; index += 4) {
            hex += Number.parseInt(bits.slice(index, index + 4), 2).toString(16);
        }
        return hex;
    } catch {
        return null;
    }
}

function dct1d(values: Float64Array | Buffer, size: number, offset: number, stride: number): Float64Array {
    const out = new Float64Array(size);
    for (let k = 0; k < size; k += 1) {
        let sum = 0;
        for (let i = 0; i < size; i += 1) {
            sum += values[offset + i * stride] * Math.cos(((2 * i + 1) * k * Math.PI) / (2 * size));
        }
        out[k] = sum * (k === 0 ? Math.sqrt(1 / size) : Math.sqrt(2 / size));
    }
    return out;
}

function dct2d(data: Buffer, size: number): Float64Array {
    const rows = new Float64Array(size * size);
    for (let y = 0; y < size; y += 1) {
        const row = dct1d(data, size, y * size, 1);
        for (let x = 0; x < size; x += 1) rows[y * size + x] = row[x];
    }
    const out = new Float64Array(size * size);
    for (let x = 0; x < size; x += 1) {
        const column = dct1d(Float64Array.from(rows), size, x, size);
        for (let y = 0; y < size; y += 1) out[y * size + x] = column[y];
    }
    return out;
}

/**
 * 图片预处理。
 *
 * 伪造扩展名 → `IMAGE_FORMAT_MISMATCH`；
 * 像素预算超限 → `IMAGE_PIXEL_BUDGET_EXCEEDED`；
 * 无法解码 → 返回 `quarantined`（不抛失败）。
 */
export async function preprocessImage(
    input: Buffer,
    options: ImagePreprocessOptions = {},
): Promise<ImagePreprocessResult> {
    if (!Buffer.isBuffer(input) || input.length === 0) {
        throw new ImagePreprocessError('图片内容为空', 400, 'IMAGE_FORMAT_UNSUPPORTED');
    }
    const detected = detectImageFormat(input);
    const declared = options.declaredExtension ? options.declaredExtension.replace(/^\./, '').toLowerCase() : null;
    if (!detected) {
        throw new ImagePreprocessError(
            declared ? '图片扩展名与真实格式不符' : '无法识别的图片格式',
            415,
            declared ? 'IMAGE_FORMAT_MISMATCH' : 'IMAGE_FORMAT_UNSUPPORTED',
        );
    }
    if (declared) {
        const expected = EXTENSION_FORMATS[declared];
        if (!expected || expected !== detected.format) {
            throw new ImagePreprocessError(
                `图片扩展名 .${declared} 与真实格式 ${detected.format} 不符`,
                415,
                'IMAGE_FORMAT_MISMATCH',
            );
        }
    }

    const maxEdge = options.maxEdge ?? DEFAULT_MAX_EDGE;
    const maxPixels = options.maxPixels ?? DEFAULT_MAX_PIXELS;
    const derivativeMaxEdge = options.derivativeMaxEdge ?? DEFAULT_DERIVATIVE_MAX_EDGE;
    const quality = Math.min(Math.max(options.quality ?? DEFAULT_DERIVATIVE_QUALITY, 1), 100);
    const derivativeFormat = options.derivativeFormat ?? 'webp';

    let metadata: Metadata;
    try {
        // 元数据读取不解码像素，这里放开 sharp 自身的像素限制，改由本服务的预算给出稳定错误码。
        metadata = await sharp(input, { limitInputPixels: false }).metadata();
    } catch (error) {
        return {
            state: 'quarantined',
            format: detected.format,
            mime: detected.mime,
            width: null,
            height: null,
            sizeBytes: input.length,
            sha256: sha256(input),
            phash: null,
            phashVersion: PHASH_VERSION,
            preprocessVersion: PREPROCESS_VERSION,
            derivative: null,
            reason: `无法安全解码：${error instanceof Error ? error.message : String(error)}`.slice(0, 500),
        };
    }

    const width = Number(metadata.width ?? 0);
    const height = Number(metadata.height ?? 0);
    if (!width || !height) {
        return {
            state: 'quarantined',
            format: detected.format,
            mime: detected.mime,
            width: null,
            height: null,
            sizeBytes: input.length,
            sha256: sha256(input),
            phash: null,
            phashVersion: PHASH_VERSION,
            preprocessVersion: PREPROCESS_VERSION,
            derivative: null,
            reason: '图片缺少有效尺寸',
        };
    }
    if (width * height > maxPixels) {
        throw new ImagePreprocessError(
            `图片像素总量 ${width * height} 超过预算 ${maxPixels}`,
            413,
            'IMAGE_PIXEL_BUDGET_EXCEEDED',
        );
    }
    if (width > maxEdge || height > maxEdge) {
        throw new ImagePreprocessError(
            `图片单边 ${Math.max(width, height)} 超过上限 ${maxEdge}`,
            413,
            'IMAGE_PIXEL_BUDGET_EXCEEDED',
        );
    }

    try {
        // rotate() 按 EXIF Orientation 纠正方向；不调用 withMetadata 即剥离 EXIF/GPS。
        let pipeline = sharp(input, { limitInputPixels: maxPixels })
            .rotate()
            .resize({
                width: derivativeMaxEdge,
                height: derivativeMaxEdge,
                fit: 'inside',
                withoutEnlargement: true,
            });
        pipeline = derivativeFormat === 'jpeg'
            ? pipeline.jpeg({ quality, mozjpeg: false })
            : pipeline.webp({ quality });
        const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });
        const phash = await computePhash(input);
        return {
            state: 'ready',
            format: detected.format,
            mime: detected.mime,
            width: info.width ?? width,
            height: info.height ?? height,
            sizeBytes: input.length,
            sha256: sha256(input),
            phash,
            phashVersion: PHASH_VERSION,
            preprocessVersion: PREPROCESS_VERSION,
            derivative: {
                buffer: data,
                format: derivativeFormat,
                mime: derivativeFormat === 'jpeg' ? 'image/jpeg' : 'image/webp',
                width: info.width ?? width,
                height: info.height ?? height,
                sizeBytes: data.length,
                sha256: sha256(data),
            },
            reason: null,
        };
    } catch (error) {
        return {
            state: 'quarantined',
            format: detected.format,
            mime: detected.mime,
            width,
            height,
            sizeBytes: input.length,
            sha256: sha256(input),
            phash: null,
            phashVersion: PHASH_VERSION,
            preprocessVersion: PREPROCESS_VERSION,
            derivative: null,
            reason: `图片转码失败：${error instanceof Error ? error.message : String(error)}`.slice(0, 500),
        };
    }
}
