-- M7 规模化运营：动作级灰度分档（每类动作单独灰度、新来源不继承许可）。
-- 依据：总方案 docs/automated-resource-operations-platform-plan.md §15.1 M7 与 §13.7 灰度顺序
-- （全局默认关闭 → 1 个测试来源 → 只读建议 → 低风险字段自动应用 → 逐步扩大）。
-- 兼容性：只放宽既有约束、只新增表；既有 'paused'/'shadow' 闸门记录与既有 'site:default' 作用域保持有效。
-- 事务性：全部语句可在单一事务内执行（无 CONCURRENTLY / CREATE DATABASE）。

-- 1) 闸门作用域放开：site 键不再写死为 'default'，允许任意合法站点键；'site:default' 仍然可用。
ALTER TABLE resource_automation_gate_events
    DROP CONSTRAINT IF EXISTS resource_automation_gate_events_scope_key_check;
ALTER TABLE resource_automation_gate_events
    ADD CONSTRAINT resource_automation_gate_events_scope_key_check CHECK (
        scope_key = 'global'
        OR scope_key ~ '^site:[a-z0-9][a-z0-9_-]{0,63}$'
        OR scope_key ~ '^source:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    );

ALTER TABLE resource_automation_gate_heads
    DROP CONSTRAINT IF EXISTS resource_automation_gate_heads_scope_key_check;
ALTER TABLE resource_automation_gate_heads
    ADD CONSTRAINT resource_automation_gate_heads_scope_key_check CHECK (
        scope_key = 'global'
        OR scope_key ~ '^site:[a-z0-9][a-z0-9_-]{0,63}$'
        OR scope_key ~ '^source:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    );

-- 2) 闸门模式扩为四档：paused / shadow / limited / full；既有两档取值仍然合法。
ALTER TABLE resource_automation_gate_events
    DROP CONSTRAINT IF EXISTS resource_automation_gate_events_mode_check;
ALTER TABLE resource_automation_gate_events
    ADD CONSTRAINT resource_automation_gate_events_mode_check CHECK (mode IN ('paused', 'shadow', 'limited', 'full'));

-- 3) 写请求登记同时承载 DELETE 的幂等回执（撤销灰度档）。
ALTER TABLE resource_automation_requests
    DROP CONSTRAINT IF EXISTS resource_automation_requests_method_check;
ALTER TABLE resource_automation_requests
    ADD CONSTRAINT resource_automation_requests_method_check CHECK (method IN ('POST', 'DELETE'));

-- 4) 动作级灰度分档：既有闸门体系的扩展（作用域键与闸门一致），同一 (scope_key, action) 至多一条生效记录。
--    这是「当前生效配置」而不是新的状态机：版本与审批仍由既有闸门事件链承担。
CREATE TABLE resource_action_gray_releases (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    scope_key text NOT NULL,
    action text NOT NULL,
    stage text NOT NULL,
    rollout_percent integer NOT NULL DEFAULT 0,
    allow_list uuid[] NOT NULL DEFAULT '{}'::uuid[],
    deny_list uuid[] NOT NULL DEFAULT '{}'::uuid[],
    policy_revision_id uuid,
    effective_from timestamptz NOT NULL DEFAULT now(),
    effective_until timestamptz,
    reason text NOT NULL,
    created_by text NOT NULL,
    request_id uuid NOT NULL REFERENCES resource_automation_requests(request_id) ON DELETE RESTRICT,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT resource_action_gray_releases_scope_key_check CHECK (
        scope_key = 'global'
        OR scope_key ~ '^site:[a-z0-9][a-z0-9_-]{0,63}$'
        OR scope_key ~ '^source:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    ),
    CONSTRAINT resource_action_gray_releases_action_check CHECK (
        action IN ('analyzeLocal', 'sendToModel', 'copy', 'modify', 'insertAds', 'redistribute', 'commercialUse')
    ),
    CONSTRAINT resource_action_gray_releases_stage_check CHECK (stage IN ('off', 'shadow', 'limited', 'full')),
    CONSTRAINT resource_action_gray_releases_rollout_percent_check CHECK (rollout_percent BETWEEN 0 AND 100),
    CONSTRAINT resource_action_gray_releases_limited_rollout_check CHECK (stage <> 'limited' OR rollout_percent BETWEEN 1 AND 100),
    CONSTRAINT resource_action_gray_releases_allow_list_check CHECK (array_position(allow_list, NULL) IS NULL),
    CONSTRAINT resource_action_gray_releases_deny_list_check CHECK (array_position(deny_list, NULL) IS NULL),
    CONSTRAINT resource_action_gray_releases_effective_window_check CHECK (effective_until IS NULL OR effective_until > effective_from),
    CONSTRAINT resource_action_gray_releases_reason_check CHECK (length(btrim(reason)) BETWEEN 1 AND 200),
    CONSTRAINT resource_action_gray_releases_created_by_check CHECK (btrim(created_by) <> ''),
    CONSTRAINT resource_action_gray_releases_policy_revision_fkey FOREIGN KEY (policy_revision_id)
        REFERENCES resource_source_policy_revisions(id) ON DELETE RESTRICT,
    CONSTRAINT resource_action_gray_releases_scope_action_key UNIQUE (scope_key, action)
);

CREATE INDEX resource_action_gray_releases_action_idx
    ON resource_action_gray_releases (action);
