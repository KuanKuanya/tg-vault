import type { PoolClient } from 'pg';
import { digest, parseShare, type Drive, type Share } from '../pan/cloudSave.js';
import { connectedAccounts } from '../pan/driveAccounts.js';

type Destination = { provider: Drive; folder: string; account: string };
type Candidate = { id: string; title: string; status: string; sources: unknown };
type Relay = { provider: Drive; account: string };
type SaveItem = { id: string; candidateId: string; title: string; folder: string; shareHash: string; relay?: Relay };
type RelaySources = Partial<Record<Drive, string>>;

const otherDrive = (provider: Drive): Drive => provider === 'quark' ? 'baidu' : 'quark';

export function sharesFor(sources: unknown, provider: Drive): Share[] {
    if (!Array.isArray(sources)) return [];
    return sources.map(source => parseShare(source, provider)).filter((share): share is Share => !!share);
}

function titleOf(candidate: Candidate) {
    return candidate.title.replace(/https?:\/\/\S+|(?:提取码|密码|pwd)\s*[:：=]?\s*\w+/gi, '').trim().slice(0, 120);
}

function folderOf(title: string, destination: Destination, id: string) {
    const prefix = Array.from(title.replace(/[^\p{L}\p{N}_-]+/gu, ' ').trim()).slice(0, 36).join('') || 'TG';
    return `${destination.folder}/${prefix}-${id.slice(0, 12)}`;
}

function plan(candidates: Candidate[], destination: Destination, relaySources: RelaySources = {}) {
    const items = new Map<string, SaveItem>();
    const skipped = { excluded: 0, invalid: 0, duplicate: 0 };
    const add = (candidate: Candidate, title: string, share: Share, id: string, relay?: Relay) => {
        if (items.has(id)) {
            skipped.duplicate++;
            return;
        }
        items.set(id, { id, candidateId: candidate.id, title, folder: folderOf(title, destination, id),
            shareHash: digest(share), ...(relay ? { relay } : {}) });
    };
    for (const candidate of candidates) {
        if (['rejected', 'duplicate'].includes(candidate.status)) {
            skipped.excluded++;
            continue;
        }
        const title = titleOf(candidate);
        const direct = sharesFor(candidate.sources, destination.provider);
        if (direct.length) {
            for (const share of direct) {
                add(candidate, title, share,
                    digest([destination.provider, destination.account, destination.folder, share.key]));
            }
            continue;
        }
        const sourceProvider = otherDrive(destination.provider);
        const sourceAccount = relaySources[sourceProvider];
        const relayShares = sourceAccount ? sharesFor(candidate.sources, sourceProvider) : [];
        if (!sourceAccount || !relayShares.length) {
            skipped.invalid++;
            continue;
        }
        for (const share of relayShares) {
            const id = digest([destination.provider, destination.account, destination.folder, 'relay', sourceProvider, share.key]);
            add(candidate, title, share, id, { provider: sourceProvider, account: sourceAccount });
        }
    }
    return { items: [...items.values()], skipped };
}

const AUTO_FOLDER = '/TG Vault';

function autoFolder() {
    const configured = process.env.CLOUD_SAVE_AUTO_FOLDER?.trim();
    const folder = configured || AUTO_FOLDER;
    if (!/^(?:\/[\p{L}\p{N}_-][\p{L}\p{N}_ -]*)+$/u.test(folder) || folder.includes(' /')) {
        throw new Error('CLOUD_SAVE_AUTO_FOLDER must be a valid destination folder');
    }
    return folder;
}

