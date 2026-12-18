import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { PoolClient } from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import {
    getExternalOperationDetail,
    getReconciliationBlock,
    listExternalOperations,
    listPublicationBindings,
    listReconciliationBlocks,
    listTakedownRequests,
    redactReadModel,
    redactText,
} from './publicationConsoleService.js';

/**
 * M2 工作台读模型的数据库集成验收（隔离 PostgreSQL 16）。
 *
 * 覆盖：
 * - 工作台契约 §2.1「分发与发布」首屏事实：版本水位、人工下架、未决阻塞与待处理步骤
 * - 工作台契约 §3.1：未回读时下载组件是「未知」，不得乐观地当作可用
 * - 发布契约 §6：对账阻塞可按 ID 定位并凭证据解除
 * - 网盘契约 §2/§3.4：共用操作与逐次尝试的只读视图
 * - 总方案 §16.1：读模型不含分享链接、提取码、凭据与联系方式密文
 */

function sha256(value: string): string {
    return `sha256:${value.repeat(64).slice(0, 64)}`;
}

async function insertMaster(client: PoolClient, key: string): Promise<string> {
    const result = await client.query(`INSERT INTO resource_masters (master_key, title, normalized_title, resource_type)
        VALUES ($1, '三体', '三体', 'video') RETURNING id`, [key]);
    return String(result.rows[0].id);
}

async function insertBinding(client: PoolClient, input: {
    siteKey: string; masterId: string; externalKey: string; haloName?: string;
    manualUnpublished?: boolean; frozen?: boolean; lastReadback?: Record<string, unknown> | null;
}): Promise<string> {
    // slug、文章名与资源名在站点内各自唯一，夹具用随机后缀区分。
    const suffix = randomUUID().slice(0, 8);
    const result = await client.query(`INSERT INTO resource_publication_bindings
        (site_key, master_id, external_key, halo_name, resource_name, slug, state, publish_revision, applied_revision,
         manual_lock_version, manual_unpublished_at, manual_unpublished_by, frozen_at, frozen_reason, last_readback_result)
        VALUES ($1, $2, $3, $4, $5, $6, 'active', 7, 5, 3,
                $7, $8, $9, '投诉', $10)
        RETURNING id`,
    [input.siteKey, input.masterId, input.externalKey, input.haloName ?? `resource-article-${suffix}`,
        `resource-import-${suffix}`, `slug-${suffix}`,
        input.manualUnpublished ? new Date() : null, input.manualUnpublished ? 'operator' : null,
        input.frozen ? new Date() : null,
        JSON.stringify(input.lastReadback ?? {})]);
    return String(result.rows[0].id);
}

async function insertOutbox(client: PoolClient, input: {
    bindingId: string; publishRevision: number; operation: string; payloadDigest: string;
}): Promise<string> {
    const result = await client.query(`INSERT INTO resource_halo_publish_outbox
        (idempotency_key, payload, protocol_version, binding_id, publish_revision, operation, payload_digest)
        VALUES ($1, '{}'::jsonb, 2, $2, $3, $4, $5) RETURNING id`,
    [`halo:default:${input.bindingId}:${input.publishRevision}:${input.operation}`,
        input.bindingId, input.publishRevision, input.operation, input.payloadDigest]);
    return String(result.rows[0].id);
}

async function insertStep(client: PoolClient, input: {
    outboxEventId: string; bindingId: string; step: string; state: string;
}): Promise<string> {
    const result = await client.query(`INSERT INTO resource_halo_publish_steps
        (outbox_event_id, binding_id, step, state, attempt)
        VALUES ($1, $2, $3, $4, 1) RETURNING id`,
    [input.outboxEventId, input.bindingId, input.step, input.state]);
    return String(result.rows[0].id);
}

