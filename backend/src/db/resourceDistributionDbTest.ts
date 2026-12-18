import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { withEmptyDatabase } from './scratchDatabase.js';
import { databaseStatus, DATABASE_ASSETS, migrateDatabase } from './migrations.js';

const fingerprint = `sha256:${'a'.repeat(64)}`;

test('empty-database snapshot bootstrap includes every migration and resource distribution table', async () => {
    await withEmptyDatabase(async database => {
        const status = await migrateDatabase(database);
        assert.equal(status.current, true);
        // 迁移链会继续追加（2026121613 AI、2026121614 多来源与图片），因此这里断言「已应用包含最新版本」
        // 而不是「最后一条就是最新版本」。
        assert.ok(status.applied.some(row => row.version === '2026121613'),
            'AI 迁移 2026121613 必须出现在迁移账本中');
        const result = await database.query(`SELECT table_name FROM information_schema.tables
            WHERE table_schema = 'public' AND table_name LIKE 'resource_%'
            ORDER BY table_name`);
        const expected = [
            'resource_ad_insertion_items', 'resource_ad_insertion_plans', 'resource_ai_inference_cache', 'resource_ai_jobs',
            'resource_ai_suggestions',
            'resource_asset_heads', 'resource_asset_sets', 'resource_assets',
            'resource_audit_events',
            'resource_automation_gate_events', 'resource_automation_gate_heads', 'resource_automation_requests',
            'resource_brand_assets',
            'resource_candidate_parts', 'resource_candidates', 'resource_cloud_save_rules', 'resource_cloud_shares',
            'resource_collection_tasks', 'resource_delivery_selections',
            'resource_distribution_files', 'resource_distribution_plans', 'resource_distribution_schedule',
            'resource_distribution_targets', 'resource_duplicate_cluster_members', 'resource_duplicate_clusters',
            'resource_edition_episode_updates', 'resource_edition_source_coverage', 'resource_edition_tracking_config',
            'resource_editions', 'resource_execution_routes', 'resource_external_operations',
            'resource_freeze_records',
            'resource_halo_publish_outbox', 'resource_halo_publish_step_attempts', 'resource_halo_publish_steps',
            'resource_halo_reconciliation_blocks', 'resource_manual_shares',
            'resource_master_bindings', 'resource_masters',
            'resource_operation_action_receipts', 'resource_operation_attempts',
            'resource_operation_incident_members', 'resource_operation_incidents', 'resource_operational_metric_snapshots',
            'resource_parse_jobs',
            'resource_processing_items', 'resource_processing_jobs', 'resource_processing_policies',
            'resource_publication_bindings', 'resource_publication_items', 'resource_publication_keys', 'resource_publish_queue',
            'resource_raw_contents',
            'resource_raw_heads', 'resource_raw_revisions', 'resource_raw_snapshots',
            'resource_reconciliation_findings', 'resource_reconciliation_runs',
            'resource_review_case_events', 'resource_review_case_members', 'resource_review_cases', 'resource_reviews',
            'resource_shadow_assessments', 'resource_shadow_replay_batches',
            'resource_share_health_checks', 'resource_share_health_states', 'resource_share_links',
            'resource_source_cursors',
            'resource_source_policy_revisions', 'resource_source_revisions', 'resource_sources',
            'resource_stale_episode_alerts',
            'resource_storage_cleanup_items', 'resource_storage_cleanup_runs', 'resource_storage_config',
            'resource_storage_orphan_files', 'resource_storage_orphan_scans', 'resource_storage_reservations',
            'resource_storage_volumes',
            'resource_takedown_actions', 'resource_takedown_metrics', 'resource_takedown_requests',
        ];
        const actual = result.rows.map(row => String(row.table_name));
        // 后续迁移（如 2026121614 多来源与图片）会继续增加 resource_% 表，因此这里断言
        // 「既有表不得缺失」，并对本里程碑新增的三张 AI 表做严格集合断言。
        assert.deepEqual(expected.filter(table => !actual.includes(table)), []);
        assert.deepEqual(actual.filter(table => table.startsWith('resource_ai_')).sort(),
            ['resource_ai_inference_cache', 'resource_ai_jobs', 'resource_ai_suggestions']);
        assert.equal((await migrateDatabase(database)).current, true);
    });
});

