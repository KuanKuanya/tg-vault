import { randomBytes } from 'node:crypto';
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
