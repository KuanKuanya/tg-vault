-- M1 资源核心模型：统一审计事件（主档、发行版本、绑定及后续资源域共用）。
-- 依据：总方案 §4.1「resource_audit_events（新增域统一审计）」、§4.3.5、迁移契约 §3「每个指针变更都要有前值、后值、理由、操作者、请求 ID 和数据库时间」。
-- 仅前向追加：不修改既有表语义；审计行只追加，不级联删除。

-- 审计事件：记录策略、审核、采纳、归并、植入、分发、发布、撤回、下架等写操作的追加式事实。
-- 身份键：id；定位键：(entity_type, entity_id)。
-- 不变式：before_summary / after_summary 保存操作前后的摘要（可为 JSON null）；
-- actor_type 区分人工、规则、模型与系统；审计行不随业务对象删除而级联清理。
CREATE TABLE resource_audit_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    entity_type text NOT NULL CHECK (btrim(entity_type) <> ''),
    entity_id uuid NOT NULL,
    action text NOT NULL CHECK (btrim(action) <> ''),
    actor_type text NOT NULL CHECK (actor_type IN ('operator','rule','ai','system')),
    actor_id text,
    request_id text,
    before_summary jsonb NOT NULL DEFAULT '{}'::jsonb,
    after_summary jsonb NOT NULL DEFAULT '{}'::jsonb,
    reason text,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX resource_audit_events_entity_idx
    ON resource_audit_events (entity_type, entity_id, created_at DESC);
CREATE INDEX resource_audit_events_action_idx
    ON resource_audit_events (action, created_at DESC);
CREATE INDEX resource_audit_events_request_idx
    ON resource_audit_events (request_id) WHERE request_id IS NOT NULL;
