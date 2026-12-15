import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { withScratchDatabase } from '../src/db/scratchDatabase.js';
import { FakePanProvider } from '../src/services/pan/fakePanProvider.js';
import { approvePersistedAdInsertionPlan, createPersistedAdInsertionPlan } from '../src/services/resource/adInsertionPersistenceService.js';
import { confirmPersistedAdScan, createPersistedAdScan } from '../src/services/resource/adScanPersistenceService.js';
import { createResourceDistributionPlan, getResourceDistributionPlan } from '../src/services/resource/distributionPlanService.js';
import { runDistributionTick } from '../src/services/resource/distributionScheduler.js';
import { createHaloPublishEvent } from '../src/services/resource/haloPublishOutbox.js';
import { importLocalAssetBatch, readLocalFile } from '../src/services/resource/localAssetImport.js';
import { getCurrentAssetSets, searchIndexedLocalFiles } from '../src/services/resource/localAssetQueries.js';
import { seedProcessingFixture } from './processing-fixture.js';

async function processFiles(database: Pool, uploadDir: string) {
    const candidateId = await seedProcessingFixture(database, uploadDir);
    const fileId = async (name: string) => {
        const { items } = await searchIndexedLocalFiles({ search: name }, database);
        assert.equal(items.length, 1);
        return items[0].fileId;
    };
    const original = await importLocalAssetBatch({ candidateId, files: [
        { fileId: await fileId('guide.txt'), relativePath: 'docs/guide.txt' },
        { fileId: await fileId('promo.txt') },
    ] }, database, { uploadDir });
    const scan = await createPersistedAdScan({ assetSetId: original.assetSetId, policySnapshot: {
        rules: [{ id: 'promo', mode: 'contains', value: 'promo', action: 'REVIEW' }],
        allowlist: [], allowedExtensions: ['txt'], maxDepth: 2,
    } }, database);
    const flagged = scan.items.filter(item => item.disposition === 'QUARANTINE');
    assert.deepEqual(flagged.map(item => item.relativePath), ['promo.txt']);
    const clean = await confirmPersistedAdScan({ taskId: scan.processingTaskId, scanVersion: scan.scanVersion,
        selectedAssetIds: flagged.map(item => item.assetId), action: 'QUARANTINE' }, database);
    const ads = await importLocalAssetBatch({ candidateId, files: [{ fileId: await fileId('自有说明.txt') }], purpose: 'AD_INSERT' },
        database, { uploadDir });
    const insertion = await createPersistedAdInsertionPlan({ candidateId, assetSetId: clean.outputAssetSetId,
        adAssetSetId: ads.assetSetId, targetDirectory: '', maxDepth: 0, selection: 'ALL', conflictPolicy: 'SKIP',
        idempotencyKey: randomUUID() }, database);
    await approvePersistedAdInsertionPlan({ planId: insertion.insertionPlanId, planVersion: insertion.planVersion }, database);
    await seedProcessingFixture(database, uploadDir);
    const { current } = await getCurrentAssetSets(candidateId, database);
    assert.equal(current?.kind, 'BRANDED');
    assert.equal(current.version, 4);
    assert.deepEqual(current.files.map(file => file.relativePath).sort(), ['docs/guide.txt', '自有说明.txt']);
    assert.equal((await searchIndexedLocalFiles({}, database)).items.length, 3);
    console.log('Batch import, quarantine and insertion verified; output version', current.version);
    return { candidateId, assetSetId: current.assetSetId };
}

async function verify(database: Pool, uploadDir: string) {
    const resource = await processFiles(database, uploadDir);
    const accounts = await Promise.all((['baidu', 'quark'] as const).map(async name => {
        const { rows: [account] } = await database.query<{ id: string }>(`INSERT INTO storage_accounts (type, name, config)
            VALUES ($1, 'test', '{}') RETURNING id`, [name]);
        return { id: account.id, name: 'test', provider: new FakePanProvider(name) };
    }));
    const plan = await createResourceDistributionPlan({ ...resource, publishPolicy: 'ALL_READY', idempotencyKey: randomUUID(),
        targets: accounts.map(account => ({ provider: account.provider.name, storageAccountId: account.id,
            targetFolder: '/acceptance', transferMode: 'STAGED_TRANSFER' })) }, database);
    await Promise.all(accounts.map(async account => {
        const readFile = (fileId: string, offset: number, signal: AbortSignal) => readLocalFile(fileId, offset, signal, database, { uploadDir });
        for (let step = 0; step < 5; step++) {
            const state = await runDistributionTick(database, account, readFile);
            assert.equal(state, ['TRANSFERRED', 'WAITING', 'TRANSFERRED', 'CREATING_SHARE', 'READY'][step]);
        }
        const request = { accountRef: account.id, requestId: randomUUID(), signal: AbortSignal.timeout(5000), timeoutMs: 5000 };
        for (const [folder, name] of [['/acceptance', '自有说明.txt'], ['/acceptance/docs', 'guide.txt']]) {
            const files = await account.provider.listTargetFiles({ ...request, targetFolder: folder });
            assert.deepEqual(files.map(file => file.name), [name]);
        }
    }));
    const detail = await getResourceDistributionPlan(plan.planId, database);
    assert.equal(detail.state, 'READY_FOR_REVIEW');
    assert.equal(detail.targets.length, 2);
    for (const target of detail.targets) {
        assert.equal(target.completedItems, 2);
        assert.equal(target.shareHealth?.state, 'READY');
        assert.equal(target.progress, 100);
        console.log(target.provider, target.completedItems, 'files verified, share READY');
    }
    const event = await createHaloPublishEvent(resource.candidateId, database);
    assert.deepEqual(event.payload.sources.map(source => source.provider).sort(), ['baidu', 'quark']);
    assert.equal(event.payload.assetSetVersion, 4);
    console.log('Dual-source outbox verified in disposable database; no external delivery');
}

await withScratchDatabase(async database => {
    const uploadDir = await mkdtemp(join(tmpdir(), 'tg-vault-processing-'));
    try {
        await verify(database, uploadDir);
    } finally {
        await rm(uploadDir, { recursive: true, force: true });
    }
});
