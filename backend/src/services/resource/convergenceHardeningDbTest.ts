import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { Pool, PoolClient } from 'pg';
import { withScratchDatabaseVersions } from '../../db/scratchDatabase.js';
import {
    openReconciliationBlock,
    resolveReconciliationBlock,
} from './haloPublicationBindingService.js';
import {
    completeTakedownRequest,
    freezeScope,
    planTakedownExecution,
    verifyTakedownRequest,
} from './takedownClosureService.js';
import { markIncidentRecovered, recordIncident } from './operationIncidentService.js';
import { resolveIncidentRecoveryVerifier } from './incidentRecoveryVerification.js';
import { runReconciliation, listReconciliationFindings } from './reconciliationService.js';

/**
 * 收敛阶段第一批硬约束的数据库级验收（隔离 PostgreSQL 16）。
 *
 * 覆盖：
 * - C-01 对账阻塞必须凭真实核验解除，证据不足时保持 open；
 * - C-02 核验结论决定事件去向：已应用按成功收口，未应用退避后重发；
 * - C-03 空动作工单不得判为已下架；
 * - C-04 投诉影响范围严格按范围类型，不得扩张到整个主档；
 * - C-05 事件恢复必须依据真实业务核验；
 * - C-06 健康台账为空时对账不得把每条分享判为 critical 失效。
 */

const VERSIONS = [
    '2026121601', '2026121602', '2026121603', '2026121604', '2026121605',
    '2026121606', '2026121607', '2026121608', '2026121609', '2026121610',
    // 对账真实核验的漂移类型（2026121623）。
    '2026121623',
];

const hex = (seed: string) => createHash('sha256').update(seed).digest('hex');

async function insertSource(client: PoolClient, name: string): Promise<string> {
    const result = await client.query(
        `INSERT INTO resource_sources (kind, name) VALUES ('test', $1) RETURNING id`, [name]);
    return String(result.rows[0].id);
}

async function insertCandidate(client: PoolClient, input: { sourceId: string; key: string }): Promise<string> {
    const result = await client.query(
        `INSERT INTO resource_candidates (source_id, external_key, title, status)
         VALUES ($1, $2, $2, 'approved') RETURNING id`, [input.sourceId, input.key]);
    return String(result.rows[0].id);
}

async function insertMaster(client: PoolClient, key: string): Promise<string> {
    const result = await client.query(
        `INSERT INTO resource_masters (master_key, title, normalized_title, resource_type)
         VALUES ($1, $1, $1, 'video') RETURNING id`, [key]);
    return String(result.rows[0].id);
}

async function insertEdition(client: PoolClient, masterId: string, key: string): Promise<string> {
    const result = await client.query(
        `INSERT INTO resource_editions (master_id, edition_key, label) VALUES ($1, $2, $3) RETURNING id`,
        [masterId, key, key]);
    return String(result.rows[0].id);
}

async function insertMasterBinding(
    client: PoolClient,
    input: { masterId: string; editionId: string; candidateId: string },
): Promise<string> {
    const result = await client.query(
        `INSERT INTO resource_master_bindings (master_id, edition_id, candidate_id, binding_kind, scope_key, state)
         VALUES ($1, $2, $3, 'PRIMARY', 'default', 'active') RETURNING id`,
        [input.masterId, input.editionId, input.candidateId]);
    return String(result.rows[0].id);
}

