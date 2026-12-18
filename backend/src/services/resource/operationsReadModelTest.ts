import assert from 'node:assert/strict';
import test from 'node:test';
import {
    buildIncidentFingerprint,
    computeIncidentSeverity,
    OperationIncidentError,
} from './operationIncidentService.js';
import { getOperationsOverview, OperationsMetricsError } from './operationsMetricsService.js';

/**
 * M3 运维事件台账与指标看板的纯逻辑验收（不需要数据库）。
 *
 * 覆盖工作台契约 §4.1（按根因聚合，不为每条消息制造独立红点）与
 * §2.2（无法确认的数量显示未知，禁止填 0）的口径规则。
 */

test('buildIncidentFingerprint：同一根因落到同一指纹，不同依赖或对象分开', () => {
    const base = { siteKey: 'default', stage: 'SHARE_HEALTH', category: 'SHARE_EXPIRED' };
    const first = buildIncidentFingerprint(base);
    const second = buildIncidentFingerprint({ ...base });
    assert.equal(first, second, '相同根因必须聚合到同一事件');
    assert.match(first, /^sha256:[0-9a-f]{64}$/);

    assert.notEqual(first, buildIncidentFingerprint({ ...base, dependency: 'account-a' }));
    assert.notEqual(first, buildIncidentFingerprint({ ...base, dependency: 'account-b' }));
    assert.notEqual(first, buildIncidentFingerprint({ ...base, scopeRef: 'target-1' }));
    assert.notEqual(first, buildIncidentFingerprint({ ...base, siteKey: 'site-b' }));
});

test('buildIncidentFingerprint：指纹不含账号凭据或链接原文', () => {
    const fingerprint = buildIncidentFingerprint({
        siteKey: 'default',
        stage: 'SHARE_HEALTH',
        category: 'SHARE_EXPIRED',
        dependency: 'https://pan.baidu.com/s/abcdef?pwd=1234',
    });
    assert.doesNotMatch(fingerprint, /pan\.baidu\.com/);
    assert.doesNotMatch(fingerprint, /1234/);
});

test('computeIncidentSeverity：有不可下载对象时升级为 critical', () => {
    assert.equal(computeIncidentSeverity({}), 'info');
    assert.equal(computeIncidentSeverity({ impact: { affectedWorks: 1 } }), 'info');
    assert.equal(computeIncidentSeverity({ impact: { affectedWorks: 3 } }), 'warn');
    assert.equal(computeIncidentSeverity({ impact: { unavailableWorks: 1 } }), 'critical');
    assert.equal(computeIncidentSeverity({ explicit: 'warn', impact: { unavailableWorks: 9 } }), 'warn');
});

test('getOperationsOverview：非法统计窗口被拒绝', async () => {
    const failing = getOperationsOverview({ windowDays: 0 }, {} as never);
    await assert.rejects(failing, (error: unknown) => {
        assert.ok(error instanceof OperationsMetricsError);
        assert.equal(error.code, 'INVALID_REQUEST');
        return true;
    });
});

test('getOperationsOverview：数据源不可用时指标为 unavailable 而不是 0', async () => {
    const failingDb = {
        query: async () => { throw new Error('relation "resource_candidates" does not exist'); },
    };
    const overview = await getOperationsOverview({}, failingDb as never);
    const metric = overview.business.find(item => item.key === 'auto_processing_success_rate');
    assert.ok(metric);
    assert.equal(metric.dataStatus, 'unavailable');
    assert.equal(metric.value, null, '不可用时不得用 0 冒充正常');
    assert.equal(metric.reasonCode, 'METRIC_SOURCE_UNAVAILABLE');
    assert.equal(overview.dataStatus, 'unavailable', '所有指标都不可用时整体不可用');
});

test('getOperationsOverview：口径固定为业务指标优先、技术指标在后', async () => {
    const failingDb = { query: async () => { throw new Error('unavailable'); } };
    const overview = await getOperationsOverview({}, failingDb as never);
    assert.ok(overview.business.length >= 8, '业务运营指标至少覆盖总方案 §12.3 的八项');
    assert.ok(overview.sections.length >= 5);
    for (const section of overview.sections) {
        assert.equal(section.dataStatus, 'unavailable');
        assert.equal(section.lastSuccessAt, null);
    }
    const keys = overview.business.map(item => item.key);
    assert.deepEqual(keys.slice(0, 3), [
        'daily_valid_new_resources',
        'cross_source_duplicate_rate',
        'auto_processing_success_rate',
    ]);
});

test('OperationIncidentError：保留状态码与错误码', () => {
    const error = new OperationIncidentError('事件不存在', 404, 'INCIDENT_NOT_FOUND');
    assert.equal(error.statusCode, 404);
    assert.equal(error.code, 'INCIDENT_NOT_FOUND');
    assert.ok(error instanceof Error);
});
