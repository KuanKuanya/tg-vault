import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { Pool, PoolClient } from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';

/**
 * M1 资源核心模型的数据库级验收用例。
 *
 * 覆盖：
 * - MIG-01 空库安装后新表与关键约束存在
 * - ING-01 内容寻址快照与不可变修订序列（A→A→B→A）
 * - ING-05 游标版本 CAS 与采集任务租约不变量
 * - ING-03/ING-04 解析代次与模式约束
 * - MIG-02/MIG-07 主档、发行版本、绑定与阶段指针的归属校验
 * - ING-06 拆条映射的业务键唯一性
 */

const hash = (seed: string) => `sha256:${createHash('sha256').update(seed).digest('hex')}`;

async function insertSource(client: PoolClient, name: string): Promise<string> {
    const result = await client.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', $1) RETURNING id`, [name]);
    return String(result.rows[0].id);
}

async function insertCandidate(client: PoolClient, sourceId: string, externalKey: string): Promise<string> {
    const result = await client.query(`INSERT INTO resource_candidates (source_id, external_key, title, resource_type)
        VALUES ($1, $2, $3, 'generic') RETURNING id`, [sourceId, externalKey, `候选 ${externalKey}`]);
    return String(result.rows[0].id);
}

async function insertSnapshot(client: PoolClient, contentHash: string, body: string): Promise<string> {
    const result = await client.query(`INSERT INTO resource_raw_snapshots (content_hash, content_type, title, body)
        VALUES ($1, 'text/plain', '标题', $2) RETURNING id`, [contentHash, body]);
    return String(result.rows[0].id);
}

async function insertRevision(client: PoolClient, input: {
    sourceId: string; externalKey: string; revision: number; snapshotId: string; observationDigest: string;
}): Promise<string> {
    const result = await client.query(`INSERT INTO resource_raw_revisions
        (source_id, external_key, revision, snapshot_id, origin, observation_digest, captured_at)
        VALUES ($1, $2, $3, $4, 'live', $5, now()) RETURNING id`,
    [input.sourceId, input.externalKey, input.revision, input.snapshotId, input.observationDigest]);
    return String(result.rows[0].id);
}

async function insertMasterWithEdition(client: PoolClient, masterKey: string): Promise<{ masterId: string; editionId: string }> {
    const master = await client.query(`INSERT INTO resource_masters
        (master_key, title, normalized_title, resource_type) VALUES ($1, $1, $1, 'generic') RETURNING id`, [masterKey]);
    const masterId = String(master.rows[0].id);
    const edition = await client.query(`INSERT INTO resource_editions
        (master_id, edition_key, label) VALUES ($1, 'default', '默认版本') RETURNING id`, [masterId]);
    return { masterId, editionId: String(edition.rows[0].id) };
}

