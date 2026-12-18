import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Pool } from 'pg';
import { withScratchDatabaseVersions } from '../../db/scratchDatabase.js';
import {
    assertBudgetAvailable,
    CostAccountingError,
    getBudgetStatus,
    listCostEntries,
    recordCostEntry,
    setBudget,
} from './costAccountingService.js';
import {
    getOperationsOverview,
    listMetricSnapshots,
    snapshotOperationsMetrics,
} from './operationsMetricsService.js';

/**
 * M7 成本台账与指标下钻的数据库集成验收（隔离 PostgreSQL 16）。
 *
 * 覆盖：
 * - 成本条目写入后预算消耗按周期窗口聚合正确；
 * - 超预算明确失败并抛 BUDGET_EXHAUSTED（绝不静默通过）；
 * - 幂等：同一条成本事实重复记账不重复累计；
 * - 指标下钻按来源生效，且快照 scope_key 不再恒为 'global'；
 * - 历史遗留的 'global' 快照仍然可读；
 * - 迁移表的 CHECK 与 UNIQUE 约束确实生效。
 *
 * 说明：使用 withScratchDatabaseVersions 只应用稳定前缀与本分支迁移，
 * 不会被其他并行任务的在途迁移干扰。
 */

const VERSIONS = ['2026121617'];
const PREFIX_THROUGH = '2026121614';

/** 只应用稳定前缀（到 M6）与本切片迁移的临时库。 */
function withM7Database(operation: (database: Pool) => Promise<void>): Promise<void> {
    return withScratchDatabaseVersions(VERSIONS, operation, { prefixThrough: PREFIX_THROUGH });
}

interface Fixture {
    sourceA: string;
    sourceB: string;
    candidateA: string;
    candidateB: string;
    accountA: string;
    accountB: string;
}

async function prepareFixture(database: Pool): Promise<Fixture> {
    const accountA = await database.query(
        `INSERT INTO storage_accounts (type, name, config, is_active) VALUES ('quark', '账号A', '{}', true) RETURNING id`,
    );
    const accountB = await database.query(
        `INSERT INTO storage_accounts (type, name, config) VALUES ('quark', '账号B', '{}') RETURNING id`,
    );
    const sourceA = await database.query(
        `INSERT INTO resource_sources (kind, name) VALUES ('test', '来源A') RETURNING id`,
    );
    const sourceB = await database.query(
        `INSERT INTO resource_sources (kind, name) VALUES ('test', '来源B') RETURNING id`,
    );
    const candidateA = await database.query(
        `INSERT INTO resource_candidates (source_id, external_key, title, resource_type, status)
         VALUES ($1, $2, '资源A', 'video', 'approved') RETURNING id`,
        [sourceA.rows[0].id, `candidate-a-${randomUUID()}`],
    );
    const candidateB = await database.query(
        `INSERT INTO resource_candidates (source_id, external_key, title, resource_type, status)
         VALUES ($1, $2, '资源B', 'video', 'approved') RETURNING id`,
        [sourceB.rows[0].id, `candidate-b-${randomUUID()}`],
    );
    // 资源A 有一个健康下载入口（计入已验证资源），资源B 的入口是失效的（不计入）。
    await database.query(
        `INSERT INTO resource_share_health_states (share_key, share_scope, provider, account_id, candidate_id, state, last_result)
         VALUES ($1, 'DISTRIBUTION', 'quark', $2, $3, 'HEALTHY', 'HEALTHY')`,
        [`dist:quark:a:${randomUUID()}`, accountA.rows[0].id, candidateA.rows[0].id],
    );
    await database.query(
        `INSERT INTO resource_share_health_states (share_key, share_scope, provider, account_id, candidate_id, state, last_result)
         VALUES ($1, 'DISTRIBUTION', 'quark', $2, $3, 'BROKEN', 'LINK_EXPIRED')`,
        [`dist:quark:b:${randomUUID()}`, accountB.rows[0].id, candidateB.rows[0].id],
    );
    return {
        sourceA: String(sourceA.rows[0].id),
        sourceB: String(sourceB.rows[0].id),
        candidateA: String(candidateA.rows[0].id),
        candidateB: String(candidateB.rows[0].id),
        accountA: String(accountA.rows[0].id),
        accountB: String(accountB.rows[0].id),
    };
}

