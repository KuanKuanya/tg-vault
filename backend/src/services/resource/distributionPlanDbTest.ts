import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type pg from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import { createResourceDistributionPlan, distributionIdempotencyKey, getResourceDistributionPlan, listResourceDistributionPlans } from './distributionPlanService.js';
import { buildManifest } from './manifestService.js';

const fingerprint = buildManifest([{ relativePath: 'fixture.txt', sizeBytes: 3, sha256: 'b'.repeat(64), role: 'FILE' }]).contentFingerprint;

test('distribution request rejects ambiguous keys, malformed folders and source metadata before database access', async () => {
    assert.equal(distributionIdempotencyKey('test:key', undefined), 'test:key');
    assert.equal(distributionIdempotencyKey('test:key', 'test:key'), 'test:key');
    assert.equal(distributionIdempotencyKey(undefined, 'test:key'), 'test:key');
    assert.throws(() => distributionIdempotencyKey('test:key', 'other'), { code: 'IDEMPOTENCY_KEY_MISMATCH' });
    assert.throws(() => distributionIdempotencyKey('first, second', undefined), { statusCode: 400 });
    const input = {
        candidateId: randomUUID(), assetSetId: randomUUID(), idempotencyKey: 'test',
        sourceRef: { provider: 'baidu', shareId: 'example' },
    };
    const target = { provider: 'baidu' as const, transferMode: 'REMOTE_COPY' as const, storageAccountId: randomUUID(), targetFolder: '/example' };
    for (const targetFolder of ['relative', '/a/../b', '/./path', '//root', '/bad\\folder', '/path/', '/file\tname', '/folder?query']) {
        await assert.rejects(createResourceDistributionPlan({ ...input, targets: [{ ...target, targetFolder }] }), { statusCode: 400 });
    }
    await assert.rejects(createResourceDistributionPlan({ ...input, targets: [target, { ...target, storageAccountId: target.storageAccountId.toUpperCase() }] }), /duplicates/);
    for (const sourceRef of [{ provider: 'baidu' }, { ...input.sourceRef, url: 'https://example.invalid' }, { ...input.sourceRef, fileId: 'a?b' }]) {
        await assert.rejects(createResourceDistributionPlan({ ...input, sourceRef, targets: [target] }), { statusCode: 400 });
    }
    await assert.rejects(getResourceDistributionPlan('invalid'), { statusCode: 400 });
});

async function createFixture(database: pg.Pool, status = 'approved', kind = 'ORIGINAL') {
    const sourceId = (await database.query(`INSERT INTO resource_sources (kind, name) VALUES ('test', 'distribution plan') RETURNING id`)).rows[0].id;
    const candidateId = (await database.query(`INSERT INTO resource_candidates (source_id, external_key, title, status)
        VALUES ($1, 'fixture', 'Fixture resource', $2) RETURNING id`, [sourceId, status])).rows[0].id;
    // 存储账号 (type, name) 唯一：夹具按调用次数取唯一名称。
    const accountId = (await database.query(`INSERT INTO storage_accounts (type, name, config, is_active)
        VALUES ('baidu', $1, '{"accessToken":"must-not-leak"}'::jsonb, true) RETURNING id`,
    [`fixture account ${randomUUID().slice(0, 8)}`])).rows[0].id;
    const quarkAccountId = (await database.query(`INSERT INTO storage_accounts (type, name, config, is_active)
        VALUES ('quark', $1, '{}'::jsonb, true) RETURNING id`,
    [`explicit target account ${randomUUID().slice(0, 8)}`])).rows[0].id;
    const fileId = (await database.query(`INSERT INTO files (name, stored_name, type, size, path)
        VALUES ('fixture.txt', 'fixture.txt', 'document', 3, 'fixture.txt') RETURNING id`)).rows[0].id;
    const setId = (await database.query(`INSERT INTO resource_asset_sets
        (candidate_id, parent_set_id, kind, version, content_fingerprint, status)
        VALUES ($1, NULL, 'ORIGINAL', 1, $2, 'BUILDING') RETURNING id`, [candidateId, fingerprint])).rows[0].id;
    await database.query(`INSERT INTO resource_assets (asset_set_id, file_id, relative_path, file_name, size_bytes, sha256)
        VALUES ($1, $2, 'fixture.txt', 'fixture.txt', 3, $3)`, [setId, fileId, 'b'.repeat(64)]);
    await database.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [setId]);
    let outputSetId: string | undefined;
    if (kind === 'CLEANED') {
        outputSetId = (await database.query(`INSERT INTO resource_asset_sets
            (candidate_id, parent_set_id, kind, version, content_fingerprint, status)
            VALUES ($1, $2, 'CLEANED', 2, $3, 'BUILDING') RETURNING id`, [candidateId, setId, fingerprint])).rows[0].id;
        await database.query(`INSERT INTO resource_assets (asset_set_id, relative_path, file_name, size_bytes, sha256)
            VALUES ($1, 'fixture.txt', 'fixture.txt', 3, $2)`, [outputSetId, 'b'.repeat(64)]);
        await database.query(`UPDATE resource_asset_sets SET is_current = false WHERE id = $1`, [setId]);
        await database.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [outputSetId]);
    }
    return { candidateId: String(candidateId), accountId: String(accountId), quarkAccountId: String(quarkAccountId), setId: String(setId), outputSetId };
}

