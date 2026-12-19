/**
 * 发布选源的 SQL 片段（Halo 发布快照与其它发布入口共用）。
 *
 * P0-03：已撤销的分享不得再被选为发布来源。
 * 分发分享链接按「最新一条**未撤销**」取用（`state <> 'REVOKED'`）：
 * 被投诉撤销的那一条不再入选，同一候选下的其它正常分享照常入选；
 * 若该分发目标已没有任何未撤销的链接，`link` 为空，该目标自然落选。
 */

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
            FROM resource_share_links s
            WHERE s.target_id = t.id AND s.provider = t.provider
              AND s.state <> 'REVOKED'
            ORDER BY s.created_at DESC, s.id DESC LIMIT 1
        ) link ON true
        WHERE p.candidate_id = c.id AND p.asset_set_id = a.id AND p.state NOT IN ('CANCELLED', 'PAUSED')
    ) targets WHERE ready AND (publish_policy = 'ANY_READY' OR all_ready)`;