test('成本台账：记账后预算消耗按周期窗口聚合，超预算明确失败', async () => {
    if (!process.env.DATABASE_URL) return;
    await withM7Database(async database => {
        const fixture = await prepareFixture(database);
        const scopeKey = `source:${fixture.sourceA}`;

        await setBudget(database, {
            scopeType: 'source',
            scopeKey: fixture.sourceA,
            costKind: 'storage',
            period: 'daily',
            limitAmount: 100,
            warnRatio: 0.8,
            actor: 'test:db',
            reason: '存储预算',
        });

        const entry = await recordCostEntry(database, {
            scopeType: 'source',
            scopeKey: fixture.sourceA,
            costKind: 'storage',
            quantity: 1000,
            unit: 'bytes',
            unitPrice: 0.05,
            recordedBy: 'test:db',
            requestId: 'req-storage-1',
        });
        assert.equal(entry.amount, 50, '金额必须由服务端按数量 × 单价计算');
        assert.equal(entry.scopeKey, scopeKey);
        assert.equal(entry.currency, 'CNY');

        let status = await getBudgetStatus(database, {
            scopeType: 'source', scopeKey: fixture.sourceA, costKind: 'storage', period: 'daily',
        });
        assert.equal(status.consumedAmount, 50);
        assert.equal(status.limitAmount, 100);
        assert.equal(status.ratio, 0.5);
        assert.equal(status.exhausted, false);
        assert.equal(status.warning, false);
        assert.equal(status.entries, 1);

        await recordCostEntry(database, {
            scopeType: 'source',
            scopeKey: fixture.sourceA,
            costKind: 'storage',
            quantity: 600,
            unit: 'bytes',
            unitPrice: 0.05,
            recordedBy: 'test:db',
            requestId: 'req-storage-2',
        });
        status = await getBudgetStatus(database, {
            scopeType: 'source', scopeKey: fixture.sourceA, costKind: 'storage', period: 'daily',
        });
        assert.equal(status.consumedAmount, 80);
        assert.equal(status.warning, true, '达到告警线必须提示');
        assert.equal(status.exhausted, false, '告警不等于停写');

        // 再写 25：消耗 105 > 上限 100。
        await recordCostEntry(database, {
            scopeType: 'source',
            scopeKey: fixture.sourceA,
            costKind: 'storage',
            quantity: 500,
            unit: 'bytes',
            unitPrice: 0.05,
            recordedBy: 'test:db',
            requestId: 'req-storage-3',
        });
        status = await getBudgetStatus(database, {
            scopeType: 'source', scopeKey: fixture.sourceA, costKind: 'storage', period: 'daily',
        });
        assert.equal(status.consumedAmount, 105);
        assert.equal(status.exhausted, true);
        assert.equal(status.state, 'exhausted');

        await assert.rejects(
            assertBudgetAvailable(database, {
                scopeType: 'source', scopeKey: fixture.sourceA, costKind: 'storage',
                period: 'daily', amount: 1,
            }),
            (error: unknown) => {
                assert.ok(error instanceof CostAccountingError);
                assert.equal(error.code, 'BUDGET_EXHAUSTED');
                assert.equal(error.statusCode, 409);
                return true;
            },
            '超预算必须明确失败',
        );

        // 另一个成本类别不受影响：预算按 scope + 成本类别隔离。
        const otherKind = await getBudgetStatus(database, {
            scopeType: 'source', scopeKey: fixture.sourceA, costKind: 'bandwidth', period: 'daily',
        });
        assert.equal(otherKind.configured, false, '未配置的预算不得凭空出现');
        assert.equal(otherKind.consumedAmount, 0);
        assert.equal(otherKind.exhausted, false);
        await assert.doesNotReject(assertBudgetAvailable(database, {
            scopeType: 'source', scopeKey: fixture.sourceA, costKind: 'bandwidth',
            period: 'daily', amount: 1000,
        }));

        // 上限为 0 是显式止损：该 scope 的该成本类别一律停写。
        await setBudget(database, {
            scopeType: 'source',
            scopeKey: fixture.sourceA,
            costKind: 'transcode',
            period: 'daily',
            limitAmount: 0,
        });
        const stopped = await getBudgetStatus(database, {
            scopeType: 'source', scopeKey: fixture.sourceA, costKind: 'transcode', period: 'daily',
        });
        assert.equal(stopped.limitAmount, 0);
        assert.equal(stopped.exhausted, true, '上限为 0 必须视为已耗尽');
        await assert.rejects(
            assertBudgetAvailable(database, {
                scopeType: 'source', scopeKey: fixture.sourceA, costKind: 'transcode',
                period: 'daily', amount: 1,
            }),
            (error: unknown) => {
                assert.ok(error instanceof CostAccountingError);
                assert.equal(error.code, 'BUDGET_EXHAUSTED');
                return true;
            },
        );
    });
});

