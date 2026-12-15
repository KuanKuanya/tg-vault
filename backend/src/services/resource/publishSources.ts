export const currentAssetJoins = `
    LEFT JOIN resource_asset_sets a ON a.candidate_id = c.id AND a.is_current AND a.status = 'READY'
    LEFT JOIN resource_manual_shares manual ON manual.asset_set_id = a.id AND a.kind IN ('CLEANED', 'BRANDED')`;

export const eligibleDistributionTargets = `
    SELECT * FROM (
        SELECT p.publish_policy, t.id, t.provider, t.provider_item_id, link.*,
               t.state = 'READY' AND link.health = 'READY' AS ready,
               bool_and(t.state = 'READY' AND link.health IS NOT DISTINCT FROM 'READY')
                   OVER (PARTITION BY p.id) AS all_ready
        FROM resource_distribution_plans p
        JOIN resource_distribution_targets t ON t.plan_id = p.id
        LEFT JOIN LATERAL (
            SELECT s.share_id, s.share_url, s.extraction_code, s.share_revision, s.state AS health
            FROM resource_share_links s WHERE s.target_id = t.id AND s.provider = t.provider
            ORDER BY s.created_at DESC, s.id DESC LIMIT 1
        ) link ON true
        WHERE p.candidate_id = c.id AND p.asset_set_id = a.id AND p.state NOT IN ('CANCELLED', 'PAUSED')
    ) targets WHERE ready AND (publish_policy = 'ANY_READY' OR all_ready)`;
