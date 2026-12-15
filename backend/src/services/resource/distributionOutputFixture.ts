import assert from 'node:assert/strict';
import type { Pool } from 'pg';

export async function queueDistributionOutputs(database: Pool, assetSetId: string) {
    const plan = await database.query(`INSERT INTO resource_distribution_plans
        (candidate_id, asset_set_id, asset_kind, idempotency_key)
        SELECT candidate_id, id, kind, 'plan:' || id FROM resource_asset_sets WHERE id = $1 RETURNING id`, [assetSetId]);
    await database.query(`INSERT INTO resource_halo_publish_outbox
        (candidate_id, candidate_version, asset_set_id, asset_set_version, source_revision, idempotency_key, payload, state)
        SELECT candidate_id, content_fingerprint, id, version, content_fingerprint, event.state || ':' || id, '{}', event.state
        FROM resource_asset_sets CROSS JOIN (VALUES ('pending'), ('failed'), ('dead')) AS event(state)
        WHERE id = $1`, [assetSetId]);
    return async function assertOutputs(invalidated: boolean) {
        const current = await database.query('SELECT state FROM resource_distribution_plans WHERE id = $1', [plan.rows[0].id]);
        assert.equal(current.rows[0].state, invalidated ? 'CANCELLED' : 'QUEUED');
        const events = await database.query(`SELECT state FROM resource_halo_publish_outbox WHERE asset_set_id = $1 ORDER BY state`, [assetSetId]);
        assert.deepEqual(events.rows.map(event => event.state), invalidated ? ['dead', 'superseded', 'superseded'] : ['dead', 'failed', 'pending']);
    };
}