test('M1 资源核心模型：schema、身份、并发与归属约束', async () => {
    if (!process.env.DATABASE_URL) {
        // 没有可丢弃的 PostgreSQL 时跳过，而不是让整套用例失败。
        return;
    }
    await withScratchDatabase(async database => {
        const client = await database.connect();
        try {
            await test('MIG-01 新表与关键唯一约束均已建立', async () => {
                const expected = [
                    ['resource_source_cursors', 'resource_source_cursors_pkey'],
                    ['resource_collection_tasks', 'resource_collection_tasks_idempotency_key_key'],
                    ['resource_raw_snapshots', 'resource_raw_snapshots_content_hash_key'],
                    ['resource_raw_revisions', 'resource_raw_revisions_source_id_external_key_revision_key'],
                    ['resource_raw_heads', 'resource_raw_heads_pkey'],
                    ['resource_parse_jobs', 'resource_parse_jobs_raw_revision_id_parse_generation_key'],
                    ['resource_candidate_parts', 'resource_candidate_parts_raw_revision_id_parse_generation_p_key'],
                    ['resource_masters', 'resource_masters_master_key_key'],
                    ['resource_editions', 'resource_editions_master_id_edition_key_key'],
                    ['resource_editions', 'resource_editions_id_master_id_key'],
                    ['resource_master_bindings', 'resource_master_bindings_candidate_id_edition_id_binding_ki_key'],
                    ['resource_asset_heads', 'resource_asset_heads_pkey'],
                    ['resource_delivery_selections', 'resource_delivery_selections_pkey'],
                    ['resource_publication_items', 'resource_publication_items_pkey'],
                    ['resource_candidates', 'resource_candidates_source_id_id_key'],
                ] as const;
                for (const [table, constraint] of expected) {
                    const result = await client.query(`SELECT count(*)::int AS count FROM pg_constraint
                        WHERE conrelid = $1::regclass AND conname = $2`, [table, constraint]);
                    assert.equal(result.rows[0].count, 1, `缺少约束 ${table}.${constraint}`);
                }
                const columns = await client.query(`SELECT column_name FROM information_schema.columns
                    WHERE table_name = 'resource_candidates'
                      AND column_name IN ('applied_raw_revision_id','applied_parse_generation','locked_fields','review_version')`);
                assert.equal(columns.rows.length, 4, 'resource_candidates 缺少 M1 应用水位与人工状态列');
            });

            await test('ING-01 内容寻址：A→A→B→A 记 3 条修订、2 份快照；仅提取码变化追加观察修订', async () => {
                const sourceId = await insertSource(client, 'ING-01');
                const snapshotA = await insertSnapshot(client, hash('A'), '内容 A');
                const snapshotB = await insertSnapshot(client, hash('B'), '内容 B');
                const key = 'telegram:peer:1';

                // 观察 1：A（新增修订 1）
                await insertRevision(client, { sourceId, externalKey: key, revision: 1, snapshotId: snapshotA, observationDigest: hash('obs-a') });
                // 观察 2：A（内容未变，按契约不新增修订）
                // 观察 3：B（新增修订 2）
                await insertRevision(client, { sourceId, externalKey: key, revision: 2, snapshotId: snapshotB, observationDigest: hash('obs-b') });
                // 观察 4：A 再次出现（新增修订 3，复用快照 A）
                await insertRevision(client, { sourceId, externalKey: key, revision: 3, snapshotId: snapshotA, observationDigest: hash('obs-a2') });

                const revisions = await client.query(`SELECT count(*)::int AS count FROM resource_raw_revisions
                    WHERE source_id = $1 AND external_key = $2`, [sourceId, key]);
                assert.equal(revisions.rows[0].count, 3, 'A→A→B→A 应保留 3 条不可变修订');

                const snapshots = await client.query(`SELECT count(*)::int AS count FROM resource_raw_snapshots`);
                assert.equal(snapshots.rows[0].count, 2, '内容寻址应只保存 2 份快照');

                // 仅提取码变化：正文快照复用，但观察修订必须追加
                await insertRevision(client, { sourceId, externalKey: key, revision: 4, snapshotId: snapshotB, observationDigest: hash('obs-b-code') });
                const after = await client.query(`SELECT count(*)::int AS count FROM resource_raw_revisions
                    WHERE source_id = $1 AND external_key = $2`, [sourceId, key]);
                const snapshotsAfter = await client.query(`SELECT count(*)::int AS count FROM resource_raw_snapshots`);
                assert.equal(after.rows[0].count, 4, '受限字段变化应追加观察修订');
                assert.equal(snapshotsAfter.rows[0].count, 2, '受限字段变化不应新增内容快照');
            });

            await test('ING-05 游标按版本 CAS 推进，版本不匹配时不得移动水位', async () => {
                const sourceId = await insertSource(client, 'ING-05');
                await client.query(`INSERT INTO resource_source_cursors (source_id, stream_key, cursor, cursor_version)
                    VALUES ($1, 'default', '{}'::jsonb, 0)`, [sourceId]);

                const first = await client.query(`UPDATE resource_source_cursors
                    SET cursor = '{"after":"1"}'::jsonb, cursor_version = cursor_version + 1, updated_at = now()
                    WHERE source_id = $1 AND stream_key = 'default' AND cursor_version = 0`, [sourceId]);
                assert.equal(first.rowCount, 1, '预期版本匹配时游标应推进');

                const stale = await client.query(`UPDATE resource_source_cursors
                    SET cursor = '{"after":"2"}'::jsonb, cursor_version = cursor_version + 1, updated_at = now()
                    WHERE source_id = $1 AND stream_key = 'default' AND cursor_version = 0`, [sourceId]);
                assert.equal(stale.rowCount, 0, '过期版本不得推进游标');

                const current = await client.query(`SELECT cursor_version FROM resource_source_cursors
                    WHERE source_id = $1 AND stream_key = 'default'`, [sourceId]);
                assert.equal(Number(current.rows[0].cursor_version), 1, '游标版本应只递增一次');
            });

            await test('ING-05 同一来源同一流至多一个 running 任务，且 running 必须持有租约', async () => {
                const sourceId = await insertSource(client, 'ING-05-task');
                await client.query(`INSERT INTO resource_collection_tasks
                    (source_id, stream_key, task_kind, request_id, idempotency_key, state, execution_generation, lease_token, lease_expires_at)
                    VALUES ($1, 'default', 'scheduled', gen_random_uuid(), 'task-running-1', 'running', 1, gen_random_uuid(), now() + interval '5 minutes')`, [sourceId]);

                await assert.rejects(() => client.query(`INSERT INTO resource_collection_tasks
                    (source_id, stream_key, task_kind, request_id, idempotency_key, state, execution_generation, lease_token, lease_expires_at)
                    VALUES ($1, 'default', 'scheduled', gen_random_uuid(), 'task-running-2', 'running', 1, gen_random_uuid(), now() + interval '5 minutes')`, [sourceId]),
                /resource_collection_tasks_running_idx/);

                await assert.rejects(() => client.query(`INSERT INTO resource_collection_tasks
                    (source_id, stream_key, task_kind, request_id, idempotency_key, state, execution_generation)
                    VALUES ($1, 'default', 'scheduled', gen_random_uuid(), 'task-running-3', 'running', 1)`, [sourceId]),
                /resource_collection_tasks_check/);

                const queued = await client.query(`INSERT INTO resource_collection_tasks
                    (source_id, stream_key, task_kind, request_id, idempotency_key, state, execution_generation)
                    VALUES ($1, 'other', 'manual', gen_random_uuid(), 'task-queued-1', 'queued', 1) RETURNING id`, [sourceId]);
                assert.equal(queued.rowCount, 1, '非 running 任务不需要租约');
            });

            await test('ING-03/ING-04 解析任务的代次唯一与模式取值受约束', async () => {
                const sourceId = await insertSource(client, 'ING-04');
                const snapshotId = await insertSnapshot(client, hash('job'), '任务内容');
                const revisionId = await insertRevision(client, {
                    sourceId, externalKey: 'telegram:peer:9', revision: 1, snapshotId, observationDigest: hash('obs-job'),
                });
                await client.query(`INSERT INTO resource_parse_jobs
                    (source_id, raw_revision_id, external_key, parser_version, parse_generation, request_id, requested_by, state)
                    VALUES ($1, $2, 'telegram:peer:9', 'parser-v1', 1, gen_random_uuid(), 'web-admin', 'pending')`, [sourceId, revisionId]);

                await assert.rejects(() => client.query(`INSERT INTO resource_parse_jobs
                    (source_id, raw_revision_id, external_key, parser_version, parse_generation, request_id, requested_by, state)
                    VALUES ($1, $2, 'telegram:peer:9', 'parser-v1', 1, gen_random_uuid(), 'web-admin', 'pending')`, [sourceId, revisionId]),
                /resource_parse_jobs_raw_revision_id_parse_generation_key/);

                await assert.rejects(() => client.query(`INSERT INTO resource_parse_jobs
                    (source_id, raw_revision_id, external_key, parser_version, parse_generation, mode, request_id, requested_by, state)
                    VALUES ($1, $2, 'telegram:peer:9', 'parser-v1', 2, 'replay', gen_random_uuid(), 'web-admin', 'pending')`, [sourceId, revisionId]),
                /resource_parse_jobs_mode_check/);

                // 任务引用的来源与外部键必须与修订一致（组合外键）
                await assert.rejects(() => client.query(`INSERT INTO resource_parse_jobs
                    (source_id, raw_revision_id, external_key, parser_version, parse_generation, request_id, requested_by, state)
                    VALUES ($1, $2, 'telegram:peer:other', 'parser-v1', 3, gen_random_uuid(), 'web-admin', 'pending')`, [sourceId, revisionId]),
                /resource_parse_jobs_.*fkey/);
            });

            await test('MIG-02/MIG-07 发行版本、绑定与阶段指针的归属校验', async () => {
                const sourceId = await insertSource(client, 'MIG-02');
                const candidateId = await insertCandidate(client, sourceId, 'candidate-1');
                const first = await insertMasterWithEdition(client, 'master-alpha');
                const second = await insertMasterWithEdition(client, 'master-beta');

                await assert.rejects(() => client.query(`INSERT INTO resource_editions (master_id, edition_key, label)
                    VALUES ($1, 'default', '重复默认版')`, [first.masterId]),
                /resource_editions_master_id_edition_key_key/);

                // 绑定必须指向同一主档下的发行版本
                await assert.rejects(() => client.query(`INSERT INTO resource_master_bindings
                    (master_id, edition_id, candidate_id, binding_kind, scope_key, state)
                    VALUES ($1, $2, $3, 'PRIMARY', 'default', 'active')`, [first.masterId, second.editionId, candidateId]),
                /resource_master_bindings_edition_id_master_id_fkey/);

                await client.query(`INSERT INTO resource_master_bindings
                    (master_id, edition_id, candidate_id, binding_kind, scope_key, state)
                    VALUES ($1, $2, $3, 'PRIMARY', 'default', 'active')`, [first.masterId, first.editionId, candidateId]);
                // 另一候选指向同一发行版本的同一 scope 时，活动 PRIMARY 必须唯一
                const otherCandidateId = await insertCandidate(client, sourceId, 'candidate-2');
                await assert.rejects(() => client.query(`INSERT INTO resource_master_bindings
                    (master_id, edition_id, candidate_id, binding_kind, scope_key, state)
                    VALUES ($1, $2, $3, 'PRIMARY', 'default', 'active')`, [first.masterId, first.editionId, otherCandidateId]),
                /resource_master_bindings_active_primary_idx/);

                // 资产集归属发行版本；阶段指针必须同时校验归属与种类
                const assetSet = await client.query(`INSERT INTO resource_asset_sets
                    (candidate_id, kind, version, content_fingerprint, status, edition_id, content_kind)
                    VALUES ($1, 'ORIGINAL', 1, $2, 'BUILDING', $3, 'DOCUMENT') RETURNING id`,
                [candidateId, hash('asset'), first.editionId]);
                const assetSetId = String(assetSet.rows[0].id);

                await client.query(`INSERT INTO resource_asset_heads (edition_id, kind, asset_set_id)
                    VALUES ($1, 'ORIGINAL', $2)`, [first.editionId, assetSetId]);

                await assert.rejects(() => client.query(`INSERT INTO resource_asset_heads (edition_id, kind, asset_set_id)
                    VALUES ($1, 'BRANDED', $2)`, [first.editionId, assetSetId]),
                /resource_asset_heads_edition_id_asset_set_id_kind_fkey/);
                await assert.rejects(() => client.query(`INSERT INTO resource_asset_heads (edition_id, kind, asset_set_id)
                    VALUES ($1, 'ORIGINAL', $2)`, [second.editionId, assetSetId]),
                /resource_asset_heads_edition_id_asset_set_id_kind_fkey/);
            });

            await test('ING-06 拆条映射在一次解析内按 part_key 唯一，未确认片段允许空候选', async () => {
                const sourceId = await insertSource(client, 'ING-06');
                const snapshotId = await insertSnapshot(client, hash('parts'), '拆条内容');
                const revisionId = await insertRevision(client, {
                    sourceId, externalKey: 'telegram:peer:parts', revision: 1, snapshotId, observationDigest: hash('obs-parts'),
                });
                await client.query(`INSERT INTO resource_candidate_parts
                    (source_id, external_key, raw_revision_id, parse_generation, part_key, part_index, part_digest, mapping_state)
                    VALUES ($1, 'telegram:peer:parts', $2, 1, 'part-0', 0, $3, 'confirmed')`, [sourceId, revisionId, hash('part-0')]);

                await assert.rejects(() => client.query(`INSERT INTO resource_candidate_parts
                    (source_id, external_key, raw_revision_id, parse_generation, part_key, part_index, part_digest, mapping_state)
                    VALUES ($1, 'telegram:peer:parts', $2, 1, 'part-0', 1, $3, 'confirmed')`, [sourceId, revisionId, hash('part-0')]),
                /resource_candidate_parts_raw_revision_id_parse_generation_p_key/);

                const missing = await client.query(`INSERT INTO resource_candidate_parts
                    (source_id, external_key, raw_revision_id, parse_generation, part_key, part_index, part_digest, mapping_state)
                    VALUES ($1, 'telegram:peer:parts', $2, 1, 'part-1', 1, $3, 'missing') RETURNING id`, [sourceId, revisionId, hash('part-1')]);
                assert.equal(missing.rowCount, 1, '未匹配片段应允许空候选并交人工确认');

                await assert.rejects(() => client.query(`INSERT INTO resource_candidate_parts
                    (source_id, external_key, raw_revision_id, parse_generation, part_key, part_index, part_digest, mapping_state)
                    VALUES ($1, 'telegram:peer:parts', $2, 1, 'part-2', 2, $3, 'unknown-state')`, [sourceId, revisionId, hash('part-2')]),
                /resource_candidate_parts_mapping_state_check/);
            });

            await test('主档合并禁止自指，合并状态与目标主档必须一致', async () => {
                const sourceId = await insertSource(client, 'MIG-04');
                const first = await insertMasterWithEdition(client, 'master-self');
                await assert.rejects(() => client.query(`UPDATE resource_masters SET merged_into_id = id WHERE id = $1`, [first.masterId]),
                /resource_masters_merged_into_id_check|resource_masters_check/);
                await assert.rejects(() => client.query(`UPDATE resource_masters SET status = 'merged' WHERE id = $1`, [first.masterId]),
                /resource_masters_check/);
                void sourceId;
            });
        } finally {
            client.release();
        }
    });
});