test('成本台账：幂等记账不重复累计预算消耗', async () => {
    if (!process.env.DATABASE_URL) return;
    await withM7Database(async database => {
        const fixture = await prepareFixture(database);
        await setBudget(database, {
            scopeType: 'source',
            scopeKey: fixture.sourceA,
            costKind: 'bandwidth',
            period: 'daily',
            limitAmount: 1000,
        });

        const input = {
            scopeType: 'source',
            scopeKey: fixture.sourceA,
            costKind: 'bandwidth',
            quantity: 1000,
            unit: 'bytes',
            unitPrice: 0.01,
            recordedBy: 'test:db',
            requestId: 'req-bandwidth-1',
        };
        const first = await recordCostEntry(database, input);
        const second = await recordCostEntry(database, input);
        assert.equal(first.id, second.id, '同一条成本事实只保留一行');
        const status = await getBudgetStatus(database, {
            scopeType: 'source', scopeKey: fixture.sourceA, costKind: 'bandwidth', period: 'daily',
        });
        assert.equal(status.entries, 1);
        assert.equal(status.consumedAmount, 10, '重复记账不得重复累加预算消耗');

        // 显式幂等键：同键折叠，不同键各自保留。
        const explicit = {
            ...input,
            requestId: null,
            idempotencyKey: `transfer-${randomUUID()}`,
        };
        const third = await recordCostEntry(database, explicit);
        const fourth = await recordCostEntry(database, explicit);
        assert.equal(third.id, fourth.id);
        const listed = await listCostEntries(database, {
            scopeType: 'source',
            scopeKey: `source:${fixture.sourceA}`,
            costKind: 'bandwidth',
        });
        assert.equal(listed.total, 2, '两条不同的事实各自保留');
        assert.equal(listed.items.length, 2);
    });
});

test('预算：人工暂停只影响该 scope 的相关任务', async () => {
    if (!process.env.DATABASE_URL) return;
    await withM7Database(async database => {
        const fixture = await prepareFixture(database);
        await setBudget(database, {
            scopeType: 'source',
            scopeKey: fixture.sourceA,
            costKind: 'ai_inference',
            period: 'monthly',
            limitAmount: 500,
            state: 'paused',
            actor: 'test:db',
            reason: '人工止损',
        });
        const status = await getBudgetStatus(database, {
            scopeType: 'source', scopeKey: fixture.sourceA, costKind: 'ai_inference', period: 'monthly',
        });
        assert.equal(status.state, 'paused');
        await assert.rejects(
            assertBudgetAvailable(database, {
                scopeType: 'source', scopeKey: fixture.sourceA, costKind: 'ai_inference',
                period: 'monthly', amount: 1,
            }),
            (error: unknown) => {
                assert.ok(error instanceof CostAccountingError);
                assert.equal(error.code, 'BUDGET_PAUSED');
                return true;
            },
        );
        // 预算变更写审计。
        const audits = await database.query(
            `SELECT action, actor_id, reason FROM resource_audit_events WHERE entity_type = 'scale_budget'`,
        );
        assert.equal(audits.rows.length, 1);
        assert.equal(audits.rows[0].action, 'set_scale_budget');
        assert.equal(audits.rows[0].actor_id, 'test:db');
    });
});

test('指标下钻：按来源过滤的成本指标与已验证资源数生效', async () => {
    if (!process.env.DATABASE_URL) return;
    await withM7Database(async database => {
        const fixture = await prepareFixture(database);
        await recordCostEntry(database, {
            scopeType: 'source',
            scopeKey: fixture.sourceA,
            costKind: 'storage',
            quantity: 1000,
            unit: 'bytes',
            unitPrice: 0.05,
            recordedBy: 'test:db',
        });
        await recordCostEntry(database, {
            scopeType: 'source',
            scopeKey: fixture.sourceB,
            costKind: 'storage',
            quantity: 1000,
            unit: 'bytes',
            unitPrice: 0.02,
            recordedBy: 'test:db',
        });
        await recordCostEntry(database, {
            scopeType: 'source',
            scopeKey: fixture.sourceA,
            costKind: 'manual_time',
            quantity: 30,
            unit: 'minutes',
            recordedBy: 'test:db',
        });

        const scopedA = await getOperationsOverview({
            scopeType: 'source',
            scopeKey: `source:${fixture.sourceA}`,
            windowDays: 30,
        }, database);
        assert.equal(scopedA.scope.scopeType, 'source');
        assert.equal(scopedA.scope.scopeKey, `source:${fixture.sourceA}`);

        const costA = scopedA.business.find(metric => metric.key === 'cost_per_verified_resource');
        assert.ok(costA);
        assert.equal(costA.dataStatus, 'fresh');
        assert.equal(costA.unit, 'cny');
        assert.equal(costA.numerator, 50, '来源A 的成本只统计来源A 的台账');
        assert.equal(costA.denominator, 1, '来源A 只有一个带健康入口的已验证资源');
        assert.equal(costA.value, 50);

        const manualA = scopedA.business.find(metric => metric.key === 'manual_minutes_per_verified_resource');
        assert.ok(manualA);
        assert.equal(manualA.unit, 'minutes');
        assert.equal(manualA.numerator, 30);
        assert.equal(manualA.denominator, 1);
        assert.equal(manualA.value, 30);

        const scopedB = await getOperationsOverview({
            sourceId: fixture.sourceB,
            windowDays: 30,
        }, database);
        const costB = scopedB.business.find(metric => metric.key === 'cost_per_verified_resource');
        assert.ok(costB);
        assert.equal(costB.numerator, 20);
        assert.equal(costB.denominator, 0, '来源B 的入口已失效，不计入已验证资源');
        assert.equal(costB.value, null, '分母为 0 时必须显示未知而不是 0');
    });
});

