import assert from 'node:assert/strict';
import test from 'node:test';
import {
    computeCostAmount,
    CostAccountingError,
    deriveCostIdempotencyKey,
    normalizeScopeKey,
    periodWindow,
    recordCostEntry,
    setBudget,
    validateLimitAmount,
    validateWarnRatio,
    type CostReadDb,
} from './costAccountingService.js';

/**
 * M7 成本台账服务的纯逻辑单元测试（不依赖数据库）。
 *
 * 覆盖：
 * - 金额由服务端按数量 × 单价计算；
 * - 非法输入在触达数据库之前就被拒绝（scope / 成本类别 / 数量 / 归因完整性）；
 * - 告警比例与预算上限的边界；
 * - 预算周期窗口的切分口径（UTC 日 / UTC 自然月）。
 */

/** 不允许触达数据库的句柄：校验必须发生在任何 SQL 之前。 */
function forbiddenDb(): CostReadDb {
    return {
        query: async () => { throw new Error('校验阶段不应触达数据库'); },
    } as unknown as CostReadDb;
}

/** 只允许写预算的假库：setBudget 的校验必须先于 SQL。 */
function forbiddenWriteDb(): Parameters<typeof setBudget>[0] {
    return {
        query: async () => { throw new Error('校验阶段不应触达数据库'); },
        connect: async () => { throw new Error('校验阶段不应开启事务'); },
    } as unknown as Parameters<typeof setBudget>[0];
}

test('computeCostAmount：金额由数量与单价决定，保留 6 位小数', () => {
    assert.equal(computeCostAmount(1024, 0.5), 512);
    assert.equal(computeCostAmount(0, 12.5), 0);
    assert.equal(computeCostAmount(3, 0), 0);
    assert.equal(computeCostAmount(1.5, 2), 3);
    assert.equal(computeCostAmount(0.1, 0.2), 0.02);
    assert.equal(computeCostAmount(1, 0.12345678), 0.123457, '金额按 6 位小数取整，与 numeric(18,6) 对齐');
    assert.throws(() => computeCostAmount(Number.NaN, 1), CostAccountingError);
});

test('normalizeScopeKey：范围键规范化且 global 固定', () => {
    assert.equal(normalizeScopeKey('global', 'global'), 'global');
    assert.equal(normalizeScopeKey('global', 'anything'), 'global');
    const uuid = '11111111-2222-3333-4444-555555555555';
    assert.equal(normalizeScopeKey('source', uuid), `source:${uuid}`);
    assert.equal(normalizeScopeKey('source', `source:${uuid}`), `source:${uuid}`);
    assert.equal(normalizeScopeKey('site', 'default'), 'site:default');
    assert.throws(() => normalizeScopeKey('source', '  '), CostAccountingError);
});

test('periodWindow：按 UTC 日与 UTC 自然月切分', () => {
    const asOf = new Date('2026-12-16T13:45:12.345Z');
    const daily = periodWindow('daily', asOf);
    assert.equal(daily.start.toISOString(), '2026-12-16T00:00:00.000Z');
    assert.equal(daily.end.toISOString(), '2026-12-17T00:00:00.000Z');

    const monthly = periodWindow('monthly', asOf);
    assert.equal(monthly.start.toISOString(), '2026-12-01T00:00:00.000Z');
    assert.equal(monthly.end.toISOString(), '2027-01-01T00:00:00.000Z');

    // 月末边界：1 月 31 日落在 1 月窗口内，结束于 2 月 1 日。
    const january = periodWindow('monthly', new Date('2026-01-31T23:59:59.999Z'));
    assert.equal(january.start.toISOString(), '2026-01-01T00:00:00.000Z');
    assert.equal(january.end.toISOString(), '2026-02-01T00:00:00.000Z');

    // 闰年 2 月：2028-02 有 29 天。
    const february = periodWindow('monthly', new Date('2028-02-10T00:00:00.000Z'));
    assert.equal(february.end.toISOString(), '2028-03-01T00:00:00.000Z');

    assert.throws(() => periodWindow('weekly', asOf), CostAccountingError);
});

test('validateWarnRatio：告警比例必须落在 (0, 1]', () => {
    assert.equal(validateWarnRatio(0.8), 0.8);
    assert.equal(validateWarnRatio(1), 1);
    assert.equal(validateWarnRatio('0.5'), 0.5);
    assert.throws(() => validateWarnRatio(0), CostAccountingError);
    assert.throws(() => validateWarnRatio(-0.1), CostAccountingError);
    assert.throws(() => validateWarnRatio(1.0001), CostAccountingError);
    assert.throws(() => validateWarnRatio('abc'), CostAccountingError);
});