async function insertReadyAssetSet(
    client: PoolClient,
    input: { candidateId: string; editionId: string; seed: string },
): Promise<string> {
    const set = await client.query(
        `INSERT INTO resource_asset_sets (candidate_id, edition_id, kind, version, content_fingerprint, status)
         VALUES ($1, $2, 'ORIGINAL', 1, $3, 'BUILDING') RETURNING id`,
        [input.candidateId, input.editionId, `sha256:${hex(input.seed)}`]);
    const assetSetId = String(set.rows[0].id);
    await client.query(
        `INSERT INTO resource_assets (asset_set_id, relative_path, file_name, size_bytes, sha256)
         VALUES ($1, 'demo/a.mp4', 'a.mp4', 1024, $2)`,
        [assetSetId, hex(`${input.seed}-file`)]);
    await client.query(
        `UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [assetSetId]);
    return assetSetId;
}

async function insertPublicationBinding(
    client: PoolClient,
    input: { siteKey: string; masterId: string; candidateId: string; publishRevision?: number; appliedRevision?: number },
): Promise<string> {
    const result = await client.query(
        `INSERT INTO resource_publication_bindings
            (site_key, master_id, candidate_id, external_key, publish_revision, applied_revision, state)
         VALUES ($1, $2, $3, $4, $5, $6, 'active') RETURNING id`,
        [input.siteKey, input.masterId, input.candidateId, `tg-vault:master:${input.masterId}:${input.siteKey}`,
            input.publishRevision ?? 1, input.appliedRevision ?? 0]);
    return String(result.rows[0].id);
}

async function insertPublicationItem(
    client: PoolClient,
    input: { bindingId: string; publishRevision: number; sourceKey: string; editionId: string; assetSetId: string },
): Promise<void> {
    // 发布出去的清单摘要就是该资产集的内容指纹（发布时固定）。
    const assetSet = await client.query(
        `SELECT content_fingerprint FROM resource_asset_sets WHERE id = $1`, [input.assetSetId]);
    await client.query(
        `INSERT INTO resource_publication_items
            (binding_id, publish_revision, source_key, edition_id, asset_set_id, manifest_digest, share_ref, share_revision)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 1)`,
        [input.bindingId, input.publishRevision, input.sourceKey, input.editionId, input.assetSetId,
            assetSet.rows[0].content_fingerprint, `verified-share-${input.sourceKey}-v1`]);
}

/** 造一个协议版本 2 的发布事件（对账阻塞的外键目标）。 */
async function insertPublishEvent(
    client: PoolClient,
    input: { bindingId: string; publishRevision: number },
): Promise<string> {
    const result = await client.query(
        `INSERT INTO resource_halo_publish_outbox
            (asset_set_id, asset_set_version, source_revision, idempotency_key, payload, state, protocol_version,
             binding_id, publish_revision, operation, payload_digest, execution_generation)
         VALUES (gen_random_uuid(), 1, $1, $2, '{}'::jsonb, 'failed', 2, $3, $4, 'PUBLISH', $5, 1)
         RETURNING id`,
        [`sha256:${hex(input.bindingId)}`, `idem-${input.bindingId}-${input.publishRevision}`,
            input.bindingId, input.publishRevision, `sha256:${hex('digest')}`]);
    return String(result.rows[0].id);
}

async function insertTakedownRequest(
    client: PoolClient,
    input: { requestNo: string; scopeType: string; scopeId: string; state?: string },
): Promise<string> {
    const result = await client.query(
        `INSERT INTO resource_takedown_requests (request_no, origin, scope_type, scope_id, reason_code, state)
         VALUES ($1, 'operator', $2, $3, 'COPYRIGHT', $4) RETURNING id`,
        [input.requestNo, input.scopeType, input.scopeId, input.state ?? 'open']);
    return String(result.rows[0].id);
}

test('收敛第一批硬约束：数据库级验收', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabaseVersions(VERSIONS, async database => {
        const client = await database.connect();
        try {
            /* ---------------------------------------------------------------- */
            await test('C-01 对账阻塞必须凭真实核验解除，证据不足时保持 open', async () => {
                const sourceId = await insertSource(client, 'c01');
                const candidateId = await insertCandidate(client, { sourceId, key: 'c01-candidate' });
                const masterId = await insertMaster(client, 'c01-master');
                const bindingId = await insertPublicationBinding(client, {
                    siteKey: 'default', masterId, candidateId,
                });
                const eventId = await insertPublishEvent(client, { bindingId, publishRevision: 1 });
                await openReconciliationBlock(client, {
                    outboxEventId: eventId,
                    bindingId,
                    reason: 'TIMEOUT_UNKNOWN',
                });

                // 证据不足：不得解除。
                await assert.rejects(() => resolveReconciliationBlock(client, {
                    outboxEventId: eventId,
                    actor: 'tester',
                    resolution: '人工说明：看起来没问题',
                }, {
                    verifier: async () => ({ conclusive: false, applied: null, detail: {}, reasonCode: 'READBACK_UNAVAILABLE' }),
                }), { code: 'RECONCILIATION_VERIFICATION_INCONCLUSIVE' });

                const stillOpen = await client.query(
                    `SELECT state FROM resource_halo_reconciliation_blocks WHERE outbox_event_id = $1`, [eventId]);
                assert.equal(stillOpen.rows[0].state, 'open', '证据不足时阻塞必须保持 open');

                // 核验通过且远端已应用：阻塞解除，事件按成功收口。
                const resolved = await resolveReconciliationBlock(client, {
                    outboxEventId: eventId,
                    actor: 'tester',
                    resolution: '回读确认远端已应用',
                }, {
                    verifier: async () => ({ conclusive: true, applied: true, detail: { remoteAppliedRevision: '1' }, reasonCode: 'REMOTE_APPLIED' }),
                });
                assert.equal(resolved.state, 'resolved');
                const evidence = resolved.evidenceRef as { verification?: { applied?: boolean; reasonCode?: string } };
                assert.equal(evidence.verification?.applied, true);
                assert.equal(evidence.verification?.reasonCode, 'REMOTE_APPLIED');

                const event = await client.query(
                    `SELECT state, last_error_code FROM resource_halo_publish_outbox WHERE id = $1`, [eventId]);
                assert.equal(event.rows[0].state, 'succeeded', '远端已应用时事件必须按成功收口，不得重新下发');
            });

            await test('C-02 核验确认远端未应用时事件退避后可重发', async () => {
                const sourceId = await insertSource(client, 'c02');
                const candidateId = await insertCandidate(client, { sourceId, key: 'c02-candidate' });
                const masterId = await insertMaster(client, 'c02-master');
                const bindingId = await insertPublicationBinding(client, {
                    siteKey: 'default', masterId, candidateId,
                });
                const eventId = await insertPublishEvent(client, { bindingId, publishRevision: 1 });
                await openReconciliationBlock(client, { outboxEventId: eventId, bindingId, reason: 'TIMEOUT_UNKNOWN' });

                await resolveReconciliationBlock(client, {
                    outboxEventId: eventId,
                    actor: 'tester',
                    resolution: '回读确认远端未应用',
                }, {
                    verifier: async () => ({ conclusive: true, applied: false, detail: {}, reasonCode: 'REMOTE_NOT_APPLIED' }),
                });

                const event = await client.query(
                    `SELECT state, last_error_code, available_at > now() AS deferred FROM resource_halo_publish_outbox WHERE id = $1`,
                    [eventId]);
                assert.equal(event.rows[0].state, 'failed');
                assert.equal(event.rows[0].last_error_code, 'RECONCILIATION_VERIFIED_NOT_APPLIED');
                assert.equal(event.rows[0].deferred, true, '允许重发但必须先退避，不得立刻重发');
            });

            await test('C-03 空动作工单不得判为已下架', async () => {
                const sourceId = await insertSource(client, 'c03');
                const candidateId = await insertCandidate(client, { sourceId, key: 'c03-candidate' });
                const masterId = await insertMaster(client, 'c03-master');
                const editionId = await insertEdition(client, masterId, 'c03-edition');
                await insertMasterBinding(client, { masterId, editionId, candidateId });
                const requestId = await insertTakedownRequest(client, {
                    requestNo: 'C03-1', scopeType: 'master', scopeId: masterId, state: 'frozen',
                });

                await assert.rejects(() => completeTakedownRequest(requestId, client, { actor: 'tester' }), (error: unknown) => {
                    assert.equal((error as { code?: string }).code, 'TAKEDOWN_ACTIONS_EMPTY');
                    return true;
                });

                const row = await client.query(`SELECT state FROM resource_takedown_requests WHERE id = $1`, [requestId]);
                assert.notEqual(row.rows[0].state, 'taken_down', '空动作工单不得置为已下架');
            });

            await test('C-04 投诉影响范围按范围类型收敛，不扩张到整个主档', async () => {
                const sourceId = await insertSource(client, 'c04');
                const candidateA = await insertCandidate(client, { sourceId, key: 'c04-a' });
                const candidateB = await insertCandidate(client, { sourceId, key: 'c04-b' });
                const masterId = await insertMaster(client, 'c04-master');
                const editionA = await insertEdition(client, masterId, 'c04-ed-a');
                const editionB = await insertEdition(client, masterId, 'c04-ed-b');
                await insertMasterBinding(client, { masterId, editionId: editionA, candidateId: candidateA });
                await insertMasterBinding(client, { masterId, editionId: editionB, candidateId: candidateB });
                const assetSetA = await insertReadyAssetSet(client, { candidateId: candidateA, editionId: editionA, seed: 'c04-a' });
                const assetSetB = await insertReadyAssetSet(client, { candidateId: candidateB, editionId: editionB, seed: 'c04-b' });

                // 站点一发布了两个发行版本；站点二只发布了发行版本 B。
                const bindingSiteOne = await insertPublicationBinding(client, {
                    siteKey: 'site-one', masterId, candidateId: candidateA, appliedRevision: 1,
                });
                const bindingSiteTwo = await insertPublicationBinding(client, {
                    siteKey: 'site-two', masterId, candidateId: candidateB, appliedRevision: 1,
                });
                await insertPublicationItem(client, {
                    bindingId: bindingSiteOne, publishRevision: 1, sourceKey: 'src-a', editionId: editionA, assetSetId: assetSetA,
                });
                await insertPublicationItem(client, {
                    bindingId: bindingSiteOne, publishRevision: 1, sourceKey: 'src-b', editionId: editionB, assetSetId: assetSetB,
                });
                await insertPublicationItem(client, {
                    bindingId: bindingSiteTwo, publishRevision: 1, sourceKey: 'src-b2', editionId: editionB, assetSetId: assetSetB,
                });

                // 针对发行版本 A 的投诉：站点二从未发布过 A，不得被牵连。
                const requestId = await insertTakedownRequest(client, {
                    requestNo: 'C04-1', scopeType: 'edition', scopeId: editionA, state: 'open',
                });
                await verifyTakedownRequest(requestId, client, { actor: 'tester', note: '核实' });

                const states = await client.query(
                    `SELECT id, state FROM resource_publication_bindings WHERE id = ANY($1::uuid[]) ORDER BY id`,
                    [[bindingSiteOne, bindingSiteTwo]]);
                const byId = new Map(states.rows.map(row => [row.id, row.state]));
                assert.equal(byId.get(bindingSiteOne), 'frozen', '发布过该发行版本的绑定必须冻结');
                assert.notEqual(byId.get(bindingSiteTwo), 'frozen', '从未发布该发行版本的绑定不得被牵连');

                const actions = await planTakedownExecution(requestId, client);
                const sourceTargets = actions.actions
                    .filter(action => action.actionType === 'WITHDRAW_HALO_SOURCE')
                    .map(action => action.targetId);
                assert.ok(sourceTargets.includes(bindingSiteOne));
                assert.ok(!sourceTargets.includes(bindingSiteTwo), '处置动作不得牵连范围外的绑定');
            });

            await test('C-05 事件恢复必须依据真实业务核验', async () => {
                const sourceId = await insertSource(client, 'c05');
                const candidateId = await insertCandidate(client, { sourceId, key: 'c05-candidate' });
                await client.query(
                    `INSERT INTO resource_share_health_states
                        (share_key, share_scope, provider, candidate_id, state, last_result)
                     VALUES ($1, 'DISTRIBUTION', 'quark', $2, 'BROKEN', 'LINK_EXPIRED')`,
                    ['dist:quark:c05-target', candidateId]);

                const recorded = await recordIncident({
                    siteKey: 'default',
                    stage: 'SHARE_HEALTH',
                    category: 'SHARE_EXPIRED',
                    title: '分享失效',
                    reasonCode: 'SHARE_EXPIRED',
                    members: [{ scopeType: 'share', scopeRef: 'dist:quark:c05-target', impactKind: 'unavailable' }],
                }, client);

                const verifier = resolveIncidentRecoveryVerifier(client, 'SHARE_HEALTH');
                assert.ok(verifier, '分享健康环节必须有核验规则');

                // 分享仍坏着：不得恢复。
                await assert.rejects(() => markIncidentRecovered(recorded.incident.id, client, {
                    actor: 'tester',
                    evidence: { note: '已处理' },
                }, { verifier }), { code: 'INCIDENT_RECOVERY_NOT_VERIFIED' });

                // 分享恢复健康：允许恢复，且恢复证据来自服务端回读。
                await client.query(
                    `UPDATE resource_share_health_states SET state = 'HEALTHY', last_result = 'HEALTHY'
                     WHERE share_key = $1`, ['dist:quark:c05-target']);
                const recovered = await markIncidentRecovered(recorded.incident.id, client, {
                    actor: 'tester',
                    evidence: { note: '已重建分享' },
                }, { verifier });
                assert.equal(recovered.state, 'recovered');
                const detail = await client.query(
                    `SELECT recovery_evidence FROM resource_operation_incidents WHERE id = $1`, [recorded.incident.id]);
                const verification = detail.rows[0].recovery_evidence.verification;
                assert.equal(verification.verified, true);
                assert.equal(verification.reasonCode, 'SHARE_HEALTHY');
            });

            await test('C-06 健康台账为空时对账不得把分享判为 critical 失效', async () => {
                const sourceId = await insertSource(client, 'c06');
                const candidateId = await insertCandidate(client, { sourceId, key: 'c06-candidate' });
                await client.query(
                    `INSERT INTO resource_cloud_shares
                        (candidate_id, provider, account_label, folder, task_id, state, share_id, share_url, verified_at)
                     VALUES ($1, 'quark', 'c06', '/c06', 'c06-task', 'ready', 'share-c06',
                        'https://pan.quark.cn/s/c06share', now())`, [candidateId]);

                const run = await runReconciliation({ scope: 'SHARES' }, client);
                assert.ok(run, '对账必须能跑出结果');
                const findings = await listReconciliationFindings({ runId: run.runId }, client);
                const criticalMissing = findings.filter(
                    finding => finding.driftType === 'SHARE_MISSING' && finding.severity === 'critical');
                assert.equal(criticalMissing.length, 0, '没有健康记录不等于分享已失效');
                assert.ok(candidateId);
            });
        } finally {
            client.release();
        }
    });
});
