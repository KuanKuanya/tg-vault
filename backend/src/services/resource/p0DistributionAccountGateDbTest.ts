import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import type pg from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import { FakePanProvider } from '../pan/fakePanProvider.js';
import { createResourceDistributionPlan } from './distributionPlanService.js';
import { processDistributionStep } from './distributionWorker.js';
import { buildManifest } from './manifestService.js';

/**
 * P0-01 统一分发写入检查（数据库集成验收）。
 *
 * 验收标准：**暂停、排空、禁用账号时新增写入为零**。
 *
 * 覆盖三条断言线：
 * 1. 建计划闸门：账号处于暂停 / 排空 / 禁用时不得创建新的分发计划；
 * 2. 已排队目标闸门：账号在排队之后被暂停 / 排空 / 禁用时，已排队目标不得发起任何远端写入；
 * 3. 恢复：账号恢复可写后，同一目标能够正常完成写入（闸门不是单向死锁）。
 */

const content = Buffer.from('p0-01 distribution account gate fixture');
const sha256 = createHash('sha256').update(content).digest('hex');
const fileName = 'gate.txt';
const manifest = buildManifest([{ relativePath: fileName, sizeBytes: content.length, sha256, role: 'FILE' }]);

interface Fixture {
    database: pg.Pool;
    candidateId: string;
    assetSetId: string;
    accountId: string;
    targetId: string;
    provider: FakePanProvider;
    readFile: (fileId: string, offset: number, signal: AbortSignal) => AsyncIterable<Uint8Array>;
}

async function fixture(database: pg.Pool, accountState: { isActive: boolean; status: string }): Promise<Fixture> {
    const sourceId = (await database.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', 'p0-01') RETURNING id`)).rows[0].id;
    const candidateId = (await database.query(`INSERT INTO resource_candidates (source_id, external_key, title, status)
        VALUES ($1, 'p0-01', 'P0-01 fixture', 'approved') RETURNING id`, [sourceId])).rows[0].id;
    const fileId = (await database.query(`INSERT INTO files (name, stored_name, type, size, path)
        VALUES ($1, $1, 'document', $2, $1) RETURNING id`, [fileName, content.length])).rows[0].id;
    const assetSetId = (await database.query(`INSERT INTO resource_asset_sets (candidate_id, kind, version, content_fingerprint)
        VALUES ($1, 'ORIGINAL', 1, $2) RETURNING id`, [candidateId, manifest.contentFingerprint])).rows[0].id;
    await database.query(`INSERT INTO resource_assets (asset_set_id, file_id, relative_path, file_name, size_bytes, sha256)
        VALUES ($1, $2, $3, $3, $4, $5)`, [assetSetId, fileId, fileName, content.length, sha256]);
    await database.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [assetSetId]);
    const accountId = (await database.query(`INSERT INTO storage_accounts (type, name, config, is_active, status)
        VALUES ('quark', $1, '{}'::jsonb, $2, $3) RETURNING id`,
    [`p0-01 account ${randomUUID().slice(0, 8)}`, accountState.isActive, accountState.status])).rows[0].id;
    async function* readFile(id: string, offset: number, signal: AbortSignal) {
        assert.equal(id, fileId);
        signal.throwIfAborted();
        yield content.subarray(offset);
    }
    return { database, candidateId, assetSetId, accountId, targetId: '', provider: new FakePanProvider('quark'), readFile };
}

async function createPlan(context: Fixture) {
    const plan = await createResourceDistributionPlan({
        candidateId: context.candidateId,
        assetSetId: context.assetSetId,
        idempotencyKey: randomUUID(),
        publishPolicy: 'ANY_READY',
        targets: [{ provider: 'quark', storageAccountId: context.accountId, targetFolder: '/gate', transferMode: 'STAGED_TRANSFER' }],
    }, context.database);
    context.targetId = String(plan.targets[0].targetId);
    return plan;
}

async function setAccountState(database: pg.Pool, accountId: string, isActive: boolean, status: string) {
    await database.query(`UPDATE storage_accounts SET is_active = $2, status = $3 WHERE id = $1`, [accountId, isActive, status]);
}

