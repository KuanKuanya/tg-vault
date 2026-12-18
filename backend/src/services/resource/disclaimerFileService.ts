import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { PoolClient } from 'pg';
import { resolveStorageFile } from '../../utils/localPath.js';

/**
 * 免责声明成品的落地与读回（总方案 §8.4 / §8.5）。
 *
 * - 免责声明是**渲染出来的文本**：必须真实落到暂存存储区并建立 files 行，
 *   否则 BRANDED 成品校验里的「声明文件可读」无从证明；
 * - 落地路径固定在上传根目录下的 `resource-disclaimers/<候选 id>/`，
 *   文件名由渲染内容指纹决定（内容寻址），重复渲染不产生新文件；
 * - 读回走 `resolveStorageFile`，避免跟随符号链接读到存储区之外。
 */

/** 暂存存储根目录。 */
export function uploadRoot(): string {
    return path.resolve(process.env.UPLOAD_DIR || './data/uploads');
}

/** 免责声明暂存目录（相对上传根）。 */
export function disclaimerFolder(candidateId: string): string {
    return `resource-disclaimers/${candidateId}`;
}

/** 免责声明文件内容指纹 → 文件名。 */
export function disclaimerFileName(sha256: string): string {
    return `disclaimer-${sha256.slice(0, 32)}.txt`;
}

/** 落地结果。 */
export interface MaterializedDisclaimer {
    /** files 行 ID。 */
    fileId: string;
    /** files.path（相对上传根的相对路径）。 */
    storedPath: string;
    /** 文件绝对路径。 */
    absolutePath: string;
    /** 字节数。 */
    sizeBytes: number;
    /** 内容指纹。 */
    sha256: string;
}

/**
 * 把渲染后的免责声明写入暂存存储区并建立 files 行。
 *
 * 内容寻址：同一份渲染结果重复落地时复用既有 files 行，不产生重复文件。
 */
export async function materializeDisclaimer(
    client: PoolClient,
    params: { candidateId: string; content: string; sha256: string },
): Promise<MaterializedDisclaimer> {
    const bytes = Buffer.from(params.content, 'utf8');
    const root = uploadRoot();
    const relativeDir = disclaimerFolder(params.candidateId);
    const fileName = disclaimerFileName(params.sha256);
    const relativePath = `${relativeDir}/${fileName}`;
    const absolutePath = path.join(root, relativeDir, fileName);
    await fs.promises.mkdir(path.dirname(absolutePath), { recursive: true });
    // 内容寻址：文件已存在且内容一致时不重写。
    let needsWrite = true;
    try {
        const existing = await fs.promises.readFile(absolutePath);
        needsWrite = createHash('sha256').update(existing).digest('hex') !== params.sha256;
    } catch {
        needsWrite = true;
    }
    if (needsWrite) await fs.promises.writeFile(absolutePath, bytes);

    const existing = await client.query<{ id: string }>(
        `SELECT id FROM files WHERE path = $1 ORDER BY created_at DESC LIMIT 1`, [relativePath],
    );
    if (existing.rows[0]) {
        return {
            fileId: String(existing.rows[0].id),
            storedPath: relativePath,
            absolutePath,
            sizeBytes: bytes.byteLength,
            sha256: params.sha256,
        };
    }
    const inserted = await client.query<{ id: string }>(
        `INSERT INTO files (id, name, stored_name, type, mime_type, size, path, source, folder, derivative_status)
         VALUES ($1, $2, $3, 'document', 'text/plain; charset=utf-8', $4, $5, 'local', $6, 'not_required')
         RETURNING id`,
        [randomUUID(), fileName, fileName, bytes.byteLength, relativePath, relativeDir],
    );
    return {
        fileId: String(inserted.rows[0].id),
        storedPath: relativePath,
        absolutePath,
        sizeBytes: bytes.byteLength,
        sha256: params.sha256,
    };
}

/**
 * 读回暂存存储区里的文本文件。
 *
 * 返回 null 表示文件不存在或不可读（由调用方判定为「声明文件不可读」）。
 */
export async function readStoredTextFile(storedPath: string): Promise<string | null> {
    try {
        const root = uploadRoot();
        const resolved = await resolveStorageFile(root, path.resolve(root, storedPath));
        return await fs.promises.readFile(resolved, 'utf8');
    } catch {
        return null;
    }
}
