import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import express from 'express';
import pg from 'pg';
import test, { after, before } from 'node:test';
import { migrateDatabase } from '../../db/migrations.js';

/**
 * M3 存储治理接线的 HTTP 与数据库级验收（隔离 PostgreSQL 16）。
 *
 * 覆盖：
 * - 存储治理写端点：配置变更、清理批次、孤立扫描与任务预留；
 * - 配置变更后版本加一且审计事件落库，非法字段一律 400；
 * - 清理批次先出清单不删文件，dry-run 批次不可执行；
 * - 孤立扫描只收受限引用，真实磁盘路径被拒；
 * - 预留按幂等键去重，重复提交不重复占用空间；
 * - 高水位只暂停新写入（撤回不受影响）；
 * - `hasReference` 已导出，被 files 表引用的文件不算孤立。
 *
 * 说明：测试库是本文件自己创建的临时库（用完即删），不会污染共享数据库。
 */

const GIB = 1024 * 1024 * 1024;
const baseDatabaseUrl = process.env.DATABASE_URL;
const databaseName = `tgvault_m3_wiring_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
const stablePrefix = '2026121605';
const storageMigration = '2026121606';
// 运维事件迁移：高水位暂停会登记运维事件，隔离库必须带上这一段。
const operationsMigration = '2026121610';

let applicationPool: pg.Pool | undefined;
let server: ReturnType<ReturnType<typeof express>['listen']> | undefined;
let baseUrl = '';
let authorization = '';
let secretDirectory = '';
let assetsDirectory = '';

before(async () => {
    if (!baseDatabaseUrl) return;
    const admin = new pg.Pool({ connectionString: baseDatabaseUrl });
    await admin.query(`CREATE DATABASE "${databaseName}" TEMPLATE template0`);
    await admin.end();

    const scratchUrl = new URL(baseDatabaseUrl);
    scratchUrl.pathname = `/${databaseName}`;
    // 连接池在导入时读取 DATABASE_URL：必须先指向隔离库再导入路由。
    process.env.DATABASE_URL = scratchUrl.toString();
    process.env.SESSION_SECRET = 'm3-wiring-session-secret-0123456789abcdef';
    process.env.STORAGE_CREDENTIALS_SECRET = 'm3-wiring-credentials-secret-0123456789abcdef';
    secretDirectory = await mkdtemp(join(tmpdir(), 'tgvault-m3-wiring-'));
    process.env.TG_VAULT_SECRET_DIR = secretDirectory;

    const [{ default: router }, db, auth, sessionStore] = await Promise.all([
        import('../../routes/resourceOperations.js'),
        import('../../db/index.js'),
        import('../../utils/authSettings.js'),
        import('../../services/webSessionStore.js'),
    ]);
    applicationPool = db.pool;

    // 只应用「稳定前缀 + 存储治理迁移」，避免并行在途迁移干扰本用例。
    const sourceDir = new URL('../../db/migrations/', import.meta.url);
    const files = (await readdir(sourceDir)).filter(name => name.endsWith('.sql'));
    const selected = files.filter(name => {
        const version = name.match(/^(\d{10})_/)?.[1] ?? null;
        if (!version) return false;
        return version <= stablePrefix || version === storageMigration || version === operationsMigration;
    }).sort();
    assetsDirectory = await mkdtemp(join(tmpdir(), 'tgvault-assets-'));
    await copyFile(new URL('../../db/baseline.sql', import.meta.url), join(assetsDirectory, 'baseline.sql'));
    const migrationsDirectory = join(assetsDirectory, 'migrations');
    await mkdir(migrationsDirectory, { recursive: true });
    for (const name of selected) {
        await copyFile(new URL(`../../db/migrations/${name}`, import.meta.url), join(migrationsDirectory, name));
    }
    await migrateDatabase(applicationPool, { replay: true, assets: new URL(`${pathToFileURL(assetsDirectory).href}/`) });

    await auth.createInitialAdminCredentials('m3-wiring-password');
    const token = `m3-wiring-token-${randomUUID()}`;
    authorization = `Bearer ${token}`;
    await applicationPool.query(
        `INSERT INTO web_sessions (token_hash, expires_at) VALUES ($1, now() + interval '1 hour')`,
        [sessionStore.hashWebSessionToken(token)],
    );

    const app = express();
    app.use(express.json());
    app.use('/api/resource-operations', router);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('测试服务器没有绑定端口');
    baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
    if (server) {
        server.close();
        await once(server, 'close');
    }
    await applicationPool?.end();
    if (baseDatabaseUrl) {
        const admin = new pg.Pool({ connectionString: baseDatabaseUrl });
        await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
        await admin.end();
    }
    if (secretDirectory) await rm(secretDirectory, { recursive: true, force: true });
    if (assetsDirectory) await rm(assetsDirectory, { recursive: true, force: true });
    if (baseDatabaseUrl) process.env.DATABASE_URL = baseDatabaseUrl;
});

interface ApiResponse {
    status: number;
    body: any;
    cacheControl: string | null;
}

async function call(method: string, path: string, body?: unknown): Promise<ApiResponse> {
    const response = await fetch(`${baseUrl}/api/resource-operations${path}`, {
        method,
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return {
        status: response.status,
        body: text ? JSON.parse(text) : null,
        cacheControl: response.headers.get('cache-control'),
    };
}

test('M3 存储治理写端点：配置变更留痕，非法字段被拒', async () => {
    if (!baseDatabaseUrl) return;
    const unauthorized = await fetch(`${baseUrl}/api/resource-operations/storage/config`, { method: 'PUT' });
    assert.equal(unauthorized.status, 401);

    const created = await call('PUT', '/storage/config', {
        volumeKey: 'default',
        tempRetentionDays: 5,
        reason: '运营确认调整保留期',
    });
    assert.equal(created.status, 200);
    assert.equal(created.cacheControl, 'no-store');
    assert.equal(created.body.volumeKey, 'default');
    assert.equal(created.body.tempRetentionDays, 5);
    assert.equal(created.body.version, 1);

    const audit = await applicationPool!.query(
        `SELECT action, actor_id, reason FROM resource_audit_events WHERE entity_type = 'storage_config'`,
    );
    assert.equal(audit.rows.length, 1, '配置变更必须写审计事件');
    assert.equal(audit.rows[0].action, 'update_storage_config');
    assert.ok(String(audit.rows[0].actor_id).startsWith('web:'), '审计必须记录操作者');
    assert.equal(audit.rows[0].reason, '运营确认调整保留期');

    const updated = await call('PUT', '/storage/config', { tempRetentionDays: 6 });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.version, 2, '配置版本必须加一');

    const illegal = await call('PUT', '/storage/config', { notAField: 1 });
    assert.equal(illegal.status, 400);
    assert.equal(illegal.body.code, 'INVALID_REQUEST');

    const empty = await call('PUT', '/storage/config', {});
    assert.equal(empty.status, 400);
    assert.equal(empty.body.code, 'INVALID_REQUEST');
});

test('M3 存储治理写端点：清理批次只出清单，dry-run 批次不可执行', async () => {
    if (!baseDatabaseUrl) return;
    const created = await call('POST', '/storage/cleanup-runs', {
        scope: 'TEMP',
        volumeKey: 'default',
        dryRun: true,
        candidates: [
            { pathRef: `sha256:${'a'.repeat(64)}`, sizeBytes: 1024, kind: 'TEMP', createdAt: '2020-01-01T00:00:00.000Z' },
            { pathRef: `sha256:${'b'.repeat(64)}`, sizeBytes: 2048, kind: 'TEMP' },
        ],
    });
    assert.equal(created.status, 200);
    assert.equal(created.body.dryRun, true);
    assert.equal(created.body.items.length, 2);
    assert.deepEqual(created.body.items.map((item: { decision: string }) => item.decision).sort(), ['DELETE', 'SKIP']);

    const run = await applicationPool!.query(
        `SELECT dry_run, deleted_count, candidate_count FROM resource_storage_cleanup_runs WHERE id = $1`,
        [created.body.id],
    );
    assert.equal(run.rows[0].dry_run, true);
    assert.equal(run.rows[0].deleted_count, 0, '服务层不删文件');
    assert.equal(run.rows[0].candidate_count, 2);
    const items = await applicationPool!.query(
        `SELECT decision, executed_at FROM resource_storage_cleanup_items WHERE run_id = $1`,
        [created.body.id],
    );
    assert.equal(items.rows.length, 2);
    for (const item of items.rows) assert.equal(item.executed_at, null, 'dry-run 不得标记已执行');

    const executed = await call('POST', `/storage/cleanup-runs/${created.body.id}/execute`, {});
    assert.equal(executed.status, 409);
    assert.equal(executed.body.code, 'CLEANUP_DRY_RUN_NOT_EXECUTABLE');

    const missingScope = await call('POST', '/storage/cleanup-runs', { candidates: [] });
    assert.equal(missingScope.status, 400);
    assert.equal(missingScope.body.code, 'INVALID_REQUEST');

    const badKind = await call('POST', '/storage/cleanup-runs', {
        scope: 'TEMP',
        candidates: [{ pathRef: `sha256:${'c'.repeat(64)}`, sizeBytes: 1, kind: 'OTHER' }],
    });
    assert.equal(badKind.status, 400);
    assert.equal(badKind.body.code, 'INVALID_REQUEST');
});

test('M3 存储治理写端点：孤立扫描落库且只接受受限引用', async () => {
    if (!baseDatabaseUrl) return;
    const file = await applicationPool!.query(
        `INSERT INTO files (name, stored_name, type, size, path) VALUES ('wired.txt', 'wired.txt', 'document', 10, 'wired.txt') RETURNING id`,
    );
    const fileId = String(file.rows[0].id);

    const referenced = await call('POST', '/storage/orphan-scans', {
        volumeKey: 'wiring-volume',
        files: [{ pathRef: `file:${fileId}`, sizeBytes: 10 }],
    });
    assert.equal(referenced.status, 200);
    assert.equal(referenced.body.orphanCount, 0, '被引用的文件不算孤立');
    const referencedFiles = await applicationPool!.query(
        `SELECT count(*)::int AS count FROM resource_storage_orphan_files WHERE scan_id = $1`,
        [referenced.body.id],
    );
    assert.equal(referencedFiles.rows[0].count, 0);

    const orphan = await call('POST', '/storage/orphan-scans', {
        volumeKey: 'wiring-volume',
        files: [{ pathRef: `sha256:${'d'.repeat(64)}`, sizeBytes: 20 }],
    });
    assert.equal(orphan.status, 200);
    assert.equal(orphan.body.orphanCount, 1);
    const orphanFiles = await applicationPool!.query(
        `SELECT path_ref, size_bytes FROM resource_storage_orphan_files WHERE scan_id = $1`,
        [orphan.body.id],
    );
    assert.equal(orphanFiles.rows.length, 1);
    assert.equal(orphanFiles.rows[0].path_ref, `sha256:${'d'.repeat(64)}`);
    assert.equal(Number(orphanFiles.rows[0].size_bytes), 20);
    assert.ok(!orphanFiles.rows[0].path_ref.includes('/'), '不得写真实磁盘路径');

    const invalid = await call('POST', '/storage/orphan-scans', {
        files: [{ pathRef: 'C:/data/uploads/wired.txt', sizeBytes: 1 }],
    });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.code, 'INVALID_PATH_REF');
});

test('M3 存储治理写端点：预留幂等，不重复占用空间', async () => {
    if (!baseDatabaseUrl) return;
    const idempotencyKey = `wiring-reserve-${randomUUID()}`;
    const payload = {
        volumeKey: 'wiring-volume',
        ownerType: 'distribution',
        ownerId: 'wiring-target',
        estimatedInputBytes: 0,
        estimatedOutputBytes: GIB,
        idempotencyKey,
    };
    const first = await call('POST', '/storage/reservations', payload);
    assert.equal(first.status, 200);
    assert.equal(first.body.state, 'reserved');
    assert.equal(Number(first.body.reservedBytes), GIB);

    const second = await call('POST', '/storage/reservations', payload);
    assert.equal(second.status, 200);
    assert.equal(second.body.id, first.body.id, '同一幂等键必须返回同一条预留');

    const rows = await applicationPool!.query(
        `SELECT count(*)::int AS count FROM resource_storage_reservations WHERE idempotency_key = $1`,
        [idempotencyKey],
    );
    assert.equal(rows.rows[0].count, 1, '重复提交不得重复落库');
    const reserved = await applicationPool!.query(
        `SELECT COALESCE(SUM(reserved_bytes), 0)::int AS reserved FROM resource_storage_reservations
         WHERE volume_key = 'wiring-volume' AND state = 'reserved'`,
    );
    assert.equal(reserved.rows[0].reserved, GIB, '重复提交不得重复占用空间');

    const illegal = await call('POST', '/storage/reservations', { ...payload, ownerType: 'nope' });
    assert.equal(illegal.status, 400);
    assert.equal(illegal.body.code, 'INVALID_REQUEST');

    const missingKey = await call('POST', '/storage/reservations', { ...payload, idempotencyKey: undefined });
    assert.equal(missingKey.status, 400);
    assert.equal(missingKey.body.code, 'INVALID_REQUEST');
});

test('M3 存储治理：采样写入卷观测后工作台读模型读到占用率', async () => {
    if (!baseDatabaseUrl) return;
    const { sampleStorageVolume } = await import('./storageVolumeSampler.js');
    const sample = await sampleStorageVolume({
        db: applicationPool!,
        target: { provider: { name: 'local' }, accountId: null, providerKey: 'local' } as any,
        probeDisk: async () => ({ size: 1000, free: 250 }),
        volumeKey: 'wiring-sampled',
    });
    assert.equal(sample.observed, true);
    assert.equal(sample.dataStatus, 'fresh');

    const pressure = await call('GET', '/storage?volumeKey=wiring-sampled');
    assert.equal(pressure.status, 200);
    assert.equal(pressure.body.usageRatio, 0.75);
    assert.equal(pressure.body.dataStatus, 'fresh');
    assert.equal(pressure.body.totalBytes, 1000);
    assert.equal(pressure.body.usedBytes, 750);
});

test('M3 存储治理：hasReference 可用，被引用的文件不算孤立', async () => {
    if (!baseDatabaseUrl) return;
    const { hasReference, planOrphanScan } = await import('./storageGovernanceService.js');
    const file = await applicationPool!.query(
        `INSERT INTO files (name, stored_name, type, size, path) VALUES ('kept.txt', 'kept.txt', 'document', 10, 'kept.txt') RETURNING id`,
    );
    const fileId = String(file.rows[0].id);
    assert.equal(await hasReference(applicationPool!, `file:${fileId}`), true, 'files 表里的文件算有引用');
    assert.equal(await hasReference(applicationPool!, `sha256:${'e'.repeat(64)}`), false, '未知引用算无引用');

    const scan = await planOrphanScan({
        volumeKey: 'wiring-volume',
        files: [{ pathRef: `file:${fileId}`, sizeBytes: 10 }],
    }, applicationPool!);
    assert.equal(scan.orphanCount, 0);
    const rows = await applicationPool!.query(
        `SELECT count(*)::int AS count FROM resource_storage_orphan_files WHERE scan_id = $1`,
        [scan.id],
    );
    assert.equal(rows.rows[0].count, 0);
});

test('M3 存储治理：高水位只暂停新写入，撤回仍然放行', async () => {
    if (!baseDatabaseUrl) return;
    const { assertWriteAllowed, observeVolume } = await import('./storageGovernanceService.js');
    await observeVolume({ volumeKey: 'wiring-high', totalBytes: 1000, usedBytes: 900 }, applicationPool!);
    const distribution = await assertWriteAllowed('distribution', applicationPool!);
    assert.equal(distribution.allowed, false);
    assert.equal(distribution.code, 'STORAGE_HIGH_WATERMARK');
    const withdrawal = await assertWriteAllowed('withdrawal', applicationPool!);
    assert.equal(withdrawal.allowed, true, '撤回不得被高水位挡住');
    assert.equal(withdrawal.code, null);
});
