import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Pool } from 'pg';
import { withScratchDatabase } from '../../db/scratchDatabase.js';
import { claimHaloPublishEvent, createHaloPublishEvent, haloPublishReceipt, listHaloPublishOutbox } from './haloPublishOutbox.js';
import { replaceManualShares } from './manualShare.js';

const baidu = 'https://pan.baidu.com/s/1Private_Baidu-Share';
const quark = 'https://pan.quark.cn/s/PrivateQuark';
const fingerprint = `sha256:${'a'.repeat(64)}`;

async function fixture(db: Pool, kind = 'CLEANED') {
    const { rows: [candidate] } = await db.query<{ id: string; revision: string }>(`WITH source AS (
        INSERT INTO resource_sources (kind, name) VALUES ('test', 'Manual share') RETURNING id
    ), raw AS (
        INSERT INTO resource_raw_contents (source_id, external_key, payload, body)
        SELECT id, 'manual', $1, $2 FROM source RETURNING id, source_id
    ) INSERT INTO resource_candidates (source_id, raw_content_id, external_key, title, status, normalized_data)
        SELECT source_id, id, 'manual', 'Manual', 'approved', $3 FROM raw RETURNING id, xmin::text AS revision`, [
        { parser: { sources: [{ url: 'https://pan.quark.cn/s/parsed?tracking=1' }] }, downloadSources: ['https://pan.baidu.com/s/rawLegacy'] },
        '原链接：http://PAN.BAIDU.COM/s/%31original?pwd=abcd。另一个 https://pan.baidu.com/share/init?surl=short',
        { sources: [{ url: 'https://pan.baidu.com/s/normalized?pwd=0000' }], downloadSources: [{ shareUrl: 'https://pan.quark.cn/s/legacy#info' }] },
    ]);
    async function readySet(assetKind: string, parent: string | null, current: boolean) {
        const { rows: [set] } = await db.query<{ id: string }>(`INSERT INTO resource_asset_sets
            (candidate_id, parent_set_id, version, kind, content_fingerprint) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [candidate.id, parent, parent ? 2 : 1, assetKind, fingerprint]);
        await db.query(`INSERT INTO resource_assets (asset_set_id, relative_path, file_name, size_bytes, sha256)
            VALUES ($1, 'fixture', 'fixture', 1, repeat('b', 64))`, [set.id]);
        await db.query(`UPDATE resource_asset_sets SET status = 'READY', is_current = $2 WHERE id = $1`, [set.id, current]);
        return set.id;
    }
    const original = await readySet('ORIGINAL', null, kind === 'ORIGINAL');
    const assetSetId = kind === 'ORIGINAL' ? original : await readySet(kind, original, true);
    return { candidateId: candidate.id, assetSetId, expectedReviewVersion: candidate.revision, expectedRevision: null,
        confirmed: true, shares: [{ url: `${baidu}?pwd=pW12` }, { url: quark, extractionCode: 'xY34' }] };
}

test('manual shares require explicit confirmation, exact HTTPS provider paths and separate, unambiguous codes', async () => {
    const input = { candidateId: randomUUID(), assetSetId: randomUUID(), expectedReviewVersion: '1', expectedRevision: null, confirmed: true };
    for (const url of ['http://pan.baidu.com/s/demo', 'https://pan.baidu.com.evil.invalid/s/id', 'https://fake.pan.quark.cn/s/id',
        'https://user@pan.quark.cn/s/id', 'https://pan.baidu.com:443/s/id', 'https://pan.baidu.com/s/a/../b', `${baidu}#id`,
        `${quark}?pwd=1234&pwd=1234`, `${baidu}?utm=ok`, `${quark}?pwd=test&source=mine`, `${baidu}%2f`, `${quark}\n`]) {
        await assert.rejects(replaceManualShares({ ...input, shares: [{ url }] }), { code: 'INVALID_SHARE_URL' });
    }
    for (const share of [{ url: baidu, extractionCode: '12345' }, { url: `${quark}?pwd=1234`, extractionCode: '1234' }]) {
        await assert.rejects(replaceManualShares({ ...input, shares: [share] }), { code: 'INVALID_EXTRACTION_CODE' });
    }
    await assert.rejects(replaceManualShares({ ...input, shares: [{ url: baidu }, { url: `${baidu}2` }] }), { code: 'DUPLICATE_PROVIDER' });
    await assert.rejects(replaceManualShares({ ...input, confirmed: false, shares: [] }), { code: 'INVALID_MANUAL_SHARE' });
});

