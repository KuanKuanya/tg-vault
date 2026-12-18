import type { Pool } from 'pg';
import { pool } from '../../db/index.js';
import { transaction } from '../../db/transaction.js';
import { queueApprovedCandidate } from './cloudSaveQueue.js';
import { createHaloPublishEvent, HaloPublishOutboxError } from './haloPublishOutbox.js';
import { isHaloSyncEnabled } from './haloSyncSettings.js';

export interface ApprovedSyncSummary {
    candidates: number;
    queued: number;
    events: number;
    skipped: number;
    errors: number;
}

function reasonOf(error: unknown) {
    return error instanceof Error ? error.message : String(error);
}

export async function enqueueHaloForCandidate(candidateId: string, database: Pool = pool) {
    try {
        if (!(await isHaloSyncEnabled(database))) return false;
        await createHaloPublishEvent(candidateId, database);
        return true;
    } catch (error) {
        if (error instanceof HaloPublishOutboxError && error.statusCode === 409) return false;
        console.error('Halo 发布入队失败:', candidateId, reasonOf(error));
        return false;
    }
}

export async function syncApprovedResources(
    options: { retryFailed?: boolean; candidateIds?: string[] } = {},
    database: Pool = pool,
): Promise<ApprovedSyncSummary> {
    const ids = options.candidateIds?.length ? options.candidateIds : null;
    const { rows } = await database.query<{ id: string }>(
        `SELECT id FROM resource_candidates
         WHERE status = 'approved' AND ($1::uuid[] IS NULL OR id = ANY($1::uuid[]))
         ORDER BY reviewed_at NULLS FIRST, created_at, id`, [ids],
    );
    const haloEnabled = await isHaloSyncEnabled(database);
    const summary: ApprovedSyncSummary = { candidates: rows.length, queued: 0, events: 0, skipped: 0, errors: 0 };
    for (const { id } of rows) {
        try {
            const result = await transaction(database, client =>
                queueApprovedCandidate(client, id, { retryFailed: options.retryFailed === true }));
            summary.queued += result.queued;
            if (haloEnabled) {
                try {
                    await createHaloPublishEvent(id, database);
                    summary.events++;
                } catch (error) {
                    if (error instanceof HaloPublishOutboxError && error.statusCode === 409) summary.skipped++;
                    else throw error;
                }
            }
        } catch (error) {
            summary.errors++;
            console.error('已审核资源自动同步失败:', id, reasonOf(error));
        }
    }
    return summary;
}
