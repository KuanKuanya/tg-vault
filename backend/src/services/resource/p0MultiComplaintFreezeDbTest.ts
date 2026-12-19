import assert from 'node:assert/strict';
import test from 'node:test';
import type { PoolClient } from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import {
    listTakedownClosure,
    rejectTakedownRequest,
    verifyTakedownRequest,
} from './takedownClosureService.js';

/**
 * P0-01 多投诉冻结关系（数据库集成验收）。
 *
 * 验收标准：**驳回任一投诉不得解除其他有效冻结**。
 *
 * 场景：同一个候选（scope）上先后收到两条不同原因的投诉工单 A、B，
 * 两条都完成核实与冻结。驳回 A 时 B 仍然有效，该范围的冻结事实必须保持；
 * 只有最后一个有效投诉被驳回后，该范围的冻结才随之解除。
 */

interface Fixture {
    candidateId: string;
    bindingId: string;
}

/** 候选范围夹具：一个候选 + 一个已应用的发布绑定（绑定会随范围一起冻结）。 */
async function insertCandidateFixture(client: PoolClient, label: string): Promise<Fixture> {
    const sourceId = (await client.query(
        `INSERT INTO resource_sources (kind, name) VALUES ('test', $1) RETURNING id`,
        [`p0-01-source-${label}`])).rows[0].id;
    const candidateId = (await client.query(
        `INSERT INTO resource_candidates (source_id, external_key, title, status)
         VALUES ($1, $2, $3, 'approved') RETURNING id`,
        [sourceId, `p0-01-candidate-${label}`, `标题-${label}`])).rows[0].id;
    const masterId = (await client.query(
        `INSERT INTO resource_masters (master_key, title, normalized_title, resource_type)
         VALUES ($1, $1, $1, 'video') RETURNING id`,
        [`p0-01-master-${label}`])).rows[0].id;
    const bindingId = (await client.query(
        `INSERT INTO resource_publication_bindings
            (site_key, master_id, candidate_id, external_key, publish_revision, applied_revision, state)
         VALUES ('default', $1, $2, $3, 1, 1, 'active') RETURNING id`,
        [masterId, candidateId, `tg-vault:master:${masterId}`])).rows[0].id;
    return { candidateId: String(candidateId), bindingId: String(bindingId) };
}

/** 同一范围上的投诉工单（不同原因码）。 */
async function insertComplaint(
    client: PoolClient,
    input: { label: string; scopeId: string; reasonCode: string },
): Promise<string> {
    const result = await client.query(
        `INSERT INTO resource_takedown_requests
            (request_no, origin, scope_type, scope_id, reason_code, evidence)
         VALUES ($1, 'rights_holder', 'candidate', $2, $3, '{"note":"脱敏证据摘要"}') RETURNING id`,
        [`TD-P001-${input.label}-${Date.now()}`, input.scopeId, input.reasonCode]);
    return String(result.rows[0].id);
}

async function listScopeFreezes(client: PoolClient, scopeId: string): Promise<Array<{
    id: string;
    takedown_request_id: string | null;
    state: string;
}>> {
    const result = await client.query<{ id: string; takedown_request_id: string | null; state: string }>(
        `SELECT id, takedown_request_id, state FROM resource_freeze_records
         WHERE scope_type = 'candidate' AND scope_id = $1 AND state = 'frozen'
         ORDER BY created_at, id`,
        [scopeId]);
    return result.rows.map(row => ({
        id: String(row.id),
        takedown_request_id: row.takedown_request_id ? String(row.takedown_request_id) : null,
        state: row.state,
    }));
}

