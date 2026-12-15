import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { pool } from '../src/db/index.js';
import { FakePanProvider } from '../src/services/pan/fakePanProvider.js';
import { createResourceDistributionPlan, getResourceDistributionPlan } from '../src/services/resource/distributionPlanService.js';
import { processDistributionStep } from '../src/services/resource/distributionWorker.js';
import { importLocalAsset } from '../src/services/resource/localAssetImport.js';

const demoKey = 'tg-vault-acceptance-dual-demo-v1';

async function run(video?: Buffer) {
    const connection = new URL(process.env.DATABASE_URL ?? '');
    assert.ok(['postgres:5432', '127.0.0.1:5432'].includes(connection.host));
    assert.equal(connection.pathname, '/acceptance');
    assert.equal(connection.username, 'acceptance');
    assert.equal(process.env.UPLOAD_DIR, '/data/uploads');
    const existing = await pool.query('SELECT id FROM resource_distribution_plans WHERE idempotency_key = $1', [demoKey]);
    if (existing.rowCount) return getResourceDistributionPlan(existing.rows[0].id);

    const name = `demo-${randomUUID()}.${video ? 'mp4' : 'txt'}`;
    const path = `/data/uploads/${name}`;
    const content = video ?? Buffer.from('TG Vault local acceptance demo\n');
    const sha256 = createHash('sha256').update(content).digest('hex');
    await writeFile(path, content, { flag: 'wx' });
    const sourceId = (await pool.query(`INSERT INTO resource_sources (kind, name, enabled)
        VALUES ('test', '本机验收样例', false) RETURNING id`)).rows[0].id;
    const candidateId = (await pool.query(`INSERT INTO resource_candidates (source_id, external_key, title, status)
        VALUES ($1, $2, '双网盘模拟分发样例', 'approved') RETURNING id`, [sourceId, demoKey])).rows[0].id;
    const fileId = (await pool.query(`INSERT INTO files (name, stored_name, type, size, path, mime_type)
        VALUES ($1, $1, $4, $2, $3, $5) RETURNING id`,
    [name, content.length, path, video ? 'video' : 'document', video ? 'video/mp4' : 'text/plain'])).rows[0].id;
    const { assetSetId } = await importLocalAsset({ candidateId, fileId });
    const accounts = await pool.query(`INSERT INTO storage_accounts (type, name, config)
        VALUES ('baidu', '模拟百度', '{}'), ('quark', '模拟夸克', '{}') RETURNING id, type`);
    const accountIds = Object.fromEntries(accounts.rows.map(account => [account.type, account.id]));
    const baidu = new FakePanProvider('baidu');
    const quark = new FakePanProvider('quark');
    const request = { accountRef: 'demo-owner', signal: AbortSignal.timeout(10000), timeoutMs: 10000, requestId: randomUUID() };
    const readFrom = (offset: number) => createReadStream(path, { start: offset, signal: request.signal });
    const { itemId } = await baidu.uploadFile({ ...request, operationId: randomUUID(), targetFolder: '/demo',
        name, sizeBytes: content.length, sha256, readFrom });
    const share = await baidu.createShare({ ...request, operationId: randomUUID(), itemIds: [itemId] });
    await baidu.resolveShare({ ...request, accountRef: accountIds.baidu, shareUrl: share.shareUrl });
    const plan = await createResourceDistributionPlan({ candidateId, assetSetId, publishPolicy: 'ALL_READY',
        idempotencyKey: demoKey, sourceRef: { provider: 'baidu', shareId: share.shareId, fileId: itemId }, targets: [
            { provider: 'baidu', storageAccountId: accountIds.baidu, targetFolder: '/test', transferMode: 'REMOTE_COPY' },
            { provider: 'quark', storageAccountId: accountIds.quark, targetFolder: '/test', transferMode: 'STAGED_TRANSFER' },
        ] });
    await Promise.all(plan.targets.map(async target => {
        const provider = target.provider === 'baidu' ? baidu : quark;
        for (let attempt = 0; attempt < 5; attempt++) {
            const state = await processDistributionStep(pool, String(target.targetId), provider, (id, offset) => {
                assert.equal(id, fileId);
                return readFrom(offset);
            });
            if (state === 'READY') return;
            assert.ok(['TRANSFERRING', 'TRANSFERRED', 'CREATING_SHARE'].includes(state), state);
        }
        throw new Error('Demo did not reach READY');
    }));
    return getResourceDistributionPlan(String(plan.planId));
}

export async function verifyDistributionFixture(video?: Buffer) {
    const plan = await run(video);
    if (video) assert.equal(Number(plan.totalSizeBytes), video.length);
    console.log('Demo plan', plan.planId, plan.state);
    assert.equal(plan.state, 'READY_FOR_REVIEW');
    for (const target of plan.targets) {
        assert.equal(target.state, 'READY');
        assert.equal(target.shareHealth?.state, 'READY');
        console.log(target.provider, target.progress, target.shareHealth.state);
    }
    return plan;
}
