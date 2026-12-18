import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type pg from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import { resolveProductionDistributionAccountsWithFailures } from '../pan/productionPanProvider.js';
import { registerProductionPanProviders } from '../pan/productionPanProviderRegistration.js';
import {
    createResourceDistributionPlan,
    distributionMaxTargets,
    MAX_DISTRIBUTION_TARGETS,
} from './distributionPlanService.js';
import { buildManifest } from './manifestService.js';
import {
    assertAccountWritable,
    releaseAccountQuota,
    reserveAccountQuota,
    selectAccountsForDistribution,
} from './storageAccountQuotaService.js';

/**
 * M7-S2 多账号与多目标：真实 PostgreSQL 集成测试。
 *
 * 覆盖：账号挑选顺序与不可分配原因、配额预留/释放的原子性、配额用尽拒绝、
 * 每日配额重置边界、目标数上限与单账号并发上限、生产提供方缺口的可追溯失败。
 */

const fingerprint = buildManifest([{ relativePath: 'fixture.txt', sizeBytes: 3, sha256: 'b'.repeat(64), role: 'FILE' }]).contentFingerprint;

interface AccountOptions {
    type?: string;
    status?: 'active' | 'draining' | 'disabled';
    isActive?: boolean;
    priority?: number;
    quotaBytes?: number | null;
    usedBytes?: number;
    dailyQuotaBytes?: number | null;
    dailyUsedBytes?: number;
    maxConcurrentTargets?: number;
    name?: string;
}

async function createAccount(database: pg.Pool, options: AccountOptions = {}): Promise<string> {
    const row = (await database.query(`INSERT INTO storage_accounts
        (type, name, config, is_active, status, priority, quota_bytes, used_bytes,
            daily_transfer_quota_bytes, daily_transfer_used_bytes, max_concurrent_targets)
        VALUES ($1, $2, '{}'::jsonb, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`, [
        options.type ?? 'baidu',
        options.name ?? `m7 account ${randomUUID().slice(0, 8)}`,
        options.isActive ?? true,
        options.status ?? 'active',
        options.priority ?? 100,
        options.quotaBytes ?? null,
        options.usedBytes ?? 0,
        options.dailyQuotaBytes ?? null,
        options.dailyUsedBytes ?? 0,
        options.maxConcurrentTargets ?? 2,
    ])).rows[0];
    return String(row.id);
}

async function createFixture(database: pg.Pool) {
    const sourceId = (await database.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', 'm7 multi account') RETURNING id`)).rows[0].id;
    const candidateId = (await database.query(`INSERT INTO resource_candidates (source_id, external_key, title, status)
        VALUES ($1, 'm7-fixture', 'M7 fixture', 'approved') RETURNING id`, [sourceId])).rows[0].id;
    const fileId = (await database.query(`INSERT INTO files (name, stored_name, type, size, path)
        VALUES ('fixture.txt', 'fixture.txt', 'document', 3, 'fixture.txt') RETURNING id`)).rows[0].id;
    const setId = (await database.query(`INSERT INTO resource_asset_sets
        (candidate_id, parent_set_id, kind, version, content_fingerprint, status)
        VALUES ($1, NULL, 'ORIGINAL', 1, $2, 'BUILDING') RETURNING id`, [candidateId, fingerprint])).rows[0].id;
    await database.query(`INSERT INTO resource_assets (asset_set_id, file_id, relative_path, file_name, size_bytes, sha256)
        VALUES ($1, $2, 'fixture.txt', 'fixture.txt', 3, $3)`, [setId, fileId, 'b'.repeat(64)]);
    await database.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [setId]);
    return { candidateId: String(candidateId), setId: String(setId) };
}

function target(storageAccountId: string, index: number) {
    return {
        provider: 'baidu' as const,
        storageAccountId,
        targetFolder: `/target-${index}`,
        transferMode: 'REMOTE_COPY' as const,
    };
}

test('账号挑选按优先级排序，draining/disabled/配额用尽的账号被拒并给出稳定原因码', async () => {
    await withScratchDatabase(async database => {
        const first = await createAccount(database, { priority: 10, name: 'priority-10' });
        const second = await createAccount(database, { priority: 20, name: 'priority-20' });
        const draining = await createAccount(database, { priority: 1, status: 'draining', name: 'draining' });
        const disabled = await createAccount(database, { priority: 2, status: 'disabled', name: 'disabled' });
        const inactive = await createAccount(database, { priority: 3, isActive: false, name: 'inactive' });
        const exhausted = await createAccount(database, { priority: 4, quotaBytes: 100, usedBytes: 100, name: 'exhausted' });

        const selection = await selectAccountsForDistribution(database, { provider: 'baidu', count: 10 });
        assert.deepEqual(selection.accounts.map(account => account.accountId), [first, second]);
        assert.deepEqual(selection.accounts.map(account => account.priority), [10, 20]);
        const reasons = new Map(selection.failures.map(failure => [failure.accountId, failure.reasonCode]));
        assert.equal(reasons.get(draining), 'ACCOUNT_DRAINING');
        assert.equal(reasons.get(disabled), 'ACCOUNT_DISABLED');
        assert.equal(reasons.get(inactive), 'ACCOUNT_DISABLED');
        assert.equal(reasons.get(exhausted), 'ACCOUNT_QUOTA_EXHAUSTED');

        const limited = await selectAccountsForDistribution(database, { provider: 'baidu', count: 1 });
        assert.equal(limited.accounts.length, 1);
        assert.equal(limited.accounts[0].accountId, first);

        await assert.rejects(selectAccountsForDistribution(database, { provider: 'quark', count: 1 }),
            { code: 'NO_PROVIDER_ACCOUNT' });
    });
});