test('manual verification renews for 24 hours, strips URL codes, redacts reviews and supersedes only unsent snapshots', async () => {
    await withScratchDatabase(async db => {
        const input = await fixture(db);
        await db.query(`INSERT INTO resource_halo_publish_outbox
            (candidate_id, candidate_version, asset_set_id, asset_set_version, source_revision, idempotency_key, payload, state, finished_at)
            SELECT $1, $2, $3, 2, $2, state, '{}', state, CASE WHEN state = 'succeeded' THEN now() END
            FROM unnest(ARRAY['pending', 'failed', 'dead', 'succeeded']) AS events(state)`, [input.candidateId, fingerprint, input.assetSetId]);
        const saved = await replaceManualShares(input, db);
        assert.ok(saved.revision && saved.verifiedAt && saved.expiresAt);
        assert.equal(Date.parse(saved.expiresAt) - Date.parse(saved.verifiedAt), 86_400_000);
        assert.deepEqual(saved.shares, [
            { provider: 'baidu', url: baidu, extractionCode: 'pW12' }, { provider: 'quark', url: quark, extractionCode: 'xY34' },
        ]);
        assert.deepEqual((await db.query('SELECT shares FROM resource_manual_shares')).rows, [{ shares: saved.shares }]);
        assert.deepEqual((await db.query('SELECT state FROM resource_halo_publish_outbox ORDER BY idempotency_key')).rows.map(row => row.state),
            ['dead', 'superseded', 'superseded', 'succeeded']);
        const update = { ...input, expectedRevision: saved.revision, shares: [{ url: quark }] };
        const results = await Promise.allSettled([replaceManualShares(update, db), replaceManualShares(update, db)]);
        const accepted = results.filter(result => result.status === 'fulfilled');
        assert.equal(accepted.length, 1);
        assert.equal(results.find(result => result.status === 'rejected')?.reason.code, 'SHARE_REVISION_CONFLICT');
        const replaced = accepted[0].value;
        assert.notEqual(replaced.revision, saved.revision);
        assert.equal(replaced.shares[0].extractionCode, null);
        const withdrawn = await replaceManualShares({ ...input, expectedRevision: replaced.revision, shares: [] }, db);
        assert.deepEqual(withdrawn, { revision: null, shares: [], verifiedAt: null, expiresAt: null });
        assert.equal((await db.query('SELECT * FROM resource_manual_shares')).rowCount, 0);
        assert.equal((await db.query('SELECT * FROM resource_share_links')).rowCount, 0);
        const reviews = await db.query('SELECT * FROM resource_reviews');
        assert.equal(reviews.rowCount, 3);
        assert.doesNotMatch(JSON.stringify(reviews.rows), /https:|Private|pW12|xY34|pwd=/);
    });
});

test('collected sources in normalized data, parser, historical fields and body cannot be registered as owned links', async () => {
    await withScratchDatabase(async db => {
        const input = await fixture(db, 'BRANDED');
        for (const path of ['baidu.com/s/normalized', 'quark.cn/s/parsed', 'quark.cn/s/legacy', 'baidu.com/s/rawLegacy',
            'baidu.com/s/1original', 'baidu.com/s/1short']) {
            await assert.rejects(replaceManualShares({ ...input, shares: [{ url: `https://pan.${path}?pwd=ABCD` }] }, db),
                { code: 'ORIGINAL_SHARE_FORBIDDEN' });
        }
        assert.equal((await db.query('SELECT id FROM resource_reviews')).rowCount, 0);
        assert.ok((await replaceManualShares(input, db)).revision);
    });
});