test('P0-01 建计划闸门：暂停 / 排空 / 禁用的账号不得接收新的分发写入', async () => {
    await withScratchDatabase(async database => {
        const cases: { state: { isActive: boolean; status: string }; code: string }[] = [
            { state: { isActive: false, status: 'active' }, code: 'ACCOUNT_PAUSED' },
            { state: { isActive: true, status: 'draining' }, code: 'ACCOUNT_DRAINING' },
            { state: { isActive: true, status: 'disabled' }, code: 'ACCOUNT_DISABLED' },
        ];
        for (const entry of cases) {
            const context = await fixture(database, entry.state);
            await assert.rejects(createPlan(context), (error: unknown) => {
                assert.equal((error as { code?: string }).code, entry.code);
                return true;
            }, `账号状态 ${JSON.stringify(entry.state)} 必须以 ${entry.code} 拒绝建计划`);
        }
    }, { lockTimeoutMs: 5000 });
});

test('P0-01 已排队目标零写入：账号在排队后被排空时不得发起远端写入，恢复后可继续', async context => {
    await withScratchDatabase(async database => {
        const base = await fixture(database, { isActive: true, status: 'active' });
        await createPlan(base);
        const upload = context.mock.method(base.provider, 'uploadFile');

        // 账号进入排空：已排队的目标不得继续推进。
        await setAccountState(database, base.accountId, true, 'draining');
        for (let index = 0; index < 3; index += 1) {
            assert.equal(await processDistributionStep(database, base.targetId, base.provider, base.readFile), 'idle',
                '账号排空时必须保持 idle');
        }
        assert.equal(upload.mock.callCount(), 0, '账号排空时远端写入次数必须为零');
        const blocked = await database.query(`SELECT last_error_code FROM resource_distribution_targets WHERE id = $1`, [base.targetId]);
        assert.equal(blocked.rows[0]?.last_error_code, 'ACCOUNT_DRAINING', '必须记录账号侧的阻断原因');

        // 账号禁用：同样零写入。
        await setAccountState(database, base.accountId, true, 'disabled');
        assert.equal(await processDistributionStep(database, base.targetId, base.provider, base.readFile), 'idle');
        assert.equal(upload.mock.callCount(), 0, '账号禁用时远端写入次数必须为零');

        // 恢复：账号回到可写状态后，同一目标能够完成写入。
        await setAccountState(database, base.accountId, true, 'active');
        let state = 'idle';
        for (let index = 0; index < 12 && state !== 'READY'; index += 1) {
            state = await processDistributionStep(database, base.targetId, base.provider, base.readFile);
        }
        assert.equal(state, 'READY', `账号恢复后应当完成写入，实际 ${state}`);
        assert.ok(upload.mock.callCount() > 0, '账号恢复后必须发生远端写入');
    }, { lockTimeoutMs: 5000 });
});

test('P0-01 暂停账号同样阻断已排队目标，且暂停位恢复后闸门放行', async context => {
    await withScratchDatabase(async database => {
        const base = await fixture(database, { isActive: true, status: 'active' });
        await createPlan(base);
        const upload = context.mock.method(base.provider, 'uploadFile');

        await setAccountState(database, base.accountId, false, 'active');
        for (let index = 0; index < 3; index += 1) {
            assert.equal(await processDistributionStep(database, base.targetId, base.provider, base.readFile), 'idle',
                '账号暂停时必须保持 idle');
        }
        assert.equal(upload.mock.callCount(), 0, '账号暂停时远端写入次数必须为零');
        const blocked = await database.query(`SELECT last_error_code FROM resource_distribution_targets WHERE id = $1`, [base.targetId]);
        assert.equal(blocked.rows[0]?.last_error_code, 'ACCOUNT_PAUSED', '必须记录暂停原因');

        await setAccountState(database, base.accountId, true, 'active');
        let state = 'idle';
        for (let index = 0; index < 12 && state !== 'READY'; index += 1) {
            state = await processDistributionStep(database, base.targetId, base.provider, base.readFile);
        }
        assert.equal(state, 'READY', `账号恢复后应当完成写入，实际 ${state}`);
        assert.ok(upload.mock.callCount() > 0, '账号恢复后必须发生远端写入');
    }, { lockTimeoutMs: 5000 });
});