test('distribution plan creation is transactional and idempotent without returning account configuration', async () => {
    await withScratchDatabase(async database => {
        const fixture = await createFixture(database);
        const input = {
            candidateId: fixture.candidateId,
            assetSetId: fixture.setId,
            sourceRef: { provider: 'baidu', shareId: 'source-share', fileId: 'source-file' },
            publishPolicy: 'ANY_READY' as const,
            idempotencyKey: 'distribution-plan-test-key',
            targets: [{ provider: 'baidu' as const, storageAccountId: fixture.accountId, targetFolder: '/resource', transferMode: 'REMOTE_COPY' as const }],
        };
        const first = await createResourceDistributionPlan(input, database);
        assert.equal(first.idempotent, false);
        assert.equal(first.state, 'QUEUED');
        assert.equal(first.targets.length, 1);
        assert.match(String(first.targets[0].transferTaskId), /^resource-distribution:/);
        assert.equal(JSON.stringify(first).includes('must-not-leak'), false);
        await database.query(`UPDATE resource_asset_sets SET is_current = false WHERE id = $1`, [fixture.setId]);
        const repeat = await createResourceDistributionPlan(input, database);
        assert.equal(repeat.idempotent, true);
        assert.equal(repeat.planId, first.planId);
        assert.equal(repeat.targets[0].targetId, first.targets[0].targetId);
        await assert.rejects(createResourceDistributionPlan({ ...input, publishPolicy: 'ALL_READY' }, database), { code: 'IDEMPOTENCY_CONFLICT' });
        await assert.rejects(createResourceDistributionPlan({ ...input, idempotencyKey: 'obsolete' }, database), { code: 'ASSET_SET_NOT_CURRENT' });
        const targets = await database.query('SELECT count(*)::int AS count FROM resource_distribution_targets WHERE plan_id = $1', [first.planId]);
        const tasks = await database.query(`SELECT count(*)::int AS count FROM transfer_tasks WHERE source_type = 'resource_distribution'`);
        assert.equal(targets.rows[0].count, 1);
        assert.equal(tasks.rows[0].count, 1);
    });
});

