import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import test, { after, before } from 'node:test';
import { migrateDatabase } from '../db/migrations.js';

/**
 * M3 存储治理接线：孤儿文件清理的引用判定与扫描记账（隔离 PostgreSQL 16）。
 *
 * 覆盖：
 * - 删除之前先问一次「还有没有人引用它」，仍有引用就跳过删除并计入跳过统计；
 * - 没有引用的孤儿文件照常删除，但删除前先落一份 dry-run 扫描报告，删除后登记释放；
 * - 治理表里只出现受限引用（sha256:<64hex>），不得出现真实磁盘路径。
 */

const baseDatabaseUrl = process.env.DATABASE_URL;
const databaseName = `tgvault_orphan_wiring_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
const stablePrefix = '2026121605';
const storageMigration = '2026121606';

let applicationPool: pg.Pool | undefined;
let uploadDirectory = '';
let previewDirectory = '';
let assetsDirectory = '';
let cleanup: { cleanupOrphanFiles: () => Promise<{ deletedCount: number; skippedCount: number; freedBytes: number }> } | undefined;

before(async () => {
    if (!baseDatabaseUrl) return;
    const admin = new pg.Pool({ connectionString: baseDatabaseUrl });
    await admin.query(`CREATE DATABASE "${databaseName}" TEMPLATE template0`);
    await admin.end();

    const scratchUrl = new URL(baseDatabaseUrl);
    scratchUrl.pathname = `/${databaseName}`;
    process.env.DATABASE_URL = scratchUrl.toString();
    process.env.SESSION_SECRET = 'orphan-wiring-session-secret-0123456789abcdef';
    process.env.STORAGE_CREDENTIALS_SECRET = 'orphan-wiring-credentials-secret-0123456789abcdef';

    uploadDirectory = await mkdtemp(join(tmpdir(), 'tgvault-orphan-uploads-'));
    previewDirectory = await mkdtemp(join(tmpdir(), 'tgvault-orphan-previews-'));
    // 上传目录与最小保护期在模块加载时读取，必须先设好再导入。
    process.env.UPLOAD_DIR = uploadDirectory;
    process.env.PREVIEW_DIR = previewDirectory;
    process.env.ORPHAN_CLEANUP_MIN_AGE_MS = '60000';

    const db = await import('../db/index.js');
    applicationPool = db.pool;

    const sourceDir = new URL('../db/migrations/', import.meta.url);
    const { copyFile, mkdir: makeDirectory, readdir } = await import('node:fs/promises');
    const files = (await readdir(sourceDir)).filter(name => name.endsWith('.sql'));
    const selected = files.filter(name => {
        const version = name.match(/^(\d{10})_/)?.[1] ?? null;
        if (!version) return false;
        return version <= stablePrefix || version === storageMigration;
    }).sort();
    assetsDirectory = await mkdtemp(join(tmpdir(), 'tgvault-orphan-assets-'));
    await copyFile(new URL('../db/baseline.sql', import.meta.url), join(assetsDirectory, 'baseline.sql'));
    const migrationsDirectory = join(assetsDirectory, 'migrations');
    await makeDirectory(migrationsDirectory, { recursive: true });
    for (const name of selected) {
        await copyFile(new URL(`../db/migrations/${name}`, import.meta.url), join(migrationsDirectory, name));
    }
    const { pathToFileURL } = await import('node:url');
    await migrateDatabase(applicationPool, { replay: true, assets: new URL(`${pathToFileURL(assetsDirectory).href}/`) });

    const module = await import('./orphanCleanup.js');
    cleanup = module;
});

after(async () => {
    await applicationPool?.end();
    if (baseDatabaseUrl) {
        const admin = new pg.Pool({ connectionString: baseDatabaseUrl });
        await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
        await admin.end();
    }
    if (uploadDirectory) await rm(uploadDirectory, { recursive: true, force: true });
    if (previewDirectory) await rm(previewDirectory, { recursive: true, force: true });
    if (assetsDirectory) await rm(assetsDirectory, { recursive: true, force: true });
    if (baseDatabaseUrl) process.env.DATABASE_URL = baseDatabaseUrl;
});

test('M3 孤儿清理：仍被引用的文件跳过删除，真正的孤儿照常删除并记账', async () => {
    if (!baseDatabaseUrl) return;
    // 目录占位文件必须早于最小保护期，否则不算孤儿候选。
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const orphanPath = join(uploadDirectory, 'orphan.bin');
    const referencedPath = join(uploadDirectory, 'cloud-name.bin');
    await mkdir(uploadDirectory, { recursive: true });
    await writeFile(orphanPath, 'orphan-content');
    await writeFile(referencedPath, 'cloud-content');
    await utimes(orphanPath, old, old);
    await utimes(referencedPath, old, old);

    // 云端索引行：本地目录里同名文件不是它的副本，仍然算被引用。
    const account = await applicationPool!.query(
        `INSERT INTO storage_accounts (type, name, config) VALUES ('quark', 'orphan-guard', '{}') RETURNING id`,
    );
    await applicationPool!.query(
        `INSERT INTO files (name, stored_name, type, size, path, storage_account_id)
         VALUES ('cloud-name.bin', 'cloud-name.bin', 'document', 13, 'cloud-name.bin', $1)`,
        [account.rows[0].id],
    );

    const stats = await cleanup!.cleanupOrphanFiles();
    assert.equal(stats.skippedCount, 1, '仍被引用的文件必须计入跳过统计');
    assert.equal(stats.deletedCount, 1, '没有引用的孤儿文件照常删除');

    assert.ok((await stat(referencedPath)).isFile(), '仍被引用的文件不得被删除');
    await assert.rejects(stat(orphanPath), '孤儿文件应当被删除');

    const scans = await applicationPool!.query(
        `SELECT id, volume_key, orphan_count FROM resource_storage_orphan_scans`,
    );
    assert.equal(scans.rows.length, 1, '扫描结果必须落库');
    assert.equal(scans.rows[0].volume_key, 'default');
    assert.equal(scans.rows[0].orphan_count, 1);

    const files = await applicationPool!.query(
        `SELECT path_ref, decision, content_digest FROM resource_storage_orphan_files WHERE scan_id = $1`,
        [scans.rows[0].id],
    );
    assert.equal(files.rows.length, 1);
    const digest = createHash('sha256').update('orphan-content').digest('hex');
    assert.equal(files.rows[0].path_ref, `sha256:${digest}`, '治理表里只能出现受限引用');
    assert.equal(files.rows[0].content_digest, digest);
    assert.equal(files.rows[0].decision, 'RELEASED', '删除完成后登记释放');
    assert.ok(!String(files.rows[0].path_ref).includes(uploadDirectory), '不得写真实磁盘路径');
});