test('asset immutability, candidate lineage, task keys and publication constraints hold in PostgreSQL', async () => {
    await withEmptyDatabase(async scratch => {
        await migrateDatabase(scratch, { replay: true });
            const source = (await scratch.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', 'source') RETURNING id`)).rows[0].id;
            const candidate = (await scratch.query(`INSERT INTO resource_candidates (source_id, external_key, title, status)
                VALUES ($1, 'fixture', 'Fixture', 'approved') RETURNING id`, [source])).rows[0].id;
            const account = (await scratch.query(`INSERT INTO storage_accounts (type, name, config)
                VALUES ('baidu', 'test', '{}'::jsonb) RETURNING id`)).rows[0].id;
            const transferId = 'resource-distribution:test';
            await scratch.query(`INSERT INTO transfer_tasks (source_type, id, kind, title, status) VALUES
                ('resource_distribution', $1, 'resource', 'Fixture', 'pending'),
                ('resource_processing', 'resource-processing:test', 'resource', 'Fixture', 'pending')`, [transferId]);
            const fileId = (await scratch.query(`INSERT INTO files (name, stored_name, type, size, path)
                VALUES ('fixture.txt', 'fixture.txt', 'document', 3, 'fixture.txt') RETURNING id`)).rows[0].id;
            await assert.rejects(scratch.query(`INSERT INTO resource_asset_sets
                (candidate_id, kind, version, content_fingerprint, status, is_current)
                VALUES ($1, 'ORIGINAL', 1, $2, 'READY', true)`, [candidate, fingerprint]));
            const originalId = (await scratch.query(`INSERT INTO resource_asset_sets
                (candidate_id, kind, version, content_fingerprint, status, is_current)
                VALUES ($1, 'ORIGINAL', 1, $2, 'BUILDING', false) RETURNING id`, [candidate, fingerprint])).rows[0].id;
            const originalAssetId = (await scratch.query(`INSERT INTO resource_assets
                (asset_set_id, file_id, relative_path, file_name, size_bytes, sha256)
                VALUES ($1, $2, 'fixture.txt', 'fixture.txt', 3, $3) RETURNING id`,
            [originalId, fileId, 'a'.repeat(64)])).rows[0].id;
            await scratch.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [originalId]);
            const derivedId = (await scratch.query(`INSERT INTO resource_asset_sets
                (candidate_id, parent_set_id, kind, version, content_fingerprint)
                VALUES ($1, $2, 'CLEANED', 2, $3) RETURNING id`, [candidate, originalId, fingerprint])).rows[0].id;
            await assert.rejects(scratch.query(`UPDATE resource_asset_sets SET status = 'READY' WHERE id = $1`, [derivedId]));
            await assert.rejects(scratch.query(`INSERT INTO resource_asset_sets
                (candidate_id, parent_set_id, kind, version, content_fingerprint)
                VALUES ($1, $2, 'BRANDED', 3, $3)`, [source, originalId, fingerprint]));
            await assert.rejects(scratch.query(`UPDATE resource_assets SET file_name = 'changed.txt' WHERE id = $1`, [originalAssetId]));
            await assert.rejects(scratch.query(`INSERT INTO resource_assets (asset_set_id, relative_path, file_name)
                VALUES ($1, 'extra.txt', 'extra.txt')`, [originalId]));
            await assert.rejects(scratch.query(`DELETE FROM files WHERE id = $1`, [fileId]));
            const policyId = (await scratch.query(`INSERT INTO resource_processing_policies (candidate_id)
                VALUES ($1) RETURNING id`, [candidate])).rows[0].id;
            const jobId = (await scratch.query(`INSERT INTO resource_processing_jobs
                (candidate_id, input_set_id, output_set_id, policy_id, transfer_task_id, policy_snapshot)
                VALUES ($1, $2, $3, $4, 'resource-processing:test', '{"cleanEnabled":false}'::jsonb) RETURNING id`,
            [candidate, originalId, derivedId, policyId])).rows[0].id;
            const outputAssetId = (await scratch.query(`INSERT INTO resource_assets
                (asset_set_id, relative_path, file_name, size_bytes, sha256)
                VALUES ($1, 'fixture.txt', 'fixture.txt', 3, $2) RETURNING id`,
            [derivedId, 'a'.repeat(64)])).rows[0].id;
            await scratch.query(`UPDATE resource_asset_sets SET status = 'READY' WHERE id = $1`, [derivedId]);
            await scratch.query(`INSERT INTO resource_processing_items
                (job_id, input_set_id, input_asset_id, output_set_id, output_asset_id, action, status)
                VALUES ($1, $2, $3, $4, $5, 'KEEP', 'SUCCEEDED')`,
            [jobId, originalId, originalAssetId, derivedId, outputAssetId]);
            const planId = (await scratch.query(`INSERT INTO resource_distribution_plans
                (candidate_id, asset_set_id, idempotency_key, state)
                VALUES ($1, $2, 'plan-key', 'QUEUED') RETURNING id`, [candidate, originalId])).rows[0].id;
            const targetId = (await scratch.query(`INSERT INTO resource_distribution_targets
                (plan_id, provider, storage_account_id, target_folder, transfer_mode, transfer_task_id)
                VALUES ($1, 'baidu', $2, '/fixture', 'REMOTE_COPY', $3) RETURNING id`,
            [planId, account, transferId])).rows[0].id;
            await assert.rejects(scratch.query(`UPDATE resource_asset_sets SET content_fingerprint = $2 WHERE id = $1`,
                [originalId, `sha256:${'b'.repeat(64)}`]));
            await assert.rejects(scratch.query(`INSERT INTO resource_distribution_targets
                (plan_id, provider, storage_account_id, target_folder, transfer_mode, transfer_task_id, state)
                VALUES ($1, 'baidu', $2, '/missing', 'REMOTE_COPY', 'missing-task', 'READY')`, [planId, account]));
            await assert.rejects(scratch.query(`INSERT INTO resource_share_links
                (target_id, provider, share_id, share_url, state) VALUES ($1, 'baidu', 'share', 'https://example.invalid/s', 'READY')`, [targetId]));
            await scratch.query(`INSERT INTO resource_share_links
                (target_id, provider, share_id, share_url, state, last_checked_at)
                VALUES ($1, 'baidu', 'share', 'https://example.invalid/s', 'READY', now())`, [targetId]);
            await assert.rejects(scratch.query(`INSERT INTO resource_share_links
                (target_id, provider, share_id, share_url, state, last_checked_at)
                VALUES ($1, 'baidu', 'share', 'https://example.invalid/duplicate', 'READY', now())`, [targetId]));
            await scratch.query(`INSERT INTO resource_share_links
                (target_id, provider, share_id, share_url, state, revoked_at)
                VALUES ($1, 'baidu', 'share-2', 'https://example.invalid/s2', 'REVOKED', now())`, [targetId]);
    });
});

test('an older image cannot inspect a database after a newer migration is applied', async () => {
    await withEmptyDatabase(async database => {
        await migrateDatabase(database, { replay: true });
        const directory = await mkdtemp(join(tmpdir(), 'tgvault-old-image-'));
        const assets = new URL(`${pathToFileURL(directory).href}/`);
        try {
            const migrationsDirectory = new URL('migrations/', assets);
            await mkdir(migrationsDirectory);
            await copyFile(new URL('baseline.sql', DATABASE_ASSETS), new URL('baseline.sql', assets));
            const names = await readdir(new URL('migrations/', DATABASE_ASSETS));
            for (const name of names.filter(name => name !== '2026121401_resource_distribution.sql')) {
                await copyFile(new URL(`migrations/${name}`, DATABASE_ASSETS), new URL(`migrations/${name}`, assets));
            }
            await assert.rejects(databaseStatus(database, assets), /Database contains unknown\/newer migration 2026121401/);
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });
});
