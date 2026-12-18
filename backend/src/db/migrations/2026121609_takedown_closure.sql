-- M3 冻结与投诉下架闭环：冻结记录、逐项处置台账与闭环指标。
-- 依据：总方案 §8.6「侵权投诉与下架闭环」第 2 条（核实与冻结：冻结优先于任何自动发布、
--       重新分享或 AI 处理；自动流程不得恢复冻结状态）、第 3 条（下架执行：Halo 隐藏/撤回文章与
--       下载入口、网盘撤销分享与删除自有副本、资产停止分发并清理公开预览，分别记录结果与失败告警）、
--       第 4 条（恢复：只有显式解除冻结并生成更高发布版本才可重新上线，禁止自动恢复）、
--       第 5 条（指标：记录受理到冻结/下架的时长、失败原因与通知记录）；
--       §11.3「更新、来源隐藏与撤回」末段「投诉与冻结」（投诉/下架优先级最高，冻结后自动流程不得
--       重新发布或恢复；撤分享、撤 Halo 入口、清理公开预览分别记录结果与失败告警）；
--       §12.2「权限与审计」（所有写操作记录操作者、时间、请求 ID、前后摘要与原因）；
--       §16.1「安全与合规」（数据最小化：联系方式加密存储，日志、错误消息与接口不得下发联系方式原文、
--       完整分享地址与提取码）。
-- 仅前向追加：只新建表与索引，不改写既有表语义、不删除对象、不触碰既有触发器；
-- 全部语句可在单个事务内执行（无 CONCURRENTLY、无全表重写）。
-- 依赖：resource_takedown_requests（2026121604）已存在。

-- 冻结记录：一次"对象被冻结"的事实，冻结优先于任何自动发布、重新分享或 AI 处理。
-- 身份键：id；定位键：(scope_type, scope_id)。
-- 不变式：
--   - 同一 (scope_type, scope_id) 同时只允许一条有效冻结（state='frozen' 的部分唯一索引）；
--     重复冻结幂等返回原记录，不得产生第二条有效冻结。
--   - state='released' 表示人工显式解除；解除不等于可以自动重新上线，
--     restoration_required 保持 true，重新上线必须由更高 publish_revision 的显式发布动作完成。
--   - takedown_request_id 用 SET NULL：工单删除后冻结事实仍然保留（冻结不得随工单消失）。
--   - reason 只保存脱敏摘要；联系方式原文、凭据、完整分享链接与提取码不得写入本表。
CREATE TABLE resource_freeze_records (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    scope_type text NOT NULL CHECK (scope_type IN ('candidate','master','edition','image_usage','image_blob','share','source','asset_set','publication')),
    scope_id uuid NOT NULL,
    state text NOT NULL DEFAULT 'frozen' CHECK (state IN ('frozen','released')),
    reason_code text NOT NULL,
    reason text,
    takedown_request_id uuid REFERENCES resource_takedown_requests(id) ON DELETE SET NULL,
    frozen_by text NOT NULL,
    frozen_at timestamptz NOT NULL DEFAULT now(),
    released_by text,
    released_at timestamptz,
    release_reason text,
    restoration_required boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- 同一对象同时只能有一个有效冻结；解除后可以重新冻结（新的事实行）。
CREATE UNIQUE INDEX resource_freeze_records_active_scope_idx
    ON resource_freeze_records (scope_type, scope_id) WHERE state = 'frozen';
-- 按工单定位本次冻结事实。
CREATE INDEX resource_freeze_records_request_idx
    ON resource_freeze_records (takedown_request_id);
-- 按对象与状态检索（工作台"冻结状态"列与解除冻结校验）。
CREATE INDEX resource_freeze_records_scope_state_idx
    ON resource_freeze_records (scope_type, scope_id, state);

-- 逐项处置台账：一次投诉下架的每个受控动作（隐藏文章、撤入口、撤分享、删副本、隔离资产、清预览）。
-- 身份键：id；幂等键：(takedown_request_id, action_type, target_type, target_id)。
-- 不变式：
--   - 同一 (takedown_request_id, action_type, target_type, target_id) 只保留一行，重复规划不重复创建；
--     服务层始终写入非空 target_id，避免 NULL 在唯一约束中被视作互不相等。
--   - state='unknown' 表示结果不可信（超时、连接中断、未知标记）：不得按成功计数，也不得直接重发，
--     必须先回读核对（总方案 §8.6 第 3 条、§11.3 末段）。
--   - receipt_ref 只保存受限收据引用；error_message 只保存脱敏摘要，不得含凭据、完整分享链接或提取码。
CREATE TABLE resource_takedown_actions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    takedown_request_id uuid NOT NULL REFERENCES resource_takedown_requests(id) ON DELETE CASCADE,
    action_type text NOT NULL CHECK (action_type IN ('FREEZE','HIDE_HALO_ARTICLE','WITHDRAW_HALO_SOURCE','DISABLE_DOWNLOAD','REVOKE_SHARE','DELETE_PAN_COPY','QUARANTINE_ASSET','CLEAR_PUBLIC_PREVIEW')),
    target_type text NOT NULL,
    target_id uuid,
    state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','in_progress','succeeded','failed','skipped','unknown')),
    attempt_no integer NOT NULL DEFAULT 1 CHECK (attempt_no > 0),
    receipt_ref text,
    error_code text,
    error_message text,
    started_at timestamptz,
    finished_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (takedown_request_id, action_type, target_type, target_id)
);

-- 按工单读取逐项处置进度（工作台"逐项处置进度"列）。
CREATE INDEX resource_takedown_actions_request_state_idx
    ON resource_takedown_actions (takedown_request_id, state);
-- 按状态与创建时间检索待处置、失败与结果未知的动作。
CREATE INDEX resource_takedown_actions_state_created_idx
    ON resource_takedown_actions (state, created_at DESC);

-- 闭环指标：受理到冻结、受理到下架的时长，以及失败码与通知记录。
-- 身份键：id；每个工单至多一行（takedown_request_id UNIQUE）。
-- 不变式：
--   - accepted_at 取工单受理时间；minutes_to_freeze 与 minutes_to_takedown 以分钟计且不得为负；
--   - notification_refs 与 failure_codes 必须是 JSON 数组，只保存脱敏引用与失败码，
--     不得写入联系方式原文、凭据或完整分享链接；
--   - 工单删除时指标随之清理（ON DELETE CASCADE），不属于审计事实，审计另行保留。
CREATE TABLE resource_takedown_metrics (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    takedown_request_id uuid NOT NULL UNIQUE REFERENCES resource_takedown_requests(id) ON DELETE CASCADE,
    accepted_at timestamptz NOT NULL DEFAULT now(),
    frozen_at timestamptz,
    takedown_completed_at timestamptz,
    minutes_to_freeze integer CHECK (minutes_to_freeze IS NULL OR minutes_to_freeze >= 0),
    minutes_to_takedown integer CHECK (minutes_to_takedown IS NULL OR minutes_to_takedown >= 0),
    notification_refs jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(notification_refs) = 'array'),
    failure_codes jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(failure_codes) = 'array'),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- 按受理时间检索指标（复盘受理到冻结/下架时长）。
CREATE INDEX resource_takedown_metrics_accepted_idx
    ON resource_takedown_metrics (accepted_at DESC);