async function enqueue(client: PoolClient, destination: Destination, items: SaveItem[], rule?: string, autoShare = false, retryFailed = false) {
    let queued = 0;
    for (const item of items) {
        const payload = { candidateId: item.candidateId, account: destination.account, shareHash: item.shareHash,
            ...(rule ? { rule } : {}), ...(item.relay ? { relay: item.relay } : {}), ...(autoShare ? { autoShare: true } : {}) };
        const result = await client.query(`INSERT INTO transfer_tasks
            (source_type, id, kind, title, status, target_provider, target_folder, total_items, payload)
            VALUES ('resource_cloud_save', $1, 'private_copy', $2, 'pending', $3, $4, 1, $5)
            ON CONFLICT (source_type, id) DO NOTHING`, [item.id, item.title, destination.provider, item.folder, payload]);
        queued += result.rowCount ?? 0;
        if (result.rowCount || !autoShare) continue;
        const existing = await client.query<{ status: string; target_folder: string; account: string | null }>(
            `SELECT status, target_folder, payload->>'account' AS account
                FROM transfer_tasks WHERE source_type='resource_cloud_save' AND id=$1 FOR UPDATE`, [item.id]);
        const row = existing.rows[0];
        if (!row) continue;
        if (row.status === 'completed') {
            const shareSql = retryFailed
                ? `INSERT INTO resource_cloud_shares (candidate_id, provider, account_label, folder, task_id)
                    VALUES ($1, $2, $3, $4, $5)
                    ON CONFLICT (candidate_id, provider) DO UPDATE SET account_label=EXCLUDED.account_label,
                        folder=EXCLUDED.folder, task_id=EXCLUDED.task_id,
                        state=CASE WHEN resource_cloud_shares.state='unverified' OR resource_cloud_shares.share_url IS NOT NULL
                            THEN 'unverified' ELSE 'pending' END,
                        attempts=0, available_at=now(), lease_token=NULL, lease_expires_at=NULL,
                        last_error_code=NULL, last_error=NULL, updated_at=now()
                    WHERE resource_cloud_shares.state IN ('failed', 'unverified', 'removed')`
                : `INSERT INTO resource_cloud_shares (candidate_id, provider, account_label, folder, task_id)
                    VALUES ($1, $2, $3, $4, $5)
                    ON CONFLICT (candidate_id, provider) DO NOTHING`;
            await client.query(shareSql, [item.candidateId, destination.provider, destination.account, row.target_folder, item.id]);
        } else if (row.status === 'pending' && row.account === destination.account) {
            await client.query(`UPDATE transfer_tasks SET payload = payload || '{"autoShare":true}'::jsonb
                WHERE source_type='resource_cloud_save' AND id=$1 AND status='pending' AND NOT (payload ? 'autoShare')`, [item.id]);
        }
    }
    return queued;
}

export async function manualSaves(client: PoolClient, ids: string[], destination: Destination, confirmation?: string,
    relaySources: RelaySources = {}) {
    const { rows } = await client.query<Candidate>(`SELECT id, title, status, normalized_data->'sources' AS sources
        FROM resource_candidates WHERE id = ANY($1::uuid[]) ORDER BY array_position($1::uuid[], id) FOR SHARE`, [ids]);
    const { items, skipped } = plan(rows, destination, relaySources);
    const existing = await client.query(`SELECT id FROM transfer_tasks WHERE source_type = 'resource_cloud_save' AND id = ANY($1::text[])`, [items.map(item => item.id)]);
    const known = new Set(existing.rows.map(row => row.id));
    const fresh = items.filter(item => !known.has(item.id));
    const token = digest([destination, ids, items]);
    if (confirmation && confirmation !== token) return null;
    const queued = confirmation ? await enqueue(client, destination, fresh) : 0;
    return { token, skipped, existing: known.size, queued, relayed: fresh.filter(item => !!item.relay).length,
        items: fresh.map(({ id, title, folder, relay }) => ({ id, title, folder, ...(relay ? { relay } : {}) })) };
}

export async function queueNewTelegramShares(client: PoolClient, sourceId: string, candidate: Candidate) {
    const { rows } = await client.query<Destination & { revision: string }>(`SELECT provider, folder, account_label AS account, revision
        FROM resource_cloud_save_rules WHERE source_id = $1 ORDER BY provider FOR SHARE`, [sourceId]);
    if (!rows.length) return;
    const relaySources = await connectedAccounts(client);
    for (const rule of rows) await enqueue(client, rule, plan([candidate], rule, relaySources).items, rule.revision);
}

export async function queueApprovedCandidate(client: PoolClient, candidateId: string, options: { retryFailed?: boolean } = {}) {
    const { rows: [candidate] } = await client.query<Candidate & { source_id: string }>(`SELECT id, source_id, title, status,
        normalized_data->'sources' AS sources FROM resource_candidates WHERE id = $1 FOR SHARE`, [candidateId]);
    if (!candidate || candidate.status !== 'approved') return { queued: 0, providers: [] as Drive[] };
    const connected = await connectedAccounts(client);
    const rules = await client.query<Destination & { revision: string }>(`SELECT provider, folder, account_label AS account, revision
        FROM resource_cloud_save_rules WHERE source_id = $1 ORDER BY provider FOR SHARE`, [candidate.source_id]);
    const destinations: Array<Destination & { rule?: string }> = [];
    for (const rule of rules.rows) {
        if (connected[rule.provider] !== rule.account) continue;
        destinations.push({ provider: rule.provider, folder: rule.folder, account: rule.account, rule: rule.revision });
    }
    if (!destinations.length) {
        const providers = (['quark', 'baidu'] as const).filter(provider => connected[provider]);
        if (providers.length) {
            const folder = autoFolder();
            for (const provider of providers) destinations.push({ provider, folder, account: connected[provider]! });
        }
    }
    let queued = 0;
    const providers: Drive[] = [];
    for (const destination of destinations) {
        const { items } = plan([candidate], destination, connected);
        if (!items.length) continue;
        queued += await enqueue(client, destination, items, destination.rule, true, options.retryFailed === true);
        providers.push(destination.provider);
    }
    return { queued, providers };
}
