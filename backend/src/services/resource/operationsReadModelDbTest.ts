import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool } from 'pg';
import { withScratchDatabaseVersions } from '../../db/scratchDatabase.js';
import {
    acknowledgeIncident,
    createActionReceipt,
    getActionReceipt,
    getIncident,
    listIncidents,
    markIncidentRecovered,
    recordIncident,
    updateActionReceipt,
} from './operationIncidentService.js';
import {
    getOperationsOverview,
    listMetricSnapshots,
    snapshotOperationsMetrics,
} from './operationsMetricsService.js';

/**
 * M3 运维事件台账与指标看板的数据库集成验收（隔离 PostgreSQL 16）。
 *
 * 覆盖工作台契约 §4.1（同一根因合并、恢复后开启新周期）、§4.2（未确认恢复不得写成已恢复）、
 * §7.2（重复点击返回原收据）与 §2.2（未知数量不填 0）。
 */

const VERSIONS = [
    '2026121601', '2026121602', '2026121603', '2026121604', '2026121605',
    '2026121606', '2026121607', '2026121608', '2026121609', '2026121610',
    // M7 成本台账：指标看板新增的成本类指标读取 resource_cost_entries。
    '2026121617',
];

test('运维事件：同一根因合并、恢复后开启新周期、恢复必须有证据', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabaseVersions(VERSIONS, async database => {
        const first = await recordIncident({
            siteKey: 'default',
            stage: 'SHARE_HEALTH',
            category: 'SHARE_EXPIRED',
            title: '夸克分享失效',
            reasonCode: 'SHARE_EXPIRED',
            impact: { affectedWorks: 2, unavailableWorks: 1 },
            members: [{ scopeType: 'share', scopeRef: 'dist:quark:target-1', impactKind: 'unavailable' }],
        }, database);
        assert.equal(first.created, true);
        assert.equal(first.incident.severity, 'critical');
        assert.equal(first.incident.memberCount, 1);

        // 同一根因再次出现：更新原事件而不是新建
        const second = await recordIncident({
            siteKey: 'default',
            stage: 'SHARE_HEALTH',
            category: 'SHARE_EXPIRED',
            title: '夸克分享失效',
            reasonCode: 'SHARE_EXPIRED',
            impact: { affectedWorks: 3, unavailableWorks: 1 },
            members: [{ scopeType: 'share', scopeRef: 'dist:quark:target-1', impactKind: 'unavailable' }],
        }, database);
        assert.equal(second.created, false);
        assert.equal(second.incident.id, first.incident.id);
        assert.equal(second.incident.occurrences, 2);
        assert.equal(second.incident.memberCount, 1, '同一受影响对象不应重复成行');

        // 不同账号的同类型故障必须分开
        const other = await recordIncident({
            siteKey: 'default',
            stage: 'SHARE_HEALTH',
            category: 'SHARE_EXPIRED',
            title: '百度分享失效',
            reasonCode: 'SHARE_EXPIRED',
            dependency: 'account-b',
        }, database);
        assert.equal(other.created, true);
        assert.notEqual(other.incident.id, first.incident.id);

        const list = await listIncidents({}, database);
        assert.equal(list.length, 2);

        const acknowledged = await acknowledgeIncident(first.incident.id, database, { actor: 'web:operator', note: '接手' });
        assert.equal(acknowledged.state, 'acknowledged');
        assert.equal(acknowledged.owner, null);

        // 未核验不得写成已恢复
        await assert.rejects(
            markIncidentRecovered(first.incident.id, database, { actor: 'web:operator', evidence: {} }),
            (error: unknown) => {
                assert.equal((error as { code?: string }).code, 'INCIDENT_RECOVERY_EVIDENCE_REQUIRED');
                return true;
            },
        );
        await assert.rejects(
            markIncidentRecovered(first.incident.id, database, { actor: 'web:operator', evidence: { verified: true }, verified: false }),
            (error: unknown) => {
                assert.equal((error as { code?: string }).code, 'INCIDENT_RECOVERY_NOT_VERIFIED');
                return true;
            },
        );

        // 没有核验器时必须拒绝：不允许用人工说明代替真实核对。
        await assert.rejects(
            markIncidentRecovered(first.incident.id, database, {
                actor: 'web:operator',
                evidence: { readbackAt: new Date().toISOString(), entryRestored: true },
            }),
            (error: unknown) => {
                assert.equal((error as { code?: string }).code, 'INCIDENT_RECOVERY_VERIFICATION_REQUIRED');
                return true;
            },
        );

        // 核验未通过时同样不得恢复。
        await assert.rejects(
            markIncidentRecovered(first.incident.id, database, {
                actor: 'web:operator',
                evidence: { readbackAt: new Date().toISOString(), entryRestored: true },
            }, {
                verifier: async () => ({ verified: false, reasonCode: 'SHARE_NOT_RECOVERED', detail: {} }),
            }),
            (error: unknown) => {
                assert.equal((error as { code?: string }).code, 'INCIDENT_RECOVERY_NOT_VERIFIED');
                return true;
            },
        );

        const recovered = await markIncidentRecovered(first.incident.id, database, {
            actor: 'web:operator',
            evidence: { readbackAt: new Date().toISOString(), entryRestored: true },
        }, {
            verifier: async () => ({ verified: true, reasonCode: 'SHARE_HEALTHY', detail: { shareKey: 'dist:quark:target-1' } }),
        });
        assert.equal(recovered.state, 'recovered');
        const recoveredDetail = await getIncident(first.incident.id, database);
        assert.ok(recoveredDetail);
        assert.ok(recoveredDetail.recoveredAt);
        // 恢复证据由服务端核验写入，不是人工填写的说明。
        const verification = (recoveredDetail.recoveryEvidence as { verification?: { verified?: boolean; reasonCode?: string } }).verification;
        assert.equal(verification?.verified, true);
        assert.equal(verification?.reasonCode, 'SHARE_HEALTHY');

        // 恢复后同一根因再次发生 → 新周期并关联上一周期
        const reopened = await recordIncident({
            siteKey: 'default',
            stage: 'SHARE_HEALTH',
            category: 'SHARE_EXPIRED',
            title: '夸克分享再次失效',
            reasonCode: 'SHARE_EXPIRED',
        }, database);
        assert.equal(reopened.created, true);
        assert.equal(reopened.reopened, true);
        assert.equal(reopened.incident.recoveryCycle, 2);
        const detail = await getIncident(reopened.incident.id, database);
        assert.ok(detail);
        assert.equal(detail.previousIncidentId, first.incident.id);
    });
});