async function insertOperation(client: PoolClient, input: {
    operationKey: string; effectKey: string; state: string; accountId?: string | null;
    receiptRef?: Record<string, unknown>;
}): Promise<string> {
    // sending 必须持有租约（网盘契约 §3.2/§3.3 的租约不变量）。
    const sending = input.state === 'sending';
    const result = await client.query(`INSERT INTO resource_external_operations
        (operation_key, effect_key, action, owner, route_generation, account_id, input_digest, decision_id,
         state, execution_generation, lease_token, lease_expires_at, receipt_ref, last_error_code)
        VALUES ($1, $2, 'COPY', 'distribution', 3, $3, $4, 'decision-1', $5, 2, $6,
                CASE WHEN $5 = 'sending' THEN now() + interval '1 hour' ELSE NULL END, $7::jsonb, 'TIMEOUT')
        RETURNING id`,
    [input.operationKey, input.effectKey, input.accountId ?? null, sha256('a'), input.state,
        sending ? randomUUID() : null,
        JSON.stringify(input.receiptRef ?? {})]);
    return String(result.rows[0].id);
}

test('publicationConsoleService：工作台读模型事实与脱敏', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabase(async database => {
        const client = await database.connect();
        try {
            const masterId = await insertMaster(client, `master-console-${randomUUID()}`);
            const bindingId = await insertBinding(client, {
                siteKey: 'default', masterId, externalKey: `tg-vault:master:${masterId}`,
                manualUnpublished: true, frozen: true,
                // 回读投影里带受限字段，读模型必须脱敏
                lastReadback: { downloadEnabled: false, shareUrl: 'https://pan.baidu.com/s/secret', extractionCode: 'abcd' },
            });
            const otherBindingId = await insertBinding(client, {
                siteKey: 'default', masterId: await insertMaster(client, `master-console-${randomUUID()}`),
                externalKey: `tg-vault:master:${randomUUID()}`,
            });
            const outboxId = await insertOutbox(client, {
                bindingId, publishRevision: 7, operation: 'HIDE_SOURCE', payloadDigest: sha256('b'),
            });
            await insertStep(client, { outboxEventId: outboxId, bindingId, step: 'HIDE_SOURCE', state: 'unknown' });
            await insertStep(client, { outboxEventId: outboxId, bindingId, step: 'READBACK', state: 'pending' });
            await insertStep(client, {
                outboxEventId: await insertOutbox(client, {
                    bindingId: otherBindingId, publishRevision: 1, operation: 'PUBLISH', payloadDigest: sha256('c'),
                }),
                bindingId: otherBindingId, step: 'PUBLISH_ARTICLE', state: 'succeeded',
            });

            await test('绑定列表给出水位、人工下架、阻塞数与未知结论', async () => {
                const items = await listPublicationBindings({ siteKey: 'default' }, database);
                const target = items.find(item => item.id === bindingId);
                assert.ok(target, '必须列出绑定');
                assert.equal(target.publishRevision, '7');
                assert.equal(target.appliedRevision, '5');
                assert.equal(target.manualUnpublished, true);
                assert.equal(target.frozen, true);
                assert.equal(target.pendingStepCount, 2, '未完成步骤包括 unknown 与 pending');
                assert.equal(target.openBlockCount, 0);
                assert.equal(target.downloadEnabled, false, '回读过才给出下载组件结论');
            });

            await test('未回读的绑定下载组件保持未知而不是乐观可用', async () => {
                const items = await listPublicationBindings({ siteKey: 'default' }, database);
                const other = items.find(item => item.id === otherBindingId);
                assert.ok(other);
                assert.equal(other.downloadEnabled, null, '没有回读结论时必须是未知');
                assert.equal(other.manualUnpublished, false);
            });

            await test('对账阻塞排在前面并可按 ID 定位', async () => {
                const blockId = (await client.query(`INSERT INTO resource_halo_reconciliation_blocks
                    (outbox_event_id, binding_id, reason, evidence_ref)
                    VALUES ($1, $2, '远端写入结果未知', '{"shareUrl":"https://pan.quark.cn/s/x"}'::jsonb) RETURNING id`,
                [outboxId, bindingId])).rows[0].id;
                const items = await listReconciliationBlocks({ state: 'open' }, database);
                assert.equal(items.length, 1);
                assert.equal(items[0].bindingId, bindingId);
                assert.equal(items[0].evidenceRef.shareUrl, '[redacted]', '证据里的分享链接必须脱敏');
                const single = await getReconciliationBlock(blockId, database);
                assert.equal(single.outboxEventId, outboxId);
                await assert.rejects(() => getReconciliationBlock(randomUUID(), database), /阻塞不存在/);
            });

            await test('下架工单列表不含联系方式密文', async () => {
                await client.query(`INSERT INTO resource_takedown_requests
                    (request_no, origin, scope_type, scope_id, reason_code, contact_ciphertext, state)
                    VALUES ('TD-CONSOLE-1', 'rights_holder', 'master', gen_random_uuid(), 'DMCA', 'cipher-text', 'open')`);
                const items = await listTakedownRequests({}, database);
                assert.equal(items.length, 1);
                assert.equal(items[0].requestNo, 'TD-CONSOLE-1');
                assert.equal('contact_ciphertext' in items[0], false, '联系方式密文不得进入读模型');
            });

            await test('共用执行台账把未决操作排在前面', async () => {
                const pendingId = await insertOperation(client, {
                    operationKey: `op-${randomUUID()}`, effectKey: `effect-${randomUUID()}`, state: 'unknown',
                    receiptRef: { shareUrl: 'https://pan.baidu.com/s/abc', extractionCode: 'wxyz', shareRef: 'verified-share-1' },
                });
                await insertOperation(client, {
                    operationKey: `op-${randomUUID()}`, effectKey: `effect-${randomUUID()}`, state: 'confirmed',
                });
                const items = await listExternalOperations({}, database);
                assert.equal(items[0].id, pendingId, '未决操作必须排在最前');
                assert.equal(items[0].receiptRef.shareUrl, '[redacted]');
                assert.equal(items[0].receiptRef.extractionCode, '[redacted]');
                assert.equal(items[0].receiptRef.shareRef, 'verified-share-1', '受限引用照常展示');
            });

            await test('操作详情带逐次尝试且脱敏', async () => {
                const operationId = await insertOperation(client, {
                    operationKey: `op-${randomUUID()}`, effectKey: `effect-${randomUUID()}`, state: 'sending',
                    receiptRef: { token: 'secret-token' },
                });
                await client.query(`INSERT INTO resource_operation_attempts
                    (operation_id, execution_generation, attempt_no, source_type, task_id, response_summary, remote_ref, verification)
                    VALUES ($1, 2, 1, 'resource_distribution', 'task-1', '{"extractionCode":"abcd"}'::jsonb, '{}'::jsonb, '{}'::jsonb)`,
                [operationId]);
                const detail = await getExternalOperationDetail(operationId, database);
                assert.equal(detail.operation.state, 'sending');
                assert.equal(detail.operation.receiptRef.token, '[redacted]');
                assert.equal(detail.attempts.length, 1);
                assert.equal(detail.attempts[0].attemptNo, 1);
                assert.equal((detail.attempts[0].responseSummary as Record<string, unknown>).extractionCode, '[redacted]');
            });

            await test('无效标识与分页参数被拒绝', async () => {
                await assert.rejects(() => listExternalOperations({ limit: 0 }, database), /分页参数无效/);
                await assert.rejects(() => listExternalOperations({ limit: 500 }, database), /分页参数无效/);
                await assert.rejects(() => getExternalOperationDetail('not-a-uuid', database), /操作 ID无效/);
            });
        } finally {
            client.release();
        }
    });
});

test('publicationConsoleService：脱敏助手', async () => {
    assert.equal(redactText('见 https://pan.baidu.com/s/1abcdef 提取码: a8Bd'), '见 [redacted] 提取码: [redacted]');
    assert.deepEqual(
        redactReadModel({ shareUrl: 'x', extraction_code: 'y', nested: { credential: 'z', keep: 1 } }),
        { shareUrl: '[redacted]', extraction_code: '[redacted]', nested: { credential: '[redacted]', keep: 1 } },
    );
    assert.deepEqual(redactReadModel([1, 'a', null]), [1, 'a', null]);
});