test('original, stale, unapproved, inactive or publishing candidates reject manual changes without partial writes', async () => {
    await withScratchDatabase(async db => {
        await assert.rejects(replaceManualShares(await fixture(db, 'ORIGINAL'), db), { code: 'ASSET_SET_NOT_READY' });
        const input = await fixture(db);
        await assert.rejects(replaceManualShares({ ...input, expectedReviewVersion: '0' }, db), { code: 'REVIEW_VERSION_CONFLICT' });
        const saved = await replaceManualShares(input, db);
        const withdraw = { ...input, expectedRevision: saved.revision, shares: [] };
        await db.query(`INSERT INTO resource_halo_publish_outbox
            (candidate_id, candidate_version, asset_set_id, asset_set_version, source_revision, idempotency_key, payload, state, lease_token, lease_expires_at)
            VALUES ($1, $2, $3, 2, $2, 'live', '{}', 'processing', gen_random_uuid(), now() + interval '1 minute')`,
        [input.candidateId, fingerprint, input.assetSetId]);
        await assert.rejects(replaceManualShares(withdraw, db), { code: 'PUBLISH_IN_PROGRESS' });
        await db.query(`UPDATE resource_asset_sets SET is_current = false WHERE id = $1`, [input.assetSetId]);
        await assert.rejects(replaceManualShares(withdraw, db), { code: 'ASSET_SET_NOT_READY' });
        await db.query(`UPDATE resource_candidates SET status = 'reviewing' WHERE id = $1`, [input.candidateId]);
        await assert.rejects(replaceManualShares(withdraw, db), { code: 'CANDIDATE_NOT_APPROVED' });
        assert.equal((await db.query('SELECT revision FROM resource_manual_shares')).rows[0].revision, saved.revision);
        assert.equal((await db.query('SELECT id FROM resource_reviews')).rowCount, 1);
    });
});

test('Halo snapshots manual shares once, redacts receipts and blocks changes during delivery', async () => {
    await withScratchDatabase(async db => {
        const input = await fixture(db);
        const saved = await replaceManualShares(input, db);
        const event = await createHaloPublishEvent(input.candidateId, db);
        assert.deepEqual(event.payload.sources, saved.shares.map(share => ({
            provider: share.provider, shareUrl: share.url, extractionCode: share.extractionCode,
            healthStatus: 'MANUALLY_CONFIRMED', revision: saved.revision, expiresAt: saved.expiresAt,
        })));
        const replay = await createHaloPublishEvent(input.candidateId, db);
        assert.equal(replay.id, event.id);
        assert.equal(replay.idempotency_key, event.idempotency_key);
        const receipt = haloPublishReceipt(replay);
        const listed = await listHaloPublishOutbox({ limit: 10, offset: 0, candidateIds: [input.candidateId] }, db);
        assert.deepEqual(listed, [receipt]);
        assert.doesNotMatch(JSON.stringify(receipt), /https:|Private|pW12|xY34|pwd=|payload|lease_token|idempotency_key|result/);
        const claimed = await claimHaloPublishEvent(db);
        assert.equal(claimed?.id, event.id);
        assert.deepEqual(claimed?.payload, event.payload);
        for (const shares of [[], [{ url: quark }]]) {
            await assert.rejects(replaceManualShares({ ...input, expectedRevision: saved.revision, shares }, db), { code: 'PUBLISH_IN_PROGRESS' });
        }
        assert.deepEqual((await db.query('SELECT revision, shares FROM resource_manual_shares')).rows,
            [{ revision: saved.revision, shares: saved.shares }]);
    });
});

test('Halo cannot claim replaced, withdrawn or expired manual shares', async () => {
    await withScratchDatabase(async db => {
        const input = await fixture(db, 'BRANDED');
        const saved = await replaceManualShares(input, db);
        const initial = await createHaloPublishEvent(input.candidateId, db);
        const replacement = await replaceManualShares({ ...input, expectedRevision: saved.revision, shares: [{ url: quark }] }, db);
        assert.equal(await claimHaloPublishEvent(db), null);
        const updated = await createHaloPublishEvent(input.candidateId, db);
        assert.notEqual(updated.id, initial.id);
        assert.notEqual(updated.source_revision, initial.source_revision);
        assert.notEqual(updated.idempotency_key, initial.idempotency_key);
        await replaceManualShares({ ...input, expectedRevision: replacement.revision, shares: [] }, db);
        assert.equal(await claimHaloPublishEvent(db), null);
        await assert.rejects(createHaloPublishEvent(input.candidateId, db), { code: 'NO_HEALTHY_SHARE' });
        await replaceManualShares(input, db);
        const renewed = await createHaloPublishEvent(input.candidateId, db);
        assert.notEqual(renewed.id, initial.id);
        await db.query(`UPDATE resource_manual_shares SET verified_at = now() - interval '25 hours',
            expires_at = now() - interval '1 hour' WHERE asset_set_id = $1`, [input.assetSetId]);
        assert.equal(await claimHaloPublishEvent(db), null);
        await assert.rejects(createHaloPublishEvent(input.candidateId, db), { code: 'NO_HEALTHY_SHARE' });
        const events = await db.query('SELECT state, attempts FROM resource_halo_publish_outbox');
        assert.equal(events.rowCount, 3);
        assert.ok(events.rows.every(event => event.state === 'superseded' && event.attempts === 0));
    });
});
