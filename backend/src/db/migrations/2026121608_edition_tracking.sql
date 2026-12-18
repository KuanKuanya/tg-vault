-- M3 连载追更、缺集比对与断更提醒。
-- 依据：[总方案](../../../../docs/automated-resource-operations-platform-plan.md) §7.5「连载追踪与增量更新」：
--   - 「状态」：ongoing/completed/paused/stale/unknown 五态，状态变化必须有证据（更新记录、人工确认或来源声明），
--     不能仅凭多日无更新自动宣告完结；
--   - 「集数/章节进度」：episode_count（已知完整集数）、latest_episode（最新已获取集数）、episodes（已知集标识）、
--     missing_episodes（按完整集数或跨来源比对得到的缺失集）；
--   - 「新增集数时每版生成完整交付清单」：可验证复用时只传差异文件，因此变更事件只记录变化文件；
--   - 「跨来源缺集比对」：同一发行版本绑定多个来源候选时按来源清单比对集数完整度，不能把缺失集静默当作完整；
--   - 「断更异常提醒」：ongoing 且超过配置天数无新增集时标记为 stale 并生成运维事件提醒，
--     不自动删除已有内容或取消发布，来源恢复更新后回到 ongoing；
--   - 「人工与审计」：集数/完结状态可人工修正并记录原因，修正只作用于当前版本并保留历史。
-- 另见总方案 §12.3（断更数量为技术指标）、§12.4（生命周期统一视图只读派生，不新增可写的第二套状态机）、
--      §16.2「发行版本/连载集数错误或不完整」的缓解措施。
--
-- 仅前向追加：不修改既有表语义、不删除既有对象、不改写历史数据；
-- 全部语句可在单事务内执行（无 CONCURRENTLY）；只引用既有表 resource_editions、resource_masters。
-- 安全红线：凭据、完整分享链接与提取码不得写入本迁移的任何普通列。

-- 追更配置：断更阈值按全局 / 来源 / 发行版本三级设置。
-- 不变式：scope_key 形如 'global' / 'source:<uuid>' / 'edition:<uuid>'，全局唯一；
-- stale_days 必须为正数；enabled=false 表示该范围关闭断更提醒（由服务层按最具体范围优先解析）。
CREATE TABLE resource_edition_tracking_config (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    scope_key text NOT NULL UNIQUE,
    scope_type text NOT NULL CHECK (scope_type IN ('GLOBAL','SOURCE','EDITION')),
    scope_id uuid,
    stale_days integer NOT NULL DEFAULT 30 CHECK (stale_days > 0),
    enabled boolean NOT NULL DEFAULT true,
    updated_by text,
    reason text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- 追更事件：每次集数/状态变更追加一条不可变事实，保留前后集数与变化文件。
-- 不变式：evidence_type 必填且为四种证据之一（状态变化必须有证据，总方案 §7.5）；
-- update_kind 固定枚举；added_episodes/removed_episodes/changed_files 为数组；
-- evidence_ref 必须是 JSON 对象（只放脱敏证据引用，不放凭据与完整分享链接）。
CREATE TABLE resource_edition_episode_updates (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    edition_id uuid NOT NULL REFERENCES resource_editions(id) ON DELETE CASCADE,
    master_id uuid NOT NULL REFERENCES resource_masters(id) ON DELETE CASCADE,
    candidate_id uuid,
    source_id uuid,
    update_kind text NOT NULL CHECK (update_kind IN ('EPISODE_ADDED','EPISODE_REMOVED','COMPLETION_DECLARED','PAUSED','RESUMED','MANUAL_CORRECTION')),
    evidence_type text NOT NULL CHECK (evidence_type IN ('SOURCE_RECORD','MANUAL_CONFIRMATION','SOURCE_DECLARATION','CROSS_SOURCE_DIFF')),
    evidence_ref jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(evidence_ref) = 'object'),
    previous_episode_count integer,
    episode_count integer,
    previous_latest_episode integer,
    latest_episode integer,
    added_episodes jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(added_episodes) = 'array'),
    removed_episodes jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(removed_episodes) = 'array'),
    changed_files jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(changed_files) = 'array'),
    previous_update_status text,
    update_status text NOT NULL CHECK (update_status IN ('ongoing','completed','paused','stale','unknown')),
    actor text,
    reason text,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX resource_edition_episode_updates_edition_idx
    ON resource_edition_episode_updates (edition_id, created_at DESC);
CREATE INDEX resource_edition_episode_updates_candidate_idx
    ON resource_edition_episode_updates (candidate_id);
CREATE INDEX resource_edition_episode_updates_master_idx
    ON resource_edition_episode_updates (master_id, created_at DESC);

-- 来源覆盖：同一发行版本绑定多个来源候选时，按来源记录各自集数与缺集，用于跨来源比对。
-- 不变式：(edition_id, candidate_id) 唯一，同一来源重复观测只更新观测值；
-- coverage_ratio 取值区间 [0,1]，未知总集数时为 NULL（不得用 0 冒充未知）；
-- is_complete 仅在总集数已知且无缺集时为真。
CREATE TABLE resource_edition_source_coverage (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    edition_id uuid NOT NULL REFERENCES resource_editions(id) ON DELETE CASCADE,
    candidate_id uuid NOT NULL,
    source_id uuid,
    episode_count integer,
    latest_episode integer,
    episodes jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(episodes) = 'array'),
    missing_episodes jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(missing_episodes) = 'array'),
    coverage_ratio numeric(5,4) CHECK (coverage_ratio IS NULL OR (coverage_ratio >= 0 AND coverage_ratio <= 1)),
    is_complete boolean NOT NULL DEFAULT false,
    observed_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (edition_id, candidate_id)
);
CREATE INDEX resource_edition_source_coverage_edition_idx
    ON resource_edition_source_coverage (edition_id, is_complete);

-- 断更提醒：ongoing 且超过配置天数无新增集时生成运维事件，提醒不删除内容、不取消发布。
-- 不变式：同一发行版本同一类提醒在 open/acknowledged 状态下只允许一条（部分唯一索引），
-- 解决后才允许重新开启；threshold_days 必须为正数；detail 只放脱敏事实。
CREATE TABLE resource_stale_episode_alerts (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    edition_id uuid NOT NULL REFERENCES resource_editions(id) ON DELETE CASCADE,
    master_id uuid NOT NULL REFERENCES resource_masters(id) ON DELETE CASCADE,
    alert_kind text NOT NULL DEFAULT 'STALE_UPDATE' CHECK (alert_kind IN ('STALE_UPDATE','MISSING_EPISODES','COMPLETION_CONFLICT')),
    state text NOT NULL DEFAULT 'open' CHECK (state IN ('open','acknowledged','resolved')),
    threshold_days integer NOT NULL CHECK (threshold_days > 0),
    last_episode_at timestamptz,
    detected_at timestamptz NOT NULL DEFAULT now(),
    acknowledged_by text,
    acknowledged_at timestamptz,
    resolved_at timestamptz,
    detail jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(detail) = 'object'),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX resource_stale_episode_alerts_open_idx
    ON resource_stale_episode_alerts (edition_id, alert_kind)
    WHERE state IN ('open','acknowledged');
CREATE INDEX resource_stale_episode_alerts_state_idx
    ON resource_stale_episode_alerts (state, detected_at DESC);
CREATE INDEX resource_stale_episode_alerts_master_idx
    ON resource_stale_episode_alerts (master_id, state);