test('plan creation rejects unapproved candidates, missing accounts, mismatched providers and remote derived sets', async () => {
    await withScratchDatabase(async database => {
        const pending = await createFixture(database, 'reviewing');
        const target = (accountId: string, provider: 'baidu' | 'quark' = 'baidu', transferMode: 'REMOTE_COPY' | 'STAGED_TRANSFER' = 'REMOTE_COPY') => ({
            provider, storageAccountId: accountId, targetFolder: '/resource', transferMode,
        });
        await assert.rejects(createResourceDistributionPlan({
            candidateId: pending.candidateId, assetSetId: pending.setId, sourceRef: { provider: 'baidu', shareId: 'share' },
            idempotencyKey: 'pending-candidate-key', targets: [target(pending.accountId)],
        }, database), { statusCode: 409 });
        const approved = await createFixture(database);
        for (const accountId of [randomUUID(), approved.quarkAccountId]) {
            await assert.rejects(createResourceDistributionPlan({
                candidateId: approved.candidateId, assetSetId: approved.setId, sourceRef: { provider: 'baidu', shareId: 'share', fileId: 'file' },
                idempotencyKey: 'account-mismatch-key', targets: [target(accountId)],
            }, database), { code: 'TARGET_ACCOUNT_MISMATCH' });
        }
        await assert.rejects(createResourceDistributionPlan({
            candidateId: approved.candidateId, assetSetId: approved.setId, sourceRef: { provider: 'quark', shareId: 'share' },
            idempotencyKey: 'provider-mismatch-key', targets: [target(approved.accountId)],
        }, database), /REMOTE_COPY requires matching source/);
        await assert.rejects(createResourceDistributionPlan({
            candidateId: approved.candidateId, assetSetId: approved.setId, sourceRef: { provider: 'baidu', shareId: 'share' },
            idempotencyKey: 'missing-remote-file', targets: [target(approved.accountId)],
        }, database), /REMOTE_COPY requires sourceRef.fileId/);

        const derived = await createFixture(database, 'approved', 'CLEANED');
        await assert.rejects(createResourceDistributionPlan({
            candidateId: derived.candidateId, assetSetId: derived.outputSetId!, sourceRef: { provider: 'baidu', shareId: 'share' },
            idempotencyKey: 'derived-remote-copy-key', targets: [target(derived.accountId)],
        }, database), /REMOTE_COPY is only allowed/);
        await assert.rejects(createResourceDistributionPlan({
            candidateId: derived.candidateId, assetSetId: derived.outputSetId!, sourceRef: { provider: 'baidu', shareId: 'share' },
            idempotencyKey: 'missing-staged-file', targets: [target(derived.accountId, 'baidu', 'STAGED_TRANSFER')],
        }, database), { code: 'LOCAL_FILE_REQUIRED' });
        assert.equal((await database.query('SELECT count(*)::int AS count FROM resource_distribution_plans')).rows[0].count, 0);
    });
});