test('预留与释放是原子的：未写入归还预留，已写入保留占用', async () => {
    await withScratchDatabase(async database => {
        const accountId = await createAccount(database, { quotaBytes: 10_000, dailyQuotaBytes: 5_000 });
        const reservation = await reserveAccountQuota(database, { accountId, bytes: 1_000 });
        assert.equal(reservation.quotaDate.length, 10);
        let account = (await database.query(`SELECT used_bytes, daily_transfer_used_bytes FROM storage_accounts WHERE id = $1`, [accountId])).rows[0];
        assert.equal(Number(account.used_bytes), 1_000);
        assert.equal(Number(account.daily_transfer_used_bytes), 1_000);
        let ledger = (await database.query(`SELECT transferred_bytes, reserved_bytes, used_bytes
            FROM resource_account_quota_ledger WHERE account_id = $1 AND quota_date = $2::date`, [accountId, reservation.quotaDate])).rows[0];
        assert.equal(Number(ledger.reserved_bytes), 1_000);
        assert.equal(Number(ledger.used_bytes), 1_000);
        assert.equal(Number(ledger.transferred_bytes), 0);

        await releaseAccountQuota(database, { accountId, bytes: 1_000, committed: false, quotaDate: reservation.quotaDate });
        account = (await database.query(`SELECT used_bytes, daily_transfer_used_bytes FROM storage_accounts WHERE id = $1`, [accountId])).rows[0];
        assert.equal(Number(account.used_bytes), 0);
        assert.equal(Number(account.daily_transfer_used_bytes), 0);
        ledger = (await database.query(`SELECT transferred_bytes, reserved_bytes, used_bytes
            FROM resource_account_quota_ledger WHERE account_id = $1 AND quota_date = $2::date`, [accountId, reservation.quotaDate])).rows[0];
        assert.equal(Number(ledger.reserved_bytes), 0);
        assert.equal(Number(ledger.used_bytes), 0);

        await reserveAccountQuota(database, { accountId, bytes: 2_000 });
        await releaseAccountQuota(database, { accountId, bytes: 2_000, committed: true });
        account = (await database.query(`SELECT used_bytes, daily_transfer_used_bytes FROM storage_accounts WHERE id = $1`, [accountId])).rows[0];
        assert.equal(Number(account.used_bytes), 2_000, '已写入的字节保留占用');
        ledger = (await database.query(`SELECT transferred_bytes, reserved_bytes, used_bytes
            FROM resource_account_quota_ledger WHERE account_id = $1 AND quota_date = current_date`, [accountId])).rows[0];
        assert.equal(Number(ledger.transferred_bytes), 2_000);
        assert.equal(Number(ledger.reserved_bytes), 0);
        assert.equal(Number(ledger.used_bytes), 2_000);
    });
});

test('配额用尽时以稳定错误码拒绝预留，账号不存在时明确失败', async () => {
    await withScratchDatabase(async database => {
        const accountId = await createAccount(database, { quotaBytes: 1_000, dailyQuotaBytes: 500 });
        await assert.rejects(reserveAccountQuota(database, { accountId, bytes: 2_000 }), { code: 'ACCOUNT_QUOTA_EXHAUSTED' });
        await assert.rejects(reserveAccountQuota(database, { accountId, bytes: 600 }), { code: 'ACCOUNT_DAILY_QUOTA_EXHAUSTED' });
        await assert.rejects(reserveAccountQuota(database, { accountId: randomUUID(), bytes: 10 }), { code: 'ACCOUNT_NOT_FOUND' });
        await assert.rejects(assertAccountWritable(database, randomUUID()), { code: 'ACCOUNT_NOT_FOUND' },
            '账号不存在时只读断言同样明确失败');
        const exhausted = await createAccount(database, { dailyQuotaBytes: 500, dailyUsedBytes: 500 });
        await assert.rejects(assertAccountWritable(database, exhausted), { code: 'ACCOUNT_DAILY_QUOTA_EXHAUSTED' });
        await assert.rejects(reserveAccountQuota(database, { accountId: exhausted, bytes: 10 }), { code: 'ACCOUNT_DAILY_QUOTA_EXHAUSTED' });
    });
});