test('P0-01 同一范围的多条投诉各自一条冻结记录（冻结行按工单归属）', async () => {
    await withScratchDatabase(async database => {
        const client = await database.connect();
        try {
            const fixture = await insertCandidateFixture(client, 'multi');
            const requestA = await insertComplaint(client, {
                label: 'a', scopeId: fixture.candidateId, reasonCode: 'DMCA',
            });
            const requestB = await insertComplaint(client, {
                label: 'b', scopeId: fixture.candidateId, reasonCode: 'TRADEMARK',
            });

            const verifiedA = await verifyTakedownRequest(requestA, database, { actor: 'operator-a' });
            const verifiedB = await verifyTakedownRequest(requestB, database, { actor: 'operator-b' });

            // 每条工单的冻结行归属自己的工单：不再复用同一条冻结行。
            assert.equal(verifiedA.freeze.takedownRequestId, requestA);
            assert.equal(verifiedB.freeze.takedownRequestId, requestB);
            assert.notEqual(verifiedA.freeze.id, verifiedB.freeze.id);

            const freezes = await listScopeFreezes(client, fixture.candidateId);
            assert.equal(freezes.length, 2, '同一范围应当存在两条有效冻结（每条归属自己的工单）');
            const owners = freezes.map(row => row.takedown_request_id);
            assert.ok(owners.includes(requestA), '冻结记录 A 必须归属工单 A');
            assert.ok(owners.includes(requestB), '冻结记录 B 必须归属工单 B');

            // 冻结优先：发布绑定进入 frozen。
            const binding = (await client.query(
                `SELECT frozen_at, state FROM resource_publication_bindings WHERE id = $1`,
                [fixture.bindingId])).rows[0];
            assert.ok(binding.frozen_at, '有效冻结必须落在发布绑定上');
            assert.equal(binding.state, 'frozen');

            // 台账读模型：两张工单都能看到该范围当前的有效冻结与同范围仍有效投诉数。
            const closure = await listTakedownClosure({ scopeType: 'candidate' }, database);
            const itemA = closure.find(entry => entry.requestId === requestA);
            const itemB = closure.find(entry => entry.requestId === requestB);
            assert.ok(itemA, '工作台列表应包含工单 A');
            assert.ok(itemB, '工作台列表应包含工单 B');
            assert.equal(itemA.freezeState, 'frozen');
            assert.equal(itemB.freezeState, 'frozen', '第二张工单同样必须看到该范围的有效冻结');
            assert.equal(itemA.activeComplaintCount, 2);
            assert.equal(itemB.activeComplaintCount, 2);
            assert.equal(itemA.ownFreezeId, verifiedA.freeze.id);
            assert.equal(itemB.ownFreezeId, verifiedB.freeze.id);
        } finally {
            client.release();
        }
    }, { lockTimeoutMs: 5000 });
});

