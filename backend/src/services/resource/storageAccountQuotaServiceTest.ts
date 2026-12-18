import assert from 'node:assert/strict';
import test from 'node:test';
import {
    classifyAccountAvailability,
    isDailyQuotaExpired,
    releaseAccountQuota,
    reserveAccountQuota,
    selectAccountsForDistribution,
    StorageAccountQuotaError,
    type StorageAccountQuotaRow,
} from './storageAccountQuotaService.js';

/**
 * M7-S2 账号配额服务单测（纯逻辑，不连数据库）。
 *
 * 覆盖：可分配性判定、优先级顺序、每日配额重置边界、错误码稳定性与入参校验。
 */

const DAY = '2026-12-18';

function row(overrides: Partial<StorageAccountQuotaRow> = {}): StorageAccountQuotaRow {
    return {
        id: '11111111-1111-4111-8111-111111111111',
        name: '账号 A',
        type: 'baidu',
        is_active: true,
        status: 'active',
        priority: 100,
        max_concurrent_targets: 2,
        quota_bytes: null,
        used_bytes: 0,
        daily_transfer_quota_bytes: null,
        daily_transfer_used_bytes: 0,
        daily_quota_reset_at: `${DAY}T00:00:00.000Z`,
        ...overrides,
    };
}

test('可用性判定：状态与启用位优先于配额', () => {
    assert.equal(classifyAccountAvailability(row(), DAY), null);
    assert.equal(classifyAccountAvailability(row({ status: 'draining' }), DAY), 'ACCOUNT_DRAINING');
    assert.equal(classifyAccountAvailability(row({ status: 'disabled' }), DAY), 'ACCOUNT_DISABLED');
    assert.equal(classifyAccountAvailability(row({ status: null }), DAY), null, '缺省状态按 active 处理');
    assert.equal(classifyAccountAvailability(row({ is_active: false }), DAY), 'ACCOUNT_DISABLED');
    assert.equal(classifyAccountAvailability(row({ is_active: null }), DAY), null, '未探测过的账号不算停用');
});

test('可用性判定：容量与每日流量用尽分别给出稳定错误码', () => {
    assert.equal(classifyAccountAvailability(row({ quota_bytes: '100', used_bytes: '100' }), DAY), 'ACCOUNT_QUOTA_EXHAUSTED');
    assert.equal(classifyAccountAvailability(row({ quota_bytes: '100', used_bytes: '99' }), DAY), null);
    assert.equal(classifyAccountAvailability(row({ quota_bytes: null, used_bytes: '999999' }), DAY), null, '未设上限的账号不受容量限制');
    assert.equal(classifyAccountAvailability(row({
        daily_transfer_quota_bytes: '500', daily_transfer_used_bytes: '500',
    }), DAY), 'ACCOUNT_DAILY_QUOTA_EXHAUSTED');
    assert.equal(classifyAccountAvailability(row({
        daily_transfer_quota_bytes: '500', daily_transfer_used_bytes: '499',
    }), DAY), null);
});

test('每日配额窗口过期后当日计数按零计算', () => {
    assert.equal(isDailyQuotaExpired(`${DAY}T00:00:00.000Z`, DAY), false);
    assert.equal(isDailyQuotaExpired('2026-12-17T23:59:59.000Z', DAY), true);
    assert.equal(isDailyQuotaExpired('2026-12-19T00:00:00.000Z', DAY), false);
    assert.equal(isDailyQuotaExpired(null, DAY), true);
    assert.equal(isDailyQuotaExpired('not-a-date', DAY), true);
    assert.equal(classifyAccountAvailability(row({
        daily_transfer_quota_bytes: '500',
        daily_transfer_used_bytes: '500',
        daily_quota_reset_at: '2026-12-17T23:59:59.000Z',
    }), DAY), null, '窗口过期后当日流量不算用尽');
});

test('挑选入参非法时明确失败（INVALID_QUOTA_REQUEST）', async () => {
    await assert.rejects(selectAccountsForDistribution(undefined as never, { provider: '', count: 1 }),
        { code: 'INVALID_QUOTA_REQUEST', statusCode: 400 });
    await assert.rejects(selectAccountsForDistribution(undefined as never, { provider: 'baidu', count: 0 }),
        { code: 'INVALID_QUOTA_REQUEST' });
    await assert.rejects(selectAccountsForDistribution(undefined as never, { provider: 'baidu', count: 65 }),
        { code: 'INVALID_QUOTA_REQUEST' });
});

test('预留与释放的入参校验在触库前失败', async () => {
    await assert.rejects(reserveAccountQuota(undefined as never, { accountId: 'not-a-uuid', bytes: 10 }),
        { code: 'INVALID_QUOTA_REQUEST' });
    await assert.rejects(reserveAccountQuota(undefined as never, {
        accountId: '11111111-1111-4111-8111-111111111111', bytes: 0,
    }), { code: 'INVALID_QUOTA_REQUEST' });
    await assert.rejects(reserveAccountQuota(undefined as never, {
        accountId: '11111111-1111-4111-8111-111111111111', bytes: 1.5,
    }), { code: 'INVALID_QUOTA_REQUEST' });
    await assert.rejects(releaseAccountQuota(undefined as never, {
        accountId: '11111111-1111-4111-8111-111111111111', bytes: -1, committed: false,
    }), { code: 'INVALID_QUOTA_REQUEST' });
});

test('错误对象带稳定错误码与不可分配原因清单', () => {
    const error = new StorageAccountQuotaError('quota', 'ACCOUNT_QUOTA_EXHAUSTED', 409, [{
        accountId: '11111111-1111-4111-8111-111111111111',
        accountName: '账号 A',
        provider: 'baidu',
        reasonCode: 'ACCOUNT_QUOTA_EXHAUSTED',
        detail: '账号容量上限已用尽',
    }]);
    assert.equal(error.code, 'ACCOUNT_QUOTA_EXHAUSTED');
    assert.equal(error.statusCode, 409);
    assert.equal(error.failures.length, 1);
    assert.equal(error.failures[0].reasonCode, 'ACCOUNT_QUOTA_EXHAUSTED');
});
