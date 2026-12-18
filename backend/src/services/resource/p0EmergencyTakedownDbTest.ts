import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { PoolClient } from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import {
    closeTakedownRequest,
    completeTakedownRequest,
    emergencyCloseTakedownRequest,
    listTakedownEmergencyItems,
    resolveTakedownEmergencyItem,
    TakedownClosureError,
} from './takedownClosureService.js';

/**
 * P0-03 统一紧急下架协议（数据库集成验收）。
 *
 * 验收标准：**未知写入存在时仍可执行紧急关闭**。
 *
 * 覆盖：
 * 1. 存在 `unknown` 动作时紧急关闭成功，未知写入逐条留痕待对账；
 * 2. 紧急关闭不解冻（内容继续冻结）；
 * 3. 明确未完成（`pending`/`failed`）的动作仍然阻断紧急关闭；
 * 4. 缺少显式确认时明确失败；
 * 5. 待对账条目可以逐条处置（对账完成 / 运营接受）；
 * 6. 常规闭环语义不变：未知写入仍然阻断 `completeTakedownRequest`。
 */

async function seedRequest(client: PoolClient, actionStates: string[]): Promise<string> {
    const requestId = (await client.query(
        `INSERT INTO resource_takedown_requests
            (request_no, origin, scope_type, scope_id, reason_code, evidence, contact_ciphertext)
         VALUES ($1, 'rights_holder', 'candidate', gen_random_uuid(), 'DMCA', '{"note":"脱敏证据摘要"}', 'cipher')
         RETURNING id`, [`p0-03-${randomUUID()}`])).rows[0].id;
    for (const state of actionStates) {
        await client.query(
            `INSERT INTO resource_takedown_actions (takedown_request_id, action_type, target_type, target_id, state, error_code)
             VALUES ($1, 'REVOKE_SHARE', 'share', gen_random_uuid(), $2, $3)`,
        [requestId, state, state === 'unknown' ? 'NETWORK_TIMEOUT' : null]);
    }
    return String(requestId);
}

test('P0-03 未知写入存在时紧急关闭仍可执行，未知写入逐条留痕待对账', async () => {
    await withScratchDatabase(async database => {
        const client = await database.connect();
        try {
            const requestId = await seedRequest(client, ['succeeded', 'unknown']);
            // 冻结必须保持：紧急关闭不代表内容已恢复曝光。
            await client.query(
                `INSERT INTO resource_freeze_records (scope_type, scope_id, state, reason_code, frozen_by, takedown_request_id)
                 SELECT scope_type, scope_id, 'frozen', 'DMCA', 'operator', $1 FROM resource_takedown_requests WHERE id = $1`,
            [requestId]);

            // 常规闭环仍然被未知写入阻断（语义不变）。
            await assert.rejects(completeTakedownRequest(requestId, client, { actor: 'test' }),
                (error: unknown) => (error as { code?: string }).code === 'TAKEDOWN_ACTIONS_INCOMPLETE');

            const result = await emergencyCloseTakedownRequest(requestId, client, {
                actor: 'test',
                reason: '远端结果不可信，紧急归档工单',
                confirmed: true,
            });
            assert.equal(result.request.state, 'emergency_closed');
            assert.equal(result.outstanding.length, 1);
            assert.equal(result.outstanding[0].actionType, 'REVOKE_SHARE');
            assert.equal(result.outstanding[0].state, 'open');
            assert.equal(result.outstanding[0].reasonCode, 'NETWORK_TIMEOUT');

            // 冻结不得因为紧急关闭被解除。
            const freezes = await client.query(
                `SELECT state FROM resource_freeze_records WHERE takedown_request_id = $1`, [requestId]);
            assert.equal(freezes.rows.length, 1);
            assert.equal(freezes.rows[0].state, 'frozen', '紧急关闭不得解冻内容');

            // 待对账条目可以被运营台账读到。
            const listed = await listTakedownEmergencyItems({ takedownRequestId: requestId }, client);
            assert.equal(listed.length, 1);
            assert.equal(listed[0].actionId, result.outstanding[0].actionId);

            // 逐条处置：对账确认完成。
            const resolved = await resolveTakedownEmergencyItem(result.outstanding[0].id, client, {
                actor: 'test', note: '回读确认远端已撤销', state: 'reconciled',
            });
            assert.equal(resolved.state, 'reconciled');
            assert.equal(resolved.closedBy, 'test');

            // 处置过的条目不得再次处置。
            await assert.rejects(resolveTakedownEmergencyItem(result.outstanding[0].id, client, {
                actor: 'test', note: '重复处置', state: 'reconciled',
            }), (error: unknown) => (error as { code?: string }).code === 'EMERGENCY_ITEM_ALREADY_RESOLVED');

            // 紧急关闭后仍可归档关闭。
            const closed = await closeTakedownRequest(requestId, client, { actor: 'test', note: '归档' });
            assert.equal(closed.state, 'closed');
        } finally {
            client.release();
        }
    }, { lockTimeoutMs: 5000 });
});

test('P0-03 明确未完成的动作仍然阻断紧急关闭', async () => {
    await withScratchDatabase(async database => {
        const client = await database.connect();
        try {
            for (const blocking of ['pending', 'failed', 'in_progress']) {
                const requestId = await seedRequest(client, ['succeeded', blocking]);
                await assert.rejects(emergencyCloseTakedownRequest(requestId, client, {
                    actor: 'test', reason: '尝试紧急关闭', confirmed: true,
                }), (error: unknown) => {
                    assert.equal((error as { code?: string }).code, 'TAKEDOWN_EMERGENCY_BLOCKED');
                    return true;
                }, `动作状态 ${blocking} 必须阻断紧急关闭`);
                const row = (await client.query('SELECT state FROM resource_takedown_requests WHERE id = $1', [requestId])).rows[0];
                assert.notEqual(row.state, 'emergency_closed', '被阻断的工单不得进入紧急关闭终态');
            }
        } finally {
            client.release();
        }
    }, { lockTimeoutMs: 5000 });
});

test('P0-03 紧急关闭缺少显式确认或原因时明确失败', async () => {
    await withScratchDatabase(async database => {
        const client = await database.connect();
        try {
            const requestId = await seedRequest(client, ['unknown']);
            await assert.rejects(emergencyCloseTakedownRequest(requestId, client, {
                actor: 'test', reason: '缺少确认位', confirmed: false,
            }), (error: unknown) => {
                assert.equal((error as { code?: string }).code, 'TAKEDOWN_EMERGENCY_NOT_CONFIRMED');
                return true;
            });
            await assert.rejects(emergencyCloseTakedownRequest(requestId, client, {
                actor: 'test', reason: '', confirmed: true,
            }), (error: unknown) => {
                assert.ok(error instanceof TakedownClosureError);
                assert.equal((error as { statusCode?: number }).statusCode, 400);
                return true;
            });
            // 终结态不得重复紧急关闭。
            await emergencyCloseTakedownRequest(requestId, client, {
                actor: 'test', reason: '首次紧急关闭', confirmed: true,
            });
            await assert.rejects(emergencyCloseTakedownRequest(requestId, client, {
                actor: 'test', reason: '重复紧急关闭', confirmed: true,
            }), (error: unknown) => (error as { code?: string }).code === 'TAKEDOWN_NOT_OPEN');
        } finally {
            client.release();
        }
    }, { lockTimeoutMs: 5000 });
});