test('每日配额窗口过期后计数清零，draining 账号不再可写', async () => {
    await withScratchDatabase(async database => {
        const accountId = await createAccount(database, { quotaBytes: 10_000, dailyQuotaBytes: 5_000, dailyUsedBytes: 5_000 });
        await database.query(`UPDATE storage_accounts SET daily_quota_reset_at = now() - interval '1 day' WHERE id = $1`, [accountId]);
        const reservation = await reserveAccountQuota(database, { accountId, bytes: 10 });
        const account = (await database.query(`SELECT daily_transfer_used_bytes, daily_quota_reset_at FROM storage_accounts WHERE id = $1`, [accountId])).rows[0];
        assert.equal(Number(account.daily_transfer_used_bytes), 10, '过期窗口先被清零再计入本次预留');
        assert.equal(new Date(account.daily_quota_reset_at).toISOString().slice(0, 10), new Date().toISOString().slice(0, 10),
            '重置时间推进到当日窗口起点');
        assert.ok(reservation.quotaDate);

        const fresh = await createAccount(database, { dailyQuotaBytes: 5_000, dailyUsedBytes: 5_000 });
        await assert.rejects(reserveAccountQuota(database, { accountId: fresh, bytes: 10 }), { code: 'ACCOUNT_DAILY_QUOTA_EXHAUSTED' });

        const draining = await createAccount(database, { status: 'draining' });
        await assert.rejects(reserveAccountQuota(database, { accountId: draining, bytes: 10 }), { code: 'ACCOUNT_DRAINING' });
        await assert.rejects(assertAccountWritable(database, draining), { code: 'ACCOUNT_DRAINING' });
    });
});

test('分发计划的目标数上限可配置，且同一账号不得超载', async () => {
    await withScratchDatabase(async database => {
        const fixture = await createFixture(database);
        const accounts: string[] = [];
        for (let index = 0; index < MAX_DISTRIBUTION_TARGETS + 1; index++) {
            accounts.push(await createAccount(database, { priority: index + 1 }));
        }
        const sourceRef = { provider: 'baidu' as const, shareId: 'm7-share', fileId: 'm7-file' };
        await assert.rejects(createResourceDistributionPlan({
            candidateId: fixture.candidateId, assetSetId: fixture.setId, sourceRef,
            idempotencyKey: 'm7:too-many-targets', targets: accounts.map(target),
        }, database), { code: 'DISTRIBUTION_TARGET_LIMIT_EXCEEDED' });

        const plan = await createResourceDistributionPlan({
            candidateId: fixture.candidateId, assetSetId: fixture.setId, sourceRef,
            idempotencyKey: 'm7:three-targets', targets: accounts.slice(0, 3).map(target),
        }, database);
        assert.equal(plan.targets.length, 3);
        assert.equal(plan.state, 'QUEUED');

        const shared = await createAccount(database, { maxConcurrentTargets: 2 });
        await assert.rejects(createResourceDistributionPlan({
            candidateId: fixture.candidateId, assetSetId: fixture.setId, sourceRef,
            idempotencyKey: 'm7:shared-account-overload', targets: [0, 1, 2].map(index => target(shared, index)),
        }, database), { code: 'ACCOUNT_TARGET_LIMIT_EXCEEDED' });
        await database.query(`UPDATE storage_accounts SET max_concurrent_targets = 3 WHERE id = $1`, [shared]);
        const relaxed = await createResourceDistributionPlan({
            candidateId: fixture.candidateId, assetSetId: fixture.setId, sourceRef,
            idempotencyKey: 'm7:shared-account-within-limit', targets: [0, 1, 2].map(index => target(shared, index)),
        }, database);
        assert.equal(relaxed.targets.length, 3);

        const previous = process.env.DISTRIBUTION_MAX_TARGETS;
        process.env.DISTRIBUTION_MAX_TARGETS = '2';
        try {
            assert.equal(distributionMaxTargets(), 2);
            await assert.rejects(createResourceDistributionPlan({
                candidateId: fixture.candidateId, assetSetId: fixture.setId, sourceRef,
                idempotencyKey: 'm7:env-limit', targets: accounts.slice(0, 3).map(target),
            }, database), { code: 'DISTRIBUTION_TARGET_LIMIT_EXCEEDED' });
        } finally {
            if (previous === undefined) delete process.env.DISTRIBUTION_MAX_TARGETS;
            else process.env.DISTRIBUTION_MAX_TARGETS = previous;
        }
        assert.equal(distributionMaxTargets(), MAX_DISTRIBUTION_TARGETS);
    });
});

test('生产账号解析在缺少生产实现时给出可追溯失败而不是静默跳过', async () => {
    await withScratchDatabase(async database => {
        registerProductionPanProviders();
        const accountId = await createAccount(database, { type: 'baidu', name: 'production baidu' });
        await createAccount(database, { type: 'quark', status: 'draining', name: 'production quark draining' });
        const resolution = await resolveProductionDistributionAccountsWithFailures(database);
        assert.equal(resolution.accounts.length, 0, '没有生产实现时不得产出可分发账号');
        const reasons = new Map(resolution.failures.map(failure => [failure.accountId, failure.reasonCode]));
        assert.equal(reasons.get(accountId), 'PROVIDER_NOT_IMPLEMENTED');
        assert.ok(resolution.failures.some(failure => failure.reasonCode === 'ACCOUNT_DRAINING'));
        assert.doesNotMatch(JSON.stringify(resolution), /cookie|BDUSS|stoken|extractionCode/i);
    });
});
