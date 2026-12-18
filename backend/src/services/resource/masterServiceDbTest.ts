import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool } from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import {
    applyMasterMerge,
    bindCandidateToEdition,
    createMasterWithDefaultEdition,
    getMasterBundle,
    MasterServiceError,
    mergeMastersPreview,
} from './masterService.js';

/**
 * masterService 的数据库集成验收（隔离 PostgreSQL 16）。
 *
 * 覆盖：
 * - MIG-02 主档与发行版本身份、同一候选显式选版
 * - MIG-04 乐观并发与归并预览失效
 * - 合并只改绑定关系，不删除候选与原始内容
 */

async function insertCandidate(database: Pool, sourceId: string, externalKey: string): Promise<string> {
    const result = await database.query(`INSERT INTO resource_candidates (source_id, external_key, title, resource_type)
        VALUES ($1, $2, $3, 'generic') RETURNING id`, [sourceId, externalKey, `候选 ${externalKey}`]);
    return String(result.rows[0].id);
}

test('masterService：主档身份、选版绑定与归并预览', async () => {
    if (!process.env.DATABASE_URL) return;
    await withScratchDatabase(async database => {
        const source = await database.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', 'MIG-02') RETURNING id`);
        const sourceId = String(source.rows[0].id);

        const first = await createMasterWithDefaultEdition(database, {
            title: '剧集 A', resourceType: 'video', releaseYear: 2024, masterKey: 'master-alpha',
        });
        const second = await createMasterWithDefaultEdition(database, {
            title: '剧集 A', resourceType: 'video', releaseYear: 2024, masterKey: 'master-beta',
        });
        const firstEdition = first.editions[0];
        const secondEdition = second.editions[0];

        await test('MIG-02 新主档与 default 发行版本同事务建立，键与版本稳定', async () => {
            assert.equal(first.master.masterKey, 'master-alpha', '主档键创建后不得变化');
            assert.equal(first.master.version, 1, '主档版本从 1 开始');
            assert.equal(firstEdition.editionKey, 'default', '每个主档至少有一个 default 发行版本');
            assert.equal(firstEdition.version, 1, '发行版本版本从 1 开始');
            const bundle = await getMasterBundle(database, first.master.id);
            assert.equal(bundle.editions.length, 1);
        });

        const candidateA = await insertCandidate(database, sourceId, 'candidate-a');
        const candidateB = await insertCandidate(database, sourceId, 'candidate-b');

        await test('MIG-02 绑定候选到发行版本并递增版本；过期预期版本被拒绝', async () => {
            const bound = await bindCandidateToEdition(database, {
                candidateId: candidateA,
                editionId: firstEdition.id,
                masterId: first.master.id,
                bindingKind: 'PRIMARY',
                scopeKey: 'default',
                state: 'active',
                expectedMasterVersion: 1,
                expectedEditionVersion: 1,
                actor: 'web-admin',
            });
            assert.equal(bound.binding.candidateId, candidateA);
            assert.equal(bound.masterVersion, 2, '绑定后主档版本应递增');
            assert.equal(bound.editionVersion, 2, '绑定后发行版本版本应递增');

            await assert.rejects(
                () => bindCandidateToEdition(database, {
                    candidateId: candidateA,
                    editionId: firstEdition.id,
                    masterId: first.master.id,
                    bindingKind: 'VARIANT',
                    scopeKey: 'v2',
                    state: 'active',
                    expectedMasterVersion: 1,
                    expectedEditionVersion: 1,
                }),
                (error: unknown) => error instanceof MasterServiceError && error.code === 'VERSION_CONFLICT',
            );

            await assert.rejects(
                () => bindCandidateToEdition(database, {
                    candidateId: candidateB,
                    editionId: secondEdition.id,
                    masterId: first.master.id,
                    bindingKind: 'PRIMARY',
                    scopeKey: 'default',
                    state: 'active',
                    expectedMasterVersion: 2,
                    expectedEditionVersion: 2,
                }),
                (error: unknown) => error instanceof MasterServiceError && error.code === 'MASTER_EDITION_MISMATCH',
            );
        });

        await test('MIG-04 归并预览在来源绑定变化后失效，必须重新预览', async () => {
            await bindCandidateToEdition(database, {
                candidateId: candidateB,
                editionId: secondEdition.id,
                masterId: second.master.id,
                bindingKind: 'PRIMARY',
                scopeKey: 'default',
                state: 'active',
                expectedMasterVersion: 1,
                expectedEditionVersion: 1,
                actor: 'web-admin',
            });

            const previewClient = await database.connect();
            let preview;
            try {
                preview = await mergeMastersPreview(previewClient, {
                    sourceMasterId: second.master.id,
                    targetMasterId: first.master.id,
                });
            } finally {
                previewClient.release();
            }
            assert.ok(preview.previewDigest, '预览必须返回摘要');
            assert.equal(preview.expectedVersions.sourceMasterId, second.master.id);

            // 预览之后来源绑定发生变化
            const candidateC = await insertCandidate(database, sourceId, 'candidate-c');
            const secondBundle = await getMasterBundle(database, second.master.id);
            await bindCandidateToEdition(database, {
                candidateId: candidateC,
                editionId: secondBundle.editions[0].id,
                masterId: second.master.id,
                bindingKind: 'COLLECTION_MEMBER',
                scopeKey: 'c',
                state: 'active',
                expectedMasterVersion: secondBundle.master.version,
                expectedEditionVersion: secondBundle.editions[0].version,
                actor: 'web-admin',
            });

            await assert.rejects(
                () => applyMasterMerge(database, {
                    previewDigest: preview.previewDigest,
                    expectedVersions: preview.expectedVersions,
                    actor: 'web-admin',
                }),
                (error: unknown) => error instanceof MasterServiceError && error.code === 'MERGE_PREVIEW_STALE',
            );

            const unchanged = await database.query(`SELECT status, merged_into_id FROM resource_masters WHERE id = $1`, [second.master.id]);
            assert.equal(unchanged.rows[0].status, 'active', '预览失效时不得执行归并');
            assert.equal(unchanged.rows[0].merged_into_id, null, '预览失效时不得改写合并目标');
        });

        await test('MIG-04 重新预览后可完成归并，只改绑定关系且不删除候选', async () => {
            const previewClient = await database.connect();
            let preview;
            try {
                preview = await mergeMastersPreview(previewClient, {
                    sourceMasterId: second.master.id,
                    targetMasterId: first.master.id,
                });
            } finally {
                previewClient.release();
            }
            const applied = await applyMasterMerge(database, {
                previewDigest: preview.previewDigest,
                expectedVersions: preview.expectedVersions,
                actor: 'web-admin',
                reason: '同一作品重复来源',
            });
            assert.ok(applied.previewDigest, '归并后应返回预览摘要');

            const merged = await database.query(`SELECT status, merged_into_id, version FROM resource_masters WHERE id = $1`, [second.master.id]);
            assert.equal(merged.rows[0].status, 'merged', '来源主档应标记为 merged');
            assert.equal(merged.rows[0].merged_into_id, first.master.id, '来源主档应指向合并目标');
            assert.ok(Number(merged.rows[0].version) > 1, '归并应递增主档版本');

            const survivors = await database.query(`SELECT count(*)::int AS count FROM resource_candidates WHERE id = ANY($1::uuid[])`,
            [[candidateA, candidateB]]);
            assert.equal(survivors.rows[0].count, 2, '归并不得删除候选');

            const moved = await database.query(`SELECT state, edition_id FROM resource_master_bindings WHERE candidate_id = $1`, [candidateB]);
            assert.equal(moved.rows[0].state, 'active', '合并后的绑定应保持活动');
            assert.equal(moved.rows[0].edition_id, firstEdition.id, '合并后的绑定应指向目标发行版本');
        });

        await test('MIG-04 主档不得自合并：预览给出阻塞冲突，提交被拒绝', async () => {
            const previewClient = await database.connect();
            let preview;
            try {
                preview = await mergeMastersPreview(previewClient, {
                    sourceMasterId: first.master.id,
                    targetMasterId: first.master.id,
                });
            } finally {
                previewClient.release();
            }
            const selfMerge = preview.conflicts.find(conflict => conflict.code === 'SELF_MERGE');
            assert.ok(selfMerge, '自合并必须在预览中给出冲突');
            assert.equal(selfMerge?.blocking, true, '自合并冲突必须阻塞提交');

            await assert.rejects(
                () => applyMasterMerge(database, {
                    previewDigest: preview.previewDigest,
                    expectedVersions: preview.expectedVersions,
                    actor: 'web-admin',
                }),
                (error: unknown) => error instanceof MasterServiceError && error.code === 'MERGE_BLOCKED',
            );

            const unchanged = await database.query(`SELECT status, merged_into_id FROM resource_masters WHERE id = $1`, [first.master.id]);
            assert.equal(unchanged.rows[0].status, 'active', '自合并不得改变主档状态');
            assert.equal(unchanged.rows[0].merged_into_id, null, '自合并不得写入合并目标');
        });
    });
});
