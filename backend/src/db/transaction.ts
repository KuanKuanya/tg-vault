import type { Pool, PoolClient } from 'pg';

export async function transaction<Result>(db: Pick<Pool, 'connect'>, operation: (client: PoolClient) => Promise<Result>) {
    const client = await db.connect();
    let discard = false;
    try {
        await client.query('BEGIN');
        const result = await operation(client);
        await client.query('COMMIT');
        return result;
    } catch (error) {
        await client.query('ROLLBACK').catch(() => { discard = true; });
        throw error;
    } finally {
        client.release(discard);
    }
}