test('指标快照：scope_key 不再恒为 global，历史 global 记录仍可读', async () => {
    if (!process.env.DATABASE_URL) return;
    await withM7Database(async database => {
        const fixture = await prepareFixture(database);
        // 历史遗留的全站口径快照。
        await database.query(
            `INSERT INTO resource_operational_metric_snapshots
                (snapshot_date, metric_key, scope_key, value, numerator, denominator, unit, data_status, detail)
             VALUES ('2026-12-15', 'daily_valid_new_resources', 'global', 3, 3, NULL, 'count', 'fresh', '{}')`,
        );

        await snapshotOperationsMetrics('2026-12-16', database, {
            scopeType: 'source',
            scopeKey: `source:${fixture.sourceA}`,
        });
        const scoped = await listMetricSnapshots({ date: '2026-12-16' }, database);
        assert.ok(scoped.length > 0);
        assert.ok(scoped.every(row => row.scopeKey === `source:${fixture.sourceA}`), '快照必须写入实际 scope');
        assert.ok(scoped.some(row => row.metricKey === 'cost_per_verified_resource'), '新指标必须进入快照');

        // 不带过滤时历史 'global' 行仍然可读。
        const all = await listMetricSnapshots({}, database);
        const legacy = all.find(row => row.snapshotDate === '2026-12-15');
        assert.ok(legacy, '历史 global 快照必须仍然可读');
        assert.equal(legacy.scopeKey, 'global');
        assert.equal(legacy.legacyGlobal, true);

        // 按 scope 过滤时历史 'global' 行也不被排除。
        const filtered = await listMetricSnapshots({ scopeKey: `source:${fixture.sourceA}` }, database);
        assert.ok(filtered.some(row => row.scopeKey === 'global' && row.legacyGlobal), '历史 global 行不得被过滤掉');
        assert.ok(filtered.some(row => row.scopeKey === `source:${fixture.sourceA}`));
    });
});

test('成本台账：迁移表的 CHECK 与 UNIQUE 约束生效', async () => {
    if (!process.env.DATABASE_URL) return;
    await withM7Database(async database => {
        await assert.rejects(
            database.query(
                `INSERT INTO resource_cost_entries
                    (scope_type, scope_key, cost_kind, quantity, unit, recorded_by)
                 VALUES ('global', 'global', 'storage', -1, 'bytes', 'test')`,
            ),
            '负数量必须被拒绝',
        );
        await assert.rejects(
            database.query(
                `INSERT INTO resource_cost_entries
                    (scope_type, scope_key, cost_kind, quantity, unit, recorded_by)
                 VALUES ('tenant', 'global', 'storage', 1, 'bytes', 'test')`,
            ),
            '非法 scope 类型必须被拒绝',
        );
        await assert.rejects(
            database.query(
                `INSERT INTO resource_cost_entries
                    (scope_type, scope_key, cost_kind, quantity, unit, recorded_by, resource_type)
                 VALUES ('global', 'global', 'storage', 1, 'bytes', 'test', 'candidate')`,
            ),
            '归因不完整必须被拒绝',
        );
        await assert.rejects(
            database.query(
                `INSERT INTO resource_scale_budgets (scope_type, scope_key, cost_kind, period, limit_amount, warn_ratio)
                 VALUES ('global', 'global', 'storage', 'daily', 10, 1.5)`,
            ),
            '越界告警比例必须被拒绝',
        );
        await assert.rejects(
            database.query(
                `INSERT INTO resource_scale_budgets (scope_type, scope_key, cost_kind, period, limit_amount)
                 VALUES ('global', 'global', 'storage', 'weekly', 10)`,
            ),
            '非法周期必须被拒绝',
        );
        await database.query(
            `INSERT INTO resource_scale_budgets (scope_type, scope_key, cost_kind, period, limit_amount)
             VALUES ('global', 'global', 'storage', 'daily', 10)`,
        );
        await assert.rejects(
            database.query(
                `INSERT INTO resource_scale_budgets (scope_type, scope_key, cost_kind, period, limit_amount)
                 VALUES ('global', 'global', 'storage', 'daily', 20)`,
            ),
            '同一 scope + 类别 + 周期只能有一条预算',
        );
    });
});