test('unsupported layouts and inconsistent manifests never enqueue transfers', async () => {
    await withScratchDatabase(async database => {
        const fixture = await createFixture(database);
        const cases = [
            { paths: ['dir/fixture.txt'], code: 'UNSUPPORTED_ASSET_LAYOUT' },
            { paths: ['fixture.txt', 'other.txt'], code: 'UNSUPPORTED_ASSET_LAYOUT' },
            { paths: ['wrong.txt'], code: 'INVALID_ASSET_MANIFEST' },
            { paths: ['fixture.txt'], version: 2, code: 'INVALID_ASSET_MANIFEST' },
        ];
        for (const [index, example] of cases.entries()) {
            await database.query('UPDATE resource_asset_sets SET is_current = false WHERE candidate_id = $1', [fixture.candidateId]);
            const assetSetId = (await database.query(`INSERT INTO resource_asset_sets
                (candidate_id, kind, version, manifest_version, content_fingerprint)
                VALUES ($1, 'ORIGINAL', $2, $3, $4) RETURNING id`, [fixture.candidateId, index + 2, example.version ?? 1, fingerprint])).rows[0].id;
            for (const path of example.paths) {
                await database.query(`INSERT INTO resource_assets (asset_set_id, relative_path, file_name, size_bytes, sha256)
                    VALUES ($1, $2, $3, 3, $4)`, [assetSetId, path, path.split('/').at(-1), 'b'.repeat(64)]);
            }
            await database.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = true WHERE id = $1`, [assetSetId]);
            await assert.rejects(createResourceDistributionPlan({
                candidateId: fixture.candidateId, assetSetId, sourceRef: { provider: 'baidu', shareId: 'share', fileId: 'file' },
                idempotencyKey: 'rejected', targets: [{ provider: 'baidu', transferMode: 'REMOTE_COPY', storageAccountId: fixture.accountId, targetFolder: '/' }],
            }, database), { code: example.code });
        }
        assert.equal((await database.query(`SELECT id FROM transfer_tasks WHERE source_type = 'resource_distribution'`)).rowCount, 0);
    });
});

test('concurrent dual-provider submissions converge and the detail view only exposes public progress and health', async () => {
    await withScratchDatabase(async database => {
        const fixture = await createFixture(database);
        const input = {
            candidateId: fixture.candidateId, assetSetId: fixture.setId, idempotencyKey: 'parallel:replay',
            sourceRef: { provider: 'baidu', shareId: 'private-share-ref', fileId: 'private-file' },
            targets: [
                { provider: 'baidu' as const, transferMode: 'REMOTE_COPY' as const, storageAccountId: fixture.accountId, targetFolder: '/目录' },
                { provider: 'quark' as const, transferMode: 'STAGED_TRANSFER' as const, storageAccountId: fixture.quarkAccountId, targetFolder: '/' },
            ],
        };
        const results = await Promise.all(Array.from({ length: 6 }, (_, index) => createResourceDistributionPlan({
            ...input, targets: index % 2 ? input.targets : [...input.targets].reverse(),
        }, database)));
        assert.equal(results.filter(plan => !plan.idempotent).length, 1);
        assert.equal(new Set(results.map(plan => plan.planId)).size, 1);
        assert.equal(new Set(results.flatMap(plan => plan.targets.map(target => target.transferTaskId))).size, 2);
        assert.equal((await database.query(`SELECT count(*)::int AS count FROM transfer_tasks WHERE source_type = 'resource_distribution'`)).rows[0].count, 2);
        await assert.rejects(getResourceDistributionPlan(randomUUID(), database), { code: 'PLAN_NOT_FOUND' });
        const planId = String(results[0].planId);
        const waiting = await getResourceDistributionPlan(planId, database);
        assert.equal(waiting.fileCount, 1);
        assert.equal(waiting.totalSizeBytes, '3');
        assert.equal(waiting.assetSetVersion, 1);
        assert.equal(waiting.targets.length, 2);
        const [baidu, quark] = waiting.targets;
        assert.equal(baidu.shareHealth, null);
        await database.query(`UPDATE transfer_tasks SET progress = 42.5, transferred_bytes = 2, error = 'private-message'
            WHERE source_type = 'resource_distribution' AND id = $1`, [quark.transferTaskId]);
        await database.query(`UPDATE resource_distribution_targets SET state = 'FAILED_RETRYABLE', stage = 'TRANSFERRING',
            retry_count = 1, last_error_code = 'NETWORK_TIMEOUT', last_error = 'private-message' WHERE id = $1`, [quark.targetId]);
        await database.query(`UPDATE resource_distribution_targets SET state = 'READY', provider_item_id = 'private-item',
            verified_at = now() WHERE id = $1`, [baidu.targetId]);
        await database.query(`INSERT INTO resource_share_links (target_id, provider, share_id, share_url, extraction_code, state, last_checked_at)
            VALUES ($1, 'baidu', 'private-id', 'https://example.invalid/private-url', 'private-code', 'READY', now())`, [baidu.targetId]);
        const detail = await getResourceDistributionPlan(planId, database);
        assert.equal(detail.targets[0].shareHealth?.state, 'READY');
        assert.equal(detail.targets[1].progress, 42.5);
        assert.equal(detail.targets[1].transferredBytes, '2');
        assert.equal(detail.targets[1].lastErrorCode, 'NETWORK_TIMEOUT');
        assert.equal(detail.targets[1].retryable, true);
        const recent = await listResourceDistributionPlans('1', database);
        assert.equal(recent.length, 1);
        assert.equal(recent[0].planId, planId);
        assert.equal(recent[0].totalTargets, 2);
        assert.equal(recent[0].readyTargets, 1);
        assert.doesNotMatch(JSON.stringify(recent), /private-|must-not-leak|example.invalid|parallel:replay/);
        await assert.rejects(listResourceDistributionPlans('51', database), { statusCode: 400 });
        assert.doesNotMatch(JSON.stringify(detail), /private-|must-not-leak|example.invalid|parallel:replay/);
    });
});
