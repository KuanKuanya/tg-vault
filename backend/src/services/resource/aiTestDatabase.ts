import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { migrateDatabase } from '../../db/migrations.js';

/**
 * M5 测试用临时数据库助手（仅测试使用）。
 *
 * 为什么不用全量回放：仓库里可能同时存在其它阶段正在编辑的迁移文件（例如 M6 的
 * 2026121614_m6_multisource_images.sql）。全量回放会把那些「还在写」的迁移一起执行，
 * 让 M5 的测试结果依赖别的分支的进度。
 *
 * 因此这里固定「稳定前缀（≤ 2026121612）+ M5 自己的迁移（2026121613）」，
 * 把选中的迁移文件复制到独立临时目录后再执行：
 * - M5 的迁移必须能在没有后续迁移的情况下独立执行；
 * - M5 的测试不需要 M6 的表。
 */

/** M5 迁移版本。 */
export const AI_M5_MIGRATION_VERSION = '2026121613';
/** 稳定前缀：M5 依赖的全部既有表都在这段迁移链里。 */
export const AI_STABLE_MIGRATION_PREFIX = '2026121612';
/**
 * AI 链路的补充迁移（P1-01 租约栅栏）。
 *
 * 租约令牌列由 2026121625 提供；AI 任务服务的读写都依赖这一列，
 * 因此 AI 测试库必须带上它。
 */
export const AI_LEASE_MIGRATION_VERSION = '2026121625';

async function buildAiAssetsDirectory(): Promise<URL> {
    const sourceDir = new URL('../../db/migrations/', import.meta.url);
    const files = (await readdir(sourceDir)).filter(name => name.endsWith('.sql'));
    const wanted = new Set([AI_M5_MIGRATION_VERSION, AI_LEASE_MIGRATION_VERSION]);
    const selected = files.filter(name => {
        const version = name.match(/^(\d{10})_/)?.[1] ?? null;
        if (!version) return false;
        return version <= AI_STABLE_MIGRATION_PREFIX || wanted.has(version);
    }).sort();
    if (!selected.some(name => name.startsWith(`${AI_M5_MIGRATION_VERSION}_`))) {
        throw new Error(`缺少 M5 迁移文件 ${AI_M5_MIGRATION_VERSION}`);
    }
    if (!selected.some(name => name.startsWith(`${AI_LEASE_MIGRATION_VERSION}_`))) {
        throw new Error(`缺少 AI 租约迁移文件 ${AI_LEASE_MIGRATION_VERSION}`);
    }
    const assetsDir = await mkdtemp(join(tmpdir(), 'tgvault-ai-assets-'));
    await copyFile(new URL('../../db/baseline.sql', import.meta.url), join(assetsDir, 'baseline.sql'));
    const migrationsDir = join(assetsDir, 'migrations');
    await mkdir(migrationsDir, { recursive: true });
    for (const name of selected) {
        await copyFile(new URL(`../../db/migrations/${name}`, import.meta.url), join(migrationsDir, name));
    }
    return new URL(`${pathToFileURL(assetsDir).href}/`);
}

/** 创建一个只应用「稳定前缀 + M5 迁移」的临时数据库。 */
export async function createAiScratchDatabase(): Promise<{
    databaseUrl: string;
    cleanup: () => Promise<void>;
}> {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error('DATABASE_URL must point to a disposable PostgreSQL service');
    const databaseName = `tgvault_ai_${randomBytes(8).toString('hex')}`;
    const databaseUrl = new URL(connectionString);
    databaseUrl.pathname = `/${databaseName}`;
    const admin = new pg.Pool({ connectionString });
    await admin.query(`CREATE DATABASE "${databaseName}" TEMPLATE template0`);
    const assets = await buildAiAssetsDirectory();
    try {
        const database = new pg.Pool({ connectionString: databaseUrl.toString() });
        try {
            await migrateDatabase(database, { replay: true, assets });
        } finally {
            await database.end();
        }
    } finally {
        await rm(new URL('./', assets), { recursive: true, force: true });
    }
    return {
        databaseUrl: databaseUrl.toString(),
        cleanup: async () => {
            await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
            await admin.end();
        },
    };
}

/** 在「稳定前缀 + M5 迁移」的临时数据库里执行一段逻辑。 */
export async function withAiScratchDatabase(operation: (database: pg.Pool) => Promise<void>): Promise<void> {
    const scratch = await createAiScratchDatabase();
    const database = new pg.Pool({ connectionString: scratch.databaseUrl });
    try {
        await operation(database);
    } finally {
        await database.end();
        await scratch.cleanup();
    }
}