test('P0-01 驳回一条投诉不得解除其它有效冻结；最后一个有效投诉被驳回后冻结才解除', async () => {
    await withScratchDatabase(async database => {
        const client = await database.connect();
        try {
            const fixture = await insertCandidateFixture(client, 'reject');
            const requestA = await insertComplaint(client, {
                label: 'a', scopeId: fixture.candidateId, reasonCode: 'DMCA',
            });
            const requestB = await insertComplaint(client, {
                label: 'b', scopeId: fixture.candidateId, reasonCode: 'TRADEMARK',
            });

            await verifyTakedownRequest(requestA, database, { actor: 'operator-a' });
            await verifyTakedownRequest(requestB, database, { actor: 'operator-b' });
            assert.equal((await listScopeFreezes(client, fixture.candidateId)).length, 2);

            // --- 驳回 A：B 仍然有效，冻结事实必须保持 -------------------------
            const rejectedA = await rejectTakedownRequest(requestA, database, {
                actor: 'operator-a',
                note: '权利证据不成立',
            });
            assert.equal(rejectedA.state, 'rejected');
            assert.ok(rejectedA.resolvedAt);

            const requestBState = (await client.query(
                `SELECT state FROM resource_takedown_requests WHERE id = $1`, [requestB])).rows[0];
            assert.equal(requestBState.state, 'frozen', '驳回 A 不得改变工单 B 的状态');

            const afterRejectA = await listScopeFreezes(client, fixture.candidateId);
            assert.ok(afterRejectA.length >= 1, '驳回 A 之后该范围仍须保持有效冻结');
            assert.ok(
                afterRejectA.some(row => row.takedown_request_id === requestB),
                '驳回 A 不得解除工单 B 的冻结记录',
            );

            const bindingAfterA = (await client.query(
                `SELECT frozen_at, state FROM resource_publication_bindings WHERE id = $1`,
                [fixture.bindingId])).rows[0];
            assert.ok(bindingAfterA.frozen_at, '驳回 A 之后发布绑定仍须保持冻结');
            assert.equal(bindingAfterA.state, 'frozen');

            const closureAfterA = await listTakedownClosure({ scopeType: 'candidate' }, database);
            const itemA = closureAfterA.find(entry => entry.requestId === requestA);
            const itemB = closureAfterA.find(entry => entry.requestId === requestB);
            assert.ok(itemA);
            assert.ok(itemB);
            assert.equal(itemA.freezeState, 'frozen', '驳回 A 之后该范围仍显示有效冻结');
            assert.equal(itemB.freezeState, 'frozen');
            assert.equal(itemA.activeComplaintCount, 1, '同范围仍有效的投诉只剩工单 B');
            assert.equal(itemB.activeComplaintCount, 1);

            // --- 驳回 B：最后一个有效投诉被终结，该范围的冻结才解除 ------------
            const rejectedB = await rejectTakedownRequest(requestB, database, {
                actor: 'operator-b',
                note: '投诉不成立',
            });
            assert.equal(rejectedB.state, 'rejected');

            const afterRejectB = await listScopeFreezes(client, fixture.candidateId);
            assert.equal(afterRejectB.length, 0, '最后一个有效投诉被驳回后该范围不再有有效冻结');

            const bindingAfterB = (await client.query(
                `SELECT frozen_at, state FROM resource_publication_bindings WHERE id = $1`,
                [fixture.bindingId])).rows[0];
            assert.equal(bindingAfterB.frozen_at, null, '冻结解除后绑定必须解冻');
            assert.equal(bindingAfterB.state, 'active');
        } finally {
            client.release();
        }
    }, { lockTimeoutMs: 5000 });
});

test('P0-01 还有其它未冻结的有效投诉时，驳回不得解除该范围的冻结事实', async () => {
    await withScratchDatabase(async database => {
        const client = await database.connect();
        try {
            const fixture = await insertCandidateFixture(client, 'pending');
            const requestA = await insertComplaint(client, {
                label: 'a', scopeId: fixture.candidateId, reasonCode: 'DMCA',
            });
            const requestB = await insertComplaint(client, {
                label: 'b', scopeId: fixture.candidateId, reasonCode: 'TRADEMARK',
            });

            // 只有 A 完成核实冻结；B 还在受理中（尚未冻结）。
            await verifyTakedownRequest(requestA, database, { actor: 'operator-a' });
            assert.equal((await listScopeFreezes(client, fixture.candidateId)).length, 1);

            await rejectTakedownRequest(requestA, database, { actor: 'operator-a', note: '证据不成立' });

            // 还有未终结的投诉：冻结事实不得解除（否则投诉还在受理中，内容却被放行）。
            const afterReject = await listScopeFreezes(client, fixture.candidateId);
            assert.equal(afterReject.length, 1, '同范围仍有未终结投诉时，冻结事实必须保持');
            const binding = (await client.query(
                `SELECT frozen_at, state FROM resource_publication_bindings WHERE id = $1`,
                [fixture.bindingId])).rows[0];
            assert.ok(binding.frozen_at, '同范围仍有未终结投诉时，发布绑定必须保持冻结');
            assert.equal(binding.state, 'frozen');
        } finally {
            client.release();
        }
    }, { lockTimeoutMs: 5000 });
});
