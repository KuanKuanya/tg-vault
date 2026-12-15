import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { open, realpath, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { pool } from '../src/db/index.js';
import { transaction } from '../src/db/transaction.js';

const key = 'tg-vault-acceptance-processing-v1';
const candidateId = '3e7f5f1e-ac47-4574-b54a-4d7d2c0627e8';
const examples = [
    { name: 'guide.txt', text: '多文件处理验收：保留这份正文。\n' },
    { name: 'promo.txt', text: '模拟外部广告：扫描关键词 promo 后确认隔离。\n' },
    { name: '自有说明.txt', text: '自有广告素材：登记后通过植入预览确认加入。\n' },
];

export async function seedProcessingFixture(database: Pool = pool, uploadDir = '/data/uploads') {
    if (database === pool) {
        const connection = new URL(process.env.DATABASE_URL ?? '');
        assert.equal(connection.host, 'postgres:5432');
        assert.equal(connection.pathname, '/acceptance');
        assert.equal(connection.username, 'acceptance');
        assert.equal(connection.search, '');
        assert.equal(uploadDir, '/data/uploads');
        assert.equal(process.env.UPLOAD_DIR, uploadDir);
    }
    const root = await realpath(uploadDir);
    if (database === pool) assert.equal(root, uploadDir);
    const createdPaths: string[] = [];
    const seeded = await transaction(database, async client => {
        const { rows: [context] } = await client.query('SELECT current_database() AS name, current_user AS username');
        if (database === pool) {
            assert.equal(context.name, 'acceptance');
            assert.equal(context.username, 'acceptance');
        } else {
            assert.match(context.name, /^tgvault_test_[a-f0-9]{20}$/);
        }
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
        const existing = await client.query('SELECT id FROM resource_candidates WHERE id = $1', [candidateId]);
        if (existing.rowCount) return false;
        const source = await client.query(`INSERT INTO resource_sources (kind, name, enabled)
            VALUES ('test', '本机多文件验收', false) RETURNING id`);
        await client.query(`INSERT INTO resource_candidates (id, source_id, external_key, title, description, status, reviewed_at)
            VALUES ($1, $2, $3, '多文件处理验收样例', $4, 'approved', now())`, [candidateId, source.rows[0].id, key,
            '导入 guide.txt 和 promo.txt，按关键词 promo 扫描并隔离。将自有说明.txt 单独登记为广告素材，再预览和确认植入。']);
        try {
            for (const example of examples) {
                const storedName = `processing-${randomUUID()}.txt`;
                const path = join(root, storedName);
                const file = await open(path, 'wx', 0o600);
                createdPaths.push(path);
                try {
                    await file.writeFile(example.text);
                } finally {
                    await file.close();
                }
                await client.query(`INSERT INTO files (name, stored_name, type, size, path, mime_type, folder)
                    VALUES ($1, $2, 'document', $3, $4, 'text/plain', '多文件处理验收样例')`,
                [example.name, storedName, Buffer.byteLength(example.text), path]);
            }
        } catch (error) {
            await Promise.allSettled(createdPaths.map(path => unlink(path)));
            throw error;
        }
        return true;
    });
    console.log('Processing fixture', candidateId, seeded ? 'created' : 'already present; unchanged');
    return candidateId;
}