test('validateLimitAmount：预算上限不得为负，0 是显式止损值', () => {
    assert.equal(validateLimitAmount(0), 0);
    assert.equal(validateLimitAmount(12.5), 12.5);
    assert.throws(() => validateLimitAmount(-1), CostAccountingError);
    assert.throws(() => validateLimitAmount('abc'), CostAccountingError);
});

test('recordCostEntry：非法输入在触达数据库之前被拒绝', async () => {
    const base = {
        scopeType: 'source',
        scopeKey: '11111111-2222-3333-4444-555555555555',
        costKind: 'storage',
        quantity: 1024,
        unit: 'bytes',
        recordedBy: 'test:unit',
    };
    const cases: Array<[string, Record<string, unknown>]> = [
        ['scope 类型非法', { ...base, scopeType: 'tenant' }],
        ['成本类别非法', { ...base, costKind: 'gpu-hour' }],
        ['数量为负', { ...base, quantity: -1 }],
        ['单价为负', { ...base, unitPrice: -0.5 }],
        ['数量不是数字', { ...base, quantity: 'abc' }],
        ['单位为空', { ...base, unit: '  ' }],
        ['归因不完整', { ...base, resourceType: 'candidate' }],
        ['资源标识不是 UUID', { ...base, resourceType: 'candidate', resourceId: 'not-a-uuid' }],
        ['记账人为空', { ...base, recordedBy: '' }],
        ['发生时间无效', { ...base, occurredAt: 'not-a-date' }],
        ['明细不是对象', { ...base, detail: ['a'] }],
    ];
    for (const [label, input] of cases) {
        await assert.rejects(
            recordCostEntry(forbiddenDb(), input as never),
            (error: unknown) => {
                assert.ok(error instanceof CostAccountingError, `${label} 应抛 CostAccountingError`);
                assert.equal(error.code, 'INVALID_REQUEST', `${label} 应返回 INVALID_REQUEST`);
                return true;
            },
            label,
        );
    }
});

test('setBudget：非法预算参数在触达数据库之前被拒绝', async () => {
    const base = {
        scopeType: 'global',
        scopeKey: 'global',
        costKind: 'ai_inference',
        period: 'daily',
        limitAmount: 10,
    };
    const cases: Array<[string, Record<string, unknown>]> = [
        ['告警比例越界', { ...base, warnRatio: 1.5 }],
        ['上限为负', { ...base, limitAmount: -1 }],
        ['周期非法', { ...base, period: 'weekly' }],
        ['成本类别非法', { ...base, costKind: 'unknown-kind' }],
        ['状态非法', { ...base, state: 'stopped' }],
        ['失效时间早于生效时间', { ...base, effectiveFrom: '2026-12-10T00:00:00Z', effectiveUntil: '2026-12-01T00:00:00Z' }],
    ];
    for (const [label, input] of cases) {
        await assert.rejects(
            setBudget(forbiddenWriteDb(), input as never),
            (error: unknown) => {
                assert.ok(error instanceof CostAccountingError, `${label} 应抛 CostAccountingError`);
                assert.equal(error.code, 'INVALID_REQUEST', `${label} 应返回 INVALID_REQUEST`);
                return true;
            },
            label,
        );
    }
});

test('deriveCostIdempotencyKey：同一事实同键，不同请求号不同键', () => {
    const base = {
        scopeType: 'source',
        scopeKey: 'source:11111111-2222-3333-4444-555555555555',
        costKind: 'bandwidth',
        resourceType: null,
        resourceId: null,
        quantity: 100,
        unit: 'bytes',
        unitPrice: 0.5,
        currency: 'CNY',
        requestId: 'req-1',
        occurredAt: new Date('2026-12-16T08:00:00.000Z'),
    };
    const first = deriveCostIdempotencyKey(base);
    const second = deriveCostIdempotencyKey({ ...base });
    assert.equal(first, second, '同一事实必须派生同一个幂等键');
    assert.notEqual(first, deriveCostIdempotencyKey({ ...base, requestId: 'req-2' }), '不同请求号不得互相折叠');
    assert.notEqual(first, deriveCostIdempotencyKey({
        ...base,
        occurredAt: new Date('2026-12-17T08:00:00.000Z'),
    }), '不同周期不得互相折叠');
});