test('操作收据：重复点击返回原收据，进度可继续查看', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabaseVersions(VERSIONS, async database => {
        const first = await createActionReceipt({
            receiptKey: 'rebuild-share:target-1:rev-3',
            actionCode: 'REBUILD_SHARE',
            actor: 'web:operator',
            scopeType: 'share',
            scopeId: '22222222-2222-4222-8222-222222222222',
            requestSummary: { shareKey: 'dist:quark:target-1' },
        }, database);
        assert.equal(first.created, true);
        assert.equal(first.receipt.state, 'accepted');

        const repeat = await createActionReceipt({
            receiptKey: 'rebuild-share:target-1:rev-3',
            actionCode: 'REBUILD_SHARE',
            actor: 'web:operator',
            scopeType: 'share',
            requestId: 'req-2',
        }, database);
        assert.equal(repeat.created, false, '重复点击不得新建收据');
        assert.equal(repeat.receipt.id, first.receipt.id);

        const updated = await updateActionReceipt('rebuild-share:target-1:rev-3', {
            state: 'unknown',
            resultSummary: { note: '远端结果未知' },
            pendingCount: 1,
            errorCode: 'RECEIPT_TIMEOUT',
        }, database);
        assert.equal(updated.state, 'unknown');
        assert.equal(updated.pendingCount, 1);

        const fetched = await getActionReceipt('rebuild-share:target-1:rev-3', database);
        assert.ok(fetched);
        assert.equal(fetched.state, 'unknown');
    });
});

test('指标看板：业务指标可计算，指标快照可固化与读回', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabaseVersions(VERSIONS, async database => {
        const overview = await getOperationsOverview({ windowDays: 14 }, database);
        assert.equal(overview.siteKey, 'default');
        assert.ok(overview.business.length >= 8);
        for (const metric of overview.business) {
            assert.equal(metric.dataStatus, 'fresh', `指标 ${metric.key} 应可计算`);
            assert.equal(typeof metric.value === 'number' || metric.value === null, true);
        }
        // 没有数据时比例类指标应为 null（未知），而不是 0
        const duplicateRate = overview.business.find(item => item.key === 'cross_source_duplicate_rate');
        assert.ok(duplicateRate);
        assert.equal(duplicateRate.value, null, '分母为 0 时必须显示未知而不是 0');
        assert.equal(duplicateRate.dataStatus, 'fresh');

        const written = await snapshotOperationsMetrics('2026-12-16', database);
        assert.ok(written >= 8);
        const snapshots = await listMetricSnapshots({ date: '2026-12-16' }, database);
        assert.ok(snapshots.length >= 8);
        assert.ok(snapshots.every(row => row.snapshotDate === '2026-12-16'));

        // 重复固化按唯一键覆盖，不产生重复行
        await snapshotOperationsMetrics('2026-12-16', database);
        const again = await listMetricSnapshots({ date: '2026-12-16' }, database);
        assert.equal(again.length, snapshots.length);
    });
});

test('运维事件表约束生效：非法状态与重复指纹被拒绝', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabaseVersions(VERSIONS, async database => {
        await assert.rejects(
            database.query(`INSERT INTO resource_operation_incidents
                (fingerprint, incident_key, site_key, stage, category, severity, state, title, reason_code)
                VALUES ('fp-1','k','default','S','C','warn','not-a-state','标题','RC')`),
        );
        await database.query(`INSERT INTO resource_operation_incidents
            (fingerprint, incident_key, site_key, stage, category, severity, state, title, reason_code)
            VALUES ('fp-2','k','default','S','C','warn','open','标题','RC')`);
        // 未关闭周期内同一指纹只能有一条
        await assert.rejects(
            database.query(`INSERT INTO resource_operation_incidents
                (fingerprint, incident_key, site_key, stage, category, severity, state, title, reason_code)
                VALUES ('fp-2','k','default','S','C','warn','open','标题2','RC')`),
        );
    });
});

test('指标读模型不返回凭据或分享链接', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabaseVersions(VERSIONS, async database => {
        const overview = await getOperationsOverview({}, database);
        const serialized = JSON.stringify(overview);
        assert.doesNotMatch(serialized, /pan\.baidu\.com\/s\//);
        assert.doesNotMatch(serialized, /pan\.quark\.com\/s\//);
        assert.doesNotMatch(serialized, /extraction_code/i);
    });
});
