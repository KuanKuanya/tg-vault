import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { migrateDatabase } from './migrations.js';

export async function withEmptyDatabase(
    operation: (database: pg.Pool) => Promise<void>,
    options: { lockTimeoutMs?: number } = {},
) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error('DATABASE_URL must point to a disposable PostgreSQL service');
    const databaseName = `tgvault_test_${randomBytes(10).toString('hex')}`;
    const databaseUrl = new URL(connectionString);
    databaseUrl.pathname = `/${databaseName}`;
    const admin = new pg.Pool({ connectionString });
    try {
        await admin.query(`CREATE DATABASE "${databaseName}" TEMPLATE template0`);
        try {
            const database = new pg.Pool({ connectionString: databaseUrl.toString(), lock_timeout: options.lockTimeoutMs });
            try {
                await operation(database);
            } finally {
                await database.end();
            }
        } finally {
            await admin.query(`DROP DATABASE "${databaseName}"`);
        }
    } finally {
        await admin.end();
    }
}

export function withScratchDatabase(operation: (database: pg.Pool) => Promise<void>, options?: { lockTimeoutMs?: number }) {
    return withEmptyDatabase(async database => {
        await migrateDatabase(database, { replay: true });
        await operation(database);
    }, options);
}

/**
 * 只迁移到指定迁移版本的临时库。
 *
 * 并行开发多个阶段时用：各分支只验证自己那一段迁移是否可执行、可约束，
 * 不受同时落地的后续迁移干扰。最终全量回归仍由 withScratchDatabase 覆盖全部迁移。
 */
export function withScratchDatabaseThrough(
    version: string,
    operation: (database: pg.Pool) => Promise<void>,
    options?: { lockTimeoutMs?: number },
) {
    return withEmptyDatabase(async database => {
        await migrateDatabase(database, { replay: true, through: version });
        await operation(database);
    }, options);
}

/**
 * M3 之前已经稳定落地的迁移链前缀（baseline 之后的全部历史迁移 + M1/M2）。
 *
 * 并行开发多个阶段的迁移时，各分支的临时库都必须先应用这段前缀，
 * 否则后段迁移引用的既有表（resource_sources、resource_candidates 等）不存在。
 */
export const M3_BASELINE_PREFIX = '2026121605';

/**
 * 只应用「稳定前缀 + 显式声明的迁移」的临时库（互不干扰的并行迁移验证）。
 *
 * 与 withScratchDatabaseThrough 的区别：后者读取仓库当前全部迁移目录，
 * 并行开发时会被别人的新迁移影响；本函数把选中的迁移文件复制到独立临时目录后再执行，
 * 因此每个分支只看到稳定前缀与自己声明的那几段迁移。
 */
export async function withScratchDatabaseVersions(
    versions: readonly string[],
    operation: (database: pg.Pool) => Promise<void>,
    options?: { lockTimeoutMs?: number; prefixThrough?: string },
) {
    const prefixThrough = options?.prefixThrough ?? M3_BASELINE_PREFIX;
    const sourceDir = new URL('./migrations/', import.meta.url);
    const files = (await readdir(sourceDir)).filter(name => name.endsWith('.sql'));
    const versionOf = (name: string) => name.match(/^(\d{10})_/)?.[1] ?? null;
    const wanted = new Set(versions);
    const selected = files.filter(name => {
        const version = versionOf(name);
        if (!version) return false;
        return version <= prefixThrough || wanted.has(version);
    }).sort();
    const missing = versions.filter(version => !selected.some(name => name.startsWith(`${version}_`)));
    if (missing.length) throw new Error(`缺少迁移文件：${missing.join(', ')}`);

    const assetsDir = await mkdtemp(join(tmpdir(), 'tgvault-assets-'));
    try {
        await copyFile(new URL('./baseline.sql', import.meta.url), join(assetsDir, 'baseline.sql'));
        const migrationsDir = join(assetsDir, 'migrations');
        await mkdir(migrationsDir, { recursive: true });
        for (const name of selected) {
            await copyFile(new URL(`./migrations/${name}`, import.meta.url), join(migrationsDir, name));
        }
        const assets = new URL(`${pathToFileURL(assetsDir).href}/`);
        await withEmptyDatabase(async database => {
            await migrateDatabase(database, { replay: true, assets });
            await operation(database);
        }, options);
    } finally {
        await rm(assetsDir, { recursive: true, force: true });
    }
}
